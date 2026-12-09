-- FND-004 Initial Baseline Bootstrap Migration
-- Enables pgcrypto for UUID generation and cryptographic operations

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Baseline schema check smoke table for test isolation verification
CREATE TABLE IF NOT EXISTS __harness_smoke_check (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  label VARCHAR(100) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
