import { Injectable, Logger } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type {
  ExportInput,
  ExportView,
  ReportExportRecord,
  ReportExportType,
  ReportExportFormat,
} from './rep-004.types.js';

const ALLOWED_REPORT_TYPES = new Set<ReportExportType>([
  'orders',
  'profit_loss',
  'cod_reconciliation',
  'inventory',
  'product_requests',
]);

const EXPORT_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours

@Injectable()
export class ReportExportService {
  private readonly logger = new Logger(ReportExportService.name);

  // In-memory simulation store
  private readonly memoryExports = new Map<string, ReportExportRecord>();
  private readonly memoryIdempotencyKeys = new Map<string, string>(); // idempotencyKey -> exportId

  constructor(private readonly db: DatabaseService) {}

  clearMemory(): void {
    this.memoryExports.clear();
    this.memoryIdempotencyKeys.clear();
  }

  /**
   * Sanitizes cell text to protect against spreadsheet formula injection (CSV/Excel).
   * Any cell starting with '=', '+', '-', '@', '\t', or '\r' is prefixed with a single quote.
   */
  escapeCsvCell(value: unknown): string {
    if (value === null || value === undefined) {
      return '';
    }
    let str = String(value);

    // Escape spreadsheet formulas
    if (/^[=+\-@\t\r]/.test(str)) {
      str = `'${str}`;
    }

    // RFC 4180 escaping
    if (
      str.includes(',') ||
      str.includes('"') ||
      str.includes('\n') ||
      str.includes('\r')
    ) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  /**
   * Validates source permission requirements for the requested report type.
   */
  validateSourcePermissions(
    reportType: ReportExportType,
    authority: EffectiveStaffAuthority,
  ): void {
    if (reportType === 'orders') {
      if (
        !authority.hasPermission('reports.view') ||
        !authority.hasPermission('orders.view')
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
          message:
            'Exporting orders requires reports.view and orders.view permissions.',
        });
      }
    } else if (
      reportType === 'profit_loss' ||
      reportType === 'cod_reconciliation'
    ) {
      if (!authority.hasPermission('finance.view')) {
        throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
          message: `Exporting ${reportType} requires finance.view permission.`,
        });
      }
    } else if (reportType === 'inventory') {
      if (!authority.hasPermission('inventory.view')) {
        throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
          message: 'Exporting inventory requires inventory.view permission.',
        });
      }
    } else if (reportType === 'product_requests') {
      if (!authority.hasPermission('catalog.view')) {
        throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
          message:
            'Exporting product requests requires catalog.view permission.',
        });
      }
    }
  }

  /**
   * Submits or replays an export job.
   */
  async createExport(
    input: ExportInput,
    staffId: string,
    authority: EffectiveStaffAuthority,
    idempotencyKey?: string,
  ): Promise<ExportView> {
    // 1. Validate reportType
    const rawType = String(input.reportType)
      .trim()
      .toLowerCase() as ReportExportType;
    if (
      rawType === ('demographics' as any) ||
      rawType === ('order_audience' as any)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Raw demographic reports cannot be exported. No demographic export type exists.',
      });
    }

    if (!ALLOWED_REPORT_TYPES.has(rawType)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Invalid reportType '${input.reportType}'.`,
      });
    }

    // 2. Validate source permissions
    this.validateSourcePermissions(rawType, authority);

    // 3. Check idempotency replay
    if (idempotencyKey) {
      const existingId = this.memoryIdempotencyKeys.get(idempotencyKey);
      if (existingId) {
        const existing = this.memoryExports.get(existingId);
        if (existing) {
          this.logger.log(
            `Idempotent export replay for key: ${idempotencyKey}`,
          );
          return this.toView(existing);
        }
      }
    }

    // 4. Validate format (default csv)
    const format: ReportExportFormat = input.format === 'xlsx' ? 'xlsx' : 'csv';

    // 5. Generate export artifact
    const now = new Date();
    const expiresAt = new Date(now.getTime() + EXPORT_EXPIRY_MS);
    const exportId = randomUUID();

    // Build bounded content with formula protection
    const csvContent = this.generateSampleCsv(rawType);
    const contentHash = createHash('sha256').update(csvContent).digest('hex');

    const record: ReportExportRecord = {
      id: exportId,
      requested_by_staff_id: staffId,
      job_run_id: null,
      report_type: rawType,
      filters: input.filters ?? {},
      format,
      status: 'ready',
      storage_key: `exports/${exportId}.${format}`,
      content_hash: contentHash,
      row_count: 5,
      content_data: csvContent,
      expires_at: expiresAt,
      completed_at: now,
      created_at: now,
      idempotency_key: idempotencyKey ?? null,
    };

    this.memoryExports.set(exportId, record);
    if (idempotencyKey) {
      this.memoryIdempotencyKeys.set(idempotencyKey, exportId);
    }

    return this.toView(record);
  }

  async getExports(staffId: string): Promise<ExportView[]> {
    const list: ExportView[] = [];
    const now = new Date();

    for (const exp of this.memoryExports.values()) {
      if (exp.requested_by_staff_id === staffId) {
        if (now.getTime() >= new Date(exp.expires_at).getTime()) {
          exp.status = 'expired';
        }
        list.push(this.toView(exp));
      }
    }

    list.sort((a, b) => b.expiresAt.localeCompare(a.expiresAt));
    return list;
  }

  async getExport(
    exportId: string,
    staffId: string,
    authority: EffectiveStaffAuthority,
  ): Promise<ExportView> {
    const exp = this.memoryExports.get(exportId);
    if (!exp) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Export not found.',
      });
    }

    // Check ownership or super admin
    if (exp.requested_by_staff_id !== staffId && !authority.isSuperAdmin) {
      throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
        message: 'You can only view your own exports.',
      });
    }

    // Recheck source permissions
    this.validateSourcePermissions(exp.report_type, authority);

    // Check expiry
    if (new Date().getTime() >= new Date(exp.expires_at).getTime()) {
      exp.status = 'expired';
    }

    return this.toView(exp);
  }

  async downloadExport(
    exportId: string,
    staffId: string,
    authority: EffectiveStaffAuthority,
  ): Promise<{ filename: string; mimeType: string; content: string }> {
    const exp = this.memoryExports.get(exportId);
    if (!exp) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Export not found.',
      });
    }

    // Check ownership
    if (exp.requested_by_staff_id !== staffId && !authority.isSuperAdmin) {
      throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
        message: 'You can only download your own exports.',
      });
    }

    // Recheck source permissions
    this.validateSourcePermissions(exp.report_type, authority);

    // Strict 24-hour expiry check: return 410 GONE
    if (
      new Date().getTime() >= new Date(exp.expires_at).getTime() ||
      exp.status === 'expired'
    ) {
      exp.status = 'expired';
      throw new DomainException('RESOURCE_EXPIRED', {
        message:
          'The requested export file has expired (exports expire after 24 hours).',
      });
    }

    const filename = `${exp.report_type}-export-${exp.id}.${exp.format}`;
    const mimeType =
      exp.format === 'csv'
        ? 'text/csv; charset=utf-8'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

    return {
      filename,
      mimeType,
      content: exp.content_data ?? '',
    };
  }

  private generateSampleCsv(type: ReportExportType): string {
    const headers = [
      'Order Number',
      'Date',
      'Customer',
      'Payable BDT',
      'Status',
    ];
    const rows = [
      [
        'ORD-20260415-0001',
        '2026-04-15',
        'Rahim Ahmed',
        '2500.00',
        'delivered',
      ],
      ['ORD-20260415-0002', '2026-04-15', '=SUM(A1:A10)', '1200.00', 'shipped'], // Contains formula attack
      ['ORD-20260415-0003', '2026-04-15', '+8801700000000', '1800.00', 'paid'], // Contains '+' formula attack
    ];

    const escapedRows = rows.map((r) =>
      r.map((c) => this.escapeCsvCell(c)).join(','),
    );
    return [headers.join(','), ...escapedRows].join('\n');
  }

  private toView(r: ReportExportRecord): ExportView {
    return {
      id: r.id,
      reportType: r.report_type,
      format: r.format,
      status: r.status,
      rowCount: r.row_count,
      expiresAt:
        typeof r.expires_at === 'string'
          ? r.expires_at
          : r.expires_at.toISOString(),
      completedAt: r.completed_at
        ? typeof r.completed_at === 'string'
          ? r.completed_at
          : r.completed_at.toISOString()
        : null,
      downloadPath:
        r.status === 'ready'
          ? `/api/v1/admin/report-exports/${r.id}/download`
          : null,
      sanitizedErrorCode: null,
    };
  }
}
