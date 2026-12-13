-- DB-009: Audit physical constraints, source guards, and migration recovery
-- Canonical Physical Enforcement: Composite source guards, immutable history triggers, last-owner protection, and role separation

-- ============================================================================
-- 1. Database Roles & Least-Privilege Separation
-- ============================================================================
DO $$
BEGIN
  -- Attempt to create roles if current user has CREATEROLE privilege
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'b2c_migration_role') THEN
      CREATE ROLE b2c_migration_role;
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'Insufficient privilege to create b2c_migration_role; skipping';
  END;

  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'b2c_runtime_role') THEN
      CREATE ROLE b2c_runtime_role;
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'Insufficient privilege to create b2c_runtime_role; skipping';
  END;

  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'b2c_backup_role') THEN
      CREATE ROLE b2c_backup_role;
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'Insufficient privilege to create b2c_backup_role; skipping';
  END;
END $$;

DO $$
BEGIN
  -- Assign privileges if roles exist and current user has grant rights
  BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'b2c_backup_role') THEN
      GRANT USAGE ON SCHEMA public TO b2c_backup_role;
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO b2c_backup_role;
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'Insufficient privilege to configure b2c_backup_role; skipping';
  END;

  BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'b2c_runtime_role') THEN
      GRANT USAGE ON SCHEMA public TO b2c_runtime_role;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO b2c_runtime_role;

      -- Revoke direct UPDATE and DELETE on immutable financial/audit ledger tables
      REVOKE UPDATE, DELETE ON audit_events, order_credits, shipment_cost_adjustments,
                               stock_movements, campaign_spend, daily_activity_memberships,
                               analytics_events, retention_evidence FROM b2c_runtime_role;
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'Insufficient privilege to configure b2c_runtime_role; skipping';
  END;
END $$;

-- ============================================================================
-- 2. Immutable History Trigger Guards
-- ============================================================================

CREATE OR REPLACE FUNCTION prevent_immutable_table_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Table % is immutable: direct UPDATE or DELETE is strictly forbidden', TG_TABLE_NAME
    USING ERRCODE = '23514';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_immutable_audit_events ON audit_events;
CREATE TRIGGER trg_immutable_audit_events BEFORE UPDATE OR DELETE ON audit_events
FOR EACH ROW
EXECUTE FUNCTION prevent_immutable_table_mutation();

DROP TRIGGER IF EXISTS trg_immutable_order_credits ON order_credits;
CREATE TRIGGER trg_immutable_order_credits BEFORE UPDATE OR DELETE ON order_credits
FOR EACH ROW
EXECUTE FUNCTION prevent_immutable_table_mutation();

DROP TRIGGER IF EXISTS trg_immutable_shipment_cost_adjustments ON shipment_cost_adjustments;
CREATE TRIGGER trg_immutable_shipment_cost_adjustments BEFORE UPDATE OR DELETE ON shipment_cost_adjustments
FOR EACH ROW
EXECUTE FUNCTION prevent_immutable_table_mutation();

DROP TRIGGER IF EXISTS trg_immutable_stock_movements ON stock_movements;
CREATE TRIGGER trg_immutable_stock_movements BEFORE UPDATE OR DELETE ON stock_movements
FOR EACH ROW
EXECUTE FUNCTION prevent_immutable_table_mutation();

DROP TRIGGER IF EXISTS trg_immutable_campaign_spend ON campaign_spend;
CREATE TRIGGER trg_immutable_campaign_spend BEFORE UPDATE OR DELETE ON campaign_spend
FOR EACH ROW
EXECUTE FUNCTION prevent_immutable_table_mutation();

DROP TRIGGER IF EXISTS trg_immutable_daily_activity_memberships ON daily_activity_memberships;
CREATE TRIGGER trg_immutable_daily_activity_memberships BEFORE UPDATE OR DELETE ON daily_activity_memberships
FOR EACH ROW
EXECUTE FUNCTION prevent_immutable_table_mutation();

DROP TRIGGER IF EXISTS trg_immutable_analytics_events ON analytics_events;
CREATE TRIGGER trg_immutable_analytics_events BEFORE UPDATE OR DELETE ON analytics_events
FOR EACH ROW
EXECUTE FUNCTION prevent_immutable_table_mutation();

DROP TRIGGER IF EXISTS trg_immutable_retention_evidence ON retention_evidence;
CREATE TRIGGER trg_immutable_retention_evidence BEFORE UPDATE OR DELETE ON retention_evidence
FOR EACH ROW
EXECUTE FUNCTION prevent_immutable_table_mutation();

-- Guard posted expenses: deletion forbidden; modification forbidden once posted
CREATE OR REPLACE FUNCTION guard_posted_expenses_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Table expenses is immutable: direct DELETE is forbidden'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'posted' THEN
    RAISE EXCEPTION 'Posted expenses cannot be modified: reversals must be new records'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_expenses_mutation ON expenses;
CREATE TRIGGER trg_guard_expenses_mutation BEFORE UPDATE OR DELETE ON expenses
FOR EACH ROW
EXECUTE FUNCTION guard_posted_expenses_mutation();

-- ============================================================================
-- 3. Composite Source Consistency Triggers
-- ============================================================================

-- A. Return items source consistency with shipment_items and orders
CREATE OR REPLACE FUNCTION check_return_item_source_consistency()
RETURNS TRIGGER AS $$
DECLARE
  v_shipment_order_item UUID;
  v_return_order_id UUID;
  v_order_item_order_id UUID;
BEGIN
  SELECT order_item_id INTO v_shipment_order_item FROM shipment_items WHERE id = NEW.shipment_item_id;
  IF v_shipment_order_item IS NULL OR v_shipment_order_item <> NEW.order_item_id THEN
    RAISE EXCEPTION 'Composite source mismatch: return_items.order_item_id must match shipment_items.order_item_id'
      USING ERRCODE = '23514';
  END IF;

  SELECT order_id INTO v_return_order_id FROM returns WHERE id = NEW.return_id;
  SELECT order_id INTO v_order_item_order_id FROM order_items WHERE id = NEW.order_item_id;
  IF v_return_order_id IS NULL OR v_order_item_order_id IS NULL OR v_return_order_id <> v_order_item_order_id THEN
    RAISE EXCEPTION 'Composite source mismatch: return_items order must match return and order_item order'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_check_return_item_source_consistency ON return_items;
CREATE TRIGGER trg_check_return_item_source_consistency BEFORE INSERT OR UPDATE OF return_id, order_item_id, shipment_item_id ON return_items
FOR EACH ROW
EXECUTE FUNCTION check_return_item_source_consistency();

-- B. Refund source consistency: order_credit, payment_attempt, and return must match refunds.order_id
CREATE OR REPLACE FUNCTION check_refund_source_consistency()
RETURNS TRIGGER AS $$
DECLARE
  v_credit_order_id UUID;
  v_payment_order_id UUID;
  v_return_order_id UUID;
BEGIN
  SELECT order_id INTO v_credit_order_id FROM order_credits WHERE id = NEW.order_credit_id;
  IF v_credit_order_id IS NULL OR v_credit_order_id <> NEW.order_id THEN
    RAISE EXCEPTION 'Composite source mismatch: refunds.order_credit_id must belong to refunds.order_id'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.payment_attempt_id IS NOT NULL THEN
    SELECT order_id INTO v_payment_order_id FROM payment_attempts WHERE id = NEW.payment_attempt_id;
    IF v_payment_order_id IS NULL OR v_payment_order_id <> NEW.order_id THEN
      RAISE EXCEPTION 'Composite source mismatch: refunds.payment_attempt_id must belong to refunds.order_id'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.return_id IS NOT NULL THEN
    SELECT order_id INTO v_return_order_id FROM returns WHERE id = NEW.return_id;
    IF v_return_order_id IS NULL OR v_return_order_id <> NEW.order_id THEN
      RAISE EXCEPTION 'Composite source mismatch: refunds.return_id must belong to refunds.order_id'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_check_refund_source_consistency ON refunds;
CREATE TRIGGER trg_check_refund_source_consistency BEFORE INSERT OR UPDATE OF order_id, order_credit_id, payment_attempt_id, return_id ON refunds
FOR EACH ROW
EXECUTE FUNCTION check_refund_source_consistency();

-- C. Variant option consistency: variant and option must belong to same product; value must belong to option
CREATE OR REPLACE FUNCTION check_variant_option_source_consistency()
RETURNS TRIGGER AS $$
DECLARE
  v_variant_product_id UUID;
  v_option_product_id UUID;
  v_value_option_id UUID;
BEGIN
  SELECT product_id INTO v_variant_product_id FROM variants WHERE id = NEW.variant_id;
  SELECT product_id INTO v_option_product_id FROM product_options WHERE id = NEW.option_id;
  IF v_variant_product_id IS NULL OR v_option_product_id IS NULL OR v_variant_product_id <> v_option_product_id THEN
    RAISE EXCEPTION 'Composite source mismatch: variant_option_values variant and option must belong to the same product'
      USING ERRCODE = '23514';
  END IF;

  SELECT option_id INTO v_value_option_id FROM option_values WHERE id = NEW.value_id;
  IF v_value_option_id IS NULL OR v_value_option_id <> NEW.option_id THEN
    RAISE EXCEPTION 'Composite source mismatch: variant_option_values value_id must belong to option_id'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_check_variant_option_source_consistency ON variant_option_values;
CREATE TRIGGER trg_check_variant_option_source_consistency BEFORE INSERT OR UPDATE OF variant_id, option_id, value_id ON variant_option_values
FOR EACH ROW
EXECUTE FUNCTION check_variant_option_source_consistency();

-- D. Shipment items consistency: shipment and order_item must belong to same order
CREATE OR REPLACE FUNCTION check_shipment_item_source_consistency()
RETURNS TRIGGER AS $$
DECLARE
  v_shipment_order_id UUID;
  v_order_item_order_id UUID;
BEGIN
  SELECT order_id INTO v_shipment_order_id FROM shipments WHERE id = NEW.shipment_id;
  SELECT order_id INTO v_order_item_order_id FROM order_items WHERE id = NEW.order_item_id;
  IF v_shipment_order_id IS NULL OR v_order_item_order_id IS NULL OR v_shipment_order_id <> v_order_item_order_id THEN
    RAISE EXCEPTION 'Composite source mismatch: shipment_items shipment and order_item must belong to the same order'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_check_shipment_item_source_consistency ON shipment_items;
CREATE TRIGGER trg_check_shipment_item_source_consistency BEFORE INSERT OR UPDATE OF shipment_id, order_item_id ON shipment_items
FOR EACH ROW
EXECUTE FUNCTION check_shipment_item_source_consistency();

-- E. Order credit items consistency: credit and order_item must belong to same order; return_item must match
CREATE OR REPLACE FUNCTION check_order_credit_item_source_consistency()
RETURNS TRIGGER AS $$
DECLARE
  v_credit_order_id UUID;
  v_order_item_order_id UUID;
  v_return_item_order_item_id UUID;
BEGIN
  SELECT order_id INTO v_credit_order_id FROM order_credits WHERE id = NEW.credit_id;
  SELECT order_id INTO v_order_item_order_id FROM order_items WHERE id = NEW.order_item_id;
  IF v_credit_order_id IS NULL OR v_order_item_order_id IS NULL OR v_credit_order_id <> v_order_item_order_id THEN
    RAISE EXCEPTION 'Composite source mismatch: order_credit_items credit and order_item must belong to the same order'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.return_item_id IS NOT NULL THEN
    SELECT order_item_id INTO v_return_item_order_item_id FROM return_items WHERE id = NEW.return_item_id;
    IF v_return_item_order_item_id IS NULL OR v_return_item_order_item_id <> NEW.order_item_id THEN
      RAISE EXCEPTION 'Composite source mismatch: order_credit_items return_item_id must match order_item_id'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_check_order_credit_item_source_consistency ON order_credit_items;
CREATE TRIGGER trg_check_order_credit_item_source_consistency BEFORE INSERT OR UPDATE OF credit_id, order_item_id, return_item_id ON order_credit_items
FOR EACH ROW
EXECUTE FUNCTION check_order_credit_item_source_consistency();

-- F. Settlement allocation consistency: shipment and payment_attempt must belong to same order if shipment given
CREATE OR REPLACE FUNCTION check_settlement_allocation_source_consistency()
RETURNS TRIGGER AS $$
DECLARE
  v_shipment_order_id UUID;
  v_payment_order_id UUID;
BEGIN
  IF NEW.shipment_id IS NOT NULL THEN
    SELECT order_id INTO v_shipment_order_id FROM shipments WHERE id = NEW.shipment_id;
    SELECT order_id INTO v_payment_order_id FROM payment_attempts WHERE id = NEW.payment_attempt_id;
    IF v_shipment_order_id IS NULL OR v_payment_order_id IS NULL OR v_shipment_order_id <> v_payment_order_id THEN
      RAISE EXCEPTION 'Composite source mismatch: settlement_allocations shipment and payment_attempt must belong to the same order'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_check_settlement_allocation_source_consistency ON settlement_allocations;
CREATE TRIGGER trg_check_settlement_allocation_source_consistency BEFORE INSERT OR UPDATE OF shipment_id, payment_attempt_id ON settlement_allocations
FOR EACH ROW
EXECUTE FUNCTION check_settlement_allocation_source_consistency();

-- ============================================================================
-- 4. Last-Owner Protection Trigger
-- ============================================================================

CREATE OR REPLACE FUNCTION check_last_owner_protection()
RETURNS TRIGGER AS $$
DECLARE
  v_super_admin_role_id UUID;
  v_remaining_super_admins INTEGER;
BEGIN
  SELECT id INTO v_super_admin_role_id FROM staff_roles WHERE code = 'super_admin';

  IF OLD.role_id = v_super_admin_role_id AND OLD.status = 'active' THEN
    IF (TG_OP = 'DELETE') OR (NEW.status <> 'active') OR (NEW.role_id <> v_super_admin_role_id) THEN
      SELECT COUNT(*) INTO v_remaining_super_admins
      FROM staff_profiles
      WHERE role_id = v_super_admin_role_id
        AND status = 'active'
        AND id <> OLD.id;

      IF v_remaining_super_admins = 0 THEN
        RAISE EXCEPTION 'Last owner protection: cannot delete, demote, or disable the last active super_admin'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_check_last_owner_protection ON staff_profiles;
CREATE TRIGGER trg_check_last_owner_protection BEFORE UPDATE OR DELETE ON staff_profiles
FOR EACH ROW
EXECUTE FUNCTION check_last_owner_protection();
