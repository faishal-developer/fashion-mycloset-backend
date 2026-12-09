export interface EffectivePolicySnapshot {
  schema_version: '1';
  policy_revision: string;
  data_class: string;
  enabled: boolean;
  retain_days: number | null;
  byte_cap: number | null;
  requires_summary: boolean;
  requires_archive: boolean;
  protected_class: boolean;
  cutoff_basis: 'server_receipt' | 'business_date';
  ingestion_contract_version: string;
}

export interface RetentionPolicyView {
  id: string;
  dataClass: string;
  enabled: boolean;
  retainDays: number | null;
  byteCap: number | null;
  requiresSummary: boolean;
  requiresArchive: boolean;
  protectedClass: boolean;
  policyRevision: number;
  constraints: {
    minRetainDays: number;
    immutableProtected: boolean;
    fixedIntakeHorizonHours: number;
  };
  earliestEligibleAt: string | null;
  updatedAt: string;
}

export interface RetentionPatch {
  enabled?: boolean;
  retainDays?: number | null;
  byteCap?: number | null;
  requiresSummary?: boolean;
  requiresArchive?: boolean;
  reason: string;
}

export interface RetentionPreview {
  estimatedRows: number;
  estimatedBytes: number;
  blockedReasons: string[];
  missingSummaryWindows: string[];
  oldestSourceAt: string | null;
  estimateAsOf: string;
  approximate: boolean;
}

export interface RetentionCoverageWindow {
  dataClass: string;
  earliestRawAt: string | null;
  latestWatermarkAt: string | null;
  purgeEligibleRows: number;
  activeHolds: string[];
}

export interface RetentionCoverage {
  windows: RetentionCoverageWindow[];
  intakeHorizonHours: number;
  evaluatedAt: string;
}

export interface RetentionEvidenceItem {
  id: string;
  aggregationBatchId: string;
  outputChecksum: string;
  verifiedAt: string;
}

export interface RetentionManifestView {
  id: string;
  policyId: string;
  policyRevision: number;
  dataClass: string;
  windowStart: string;
  windowEnd: string;
  receivedWatermark: string;
  sourceCount: number;
  deletedCount: number;
  status:
    'planned' | 'verified' | 'purging' | 'completed' | 'blocked' | 'failed';
  sourceChecksum: string;
  archiveUri: string | null;
  archiveChecksum: string | null;
  verifiedAt: string | null;
  completedAt: string | null;
  effectivePolicySnapshot: EffectivePolicySnapshot;
  evidence: RetentionEvidenceItem[];
}

export interface RegisteredDataClassEntry {
  dataClass: string;
  defaultRetainDays: number | null;
  defaultByteCap: number | null;
  requiresSummary: boolean;
  requiresArchive: boolean;
  protectedClass: boolean;
  minRetainDays: number;
  cutoffBasis: 'server_receipt' | 'business_date';
  description: string;
}

export const REGISTERED_DATA_CLASSES: RegisteredDataClassEntry[] = [
  {
    dataClass: 'analytics.visitor_events',
    defaultRetainDays: 30,
    defaultByteCap: null,
    requiresSummary: true,
    requiresArchive: false,
    protectedClass: true,
    minRetainDays: 7,
    cutoffBasis: 'server_receipt',
    description: 'Raw visitor, search, and product interaction events',
  },
  {
    dataClass: 'analytics.web_vitals',
    defaultRetainDays: 14,
    defaultByteCap: null,
    requiresSummary: true,
    requiresArchive: false,
    protectedClass: true,
    minRetainDays: 7,
    cutoffBasis: 'server_receipt',
    description: 'Raw web-vital and client performance diagnostic samples',
  },
  {
    dataClass: 'analytics.sessions',
    defaultRetainDays: 30,
    defaultByteCap: null,
    requiresSummary: true,
    requiresArchive: false,
    protectedClass: true,
    minRetainDays: 7,
    cutoffBasis: 'server_receipt',
    description: 'Tracking sessions and temporary touch history',
  },
  {
    dataClass: 'analytics.activity_memberships',
    defaultRetainDays: 90,
    defaultByteCap: null,
    requiresSummary: true,
    requiresArchive: false,
    protectedClass: true,
    minRetainDays: 30,
    cutoffBasis: 'server_receipt',
    description:
      'Daily pseudonymous activity memberships for WAU/MAU distincts',
  },
  {
    dataClass: 'analytics.hourly_summaries',
    defaultRetainDays: 90,
    defaultByteCap: null,
    requiresSummary: true,
    requiresArchive: false,
    protectedClass: true,
    minRetainDays: 30,
    cutoffBasis: 'business_date',
    description: 'Hourly analytics rollups prior to daily reconciliation',
  },
  {
    dataClass: 'analytics.daily_summaries',
    defaultRetainDays: 730, // 24 months
    defaultByteCap: null,
    requiresSummary: false,
    requiresArchive: false,
    protectedClass: true,
    minRetainDays: 365,
    cutoffBasis: 'business_date',
    description: 'Daily analytics and business reporting summaries',
  },
  {
    dataClass: 'operations.completed_job_payloads',
    defaultRetainDays: 7,
    defaultByteCap: null,
    requiresSummary: false,
    requiresArchive: false,
    protectedClass: false,
    minRetainDays: 1,
    cutoffBasis: 'server_receipt',
    description: 'Execution payload diagnostic checkpoints for succeeded jobs',
  },
  {
    dataClass: 'operations.failed_job_payloads',
    defaultRetainDays: 30,
    defaultByteCap: null,
    requiresSummary: false,
    requiresArchive: false,
    protectedClass: false,
    minRetainDays: 7,
    cutoffBasis: 'server_receipt',
    description: 'Diagnostic payload records for resolved job failures',
  },
  {
    dataClass: 'operations.application_logs',
    defaultRetainDays: 7,
    defaultByteCap: 200 * 1024 * 1024, // 200 MiB cap
    requiresSummary: false,
    requiresArchive: false,
    protectedClass: false,
    minRetainDays: 1,
    cutoffBasis: 'server_receipt',
    description:
      'General server application logs subject to rotation byte caps',
  },
  {
    dataClass: 'operations.error_summaries',
    defaultRetainDays: 90,
    defaultByteCap: null,
    requiresSummary: false,
    requiresArchive: false,
    protectedClass: false,
    minRetainDays: 14,
    cutoffBasis: 'server_receipt',
    description: 'Grouped error diagnostics and resolution records',
  },
  {
    dataClass: 'operations.audit_security_events',
    defaultRetainDays: 180,
    defaultByteCap: null,
    requiresSummary: false,
    requiresArchive: true, // Requires off-host encrypted archive before pruning
    protectedClass: true,
    minRetainDays: 90,
    cutoffBasis: 'server_receipt',
    description: 'Security, authentication and administrative audit log events',
  },
  {
    dataClass: 'operations.expired_reports',
    defaultRetainDays: 1, // 24 hours
    defaultByteCap: null,
    requiresSummary: false,
    requiresArchive: false,
    protectedClass: false,
    minRetainDays: 1,
    cutoffBasis: 'server_receipt',
    description: 'Completed report export files in temporary storage',
  },
  {
    dataClass: 'orders.demographic_snapshots',
    defaultRetainDays: 90,
    defaultByteCap: null,
    requiresSummary: true,
    requiresArchive: false,
    protectedClass: true,
    minRetainDays: 30,
    cutoffBasis: 'business_date',
    description:
      'Optional demographic fields on order records (field redaction only, no row deletion)',
  },
];
