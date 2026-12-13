-- DB-003: Migrate catalog/media and stable category roots
-- Canonical ERD Catalog Domain: 17 tables, 133 columns, 4 fixed root categories, 3-level depth constraint, explicit checks, and indexes

-- 1. media_assets: Allowlisted external image links and YouTube thumbnails
CREATE TABLE IF NOT EXISTS media_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  uploaded_by_user_id UUID,
  purpose TEXT NOT NULL,
  image_url TEXT NOT NULL,
  thumbnail_url TEXT,
  mime_type TEXT NOT NULL,
  byte_size BIGINT NOT NULL,
  thumbnail_bytes BIGINT,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready',
  validated_at TIMESTAMPTZ NOT NULL,
  published_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT media_assets_uploaded_by_user_id_fk FOREIGN KEY (uploaded_by_user_id) REFERENCES users (id) ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT media_assets_image_url_check CHECK (image_url LIKE 'https://%' AND char_length(image_url) <= 2048),
  CONSTRAINT media_assets_thumbnail_url_check CHECK (thumbnail_url IS NULL OR (thumbnail_url LIKE 'https://%' AND char_length(thumbnail_url) <= 2048)),
  CONSTRAINT media_assets_byte_size_check CHECK (byte_size BETWEEN 1 AND 200000),
  CONSTRAINT media_assets_thumbnail_bytes_check CHECK ((thumbnail_url IS NULL AND thumbnail_bytes IS NULL) OR (thumbnail_url IS NOT NULL AND thumbnail_bytes IS NOT NULL AND thumbnail_bytes BETWEEN 1 AND 50000)),
  CONSTRAINT media_assets_dimensions_check CHECK (width > 0 AND height > 0),
  CONSTRAINT media_assets_mime_type_check CHECK (mime_type IN ('image/webp', 'image/jpeg', 'image/png', 'image/avif')),
  CONSTRAINT media_assets_purpose_check CHECK (purpose IN ('product', 'brand', 'banner', 'review', 'video_thumbnail')),
  CONSTRAINT media_assets_status_check CHECK (status IN ('ready', 'published', 'archived'))
);

-- 2. brands: Brand definitions and links
CREATE TABLE IF NOT EXISTS brands (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  logo_asset_id UUID,
  description TEXT,
  status TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT brands_slug_unique UNIQUE (slug),
  CONSTRAINT brands_logo_asset_id_fk FOREIGN KEY (logo_asset_id) REFERENCES media_assets (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT brands_status_check CHECK (status IN ('active', 'archived'))
);

-- 3. categories: Adjacency-list hierarchy with 4 fixed roots and max 3-level tree limit
CREATE TABLE IF NOT EXISTS categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id UUID,
  slug TEXT NOT NULL,
  name_i18n JSONB NOT NULL,
  description_i18n JSONB NOT NULL,
  seo_i18n JSONB NOT NULL,
  sort_order INTEGER NOT NULL,
  status TEXT NOT NULL,
  revision BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  root_key TEXT,
  CONSTRAINT categories_slug_unique UNIQUE (slug),
  CONSTRAINT categories_root_key_unique UNIQUE (root_key),
  CONSTRAINT categories_parent_id_fk FOREIGN KEY (parent_id) REFERENCES categories (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT categories_no_self_parent_check CHECK (parent_id IS NULL OR parent_id <> id),
  CONSTRAINT categories_status_check CHECK (status IN ('active', 'archived')),
  CONSTRAINT categories_root_key_values_check CHECK (root_key IS NULL OR root_key IN ('clothing', 'bags', 'baby-products', 'jewellery-imitation-gold')),
  CONSTRAINT categories_root_parent_exclusivity_check CHECK ((parent_id IS NULL AND root_key IS NOT NULL) OR (parent_id IS NOT NULL AND root_key IS NULL))
);

CREATE INDEX IF NOT EXISTS categories_parent_sort_idx ON categories (parent_id, sort_order);

-- Category 3-level depth enforcement function & trigger
CREATE OR REPLACE FUNCTION check_category_tree_depth()
RETURNS TRIGGER AS $$
DECLARE
  current_parent_id UUID;
  depth INTEGER := 1;
BEGIN
  current_parent_id := NEW.parent_id;
  WHILE current_parent_id IS NOT NULL LOOP
    depth := depth + 1;
    IF depth > 3 THEN
      RAISE EXCEPTION 'Category tree depth exceeds maximum allowed depth of 3'
        USING ERRCODE = '23514';
    END IF;
    SELECT parent_id INTO current_parent_id FROM categories WHERE id = current_parent_id;
  END LOOP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_check_category_depth ON categories;
CREATE TRIGGER trg_check_category_depth BEFORE INSERT OR UPDATE OF parent_id ON categories
FOR EACH ROW
EXECUTE FUNCTION check_category_tree_depth();

-- 4. products: Products with base cost and category/brand bindings
CREATE TABLE IF NOT EXISTS products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id UUID,
  primary_category_id UUID NOT NULL,
  status TEXT NOT NULL,
  base_cost_minor BIGINT NOT NULL DEFAULT 0,
  specifications JSONB NOT NULL DEFAULT '{}'::jsonb,
  youtube_video_id TEXT,
  revision BIGINT NOT NULL DEFAULT 1,
  published_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  video_thumbnail_asset_id UUID,
  CONSTRAINT products_brand_id_fk FOREIGN KEY (brand_id) REFERENCES brands (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT products_primary_category_id_fk FOREIGN KEY (primary_category_id) REFERENCES categories (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT products_video_thumbnail_asset_id_fk FOREIGN KEY (video_thumbnail_asset_id) REFERENCES media_assets (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT products_base_cost_minor_check CHECK (base_cost_minor >= 0),
  CONSTRAINT products_revision_check CHECK (revision > 0),
  CONSTRAINT products_status_check CHECK (status IN ('draft', 'published', 'archived')),
  CONSTRAINT products_youtube_video_id_check CHECK (youtube_video_id IS NULL OR youtube_video_id ~ '^[A-Za-z0-9_-]{11}$'),
  CONSTRAINT products_video_thumbnail_check CHECK (youtube_video_id IS NOT NULL OR video_thumbnail_asset_id IS NULL)
);

CREATE INDEX IF NOT EXISTS products_category_status_published_idx ON products (primary_category_id, status, published_at);
CREATE INDEX IF NOT EXISTS products_brand_status_idx ON products (brand_id, status);

-- 5. product_translations: Multilingual titles, descriptions, and SEO
CREATE TABLE IF NOT EXISTS product_translations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL,
  locale TEXT NOT NULL,
  title TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT NOT NULL,
  material TEXT,
  seo_title TEXT,
  meta_description TEXT,
  primary_keyword TEXT,
  secondary_keywords JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT product_translations_product_locale_unique UNIQUE (product_id, locale),
  CONSTRAINT product_translations_locale_slug_unique UNIQUE (locale, slug),
  CONSTRAINT product_translations_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT product_translations_locale_check CHECK (locale IN ('en', 'bn'))
);

-- 6. product_categories: Secondary category associations
CREATE TABLE IF NOT EXISTS product_categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL,
  category_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT product_categories_product_category_unique UNIQUE (product_id, category_id),
  CONSTRAINT product_categories_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT product_categories_category_id_fk FOREIGN KEY (category_id) REFERENCES categories (id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX IF NOT EXISTS product_categories_category_product_idx ON product_categories (category_id, product_id);

-- 7. variants: Sellable SKUs, pricing, option signature, and stock thresholds
CREATE TABLE IF NOT EXISTS variants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL,
  sku TEXT NOT NULL,
  option_signature TEXT NOT NULL,
  price_minor BIGINT NOT NULL,
  compare_at_minor BIGINT,
  weight_grams INTEGER,
  low_stock_threshold INTEGER NOT NULL,
  status TEXT NOT NULL,
  revision BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT variants_sku_unique UNIQUE (sku),
  CONSTRAINT variants_product_option_signature_unique UNIQUE (product_id, option_signature),
  CONSTRAINT variants_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT variants_price_minor_check CHECK (price_minor >= 0),
  CONSTRAINT variants_compare_at_minor_check CHECK (compare_at_minor IS NULL OR compare_at_minor >= 0),
  CONSTRAINT variants_weight_grams_check CHECK (weight_grams IS NULL OR weight_grams >= 0),
  CONSTRAINT variants_low_stock_threshold_check CHECK (low_stock_threshold >= 0),
  CONSTRAINT variants_status_check CHECK (status IN ('active', 'archived'))
);

CREATE INDEX IF NOT EXISTS variants_product_status_idx ON variants (product_id, status);

-- 8. product_options: Option dimensions per product (e.g. Size, Color)
CREATE TABLE IF NOT EXISTS product_options (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL,
  code TEXT NOT NULL,
  label_i18n JSONB NOT NULL,
  sort_order INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT product_options_product_code_unique UNIQUE (product_id, code),
  CONSTRAINT product_options_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- 9. option_values: Distinct values per option dimension
CREATE TABLE IF NOT EXISTS option_values (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  option_id UUID NOT NULL,
  code TEXT NOT NULL,
  label_i18n JSONB NOT NULL,
  sort_order INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT option_values_option_code_unique UNIQUE (option_id, code),
  CONSTRAINT option_values_option_id_fk FOREIGN KEY (option_id) REFERENCES product_options (id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- 10. variant_option_values: Option value mapping for variants
CREATE TABLE IF NOT EXISTS variant_option_values (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  variant_id UUID NOT NULL,
  option_id UUID NOT NULL,
  value_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT variant_option_values_variant_option_unique UNIQUE (variant_id, option_id),
  CONSTRAINT variant_option_values_variant_id_fk FOREIGN KEY (variant_id) REFERENCES variants (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT variant_option_values_option_id_fk FOREIGN KEY (option_id) REFERENCES product_options (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT variant_option_values_value_id_fk FOREIGN KEY (value_id) REFERENCES option_values (id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- 11. collections: Curated product collections
CREATE TABLE IF NOT EXISTS collections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL,
  name_i18n JSONB NOT NULL,
  description_i18n JSONB NOT NULL,
  status TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT collections_slug_unique UNIQUE (slug),
  CONSTRAINT collections_status_check CHECK (status IN ('draft', 'published', 'archived'))
);

-- 12. collection_products: Ordered products within collections
CREATE TABLE IF NOT EXISTS collection_products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  collection_id UUID NOT NULL,
  product_id UUID NOT NULL,
  sort_order INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT collection_products_collection_product_unique UNIQUE (collection_id, product_id),
  CONSTRAINT collection_products_collection_id_fk FOREIGN KEY (collection_id) REFERENCES collections (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT collection_products_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX IF NOT EXISTS collection_products_collection_sort_idx ON collection_products (collection_id, sort_order);

-- 13. product_media: Product gallery and variant-specific media links
CREATE TABLE IF NOT EXISTS product_media (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL,
  variant_id UUID,
  asset_id UUID NOT NULL,
  alt_i18n JSONB NOT NULL,
  sort_order INTEGER NOT NULL,
  is_primary BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT product_media_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT product_media_variant_id_fk FOREIGN KEY (variant_id) REFERENCES variants (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT product_media_asset_id_fk FOREIGN KEY (asset_id) REFERENCES media_assets (id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS product_media_product_primary_idx ON product_media (product_id) WHERE is_primary = TRUE AND variant_id IS NULL;
CREATE INDEX IF NOT EXISTS product_media_product_sort_idx ON product_media (product_id, sort_order);

-- 14. product_links: Related and complementary product cross-links
CREATE TABLE IF NOT EXISTS product_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL,
  related_product_id UUID NOT NULL,
  kind TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT product_links_product_related_kind_unique UNIQUE (product_id, related_product_id, kind),
  CONSTRAINT product_links_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT product_links_related_product_id_fk FOREIGN KEY (related_product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT product_links_no_self_link_check CHECK (product_id <> related_product_id),
  CONSTRAINT product_links_kind_check CHECK (kind IN ('related', 'complementary'))
);

-- 15. url_redirects: 301/308 redirect tracking for altered category and product slugs
CREATE TABLE IF NOT EXISTS url_redirects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  locale TEXT NOT NULL,
  old_path TEXT NOT NULL,
  new_path TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT url_redirects_locale_old_path_unique UNIQUE (locale, old_path),
  CONSTRAINT url_redirects_no_self_redirect_check CHECK (old_path <> new_path),
  CONSTRAINT url_redirects_status_code_check CHECK (status_code IN (301, 308))
);

-- 16. tags: Shared taxonomy tags
CREATE TABLE IF NOT EXISTS tags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL,
  label_i18n JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tags_slug_unique UNIQUE (slug)
);

-- 17. product_tags: Product-to-tag many-to-many associations
CREATE TABLE IF NOT EXISTS product_tags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL,
  tag_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT product_tags_product_tag_unique UNIQUE (product_id, tag_id),
  CONSTRAINT product_tags_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT product_tags_tag_id_fk FOREIGN KEY (tag_id) REFERENCES tags (id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX IF NOT EXISTS product_tags_tag_product_idx ON product_tags (tag_id, product_id);

-- Seed the four immutable root category slots per BACKEND-DECISIONS § 11 and ADR-010
INSERT INTO categories (
  slug, root_key, name_i18n, description_i18n, seo_i18n, sort_order, status, revision, updated_at
) VALUES
  (
    'clothing',
    'clothing',
    '{"en": "Clothing", "bn": "পোশাক"}'::jsonb,
    '{"en": "Clothing collection", "bn": "পোশাক সংগ্রহ"}'::jsonb,
    '{"en": {"title": "Clothing", "description": "Clothing collection"}, "bn": {"title": "পোশাক", "description": "পোশাক সংগ্রহ"}}'::jsonb,
    1,
    'active',
    1,
    NOW()
  ),
  (
    'bags',
    'bags',
    '{"en": "Bags", "bn": "ব্যাগ"}'::jsonb,
    '{"en": "Bags collection", "bn": "ব্যাগ সংগ্রহ"}'::jsonb,
    '{"en": {"title": "Bags", "description": "Bags collection"}, "bn": {"title": "ব্যাগ", "description": "ব্যাগ সংগ্রহ"}}'::jsonb,
    2,
    'active',
    1,
    NOW()
  ),
  (
    'baby-products',
    'baby-products',
    '{"en": "Baby Products", "bn": "শিশুর পণ্য"}'::jsonb,
    '{"en": "Baby products collection", "bn": "শিশুর পণ্য সংগ্রহ"}'::jsonb,
    '{"en": {"title": "Baby Products", "description": "Baby products collection"}, "bn": {"title": "শিশুর পণ্য", "description": "শিশুর পণ্য সংগ্রহ"}}'::jsonb,
    3,
    'active',
    1,
    NOW()
  ),
  (
    'jewellery-imitation-gold',
    'jewellery-imitation-gold',
    '{"en": "Jewellery & Imitation Gold", "bn": "গহনা ও ইমিটেশন গোল্ড"}'::jsonb,
    '{"en": "Jewellery and imitation gold collection", "bn": "গহনা ও ইমিটেশন গোল্ড সংগ্রহ"}'::jsonb,
    '{"en": {"title": "Jewellery & Imitation Gold", "description": "Jewellery collection"}, "bn": {"title": "গহনা ও ইমিটেশন গোল্ড", "description": "গহনা সংগ্রহ"}}'::jsonb,
    4,
    'active',
    1,
    NOW()
  )
ON CONFLICT (root_key) DO NOTHING;
