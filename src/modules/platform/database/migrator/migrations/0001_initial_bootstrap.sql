-- FND-004 Initial Baseline Bootstrap Migration
-- Enables pgcrypto if available (gen_random_uuid() is built into PostgreSQL 13+ core)

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pgcrypto') THEN
    CREATE EXTENSION IF NOT EXISTS "pgcrypto";
  END IF;
END
$$;

-- Baseline schema check smoke table for test isolation verification
CREATE TABLE IF NOT EXISTS __harness_smoke_check (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  label VARCHAR(100) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
