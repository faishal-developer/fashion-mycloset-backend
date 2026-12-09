-- DB-007: Migrate stock and customer engagement records
-- Canonical ERD Inventory & Engagement Domain: 12 tables, 137 columns, reserved<=sellable bounds, append-only stock movement ledger, conversation subject XOR, review revisions, and guest claims

-- 1. inventory_balances: Single-location stock projections per product variant
CREATE TABLE IF NOT EXISTS inventory_balances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  variant_id UUID NOT NULL,
  sellable_on_hand INTEGER NOT NULL,
  reserved_quantity INTEGER NOT NULL,
  quarantine_quantity INTEGER NOT NULL,
  damaged_quantity INTEGER NOT NULL,
  weighted_average_cost NUMERIC(20,6) NOT NULL,
  revision BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT inventory_balances_variant_id_fk FOREIGN KEY (variant_id) REFERENCES variants (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT inventory_balances_variant_id_unique UNIQUE (variant_id),
  CONSTRAINT inventory_balances_quantities_check CHECK (sellable_on_hand >= 0 AND reserved_quantity >= 0 AND reserved_quantity <= sellable_on_hand),
  CONSTRAINT inventory_balances_buckets_check CHECK (quarantine_quantity >= 0 AND damaged_quantity >= 0 AND weighted_average_cost >= 0)
);

-- 2. stock_reservations: Active and historical checkout/order stock holds
CREATE TABLE IF NOT EXISTS stock_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_item_id UUID NOT NULL,
  variant_id UUID NOT NULL,
  quantity INTEGER NOT NULL,
  status TEXT NOT NULL,
  expires_at TIMESTAMPTZ,
  operation_key TEXT NOT NULL,
  released_at TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT stock_reservations_order_item_id_fk FOREIGN KEY (order_item_id) REFERENCES order_items (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT stock_reservations_variant_id_fk FOREIGN KEY (variant_id) REFERENCES variants (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT stock_reservations_operation_key_unique UNIQUE (operation_key),
  CONSTRAINT stock_reservations_quantity_check CHECK (quantity > 0),
  CONSTRAINT stock_reservations_status_check CHECK (status IN ('active', 'released', 'consumed', 'expired'))
);

CREATE INDEX IF NOT EXISTS stock_reservations_variant_status_idx ON stock_reservations (variant_id, status);
CREATE INDEX IF NOT EXISTS stock_reservations_active_expires_idx ON stock_reservations (expires_at) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS stock_reservations_order_item_status_idx ON stock_reservations (order_item_id, status);

-- 3. stock_movements: Append-only ledger of physical stock changes and reversals
CREATE TABLE IF NOT EXISTS stock_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  variant_id UUID NOT NULL,
  reservation_id UUID,
  shipment_item_id UUID,
  return_item_id UUID,
  reversal_of_id UUID,
  actor_staff_id UUID,
  operation_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  sellable_delta INTEGER NOT NULL,
  reserved_delta INTEGER NOT NULL,
  quarantine_delta INTEGER NOT NULL,
  damaged_delta INTEGER NOT NULL,
  unit_cost NUMERIC(20,6) NOT NULL,
  reason TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT stock_movements_variant_id_fk FOREIGN KEY (variant_id) REFERENCES variants (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT stock_movements_reservation_id_fk FOREIGN KEY (reservation_id) REFERENCES stock_reservations (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT stock_movements_shipment_item_id_fk FOREIGN KEY (shipment_item_id) REFERENCES shipment_items (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT stock_movements_return_item_id_fk FOREIGN KEY (return_item_id) REFERENCES return_items (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT stock_movements_reversal_of_id_fk FOREIGN KEY (reversal_of_id) REFERENCES stock_movements (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT stock_movements_actor_staff_id_fk FOREIGN KEY (actor_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT stock_movements_operation_key_unique UNIQUE (operation_key),
  CONSTRAINT stock_movements_deltas_check CHECK (sellable_delta <> 0 OR reserved_delta <> 0 OR quarantine_delta <> 0 OR damaged_delta <> 0),
  CONSTRAINT stock_movements_unit_cost_check CHECK (unit_cost >= 0),
  CONSTRAINT stock_movements_reversal_not_self_check CHECK (reversal_of_id IS NULL OR reversal_of_id <> id),
  CONSTRAINT stock_movements_kind_check CHECK (kind IN ('receive', 'reserve', 'release', 'ship', 'return_receive', 'inspection', 'adjust', 'reverse'))
);

CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_reversal_of_unique ON stock_movements (reversal_of_id) WHERE reversal_of_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS stock_movements_variant_occurred_idx ON stock_movements (variant_id, occurred_at);

-- 4. wishlist_items: Customer saved product items
CREATE TABLE IF NOT EXISTS wishlist_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL,
  product_id UUID NOT NULL,
  variant_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wishlist_items_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT wishlist_items_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT wishlist_items_variant_id_fk FOREIGN KEY (variant_id) REFERENCES variants (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT wishlist_items_customer_product_unique UNIQUE (customer_id, product_id)
);

-- 5. product_requests: Customer product requests and sourcing tickets
CREATE TABLE IF NOT EXISTS product_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID,
  category_id UUID,
  variant_id UUID,
  assigned_staff_id UUID,
  desired_name TEXT NOT NULL,
  preferred_variation JSONB NOT NULL,
  min_price_minor BIGINT,
  max_price_minor BIGINT,
  contact_ciphertext BYTEA NOT NULL,
  contact_hash TEXT NOT NULL,
  reference_url TEXT,
  comments TEXT,
  status TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT product_requests_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT product_requests_category_id_fk FOREIGN KEY (category_id) REFERENCES categories (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT product_requests_variant_id_fk FOREIGN KEY (variant_id) REFERENCES variants (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT product_requests_assigned_staff_id_fk FOREIGN KEY (assigned_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT product_requests_min_price_check CHECK (min_price_minor IS NULL OR min_price_minor >= 0),
  CONSTRAINT product_requests_max_price_check CHECK (max_price_minor IS NULL OR max_price_minor >= 0),
  CONSTRAINT product_requests_price_range_check CHECK (min_price_minor IS NULL OR max_price_minor IS NULL OR max_price_minor >= min_price_minor),
  CONSTRAINT product_requests_status_check CHECK (status IN ('new', 'reviewing', 'available', 'contacted', 'closed', 'rejected'))
);

CREATE INDEX IF NOT EXISTS product_requests_status_created_idx ON product_requests (status, created_at);
CREATE INDEX IF NOT EXISTS product_requests_category_status_idx ON product_requests (category_id, status);
CREATE INDEX IF NOT EXISTS product_requests_variant_idx ON product_requests (variant_id);

-- 6. restock_subscriptions: Back-in-stock alert notification registrations
CREATE TABLE IF NOT EXISTS restock_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID,
  variant_id UUID NOT NULL,
  contact_hash TEXT NOT NULL,
  contact_ciphertext BYTEA NOT NULL,
  consent_event_id UUID NOT NULL,
  status TEXT NOT NULL,
  last_notified_cycle TEXT,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT restock_subscriptions_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT restock_subscriptions_variant_id_fk FOREIGN KEY (variant_id) REFERENCES variants (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT restock_subscriptions_consent_event_id_fk FOREIGN KEY (consent_event_id) REFERENCES consent_events (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT restock_subscriptions_variant_contact_unique UNIQUE (variant_id, contact_hash),
  CONSTRAINT restock_subscriptions_status_check CHECK (status IN ('active', 'paused', 'fulfilled', 'withdrawn'))
);

CREATE INDEX IF NOT EXISTS restock_subscriptions_variant_status_idx ON restock_subscriptions (variant_id, status);

-- 7. reviews: Verified-purchase customer and phone-collected product reviews
CREATE TABLE IF NOT EXISTS reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL,
  order_item_id UUID,
  customer_id UUID,
  rating INTEGER NOT NULL,
  display_name TEXT NOT NULL,
  title TEXT,
  body TEXT NOT NULL,
  status TEXT NOT NULL,
  verified_purchase BOOLEAN NOT NULL,
  channel TEXT NOT NULL,
  collected_by_staff_id UUID,
  publication_consent_id UUID,
  published_at TIMESTAMPTZ,
  revision BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT reviews_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT reviews_order_item_id_fk FOREIGN KEY (order_item_id) REFERENCES order_items (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT reviews_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT reviews_collected_by_staff_id_fk FOREIGN KEY (collected_by_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT reviews_publication_consent_id_fk FOREIGN KEY (publication_consent_id) REFERENCES consent_events (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT reviews_order_item_id_unique UNIQUE (order_item_id),
  CONSTRAINT reviews_rating_check CHECK (rating BETWEEN 1 AND 5),
  CONSTRAINT reviews_verified_purchase_check CHECK (NOT verified_purchase OR order_item_id IS NOT NULL),
  CONSTRAINT reviews_phone_staff_check CHECK (channel <> 'phone' OR collected_by_staff_id IS NOT NULL),
  CONSTRAINT reviews_channel_check CHECK (channel IN ('website', 'phone')),
  CONSTRAINT reviews_status_check CHECK (status IN ('pending', 'published', 'rejected', 'withdrawn'))
);

CREATE INDEX IF NOT EXISTS reviews_product_status_published_idx ON reviews (product_id, status, published_at);

-- 8. review_revisions: Historical edits and moderation revision logs for reviews
CREATE TABLE IF NOT EXISTS review_revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  review_id UUID NOT NULL,
  revision BIGINT NOT NULL,
  rating INTEGER NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,
  changed_by_user_id UUID,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT review_revisions_review_id_fk FOREIGN KEY (review_id) REFERENCES reviews (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT review_revisions_changed_by_user_id_fk FOREIGN KEY (changed_by_user_id) REFERENCES users (id) ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT review_revisions_review_revision_unique UNIQUE (review_id, revision),
  CONSTRAINT review_revisions_rating_check CHECK (rating BETWEEN 1 AND 5)
);

-- 9. conversations: Customer and guest support/inquiry chat conversations
CREATE TABLE IF NOT EXISTS conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID,
  guest_token_hash TEXT,
  product_id UUID,
  order_id UUID,
  assigned_staff_id UUID,
  status TEXT NOT NULL,
  last_message_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT conversations_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT conversations_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT conversations_order_id_fk FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT conversations_assigned_staff_id_fk FOREIGN KEY (assigned_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT conversations_guest_token_hash_unique UNIQUE (guest_token_hash),
  CONSTRAINT conversations_subject_xor_check CHECK (num_nonnulls(customer_id, guest_token_hash) = 1),
  CONSTRAINT conversations_status_check CHECK (status IN ('open', 'waiting_customer', 'waiting_staff', 'closed'))
);

CREATE INDEX IF NOT EXISTS conversations_staff_status_idx ON conversations (assigned_staff_id, status, last_message_at);
CREATE INDEX IF NOT EXISTS conversations_customer_msg_idx ON conversations (customer_id, last_message_at, id);
CREATE INDEX IF NOT EXISTS conversations_status_msg_idx ON conversations (status, last_message_at, id);

-- 10. messages: Chat messages within a support/inquiry conversation
CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL,
  sender_user_id UUID,
  sender_kind TEXT NOT NULL,
  client_message_key TEXT NOT NULL,
  body TEXT NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT messages_conversation_id_fk FOREIGN KEY (conversation_id) REFERENCES conversations (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT messages_sender_user_id_fk FOREIGN KEY (sender_user_id) REFERENCES users (id) ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT messages_client_message_key_unique UNIQUE (conversation_id, client_message_key),
  CONSTRAINT messages_sender_kind_check CHECK (sender_kind IN ('customer', 'guest', 'staff', 'system'))
);

CREATE INDEX IF NOT EXISTS messages_conversation_sent_idx ON messages (conversation_id, sent_at);

-- 11. notifications: Multi-channel customer notification outbox and delivery records
CREATE TABLE IF NOT EXISTS notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID,
  order_id UUID,
  restock_subscription_id UUID,
  consent_event_id UUID,
  channel TEXT NOT NULL,
  purpose TEXT NOT NULL,
  destination_ciphertext BYTEA NOT NULL,
  deduplication_key TEXT NOT NULL,
  template_key TEXT NOT NULL,
  template_data JSONB NOT NULL,
  status TEXT NOT NULL,
  sent_at TIMESTAMPTZ,
  provider_reference TEXT,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT notifications_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT notifications_order_id_fk FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT notifications_restock_subscription_id_fk FOREIGN KEY (restock_subscription_id) REFERENCES restock_subscriptions (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT notifications_consent_event_id_fk FOREIGN KEY (consent_event_id) REFERENCES consent_events (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT notifications_deduplication_key_unique UNIQUE (deduplication_key),
  CONSTRAINT notifications_channel_check CHECK (channel IN ('email', 'sms', 'in_app')),
  CONSTRAINT notifications_purpose_check CHECK (purpose IN ('transactional', 'marketing', 'restock', 'support')),
  CONSTRAINT notifications_status_check CHECK (status IN ('queued', 'sent', 'failed', 'suppressed'))
);

CREATE INDEX IF NOT EXISTS notifications_status_created_idx ON notifications (status, created_at);

-- 12. guest_order_claims: Verifiable account-link association records for historical guest orders
CREATE TABLE IF NOT EXISTS guest_order_claims (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL,
  customer_id UUID NOT NULL,
  verified_contact_hash TEXT NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL,
  verification_snapshot JSONB NOT NULL,
  associated_by_staff_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT guest_order_claims_order_id_fk FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT guest_order_claims_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customer_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT guest_order_claims_associated_by_staff_id_fk FOREIGN KEY (associated_by_staff_id) REFERENCES staff_profiles (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT guest_order_claims_order_id_unique UNIQUE (order_id)
);
