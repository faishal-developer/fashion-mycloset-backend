-- DB-004: Migrate promotion/campaign and versioned content structures
-- Canonical ERD Marketing Domain: 11 tables, 107 columns, explicit target XOR checks, version ownership, and partial published uniqueness

-- 1. campaigns: Campaign tracking, landing parameters, and presentation metadata
CREATE TABLE IF NOT EXISTS campaigns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  public_code TEXT NOT NULL,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  medium TEXT NOT NULL,
  creative TEXT,
  landing_path TEXT NOT NULL,
  banner_asset_id UUID,
  presentation JSONB NOT NULL,
  budget_minor BIGINT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'BDT',
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  status TEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT campaigns_public_code_unique UNIQUE (public_code),
  CONSTRAINT campaigns_banner_asset_id_fk FOREIGN KEY (banner_asset_id) REFERENCES media_assets (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT campaigns_budget_minor_check CHECK (budget_minor >= 0),
  CONSTRAINT campaigns_schedule_check CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at),
  CONSTRAINT campaigns_status_check CHECK (status IN ('draft', 'active', 'paused', 'ended', 'archived'))
);

-- 2. campaign_targets: Product, collection, or category targets for promotional campaigns
CREATE TABLE IF NOT EXISTS campaign_targets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id UUID NOT NULL,
  product_id UUID,
  collection_id UUID,
  category_id UUID,
  priority INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT campaign_targets_campaign_id_fk FOREIGN KEY (campaign_id) REFERENCES campaigns (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT campaign_targets_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT campaign_targets_collection_id_fk FOREIGN KEY (collection_id) REFERENCES collections (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT campaign_targets_category_id_fk FOREIGN KEY (category_id) REFERENCES categories (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT campaign_targets_campaign_product_unique UNIQUE (campaign_id, product_id),
  CONSTRAINT campaign_targets_campaign_collection_unique UNIQUE (campaign_id, collection_id),
  CONSTRAINT campaign_targets_campaign_category_unique UNIQUE (campaign_id, category_id),
  CONSTRAINT campaign_targets_target_xor_check CHECK (num_nonnulls(product_id, collection_id, category_id) = 1)
);

CREATE INDEX IF NOT EXISTS campaign_targets_campaign_priority_idx ON campaign_targets (campaign_id, priority);

-- 3. promotions: Automatic or coupon-triggered discount rules and policies
CREATE TABLE IF NOT EXISTS promotions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  benefit_type TEXT NOT NULL,
  amount_minor BIGINT,
  percentage NUMERIC(7,4),
  min_subtotal_minor BIGINT NOT NULL,
  min_quantity INTEGER NOT NULL,
  max_discount_minor BIGINT,
  target_scope TEXT NOT NULL,
  delivery_policy TEXT NOT NULL,
  stacking_group TEXT,
  stackable BOOLEAN NOT NULL,
  priority INTEGER NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ,
  rule_version INTEGER NOT NULL,
  status TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT promotions_amount_minor_check CHECK (amount_minor IS NULL OR amount_minor >= 0),
  CONSTRAINT promotions_percentage_check CHECK (percentage IS NULL OR percentage BETWEEN 0 AND 100),
  CONSTRAINT promotions_thresholds_check CHECK (min_subtotal_minor >= 0 AND min_quantity > 0),
  CONSTRAINT promotions_max_discount_minor_check CHECK (max_discount_minor IS NULL OR max_discount_minor >= 0),
  CONSTRAINT promotions_schedule_check CHECK (ends_at IS NULL OR ends_at > starts_at),
  CONSTRAINT promotions_trigger_type_check CHECK (trigger_type IN ('automatic', 'coupon')),
  CONSTRAINT promotions_benefit_type_check CHECK (benefit_type IN ('fixed', 'percentage', 'free_delivery', 'quantity_tier')),
  CONSTRAINT promotions_target_scope_check CHECK (target_scope IN ('all', 'selected')),
  CONSTRAINT promotions_delivery_policy_check CHECK (delivery_policy IN ('none', 'eligible_items', 'whole_order')),
  CONSTRAINT promotions_status_check CHECK (status IN ('draft', 'active', 'paused', 'archived'))
);

-- 4. promotion_tiers: Quantity-break discount thresholds for volume pricing
CREATE TABLE IF NOT EXISTS promotion_tiers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  promotion_id UUID NOT NULL,
  min_quantity INTEGER NOT NULL,
  benefit_type TEXT NOT NULL,
  amount_minor BIGINT,
  percentage NUMERIC(7,4),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT promotion_tiers_promotion_id_fk FOREIGN KEY (promotion_id) REFERENCES promotions (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT promotion_tiers_promotion_min_quantity_unique UNIQUE (promotion_id, min_quantity),
  CONSTRAINT promotion_tiers_min_quantity_check CHECK (min_quantity > 0),
  CONSTRAINT promotion_tiers_amount_minor_check CHECK (amount_minor IS NULL OR amount_minor >= 0),
  CONSTRAINT promotion_tiers_percentage_check CHECK (percentage IS NULL OR percentage BETWEEN 0 AND 100),
  CONSTRAINT promotion_tiers_benefit_type_check CHECK (benefit_type IN ('fixed', 'percentage'))
);

-- 5. promotion_targets: Targeted product, category, or collection scopes for discounts
CREATE TABLE IF NOT EXISTS promotion_targets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  promotion_id UUID NOT NULL,
  product_id UUID,
  category_id UUID,
  collection_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT promotion_targets_promotion_id_fk FOREIGN KEY (promotion_id) REFERENCES promotions (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT promotion_targets_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT promotion_targets_category_id_fk FOREIGN KEY (category_id) REFERENCES categories (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT promotion_targets_collection_id_fk FOREIGN KEY (collection_id) REFERENCES collections (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT promotion_targets_promotion_product_unique UNIQUE (promotion_id, product_id),
  CONSTRAINT promotion_targets_promotion_category_unique UNIQUE (promotion_id, category_id),
  CONSTRAINT promotion_targets_promotion_collection_unique UNIQUE (promotion_id, collection_id),
  CONSTRAINT promotion_targets_target_xor_check CHECK (num_nonnulls(product_id, category_id, collection_id) = 1)
);

-- 6. coupons: Redeemable coupon codes linked to promotions and optional campaigns
CREATE TABLE IF NOT EXISTS coupons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  promotion_id UUID NOT NULL,
  campaign_id UUID,
  code_normalized TEXT NOT NULL,
  max_redemptions INTEGER,
  per_customer_limit INTEGER NOT NULL,
  customer_scope TEXT NOT NULL,
  expires_at TIMESTAMPTZ,
  status TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT coupons_code_normalized_unique UNIQUE (code_normalized),
  CONSTRAINT coupons_promotion_id_fk FOREIGN KEY (promotion_id) REFERENCES promotions (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT coupons_campaign_id_fk FOREIGN KEY (campaign_id) REFERENCES campaigns (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT coupons_max_redemptions_check CHECK (max_redemptions IS NULL OR max_redemptions > 0),
  CONSTRAINT coupons_per_customer_limit_check CHECK (per_customer_limit > 0),
  CONSTRAINT coupons_customer_scope_check CHECK (customer_scope IN ('all_registered', 'selected')),
  CONSTRAINT coupons_status_check CHECK (status IN ('active', 'paused', 'archived'))
);

-- 7. coupon_customers: Customer-scoped coupon eligibility records
CREATE TABLE IF NOT EXISTS coupon_customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  coupon_id UUID NOT NULL,
  customer_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT coupon_customers_coupon_id_fk FOREIGN KEY (coupon_id) REFERENCES coupons (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT coupon_customers_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT coupon_customers_coupon_customer_unique UNIQUE (coupon_id, customer_id)
);

-- 8. configuration_sets: Typed administrative configuration set heads
CREATE TABLE IF NOT EXISTS configuration_sets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  revision BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT configuration_sets_key_unique UNIQUE (key)
);

-- 9. configuration_versions: Versioned configuration snapshots with draft/published state
CREATE TABLE IF NOT EXISTS configuration_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  set_id UUID NOT NULL,
  version INTEGER NOT NULL,
  payload JSONB NOT NULL,
  state TEXT NOT NULL,
  authored_by_staff_id UUID NOT NULL,
  published_by_staff_id UUID,
  published_at TIMESTAMPTZ,
  restored_from_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT configuration_versions_set_id_fk FOREIGN KEY (set_id) REFERENCES configuration_sets (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT configuration_versions_authored_by_staff_id_fk FOREIGN KEY (authored_by_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT configuration_versions_published_by_staff_id_fk FOREIGN KEY (published_by_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT configuration_versions_restored_from_id_fk FOREIGN KEY (restored_from_id) REFERENCES configuration_versions (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT configuration_versions_set_version_unique UNIQUE (set_id, version),
  CONSTRAINT configuration_versions_version_check CHECK (version > 0),
  CONSTRAINT configuration_versions_state_check CHECK (state IN ('draft', 'published', 'superseded'))
);

CREATE UNIQUE INDEX IF NOT EXISTS configuration_versions_set_published_unique ON configuration_versions (set_id) WHERE state = 'published';

-- 10. homepage_sections: Version-owned homepage layout sections
CREATE TABLE IF NOT EXISTS homepage_sections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  configuration_version_id UUID NOT NULL,
  campaign_id UUID,
  banner_asset_id UUID,
  section_key TEXT NOT NULL,
  section_type TEXT NOT NULL,
  title_i18n JSONB NOT NULL,
  enabled BOOLEAN NOT NULL,
  sort_order INTEGER NOT NULL,
  presentation JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT homepage_sections_configuration_version_id_fk FOREIGN KEY (configuration_version_id) REFERENCES configuration_versions (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT homepage_sections_campaign_id_fk FOREIGN KEY (campaign_id) REFERENCES campaigns (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT homepage_sections_banner_asset_id_fk FOREIGN KEY (banner_asset_id) REFERENCES media_assets (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT homepage_sections_version_key_unique UNIQUE (configuration_version_id, section_key),
  CONSTRAINT homepage_sections_section_type_check CHECK (section_type IN ('hero', 'primary_categories', 'campaign', 'new_arrivals', 'trending', 'bestsellers', 'offers', 'recommendations', 'testimonials', 'recently_viewed', 'trust', 'custom_collection'))
);

CREATE INDEX IF NOT EXISTS homepage_sections_version_sort_idx ON homepage_sections (configuration_version_id, sort_order);

-- 11. homepage_section_targets: Relational targets (products, categories, collections, reviews) per homepage section
-- Note: Forward FK from review_id to reviews(id) is deferred to DB-007 (Engagement domain)
CREATE TABLE IF NOT EXISTS homepage_section_targets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  section_id UUID NOT NULL,
  product_id UUID,
  category_id UUID,
  collection_id UUID,
  review_id UUID,
  sort_order INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT homepage_section_targets_section_id_fk FOREIGN KEY (section_id) REFERENCES homepage_sections (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT homepage_section_targets_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT homepage_section_targets_category_id_fk FOREIGN KEY (category_id) REFERENCES categories (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT homepage_section_targets_collection_id_fk FOREIGN KEY (collection_id) REFERENCES collections (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT homepage_section_targets_section_product_unique UNIQUE (section_id, product_id),
  CONSTRAINT homepage_section_targets_section_category_unique UNIQUE (section_id, category_id),
  CONSTRAINT homepage_section_targets_section_collection_unique UNIQUE (section_id, collection_id),
  CONSTRAINT homepage_section_targets_section_review_unique UNIQUE (section_id, review_id),
  CONSTRAINT homepage_section_targets_target_xor_check CHECK (num_nonnulls(product_id, category_id, collection_id, review_id) = 1)
);

CREATE INDEX IF NOT EXISTS homepage_section_targets_section_sort_idx ON homepage_section_targets (section_id, sort_order);
