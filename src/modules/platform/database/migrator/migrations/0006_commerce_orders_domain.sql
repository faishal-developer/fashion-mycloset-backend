-- DB-005: Migrate carts, checkout, order snapshots and coupon claims
-- Canonical ERD Commerce & Marketing Domain: 11 tables, 135 columns, active-cart partial uniqueness, subject XORs, immutable staff actor binding, order snapshot equations, and coupon claims

-- 1. delivery_zones: Geographical delivery regions and rate policy rules
CREATE TABLE IF NOT EXISTS delivery_zones (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  country_code TEXT NOT NULL DEFAULT 'BD',
  area_rules JSONB NOT NULL,
  active BOOLEAN NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT delivery_zones_code_unique UNIQUE (code)
);

-- 2. delivery_rates: Zone-specific shipping fee rates and COD surcharge thresholds
CREATE TABLE IF NOT EXISTS delivery_rates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  zone_id UUID NOT NULL,
  method_code TEXT NOT NULL,
  base_minor BIGINT NOT NULL,
  per_kg_minor BIGINT NOT NULL,
  cod_fee_minor BIGINT NOT NULL,
  free_threshold_minor BIGINT,
  active BOOLEAN NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT delivery_rates_zone_id_fk FOREIGN KEY (zone_id) REFERENCES delivery_zones (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT delivery_rates_zone_method_unique UNIQUE (zone_id, method_code),
  CONSTRAINT delivery_rates_amounts_check CHECK (base_minor >= 0 AND per_kg_minor >= 0 AND cod_fee_minor >= 0),
  CONSTRAINT delivery_rates_free_threshold_check CHECK (free_threshold_minor IS NULL OR free_threshold_minor >= 0)
);

-- 3. carts: Customer and guest active carts with single-active-cart partial index
CREATE TABLE IF NOT EXISTS carts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID,
  guest_token_hash TEXT,
  status TEXT NOT NULL,
  last_activity_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revision BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT carts_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT carts_subject_xor_check CHECK (num_nonnulls(customer_id, guest_token_hash) = 1),
  CONSTRAINT carts_status_check CHECK (status IN ('active', 'converted', 'merged', 'abandoned'))
);

CREATE UNIQUE INDEX IF NOT EXISTS carts_customer_active_idx ON carts (customer_id) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS carts_guest_active_idx ON carts (guest_token_hash) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS carts_status_activity_idx ON carts (status, last_activity_at);

-- 4. cart_items: Items associated with shopping carts
CREATE TABLE IF NOT EXISTS cart_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cart_id UUID NOT NULL,
  variant_id UUID NOT NULL,
  quantity INTEGER NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cart_items_cart_id_fk FOREIGN KEY (cart_id) REFERENCES carts (id) ON DELETE CASCADE ON UPDATE RESTRICT,
  CONSTRAINT cart_items_variant_id_fk FOREIGN KEY (variant_id) REFERENCES variants (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT cart_items_cart_variant_unique UNIQUE (cart_id, variant_id),
  CONSTRAINT cart_items_quantity_check CHECK (quantity > 0)
);

-- 5. checkout_attempts: Idempotent checkout sessions and price quote snapshots
-- Note: Forward FK from conversion_session_id to analytics_sessions(id) is deferred to DB-008/DB-009
CREATE TABLE IF NOT EXISTS checkout_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cart_id UUID,
  conversion_session_id UUID,
  conversion_context JSONB NOT NULL DEFAULT '{"schema_version":1,"state":"untracked"}'::jsonb,
  customer_id UUID,
  guest_subject_hash TEXT,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  quoted_total_minor BIGINT NOT NULL,
  quote_snapshot JSONB NOT NULL,
  currency TEXT NOT NULL DEFAULT 'BDT',
  status TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  initiated_by_staff_id UUID,
  CONSTRAINT checkout_attempts_idempotency_key_unique UNIQUE (idempotency_key),
  CONSTRAINT checkout_attempts_cart_id_fk FOREIGN KEY (cart_id) REFERENCES carts (id) ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT checkout_attempts_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT checkout_attempts_initiated_by_staff_id_fk FOREIGN KEY (initiated_by_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT checkout_attempts_subject_xor_check CHECK (num_nonnulls(customer_id, guest_subject_hash) = 1),
  CONSTRAINT checkout_attempts_quoted_total_check CHECK (quoted_total_minor >= 0),
  CONSTRAINT checkout_attempts_status_check CHECK (status IN ('started', 'quoted', 'submitted', 'expired', 'failed')),
  CONSTRAINT checkout_attempts_conversion_context_typeof_check CHECK (jsonb_typeof(conversion_context) = 'object' AND octet_length(conversion_context::text) <= 256),
  CONSTRAINT checkout_attempts_conversion_context_version_check CHECK ((conversion_context->>'schema_version') IS NOT NULL AND conversion_context->>'schema_version' = '1'),
  CONSTRAINT checkout_attempts_conversion_context_keys_check CHECK (conversion_context ?& ARRAY['schema_version', 'state']),
  CONSTRAINT checkout_attempts_conversion_context_state_check CHECK (conversion_context->>'state' IS NOT NULL AND conversion_context->>'state' IN ('untracked', 'tracked', 'summarized', 'withdrawn')),
  CONSTRAINT checkout_attempts_conversion_context_tracked_check CHECK (
    ((conversion_context->>'state' = 'tracked') AND conversion_session_id IS NOT NULL AND (conversion_context ? 'consent_policy_version') AND jsonb_typeof(conversion_context->'consent_policy_version') = 'string' AND char_length(conversion_context->>'consent_policy_version') BETWEEN 1 AND 64) OR
    ((conversion_context->>'state' IN ('untracked', 'summarized', 'withdrawn')) AND conversion_session_id IS NULL AND NOT (conversion_context ? 'consent_policy_version'))
  )
);

CREATE INDEX IF NOT EXISTS checkout_attempts_conversion_session_idx ON checkout_attempts (conversion_session_id) WHERE conversion_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS checkout_attempts_staff_created_idx ON checkout_attempts (initiated_by_staff_id, created_at);
CREATE INDEX IF NOT EXISTS checkout_attempts_status_expires_idx ON checkout_attempts (status, expires_at);

-- 6. orders: Canonical commerce orders, public numbers, financial sums, and demographic snapshots
CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  checkout_id UUID NOT NULL,
  customer_id UUID,
  public_number TEXT NOT NULL,
  placed_as_guest BOOLEAN NOT NULL,
  fulfillment_status TEXT NOT NULL,
  payment_status TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'BDT',
  subtotal_minor BIGINT NOT NULL,
  discount_minor BIGINT NOT NULL,
  delivery_minor BIGINT NOT NULL,
  tax_minor BIGINT NOT NULL,
  payable_minor BIGINT NOT NULL,
  cost_basis_snapshot JSONB NOT NULL,
  placed_at TIMESTAMPTZ NOT NULL,
  delivered_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  revision BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  guest_access_token_hash TEXT,
  demographic_consent_id UUID,
  demographic_snapshot JSONB NOT NULL DEFAULT '{"schema_version":1,"age_band":"unknown","gender":"unknown","source":"not_provided"}'::jsonb,
  CONSTRAINT orders_checkout_id_unique UNIQUE (checkout_id),
  CONSTRAINT orders_public_number_unique UNIQUE (public_number),
  CONSTRAINT orders_checkout_id_fk FOREIGN KEY (checkout_id) REFERENCES checkout_attempts (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT orders_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT orders_demographic_consent_id_fk FOREIGN KEY (demographic_consent_id) REFERENCES consent_events (id) ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT orders_amounts_check CHECK (subtotal_minor >= 0 AND discount_minor >= 0 AND delivery_minor >= 0 AND tax_minor >= 0 AND payable_minor >= 0),
  CONSTRAINT orders_payable_equation_check CHECK (payable_minor = subtotal_minor - discount_minor + delivery_minor + tax_minor),
  CONSTRAINT orders_fulfillment_status_check CHECK (fulfillment_status IN ('pending', 'confirmed', 'processing', 'packed', 'shipped', 'out_for_delivery', 'delivered', 'cancelled', 'failed_delivery', 'partially_returned', 'returned')),
  CONSTRAINT orders_payment_status_check CHECK (payment_status IN ('unpaid', 'pending', 'paid', 'partially_paid', 'partially_refunded', 'refunded', 'failed')),
  CONSTRAINT orders_demographic_snapshot_typeof_check CHECK (jsonb_typeof(demographic_snapshot) = 'object' AND octet_length(demographic_snapshot::text) <= 256),
  CONSTRAINT orders_demographic_snapshot_keys_check CHECK (demographic_snapshot ?& ARRAY['schema_version', 'age_band', 'gender', 'source']),
  CONSTRAINT orders_demographic_snapshot_version_check CHECK (demographic_snapshot->>'schema_version' IS NOT NULL AND demographic_snapshot->>'schema_version' = '1'),
  CONSTRAINT orders_demographic_snapshot_age_band_check CHECK (demographic_snapshot->>'age_band' IS NOT NULL AND demographic_snapshot->>'age_band' IN ('18_24', '25_34', '35_44', '45_54', '55_64', '65_plus', 'unknown')),
  CONSTRAINT orders_demographic_snapshot_gender_check CHECK (demographic_snapshot->>'gender' IS NOT NULL AND demographic_snapshot->>'gender' IN ('woman', 'man', 'non_binary', 'another_identity', 'prefer_not_to_say', 'unknown')),
  CONSTRAINT orders_demographic_snapshot_source_check CHECK (demographic_snapshot->>'source' IS NOT NULL AND demographic_snapshot->>'source' IN ('self_reported_checkout', 'not_provided', 'withdrawn', 'expired')),
  CONSTRAINT orders_demographic_snapshot_consent_check CHECK (
    (demographic_snapshot->>'source' = 'self_reported_checkout' AND demographic_consent_id IS NOT NULL) OR
    (demographic_snapshot->>'source' IN ('not_provided', 'withdrawn', 'expired') AND demographic_snapshot->>'age_band' = 'unknown' AND demographic_snapshot->>'gender' = 'unknown' AND demographic_consent_id IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS orders_customer_placed_idx ON orders (customer_id, placed_at);
CREATE INDEX IF NOT EXISTS orders_fulfillment_placed_idx ON orders (fulfillment_status, placed_at);
CREATE INDEX IF NOT EXISTS orders_placed_at_idx ON orders (placed_at);
CREATE INDEX IF NOT EXISTS orders_demographic_consent_idx ON orders (demographic_consent_id) WHERE demographic_consent_id IS NOT NULL;

-- 7. order_addresses: Historical address snapshots (shipping/billing) per order
CREATE TABLE IF NOT EXISTS order_addresses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL,
  kind TEXT NOT NULL,
  recipient_name TEXT NOT NULL,
  phone_e164 TEXT NOT NULL,
  email TEXT,
  country_code TEXT NOT NULL,
  district TEXT NOT NULL,
  area TEXT NOT NULL,
  postal_code TEXT,
  address_line TEXT NOT NULL,
  delivery_zone_snapshot JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  district_code TEXT,
  area_code TEXT,
  CONSTRAINT order_addresses_order_id_fk FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_addresses_order_kind_unique UNIQUE (order_id, kind),
  CONSTRAINT order_addresses_kind_check CHECK (kind IN ('shipping', 'billing')),
  CONSTRAINT order_addresses_codes_check CHECK (area_code IS NULL OR district_code IS NOT NULL)
);

-- 8. order_items: Frozen order line items, pricing, costs, and line calculations
CREATE TABLE IF NOT EXISTS order_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL,
  variant_id UUID NOT NULL,
  product_id UUID NOT NULL,
  category_id UUID NOT NULL,
  line_number INTEGER NOT NULL,
  sku_snapshot TEXT NOT NULL,
  name_snapshot TEXT NOT NULL,
  options_snapshot JSONB NOT NULL,
  quantity INTEGER NOT NULL,
  unit_price_minor BIGINT NOT NULL,
  line_subtotal_minor BIGINT NOT NULL,
  discount_minor BIGINT NOT NULL,
  tax_minor BIGINT NOT NULL,
  line_total_minor BIGINT NOT NULL,
  unit_cost NUMERIC(20,6) NOT NULL,
  returned_quantity INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT order_items_order_id_fk FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_items_variant_id_fk FOREIGN KEY (variant_id) REFERENCES variants (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_items_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_items_category_id_fk FOREIGN KEY (category_id) REFERENCES categories (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_items_order_line_unique UNIQUE (order_id, line_number),
  CONSTRAINT order_items_quantity_check CHECK (quantity > 0),
  CONSTRAINT order_items_returned_quantity_check CHECK (returned_quantity >= 0 AND returned_quantity <= quantity),
  CONSTRAINT order_items_cost_price_check CHECK (unit_price_minor >= 0 AND unit_cost >= 0),
  CONSTRAINT order_items_subtotal_equation_check CHECK (line_subtotal_minor = unit_price_minor * quantity),
  CONSTRAINT order_items_discount_tax_check CHECK (discount_minor >= 0 AND discount_minor <= line_subtotal_minor AND tax_minor >= 0),
  CONSTRAINT order_items_total_equation_check CHECK (line_total_minor = line_subtotal_minor - discount_minor + tax_minor)
);

CREATE INDEX IF NOT EXISTS order_items_variant_idx ON order_items (variant_id);
CREATE INDEX IF NOT EXISTS order_items_product_idx ON order_items (product_id);

-- 9. coupon_claims: Customer reservation and redemption claims for coupons
CREATE TABLE IF NOT EXISTS coupon_claims (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  coupon_id UUID NOT NULL,
  customer_id UUID NOT NULL,
  checkout_id UUID NOT NULL,
  order_id UUID,
  status TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  redeemed_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT coupon_claims_coupon_id_fk FOREIGN KEY (coupon_id) REFERENCES coupons (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT coupon_claims_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT coupon_claims_checkout_id_fk FOREIGN KEY (checkout_id) REFERENCES checkout_attempts (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT coupon_claims_order_id_fk FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT coupon_claims_coupon_checkout_unique UNIQUE (coupon_id, checkout_id),
  CONSTRAINT coupon_claims_status_check CHECK (status IN ('reserved', 'redeemed', 'released'))
);

CREATE INDEX IF NOT EXISTS coupon_claims_coupon_status_idx ON coupon_claims (coupon_id, status);
CREATE INDEX IF NOT EXISTS coupon_claims_customer_coupon_idx ON coupon_claims (customer_id, coupon_id, status);
CREATE INDEX IF NOT EXISTS coupon_claims_status_expires_idx ON coupon_claims (status, expires_at);

-- 10. order_discounts: Line and order level promotion and coupon discount allocations
CREATE TABLE IF NOT EXISTS order_discounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL,
  order_item_id UUID,
  promotion_id UUID NOT NULL,
  coupon_claim_id UUID,
  allocation_key TEXT NOT NULL,
  scope TEXT NOT NULL,
  amount_minor BIGINT NOT NULL,
  rule_snapshot JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT order_discounts_order_id_fk FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_discounts_order_item_id_fk FOREIGN KEY (order_item_id) REFERENCES order_items (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_discounts_promotion_id_fk FOREIGN KEY (promotion_id) REFERENCES promotions (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_discounts_coupon_claim_id_fk FOREIGN KEY (coupon_claim_id) REFERENCES coupon_claims (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_discounts_order_allocation_unique UNIQUE (order_id, allocation_key),
  CONSTRAINT order_discounts_amount_check CHECK (amount_minor >= 0),
  CONSTRAINT order_discounts_scope_check CHECK (scope IN ('merchandise', 'delivery'))
);

-- 11. order_status_events: Append-only audit transition events for fulfillment, payment, and return
CREATE TABLE IF NOT EXISTS order_status_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL,
  dimension TEXT NOT NULL,
  previous_status TEXT,
  next_status TEXT NOT NULL,
  reason TEXT,
  actor_staff_id UUID,
  operation_key TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT order_status_events_order_id_fk FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_status_events_actor_staff_id_fk FOREIGN KEY (actor_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT order_status_events_operation_key_unique UNIQUE (operation_key),
  CONSTRAINT order_status_events_dimension_check CHECK (dimension IN ('fulfillment', 'payment', 'return'))
);

CREATE INDEX IF NOT EXISTS order_status_events_order_occurred_idx ON order_status_events (order_id, occurred_at);
