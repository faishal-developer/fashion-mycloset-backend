-- DB-001: Migrate identity, profiles, permissions, consent, and OTP state
-- Canonical ERD Identity Domain: 12 tables, 97 columns, explicit constraints and indexes

-- 1. users: Shared authentication identity
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email_normalized TEXT,
  phone_e164 TEXT,
  password_hash TEXT,
  email_verified_at TIMESTAMPTZ,
  phone_verified_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'pending_registration',
  auth_revision BIGINT NOT NULL DEFAULT 1,
  last_login_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT users_email_normalized_unique UNIQUE (email_normalized),
  CONSTRAINT users_phone_e164_unique UNIQUE (phone_e164),
  CONSTRAINT users_contact_check CHECK (email_normalized IS NOT NULL OR phone_e164 IS NOT NULL OR status = 'anonymized'),
  CONSTRAINT users_auth_revision_check CHECK (auth_revision > 0),
  CONSTRAINT users_status_check CHECK (status IN ('pending_registration', 'active', 'disabled', 'anonymized'))
);

-- 2. customer_profiles: Registered customer extension
CREATE TABLE IF NOT EXISTS customer_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL,
  display_name TEXT NOT NULL,
  locale TEXT NOT NULL DEFAULT 'en',
  preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT customer_profiles_user_id_unique UNIQUE (user_id),
  CONSTRAINT customer_profiles_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- 3. staff_roles: Three fixed staff roles (super_admin, admin, maker_agent)
CREATE TABLE IF NOT EXISTS staff_roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  default_business_access BOOLEAN NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT staff_roles_code_unique UNIQUE (code),
  CONSTRAINT staff_roles_code_check CHECK (code IN ('super_admin', 'admin', 'maker_agent'))
);

-- 4. staff_profiles: Staff state and authorization revision
CREATE TABLE IF NOT EXISTS staff_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL,
  role_id UUID NOT NULL,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL,
  permission_revision BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT staff_profiles_user_id_unique UNIQUE (user_id),
  CONSTRAINT staff_profiles_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT staff_profiles_role_id_fk FOREIGN KEY (role_id) REFERENCES staff_roles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT staff_profiles_permission_revision_check CHECK (permission_revision > 0),
  CONSTRAINT staff_profiles_status_check CHECK (status IN ('active', 'disabled'))
);

-- 5. permissions: Allowlisted module/action catalog
CREATE TABLE IF NOT EXISTS permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL,
  module TEXT NOT NULL,
  action TEXT NOT NULL,
  governance_only BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT permissions_code_unique UNIQUE (code),
  CONSTRAINT permissions_module_action_unique UNIQUE (module, action),
  CONSTRAINT permissions_action_check CHECK (action IN ('view', 'create', 'edit', 'delete', 'export', 'manage', 'publish', 'refund', 'execute'))
);

-- 6. role_permissions: Materialized role defaults
CREATE TABLE IF NOT EXISTS role_permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role_id UUID NOT NULL,
  permission_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT role_permissions_role_permission_unique UNIQUE (role_id, permission_id),
  CONSTRAINT role_permissions_role_id_fk FOREIGN KEY (role_id) REFERENCES staff_roles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT role_permissions_permission_id_fk FOREIGN KEY (permission_id) REFERENCES permissions (id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- 7. staff_permission_overrides: Per-person allow/deny overrides
CREATE TABLE IF NOT EXISTS staff_permission_overrides (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_id UUID NOT NULL,
  permission_id UUID NOT NULL,
  effect TEXT NOT NULL,
  changed_by_staff_id UUID NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT staff_permission_overrides_staff_permission_unique UNIQUE (staff_id, permission_id),
  CONSTRAINT staff_permission_overrides_staff_id_fk FOREIGN KEY (staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT staff_permission_overrides_permission_id_fk FOREIGN KEY (permission_id) REFERENCES permissions (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT staff_permission_overrides_changed_by_staff_id_fk FOREIGN KEY (changed_by_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT staff_permission_overrides_effect_check CHECK (effect IN ('allow', 'deny'))
);

-- 8. auth_sessions: Durable JWT refresh-session state and immediate revocation
CREATE TABLE IF NOT EXISTS auth_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL,
  refresh_token_hash TEXT NOT NULL,
  audience TEXT NOT NULL,
  auth_revision BIGINT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT auth_sessions_refresh_token_hash_unique UNIQUE (refresh_token_hash),
  CONSTRAINT auth_sessions_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT auth_sessions_audience_check CHECK (audience IN ('customer', 'staff'))
);

CREATE INDEX IF NOT EXISTS auth_sessions_user_id_expires_at_idx ON auth_sessions (user_id, expires_at);
CREATE INDEX IF NOT EXISTS auth_sessions_expires_at_idx ON auth_sessions (expires_at);

-- 9. verification_challenges: Registration and forgot-password OTP challenges only
CREATE TABLE IF NOT EXISTS verification_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID,
  purpose TEXT NOT NULL,
  target_hash TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  generation INTEGER NOT NULL DEFAULT 1,
  last_sent_at TIMESTAMPTZ,
  CONSTRAINT verification_challenges_token_hash_unique UNIQUE (token_hash),
  CONSTRAINT verification_challenges_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT verification_challenges_purpose_check CHECK (purpose IN ('registration', 'password_reset')),
  CONSTRAINT verification_challenges_attempts_check CHECK (attempt_count >= 0 AND max_attempts > 0 AND attempt_count <= max_attempts),
  CONSTRAINT verification_challenges_generation_check CHECK (generation > 0)
);

CREATE INDEX IF NOT EXISTS verification_challenges_target_purpose_expires_idx ON verification_challenges (target_hash, purpose, expires_at);
CREATE INDEX IF NOT EXISTS verification_challenges_expires_at_idx ON verification_challenges (expires_at);

-- 10. customer_addresses: Saved addresses with single default per customer
CREATE TABLE IF NOT EXISTS customer_addresses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL,
  label TEXT NOT NULL,
  recipient_name TEXT NOT NULL,
  phone_e164 TEXT NOT NULL,
  country_code TEXT NOT NULL DEFAULT 'BD',
  district TEXT NOT NULL,
  area TEXT NOT NULL,
  postal_code TEXT,
  address_line TEXT NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT customer_addresses_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS customer_addresses_customer_default_idx ON customer_addresses (customer_id) WHERE is_default = TRUE;
CREATE INDEX IF NOT EXISTS customer_addresses_customer_id_idx ON customer_addresses (customer_id);

-- 11. consent_events: Customer and anonymous consent history
CREATE TABLE IF NOT EXISTS consent_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID,
  anonymous_subject_hash TEXT,
  purpose TEXT NOT NULL,
  decision TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  source TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT consent_events_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT consent_events_subject_check CHECK (user_id IS NOT NULL OR anonymous_subject_hash IS NOT NULL),
  CONSTRAINT consent_events_purpose_check CHECK (purpose IN ('analytics', 'marketing', 'restock', 'support', 'review_publication', 'order_demographics')),
  CONSTRAINT consent_events_decision_check CHECK (decision IN ('grant', 'withdraw'))
);

CREATE INDEX IF NOT EXISTS consent_events_user_purpose_occurred_idx ON consent_events (user_id, purpose, occurred_at);
CREATE INDEX IF NOT EXISTS consent_events_anonymous_purpose_occurred_idx ON consent_events (anonymous_subject_hash, purpose, occurred_at);

-- 12. security_throttles: Durable login/OTP/lookup abuse counters
CREATE TABLE IF NOT EXISTS security_throttles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope TEXT NOT NULL,
  subject_hash TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  window_end TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL,
  blocked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT security_throttles_scope_subject_window_unique UNIQUE (scope, subject_hash, window_start),
  CONSTRAINT security_throttles_window_check CHECK (window_end > window_start AND attempts >= 0)
);

CREATE INDEX IF NOT EXISTS security_throttles_window_end_idx ON security_throttles (window_end);
