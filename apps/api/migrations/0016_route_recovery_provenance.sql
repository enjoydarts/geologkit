ALTER TABLE route_reconstruction ADD COLUMN provenance_json TEXT NOT NULL DEFAULT '{}'
  CHECK(json_valid(provenance_json) AND json_type(provenance_json)='object');

CREATE TABLE route_recovery_job (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  from_ms INTEGER NOT NULL,
  to_ms INTEGER NOT NULL CHECK(to_ms > from_ms),
  mode TEXT NOT NULL CHECK(mode IN ('road_vehicle','walking','rail','ferry','unknown')),
  input_fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('complete','partial','unresolved','failed')),
  reason_codes TEXT NOT NULL CHECK(json_valid(reason_codes) AND json_type(reason_codes)='array'),
  gap_count INTEGER NOT NULL DEFAULT 0 CHECK(gap_count >= 0),
  reconstruction_count INTEGER NOT NULL DEFAULT 0 CHECK(reconstruction_count >= 0),
  created_at_ms INTEGER NOT NULL,
  FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE,
  UNIQUE(owner_id,device_id,input_fingerprint)
);

CREATE TRIGGER route_recovery_job_owner_matches_device
BEFORE INSERT ON route_recovery_job
WHEN NOT EXISTS (SELECT 1 FROM devices d WHERE d.id=NEW.device_id AND d.owner_id=NEW.owner_id)
BEGIN SELECT RAISE(ABORT,'route_recovery_job_owner_mismatch'); END;

CREATE TRIGGER route_recovery_job_owner_update_matches_device
BEFORE UPDATE OF owner_id,device_id ON route_recovery_job
WHEN NOT EXISTS (SELECT 1 FROM devices d WHERE d.id=NEW.device_id AND d.owner_id=NEW.owner_id)
BEGIN SELECT RAISE(ABORT,'route_recovery_job_owner_mismatch'); END;

CREATE INDEX route_recovery_job_by_device_created
  ON route_recovery_job(device_id,created_at_ms DESC,id);
