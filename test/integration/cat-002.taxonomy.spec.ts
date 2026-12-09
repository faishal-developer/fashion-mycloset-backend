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
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { PERMISSIONS_CATALOG } from '../../src/modules/identity/permissions.catalog.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import { ETagService } from '../../src/modules/platform/concurrency/etag.service.js';

interface UserRow {
  id: string;
  email_normalized: string | null;
  status: string;
  auth_revision: number;
}

interface StaffProfileRow {
  id: string;
  user_id: string;
  role_id: string;
  display_name: string;
  status: string;
  permission_revision: number;
}

interface StaffRoleRow {
  id: string;
  code: string;
  name: string;
  default_business_access: boolean;
}

interface AuthSessionRow {
  id: string;
  user_id: string;
  refresh_token_hash: string;
  audience: string;
  auth_revision: number;
  expires_at: Date;
  revoked_at: Date | null;
}

interface BrandRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  logo_asset_id: string | null;
  status: 'active' | 'archived';
  created_at: Date;
  updated_at: Date;
}

interface CollectionRow {
  id: string;
  slug: string;
  name_i18n: { en?: string; bn?: string };
  description_i18n: { en?: string; bn?: string };
  status: 'draft' | 'published' | 'archived';
  created_at: Date;
  updated_at: Date;
}

interface CollectionProductRow {
  collection_id: string;
  product_id: string;
  sort_order: number;
}

interface TagRow {
  id: string;
  slug: string;
  label_i18n: { en?: string; bn?: string };
  created_at: Date;
}

interface ProductLinkRow {
  id: string;
  product_id: string;
  related_product_id: string;
  kind: 'related' | 'complementary';
  sort_order: number;
  created_at: Date;
}

interface ProductRow {
  id: string;
  brand_id: string | null;
  primary_category_id: string;
  status: 'draft' | 'published' | 'archived';
  base_cost_minor: number;
  specifications: Record<string, unknown>;
  youtube_video_id: string | null;
  video_thumbnail_asset_id: string | null;
  revision: number;
  published_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface MediaAssetRow {
  id: string;
  image_url: string;
  thumbnail_url: string | null;
  width: number;
  height: number;
  byte_size: number;
}

interface UrlRedirectRow {
  id: string;
  locale: string;
  old_path: string;
  new_path: string;
  status_code: number;
  created_at: Date;
}

describe('CAT-002: Brands, Collections, Tags & Product Links (Integration Tests)', () => {
  let app: NestFastifyApplication;
  let tokenService: TokenService;
  let permissionEvaluatorService: PermissionEvaluatorService;
  let etagService: ETagService;

  // In-memory mock database state
  const users = new Map<string, UserRow>();
  const staffProfiles = new Map<string, StaffProfileRow>();
  const staffRoles = new Map<string, StaffRoleRow>();
  const authSessions = new Map<string, AuthSessionRow>();

  const brands = new Map<string, BrandRow>();
  const collections = new Map<string, CollectionRow>();
  const collectionProducts: CollectionProductRow[] = [];
  const tags = new Map<string, TagRow>();
  const productLinks: ProductLinkRow[] = [];
  const products = new Map<string, ProductRow>();
  const mediaAssets = new Map<string, MediaAssetRow>();
  const urlRedirects = new Map<string, UrlRedirectRow>();

  const auditEvents: Array<Record<string, unknown>> = [];
  const outboxEvents: Array<Record<string, unknown>> = [];

  let adminStaff: {
    userId: string;
    staffId: string;
    accessToken: string;
  };

  let unprivilegedStaff: {
    userId: string;
    staffId: string;
    accessToken: string;
  };

  const handleQuery = async (
    sql: string,
    params: any[] = [],
  ): Promise<{ rows: any[]; rowCount: number }> => {
    const norm = sql.replace(/\s+/g, ' ').trim();

    if (
      norm.startsWith('BEGIN') ||
      norm.startsWith('COMMIT') ||
      norm.startsWith('ROLLBACK') ||
      norm.startsWith('SET LOCAL')
    ) {
      return { rows: [], rowCount: 0 };
    }

    if (norm.includes('pg_advisory_xact_lock')) {
      return { rows: [], rowCount: 1 };
    }

    // 1. Auth session validation
    if (norm.includes('FROM auth_sessions') && norm.includes('WHERE id = $1')) {
      const s = authSessions.get(params[0]);
      return { rows: s ? [{ ...s }] : [], rowCount: s ? 1 : 0 };
    }

    if (norm.includes('FROM users') && norm.includes('WHERE id = $1')) {
      const u = users.get(params[0]);
      return { rows: u ? [{ ...u }] : [], rowCount: u ? 1 : 0 };
    }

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

    if (
      norm.includes('FROM staff_profiles sp') &&
      norm.includes('WHERE sp.id = $1')
    ) {
      const sp = staffProfiles.get(params[0]);
      if (!sp) return { rows: [], rowCount: 0 };
      const role = staffRoles.get(sp.role_id);
      return {
        rows: [
          {
            id: sp.id,
            user_id: sp.user_id,
            role_id: sp.role_id,
            role_code: role?.code || 'admin',
            role: role?.code || 'admin',
            display_name: sp.display_name,
            status: sp.status,
            permission_revision: sp.permission_revision,
          },
        ],
        rowCount: 1,
      };
    }

    if (
      norm.includes('FROM staff_profiles') &&
      norm.includes('WHERE user_id = $1')
    ) {
      const sp = Array.from(staffProfiles.values()).find(
        (p) => p.user_id === params[0],
      );
      return { rows: sp ? [{ ...sp }] : [], rowCount: sp ? 1 : 0 };
    }

    if (norm.includes('FROM staff_roles') && norm.includes('WHERE id = $1')) {
      const r = staffRoles.get(params[0]);
      return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
    }

    // Permissions evaluation
    if (norm.includes('FROM staff_permission_overrides')) {
      return { rows: [], rowCount: 0 };
    }

    if (norm.includes('FROM role_permissions')) {
      const nonGov = PERMISSIONS_CATALOG.filter((p) => !p.governanceOnly).map(
        (p) => ({
          code: p.code,
        }),
      );
      return { rows: nonGov, rowCount: nonGov.length };
    }

    if (
      norm.includes(
        'SELECT code, default_business_access FROM staff_roles WHERE id = $1',
      )
    ) {
      const r = staffRoles.get(params[0]);
      return {
        rows: r
          ? [
              {
                code: r.code,
                default_business_access: r.default_business_access,
              },
            ]
          : [],
        rowCount: r ? 1 : 0,
      };
    }

    if (norm.includes('SELECT code FROM permissions')) {
      return {
        rows: PERMISSIONS_CATALOG.map((p) => ({ code: p.code })),
        rowCount: PERMISSIONS_CATALOG.length,
      };
    }

    // Audit & Outbox
    if (norm.includes('INSERT INTO audit_events')) {
      auditEvents.push({ sql, params });
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes('INSERT INTO outbox_events')) {
      outboxEvents.push({ sql, params });
      return { rows: [], rowCount: 1 };
    }

    // Redirects
    if (norm.includes('INSERT INTO url_redirects')) {
      const oldPath = params[0];
      const newPath = params[1];
      const rec: UrlRedirectRow = {
        id: randomUUID(),
        locale: 'en',
        old_path: oldPath,
        new_path: newPath,
        status_code: 301,
        created_at: new Date(),
      };
      urlRedirects.set(`${rec.locale}:${rec.old_path}`, rec);
      return { rows: [rec], rowCount: 1 };
    }

    // Media Assets queries
    if (norm.includes('FROM media_assets WHERE id = $1')) {
      const ma = mediaAssets.get(params[0]);
      if (!ma) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            id: ma.id,
            image_url: ma.image_url,
            thumbnail_url: ma.thumbnail_url,
            width: ma.width,
            height: ma.height,
            byte_size: ma.byte_size,
          },
        ],
        rowCount: 1,
      };
    }

    // ==========================================
    // BRANDS QUERIES
    // ==========================================
    if (norm.includes('SELECT id FROM brands WHERE slug = $1 AND id <> $2')) {
      const slug = params[0];
      const id = params[1];
      const exists = Array.from(brands.values()).some(
        (b) => b.slug === slug && b.id !== id,
      );
      return {
        rows: exists ? [{ id: 'exists' }] : [],
        rowCount: exists ? 1 : 0,
      };
    }

    if (norm.includes('SELECT id FROM brands WHERE slug = $1')) {
      const slug = params[0];
      const exists = Array.from(brands.values()).some((b) => b.slug === slug);
      return {
        rows: exists ? [{ id: 'exists' }] : [],
        rowCount: exists ? 1 : 0,
      };
    }

    if (norm.includes('INSERT INTO brands')) {
      const name = params[0];
      const slug = params[1];
      const description = params[2];
      const logoAssetId = params[3];
      const status = params[4];
      const brand: BrandRow = {
        id: randomUUID(),
        name,
        slug,
        description,
        logo_asset_id: logoAssetId,
        status,
        created_at: new Date(),
        updated_at: new Date(),
      };
      brands.set(brand.id, brand);
      return { rows: [brand], rowCount: 1 };
    }

    if (norm.includes('FROM brands WHERE id = $1 FOR UPDATE')) {
      const b = brands.get(params[0]);
      return { rows: b ? [{ ...b }] : [], rowCount: b ? 1 : 0 };
    }

    if (norm.includes('UPDATE brands SET')) {
      const name = params[0];
      const slug = params[1];
      const description = params[2];
      const logoAssetId = params[3];
      const status = params[4];
      const id = params[5];
      const b = brands.get(id);
      if (b) {
        b.name = name;
        b.slug = slug;
        b.description = description;
        b.logo_asset_id = logoAssetId;
        b.status = status;
        b.updated_at = new Date();
      }
      return { rows: b ? [{ ...b }] : [], rowCount: b ? 1 : 0 };
    }

    if (
      norm.includes('FROM brands b') &&
      norm.includes("WHERE b.slug = $1 AND b.status = 'active'")
    ) {
      const slug = params[0];
      const b = Array.from(brands.values()).find(
        (br) => br.slug === slug && br.status === 'active',
      );
      if (!b) return { rows: [], rowCount: 0 };
      const ma = b.logo_asset_id ? mediaAssets.get(b.logo_asset_id) : undefined;
      return {
        rows: [
          {
            ...b,
            logo_url: ma?.image_url ?? null,
            logo_thumbnail_url: ma?.thumbnail_url ?? null,
            logo_width: ma?.width ?? null,
            logo_height: ma?.height ?? null,
            logo_byte_size: ma?.byte_size ?? null,
          },
        ],
        rowCount: 1,
      };
    }

    if (norm.includes('FROM brands b') && norm.includes('WHERE b.id = $1')) {
      const id = params[0];
      const b = brands.get(id);
      if (!b) return { rows: [], rowCount: 0 };
      const ma = b.logo_asset_id ? mediaAssets.get(b.logo_asset_id) : undefined;
      return {
        rows: [
          {
            ...b,
            logo_url: ma?.image_url ?? null,
            logo_thumbnail_url: ma?.thumbnail_url ?? null,
            logo_width: ma?.width ?? null,
            logo_height: ma?.height ?? null,
            logo_byte_size: ma?.byte_size ?? null,
          },
        ],
        rowCount: 1,
      };
    }

    if (
      norm.includes('FROM brands b') &&
      norm.includes("b.status = 'active'") &&
      !norm.includes('b.slug = $1')
    ) {
      // Public brands query
      let list = Array.from(brands.values()).filter(
        (b) => b.status === 'active',
      );
      list.sort(
        (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
      );

      if (
        params.length >= 2 &&
        typeof params[0] === 'string' &&
        typeof params[1] === 'string'
      ) {
        const cursorName = params[0];
        const cursorId = params[1];
        list = list.filter(
          (b) =>
            b.name > cursorName || (b.name === cursorName && b.id > cursorId),
        );
      }

      const limit = Number(params[params.length - 1]) || 20;
      const rows = list.slice(0, limit).map((b) => {
        const ma = b.logo_asset_id
          ? mediaAssets.get(b.logo_asset_id)
          : undefined;
        return {
          ...b,
          logo_url: ma?.image_url ?? null,
          logo_thumbnail_url: ma?.thumbnail_url ?? null,
          logo_width: ma?.width ?? null,
          logo_height: ma?.height ?? null,
          logo_byte_size: ma?.byte_size ?? null,
        };
      });
      return { rows, rowCount: rows.length };
    }

    if (norm.includes('FROM brands b') && !norm.includes('b.id = $1')) {
      // Admin brands query
      let list = Array.from(brands.values());
      list.sort(
        (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
      );

      const limit = Number(params[params.length - 1]) || 20;
      const rows = list.slice(0, limit).map((b) => {
        const ma = b.logo_asset_id
          ? mediaAssets.get(b.logo_asset_id)
          : undefined;
        return {
          ...b,
          logo_url: ma?.image_url ?? null,
          logo_thumbnail_url: ma?.thumbnail_url ?? null,
          logo_width: ma?.width ?? null,
          logo_height: ma?.height ?? null,
          logo_byte_size: ma?.byte_size ?? null,
        };
      });
      return { rows, rowCount: rows.length };
    }

    // ==========================================
    // COLLECTIONS QUERIES
    // ==========================================
    if (
      norm.includes('SELECT id FROM collections WHERE slug = $1 AND id <> $2')
    ) {
      const slug = params[0];
      const id = params[1];
      const exists = Array.from(collections.values()).some(
        (c) => c.slug === slug && c.id !== id,
      );
      return {
        rows: exists ? [{ id: 'exists' }] : [],
        rowCount: exists ? 1 : 0,
      };
    }

    if (norm.includes('SELECT id FROM collections WHERE slug = $1')) {
      const slug = params[0];
      const exists = Array.from(collections.values()).some(
        (c) => c.slug === slug,
      );
      return {
        rows: exists ? [{ id: 'exists' }] : [],
        rowCount: exists ? 1 : 0,
      };
    }

    if (norm.includes('INSERT INTO collections')) {
      const slug = params[0];
      const name = JSON.parse(params[1]);
      const description = JSON.parse(params[2]);
      const status = params[3];
      const col: CollectionRow = {
        id: randomUUID(),
        slug,
        name_i18n: name,
        description_i18n: description,
        status,
        created_at: new Date(),
        updated_at: new Date(),
      };
      collections.set(col.id, col);
      return { rows: [col], rowCount: 1 };
    }

    if (norm.includes('FROM collections WHERE id = $1 FOR UPDATE')) {
      const c = collections.get(params[0]);
      return { rows: c ? [{ ...c }] : [], rowCount: c ? 1 : 0 };
    }

    if (
      norm.includes(
        'UPDATE collections SET slug = $1, name_i18n = $2, description_i18n = $3, status = $4, updated_at = NOW() WHERE id = $5',
      )
    ) {
      const slug = params[0];
      const name = JSON.parse(params[1]);
      const description = JSON.parse(params[2]);
      const status = params[3];
      const id = params[4];
      const c = collections.get(id);
      if (c) {
        c.slug = slug;
        c.name_i18n = name;
        c.description_i18n = description;
        c.status = status;
        c.updated_at = new Date();
      }
      return { rows: c ? [{ ...c }] : [], rowCount: c ? 1 : 0 };
    }

    if (
      norm.includes('UPDATE collections SET updated_at = NOW() WHERE id = $1')
    ) {
      const id = params[0];
      const c = collections.get(id);
      if (c) {
        c.updated_at = new Date();
      }
      return { rows: c ? [{ ...c }] : [], rowCount: c ? 1 : 0 };
    }

    if (
      norm.includes('FROM collections c') &&
      norm.includes("WHERE c.slug = $1 AND c.status = 'published'")
    ) {
      const slug = params[0];
      const c = Array.from(collections.values()).find(
        (col) => col.slug === slug && col.status === 'published',
      );
      return { rows: c ? [{ ...c }] : [], rowCount: c ? 1 : 0 };
    }

    if (
      norm.includes('FROM collections c') &&
      norm.includes('WHERE c.id = $1')
    ) {
      const id = params[0];
      const c = collections.get(id);
      if (!c) return { rows: [], rowCount: 0 };
      const productCount = collectionProducts.filter(
        (cp) => cp.collection_id === id,
      ).length;
      return { rows: [{ ...c, product_count: productCount }], rowCount: 1 };
    }

    if (norm.includes('SELECT id FROM collections WHERE id = $1')) {
      const id = params[0];
      const c = collections.get(id);
      return { rows: c ? [{ id: c.id }] : [], rowCount: c ? 1 : 0 };
    }

    if (
      norm.includes(
        'SELECT COUNT(*)::int as count FROM collection_products WHERE collection_id = $1',
      )
    ) {
      const id = params[0];
      const count = collectionProducts.filter(
        (cp) => cp.collection_id === id,
      ).length;
      return { rows: [{ count }], rowCount: 1 };
    }

    if (
      norm.includes('FROM collections c') &&
      norm.includes("c.status = 'published'") &&
      !norm.includes('c.slug = $1')
    ) {
      // Public collections query
      let list = Array.from(collections.values()).filter(
        (c) => c.status === 'published',
      );
      list.sort(
        (a, b) => a.slug.localeCompare(b.slug) || a.id.localeCompare(b.id),
      );

      const limit = Number(params[params.length - 1]) || 20;
      const rows = list.slice(0, limit);
      return { rows, rowCount: rows.length };
    }

    if (
      norm.includes('FROM collections c') &&
      norm.includes('COUNT(cp.product_id)::int AS product_count')
    ) {
      // Admin collections query
      let list = Array.from(collections.values());
      list.sort(
        (a, b) => a.slug.localeCompare(b.slug) || a.id.localeCompare(b.id),
      );

      const limit = Number(params[params.length - 1]) || 20;
      const rows = list.slice(0, limit).map((c) => ({
        ...c,
        product_count: collectionProducts.filter(
          (cp) => cp.collection_id === c.id,
        ).length,
      }));
      return { rows, rowCount: rows.length };
    }

    // Collection products membership
    if (
      norm.includes('FROM collection_products cp') &&
      norm.includes('WHERE cp.collection_id = $1')
    ) {
      const collectionId = params[0];
      const members = collectionProducts
        .filter((cp) => cp.collection_id === collectionId)
        .sort((a, b) => a.sort_order - b.sort_order);

      const rows = members.map((m) => {
        const prod = products.get(m.product_id);
        const br = prod?.brand_id ? brands.get(prod.brand_id) : undefined;
        return {
          id: m.product_id,
          brand_id: prod?.brand_id ?? null,
          primary_category_id: prod?.primary_category_id ?? randomUUID(),
          status: prod?.status ?? 'published',
          brand_name: br?.name ?? null,
          brand_slug: br?.slug ?? null,
          category_slug: 'clothing',
          category_name_i18n: { en: 'Clothing' },
          product_slug: `product-${m.product_id.slice(0, 8)}`,
          product_title: `Test Product ${m.product_id.slice(0, 8)}`,
          image_url: null,
          thumbnail_url: null,
          width: null,
          height: null,
          byte_size: null,
          alt_i18n: null,
          min_price_minor: 150000,
          min_compare_at_minor: 180000,
          sort_order: m.sort_order,
        };
      });

      const limit = Number(params[params.length - 1]) || 20;
      const sliced = rows.slice(0, limit);
      return { rows: sliced, rowCount: sliced.length };
    }

    if (
      norm.includes('DELETE FROM collection_products WHERE collection_id = $1')
    ) {
      const collectionId = params[0];
      const initialLen = collectionProducts.length;
      const remaining = collectionProducts.filter(
        (cp) => cp.collection_id !== collectionId,
      );
      collectionProducts.length = 0;
      collectionProducts.push(...remaining);
      return { rows: [], rowCount: initialLen - remaining.length };
    }

    if (
      norm.includes(
        'INSERT INTO collection_products (collection_id, product_id, sort_order)',
      )
    ) {
      const collectionId = params[0];
      let inserted = 0;
      for (let i = 1; i < params.length; i += 2) {
        collectionProducts.push({
          collection_id: collectionId,
          product_id: params[i],
          sort_order: params[i + 1],
        });
        inserted++;
      }
      return { rows: [], rowCount: inserted };
    }

    // ==========================================
    // TAGS QUERIES
    // ==========================================
    if (norm.includes('SELECT id FROM tags WHERE slug = $1 AND id <> $2')) {
      const slug = params[0];
      const id = params[1];
      const exists = Array.from(tags.values()).some(
        (t) => t.slug === slug && t.id !== id,
      );
      return {
        rows: exists ? [{ id: 'exists' }] : [],
        rowCount: exists ? 1 : 0,
      };
    }

    if (norm.includes('SELECT id FROM tags WHERE slug = $1')) {
      const slug = params[0];
      const exists = Array.from(tags.values()).some((t) => t.slug === slug);
      return {
        rows: exists ? [{ id: 'exists' }] : [],
        rowCount: exists ? 1 : 0,
      };
    }

    if (norm.includes('INSERT INTO tags')) {
      const slug = params[0];
      const label = JSON.parse(params[1]);
      const tag: TagRow = {
        id: randomUUID(),
        slug,
        label_i18n: label,
        created_at: new Date(),
      };
      tags.set(tag.id, tag);
      return { rows: [tag], rowCount: 1 };
    }

    if (
      norm.includes('FROM tags WHERE id = $1 FOR UPDATE') ||
      norm.includes('FROM tags WHERE id = $1')
    ) {
      const t = tags.get(params[0]);
      return { rows: t ? [{ ...t }] : [], rowCount: t ? 1 : 0 };
    }

    if (
      norm.includes('UPDATE tags SET slug = $1, label_i18n = $2 WHERE id = $3')
    ) {
      const slug = params[0];
      const label = JSON.parse(params[1]);
      const id = params[2];
      const t = tags.get(id);
      if (t) {
        t.slug = slug;
        t.label_i18n = label;
      }
      return { rows: t ? [{ ...t }] : [], rowCount: t ? 1 : 0 };
    }

    if (norm.includes('FROM tags t')) {
      let list = Array.from(tags.values());
      list.sort(
        (a, b) => a.slug.localeCompare(b.slug) || a.id.localeCompare(b.id),
      );
      const limit = Number(params[params.length - 1]) || 20;
      const rows = list.slice(0, limit);
      return { rows, rowCount: rows.length };
    }

    // ==========================================
    // PRODUCTS & PRODUCT LINKS QUERIES
    // ==========================================
    if (norm.includes('SELECT id FROM products WHERE id = ANY($1::uuid[])')) {
      const requestedIds: string[] = params[0] || [];
      const found = requestedIds
        .filter((id) => products.has(id))
        .map((id) => ({ id }));
      return { rows: found, rowCount: found.length };
    }

    if (
      norm.includes('FROM products WHERE id = $1 FOR UPDATE') ||
      norm.includes('FROM products WHERE id = $1')
    ) {
      const p = products.get(params[0]);
      return { rows: p ? [{ ...p }] : [], rowCount: p ? 1 : 0 };
    }

    if (
      norm.includes(
        'UPDATE products SET revision = $1, updated_at = NOW() WHERE id = $2',
      )
    ) {
      const newRev = params[0];
      const id = params[1];
      const p = products.get(id);
      if (p) {
        p.revision = Number(newRev);
        p.updated_at = new Date();
      }
      return { rows: p ? [{ ...p }] : [], rowCount: p ? 1 : 0 };
    }

    if (norm.includes('FROM product_links WHERE product_id = $1')) {
      const productId = params[0];
      const links = productLinks
        .filter((pl) => pl.product_id === productId)
        .sort((a, b) => a.sort_order - b.sort_order);
      return { rows: links, rowCount: links.length };
    }

    if (norm.includes('DELETE FROM product_links WHERE product_id = $1')) {
      const productId = params[0];
      const initialLen = productLinks.length;
      const remaining = productLinks.filter(
        (pl) => pl.product_id !== productId,
      );
      productLinks.length = 0;
      productLinks.push(...remaining);
      return { rows: [], rowCount: initialLen - remaining.length };
    }

    if (
      norm.includes(
        'INSERT INTO product_links (product_id, related_product_id, kind, sort_order)',
      )
    ) {
      const productId = params[0];
      const insertedRows: ProductLinkRow[] = [];
      for (let i = 1; i < params.length; i += 3) {
        const link: ProductLinkRow = {
          id: randomUUID(),
          product_id: productId,
          related_product_id: params[i],
          kind: params[i + 1],
          sort_order: params[i + 2],
          created_at: new Date(),
        };
        productLinks.push(link);
        insertedRows.push(link);
      }
      return { rows: insertedRows, rowCount: insertedRows.length };
    }

    return { rows: [], rowCount: 0 };
  };

  const mockDbService = {
    isConfigured: () => true,
    client: () => ({
      query: handleQuery,
      connect: async () => ({ query: handleQuery, release: () => {} }),
      on: () => {},
    }),
    pool: {
      query: handleQuery,
      connect: async () => ({ query: handleQuery, release: () => {} }),
      on: () => {},
    },
    getPool: () => mockDbService.pool as any,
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
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(DatabaseService)
      .useValue(mockDbService)
      .compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ bodyLimit: 65536 }),
    );

    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    tokenService = app.get(TokenService);
    permissionEvaluatorService = app.get(PermissionEvaluatorService);
    etagService = app.get(ETagService);
  }, 60000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  }, 30000);

  beforeEach(() => {
    permissionEvaluatorService.clearCache();
    users.clear();
    staffProfiles.clear();
    staffRoles.clear();
    authSessions.clear();

    brands.clear();
    collections.clear();
    collectionProducts.length = 0;
    tags.clear();
    productLinks.length = 0;
    products.clear();
    mediaAssets.clear();
    urlRedirects.clear();
    auditEvents.length = 0;
    outboxEvents.length = 0;

    // Roles
    const adminRole: StaffRoleRow = {
      id: 'role-admin',
      code: 'admin',
      name: 'Admin',
      default_business_access: true,
    };
    const makerRole: StaffRoleRow = {
      id: 'role-maker',
      code: 'maker_agent',
      name: 'Maker Agent',
      default_business_access: false,
    };
    staffRoles.set(adminRole.id, adminRole);
    staffRoles.set(makerRole.id, makerRole);

    // Admin user & staff
    const aUser: UserRow = {
      id: randomUUID(),
      email_normalized: 'admin@clothmart.com',
      status: 'active',
      auth_revision: 1,
    };
    users.set(aUser.id, aUser);

    const aStaff: StaffProfileRow = {
      id: randomUUID(),
      user_id: aUser.id,
      role_id: adminRole.id,
      display_name: 'Admin Staff',
      status: 'active',
      permission_revision: 1,
    };
    staffProfiles.set(aStaff.id, aStaff);

    const aSession: AuthSessionRow = {
      id: randomUUID(),
      user_id: aUser.id,
      refresh_token_hash: 'hash-admin',
      audience: 'staff',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000),
      revoked_at: null,
    };
    authSessions.set(aSession.id, aSession);

    const { accessToken: aToken } = tokenService.issueTokenPair({
      userId: aUser.id,
      sessionId: aSession.id,
      audience: 'staff',
      authRevision: 1,
      staffId: aStaff.id,
      permissionRevision: 1,
    });

    adminStaff = {
      userId: aUser.id,
      staffId: aStaff.id,
      accessToken: aToken,
    };

    // Unprivileged user & staff
    const mUser: UserRow = {
      id: randomUUID(),
      email_normalized: 'maker@clothmart.com',
      status: 'active',
      auth_revision: 1,
    };
    users.set(mUser.id, mUser);

    const mStaff: StaffProfileRow = {
      id: randomUUID(),
      user_id: mUser.id,
      role_id: makerRole.id,
      display_name: 'Maker Staff',
      status: 'active',
      permission_revision: 1,
    };
    staffProfiles.set(mStaff.id, mStaff);

    const mSession: AuthSessionRow = {
      id: randomUUID(),
      user_id: mUser.id,
      refresh_token_hash: 'hash-maker',
      audience: 'staff',
      auth_revision: 1,
      expires_at: new Date(Date.now() + 86400000),
      revoked_at: null,
    };
    authSessions.set(mSession.id, mSession);

    const { accessToken: mToken } = tokenService.issueTokenPair({
      userId: mUser.id,
      sessionId: mSession.id,
      audience: 'staff',
      authRevision: 1,
      staffId: mStaff.id,
      permissionRevision: 1,
    });

    unprivilegedStaff = {
      userId: mUser.id,
      staffId: mStaff.id,
      accessToken: mToken,
    };
  });

  const getCsrfToken = async (
    audience: 'customer' | 'staff' = 'staff',
  ): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/session/csrf?audience=${audience}`,
      headers: { origin: 'http://localhost:3000' },
    });
    const body = JSON.parse(res.body);
    return body.csrfToken;
  };

  describe('1. Brand Public Endpoints (C300 Cache-Control)', () => {
    it('GET /api/v1/catalog/brands returns active brands with Cache-Control C300', async () => {
      // Seed active brand and archived brand
      const bActive: BrandRow = {
        id: randomUUID(),
        name: 'Aarong',
        slug: 'aarong',
        description: 'Authentic crafts',
        logo_asset_id: null,
        status: 'active',
        created_at: new Date(),
        updated_at: new Date(),
      };
      const bArchived: BrandRow = {
        id: randomUUID(),
        name: 'Old Brand',
        slug: 'old-brand',
        description: 'Archived brand',
        logo_asset_id: null,
        status: 'archived',
        created_at: new Date(),
        updated_at: new Date(),
      };
      brands.set(bActive.id, bActive);
      brands.set(bArchived.id, bArchived);

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/brands',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('public, max-age=300');
      const body = JSON.parse(res.body);
      expect(body.data).toHaveLength(1);
      expect(body.data[0].slug).toBe('aarong');
      expect(body.data[0].logo).toBeNull();
    });

    it('GET /api/v1/catalog/brands/:slug returns active brand and 404 for archived', async () => {
      const bActive: BrandRow = {
        id: randomUUID(),
        name: 'Sailor',
        slug: 'sailor',
        description: 'Casual wear',
        logo_asset_id: null,
        status: 'active',
        created_at: new Date(),
        updated_at: new Date(),
      };
      const bArchived: BrandRow = {
        id: randomUUID(),
        name: 'Dead Brand',
        slug: 'dead-brand',
        description: null,
        logo_asset_id: null,
        status: 'archived',
        created_at: new Date(),
        updated_at: new Date(),
      };
      brands.set(bActive.id, bActive);
      brands.set(bArchived.id, bArchived);

      // Active
      const resActive = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/brands/sailor',
      });
      expect(resActive.statusCode).toBe(200);
      expect(resActive.headers['cache-control']).toBe('public, max-age=300');
      const bodyActive = JSON.parse(resActive.body);
      expect(bodyActive.name).toBe('Sailor');

      // Archived -> 404
      const resArchived = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/brands/dead-brand',
      });
      expect(resArchived.statusCode).toBe(404);
    });
  });

  describe('2. Brand Admin Lifecycle & 301 URL Redirects', () => {
    it('enforces catalog.view permission on GET /api/v1/admin/brands', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/brands',
        headers: {
          authorization: `Bearer ${unprivilegedStaff.accessToken}`,
        },
      });
      expect(res.statusCode).toBe(403);
    });

    it('POST /api/v1/admin/brands creates brand with ETag and audit log', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/brands',
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        payload: {
          name: 'Apex Footwear',
          slug: 'apex-footwear',
          description: 'Finest leather footwear.',
        },
      });

      expect(res.statusCode).toBe(201);
      expect(res.headers.etag).toBeDefined();
      const body = JSON.parse(res.body);
      expect(body.name).toBe('Apex Footwear');
      expect(body.status).toBe('active');

      // Verify audit and outbox
      expect(auditEvents.length).toBeGreaterThan(0);
      expect(outboxEvents.length).toBeGreaterThan(0);
    });

    it('PATCH /api/v1/admin/brands/:brandId handles ETag concurrency, slug changes & 301 redirects', async () => {
      const brand: BrandRow = {
        id: randomUUID(),
        name: 'Yellow Clothing',
        slug: 'yellow-clothing',
        description: 'Trendy fashion',
        logo_asset_id: null,
        status: 'active',
        created_at: new Date(),
        updated_at: new Date(),
      };
      brands.set(brand.id, brand);

      const csrf = await getCsrfToken('staff');

      // 1. Missing If-Match -> 428 PRECONDITION_REQUIRED
      const resMissing = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/brands/${brand.id}`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        payload: { name: 'Yellow New' },
      });
      expect(resMissing.statusCode).toBe(428);

      // 2. Fetch GET to obtain valid ETag
      const resGet = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/brands/${brand.id}`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
        },
      });
      expect(resGet.statusCode).toBe(200);
      const validETag = resGet.headers.etag as string;

      // 3. Stale If-Match -> 412 EDIT_CONFLICT
      const resStale = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/brands/${brand.id}`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
          'if-match': '"stale-etag-value"',
        },
        payload: { name: 'Yellow New' },
      });
      expect(resStale.statusCode).toBe(412);

      // 4. Successful update changing slug: creates 301 redirect in url_redirects
      const resUpdate = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/brands/${brand.id}`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
          'if-match': validETag,
        },
        payload: {
          slug: 'yellow-fashion',
        },
      });
      expect(resUpdate.statusCode).toBe(200);
      const bodyUpdate = JSON.parse(resUpdate.body);
      expect(bodyUpdate.slug).toBe('yellow-fashion');

      // Verify permanent 301 redirect created
      const redirectKey = 'en:/catalog/brands/yellow-clothing';
      expect(urlRedirects.has(redirectKey)).toBe(true);
      expect(urlRedirects.get(redirectKey)?.new_path).toBe(
        '/catalog/brands/yellow-fashion',
      );
      expect(urlRedirects.get(redirectKey)?.status_code).toBe(301);
    });
  });

  describe('3. Collection Public & Admin Endpoints', () => {
    it('GET /api/v1/catalog/collections returns published collections with C300', async () => {
      const colPublished: CollectionRow = {
        id: randomUUID(),
        slug: 'winter-warmth',
        name_i18n: { en: 'Winter Warmth', bn: 'শীতকালীন পোশাক' },
        description_i18n: { en: 'Jackets and hoodies' },
        status: 'published',
        created_at: new Date(),
        updated_at: new Date(),
      };
      const colDraft: CollectionRow = {
        id: randomUUID(),
        slug: 'spring-preview',
        name_i18n: { en: 'Spring Preview' },
        description_i18n: {},
        status: 'draft',
        created_at: new Date(),
        updated_at: new Date(),
      };
      collections.set(colPublished.id, colPublished);
      collections.set(colDraft.id, colDraft);

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/catalog/collections?locale=bn',
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('public, max-age=300');
      const body = JSON.parse(res.body);
      expect(body.data).toHaveLength(1);
      expect(body.data[0].slug).toBe('winter-warmth');
      expect(body.data[0].name).toBe('শীতকালীন পোশাক');
    });

    it('POST /api/v1/admin/collections creates collection with default draft status', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/collections',
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        payload: {
          slug: 'boishakhi-mela',
          name: { en: 'Boishakhi Mela', bn: 'বৈশাখী মেলা' },
          description: { en: 'New Year specials' },
        },
      });

      expect(res.statusCode).toBe(201);
      expect(res.headers.etag).toBeDefined();
      const body = JSON.parse(res.body);
      expect(body.status).toBe('draft');
      expect(body.slug).toBe('boishakhi-mela');
    });

    it('PUT /api/v1/admin/collections/:collectionId/products replaces products atomically (Cap 500)', async () => {
      const col: CollectionRow = {
        id: randomUUID(),
        slug: 'curated-picks',
        name_i18n: { en: 'Curated Picks' },
        description_i18n: {},
        status: 'published',
        created_at: new Date(),
        updated_at: new Date(),
      };
      collections.set(col.id, col);

      // Seed 2 products
      const p1: ProductRow = {
        id: randomUUID(),
        brand_id: null,
        primary_category_id: randomUUID(),
        status: 'published',
        base_cost_minor: 1000,
        specifications: {},
        youtube_video_id: null,
        video_thumbnail_asset_id: null,
        revision: 1,
        published_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      };
      const p2: ProductRow = {
        id: randomUUID(),
        brand_id: null,
        primary_category_id: randomUUID(),
        status: 'published',
        base_cost_minor: 1200,
        specifications: {},
        youtube_video_id: null,
        video_thumbnail_asset_id: null,
        revision: 1,
        published_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      };
      products.set(p1.id, p1);
      products.set(p2.id, p2);

      // Obtain ETag
      const resGet = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/collections/${col.id}`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
        },
      });
      const etag = resGet.headers.etag as string;

      const csrf = await getCsrfToken('staff');

      // Put products
      const resPut = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/collections/${col.id}/products`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
          'if-match': etag,
        },
        payload: {
          items: [
            { productId: p1.id, sortOrder: 1 },
            { productId: p2.id, sortOrder: 2 },
          ],
        },
      });

      expect(resPut.statusCode).toBe(200);
      const bodyPut = JSON.parse(resPut.body);
      expect(bodyPut.productCount).toBe(2);

      // GET products returns the 2 members
      const resMembers = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/collections/${col.id}/products`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
        },
      });
      expect(resMembers.statusCode).toBe(200);
      const bodyMembers = JSON.parse(resMembers.body);
      expect(bodyMembers.data).toHaveLength(2);
      expect(bodyMembers.data[0].id).toBe(p1.id);
      expect(bodyMembers.data[1].id).toBe(p2.id);
    });
  });

  describe('4. Tag Admin Endpoints', () => {
    it('POST /api/v1/admin/tags creates tag with unique slug', async () => {
      const csrf = await getCsrfToken('staff');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/tags',
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        payload: {
          slug: 'pure-linen',
          label: { en: 'Pure Linen', bn: 'খাঁটি লিনেন' },
        },
      });

      expect(res.statusCode).toBe(201);
      expect(res.headers.etag).toBeDefined();
      const body = JSON.parse(res.body);
      expect(body.slug).toBe('pure-linen');

      // Duplicate slug -> 422
      const resDup = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/tags',
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        payload: {
          slug: 'pure-linen',
          label: { en: 'Pure Linen Duplicate' },
        },
      });
      expect(resDup.statusCode).toBe(422);
    });

    it('PATCH /api/v1/admin/tags/:tagId updates label and enforces ETag', async () => {
      const tag: TagRow = {
        id: randomUUID(),
        slug: 'cotton-poly',
        label_i18n: { en: 'Cotton Poly' },
        created_at: new Date(),
      };
      tags.set(tag.id, tag);

      const csrf = await getCsrfToken('staff');
      const etag = etagService.computeStateETag('tag', tag.id, {
        slug: tag.slug,
        label: tag.label_i18n,
        createdAt: tag.created_at.toISOString(),
      });

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/tags/${tag.id}`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
          'if-match': etag,
        },
        payload: {
          label: { en: 'Cotton Poly Blend', bn: 'সুতি পলিয়েস্টার ব্লেন্ড' },
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.label.en).toBe('Cotton Poly Blend');
    });
  });

  describe('5. Product Cross-Links PUT Endpoint (Cap 16, Kind, No Self-Links)', () => {
    it('PUT /api/v1/admin/products/:productId/links atomically replaces links, increments revision ETag', async () => {
      const mainProduct: ProductRow = {
        id: randomUUID(),
        brand_id: null,
        primary_category_id: randomUUID(),
        status: 'published',
        base_cost_minor: 2000,
        specifications: {},
        youtube_video_id: null,
        video_thumbnail_asset_id: null,
        revision: 1,
        published_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      };
      const related1: ProductRow = {
        id: randomUUID(),
        brand_id: null,
        primary_category_id: randomUUID(),
        status: 'published',
        base_cost_minor: 2200,
        specifications: {},
        youtube_video_id: null,
        video_thumbnail_asset_id: null,
        revision: 1,
        published_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      };
      const complementary1: ProductRow = {
        id: randomUUID(),
        brand_id: null,
        primary_category_id: randomUUID(),
        status: 'published',
        base_cost_minor: 500,
        specifications: {},
        youtube_video_id: null,
        video_thumbnail_asset_id: null,
        revision: 1,
        published_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      };
      products.set(mainProduct.id, mainProduct);
      products.set(related1.id, related1);
      products.set(complementary1.id, complementary1);

      const csrf = await getCsrfToken('staff');
      const validRevisionETag = etagService.computeRevisionETag(
        'product',
        mainProduct.id,
        1,
      );

      // 1. Missing If-Match -> 428
      const resMissing = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/products/${mainProduct.id}/links`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        payload: {
          items: [
            { relatedProductId: related1.id, kind: 'related', sortOrder: 1 },
          ],
        },
      });
      expect(resMissing.statusCode).toBe(428);

      // 2. Self-link rejection -> 422
      const resSelf = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/products/${mainProduct.id}/links`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
          'if-match': validRevisionETag,
        },
        payload: {
          items: [
            { relatedProductId: mainProduct.id, kind: 'related', sortOrder: 1 },
          ],
        },
      });
      expect(resSelf.statusCode).toBe(422);

      // 3. Target product not found -> 422
      const resMissingTarget = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/products/${mainProduct.id}/links`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
          'if-match': validRevisionETag,
        },
        payload: {
          items: [
            { relatedProductId: randomUUID(), kind: 'related', sortOrder: 1 },
          ],
        },
      });
      expect(resMissingTarget.statusCode).toBe(422);

      // 4. Successful replacement
      const resSuccess = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/products/${mainProduct.id}/links`,
        headers: {
          authorization: `Bearer ${adminStaff.accessToken}`,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
          'if-match': validRevisionETag,
        },
        payload: {
          items: [
            { relatedProductId: related1.id, kind: 'related', sortOrder: 1 },
            {
              relatedProductId: complementary1.id,
              kind: 'complementary',
              sortOrder: 2,
            },
          ],
        },
      });

      expect(resSuccess.statusCode).toBe(200);
      const bodySuccess = JSON.parse(resSuccess.body);
      expect(bodySuccess.revision).toBe(2);
      expect(bodySuccess.links).toHaveLength(2);

      // Check new ETag corresponds to rev 2
      const expectedNewETag = etagService.computeRevisionETag(
        'product',
        mainProduct.id,
        2,
      );
      expect(resSuccess.headers.etag).toBe(expectedNewETag);

      // Verify audit and outbox
      expect(
        auditEvents.some((e) =>
          JSON.stringify(e.params).includes('catalog.product_links_updated'),
        ),
      ).toBe(true);
      expect(
        outboxEvents.some((e) =>
          JSON.stringify(e.params).includes('catalog.product_changed'),
        ),
      ).toBe(true);
    });
  });
});
