PRAGMA foreign_keys=ON;

-- Derived gap metadata and reconstructions are kept apart from immutable telemetry.
CREATE TABLE route_gap (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  anchor_before_id TEXT NOT NULL,
  anchor_after_id TEXT,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER,
  duration_ms INTEGER,
  cause_hint TEXT,
  expected_fix_interval_ms INTEGER,
  state TEXT NOT NULL CHECK(state IN ('open','recovering','closed')),
  quality TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  FOREIGN KEY(device_id,anchor_before_id) REFERENCES telemetry_records(device_id,record_id) ON DELETE CASCADE,
  FOREIGN KEY(device_id,anchor_after_id) REFERENCES telemetry_records(device_id,record_id) ON DELETE CASCADE,
  CHECK(end_ms IS NULL OR end_ms >= start_ms),
  CHECK(duration_ms IS NULL OR duration_ms >= 0),
  CHECK(duration_ms IS NULL OR (end_ms IS NOT NULL AND duration_ms = end_ms - start_ms)),
  CHECK(state <> 'closed' OR (end_ms IS NOT NULL AND anchor_after_id IS NOT NULL)),
  CHECK(expected_fix_interval_ms IS NULL OR expected_fix_interval_ms > 0)
);

CREATE TABLE route_reconstruction (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  gap_id TEXT NOT NULL REFERENCES route_gap(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision > 0),
  method TEXT NOT NULL CHECK(method IN ('map_inferred','imu_assisted_map_inferred','experimental_dr')),
  state TEXT NOT NULL CHECK(state IN ('pending','accepted','ambiguous','unresolved','failed','superseded')),
  reason_codes TEXT NOT NULL CHECK(json_valid(reason_codes) AND json_type(reason_codes)='array'),
  input_fingerprint TEXT NOT NULL,
  algorithm_version TEXT NOT NULL,
  graph_version TEXT NOT NULL,
  input_anchor_ids TEXT NOT NULL CHECK(json_valid(input_anchor_ids) AND json_type(input_anchor_ids)='array'),
  input_capture_ids TEXT NOT NULL CHECK(json_valid(input_capture_ids) AND json_type(input_capture_ids)='array'),
  geometry_json TEXT,
  geometry_object_key TEXT,
  estimated_distance_m REAL,
  mean_speed_mps REAL,
  uncertainty_m REAL,
  quality TEXT NOT NULL,
  candidate_count INTEGER NOT NULL DEFAULT 0 CHECK(candidate_count >= 0 AND candidate_count <= 8),
  created_at_ms INTEGER NOT NULL,
  FOREIGN KEY(device_id,gap_id) REFERENCES route_gap(device_id,id) ON DELETE CASCADE,
  UNIQUE(gap_id,revision),
  UNIQUE(gap_id,method,algorithm_version,graph_version,input_fingerprint),
  CHECK(geometry_json IS NULL OR (length(CAST(geometry_json AS BLOB)) <= 51200 AND json_valid(geometry_json))),
  CHECK(geometry_json IS NULL OR geometry_object_key IS NULL),
  CHECK(state <> 'accepted' OR ((geometry_json IS NOT NULL OR geometry_object_key IS NOT NULL) AND estimated_distance_m IS NOT NULL)),
  CHECK(estimated_distance_m IS NULL OR estimated_distance_m > 0),
  CHECK(mean_speed_mps IS NULL OR mean_speed_mps >= 0),
  CHECK(uncertainty_m IS NULL OR uncertainty_m >= 0)
);

CREATE UNIQUE INDEX route_gap_device_id ON route_gap(device_id,id);

-- Enforce the row's owner scope against its device and gap, even when inserted locally.
CREATE TRIGGER route_gap_owner_matches_device
BEFORE INSERT ON route_gap
WHEN NOT EXISTS (SELECT 1 FROM devices d WHERE d.id=NEW.device_id AND d.owner_id=NEW.owner_id)
BEGIN SELECT RAISE(ABORT,'route_gap_owner_mismatch'); END;

CREATE TRIGGER route_reconstruction_owner_matches_device
BEFORE INSERT ON route_reconstruction
WHEN NOT EXISTS (
  SELECT 1 FROM devices d JOIN route_gap g ON g.device_id=d.id
  WHERE d.id=NEW.device_id AND d.owner_id=NEW.owner_id AND g.id=NEW.gap_id AND g.owner_id=NEW.owner_id
)
BEGIN SELECT RAISE(ABORT,'route_reconstruction_owner_mismatch'); END;

CREATE TRIGGER route_gap_owner_update_matches_device
BEFORE UPDATE OF owner_id,device_id ON route_gap
WHEN NOT EXISTS (SELECT 1 FROM devices d WHERE d.id=NEW.device_id AND d.owner_id=NEW.owner_id)
BEGIN SELECT RAISE(ABORT,'route_gap_owner_mismatch'); END;

CREATE TRIGGER route_reconstruction_owner_update_matches_device
BEFORE UPDATE OF owner_id,device_id,gap_id ON route_reconstruction
WHEN NOT EXISTS (
  SELECT 1 FROM devices d JOIN route_gap g ON g.device_id=d.id
  WHERE d.id=NEW.device_id AND d.owner_id=NEW.owner_id AND g.id=NEW.gap_id AND g.owner_id=NEW.owner_id
)
BEGIN SELECT RAISE(ABORT,'route_reconstruction_owner_mismatch'); END;

CREATE INDEX route_gap_by_device_start ON route_gap(device_id,start_ms,id);
CREATE INDEX route_gap_by_owner_start ON route_gap(owner_id,start_ms,id);
CREATE INDEX route_reconstruction_by_gap_revision ON route_reconstruction(gap_id,revision DESC);
CREATE INDEX route_reconstruction_by_device_created ON route_reconstruction(device_id,created_at_ms DESC,id);
