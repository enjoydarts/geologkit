-- Provider-confirmed invoices coexist with local estimated attempts.
CREATE TABLE nrf_cloud_invoices (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  org_scope TEXT NOT NULL,
  period_start_ms INTEGER NOT NULL,
  period_end_ms INTEGER NOT NULL CHECK(period_end_ms > period_start_ms),
  invoice_ref TEXT NOT NULL,
  currency TEXT NOT NULL CHECK(currency='USD'),
  total_micro_usd INTEGER NOT NULL CHECK(total_micro_usd >= 0),
  tax_micro_usd INTEGER CHECK(tax_micro_usd IS NULL OR (tax_micro_usd>=0 AND tax_micro_usd<=total_micro_usd)),
  meters_json TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('manual','admin_export')),
  imported_at_ms INTEGER NOT NULL,
  UNIQUE(owner_id,org_scope,invoice_ref)
);
CREATE INDEX nrf_cloud_invoices_period ON nrf_cloud_invoices(owner_id,org_scope,period_start_ms,imported_at_ms DESC);
