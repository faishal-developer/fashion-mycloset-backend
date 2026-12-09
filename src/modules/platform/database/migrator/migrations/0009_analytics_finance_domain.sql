-- 0009_analytics_finance_domain.sql
-- DB-008: Analytics, reporting aggregates, financial expense sources, and closure of remaining forward foreign keys.
-- Completes the canonical 100 tables / 1,054 columns / 190 foreign keys defined in ERD.schema.json.

-- 1. analytics_visitors (6 cols)
CREATE TABLE IF NOT EXISTS analytics_visitors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_hash TEXT NOT NULL,
  first_seen_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT analytics_visitors_subject_hash_key UNIQUE (subject_hash)
);

CREATE INDEX IF NOT EXISTS analytics_visitors_expires_at_idx ON analytics_visitors USING btree (expires_at);

-- 2. analytics_sessions (10 cols)
CREATE TABLE IF NOT EXISTS analytics_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  visitor_id UUID,
  session_hash TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  last_activity_at TIMESTAMPTZ NOT NULL,
  consent_policy_version TEXT NOT NULL,
  landing_path TEXT NOT NULL,
  device_class TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT analytics_sessions_session_hash_key UNIQUE (session_hash),
  CONSTRAINT analytics_sessions_visitor_id_fkey FOREIGN KEY (visitor_id) REFERENCES analytics_visitors (id) ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT analytics_sessions_activity_window_check CHECK (
    last_activity_at >= started_at AND last_activity_at <= started_at + INTERVAL '24 hours'
  ),
  CONSTRAINT analytics_sessions_expiry_window_check CHECK (
    expires_at > started_at AND expires_at <= started_at + INTERVAL '24 hours'
  )
);

CREATE INDEX IF NOT EXISTS analytics_sessions_started_at_idx ON analytics_sessions USING btree (started_at);
CREATE INDEX IF NOT EXISTS analytics_sessions_expires_at_idx ON analytics_sessions USING btree (expires_at);

-- 3. campaign_touches (9 cols)
CREATE TABLE IF NOT EXISTS campaign_touches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID,
  campaign_id UUID,
  occurred_at TIMESTAMPTZ NOT NULL,
  source TEXT NOT NULL,
  medium TEXT NOT NULL,
  creative TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT campaign_touches_session_id_fkey FOREIGN KEY (session_id) REFERENCES analytics_sessions (id) ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT campaign_touches_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES campaigns (id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX IF NOT EXISTS campaign_touches_session_occurred_idx ON campaign_touches USING btree (session_id, occurred_at);
CREATE INDEX IF NOT EXISTS campaign_touches_expires_at_idx ON campaign_touches USING btree (expires_at);

-- 4. analytics_events (14 cols)
CREATE TABLE IF NOT EXISTS analytics_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID,
  product_id UUID,
  variant_id UUID,
  campaign_id UUID,
  event_key TEXT NOT NULL,
  event_type TEXT NOT NULL,
  source TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  sampling_fraction NUMERIC(7,6) NOT NULL,
  properties JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT analytics_events_event_key_key UNIQUE (event_key),
  CONSTRAINT analytics_events_session_id_fkey FOREIGN KEY (session_id) REFERENCES analytics_sessions (id) ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT analytics_events_product_id_fkey FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT analytics_events_variant_id_fkey FOREIGN KEY (variant_id) REFERENCES variants (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT analytics_events_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES campaigns (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT analytics_events_sampling_fraction_check CHECK (sampling_fraction > 0 AND sampling_fraction <= 1),
  CONSTRAINT analytics_events_source_check CHECK (source IN ('browser', 'server')),
  CONSTRAINT analytics_events_event_key_format_check CHECK (
    char_length(event_key) <= 64 AND event_key ~ '^[0-9]{13}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ),
  CONSTRAINT analytics_events_event_key_time_check CHECK (
    split_part(event_key, ':', 1) = ((extract(epoch FROM occurred_at) * 1000)::bigint)::text
  ),
  CONSTRAINT analytics_events_occurred_at_trunc_check CHECK (
    occurred_at = date_trunc('milliseconds', occurred_at)
  ),
  CONSTRAINT analytics_events_occurred_at_window_check CHECK (
    occurred_at >= received_at - INTERVAL '72 hours' AND occurred_at <= received_at + INTERVAL '5 minutes'
  )
);

CREATE INDEX IF NOT EXISTS analytics_events_received_at_idx ON analytics_events USING btree (received_at);
CREATE INDEX IF NOT EXISTS analytics_events_type_occurred_idx ON analytics_events USING btree (event_type, occurred_at);

-- 5. order_attributions (8 cols)
CREATE TABLE IF NOT EXISTS order_attributions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL,
  model TEXT NOT NULL,
  campaign_id UUID,
  touch_snapshot JSONB NOT NULL,
  attribution_window_days INTEGER NOT NULL,
  definition_version INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT order_attributions_order_id_fkey FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_attributions_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES campaigns (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_attributions_window_check CHECK (attribution_window_days > 0),
  CONSTRAINT order_attributions_assisted_campaign_check CHECK (model <> 'assisted' OR campaign_id IS NOT NULL),
  CONSTRAINT order_attributions_model_check CHECK (model IN ('first_touch', 'last_touch', 'assisted'))
);

CREATE UNIQUE INDEX IF NOT EXISTS order_attributions_single_touch_unique
  ON order_attributions (order_id, model)
  WHERE model IN ('first_touch', 'last_touch');

CREATE UNIQUE INDEX IF NOT EXISTS order_attributions_assisted_unique
  ON order_attributions (order_id, model, campaign_id)
  WHERE model = 'assisted';

-- 6. daily_activity_memberships (7 cols)
CREATE TABLE IF NOT EXISTS daily_activity_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_date DATE NOT NULL,
  subject_hash TEXT NOT NULL,
  identity_basis TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT daily_activity_memberships_unique_membership UNIQUE (business_date, subject_hash, identity_basis, scope_key),
  CONSTRAINT daily_activity_memberships_identity_basis_check CHECK (identity_basis IN ('anonymous', 'account'))
);

CREATE INDEX IF NOT EXISTS daily_activity_memberships_expires_at_idx ON daily_activity_memberships USING btree (expires_at);

-- 7. metric_definitions (8 cols)
CREATE TABLE IF NOT EXISTS metric_definitions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  metric_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  unit TEXT NOT NULL,
  aggregation_kind TEXT NOT NULL,
  definition JSONB NOT NULL,
  active BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT metric_definitions_key_version_unique UNIQUE (metric_key, version),
  CONSTRAINT metric_definitions_aggregation_kind_check CHECK (
    aggregation_kind IN ('sum', 'ratio', 'distinct', 'histogram', 'snapshot')
  )
);

-- 8. aggregation_batches (15 cols)
CREATE TABLE IF NOT EXISTS aggregation_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_run_id UUID,
  source_class TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  window_end TIMESTAMPTZ NOT NULL,
  received_watermark TIMESTAMPTZ NOT NULL,
  definition_version INTEGER NOT NULL,
  generation BIGINT NOT NULL,
  status TEXT NOT NULL,
  source_count BIGINT NOT NULL,
  source_control_totals JSONB NOT NULL,
  output_checksum TEXT,
  verified_at TIMESTAMPTZ,
  checkpoint JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT aggregation_batches_batch_unique UNIQUE (source_class, window_start, window_end, definition_version, generation),
  CONSTRAINT aggregation_batches_job_run_id_fkey FOREIGN KEY (job_run_id) REFERENCES job_runs (id) ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT aggregation_batches_window_check CHECK (window_end > window_start),
  CONSTRAINT aggregation_batches_source_count_check CHECK (source_count >= 0),
  CONSTRAINT aggregation_batches_status_check CHECK (status IN ('building', 'published', 'verified', 'failed', 'superseded'))
);

CREATE INDEX IF NOT EXISTS aggregation_batches_source_status_window_idx
  ON aggregation_batches USING btree (source_class, status, window_end);

-- 9. metric_summaries (20 cols)
CREATE TABLE IF NOT EXISTS metric_summaries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  metric_definition_id UUID NOT NULL,
  batch_id UUID NOT NULL,
  granularity TEXT NOT NULL,
  bucket_start TIMESTAMPTZ NOT NULL,
  bucket_end TIMESTAMPTZ NOT NULL,
  dimension_key TEXT NOT NULL,
  dimensions JSONB NOT NULL,
  value_sum NUMERIC(28,6) NOT NULL,
  sample_count BIGINT NOT NULL,
  numerator NUMERIC(28,6),
  denominator NUMERIC(28,6),
  distribution JSONB,
  distinct_sketch BYTEA,
  exact_distinct_count BIGINT,
  sampling_fraction NUMERIC(7,6) NOT NULL,
  coverage_status TEXT NOT NULL,
  revision BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT metric_summaries_bucket_unique UNIQUE (metric_definition_id, granularity, bucket_start, dimension_key),
  CONSTRAINT metric_summaries_metric_definition_id_fkey FOREIGN KEY (metric_definition_id) REFERENCES metric_definitions (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT metric_summaries_batch_id_fkey FOREIGN KEY (batch_id) REFERENCES aggregation_batches (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT metric_summaries_bucket_window_check CHECK (bucket_end > bucket_start),
  CONSTRAINT metric_summaries_sample_count_check CHECK (sample_count >= 0),
  CONSTRAINT metric_summaries_sampling_fraction_check CHECK (sampling_fraction > 0 AND sampling_fraction <= 1),
  CONSTRAINT metric_summaries_distinct_count_check CHECK (exact_distinct_count IS NULL OR exact_distinct_count >= 0),
  CONSTRAINT metric_summaries_granularity_check CHECK (granularity IN ('hour', 'day', 'week', 'month')),
  CONSTRAINT metric_summaries_coverage_status_check CHECK (coverage_status IN ('complete', 'partial', 'sampled', 'unavailable'))
);

CREATE INDEX IF NOT EXISTS metric_summaries_granularity_bucket_idx
  ON metric_summaries USING btree (granularity, bucket_start);

-- 10. product_rankings (11 cols)
CREATE TABLE IF NOT EXISTS product_rankings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL,
  ranking_kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  rule_version INTEGER NOT NULL,
  score NUMERIC(28,6) NOT NULL,
  position INTEGER NOT NULL,
  calculated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT product_rankings_scope_product_unique UNIQUE (ranking_kind, scope_key, product_id),
  CONSTRAINT product_rankings_scope_position_unique UNIQUE (ranking_kind, scope_key, position),
  CONSTRAINT product_rankings_product_id_fkey FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT product_rankings_period_and_position_check CHECK (period_end > period_start AND position > 0),
  CONSTRAINT product_rankings_ranking_kind_check CHECK (ranking_kind IN ('trending', 'bestseller'))
);

-- 11. expenses (13 cols)
CREATE TABLE IF NOT EXISTS expenses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  category TEXT NOT NULL,
  amount_minor BIGINT NOT NULL,
  currency TEXT NOT NULL,
  incurred_on DATE NOT NULL,
  paid_at TIMESTAMPTZ,
  campaign_id UUID,
  order_id UUID,
  entered_by_staff_id UUID NOT NULL,
  reference TEXT,
  description TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT expenses_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES campaigns (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT expenses_order_id_fkey FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT expenses_entered_by_staff_id_fkey FOREIGN KEY (entered_by_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT expenses_amount_minor_check CHECK (amount_minor > 0),
  CONSTRAINT expenses_status_check CHECK (status IN ('draft', 'posted', 'reversed'))
);

CREATE INDEX IF NOT EXISTS expenses_incurred_category_idx ON expenses USING btree (incurred_on, category);

-- 12. campaign_spend (9 cols)
CREATE TABLE IF NOT EXISTS campaign_spend (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id UUID NOT NULL,
  expense_id UUID NOT NULL,
  spend_date DATE NOT NULL,
  amount_minor BIGINT NOT NULL,
  currency TEXT NOT NULL,
  source TEXT NOT NULL,
  external_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT campaign_spend_source_external_key_unique UNIQUE (source, external_key),
  CONSTRAINT campaign_spend_expense_id_unique UNIQUE (expense_id),
  CONSTRAINT campaign_spend_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES campaigns (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT campaign_spend_expense_id_fkey FOREIGN KEY (expense_id) REFERENCES expenses (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT campaign_spend_amount_minor_check CHECK (amount_minor >= 0)
);

CREATE INDEX IF NOT EXISTS campaign_spend_campaign_date_idx ON campaign_spend USING btree (campaign_id, spend_date);

-- 13. Close deferred forward foreign keys across previous domains:
-- 13.1 checkout_attempts.conversion_session_id -> analytics_sessions(id) [from DB-005]
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'checkout_attempts_conversion_session_id_fk'
      AND table_name = 'checkout_attempts'
  ) THEN
    ALTER TABLE checkout_attempts
      ADD CONSTRAINT checkout_attempts_conversion_session_id_fk
      FOREIGN KEY (conversion_session_id) REFERENCES analytics_sessions (id)
      ON DELETE SET NULL ON UPDATE RESTRICT;
  END IF;
END $$;

-- 13.2 retention_evidence.aggregation_batch_id -> aggregation_batches(id) [from DB-002]
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'retention_evidence_aggregation_batch_id_fk'
      AND table_name = 'retention_evidence'
  ) THEN
    ALTER TABLE retention_evidence
      ADD CONSTRAINT retention_evidence_aggregation_batch_id_fk
      FOREIGN KEY (aggregation_batch_id) REFERENCES aggregation_batches (id)
      ON DELETE RESTRICT ON UPDATE RESTRICT;
  END IF;
END $$;

-- 13.3 homepage_section_targets.review_id -> reviews(id) [from DB-004]
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'homepage_section_targets_review_id_fk'
      AND table_name = 'homepage_section_targets'
  ) THEN
    ALTER TABLE homepage_section_targets
      ADD CONSTRAINT homepage_section_targets_review_id_fk
      FOREIGN KEY (review_id) REFERENCES reviews (id)
      ON DELETE RESTRICT ON UPDATE RESTRICT;
  END IF;
END $$;
