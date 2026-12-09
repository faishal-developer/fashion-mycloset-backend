-- DB-006: Migrate shipping, returns, credits, refunds and settlement sources
-- Canonical ERD Fulfillment & Financial Settlement Domain: 13 tables, 144 columns, cash vs credit distinction, payment attempt idempotency, shipment tracking, return waiver quantities, courier settlement equations, and reversal uniqueness

-- 1. payment_attempts: Payment captures, COD collections, and provider transactions
CREATE TABLE IF NOT EXISTS payment_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL,
  method TEXT NOT NULL,
  provider TEXT NOT NULL,
  merchant_account TEXT NOT NULL,
  provider_reference TEXT,
  idempotency_key TEXT NOT NULL,
  amount_minor BIGINT NOT NULL,
  captured_minor BIGINT NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL,
  captured_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT payment_attempts_order_id_fk FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT payment_attempts_idempotency_key_unique UNIQUE (idempotency_key),
  CONSTRAINT payment_attempts_provider_reference_unique UNIQUE (provider, merchant_account, provider_reference),
  CONSTRAINT payment_attempts_amounts_check CHECK (amount_minor >= 0 AND captured_minor >= 0 AND captured_minor <= amount_minor),
  CONSTRAINT payment_attempts_method_check CHECK (method IN ('cod', 'digital')),
  CONSTRAINT payment_attempts_status_check CHECK (status IN ('initiated', 'pending', 'captured', 'partially_captured', 'failed', 'cancelled', 'uncertain'))
);

CREATE INDEX IF NOT EXISTS payment_attempts_order_id_idx ON payment_attempts (order_id);
CREATE INDEX IF NOT EXISTS payment_attempts_status_created_idx ON payment_attempts (status, created_at);

-- 2. shipments: Courier consignments, tracking, and delivery cost baselines
CREATE TABLE IF NOT EXISTS shipments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL,
  courier TEXT NOT NULL,
  merchant_account TEXT NOT NULL,
  booking_key TEXT NOT NULL,
  tracking_number TEXT,
  status TEXT NOT NULL,
  delivery_cost_minor BIGINT NOT NULL,
  cod_expected_minor BIGINT NOT NULL,
  shipped_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivery_cost_posted_at TIMESTAMPTZ,
  CONSTRAINT shipments_order_id_fk FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT shipments_booking_key_unique UNIQUE (booking_key),
  CONSTRAINT shipments_courier_tracking_unique UNIQUE (courier, merchant_account, tracking_number),
  CONSTRAINT shipments_amounts_check CHECK (delivery_cost_minor >= 0 AND cod_expected_minor >= 0),
  CONSTRAINT shipments_status_check CHECK (status IN ('pending', 'booked', 'shipped', 'out_for_delivery', 'delivered', 'failed_delivery', 'returned', 'cancelled'))
);

CREATE INDEX IF NOT EXISTS shipments_order_id_idx ON shipments (order_id);
CREATE INDEX IF NOT EXISTS shipments_status_updated_idx ON shipments (status, updated_at);

-- 3. shipment_items: Shipped line items with frozen COGS and revenue allocations
CREATE TABLE IF NOT EXISTS shipment_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id UUID NOT NULL,
  order_item_id UUID NOT NULL,
  quantity INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  unit_cost NUMERIC(20,6),
  merchandise_minor BIGINT NOT NULL,
  discount_minor BIGINT NOT NULL,
  tax_minor BIGINT NOT NULL,
  delivery_revenue_minor BIGINT NOT NULL,
  CONSTRAINT shipment_items_shipment_id_fk FOREIGN KEY (shipment_id) REFERENCES shipments (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT shipment_items_order_item_id_fk FOREIGN KEY (order_item_id) REFERENCES order_items (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT shipment_items_shipment_order_item_unique UNIQUE (shipment_id, order_item_id),
  CONSTRAINT shipment_items_quantity_check CHECK (quantity > 0),
  CONSTRAINT shipment_items_unit_cost_check CHECK (unit_cost IS NULL OR unit_cost >= 0),
  CONSTRAINT shipment_items_amounts_check CHECK (merchandise_minor >= 0 AND discount_minor >= 0 AND discount_minor <= merchandise_minor AND tax_minor >= 0 AND delivery_revenue_minor >= 0)
);

CREATE INDEX IF NOT EXISTS shipment_items_order_item_id_idx ON shipment_items (order_item_id);

-- 4. shipment_events: Courier webhook / tracking scan milestone events
CREATE TABLE IF NOT EXISTS shipment_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id UUID NOT NULL,
  event_key TEXT NOT NULL,
  status TEXT NOT NULL,
  description TEXT,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT shipment_events_shipment_id_fk FOREIGN KEY (shipment_id) REFERENCES shipments (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT shipment_events_shipment_event_key_unique UNIQUE (shipment_id, event_key)
);

CREATE INDEX IF NOT EXISTS shipment_events_shipment_occurred_idx ON shipment_events (shipment_id, occurred_at);

-- 5. shipment_cost_adjustments: Immutable audited delivery fee updates and adjustments
CREATE TABLE IF NOT EXISTS shipment_cost_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id UUID NOT NULL,
  actor_staff_id UUID NOT NULL,
  operation_key TEXT NOT NULL,
  delta_minor BIGINT NOT NULL,
  reason TEXT NOT NULL,
  posted_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT shipment_cost_adjustments_shipment_id_fk FOREIGN KEY (shipment_id) REFERENCES shipments (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT shipment_cost_adjustments_actor_staff_id_fk FOREIGN KEY (actor_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT shipment_cost_adjustments_operation_key_unique UNIQUE (operation_key),
  CONSTRAINT shipment_cost_adjustments_delta_check CHECK (delta_minor <> 0)
);

CREATE INDEX IF NOT EXISTS shipment_cost_adjustments_shipment_posted_idx ON shipment_cost_adjustments (shipment_id, posted_at);

-- 6. returns: RMA return, exchange, or failed delivery requests
CREATE TABLE IF NOT EXISTS returns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL,
  requested_by_customer_id UUID,
  handled_by_staff_id UUID,
  replacement_order_id UUID,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT NOT NULL,
  received_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT returns_order_id_fk FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT returns_requested_by_customer_id_fk FOREIGN KEY (requested_by_customer_id) REFERENCES customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT returns_handled_by_staff_id_fk FOREIGN KEY (handled_by_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT returns_replacement_order_id_fk FOREIGN KEY (replacement_order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT returns_replacement_not_self_check CHECK (replacement_order_id IS NULL OR replacement_order_id <> order_id),
  CONSTRAINT returns_kind_check CHECK (kind IN ('return', 'exchange', 'failed_delivery')),
  CONSTRAINT returns_status_check CHECK (status IN ('requested', 'approved', 'in_transit', 'received', 'inspected', 'closed', 'rejected'))
);

CREATE INDEX IF NOT EXISTS returns_order_id_idx ON returns (order_id);
CREATE INDEX IF NOT EXISTS returns_status_created_idx ON returns (status, created_at);

-- 7. return_items: Specific items, source shipments, inspection dispositions, and waived quantities
CREATE TABLE IF NOT EXISTS return_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  return_id UUID NOT NULL,
  order_item_id UUID NOT NULL,
  requested_quantity INTEGER NOT NULL,
  received_quantity INTEGER NOT NULL DEFAULT 0,
  sellable_quantity INTEGER NOT NULL DEFAULT 0,
  damaged_quantity INTEGER NOT NULL DEFAULT 0,
  disposition TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  shipment_item_id UUID NOT NULL,
  waived_quantity INTEGER NOT NULL DEFAULT 0,
  inspected_at TIMESTAMPTZ,
  loss_reason TEXT,
  CONSTRAINT return_items_return_id_fk FOREIGN KEY (return_id) REFERENCES returns (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT return_items_order_item_id_fk FOREIGN KEY (order_item_id) REFERENCES order_items (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT return_items_shipment_item_id_fk FOREIGN KEY (shipment_item_id) REFERENCES shipment_items (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT return_items_return_shipment_item_unique UNIQUE (return_id, shipment_item_id),
  CONSTRAINT return_items_requested_quantity_check CHECK (requested_quantity > 0),
  CONSTRAINT return_items_received_quantity_check CHECK (received_quantity BETWEEN 0 AND requested_quantity),
  CONSTRAINT return_items_disposition_quantities_check CHECK (sellable_quantity >= 0 AND damaged_quantity >= 0 AND sellable_quantity + damaged_quantity <= received_quantity),
  CONSTRAINT return_items_disposition_check CHECK (disposition IN ('pending', 'quarantine', 'sellable', 'damaged', 'mixed', 'rejected')),
  CONSTRAINT return_items_waived_quantity_check CHECK (waived_quantity >= 0 AND received_quantity + waived_quantity <= requested_quantity)
);

CREATE INDEX IF NOT EXISTS return_items_order_item_id_idx ON return_items (order_item_id);
CREATE INDEX IF NOT EXISTS return_items_shipment_item_id_idx ON return_items (shipment_item_id);

-- 8. settlements: Remittance reconciliation batches from courier or payment partner
CREATE TABLE IF NOT EXISTS settlements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL,
  merchant_account TEXT NOT NULL,
  external_reference TEXT NOT NULL,
  currency TEXT NOT NULL,
  gross_minor BIGINT NOT NULL,
  fees_minor BIGINT NOT NULL,
  adjustments_minor BIGINT NOT NULL,
  net_minor BIGINT NOT NULL,
  settled_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT settlements_provider_reference_unique UNIQUE (provider, merchant_account, external_reference),
  CONSTRAINT settlements_amounts_check CHECK (gross_minor >= 0 AND fees_minor >= 0),
  CONSTRAINT settlements_net_equation_check CHECK (net_minor = gross_minor - fees_minor + adjustments_minor),
  CONSTRAINT settlements_status_check CHECK (status IN ('imported', 'partially_matched', 'matched', 'disputed'))
);

-- 9. settlement_allocations: Line allocations matching payments/shipments to settlements
CREATE TABLE IF NOT EXISTS settlement_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_id UUID NOT NULL,
  payment_attempt_id UUID NOT NULL,
  shipment_id UUID,
  external_line_reference TEXT NOT NULL,
  gross_minor BIGINT NOT NULL,
  fees_minor BIGINT NOT NULL,
  adjustments_minor BIGINT NOT NULL,
  net_minor BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT settlement_allocations_settlement_id_fk FOREIGN KEY (settlement_id) REFERENCES settlements (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT settlement_allocations_payment_attempt_id_fk FOREIGN KEY (payment_attempt_id) REFERENCES payment_attempts (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT settlement_allocations_shipment_id_fk FOREIGN KEY (shipment_id) REFERENCES shipments (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT settlement_allocations_line_unique UNIQUE (settlement_id, external_line_reference),
  CONSTRAINT settlement_allocations_amounts_check CHECK (gross_minor >= 0 AND fees_minor >= 0),
  CONSTRAINT settlement_allocations_net_equation_check CHECK (net_minor = gross_minor - fees_minor + adjustments_minor)
);

CREATE INDEX IF NOT EXISTS settlement_allocations_payment_attempt_idx ON settlement_allocations (payment_attempt_id);
CREATE INDEX IF NOT EXISTS settlement_allocations_shipment_idx ON settlement_allocations (shipment_id);

-- 10. order_credits: Immutable non-cash accounting adjustments and claim adjustments
CREATE TABLE IF NOT EXISTS order_credits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL,
  return_id UUID,
  posted_by_staff_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  direction TEXT NOT NULL,
  reversal_of_id UUID,
  merchandise_minor BIGINT NOT NULL,
  tax_minor BIGINT NOT NULL,
  delivery_minor BIGINT NOT NULL,
  total_minor BIGINT NOT NULL,
  reason TEXT NOT NULL,
  posted_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT order_credits_order_id_fk FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_credits_return_id_fk FOREIGN KEY (return_id) REFERENCES returns (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_credits_posted_by_staff_id_fk FOREIGN KEY (posted_by_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_credits_reversal_of_id_fk FOREIGN KEY (reversal_of_id) REFERENCES order_credits (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_credits_idempotency_key_unique UNIQUE (idempotency_key),
  CONSTRAINT order_credits_direction_check CHECK (direction IN ('credit', 'reversal')),
  CONSTRAINT order_credits_amounts_check CHECK (merchandise_minor >= 0 AND tax_minor >= 0 AND delivery_minor >= 0),
  CONSTRAINT order_credits_total_check CHECK (total_minor = merchandise_minor + tax_minor + delivery_minor AND total_minor > 0),
  CONSTRAINT order_credits_reversal_check CHECK ((direction = 'credit' AND reversal_of_id IS NULL) OR (direction = 'reversal' AND reversal_of_id IS NOT NULL AND reversal_of_id <> id))
);

CREATE UNIQUE INDEX IF NOT EXISTS order_credits_reversal_of_unique ON order_credits (reversal_of_id) WHERE reversal_of_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS order_credits_order_posted_idx ON order_credits (order_id, posted_at);
CREATE INDEX IF NOT EXISTS order_credits_return_id_idx ON order_credits (return_id);

-- 11. order_credit_items: Line item itemization for credits and claim adjustments
CREATE TABLE IF NOT EXISTS order_credit_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  credit_id UUID NOT NULL,
  order_item_id UUID NOT NULL,
  return_item_id UUID,
  quantity INTEGER NOT NULL,
  merchandise_minor BIGINT NOT NULL,
  tax_minor BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT order_credit_items_credit_id_fk FOREIGN KEY (credit_id) REFERENCES order_credits (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_credit_items_order_item_id_fk FOREIGN KEY (order_item_id) REFERENCES order_items (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_credit_items_return_item_id_fk FOREIGN KEY (return_item_id) REFERENCES return_items (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_credit_items_amounts_check CHECK (quantity >= 0 AND merchandise_minor >= 0 AND tax_minor >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS order_credit_items_return_item_unique ON order_credit_items (credit_id, order_item_id, return_item_id) WHERE return_item_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS order_credit_items_no_return_item_unique ON order_credit_items (credit_id, order_item_id) WHERE return_item_id IS NULL;
CREATE INDEX IF NOT EXISTS order_credit_items_order_item_id_idx ON order_credit_items (order_item_id);
CREATE INDEX IF NOT EXISTS order_credit_items_return_item_id_idx ON order_credit_items (return_item_id);

-- 12. refunds: Actual cash disbursement refunds linked to credits and payment captures
CREATE TABLE IF NOT EXISTS refunds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL,
  payment_attempt_id UUID,
  return_id UUID,
  requested_by_staff_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  provider_reference TEXT,
  merchandise_minor BIGINT NOT NULL,
  delivery_minor BIGINT NOT NULL,
  tax_minor BIGINT NOT NULL,
  total_minor BIGINT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT NOT NULL,
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  order_credit_id UUID NOT NULL,
  CONSTRAINT refunds_order_id_fk FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT refunds_payment_attempt_id_fk FOREIGN KEY (payment_attempt_id) REFERENCES payment_attempts (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT refunds_return_id_fk FOREIGN KEY (return_id) REFERENCES returns (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT refunds_requested_by_staff_id_fk FOREIGN KEY (requested_by_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT refunds_order_credit_id_fk FOREIGN KEY (order_credit_id) REFERENCES order_credits (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT refunds_idempotency_key_unique UNIQUE (idempotency_key),
  CONSTRAINT refunds_amounts_check CHECK (merchandise_minor >= 0 AND delivery_minor >= 0 AND tax_minor >= 0),
  CONSTRAINT refunds_total_equation_check CHECK (total_minor = merchandise_minor + delivery_minor + tax_minor AND total_minor > 0),
  CONSTRAINT refunds_status_check CHECK (status IN ('requested', 'approved', 'submitted', 'succeeded', 'failed', 'uncertain', 'rejected', 'cancelled'))
);

CREATE INDEX IF NOT EXISTS refunds_order_id_idx ON refunds (order_id);
CREATE INDEX IF NOT EXISTS refunds_status_created_idx ON refunds (status, created_at);
CREATE INDEX IF NOT EXISTS refunds_order_credit_id_idx ON refunds (order_credit_id);

-- 13. refund_items: Specific items itemized on a cash refund disbursement
CREATE TABLE IF NOT EXISTS refund_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  refund_id UUID NOT NULL,
  order_item_id UUID NOT NULL,
  quantity INTEGER NOT NULL,
  merchandise_minor BIGINT NOT NULL,
  tax_minor BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT refund_items_refund_id_fk FOREIGN KEY (refund_id) REFERENCES refunds (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT refund_items_order_item_id_fk FOREIGN KEY (order_item_id) REFERENCES order_items (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT refund_items_refund_order_item_unique UNIQUE (refund_id, order_item_id),
  CONSTRAINT refund_items_amounts_check CHECK (quantity >= 0 AND merchandise_minor >= 0 AND tax_minor >= 0)
);

CREATE INDEX IF NOT EXISTS refund_items_order_item_id_idx ON refund_items (order_item_id);
