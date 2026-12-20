CREATE TABLE mcp_consent_intents (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  request_query TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE INDEX mcp_consent_expiry ON mcp_consent_intents(expires_at_ms);
CREATE TABLE mcp_rate_limits (
  owner_id TEXT NOT NULL,
  minute_ms INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY(owner_id, minute_ms)
);
CREATE TABLE mcp_audit (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  client_id TEXT,
  tool TEXT NOT NULL,
  outcome TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX mcp_audit_owner ON mcp_audit(owner_id, created_at_ms);
