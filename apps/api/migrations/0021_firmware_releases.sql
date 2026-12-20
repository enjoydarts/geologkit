-- Owner-published releases with independently signed manifests. Firmware blobs
-- use the private R2 binding and are served only while active and unexpired.
CREATE TABLE firmware_releases (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  version INTEGER NOT NULL CHECK(version>0),
  min_eligible_version INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  image_size INTEGER NOT NULL CHECK(image_size>0),
  manifest_b64url TEXT NOT NULL,
  object_key TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  UNIQUE(owner_id,version),
  UNIQUE(owner_id,sha256)
);
CREATE TABLE firmware_device_offers (
  device_id TEXT PRIMARY KEY REFERENCES devices(id),
  owner_id TEXT NOT NULL REFERENCES owners(id),
  release_id TEXT NOT NULL REFERENCES firmware_releases(id),
  running_version INTEGER NOT NULL,
  trusted_boot_evidence TEXT NOT NULL,
  activated_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER
);
CREATE INDEX firmware_offers_release ON firmware_device_offers(release_id,revoked_at_ms);
CREATE TABLE firmware_release_audit (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  release_id TEXT NOT NULL,
  device_id TEXT,
  action TEXT NOT NULL CHECK(action IN ('uploaded','activated','revoked')),
  created_at_ms INTEGER NOT NULL
);
