-- DB-002: Migrate operations source records and explicit forward references
-- Canonical ERD Operations Domain: 12 tables, 167 columns, explicit constraints, checks, and indexes

-- 1. scheduled_jobs: Admin-managed schedule and registered handler configuration
CREATE TABLE IF NOT EXISTS scheduled_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_key TEXT NOT NULL,
  handler_key TEXT NOT NULL,
  cron_expression TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Dhaka',
  enabled BOOLEAN NOT NULL,
  config_revision BIGINT NOT NULL DEFAULT 1,
  next_run_at TIMESTAMPTZ,
  priority INTEGER NOT NULL,
  concurrency_group TEXT NOT NULL,
  timeout_seconds INTEGER NOT NULL,
  max_attempts INTEGER NOT NULL,
  batch_size INTEGER NOT NULL,
  catchup_policy TEXT NOT NULL,
  parameters JSONB NOT NULL,
  updated_by_staff_id UUID NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT scheduled_jobs_job_key_unique UNIQUE (job_key),
  CONSTRAINT scheduled_jobs_updated_by_staff_id_fk FOREIGN KEY (updated_by_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT scheduled_jobs_limits_check CHECK (timeout_seconds > 0 AND max_attempts BETWEEN 1 AND 20 AND batch_size BETWEEN 1 AND 5000),
  CONSTRAINT scheduled_jobs_config_revision_check CHECK (config_revision > 0),
  CONSTRAINT scheduled_jobs_catchup_policy_check CHECK (catchup_policy IN ('skip', 'latest', 'bounded_replay'))
);

CREATE INDEX IF NOT EXISTS scheduled_jobs_next_run_priority_idx ON scheduled_jobs (next_run_at, priority) WHERE enabled = TRUE;

-- 2. job_runs: Execution lifecycle, occurrence identity, checkpointing, and leases
CREATE TABLE IF NOT EXISTS job_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scheduled_job_id UUID NOT NULL,
  occurrence_key TEXT NOT NULL,
  config_revision BIGINT NOT NULL,
  execution_config_snapshot JSONB NOT NULL,
  trigger_type TEXT NOT NULL,
  requested_by_staff_id UUID,
  scheduled_for TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL,
  attempt_count INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  fencing_token BIGINT NOT NULL,
  next_attempt_at TIMESTAMPTZ,
  checkpoint JSONB NOT NULL,
  processed_count BIGINT NOT NULL,
  skipped_count BIGINT NOT NULL,
  correlation_id TEXT NOT NULL,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  cancel_requested_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT job_runs_scheduled_job_occurrence_unique UNIQUE (scheduled_job_id, occurrence_key),
  CONSTRAINT job_runs_scheduled_job_id_fk FOREIGN KEY (scheduled_job_id) REFERENCES scheduled_jobs (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT job_runs_requested_by_staff_id_fk FOREIGN KEY (requested_by_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT job_runs_counters_check CHECK (attempt_count >= 0 AND fencing_token >= 0 AND processed_count >= 0 AND skipped_count >= 0),
  CONSTRAINT job_runs_trigger_type_check CHECK (trigger_type IN ('schedule', 'manual', 'recovery')),
  CONSTRAINT job_runs_status_check CHECK (status IN ('queued', 'running', 'retry_wait', 'succeeded', 'failed', 'cancelled')),
  CONSTRAINT job_runs_config_snapshot_size_check CHECK (jsonb_typeof(execution_config_snapshot) = 'object' AND octet_length(execution_config_snapshot::text) <= 4096),
  CONSTRAINT job_runs_config_snapshot_version_check CHECK ((execution_config_snapshot->>'schema_version') IS NOT NULL AND execution_config_snapshot->>'schema_version' = '1'),
  CONSTRAINT job_runs_config_snapshot_keys_check CHECK (execution_config_snapshot ?& ARRAY['schema_version', 'config_revision', 'job_key', 'handler_key', 'cron_expression', 'timezone', 'priority', 'concurrency_group', 'timeout_seconds', 'max_attempts', 'batch_size', 'catchup_policy', 'parameters', 'retry_policy', 'run_window']),
  CONSTRAINT job_runs_config_snapshot_revision_match_check CHECK (execution_config_snapshot->>'config_revision' = config_revision::text)
);

CREATE INDEX IF NOT EXISTS job_runs_status_next_attempt_idx ON job_runs (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS job_runs_lease_until_idx ON job_runs (lease_until);
CREATE INDEX IF NOT EXISTS job_runs_scheduled_job_scheduled_for_idx ON job_runs (scheduled_job_id, scheduled_for);

-- 3. job_attempts: Individual worker attempts and execution outcomes
CREATE TABLE IF NOT EXISTS job_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL,
  attempt_number INTEGER NOT NULL,
  fencing_token BIGINT NOT NULL,
  worker_identity TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ,
  outcome TEXT NOT NULL,
  error_code TEXT,
  sanitized_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT job_attempts_run_attempt_unique UNIQUE (run_id, attempt_number),
  CONSTRAINT job_attempts_run_id_fk FOREIGN KEY (run_id) REFERENCES job_runs (id) ON DELETE CASCADE ON UPDATE RESTRICT,
  CONSTRAINT job_attempts_counters_check CHECK (attempt_number > 0 AND fencing_token >= 0),
  CONSTRAINT job_attempts_outcome_check CHECK (outcome IN ('running', 'succeeded', 'retryable_failure', 'permanent_failure', 'cancelled', 'lease_lost'))
);

-- 4. worker_leases: Distributed concurrency group slot leases and fencing tokens
CREATE TABLE IF NOT EXISTS worker_leases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_key TEXT NOT NULL,
  slot_number INTEGER NOT NULL,
  owner_key TEXT,
  lease_until TIMESTAMPTZ,
  fencing_token BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT worker_leases_group_slot_unique UNIQUE (group_key, slot_number),
  CONSTRAINT worker_leases_slot_fencing_check CHECK (slot_number > 0 AND fencing_token >= 0)
);

-- 5. outbox_events: Transactional outbox for reliable asynchronous side effects
CREATE TABLE IF NOT EXISTS outbox_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key TEXT NOT NULL,
  topic TEXT NOT NULL,
  aggregate_type TEXT NOT NULL,
  aggregate_identity TEXT NOT NULL,
  payload_version INTEGER NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL,
  attempt_count INTEGER NOT NULL,
  available_at TIMESTAMPTZ NOT NULL,
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  fencing_token BIGINT NOT NULL,
  completed_at TIMESTAMPTZ,
  sanitized_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT outbox_events_event_key_unique UNIQUE (event_key),
  CONSTRAINT outbox_events_counters_check CHECK (attempt_count >= 0 AND fencing_token >= 0),
  CONSTRAINT outbox_events_status_check CHECK (status IN ('pending', 'processing', 'retry_wait', 'completed', 'failed'))
);

CREATE INDEX IF NOT EXISTS outbox_events_status_available_idx ON outbox_events (status, available_at);
CREATE INDEX IF NOT EXISTS outbox_events_lease_until_idx ON outbox_events (lease_until);

-- 6. audit_events: Append-only administrative and governance audit trail
CREATE TABLE IF NOT EXISTS audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id UUID,
  actor_snapshot JSONB NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_identity TEXT NOT NULL,
  before_redacted JSONB,
  after_redacted JSONB,
  reason TEXT,
  correlation_id TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT audit_events_actor_user_id_fk FOREIGN KEY (actor_user_id) REFERENCES users (id) ON DELETE SET NULL ON UPDATE RESTRICT
);

CREATE INDEX IF NOT EXISTS audit_events_occurred_at_idx ON audit_events (occurred_at);
CREATE INDEX IF NOT EXISTS audit_events_actor_occurred_idx ON audit_events (actor_user_id, occurred_at);
CREATE INDEX IF NOT EXISTS audit_events_resource_idx ON audit_events (resource_type, resource_identity);

-- 7. error_groups: Redacted aggregated error diagnostics
CREATE TABLE IF NOT EXISTS error_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fingerprint TEXT NOT NULL,
  service TEXT NOT NULL,
  module TEXT NOT NULL,
  error_code TEXT NOT NULL,
  severity TEXT NOT NULL,
  first_seen_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL,
  occurrence_count BIGINT NOT NULL,
  sample_redacted JSONB NOT NULL,
  status TEXT NOT NULL,
  assigned_staff_id UUID,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT error_groups_fingerprint_unique UNIQUE (fingerprint),
  CONSTRAINT error_groups_assigned_staff_id_fk FOREIGN KEY (assigned_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT error_groups_occurrence_count_check CHECK (occurrence_count > 0),
  CONSTRAINT error_groups_severity_check CHECK (severity IN ('warn', 'error', 'fatal')),
  CONSTRAINT error_groups_status_check CHECK (status IN ('open', 'acknowledged', 'resolved', 'ignored'))
);

CREATE INDEX IF NOT EXISTS error_groups_status_last_seen_idx ON error_groups (status, last_seen_at);

-- 8. retention_policies: Configurable retention policies by data class
CREATE TABLE IF NOT EXISTS retention_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  data_class TEXT NOT NULL,
  enabled BOOLEAN NOT NULL,
  retain_days INTEGER,
  byte_cap BIGINT,
  requires_summary BOOLEAN NOT NULL,
  requires_archive BOOLEAN NOT NULL,
  protected_class BOOLEAN NOT NULL,
  policy_revision BIGINT NOT NULL,
  updated_by_staff_id UUID NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT retention_policies_data_class_unique UNIQUE (data_class),
  CONSTRAINT retention_policies_updated_by_staff_id_fk FOREIGN KEY (updated_by_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT retention_policies_retain_days_check CHECK (retain_days IS NULL OR retain_days >= 1),
  CONSTRAINT retention_policies_byte_cap_check CHECK (byte_cap IS NULL OR byte_cap > 0),
  CONSTRAINT retention_policies_policy_revision_check CHECK (policy_revision > 0)
);

-- 9. retention_manifests: Frozen retention window execution and purge proofs
CREATE TABLE IF NOT EXISTS retention_manifests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_id UUID NOT NULL,
  policy_revision BIGINT NOT NULL,
  effective_policy_snapshot JSONB NOT NULL,
  job_run_id UUID,
  window_start TIMESTAMPTZ NOT NULL,
  window_end TIMESTAMPTZ NOT NULL,
  received_watermark TIMESTAMPTZ NOT NULL,
  source_count BIGINT NOT NULL,
  deleted_count BIGINT NOT NULL,
  status TEXT NOT NULL,
  source_checksum TEXT NOT NULL,
  archive_uri TEXT,
  archive_checksum TEXT,
  archive_verified_at TIMESTAMPTZ,
  purge_checkpoint JSONB NOT NULL,
  verified_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT retention_manifests_scope_unique UNIQUE (policy_id, policy_revision, window_start, window_end, received_watermark),
  CONSTRAINT retention_manifests_policy_id_fk FOREIGN KEY (policy_id) REFERENCES retention_policies (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT retention_manifests_job_run_id_fk FOREIGN KEY (job_run_id) REFERENCES job_runs (id) ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT retention_manifests_window_check CHECK (window_end > window_start),
  CONSTRAINT retention_manifests_counts_check CHECK (source_count >= 0 AND deleted_count >= 0 AND deleted_count <= source_count),
  CONSTRAINT retention_manifests_status_check CHECK (status IN ('planned', 'verified', 'purging', 'completed', 'blocked', 'failed')),
  CONSTRAINT retention_manifests_snapshot_size_check CHECK (jsonb_typeof(effective_policy_snapshot) = 'object' AND octet_length(effective_policy_snapshot::text) <= 2048),
  CONSTRAINT retention_manifests_snapshot_version_check CHECK ((effective_policy_snapshot->>'schema_version') IS NOT NULL AND effective_policy_snapshot->>'schema_version' = '1'),
  CONSTRAINT retention_manifests_snapshot_keys_check CHECK (effective_policy_snapshot ?& ARRAY['schema_version', 'policy_revision', 'data_class', 'enabled', 'retain_days', 'byte_cap', 'requires_summary', 'requires_archive', 'protected_class', 'cutoff_basis', 'ingestion_contract_version']),
  CONSTRAINT retention_manifests_snapshot_revision_match_check CHECK (effective_policy_snapshot->>'policy_revision' = policy_revision::text)
);

-- 10. retention_evidence: Multiple verified rollup generations required by a purge manifest
-- Note: Forward FK from aggregation_batch_id to aggregation_batches(id) is deferred to DB-008/DB-009
CREATE TABLE IF NOT EXISTS retention_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  manifest_id UUID NOT NULL,
  aggregation_batch_id UUID NOT NULL,
  output_checksum_snapshot TEXT NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT retention_evidence_manifest_aggregation_unique UNIQUE (manifest_id, aggregation_batch_id),
  CONSTRAINT retention_evidence_manifest_id_fk FOREIGN KEY (manifest_id) REFERENCES retention_manifests (id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- 11. report_exports: Export metadata, downloads, and storage references
CREATE TABLE IF NOT EXISTS report_exports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  requested_by_staff_id UUID NOT NULL,
  job_run_id UUID,
  report_type TEXT NOT NULL,
  filters JSONB NOT NULL,
  format TEXT NOT NULL,
  status TEXT NOT NULL,
  storage_key TEXT,
  content_hash TEXT,
  row_count BIGINT,
  expires_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT report_exports_requested_by_staff_id_fk FOREIGN KEY (requested_by_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT report_exports_job_run_id_fk FOREIGN KEY (job_run_id) REFERENCES job_runs (id) ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT report_exports_row_count_check CHECK (row_count IS NULL OR row_count >= 0),
  CONSTRAINT report_exports_format_check CHECK (format IN ('csv', 'xlsx')),
  CONSTRAINT report_exports_status_check CHECK (status IN ('queued', 'running', 'ready', 'failed', 'expired'))
);

CREATE INDEX IF NOT EXISTS report_exports_expires_at_idx ON report_exports (expires_at);

-- 12. backup_runs: Database and media backup archives with verification proofs
CREATE TABLE IF NOT EXISTS backup_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_run_id UUID,
  backup_key TEXT NOT NULL,
  storage_uri TEXT NOT NULL,
  status TEXT NOT NULL,
  snapshot_at TIMESTAMPTZ NOT NULL,
  checksum TEXT,
  byte_size BIGINT,
  encrypted BOOLEAN NOT NULL,
  uploaded_at TIMESTAMPTZ,
  verified_at TIMESTAMPTZ,
  restored_test_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  media_manifest JSONB NOT NULL,
  restore_result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT backup_runs_backup_key_unique UNIQUE (backup_key),
  CONSTRAINT backup_runs_job_run_id_fk FOREIGN KEY (job_run_id) REFERENCES job_runs (id) ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT backup_runs_byte_size_check CHECK (byte_size IS NULL OR byte_size >= 0),
  CONSTRAINT backup_runs_encrypted_check CHECK (encrypted = TRUE),
  CONSTRAINT backup_runs_status_check CHECK (status IN ('running', 'uploaded', 'verified', 'failed', 'expired'))
);

CREATE INDEX IF NOT EXISTS backup_runs_status_snapshot_at_idx ON backup_runs (status, snapshot_at);
