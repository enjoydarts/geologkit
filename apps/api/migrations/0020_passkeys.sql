CREATE TABLE passkey_credentials (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  user_handle TEXT NOT NULL,
  public_key_b64url TEXT NOT NULL,
  counter INTEGER NOT NULL CHECK(counter>=0),
  label TEXT NOT NULL,
  device_type TEXT NOT NULL,
  backed_up INTEGER NOT NULL CHECK(backed_up IN (0,1)),
  created_at_ms INTEGER NOT NULL,
  last_used_at_ms INTEGER,
  revoked_at_ms INTEGER
);
CREATE INDEX passkeys_owner ON passkey_credentials(owner_id,revoked_at_ms);
CREATE TABLE passkey_challenges (
  id TEXT PRIMARY KEY,
  owner_id TEXT REFERENCES owners(id),
  purpose TEXT NOT NULL CHECK(purpose IN ('register','authenticate')),
  challenge TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  used_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX passkey_challenges_expiry ON passkey_challenges(expires_at_ms);
CREATE TABLE passkey_sessions (
  token_hash TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  credential_id TEXT NOT NULL REFERENCES passkey_credentials(id),
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER
);
CREATE INDEX passkey_sessions_owner ON passkey_sessions(owner_id,expires_at_ms);
CREATE TABLE passkey_rate_limits (
  subject TEXT PRIMARY KEY,
  bucket_ms INTEGER NOT NULL,
  requests INTEGER NOT NULL CHECK(requests > 0)
);
