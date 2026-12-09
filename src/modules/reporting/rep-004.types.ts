export type ReportExportType =
  | 'orders'
  | 'profit_loss'
  | 'cod_reconciliation'
  | 'inventory'
  | 'product_requests';

export type ReportExportFormat = 'csv' | 'xlsx';

export type ReportExportStatus =
  'queued' | 'running' | 'ready' | 'failed' | 'expired';

export interface ExportInput {
  reportType: ReportExportType;
  filters: Record<string, unknown>;
  format?: ReportExportFormat;
}

export interface ExportView {
  id: string;
  reportType: ReportExportType;
  format: ReportExportFormat;
  status: ReportExportStatus;
  rowCount: number | null;
  expiresAt: string;
  completedAt: string | null;
  downloadPath: string | null;
  sanitizedErrorCode: string | null;
}

export interface ReportExportRecord {
  id: string;
  requested_by_staff_id: string;
  job_run_id: string | null;
  report_type: ReportExportType;
  filters: Record<string, unknown>;
  format: ReportExportFormat;
  status: ReportExportStatus;
  storage_key: string | null;
  content_hash: string | null;
  row_count: number | null;
  content_data?: string | null;
  expires_at: Date;
  completed_at: Date | null;
  created_at: Date;
  idempotency_key?: string | null;
}
