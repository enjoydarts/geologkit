-- Device JWT keys are public material only. The modem holds the ES256 private
-- key in its own credential store; this table pins the enrollment public key.
CREATE TABLE device_auth_keys (
  key_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  key_version INTEGER NOT NULL CHECK(key_version > 0),
  public_jwk TEXT NOT NULL,
  key_thumbprint TEXT NOT NULL,
  modem_issuer TEXT NOT NULL,
  modem_uuid TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER,
  UNIQUE(device_id,key_version)
);

CREATE UNIQUE INDEX device_auth_keys_active_device
  ON device_auth_keys(device_id) WHERE revoked_at_ms IS NULL;
CREATE UNIQUE INDEX device_auth_keys_active_thumbprint
  ON device_auth_keys(key_thumbprint) WHERE revoked_at_ms IS NULL;
CREATE UNIQUE INDEX device_auth_keys_active_issuer
  ON device_auth_keys(modem_issuer) WHERE revoked_at_ms IS NULL;

CREATE TABLE device_auth_replays (
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  nonce_hash TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY(device_id,nonce_hash)
);
CREATE INDEX device_auth_replays_expiry ON device_auth_replays(expires_at_ms);
