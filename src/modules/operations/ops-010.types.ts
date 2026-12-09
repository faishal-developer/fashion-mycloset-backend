/**
 * OPS-010: Data Contracts and Types for Off-Host Backups & Verification
 * Conforms to:
 * - Technical Specification §17.1
 * - API Specification §14.3
 * - ERD.schema.json & 0003_operations_domain.sql (backup_runs)
 */

export type BackupStatus =
  'running' | 'uploaded' | 'verified' | 'failed' | 'expired';

export interface MediaManifest {
  itemsCount: number;
  totalBytes: number;
  publishedMediaUrls: string[];
}

export interface BackupArchiveManifest {
  backupKey: string;
  schemaVersion: string;
  migrationLevel: string;
  snapshotAt: string;
  checksum: string;
  byteSize: number;
  encryptionAlgorithm: 'AES-256-GCM';
  mediaManifest: MediaManifest;
}

export interface BackupRecord {
  id: string;
  jobRunId: string | null;
  backupKey: string;
  storageUri: string;
  status: BackupStatus;
  snapshotAt: string;
  checksum: string | null;
  byteSize: number | null;
  encrypted: boolean; // Must be true per CHECK (encrypted = TRUE)
  uploadedAt: string | null;
  verifiedAt: string | null;
  restoredTestAt: string | null;
  expiresAt: string;
  mediaManifest: MediaManifest;
  restoreResult: Record<string, unknown> | null;
  createdAt: string;
}

export interface BackupView {
  id: string;
  jobRunId?: string | null;
  backupKey: string;
  status: BackupStatus;
  snapshotAt: string;
  checksum: string | null;
  byteSize: number | null;
  encrypted: boolean;
  uploadedAt: string | null;
  verifiedAt: string | null;
  restoredTestAt: string | null;
  expiresAt: string;
  mediaManifest?: {
    itemsCount: number;
    totalBytes: number;
    publishedMediaUrls?: string[];
  };
  sanitizedRestoreResult?: Record<string, unknown> | null;
  storageTarget?: string; // Logical URI, e.g. "external://primary-offhost/backups/..." (no secrets!)
  createdAt: string;
}

export interface BackupExecutionResult {
  backupId: string;
  backupKey: string;
  status: BackupStatus;
  checksum: string;
  byteSize: number;
  uploadedAt: string;
  verifiedAt: string | null;
}

export interface BackupListQuery {
  cursor?: string;
  limit?: number;
  status?: BackupStatus;
}

export interface ExternalStorageAdapter {
  putObject(
    key: string,
    data: Buffer,
    metadata?: Record<string, string>,
  ): Promise<{ uri: string; size: number; checksum: string }>;
  getObject(key: string): Promise<{ data: Buffer; checksum: string }>;
  deleteObject(key: string): Promise<void>;
  listObjects(prefix?: string): Promise<string[]>;
}
