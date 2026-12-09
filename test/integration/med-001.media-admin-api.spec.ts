import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from 'vitest';
import { randomUUID } from 'node:crypto';
import * as dns from 'node:dns/promises';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { ETagService } from '../../src/modules/platform/concurrency/etag.service.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import { PERMISSIONS_CATALOG } from '../../src/modules/identity/permissions.catalog.js';
import { type MediaAssetRow } from '../../src/modules/media/media.service.js';
import { setCustomDnsResolver } from '../../src/modules/media/image-validator.util.js';

describe('MED-001: Media Admin Endpoints & Bounded Validation (Integration Tests)', () => {
  let app: NestFastifyApplication;
  let etagService: ETagService;
  let permissionEvaluatorService: PermissionEvaluatorService;

  // In-memory data store for mock DB
  const users = new Map<string, any>();
  const staffProfiles = new Map<string, any>();
  const staffRoles = new Map<string, any>();
  const mediaAssets = new Map<string, MediaAssetRow>();
  const auditEvents: any[] = [];
  const outboxEvents: any[] = [];

  let adminStaff: { userId: string; staffId: string };
  let viewerStaff: { userId: string; staffId: string };

  // Helper to create a valid PNG buffer of specified dimensions
  function createPngBuffer(
    width = 800,
    height = 600,
    totalBytes = 5000,
  ): Buffer {
    const buf = Buffer.alloc(Math.max(32, totalBytes));
    // PNG magic bytes
    buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    buf.write('IHDR', 12, 'ascii');
    buf.writeUInt32BE(width, 16);
    buf.writeUInt32BE(height, 20);
    return buf;
  }

  // Database mock query handler
  const handleQuery = async (
    sql: string,
    params: any[] = [],
  ): Promise<{ rows: any[]; rowCount: number }> => {
    const norm = sql.trim().replace(/\s+/g, ' ');

    // 1. Transaction statements
    if (
      norm.startsWith('BEGIN') ||
      norm.startsWith('COMMIT') ||
      norm.startsWith('ROLLBACK') ||
      norm.startsWith('SAVEPOINT')
    ) {
      return { rows: [], rowCount: 0 };
    }

    // 2. Staff & Identity queries
    if (
      norm.includes('FROM staff_profiles sp') &&
      norm.includes('JOIN users u') &&
      norm.includes('JOIN staff_roles sr')
    ) {
      const staffId = params[0];
      const sp = staffProfiles.get(staffId);
      const u = sp ? users.get(sp.user_id) : undefined;
      const sr = sp ? staffRoles.get(sp.role_id) : undefined;
      if (!sp || !u || !sr) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            staff_id: sp.id,
            user_id: u.id,
            staff_status: sp.status,
            permission_revision: String(sp.permission_revision),
            user_status: u.status,
            role_code: sr.code,
          },
        ],
        rowCount: 1,
      };
    }

    if (norm.includes('FROM staff_permission_overrides')) {
      const staffId = params[0];
      if (staffId === viewerStaff?.staffId) {
        return {
          rows: [{ code: 'media.view', effect: 'allow' }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    }

    if (norm.includes('SELECT code FROM permissions')) {
      return {
        rows: PERMISSIONS_CATALOG.map((p) => ({ code: p.code })),
        rowCount: PERMISSIONS_CATALOG.length,
      };
    }

    if (norm.includes('FROM role_permissions')) {
      const nonGov = PERMISSIONS_CATALOG.filter((p) => !p.governanceOnly).map(
        (p) => ({
          code: p.code,
        }),
      );
      return { rows: nonGov, rowCount: nonGov.length };
    }

    // 3. Media Assets queries
    // Insert into media_assets
    if (norm.startsWith('INSERT INTO media_assets')) {
      const id = randomUUID();
      const row: MediaAssetRow = {
        id,
        uploaded_by_user_id: params[0] || null,
        purpose: params[1],
        image_url: params[2],
        thumbnail_url: params[3] || null,
        mime_type: params[4],
        byte_size: params[5],
        thumbnail_bytes: params[6] || null,
        width: params[7],
        height: params[8],
        status: 'ready',
        validated_at: new Date(),
        published_at: null,
        updated_at: new Date(),
        created_at: new Date(),
      };
      mediaAssets.set(id, row);
      return { rows: [row], rowCount: 1 };
    }

    // Lock single media asset
    if (
      norm.includes('FROM media_assets WHERE id = $1 FOR UPDATE') ||
      norm.includes('FROM media_assets WHERE id = $1;')
    ) {
      const asset = mediaAssets.get(params[0]);
      if (!asset) return { rows: [], rowCount: 0 };
      return { rows: [asset], rowCount: 1 };
    }

    // List media assets
    if (norm.startsWith('SELECT * FROM media_assets')) {
      let all = Array.from(mediaAssets.values());
      // Purpose filter
      if (norm.includes('purpose = $')) {
        const pIndex = norm.indexOf('purpose = $');
        const paramNum = Number(norm[pIndex + 11]);
        const purposeVal = params[paramNum - 1];
        all = all.filter((a) => a.purpose === purposeVal);
      }
      // Status filter
      if (norm.includes('status = $')) {
        const sIndex = norm.indexOf('status = $');
        const paramNum = Number(norm[sIndex + 10]);
        const statusVal = params[paramNum - 1];
        all = all.filter((a) => a.status === statusVal);
      }
      // Cursor
      if (norm.includes('created_at < $')) {
        const cVal = new Date(params[params.length - 3]);
        const idVal = params[params.length - 2];
        all = all.filter(
          (a) =>
            new Date(a.created_at) < cVal ||
            (new Date(a.created_at).getTime() === cVal.getTime() &&
              a.id < idVal),
        );
      }

      // Sort
      all.sort((a, b) => {
        const timeDiff =
          new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
        if (timeDiff !== 0) return timeDiff;
        return b.id.localeCompare(a.id);
      });

      const limit = params[params.length - 1];
      const slice = all.slice(0, limit);
      return { rows: slice, rowCount: slice.length };
    }

    // Update media asset
    if (norm.startsWith('UPDATE media_assets')) {
      const status = params[0];
      const shouldSetPublished = params[1];
      const id = params[2];
      const asset = mediaAssets.get(id);
      if (!asset) return { rows: [], rowCount: 0 };

      asset.status = status;
      if (shouldSetPublished && !asset.published_at) {
        asset.published_at = new Date();
      }
      asset.updated_at = new Date();
      mediaAssets.set(id, asset);
      return { rows: [asset], rowCount: 1 };
    }

    // Audit and Outbox inserts
    if (
      norm.startsWith('INSERT INTO audit_events') ||
      norm.startsWith('INSERT INTO audit_logs')
    ) {
      auditEvents.push({ sql, params });
      return { rows: [{ id: randomUUID() }], rowCount: 1 };
    }

    if (norm.startsWith('INSERT INTO outbox_events')) {
      outboxEvents.push({ sql, params });
      return { rows: [{ id: randomUUID() }], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  };

  const mockDatabaseService = {
    isConfigured: () => true,
    pool: {
      query: handleQuery,
      connect: async () => ({ query: handleQuery, release: () => {} }),
      on: () => {},
    },
    getPool: () => mockDatabaseService.pool as any,
    checkHealth: async () => ({ status: 'ok' as const, latencyMs: 1 }),
    query: vi
      .fn()
      .mockImplementation((sql, params) => handleQuery(sql, params)),
    getClient: vi.fn().mockImplementation(async () => ({
      query: vi
        .fn()
        .mockImplementation((sql, params) => handleQuery(sql, params)),
      release: vi.fn(),
    })),
  };

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(DatabaseService)
      .useValue(mockDatabaseService)
      .compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ bodyLimit: 65536 }),
    );
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    etagService = moduleRef.get(ETagService);
    permissionEvaluatorService = moduleRef.get(PermissionEvaluatorService);
  });

  afterAll(async () => {
    setCustomDnsResolver(null);
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    permissionEvaluatorService.clearCache();
    users.clear();
    staffProfiles.clear();
    staffRoles.clear();
    mediaAssets.clear();
    auditEvents.length = 0;
    outboxEvents.length = 0;

    // Configure DNS resolver to return public IP for test hostnames and private IP for private-network hostnames
    setCustomDnsResolver(async (host: string) => {
      if (host === 'localhost' || host === '127.0.0.1') {
        return [{ address: '127.0.0.1', family: 4 }];
      }
      if (host.includes('private-network')) {
        return [{ address: '10.0.0.1', family: 4 }];
      }
      return [{ address: '93.184.216.34', family: 4 }];
    });

    // Seed roles
    const adminRoleId = randomUUID();
    staffRoles.set(adminRoleId, {
      id: adminRoleId,
      code: 'super_admin',
      name: 'Super Admin',
      default_business_access: true,
    });

    const viewerRoleId = randomUUID();
    staffRoles.set(viewerRoleId, {
      id: viewerRoleId,
      code: 'maker_agent',
      name: 'Viewer',
      default_business_access: false,
    });

    // Seed staff
    const adminUserId = randomUUID();
    const adminStaffId = randomUUID();
    users.set(adminUserId, {
      id: adminUserId,
      email_normalized: 'admin@clothmart.com',
      status: 'active',
      auth_revision: 1,
    });
    staffProfiles.set(adminStaffId, {
      id: adminStaffId,
      user_id: adminUserId,
      role_id: adminRoleId,
      display_name: 'Admin User',
      status: 'active',
      permission_revision: 1,
    });
    adminStaff = { userId: adminUserId, staffId: adminStaffId };

    const viewerUserId = randomUUID();
    const viewerStaffId = randomUUID();
    users.set(viewerUserId, {
      id: viewerUserId,
      email_normalized: 'viewer@clothmart.com',
      status: 'active',
      auth_revision: 1,
    });
    staffProfiles.set(viewerStaffId, {
      id: viewerStaffId,
      user_id: viewerUserId,
      role_id: viewerRoleId,
      display_name: 'Viewer User',
      status: 'active',
      permission_revision: 1,
    });
    viewerStaff = { userId: viewerUserId, staffId: viewerStaffId };
  });

  async function getStaffCsrfToken(): Promise<string> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: {
        origin: 'http://localhost:3000',
      },
    });
    const body = JSON.parse(res.body);
    return body.csrfToken;
  }

  describe('1. RBAC and CSRF Security Guards', () => {
    it('enforces RBAC permissions on POST /admin/media (viewer without media.create gets 403)', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/media',
        headers: {
          'x-staff-id': viewerStaff.staffId,
          'x-csrf-token': csrf,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          purpose: 'product',
          imageUrl: 'https://cdn.example.com/test.png',
          mimeType: 'image/png',
          byteSize: 5000,
          width: 800,
          height: 600,
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('PERMISSION_DENIED');
    });

    it('rejects POST /admin/media when CSRF token is missing with 403 CSRF_INVALID', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/media',
        headers: {
          'x-staff-id': adminStaff.staffId,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          purpose: 'product',
          imageUrl: 'https://cdn.example.com/test.png',
          mimeType: 'image/png',
          byteSize: 5000,
          width: 800,
          height: 600,
        },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_INVALID');
    });
  });

  describe('2. POST /admin/media with Bounded Remote Verification', () => {
    it('creates a media asset successfully when remote server returns valid PNG matching metadata', async () => {
      const csrf = await getStaffCsrfToken();
      const pngBytes = createPngBuffer(800, 600, 5000);

      // Mock fetch response
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(pngBytes, {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'content-length': '5000',
          },
        }),
      );

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/media',
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          purpose: 'product',
          imageUrl: 'https://cdn.example.com/products/shirt.png',
          mimeType: 'image/png',
          byteSize: 5000,
          width: 800,
          height: 600,
        },
      });

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.id).toBeDefined();
      expect(body.purpose).toBe('product');
      expect(body.imageUrl).toBe('https://cdn.example.com/products/shirt.png');
      expect(body.mimeType).toBe('image/png');
      expect(body.status).toBe('ready');
      expect(res.headers.location).toBe(`/admin/media/${body.id}`);
      expect(res.headers.etag).toBeDefined();

      fetchSpy.mockRestore();
    });

    it('rejects image targeting localhost or private host with 422 FORBIDDEN_HOST', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/media',
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          purpose: 'product',
          imageUrl: 'https://localhost/secret.png',
          mimeType: 'image/png',
          byteSize: 5000,
          width: 800,
          height: 600,
        },
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('VALIDATION_FAILED');
      expect(res.json().error.details[0].code).toBe('FORBIDDEN_HOST');
    });

    it('rejects remote HTTP redirect (status 302) with 422 UNSAFE_REDIRECT', async () => {
      const csrf = await getStaffCsrfToken();

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: {
            location: 'https://attacker.com/internal-redirect.png',
          },
        }),
      );

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/media',
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          purpose: 'product',
          imageUrl: 'https://cdn.example.com/redirect.png',
          mimeType: 'image/png',
          byteSize: 5000,
          width: 800,
          height: 600,
        },
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('VALIDATION_FAILED');
      expect(res.json().error.details[0].code).toBe('UNSAFE_REDIRECT');

      fetchSpy.mockRestore();
    });

    it('rejects response exceeding 200,000 bytes with 422 EXCEEDS_BYTE_LIMIT', async () => {
      const csrf = await getStaffCsrfToken();
      const hugeBuffer = Buffer.alloc(205000);

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(hugeBuffer, {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'content-length': '205000',
          },
        }),
      );

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/media',
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          purpose: 'product',
          imageUrl: 'https://cdn.example.com/huge.png',
          mimeType: 'image/png',
          byteSize: 150000,
          width: 800,
          height: 600,
        },
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('VALIDATION_FAILED');
      expect(res.json().error.details[0].code).toBe('EXCEEDS_BYTE_LIMIT');

      fetchSpy.mockRestore();
    });

    it('rejects MIME type mismatch (declared jpeg, body is PNG magic bytes) with 422 MISMATCHED_MIME_TYPE', async () => {
      const csrf = await getStaffCsrfToken();
      const pngBytes = createPngBuffer(800, 600, 5000);

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(pngBytes, {
          status: 200,
          headers: {
            'content-type': 'image/jpeg',
            'content-length': '5000',
          },
        }),
      );

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/media',
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          purpose: 'product',
          imageUrl: 'https://cdn.example.com/spoofed.jpg',
          mimeType: 'image/jpeg',
          byteSize: 5000,
          width: 800,
          height: 600,
        },
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('VALIDATION_FAILED');
      expect(res.json().error.details[0].code).toBe('MISMATCHED_MIME_TYPE');

      fetchSpy.mockRestore();
    });

    it('rejects dimension mismatch with 422 MISMATCHED_DIMENSIONS', async () => {
      const csrf = await getStaffCsrfToken();
      // PNG header has dimensions 400x300, but payload claims 800x600
      const pngBytes = createPngBuffer(400, 300, 5000);

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(pngBytes, {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'content-length': '5000',
          },
        }),
      );

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/media',
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          purpose: 'product',
          imageUrl: 'https://cdn.example.com/wrong-size.png',
          mimeType: 'image/png',
          byteSize: 5000,
          width: 800,
          height: 600,
        },
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('VALIDATION_FAILED');
      expect(res.json().error.details[0].code).toBe('MISMATCHED_DIMENSIONS');

      fetchSpy.mockRestore();
    });

    it('returns retryable 503 SERVICE_UNAVAILABLE when remote fetch times out', async () => {
      const csrf = await getStaffCsrfToken();

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementationOnce(() => {
          const error = new Error('The operation was aborted');
          error.name = 'AbortError';
          return Promise.reject(error);
        });

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/media',
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          purpose: 'product',
          imageUrl: 'https://cdn.example.com/slow.png',
          mimeType: 'image/png',
          byteSize: 5000,
          width: 800,
          height: 600,
        },
      });

      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('SERVICE_UNAVAILABLE');
      expect(res.json().error.retryable).toBe(true);

      fetchSpy.mockRestore();
    });
  });

  describe('3. GET /admin/media (Listing & Cursor Pagination)', () => {
    beforeEach(() => {
      // Seed 3 media items with varying purposes and statuses
      const now = Date.now();
      const item1: MediaAssetRow = {
        id: randomUUID(),
        uploaded_by_user_id: adminStaff.userId,
        purpose: 'product',
        image_url: 'https://cdn.example.com/item1.png',
        thumbnail_url: null,
        mime_type: 'image/png',
        byte_size: 5000,
        thumbnail_bytes: null,
        width: 800,
        height: 600,
        status: 'ready',
        validated_at: new Date(now - 3000),
        published_at: null,
        updated_at: new Date(now - 3000),
        created_at: new Date(now - 3000),
      };
      const item2: MediaAssetRow = {
        id: randomUUID(),
        uploaded_by_user_id: adminStaff.userId,
        purpose: 'brand',
        image_url: 'https://cdn.example.com/item2.webp',
        thumbnail_url: null,
        mime_type: 'image/webp',
        byte_size: 6000,
        thumbnail_bytes: null,
        width: 400,
        height: 400,
        status: 'published',
        validated_at: new Date(now - 2000),
        published_at: new Date(now - 2000),
        updated_at: new Date(now - 2000),
        created_at: new Date(now - 2000),
      };
      const item3: MediaAssetRow = {
        id: randomUUID(),
        uploaded_by_user_id: adminStaff.userId,
        purpose: 'product',
        image_url: 'https://cdn.example.com/item3.png',
        thumbnail_url: null,
        mime_type: 'image/png',
        byte_size: 7000,
        thumbnail_bytes: null,
        width: 1000,
        height: 1000,
        status: 'archived',
        validated_at: new Date(now - 1000),
        published_at: null,
        updated_at: new Date(now - 1000),
        created_at: new Date(now - 1000),
      };

      mediaAssets.set(item1.id, item1);
      mediaAssets.set(item2.id, item2);
      mediaAssets.set(item3.id, item3);
    });

    it('lists all media assets with default pagination', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/media',
        headers: {
          'x-staff-id': adminStaff.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data).toHaveLength(3);
      expect(body.meta.pagination.limit).toBe(20);
    });

    it('filters media assets by purpose', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/media?purpose=brand',
        headers: {
          'x-staff-id': adminStaff.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].purpose).toBe('brand');
    });

    it('filters media assets by status', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/media?status=published',
        headers: {
          'x-staff-id': adminStaff.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].status).toBe('published');
    });
  });

  describe('4. GET /admin/media/:assetId', () => {
    it('retrieves media asset by ID with canonical ETag', async () => {
      const id = randomUUID();
      const asset: MediaAssetRow = {
        id,
        uploaded_by_user_id: adminStaff.userId,
        purpose: 'product',
        image_url: 'https://cdn.example.com/detail.png',
        thumbnail_url: null,
        mime_type: 'image/png',
        byte_size: 5000,
        thumbnail_bytes: null,
        width: 800,
        height: 600,
        status: 'ready',
        validated_at: new Date(),
        published_at: null,
        updated_at: new Date(),
        created_at: new Date(),
      };
      mediaAssets.set(id, asset);

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/media/${id}`,
        headers: {
          'x-staff-id': adminStaff.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.id).toBe(id);
      expect(body.imageUrl).toBe('https://cdn.example.com/detail.png');
      expect(res.headers.etag).toBeDefined();
    });

    it('returns 404 NOT_FOUND for non-existent asset ID', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/media/${randomUUID()}`,
        headers: {
          'x-staff-id': adminStaff.staffId,
        },
      });

      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('NOT_FOUND');
    });
  });

  describe('5. PATCH /admin/media/:assetId', () => {
    let testAsset: MediaAssetRow;
    let validETag: string;

    beforeEach(() => {
      const id = randomUUID();
      testAsset = {
        id,
        uploaded_by_user_id: adminStaff.userId,
        purpose: 'product',
        image_url: 'https://cdn.example.com/patch-test.webp',
        thumbnail_url: null,
        mime_type: 'image/webp',
        byte_size: 15000,
        thumbnail_bytes: null,
        width: 1200,
        height: 1200,
        status: 'ready',
        validated_at: new Date(),
        published_at: null,
        updated_at: new Date(),
        created_at: new Date(),
      };
      mediaAssets.set(id, testAsset);

      const updatedAtIso = new Date(testAsset.updated_at).toISOString();
      validETag = etagService.computeStateETag('media', testAsset.id, {
        id: testAsset.id,
        status: testAsset.status,
        updated_at: updatedAtIso,
      });
    });

    it('requires If-Match header (returns 428 PRECONDITION_REQUIRED when missing)', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/media/${testAsset.id}`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          status: 'published',
        },
      });

      expect(res.statusCode).toBe(428);
      expect(res.json().error.code).toBe('PRECONDITION_REQUIRED');
    });

    it('enforces optimistic concurrency (returns 412 EDIT_CONFLICT on stale ETag)', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/media/${testAsset.id}`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': '"stale-etag-value"',
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          status: 'published',
        },
      });

      expect(res.statusCode).toBe(412);
      expect(res.json().error.code).toBe('EDIT_CONFLICT');
    });

    it('updates status to published, sets published_at, and returns updated MediaAsset with new ETag', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/media/${testAsset.id}`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': validETag,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          status: 'published',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.status).toBe('published');
      expect(body.publishedAt).toBeDefined();
      expect(res.headers.etag).toBeDefined();
      expect(res.headers.etag).not.toBe(validETag);
    });

    it('rejects attempt to alter immutable URL or content metadata with 422 IMMUTABLE_PROPERTY', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/media/${testAsset.id}`,
        headers: {
          'x-staff-id': adminStaff.staffId,
          'x-csrf-token': csrf,
          'if-match': validETag,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        payload: {
          status: 'published',
          imageUrl: 'https://cdn.example.com/overwrite-attempt.png',
        },
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('VALIDATION_FAILED');
      expect(res.json().error.details[0].code).toBe('IMMUTABLE_PROPERTY');
    });
  });
});
