export type ExpenseCategory =
  | 'advertising'
  | 'delivery'
  | 'packaging'
  | 'salaries'
  | 'rent'
  | 'utilities'
  | 'provider_fees'
  | 'taxes'
  | 'other';

export type ExpenseStatus = 'draft' | 'posted' | 'reversed';

export interface ExpenseRecord {
  id: string;
  category: ExpenseCategory;
  amount_minor: bigint | string;
  currency: string;
  incurred_on: Date | string;
  paid_at: Date | string | null;
  campaign_id: string | null;
  order_id: string | null;
  entered_by_staff_id: string;
  reference: string | null;
  description: string;
  status: ExpenseStatus;
  created_at: Date | string;
}

export interface CampaignSpendRecord {
  id: string;
  campaign_id: string;
  expense_id: string;
  spend_date: Date | string;
  amount_minor: bigint | string;
  currency: string;
  source: string;
  external_key: string;
  created_at: Date | string;
}

export interface ExpenseInput {
  category: ExpenseCategory;
  amountMinor: string;
  currency?: string;
  incurredOn: string;
  description: string;
  paidAt?: string | null;
  campaignId?: string | null;
  orderId?: string | null;
  reference?: string | null;
}

export interface PatchExpenseInput {
  category?: ExpenseCategory;
  amountMinor?: string;
  currency?: string;
  incurredOn?: string;
  description?: string;
  paidAt?: string | null;
  campaignId?: string | null;
  orderId?: string | null;
  reference?: string | null;
}

export interface PostExpenseInput {
  reason?: string;
}

export interface ReverseExpenseInput {
  reason: string;
}

export interface ExpenseView {
  id: string;
  category: ExpenseCategory;
  amountMinor: string;
  currency: string;
  incurredOn: string;
  paidAt: string | null;
  campaignId: string | null;
  orderId: string | null;
  enteredByStaffId: string;
  reference: string | null;
  description: string;
  status: ExpenseStatus;
  createdAt: string;
  reversalReason: string | null;
}

export interface ExpenseListQuery {
  cursor?: string;
  limit?: number;
  category?: ExpenseCategory;
  status?: ExpenseStatus;
  incurredFrom?: string;
  incurredTo?: string;
  dateFrom?: string;
  dateTo?: string;
}

export interface CampaignSpendInput {
  campaignId: string;
  expenseId: string;
  spendDate: string;
  amountMinor: string;
  source: string;
  externalKey: string;
}

export interface CampaignSpendView {
  id: string;
  campaignId: string;
  expenseId: string;
  spendDate: string;
  amountMinor: string;
  currency: string;
  source: string;
  externalKey: string;
  createdAt: string;
}

export interface CampaignSpendListQuery {
  cursor?: string;
  limit?: number;
  campaignId?: string;
  spendDateFrom?: string;
  spendDateTo?: string;
  dateFrom?: string;
  dateTo?: string;
}

export interface ExpenseCreationResult {
  expenseView: ExpenseView;
  expenseETag: string;
  isReplay: boolean;
}

export interface ExpenseMutationResult {
  expenseView: ExpenseView;
  expenseETag: string;
}

export interface CampaignSpendCreationResult {
  campaignSpendView: CampaignSpendView;
  isReplay: boolean;
}
