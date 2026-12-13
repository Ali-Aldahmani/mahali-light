-- Migration 075: product search that stays fast on a large catalogue
-- (docs/CACHING_PLAN.md: measured before caching anything).
--
-- GET /products/search matches the text in nine places at once. name, brand
-- and sku already have trigram indexes (022), but the three barcode columns
-- and attribute values did not, so every search (a barcode scan included)
-- read the whole catalogue: ~25 ms at 10 000 products, ~130 ms at 50 000.
-- With these, each branch of the search can use an index (the query is
-- split per table, and the pool sets random_page_cost for SSDs: db/postgres.js).
--
-- Not CONCURRENTLY: migrations run in a transaction at start-up (see 022).

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS idx_product_variants_barcode_trgm
    ON product_variants USING gin (barcode gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_product_variants_internal_barcode_trgm
    ON product_variants USING gin (internal_barcode gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_product_variants_supplier_barcode_trgm
    ON product_variants USING gin (supplier_barcode gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_product_attribute_values_value_trgm
    ON product_attribute_values USING gin (value gin_trgm_ops);
-- Attribute value -> its variants (the primary key starts with variant_id).
CREATE INDEX IF NOT EXISTS idx_product_variant_attributes_value
    ON product_variant_attributes (attribute_value_id);
