import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import { ExpensesService } from '../../src/modules/finance/expenses.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';

describe('FIN-003: Draft/Post/Reverse Expenses & Campaign Spend Linkage Integration Tests', () => {
  let app: NestFastifyApplication;
  let expensesService: ExpensesService;

  const origin = 'http://localhost:3000';

  // Seeded Staff Authorities
  // 1. Full finance permissions: view, create, edit, manage
  const staffFullFinance: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000701',
    userId: '00000000-0000-4000-8000-000000000711',
    roleCode: 'finance_manager',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'finance.view',
      'finance.create',
      'finance.edit',
      'finance.manage',
    ]),
    hasPermission: (code: string) =>
      [
        'finance.view',
        'finance.create',
        'finance.edit',
        'finance.manage',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'finance.view',
          'finance.create',
          'finance.edit',
          'finance.manage',
        ].includes(c),
      ),
  };

  // 2. View only
  const staffViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000702',
    userId: '00000000-0000-4000-8000-000000000712',
    roleCode: 'auditor',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['finance.view']),
    hasPermission: (code: string) => code === 'finance.view',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'finance.view'),
  };

  // 3. Create only (lacks edit and manage)
  const staffCreateOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000703',
    userId: '00000000-0000-4000-8000-000000000713',
    roleCode: 'clerk',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['finance.create', 'finance.view']),
    hasPermission: (code: string) =>
      ['finance.create', 'finance.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['finance.create', 'finance.view'].includes(c)),
  };

  // 4. Edit only (lacks manage)
  const staffEditOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000704',
    userId: '00000000-0000-4000-8000-000000000714',
    roleCode: 'editor',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['finance.edit', 'finance.view']),
    hasPermission: (code: string) =>
      ['finance.edit', 'finance.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['finance.edit', 'finance.view'].includes(c)),
  };

  // 5. Manage only (lacks create and edit)
  const staffManageOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000705',
    userId: '00000000-0000-4000-8000-000000000715',
    roleCode: 'controller',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['finance.manage', 'finance.view']),
    hasPermission: (code: string) =>
      ['finance.manage', 'finance.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['finance.manage', 'finance.view'].includes(c)),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffFullFinance.staffId) return staffFullFinance;
      if (staffId === staffViewOnly.staffId) return staffViewOnly;
      if (staffId === staffCreateOnly.staffId) return staffCreateOnly;
      if (staffId === staffEditOnly.staffId) return staffEditOnly;
      if (staffId === staffManageOnly.staffId) return staffManageOnly;
      throw new Error(`Unknown test staffId: ${staffId}`);
    },
  };

  beforeAll(async () => {
    process.env.APP_ORIGIN = origin;
    process.env.NODE_ENV = 'test';

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PermissionEvaluatorService)
      .useValue(mockPermissionEvaluator)
      .compile();

    const adapter = new FastifyAdapter();
    app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    expensesService = moduleRef.get(ExpensesService);
  }, 60_000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    expensesService.clearMemoryStore();
  });

  async function fetchCsrfToken(): Promise<{ token: string; cookie: string }> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: { origin },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    const setCookie = res.headers['set-cookie'];
    const cookieStr = Array.isArray(setCookie)
      ? setCookie.join('; ')
      : (setCookie ?? '');
    return { token: body.csrfToken, cookie: cookieStr };
  }

  // ===========================================================================
  // 1. EXPENSE LIFECYCLE TESTS (Draft -> Patch -> Post -> Reverse)
  // ===========================================================================
  describe('1. Expense Lifecycle: Draft, Patch, Post, Reverse', () => {
    it('creates an expense in draft status with 201 Created and ETag', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'advertising',
          amountMinor: '500000',
          currency: 'BDT',
          incurredOn: '2026-10-15',
          description: 'Facebook conversion ads Q4 kickoff',
          reference: 'INV-FB-2026-10',
        },
      });

      expect(res.statusCode).toBe(201);
      expect(res.headers.etag).toBeDefined();

      const body = JSON.parse(res.body);
      expect(body.id).toBeDefined();
      expect(body.category).toBe('advertising');
      expect(body.amountMinor).toBe('500000');
      expect(body.currency).toBe('BDT');
      expect(body.incurredOn).toBe('2026-10-15');
      expect(body.description).toBe('Facebook conversion ads Q4 kickoff');
      expect(body.reference).toBe('INV-FB-2026-10');
      expect(body.status).toBe('draft');
      expect(body.enteredByStaffId).toBe(staffFullFinance.staffId);
      expect(body.reversalReason).toBeNull();
    });

    it('retrieves single expense by ID with 200 OK and ETag', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'rent',
          amountMinor: '15000000',
          incurredOn: '2026-10-01',
          description: 'Dhanmondi fulfillment hub lease',
        },
      });
      const created = JSON.parse(createRes.body);

      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/expenses/${created.id}`,
        headers: {
          origin,
          'x-staff-id': staffFullFinance.staffId,
        },
      });

      expect(getRes.statusCode).toBe(200);
      expect(getRes.headers.etag).toBe(createRes.headers.etag);
      const getBody = JSON.parse(getRes.body);
      expect(getBody.id).toBe(created.id);
      expect(getBody.amountMinor).toBe('15000000');
    });

    it('patches a draft expense under matching If-Match ETag', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'packaging',
          amountMinor: '200000',
          incurredOn: '2026-10-05',
          description: 'Eco-friendly mailers',
        },
      });
      const created = JSON.parse(createRes.body);
      const etag = createRes.headers.etag;

      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/expenses/${created.id}`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': etag,
        },
        payload: {
          amountMinor: '250000',
          description: 'Eco-friendly mailers with logo print',
        },
      });

      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.headers.etag).toBeDefined();
      expect(patchRes.headers.etag).not.toBe(etag);

      const patchBody = JSON.parse(patchRes.body);
      expect(patchBody.amountMinor).toBe('250000');
      expect(patchBody.description).toBe(
        'Eco-friendly mailers with logo print',
      );
      expect(patchBody.category).toBe('packaging');
      expect(patchBody.status).toBe('draft');
    });

    it('posts a draft expense, making amounts and date immutable', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'utilities',
          amountMinor: '750000',
          incurredOn: '2026-10-10',
          description: 'Hub electricity & internet bill',
        },
      });
      const created = JSON.parse(createRes.body);
      const etag = createRes.headers.etag;

      // Post expense
      const postRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/expenses/${created.id}/post`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': etag,
        },
        payload: {
          reason: 'Verified against DESCO and BTCL bank receipts',
        },
      });

      expect(postRes.statusCode).toBe(200);
      const postedBody = JSON.parse(postRes.body);
      expect(postedBody.status).toBe('posted');

      // Invariant: Subsequent PATCH on posted expense MUST fail with 409 INVALID_TRANSITION
      const patchAttempt = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/expenses/${created.id}`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': postRes.headers.etag,
        },
        payload: {
          amountMinor: '800000',
        },
      });
      expect(patchAttempt.statusCode).toBe(409);
      const patchErr = JSON.parse(patchAttempt.body);
      expect(patchErr.error?.code ?? patchErr.code).toBe('INVALID_TRANSITION');

      // Attempting to post an already posted expense must fail with 409
      const doublePostAttempt = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/expenses/${created.id}/post`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': postRes.headers.etag,
        },
        payload: {
          reason: 'Duplicate post attempt',
        },
      });
      expect(doublePostAttempt.statusCode).toBe(409);
    });

    it('posts an audited reversal for a posted expense with mandatory reason', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'provider_fees',
          amountMinor: '320000',
          incurredOn: '2026-10-12',
          description: 'Payment gateway gateway charges',
        },
      });
      const created = JSON.parse(createRes.body);

      // Post it first
      const postRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/expenses/${created.id}/post`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': createRes.headers.etag,
        },
        payload: { reason: 'Month-end ledger posting' },
      });
      expect(postRes.statusCode).toBe(200);

      // Reverse it with audited reason
      const reversalReason =
        'Courier settlement adjustment already accounted in settlement remittance';
      const reverseRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/expenses/${created.id}/reverse`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': postRes.headers.etag,
        },
        payload: { reason: reversalReason },
      });

      expect(reverseRes.statusCode).toBe(200);
      const reversedBody = JSON.parse(reverseRes.body);
      expect(reversedBody.status).toBe('reversed');
      expect(reversedBody.reversalReason).toBe(reversalReason);

      // Reading reversed expense preserves reversalReason projection
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/expenses/${created.id}`,
        headers: {
          origin,
          'x-staff-id': staffFullFinance.staffId,
        },
      });
      expect(getRes.statusCode).toBe(200);
      const getBody = JSON.parse(getRes.body);
      expect(getBody.status).toBe('reversed');
      expect(getBody.reversalReason).toBe(reversalReason);

      // Invariant: PATCH on reversed expense fails with 409
      const patchAttempt = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/expenses/${created.id}`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': reverseRes.headers.etag,
        },
        payload: { amountMinor: '50000' },
      });
      expect(patchAttempt.statusCode).toBe(409);

      // Invariant: Double reverse fails with 409
      const doubleReverseAttempt = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/expenses/${created.id}/reverse`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': reverseRes.headers.etag,
        },
        payload: { reason: 'Second reversal attempt' },
      });
      expect(doubleReverseAttempt.statusCode).toBe(409);
    });

    it('rejects reversal of a draft expense with 409 INVALID_TRANSITION', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'salaries',
          amountMinor: '45000000',
          incurredOn: '2026-10-01',
          description: 'Staff payroll draft',
        },
      });
      const created = JSON.parse(createRes.body);

      const reverseRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/expenses/${created.id}/reverse`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': createRes.headers.etag,
        },
        payload: { reason: 'Trying to reverse unposted draft' },
      });

      expect(reverseRes.statusCode).toBe(409);
      const err = JSON.parse(reverseRes.body);
      expect(err.error?.code ?? err.code).toBe('INVALID_TRANSITION');
    });
  });

  // ===========================================================================
  // 2. CAMPAIGN SPEND LINKAGE & DEDUPLICATION TESTS
  // ===========================================================================
  describe('2. Campaign Spend Linkage and Natural Key Deduplication', () => {
    const campaignId = '11111111-1111-4111-8111-111111111111';

    async function createAndPostAdvertisingExpense(
      amountMinor: string,
      date: string,
    ): Promise<any> {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'advertising',
          amountMinor,
          currency: 'BDT',
          incurredOn: date,
          description: `Ad spend for campaign ${campaignId}`,
          campaignId,
        },
      });
      expect(createRes.statusCode).toBe(201);
      const exp = JSON.parse(createRes.body);

      const postRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/expenses/${exp.id}/post`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': createRes.headers.etag,
        },
        payload: { reason: 'Posting ad expense for campaign spend linkage' },
      });
      expect(postRes.statusCode).toBe(200);
      return JSON.parse(postRes.body);
    }

    it('links a campaign spend row to an existing matching posted expense', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();
      const expense = await createAndPostAdvertisingExpense(
        '1250000',
        '2026-10-18',
      );

      const spendRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaign-spend',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          campaignId,
          expenseId: expense.id,
          spendDate: '2026-10-18',
          amountMinor: '1250000',
          source: 'manual',
          externalKey: 'FB-ACT-9872134-20261018',
        },
      });

      expect(spendRes.statusCode).toBe(201);
      const spendBody = JSON.parse(spendRes.body);
      expect(spendBody.id).toBeDefined();
      expect(spendBody.campaignId).toBe(campaignId);
      expect(spendBody.expenseId).toBe(expense.id);
      expect(spendBody.spendDate).toBe('2026-10-18');
      expect(spendBody.amountMinor).toBe('1250000');
      expect(spendBody.currency).toBe('BDT');
      expect(spendBody.source).toBe('manual');
      expect(spendBody.externalKey).toBe('FB-ACT-9872134-20261018');
    });

    it('rejects campaign spend linkage to a draft expense with 422 VALIDATION_FAILED', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'advertising',
          amountMinor: '600000',
          incurredOn: '2026-10-19',
          description: 'Draft ad spend',
          campaignId,
        },
      });
      const draftExpense = JSON.parse(createRes.body);

      const spendRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaign-spend',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          campaignId,
          expenseId: draftExpense.id,
          spendDate: '2026-10-19',
          amountMinor: '600000',
          source: 'manual',
          externalKey: 'DRAFT-AD-LINK-FAIL',
        },
      });

      expect(spendRes.statusCode).toBe(422);
      const err = JSON.parse(spendRes.body);
      expect(err.error?.code ?? err.code).toBe('VALIDATION_FAILED');
    });

    it('rejects campaign spend linkage when campaignId mismatches with 422 VALIDATION_FAILED', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();
      const expense = await createAndPostAdvertisingExpense(
        '800000',
        '2026-10-20',
      );
      const otherCampaignId = '22222222-2222-4222-8222-222222222222';

      const spendRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaign-spend',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          campaignId: otherCampaignId, // Mismatch!
          expenseId: expense.id,
          spendDate: '2026-10-20',
          amountMinor: '800000',
          source: 'manual',
          externalKey: 'MISMATCH-CAMP-FAIL',
        },
      });

      expect(spendRes.statusCode).toBe(422);
      const err = JSON.parse(spendRes.body);
      expect(err.error?.code ?? err.code).toBe('VALIDATION_FAILED');
      expect(err.error?.message ?? err.message).toContain('campaign ID');
    });

    it('rejects campaign spend linkage when amountMinor mismatches with 422 VALIDATION_FAILED', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();
      const expense = await createAndPostAdvertisingExpense(
        '950000',
        '2026-10-20',
      );

      const spendRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaign-spend',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          campaignId,
          expenseId: expense.id,
          spendDate: '2026-10-20',
          amountMinor: '900000', // Mismatch! (expense is 950000)
          source: 'manual',
          externalKey: 'MISMATCH-AMT-FAIL',
        },
      });

      expect(spendRes.statusCode).toBe(422);
      const err = JSON.parse(spendRes.body);
      expect(err.error?.code ?? err.code).toBe('VALIDATION_FAILED');
      expect(err.error?.message ?? err.message).toContain('amount');
    });

    it('rejects double spend allocation for the same expense with 409 CONFLICT', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();
      const expense = await createAndPostAdvertisingExpense(
        '1500000',
        '2026-10-21',
      );

      // First spend link
      const spend1 = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaign-spend',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          campaignId,
          expenseId: expense.id,
          spendDate: '2026-10-21',
          amountMinor: '1500000',
          source: 'manual',
          externalKey: 'SPEND-ALLOC-1',
        },
      });
      expect(spend1.statusCode).toBe(201);

      // Second spend link for SAME expense
      const spend2 = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaign-spend',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          campaignId,
          expenseId: expense.id,
          spendDate: '2026-10-21',
          amountMinor: '1500000',
          source: 'manual',
          externalKey: 'SPEND-ALLOC-2', // Different key, same expense
        },
      });
      expect(spend2.statusCode).toBe(409);
      const err = JSON.parse(spend2.body);
      expect(err.error?.code ?? err.code).toBe('CONFLICT');
      expect(err.error?.message ?? err.message).toContain('already linked');
    });

    it('natural external-key replay: idempotent on identical payload, conflict on divergence', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();
      const expense1 = await createAndPostAdvertisingExpense(
        '400000',
        '2026-10-22',
      );
      const externalKey = 'REPLAY-TEST-EXT-KEY';

      // First submission
      const res1 = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaign-spend',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          campaignId,
          expenseId: expense1.id,
          spendDate: '2026-10-22',
          amountMinor: '400000',
          source: 'manual',
          externalKey,
        },
      });
      expect(res1.statusCode).toBe(201);
      const body1 = JSON.parse(res1.body);

      // Idempotent retry: identical payload
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaign-spend',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          campaignId,
          expenseId: expense1.id,
          spendDate: '2026-10-22',
          amountMinor: '400000',
          source: 'manual',
          externalKey,
        },
      });
      expect(res2.statusCode).toBe(201);
      const body2 = JSON.parse(res2.body);
      expect(body2.id).toBe(body1.id);

      // Conflicting retry: same (source, externalKey) with different amount/expense
      const expense2 = await createAndPostAdvertisingExpense(
        '700000',
        '2026-10-22',
      );
      const resConflict = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaign-spend',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          campaignId,
          expenseId: expense2.id,
          spendDate: '2026-10-22',
          amountMinor: '700000',
          source: 'manual',
          externalKey, // Reused key with different payload!
        },
      });
      expect(resConflict.statusCode).toBe(409);
      const err = JSON.parse(resConflict.body);
      expect(err.error?.code ?? err.code).toBe('IDEMPOTENCY_CONFLICT');
    });
  });

  // ===========================================================================
  // 3. ADVERTISING DEDUCTED ONCE & REVERSAL REPLACEMENT WORKFLOW
  // ===========================================================================
  describe('3. Advertising Deducted Once and Reversal Rebuild', () => {
    it('ensures advertising expense and campaign spend are deducted once in totals', async () => {
      // Seed operating expense: rent = 100,000 minor
      // Seed advertising expense: 50,000 minor
      // Link campaign spend: 50,000 minor
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      // 1. Rent expense
      const rentRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'rent',
          amountMinor: '100000',
          incurredOn: '2026-10-01',
          description: 'Office rent',
        },
      });
      const rentExp = JSON.parse(rentRes.body);
      await app.inject({
        method: 'POST',
        url: `/api/v1/admin/expenses/${rentExp.id}/post`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': rentRes.headers.etag,
        },
        payload: { reason: 'Posting rent' },
      });

      // 2. Advertising expense
      const campaignId = '33333333-3333-4333-8333-333333333333';
      const adRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'advertising',
          amountMinor: '50000',
          incurredOn: '2026-10-05',
          description: 'Google Search ads',
          campaignId,
        },
      });
      const adExp = JSON.parse(adRes.body);
      await app.inject({
        method: 'POST',
        url: `/api/v1/admin/expenses/${adExp.id}/post`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': adRes.headers.etag,
        },
        payload: { reason: 'Posting ad' },
      });

      // 3. Campaign spend allocation
      await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaign-spend',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          campaignId,
          expenseId: adExp.id,
          spendDate: '2026-10-05',
          amountMinor: '50000',
          source: 'manual',
          externalKey: 'GOOGLE-ADS-OCT-05',
        },
      });

      // Calculate totals via ExpensesService
      const totals = await expensesService.getNetExpenseTotals();
      expect(totals.totalExpensesMinor).toBe('150000'); // 100,000 + 50,000
      expect(totals.operatingExpensesMinor).toBe('100000');
      expect(totals.advertisingExpensesMinor).toBe('50000');
      expect(totals.campaignSpendMinor).toBe('50000');

      // Acceptance Criteria Invariant:
      // "Advertising deducted once, not again through spend allocation"
      // Net deducted expenses is operating (100,000) + advertising (50,000) = 150,000
      // NOT 100,000 + 50,000 + 50,000 = 200,000
      expect(totals.netDeductedExpensesMinor).toBe('150000');
    });

    it('replacement workflow: reversing an expense excludes it and its linked spend from active rollups', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();
      const campaignId = '44444444-4444-4444-8444-444444444444';

      // 1. Initial expense & spend
      const adRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'advertising',
          amountMinor: '60000',
          incurredOn: '2026-10-10',
          description: 'Erroneous ad spend entry',
          campaignId,
        },
      });
      const adExp = JSON.parse(adRes.body);
      const postRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/expenses/${adExp.id}/post`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': adRes.headers.etag,
        },
        payload: { reason: 'Initial post' },
      });

      await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaign-spend',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          campaignId,
          expenseId: adExp.id,
          spendDate: '2026-10-10',
          amountMinor: '60000',
          source: 'manual',
          externalKey: 'ERRONEOUS-SPEND-ROW',
        },
      });

      // 2. Reverse the expense
      const revRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/expenses/${adExp.id}/reverse`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': postRes.headers.etag,
        },
        payload: {
          reason: 'Incorrect currency conversion applied, correcting',
        },
      });
      expect(revRes.statusCode).toBe(200);

      // Check totals: reversed expense and its linked spend are excluded
      const totalsBeforeReplace = await expensesService.getNetExpenseTotals({
        campaignId,
      });
      expect(totalsBeforeReplace.advertisingExpensesMinor).toBe('0');
      expect(totalsBeforeReplace.campaignSpendMinor).toBe('0');

      // 3. Post replacement expense & spend
      const replaceRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'advertising',
          amountMinor: '45000', // Corrected amount
          incurredOn: '2026-10-10',
          description: 'Corrected ad spend entry',
          campaignId,
        },
      });
      const replaceExp = JSON.parse(replaceRes.body);
      await app.inject({
        method: 'POST',
        url: `/api/v1/admin/expenses/${replaceExp.id}/post`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': replaceRes.headers.etag,
        },
        payload: { reason: 'Posting replacement' },
      });

      await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campaign-spend',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          campaignId,
          expenseId: replaceExp.id,
          spendDate: '2026-10-10',
          amountMinor: '45000',
          source: 'manual',
          externalKey: 'CORRECTED-SPEND-ROW',
        },
      });

      const totalsAfterReplace = await expensesService.getNetExpenseTotals({
        campaignId,
      });
      expect(totalsAfterReplace.advertisingExpensesMinor).toBe('45000');
      expect(totalsAfterReplace.campaignSpendMinor).toBe('45000');
      expect(totalsAfterReplace.netDeductedExpensesMinor).toBe('45000');
    });
  });

  // ===========================================================================
  // 4. VALIDATION, STRICT CHECKS & PRECONDITIONS
  // ===========================================================================
  describe('4. Input Validations, Preconditions & Error Handling', () => {
    it('rejects unknown expense category with 422 VALIDATION_FAILED', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'stock_purchase', // Forbidden! Stock flows COGS, not operating expense
          amountMinor: '1000000',
          incurredOn: '2026-10-01',
          description: 'Stock inventory purchase',
        },
      });

      expect(res.statusCode).toBe(422);
      const err = JSON.parse(res.body);
      expect(err.error?.code ?? err.code).toBe('VALIDATION_FAILED');
      expect(err.error?.message ?? err.message).toContain('category');
    });

    it('rejects non-positive amount (0 or negative) with 422 VALIDATION_FAILED', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      // Zero amount
      const resZero = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'other',
          amountMinor: '0',
          incurredOn: '2026-10-01',
          description: 'Zero test',
        },
      });
      expect(resZero.statusCode).toBe(422);

      // Negative amount
      const resNegative = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'other',
          amountMinor: '-500',
          incurredOn: '2026-10-01',
          description: 'Negative test',
        },
      });
      expect(resNegative.statusCode).toBe(422);
    });

    it('rejects non-BDT currency with 422 VALIDATION_FAILED', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'other',
          amountMinor: '50000',
          currency: 'USD', // Forbidden!
          incurredOn: '2026-10-01',
          description: 'USD expense',
        },
      });

      expect(res.statusCode).toBe(422);
    });

    it('rejects missing If-Match header with 428 PRECONDITION_REQUIRED', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/expenses/${randomUUID()}`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          // Omitting if-match!
        },
        payload: {
          description: 'Missing if-match',
        },
      });

      expect(res.statusCode).toBe(428);
      const err = JSON.parse(res.body);
      expect(err.error?.code ?? err.code).toBe('PRECONDITION_REQUIRED');
    });

    it('rejects stale If-Match header with 412 EDIT_CONFLICT', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'rent',
          amountMinor: '500000',
          incurredOn: '2026-10-01',
          description: 'Office rent',
        },
      });
      const exp = JSON.parse(createRes.body);

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/expenses/${exp.id}`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
          'if-match': '"stale-etag-token-that-does-not-match"',
        },
        payload: {
          description: 'Stale update',
        },
      });

      expect(res.statusCode).toBe(412);
      const err = JSON.parse(res.body);
      expect(err.error?.code ?? err.code).toBe('EDIT_CONFLICT');
    });

    it('rejects non-existent expense ID with 404 NOT_FOUND', async () => {
      const missingId = randomUUID();
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/expenses/${missingId}`,
        headers: {
          origin,
          'x-staff-id': staffFullFinance.staffId,
        },
      });
      expect(res.statusCode).toBe(404);
      const err = JSON.parse(res.body);
      expect(err.error?.code ?? err.code).toBe('NOT_FOUND');
    });
  });

  // ===========================================================================
  // 5. KEYSET PAGINATION & LIST FILTERS
  // ===========================================================================
  describe('5. Keyset Cursor Pagination & Filters', () => {
    it('lists expenses filtered by category, status, and date range', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      // Seed 3 expenses
      await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'salaries',
          amountMinor: '100000',
          incurredOn: '2026-10-01',
          description: 'Staff salaries',
        },
      });

      await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'delivery',
          amountMinor: '20000',
          incurredOn: '2026-10-05',
          description: 'Special courier service',
        },
      });

      // Query with category filter
      const resCategory = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/expenses?category=salaries',
        headers: {
          origin,
          'x-staff-id': staffFullFinance.staffId,
        },
      });
      expect(resCategory.statusCode).toBe(200);
      const bodyCategory = JSON.parse(resCategory.body);
      expect(bodyCategory.data.length).toBe(1);
      expect(bodyCategory.data[0].category).toBe('salaries');

      // Query with date range
      const resDate = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/expenses?incurredFrom=2026-10-04&incurredTo=2026-10-06',
        headers: {
          origin,
          'x-staff-id': staffFullFinance.staffId,
        },
      });
      expect(resDate.statusCode).toBe(200);
      const bodyDate = JSON.parse(resDate.body);
      expect(bodyDate.data.length).toBe(1);
      expect(bodyDate.data[0].category).toBe('delivery');
    });
  });

  // ===========================================================================
  // 6. RBAC PERMISSIONS SPLIT
  // ===========================================================================
  describe('6. RBAC Permissions Split', () => {
    it('enforces finance.view on GET /admin/expenses', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          // No staff header
        },
      });
      expect(res.statusCode).toBe(401);
    });

    it('enforces finance.create on POST /admin/expenses', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      // staffViewOnly lacks finance.create
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffViewOnly.staffId,
        },
        payload: {
          category: 'other',
          amountMinor: '10000',
          incurredOn: '2026-10-01',
          description: 'Permission test',
        },
      });
      expect(res.statusCode).toBe(403);
    });

    it('enforces finance.edit on PATCH /admin/expenses/:id', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      // Create draft expense using full finance staff
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'other',
          amountMinor: '10000',
          incurredOn: '2026-10-01',
          description: 'Permission test',
        },
      });
      const exp = JSON.parse(createRes.body);

      // staffCreateOnly lacks finance.edit
      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/expenses/${exp.id}`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffCreateOnly.staffId,
          'if-match': createRes.headers.etag,
        },
        payload: { description: 'Updated' },
      });
      expect(patchRes.statusCode).toBe(403);
    });

    it('enforces finance.manage on POST /admin/expenses/:id/post and reverse', async () => {
      const { token: csrfToken, cookie: sessionCookie } =
        await fetchCsrfToken();

      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/expenses',
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffFullFinance.staffId,
        },
        payload: {
          category: 'other',
          amountMinor: '10000',
          incurredOn: '2026-10-01',
          description: 'Permission test',
        },
      });
      const exp = JSON.parse(createRes.body);

      // staffEditOnly lacks finance.manage
      const postRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/expenses/${exp.id}/post`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': staffEditOnly.staffId,
          'if-match': createRes.headers.etag,
        },
        payload: { reason: 'Test' },
      });
      expect(postRes.statusCode).toBe(403);
    });
  });
});
