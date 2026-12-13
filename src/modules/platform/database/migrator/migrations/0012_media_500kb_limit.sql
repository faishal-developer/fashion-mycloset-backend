-- Raise media_assets max byte size to 500 KB (512,000 bytes) and allow local dev URLs
ALTER TABLE media_assets
  DROP CONSTRAINT IF EXISTS media_assets_byte_size_check,
  ADD CONSTRAINT media_assets_byte_size_check CHECK (byte_size BETWEEN 1 AND 512000);

ALTER TABLE media_assets
  DROP CONSTRAINT IF EXISTS media_assets_image_url_check,
  ADD CONSTRAINT media_assets_image_url_check CHECK (
    (
      image_url LIKE 'https://%'
      OR image_url LIKE 'http://localhost:%'
      OR image_url LIKE 'http://127.0.0.1:%'
    )
    AND char_length(image_url) <= 2048
  );
