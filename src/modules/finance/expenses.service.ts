import { Injectable, Logger } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { canonicalizeJson } from '../platform/command/canonical-digest.util.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type {
  ExpenseRecord,
  CampaignSpendRecord,
  ExpenseInput,
  PatchExpenseInput,
  PostExpenseInput,
  ReverseExpenseInput,
  ExpenseView,
  ExpenseListQuery,
  CampaignSpendInput,
  CampaignSpendView,
  CampaignSpendListQuery,
  ExpenseCreationResult,
  ExpenseMutationResult,
  CampaignSpendCreationResult,
} from './expenses.types.js';

interface ExpenseIdempotencyEntry {
  hash: string;
  result: ExpenseCreationResult;
}

interface CampaignSpendIdempotencyEntry {
  hash: string;
  result: CampaignSpendCreationResult;
}

@Injectable()
export class ExpensesService {
  private readonly logger = new Logger(ExpensesService.name);

  // In-Memory Simulation state for testing & fallback
  private readonly memoryExpenses = new Map<string, ExpenseRecord>();
  private readonly memoryCampaignSpend = new Map<string, CampaignSpendRecord>();
  private readonly memoryReversalReasons = new Map<string, string>();
  private readonly expenseIdempotencyStore = new Map<string, ExpenseIdempotencyEntry>();
  private readonly spendIdempotencyStore = new Map<string, CampaignSpendIdempotencyEntry>();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
  ) { }

  clearMemoryStore(): void {
    this.memoryExpenses.clear();
    this.memoryCampaignSpend.clear();
    this.memoryReversalReasons.clear();
    this.expenseIdempotencyStore.clear();
    this.spendIdempotencyStore.clear();
  }

  clearMemory(): void {
    this.clearMemoryStore();
  }

  getMemoryExpenses(): ExpenseRecord[] {
    return Array.from(this.memoryExpenses.values());
  }

  getMemoryCampaignSpends(): CampaignSpendRecord[] {
    return Array.from(this.memoryCampaignSpend.values());
  }

  computeExpenseETag(expense: ExpenseRecord): string {
    const incurredOnStr =
      typeof expense.incurred_on === 'string'
        ? expense.incurred_on.slice(0, 10)
        : expense.incurred_on.toISOString().slice(0, 10);

    const paidAtStr = expense.paid_at
      ? typeof expense.paid_at === 'string'
        ? expense.paid_at
        : expense.paid_at.toISOString()
      : '';

    return this.etagService.computeStateETag('expense', expense.id, {
      id: expense.id,
      status: expense.status,
      amountMinor: expense.amount_minor.toString(),
      category: expense.category,
      incurredOn: incurredOnStr,
      description: expense.description,
      reference: expense.reference ?? '',
      paidAt: paidAtStr,
      campaignId: expense.campaign_id ?? '',
      orderId: expense.order_id ?? '',
    });
  }

  // ---------------------------------------------------------------------------
  // PUBLIC DISPATCH METHODS: EXPENSES
  // ---------------------------------------------------------------------------

  async createExpense(
    input: ExpenseInput,
    staff: EffectiveStaffAuthority,
    idempotencyKey?: string,
  ): Promise<ExpenseCreationResult> {
    if (this.db.isConfigured()) {
      return this.createExpenseDb(input, staff, idempotencyKey);
    }
    return this.createExpenseMemory(input, staff, idempotencyKey);
  }

  async getExpenseById(
    expenseId: string,
  ): Promise<{ expenseView: ExpenseView; expenseETag: string }> {
    if (this.db.isConfigured()) {
      return this.getExpenseByIdDb(expenseId);
    }
    return this.getExpenseByIdMemory(expenseId);
  }

  async patchExpense(
    expenseId: string,
    ifMatch: string,
    input: PatchExpenseInput,
    staff: EffectiveStaffAuthority,
  ): Promise<ExpenseMutationResult> {
    if (this.db.isConfigured()) {
      return this.patchExpenseDb(expenseId, ifMatch, input, staff);
    }
    return this.patchExpenseMemory(expenseId, ifMatch, input, staff);
  }

  async postExpense(
    expenseId: string,
    ifMatch: string,
    input: PostExpenseInput,
    staff: EffectiveStaffAuthority,
  ): Promise<ExpenseMutationResult> {
    if (this.db.isConfigured()) {
      return this.postExpenseDb(expenseId, ifMatch, input, staff);
    }
    return this.postExpenseMemory(expenseId, ifMatch, input, staff);
  }

  async reverseExpense(
    expenseId: string,
    ifMatch: string,
    input: ReverseExpenseInput,
    staff: EffectiveStaffAuthority,
  ): Promise<ExpenseMutationResult> {
    if (this.db.isConfigured()) {
      return this.reverseExpenseDb(expenseId, ifMatch, input, staff);
    }
    return this.reverseExpenseMemory(expenseId, ifMatch, input, staff);
  }

  async listExpenses(query: ExpenseListQuery): Promise<Page<ExpenseView>> {
    const limit = this.cursorService.resolvePageLimit(query.limit, {
      default: 20,
      max: 100,
    });
    if (this.db.isConfigured()) {
      return this.listExpensesDb(query, limit);
    }
    return this.listExpensesMemory(query, limit);
  }

  // ---------------------------------------------------------------------------
  // PUBLIC DISPATCH METHODS: CAMPAIGN SPEND
  // ---------------------------------------------------------------------------

  async createCampaignSpend(
    input: CampaignSpendInput,
    staff: EffectiveStaffAuthority,
    idempotencyKey?: string,
  ): Promise<CampaignSpendCreationResult> {
    if (this.db.isConfigured()) {
      return this.createCampaignSpendDb(input, staff, idempotencyKey);
    }
    return this.createCampaignSpendMemory(input, staff, idempotencyKey);
  }

  async listCampaignSpend(query: CampaignSpendListQuery): Promise<Page<CampaignSpendView>> {
    const limit = this.cursorService.resolvePageLimit(query.limit, {
      default: 20,
      max: 100,
    });
    if (this.db.isConfigured()) {
      return this.listCampaignSpendDb(query, limit);
    }
    return this.listCampaignSpendMemory(query, limit);
  }

  async getNetExpenseTotals(options?: {
    campaignId?: string;
    incurredFrom?: string;
    incurredTo?: string;
  }): Promise<{
    totalExpensesMinor: string;
    advertisingExpensesMinor: string;
    campaignSpendMinor: string;
    operatingExpensesMinor: string;
    netDeductedExpensesMinor: string;
  }> {
    if (this.db.isConfigured()) {
      return this.getNetExpenseTotalsDb(options);
    }
    return this.getNetExpenseTotalsMemory(options);
  }

  // ---------------------------------------------------------------------------
  // IN-MEMORY ENGINE: EXPENSES
  // ---------------------------------------------------------------------------

  private createExpenseMemory(
    input: ExpenseInput,
    staff: EffectiveStaffAuthority,
    idempotencyKey?: string,
  ): ExpenseCreationResult {
    const payloadHash = createHash('sha256')
      .update(canonicalizeJson(input))
      .digest('hex');

    if (idempotencyKey) {
      const scopeKey = `${staff.staffId}:expense.create:${idempotencyKey}`;
      const existing = this.expenseIdempotencyStore.get(scopeKey);
      if (existing) {
        if (existing.hash === payloadHash) {
          return {
            ...existing.result,
            isReplay: true,
          };
        }
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: `Idempotency-Key '${idempotencyKey}' was previously used with different parameters.`,
        });
      }
    }

    const id = randomUUID();
    const now = new Date();
    const record: ExpenseRecord = {
      id,
      category: input.category,
      amount_minor: BigInt(input.amountMinor),
      currency: input.currency ?? 'BDT',
      incurred_on: input.incurredOn,
      paid_at: input.paidAt ? new Date(input.paidAt) : null,
      campaign_id: input.campaignId ?? null,
      order_id: input.orderId ?? null,
      entered_by_staff_id: staff.staffId,
      reference: input.reference ?? null,
      description: input.description,
      status: 'draft',
      created_at: now,
    };

    this.memoryExpenses.set(id, record);

    const expenseView = this.mapToExpenseView(record, null);
    const expenseETag = this.computeExpenseETag(record);
    const result: ExpenseCreationResult = {
      expenseView,
      expenseETag,
      isReplay: false,
    };

    if (idempotencyKey) {
      const scopeKey = `${staff.staffId}:expense.create:${idempotencyKey}`;
      this.expenseIdempotencyStore.set(scopeKey, {
        hash: payloadHash,
        result,
      });
    }

    return result;
  }

  private getExpenseByIdMemory(
    expenseId: string,
  ): { expenseView: ExpenseView; expenseETag: string } {
    const record = this.memoryExpenses.get(expenseId);
    if (!record) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Expense '${expenseId}' not found.`,
      });
    }
    const reversalReason = this.memoryReversalReasons.get(expenseId) ?? null;
    return {
      expenseView: this.mapToExpenseView(record, reversalReason),
      expenseETag: this.computeExpenseETag(record),
    };
  }

  private patchExpenseMemory(
    expenseId: string,
    ifMatch: string,
    input: PatchExpenseInput,
    _staff: EffectiveStaffAuthority,
  ): ExpenseMutationResult {
    const current = this.memoryExpenses.get(expenseId);
    if (!current) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Expense '${expenseId}' not found.`,
      });
    }

    const currentETag = this.computeExpenseETag(current);
    this.etagService.validateIfMatch(ifMatch, currentETag);

    if (current.status !== 'draft') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: 'Only draft expenses can be modified. Posted and reversed expenses are immutable.',
      });
    }

    const updated: ExpenseRecord = {
      ...current,
      category: input.category ?? current.category,
      amount_minor: input.amountMinor ? BigInt(input.amountMinor) : current.amount_minor,
      currency: input.currency ?? current.currency,
      incurred_on: input.incurredOn ?? current.incurred_on,
      description: input.description ?? current.description,
      paid_at:
        input.paidAt !== undefined
          ? input.paidAt
            ? new Date(input.paidAt)
            : null
          : current.paid_at,
      campaign_id:
        input.campaignId !== undefined ? input.campaignId : current.campaign_id,
      order_id: input.orderId !== undefined ? input.orderId : current.order_id,
      reference: input.reference !== undefined ? input.reference : current.reference,
    };

    this.memoryExpenses.set(expenseId, updated);

    return {
      expenseView: this.mapToExpenseView(updated, null),
      expenseETag: this.computeExpenseETag(updated),
    };
  }

  private postExpenseMemory(
    expenseId: string,
    ifMatch: string,
    _input: PostExpenseInput,
    _staff: EffectiveStaffAuthority,
  ): ExpenseMutationResult {
    const current = this.memoryExpenses.get(expenseId);
    if (!current) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Expense '${expenseId}' not found.`,
      });
    }

    const currentETag = this.computeExpenseETag(current);
    this.etagService.validateIfMatch(ifMatch, currentETag);

    if (current.status !== 'draft') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: 'Only draft expenses can be posted.',
      });
    }

    const updated: ExpenseRecord = {
      ...current,
      status: 'posted',
    };

    this.memoryExpenses.set(expenseId, updated);

    return {
      expenseView: this.mapToExpenseView(updated, null),
      expenseETag: this.computeExpenseETag(updated),
    };
  }

  private reverseExpenseMemory(
    expenseId: string,
    ifMatch: string,
    input: ReverseExpenseInput,
    _staff: EffectiveStaffAuthority,
  ): ExpenseMutationResult {
    const current = this.memoryExpenses.get(expenseId);
    if (!current) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Expense '${expenseId}' not found.`,
      });
    }

    const currentETag = this.computeExpenseETag(current);
    this.etagService.validateIfMatch(ifMatch, currentETag);

    if (current.status !== 'posted') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: 'Only posted expenses can be reversed.',
      });
    }

    const updated: ExpenseRecord = {
      ...current,
      status: 'reversed',
    };

    this.memoryExpenses.set(expenseId, updated);
    this.memoryReversalReasons.set(expenseId, input.reason.trim());

    return {
      expenseView: this.mapToExpenseView(updated, input.reason.trim()),
      expenseETag: this.computeExpenseETag(updated),
    };
  }

  private listExpensesMemory(
    query: ExpenseListQuery,
    limit: number,
  ): Page<ExpenseView> {
    let list = Array.from(this.memoryExpenses.values());

    if (query.category) {
      list = list.filter((e) => e.category === query.category);
    }
    if (query.status) {
      list = list.filter((e) => e.status === query.status);
    }
    const fromDate = query.incurredFrom ?? query.dateFrom;
    if (fromDate) {
      list = list.filter(
        (e) => (typeof e.incurred_on === 'string' ? e.incurred_on.slice(0, 10) : e.incurred_on.toISOString().slice(0, 10)) >= fromDate,
      );
    }
    const toDate = query.incurredTo ?? query.dateTo;
    if (toDate) {
      list = list.filter(
        (e) => (typeof e.incurred_on === 'string' ? e.incurred_on.slice(0, 10) : e.incurred_on.toISOString().slice(0, 10)) <= toDate,
      );
    }

    // Sort incurred_on DESC, id DESC
    list.sort((a, b) => {
      const aDate = typeof a.incurred_on === 'string' ? a.incurred_on.slice(0, 10) : a.incurred_on.toISOString().slice(0, 10);
      const bDate = typeof b.incurred_on === 'string' ? b.incurred_on.slice(0, 10) : b.incurred_on.toISOString().slice(0, 10);
      const diff = bDate.localeCompare(aDate);
      if (diff !== 0) return diff;
      return b.id.localeCompare(a.id);
    });

    let startIndex = 0;
    if (query.cursor) {
      try {
        const decoded = this.cursorService.decodeAndValidateCursor(query.cursor);
        const found = list.findIndex((e) => e.id === decoded.lastId);
        if (found >= 0) {
          startIndex = found + 1;
        }
      } catch {
        // Fallback simple base64 or ignore
      }
    }

    const items = list.slice(startIndex, startIndex + limit + 1);
    return this.cursorService.buildPage<ExpenseView>(
      items.map((e) => this.mapToExpenseView(e, this.memoryReversalReasons.get(e.id) ?? null)),
      limit,
      (lastItem) => ({
        sort: 'incurred_on:desc,id:desc',
        lastValue: lastItem.incurredOn,
        lastId: lastItem.id,
      }),
    );
  }

  // ---------------------------------------------------------------------------
  // IN-MEMORY ENGINE: CAMPAIGN SPEND
  // ---------------------------------------------------------------------------

  private createCampaignSpendMemory(
    input: CampaignSpendInput,
    staff: EffectiveStaffAuthority,
    idempotencyKey?: string,
  ): CampaignSpendCreationResult {
    const payloadHash = createHash('sha256')
      .update(canonicalizeJson(input))
      .digest('hex');

    if (idempotencyKey) {
      const scopeKey = `${staff.staffId}:campaign_spend.create:${idempotencyKey}`;
      const existing = this.spendIdempotencyStore.get(scopeKey);
      if (existing) {
        if (existing.hash === payloadHash) {
          return {
            ...existing.result,
            isReplay: true,
          };
        }
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: `Idempotency-Key '${idempotencyKey}' was previously used with different parameters.`,
        });
      }
    }

    // 1. Natural key check: (source, external_key)
    for (const record of this.memoryCampaignSpend.values()) {
      if (record.source === input.source && record.external_key === input.externalKey) {
        const isMatch =
          record.campaign_id === input.campaignId &&
          record.expense_id === input.expenseId &&
          (typeof record.spend_date === 'string'
            ? record.spend_date.slice(0, 10)
            : record.spend_date.toISOString().slice(0, 10)) === input.spendDate &&
          record.amount_minor.toString() === input.amountMinor.toString();

        if (isMatch) {
          return {
            campaignSpendView: this.mapToCampaignSpendView(record),
            isReplay: true,
          };
        }
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: `Campaign spend natural key (${input.source}, ${input.externalKey}) already exists with different payload.`,
        });
      }
    }

    // 2. One matching expense per row: unique (expense_id)
    for (const record of this.memoryCampaignSpend.values()) {
      if (record.expense_id === input.expenseId) {
        throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
          message: `Expense '${input.expenseId}' is already linked to a campaign spend row.`,
        });
      }
    }

    // 3. Backing expense validation
    const expense = this.memoryExpenses.get(input.expenseId);
    if (!expense) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Linked expense '${input.expenseId}' was not found.`,
      });
    }

    if (expense.status !== 'posted') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Campaign spend can only be linked to a posted expense. Current status: ${expense.status}.`,
      });
    }

    if (expense.campaign_id !== input.campaignId) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Linked expense campaign ID '${expense.campaign_id}' does not match spend campaign ID '${input.campaignId}'.`,
      });
    }

    if (expense.amount_minor.toString() !== input.amountMinor.toString()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Linked expense amount '${expense.amount_minor}' does not match spend amount '${input.amountMinor}'.`,
      });
    }

    if (expense.currency !== 'BDT') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Expense currency must be BDT.',
      });
    }

    const id = randomUUID();
    const now = new Date();
    const spendRecord: CampaignSpendRecord = {
      id,
      campaign_id: input.campaignId,
      expense_id: input.expenseId,
      spend_date: input.spendDate,
      amount_minor: BigInt(input.amountMinor),
      currency: 'BDT',
      source: input.source,
      external_key: input.externalKey,
      created_at: now,
    };

    this.memoryCampaignSpend.set(id, spendRecord);

    const campaignSpendView = this.mapToCampaignSpendView(spendRecord);
    const result: CampaignSpendCreationResult = {
      campaignSpendView,
      isReplay: false,
    };

    if (idempotencyKey) {
      const scopeKey = `${staff.staffId}:campaign_spend.create:${idempotencyKey}`;
      this.spendIdempotencyStore.set(scopeKey, {
        hash: payloadHash,
        result,
      });
    }

    return result;
  }

  private listCampaignSpendMemory(
    query: CampaignSpendListQuery,
    limit: number,
  ): Page<CampaignSpendView> {
    let list = Array.from(this.memoryCampaignSpend.values());

    if (query.campaignId) {
      list = list.filter((s) => s.campaign_id === query.campaignId);
    }
    const fromDate = query.spendDateFrom ?? query.dateFrom;
    if (fromDate) {
      list = list.filter(
        (s) => (typeof s.spend_date === 'string' ? s.spend_date.slice(0, 10) : s.spend_date.toISOString().slice(0, 10)) >= fromDate,
      );
    }
    const toDate = query.spendDateTo ?? query.dateTo;
    if (toDate) {
      list = list.filter(
        (s) => (typeof s.spend_date === 'string' ? s.spend_date.slice(0, 10) : s.spend_date.toISOString().slice(0, 10)) <= toDate,
      );
    }

    // Sort spend_date DESC, id DESC
    list.sort((a, b) => {
      const aDate = typeof a.spend_date === 'string' ? a.spend_date.slice(0, 10) : a.spend_date.toISOString().slice(0, 10);
      const bDate = typeof b.spend_date === 'string' ? b.spend_date.slice(0, 10) : b.spend_date.toISOString().slice(0, 10);
      const diff = bDate.localeCompare(aDate);
      if (diff !== 0) return diff;
      return b.id.localeCompare(a.id);
    });

    let startIndex = 0;
    if (query.cursor) {
      try {
        const decoded = this.cursorService.decodeAndValidateCursor(query.cursor);
        const found = list.findIndex((s) => s.id === decoded.lastId);
        if (found >= 0) {
          startIndex = found + 1;
        }
      } catch {
        // Fallback
      }
    }

    const items = list.slice(startIndex, startIndex + limit + 1);
    return this.cursorService.buildPage<CampaignSpendView>(
      items.map((s) => this.mapToCampaignSpendView(s)),
      limit,
      (lastItem) => ({
        sort: 'spend_date:desc,id:desc',
        lastValue: lastItem.spendDate,
        lastId: lastItem.id,
      }),
    );
  }

  private getNetExpenseTotalsMemory(options?: {
    campaignId?: string;
    incurredFrom?: string;
    incurredTo?: string;
  }): {
    totalExpensesMinor: string;
    advertisingExpensesMinor: string;
    campaignSpendMinor: string;
    operatingExpensesMinor: string;
    netDeductedExpensesMinor: string;
  } {
    let expenses = Array.from(this.memoryExpenses.values()).filter((e) => e.status === 'posted');
    if (options?.campaignId) {
      expenses = expenses.filter((e) => e.campaign_id === options.campaignId);
    }
    if (options?.incurredFrom) {
      expenses = expenses.filter(
        (e) => (typeof e.incurred_on === 'string' ? e.incurred_on.slice(0, 10) : e.incurred_on.toISOString().slice(0, 10)) >= options.incurredFrom!,
      );
    }
    if (options?.incurredTo) {
      expenses = expenses.filter(
        (e) => (typeof e.incurred_on === 'string' ? e.incurred_on.slice(0, 10) : e.incurred_on.toISOString().slice(0, 10)) <= options.incurredTo!,
      );
    }

    let total = 0n;
    let advertising = 0n;
    let operating = 0n;

    for (const exp of expenses) {
      const amt = BigInt(exp.amount_minor);
      total += amt;
      if (exp.category === 'advertising') {
        advertising += amt;
      } else {
        operating += amt;
      }
    }

    // Campaign spend linked to posted expenses
    let spendList = Array.from(this.memoryCampaignSpend.values());
    if (options?.campaignId) {
      spendList = spendList.filter((s) => s.campaign_id === options.campaignId);
    }

    let campaignSpendTotal = 0n;
    for (const spend of spendList) {
      const exp = this.memoryExpenses.get(spend.expense_id);
      if (exp && exp.status === 'posted') {
        campaignSpendTotal += BigInt(spend.amount_minor);
      }
    }

    // Invariant: advertising is deducted once (advertising + operating == total)
    const netDeducted = operating + advertising;

    return {
      totalExpensesMinor: total.toString(),
      advertisingExpensesMinor: advertising.toString(),
      campaignSpendMinor: campaignSpendTotal.toString(),
      operatingExpensesMinor: operating.toString(),
      netDeductedExpensesMinor: netDeducted.toString(),
    };
  }

  // ---------------------------------------------------------------------------
  // DATABASE ENGINE: EXPENSES
  // ---------------------------------------------------------------------------

  private async createExpenseDb(
    input: ExpenseInput,
    staff: EffectiveStaffAuthority,
    idempotencyKey?: string,
  ): Promise<ExpenseCreationResult> {
    const payloadHash = createHash('sha256')
      .update(canonicalizeJson(input))
      .digest('hex');

    if (idempotencyKey) {
      const scopeKey = `${staff.staffId}:expense.create:${idempotencyKey}`;
      const existing = this.expenseIdempotencyStore.get(scopeKey);
      if (existing) {
        if (existing.hash === payloadHash) {
          return {
            ...existing.result,
            isReplay: true,
          };
        }
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: `Idempotency-Key '${idempotencyKey}' was previously used with different parameters.`,
        });
      }
    }

    const id = randomUUID();
    const currency = input.currency ?? 'BDT';
    const amountMinor = BigInt(input.amountMinor);

    const res = await this.db.query<ExpenseRecord>(
      `INSERT INTO expenses (
        id, category, amount_minor, currency, incurred_on, paid_at,
        campaign_id, order_id, entered_by_staff_id, reference, description,
        status, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'draft', NOW())
      RETURNING *;`,
      [
        id,
        input.category,
        amountMinor.toString(),
        currency,
        input.incurredOn,
        input.paidAt ?? null,
        input.campaignId ?? null,
        input.orderId ?? null,
        staff.staffId,
        input.reference ?? null,
        input.description,
      ],
    );

    const record = res.rows[0];
    const expenseView = this.mapToExpenseView(record, null);
    const expenseETag = this.computeExpenseETag(record);
    const result: ExpenseCreationResult = {
      expenseView,
      expenseETag,
      isReplay: false,
    };

    if (idempotencyKey) {
      const scopeKey = `${staff.staffId}:expense.create:${idempotencyKey}`;
      this.expenseIdempotencyStore.set(scopeKey, {
        hash: payloadHash,
        result,
      });
    }

    return result;
  }

  private async getExpenseByIdDb(
    expenseId: string,
  ): Promise<{ expenseView: ExpenseView; expenseETag: string }> {
    const res = await this.db.query<ExpenseRecord>(
      `SELECT * FROM expenses WHERE id = $1;`,
      [expenseId],
    );
    if (res.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Expense '${expenseId}' not found.`,
      });
    }
    const record = res.rows[0];
    let reversalReason: string | null = null;
    if (record.status === 'reversed') {
      const auditRes = await this.db.query<{ reason: string | null }>(
        `SELECT reason FROM audit_events
         WHERE resource_type = 'expense' AND resource_identity = $1 AND action = 'finance.expense_reversed'
         ORDER BY occurred_at DESC LIMIT 1;`,
        [expenseId],
      );
      if (auditRes.rows.length > 0) {
        reversalReason = auditRes.rows[0].reason;
      }
    }

    return {
      expenseView: this.mapToExpenseView(record, reversalReason),
      expenseETag: this.computeExpenseETag(record),
    };
  }

  private async patchExpenseDb(
    expenseId: string,
    ifMatch: string,
    input: PatchExpenseInput,
    _staff: EffectiveStaffAuthority,
  ): Promise<ExpenseMutationResult> {
    return this.uow.withTransaction(async (ctx) => {
      const res = await ctx.client.query<ExpenseRecord>(
        `SELECT * FROM expenses WHERE id = $1 FOR UPDATE;`,
        [expenseId],
      );
      if (res.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Expense '${expenseId}' not found.`,
        });
      }
      const current = res.rows[0];
      const currentETag = this.computeExpenseETag(current);
      this.etagService.validateIfMatch(ifMatch, currentETag);

      if (current.status !== 'draft') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: 'Only draft expenses can be modified. Posted and reversed expenses are immutable.',
        });
      }

      const category = input.category ?? current.category;
      const amountMinor = input.amountMinor ? input.amountMinor : current.amount_minor.toString();
      const currency = input.currency ?? current.currency;
      const incurredOn = input.incurredOn ?? current.incurred_on;
      const description = input.description ?? current.description;
      const paidAt =
        input.paidAt !== undefined
          ? input.paidAt
            ? new Date(input.paidAt)
            : null
          : current.paid_at;
      const campaignId =
        input.campaignId !== undefined ? input.campaignId : current.campaign_id;
      const orderId = input.orderId !== undefined ? input.orderId : current.order_id;
      const reference =
        input.reference !== undefined ? input.reference : current.reference;

      const updateRes = await ctx.client.query<ExpenseRecord>(
        `UPDATE expenses SET
          category = $2,
          amount_minor = $3,
          currency = $4,
          incurred_on = $5,
          description = $6,
          paid_at = $7,
          campaign_id = $8,
          order_id = $9,
          reference = $10
        WHERE id = $1
        RETURNING *;`,
        [
          expenseId,
          category,
          amountMinor,
          currency,
          incurredOn,
          description,
          paidAt,
          campaignId,
          orderId,
          reference,
        ],
      );

      const updated = updateRes.rows[0];
      return {
        expenseView: this.mapToExpenseView(updated, null),
        expenseETag: this.computeExpenseETag(updated),
      };
    });
  }

  private async postExpenseDb(
    expenseId: string,
    ifMatch: string,
    input: PostExpenseInput,
    staff: EffectiveStaffAuthority,
  ): Promise<ExpenseMutationResult> {
    return this.uow.withTransaction(async (ctx) => {
      const res = await ctx.client.query<ExpenseRecord>(
        `SELECT * FROM expenses WHERE id = $1 FOR UPDATE;`,
        [expenseId],
      );
      if (res.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Expense '${expenseId}' not found.`,
        });
      }
      const current = res.rows[0];
      const currentETag = this.computeExpenseETag(current);
      this.etagService.validateIfMatch(ifMatch, currentETag);

      if (current.status !== 'draft') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: 'Only draft expenses can be posted.',
        });
      }

      const updateRes = await ctx.client.query<ExpenseRecord>(
        `UPDATE expenses SET status = 'posted' WHERE id = $1 RETURNING *;`,
        [expenseId],
      );
      const updated = updateRes.rows[0];

      // Insert audit event
      await ctx.client.query(
        `INSERT INTO audit_events (
          id, actor_user_id, actor_snapshot, action, resource_type, resource_identity,
          reason, correlation_id, occurred_at, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW());`,
        [
          randomUUID(),
          staff.userId,
          JSON.stringify({ staffId: staff.staffId, role: staff.roleCode }),
          'finance.expense_posted',
          'expense',
          expenseId,
          input.reason ?? null,
          randomUUID(),
        ],
      );

      return {
        expenseView: this.mapToExpenseView(updated, null),
        expenseETag: this.computeExpenseETag(updated),
      };
    });
  }

  private async reverseExpenseDb(
    expenseId: string,
    ifMatch: string,
    input: ReverseExpenseInput,
    staff: EffectiveStaffAuthority,
  ): Promise<ExpenseMutationResult> {
    return this.uow.withTransaction(async (ctx) => {
      const res = await ctx.client.query<ExpenseRecord>(
        `SELECT * FROM expenses WHERE id = $1 FOR UPDATE;`,
        [expenseId],
      );
      if (res.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Expense '${expenseId}' not found.`,
        });
      }
      const current = res.rows[0];
      const currentETag = this.computeExpenseETag(current);
      this.etagService.validateIfMatch(ifMatch, currentETag);

      if (current.status !== 'posted') {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: 'Only posted expenses can be reversed.',
        });
      }

      const updateRes = await ctx.client.query<ExpenseRecord>(
        `UPDATE expenses SET status = 'reversed' WHERE id = $1 RETURNING *;`,
        [expenseId],
      );
      const updated = updateRes.rows[0];

      // Insert audit event
      await ctx.client.query(
        `INSERT INTO audit_events (
          id, actor_user_id, actor_snapshot, action, resource_type, resource_identity,
          reason, correlation_id, occurred_at, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW());`,
        [
          randomUUID(),
          staff.userId,
          JSON.stringify({ staffId: staff.staffId, role: staff.roleCode }),
          'finance.expense_reversed',
          'expense',
          expenseId,
          input.reason.trim(),
          randomUUID(),
        ],
      );

      return {
        expenseView: this.mapToExpenseView(updated, input.reason.trim()),
        expenseETag: this.computeExpenseETag(updated),
      };
    });
  }

  private async listExpensesDb(
    query: ExpenseListQuery,
    limit: number,
  ): Promise<Page<ExpenseView>> {
    const params: unknown[] = [limit + 1];
    const whereClauses: string[] = [];

    if (query.category) {
      params.push(query.category);
      whereClauses.push(`category = $${params.length}`);
    }
    if (query.status) {
      params.push(query.status);
      whereClauses.push(`status = $${params.length}`);
    }
    const fromDate = query.incurredFrom ?? query.dateFrom;
    if (fromDate) {
      params.push(fromDate);
      whereClauses.push(`incurred_on >= $${params.length}`);
    }
    const toDate = query.incurredTo ?? query.dateTo;
    if (toDate) {
      params.push(toDate);
      whereClauses.push(`incurred_on <= $${params.length}`);
    }

    if (query.cursor) {
      try {
        const decoded = this.cursorService.decodeAndValidateCursor(query.cursor);
        if (decoded && decoded.lastValue && decoded.lastId) {
          params.push(decoded.lastValue, decoded.lastId);
          whereClauses.push(
            `(incurred_on, id) < ($${params.length - 1}, $${params.length})`,
          );
        }
      } catch {
        // Fallback
      }
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const sql = `
      SELECT * FROM expenses
      ${whereSql}
      ORDER BY incurred_on DESC, id DESC
      LIMIT $1;
    `;

    const res = await this.db.query<ExpenseRecord>(sql, params);
    const items = res.rows.map((r) => this.mapToExpenseView(r, null));

    return this.cursorService.buildPage<ExpenseView>(items, limit, (lastItem) => ({
      sort: 'incurred_on:desc,id:desc',
      lastValue: lastItem.incurredOn,
      lastId: lastItem.id,
    }));
  }

  // ---------------------------------------------------------------------------
  // DATABASE ENGINE: CAMPAIGN SPEND
  // ---------------------------------------------------------------------------

  private async createCampaignSpendDb(
    input: CampaignSpendInput,
    staff: EffectiveStaffAuthority,
    idempotencyKey?: string,
  ): Promise<CampaignSpendCreationResult> {
    return this.uow.withTransaction(async (ctx) => {
      // 1. Natural key check (source, external_key)
      const existingKeyRes = await ctx.client.query<CampaignSpendRecord>(
        `SELECT * FROM campaign_spend WHERE source = $1 AND external_key = $2;`,
        [input.source, input.externalKey],
      );

      if (existingKeyRes.rows.length > 0) {
        const existing = existingKeyRes.rows[0];
        const spendDateStr =
          typeof existing.spend_date === 'string'
            ? existing.spend_date.slice(0, 10)
            : existing.spend_date.toISOString().slice(0, 10);

        const isMatch =
          existing.campaign_id === input.campaignId &&
          existing.expense_id === input.expenseId &&
          spendDateStr === input.spendDate &&
          existing.amount_minor.toString() === input.amountMinor.toString();

        if (isMatch) {
          return {
            campaignSpendView: this.mapToCampaignSpendView(existing),
            isReplay: true,
          };
        }
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: `Campaign spend natural key (${input.source}, ${input.externalKey}) already exists with different payload.`,
        });
      }

      // 2. Unique (expense_id) check
      const existingExpenseRes = await ctx.client.query<CampaignSpendRecord>(
        `SELECT * FROM campaign_spend WHERE expense_id = $1;`,
        [input.expenseId],
      );
      if (existingExpenseRes.rows.length > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
          message: `Expense '${input.expenseId}' is already linked to a campaign spend row.`,
        });
      }

      // 3. Backing expense check
      const expRes = await ctx.client.query<ExpenseRecord>(
        `SELECT * FROM expenses WHERE id = $1 FOR SHARE;`,
        [input.expenseId],
      );
      if (expRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Linked expense '${input.expenseId}' was not found.`,
        });
      }

      const expense = expRes.rows[0];
      if (expense.status !== 'posted') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Campaign spend can only be linked to a posted expense. Current status: ${expense.status}.`,
        });
      }

      if (expense.campaign_id !== input.campaignId) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Linked expense campaign ID '${expense.campaign_id}' does not match spend campaign ID '${input.campaignId}'.`,
        });
      }

      if (expense.amount_minor.toString() !== input.amountMinor.toString()) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Linked expense amount '${expense.amount_minor}' does not match spend amount '${input.amountMinor}'.`,
        });
      }

      if (expense.currency !== 'BDT') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Expense currency must be BDT.',
        });
      }

      const id = randomUUID();
      const insertRes = await ctx.client.query<CampaignSpendRecord>(
        `INSERT INTO campaign_spend (
          id, campaign_id, expense_id, spend_date, amount_minor, currency,
          source, external_key, created_at
        ) VALUES ($1, $2, $3, $4, $5, 'BDT', $6, $7, NOW())
        RETURNING *;`,
        [
          id,
          input.campaignId,
          input.expenseId,
          input.spendDate,
          input.amountMinor,
          input.source,
          input.externalKey,
        ],
      );

      const record = insertRes.rows[0];
      return {
        campaignSpendView: this.mapToCampaignSpendView(record),
        isReplay: false,
      };
    });
  }

  private async listCampaignSpendDb(
    query: CampaignSpendListQuery,
    limit: number,
  ): Promise<Page<CampaignSpendView>> {
    const params: unknown[] = [limit + 1];
    const whereClauses: string[] = [];

    if (query.campaignId) {
      params.push(query.campaignId);
      whereClauses.push(`campaign_id = $${params.length}`);
    }
    const fromDate = query.spendDateFrom ?? query.dateFrom;
    if (fromDate) {
      params.push(fromDate);
      whereClauses.push(`spend_date >= $${params.length}`);
    }
    const toDate = query.spendDateTo ?? query.dateTo;
    if (toDate) {
      params.push(toDate);
      whereClauses.push(`spend_date <= $${params.length}`);
    }

    if (query.cursor) {
      try {
        const decoded = this.cursorService.decodeAndValidateCursor(query.cursor);
        if (decoded && decoded.lastValue && decoded.lastId) {
          params.push(decoded.lastValue, decoded.lastId);
          whereClauses.push(
            `(spend_date, id) < ($${params.length - 1}, $${params.length})`,
          );
        }
      } catch {
        // Fallback
      }
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const sql = `
      SELECT * FROM campaign_spend
      ${whereSql}
      ORDER BY spend_date DESC, id DESC
      LIMIT $1;
    `;

    const res = await this.db.query<CampaignSpendRecord>(sql, params);
    const items = res.rows.map((r) => this.mapToCampaignSpendView(r));

    return this.cursorService.buildPage<CampaignSpendView>(items, limit, (lastItem) => ({
      sort: 'spend_date:desc,id:desc',
      lastValue: lastItem.spendDate,
      lastId: lastItem.id,
    }));
  }

  private async getNetExpenseTotalsDb(options?: {
    campaignId?: string;
    incurredFrom?: string;
    incurredTo?: string;
  }): Promise<{
    totalExpensesMinor: string;
    advertisingExpensesMinor: string;
    campaignSpendMinor: string;
    operatingExpensesMinor: string;
    netDeductedExpensesMinor: string;
  }> {
    const params: unknown[] = [];
    const whereClauses: string[] = ["status = 'posted'"];

    if (options?.campaignId) {
      params.push(options.campaignId);
      whereClauses.push(`campaign_id = $${params.length}`);
    }
    if (options?.incurredFrom) {
      params.push(options.incurredFrom);
      whereClauses.push(`incurred_on >= $${params.length}`);
    }
    if (options?.incurredTo) {
      params.push(options.incurredTo);
      whereClauses.push(`incurred_on <= $${params.length}`);
    }

    const whereSql = `WHERE ${whereClauses.join(' AND ')}`;
    const sql = `
      SELECT
        COALESCE(SUM(amount_minor), 0) AS total,
        COALESCE(SUM(CASE WHEN category = 'advertising' THEN amount_minor ELSE 0 END), 0) AS advertising,
        COALESCE(SUM(CASE WHEN category != 'advertising' THEN amount_minor ELSE 0 END), 0) AS operating
      FROM expenses
      ${whereSql};
    `;

    const res = await this.db.query<{
      total: string;
      advertising: string;
      operating: string;
    }>(sql, params);

    const total = BigInt(res.rows[0]?.total ?? 0);
    const advertising = BigInt(res.rows[0]?.advertising ?? 0);
    const operating = BigInt(res.rows[0]?.operating ?? 0);

    // Spend sum
    const spendParams: unknown[] = [];
    const spendWhere: string[] = ["e.status = 'posted'"];
    if (options?.campaignId) {
      spendParams.push(options.campaignId);
      spendWhere.push(`cs.campaign_id = $${spendParams.length}`);
    }

    const spendSql = `
      SELECT COALESCE(SUM(cs.amount_minor), 0) AS spend_total
      FROM campaign_spend cs
      JOIN expenses e ON cs.expense_id = e.id
      WHERE ${spendWhere.join(' AND ')};
    `;

    const spendRes = await this.db.query<{ spend_total: string }>(spendSql, spendParams);
    const spendTotal = BigInt(spendRes.rows[0]?.spend_total ?? 0);

    const netDeducted = operating + advertising;

    return {
      totalExpensesMinor: total.toString(),
      advertisingExpensesMinor: advertising.toString(),
      campaignSpendMinor: spendTotal.toString(),
      operatingExpensesMinor: operating.toString(),
      netDeductedExpensesMinor: netDeducted.toString(),
    };
  }

  // ---------------------------------------------------------------------------
  // HELPER MAPPERS
  // ---------------------------------------------------------------------------

  private mapToExpenseView(
    record: ExpenseRecord,
    reversalReason: string | null,
  ): ExpenseView {
    const incurredOn =
      typeof record.incurred_on === 'string'
        ? record.incurred_on.slice(0, 10)
        : record.incurred_on.toISOString().slice(0, 10);

    const paidAt = record.paid_at
      ? typeof record.paid_at === 'string'
        ? record.paid_at
        : record.paid_at.toISOString()
      : null;

    const createdAt =
      typeof record.created_at === 'string'
        ? record.created_at
        : record.created_at.toISOString();

    return {
      id: record.id,
      category: record.category,
      amountMinor: record.amount_minor.toString(),
      currency: record.currency,
      incurredOn,
      paidAt,
      campaignId: record.campaign_id,
      orderId: record.order_id,
      enteredByStaffId: record.entered_by_staff_id,
      reference: record.reference,
      description: record.description,
      status: record.status,
      createdAt,
      reversalReason: reversalReason ?? null,
    };
  }

  private mapToCampaignSpendView(record: CampaignSpendRecord): CampaignSpendView {
    const spendDate =
      typeof record.spend_date === 'string'
        ? record.spend_date.slice(0, 10)
        : record.spend_date.toISOString().slice(0, 10);

    const createdAt =
      typeof record.created_at === 'string'
        ? record.created_at
        : record.created_at.toISOString();

    return {
      id: record.id,
      campaignId: record.campaign_id,
      expenseId: record.expense_id,
      spendDate,
      amountMinor: record.amount_minor.toString(),
      currency: record.currency,
      source: record.source,
      externalKey: record.external_key,
      createdAt,
    };
  }
}

