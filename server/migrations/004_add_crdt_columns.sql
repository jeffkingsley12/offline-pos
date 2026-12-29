-- Migration: Add CRDT state columns to products table
-- These columns store the internal CRDT state for conflict-free merging

ALTER TABLE products ADD COLUMN stock_crdt TEXT;
ALTER TABLE products ADD COLUMN price_crdt TEXT;
ALTER TABLE products ADD COLUMN name_crdt TEXT;
ALTER TABLE products ADD COLUMN updated_hlc TEXT DEFAULT '0:0:0';

-- Indexes for CRDT columns (optional, for performance if querying by these)
-- CREATE INDEX IF NOT EXISTS idx_products_stock_crdt ON products(stock_crdt);
CREATE INDEX IF NOT EXISTS idx_products_updated_hlc ON products(updated_hlc);
