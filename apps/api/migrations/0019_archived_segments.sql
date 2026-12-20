PRAGMA foreign_keys=ON;

CREATE TABLE archived_segments (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  day_ms INTEGER NOT NULL CHECK(day_ms >= 0 AND day_ms % 86400000 = 0),
  generation INTEGER NOT NULL CHECK(generation > 0),
  object_key TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
  compressed_bytes INTEGER NOT NULL CHECK(compressed_bytes > 0),
  uncompressed_bytes INTEGER NOT NULL CHECK(uncompressed_bytes > 0),
  schema_version INTEGER NOT NULL CHECK(schema_version > 0),
  record_count INTEGER NOT NULL CHECK(record_count BETWEEN 1 AND 100),
  range_start_ms INTEGER NOT NULL,
  range_end_ms INTEGER NOT NULL CHECK(range_end_ms >= range_start_ms),
  input_fingerprint TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  verified_at_ms INTEGER NOT NULL,
  UNIQUE(owner_id,device_id,day_ms,generation),
  UNIQUE(owner_id,device_id,input_fingerprint),
  FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE
);

CREATE TABLE archived_segment_records (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  record_id TEXT NOT NULL,
  record_digest TEXT NOT NULL CHECK(length(record_digest) = 64),
  segment_id TEXT NOT NULL REFERENCES archived_segments(id) ON DELETE CASCADE,
  archived_at_ms INTEGER NOT NULL,
  PRIMARY KEY(device_id,record_id)
);

CREATE TABLE archive_restore_checks (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  segment_id TEXT NOT NULL REFERENCES archived_segments(id) ON DELETE CASCADE,
  verified_sha256 TEXT NOT NULL CHECK(length(verified_sha256) = 64),
  record_count INTEGER NOT NULL CHECK(record_count > 0),
  existing_count INTEGER NOT NULL CHECK(existing_count >= 0),
  missing_count INTEGER NOT NULL CHECK(missing_count >= 0),
  collision_count INTEGER NOT NULL CHECK(collision_count >= 0),
  verified_at_ms INTEGER NOT NULL
);

CREATE TABLE archive_restore_allowlist (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  record_id TEXT NOT NULL,
  segment_id TEXT NOT NULL REFERENCES archived_segments(id) ON DELETE CASCADE,
  PRIMARY KEY(device_id,record_id)
);

CREATE TABLE archive_prune_guard (
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  segment_id TEXT NOT NULL REFERENCES archived_segments(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL CHECK(length(sha256)=64),
  record_count INTEGER NOT NULL CHECK(record_count BETWEEN 1 AND 100),
  PRIMARY KEY(segment_id)
);

CREATE TABLE archive_audit_events (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  segment_id TEXT NOT NULL REFERENCES archived_segments(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK(action IN ('segment_created','restore_completed','raw_pruned')),
  created_at_ms INTEGER NOT NULL,
  UNIQUE(segment_id,action)
);

CREATE TRIGGER archived_segment_owner_matches_device
BEFORE INSERT ON archived_segments
WHEN NOT EXISTS (SELECT 1 FROM devices d WHERE d.id=NEW.device_id AND d.owner_id=NEW.owner_id)
BEGIN SELECT RAISE(ABORT,'archived_segment_owner_mismatch'); END;

CREATE TRIGGER archived_record_owner_matches_segment
BEFORE INSERT ON archived_segment_records
WHEN NOT EXISTS (
  SELECT 1 FROM devices d JOIN archived_segments s ON s.device_id=d.id
  WHERE d.id=NEW.device_id AND d.owner_id=NEW.owner_id AND s.id=NEW.segment_id AND s.owner_id=NEW.owner_id
)
BEGIN SELECT RAISE(ABORT,'archived_record_owner_mismatch'); END;

CREATE TRIGGER archive_restore_owner_matches_segment
BEFORE INSERT ON archive_restore_checks
WHEN NOT EXISTS (
  SELECT 1 FROM archived_segments s JOIN devices d ON d.id=s.device_id
  WHERE s.id=NEW.segment_id AND s.owner_id=NEW.owner_id AND d.owner_id=NEW.owner_id
)
BEGIN SELECT RAISE(ABORT,'archive_restore_owner_mismatch'); END;

CREATE TRIGGER archive_restore_allowlist_owner_matches_segment
BEFORE INSERT ON archive_restore_allowlist
WHEN NOT EXISTS (
  SELECT 1 FROM archived_segments s JOIN devices d ON d.id=s.device_id
  WHERE s.id=NEW.segment_id AND s.device_id=NEW.device_id AND s.owner_id=NEW.owner_id AND d.owner_id=NEW.owner_id
)
BEGIN SELECT RAISE(ABORT,'archive_restore_owner_mismatch'); END;

CREATE TRIGGER archive_prune_guard_validates_complete_segment
BEFORE INSERT ON archive_prune_guard
WHEN NOT EXISTS (
  SELECT 1 FROM archived_segments s JOIN devices d ON d.id=s.device_id
  WHERE s.id=NEW.segment_id AND s.owner_id=NEW.owner_id AND s.device_id=NEW.device_id
    AND d.owner_id=NEW.owner_id AND s.sha256=NEW.sha256 AND s.record_count=NEW.record_count
    AND (SELECT COUNT(*) FROM archived_segment_records m JOIN telemetry_records r
      ON r.device_id=m.device_id AND r.record_id=m.record_id
      WHERE m.segment_id=s.id AND m.owner_id=NEW.owner_id AND r.digest=m.record_digest)=s.record_count
    AND NOT EXISTS (SELECT 1 FROM archived_segment_records m JOIN route_gap g
      ON g.device_id=m.device_id AND (g.anchor_before_id=m.record_id OR g.anchor_after_id=m.record_id)
      WHERE m.segment_id=s.id)
)
BEGIN SELECT RAISE(ABORT,'archive_prune_precondition_failed'); END;

CREATE TRIGGER archive_audit_owner_matches_segment
BEFORE INSERT ON archive_audit_events
WHEN NOT EXISTS (
  SELECT 1 FROM archived_segments s JOIN devices d ON d.id=s.device_id
  WHERE s.id=NEW.segment_id AND s.device_id=NEW.device_id AND s.owner_id=NEW.owner_id AND d.owner_id=NEW.owner_id
)
BEGIN SELECT RAISE(ABORT,'archive_audit_owner_mismatch'); END;

-- Restores bypass incremental rollup triggers while their explicit allowlist is active.
-- The restore API rebuilds the affected buckets from raw records after insertion.
DROP TRIGGER telemetry_rollup;
CREATE TRIGGER telemetry_rollup AFTER INSERT ON telemetry_records
WHEN NEW.observed_at_ms IS NOT NULL AND NEW.kind IN ('environment','health')
 AND NOT EXISTS (
   SELECT 1 FROM archive_restore_allowlist w WHERE w.device_id=NEW.device_id AND w.record_id=NEW.record_id
 )
BEGIN
  INSERT INTO hourly_rollup(device_id,kind,bucket_ms,metric,count,min,max,sum)
  SELECT NEW.device_id,NEW.kind,(NEW.observed_at_ms/3600000)*3600000,j.key,1,j.value,j.value,j.value
  FROM json_each(NEW.payload_json,'$.data') j
  WHERE j.type IN ('integer','real') AND j.key IN ('temperature_c','humidity_pct','pressure_hpa','gas_resistance_ohm','battery_pct','battery_mv','rsrp_dbm','rsrq_db','snr_db')
  ON CONFLICT(device_id,kind,bucket_ms,metric) DO UPDATE SET
    count=count+1,min=MIN(min,excluded.min),max=MAX(max,excluded.max),sum=sum+excluded.sum;
END;

DROP TRIGGER telemetry_power_rollup;
CREATE TRIGGER telemetry_power_rollup AFTER INSERT ON telemetry_records
WHEN NEW.observed_at_ms IS NOT NULL AND NEW.kind='health'
 AND json_type(NEW.payload_json,'$.data.power')='object'
 AND NOT EXISTS (
   SELECT 1 FROM archive_restore_allowlist w WHERE w.device_id=NEW.device_id AND w.record_id=NEW.record_id
 )
BEGIN
  INSERT INTO hourly_rollup(device_id,kind,bucket_ms,metric,count,min,max,sum)
  SELECT NEW.device_id,'power',(NEW.observed_at_ms/3600000)*3600000,j.key,1,j.value,j.value,j.value
  FROM json_each(NEW.payload_json,'$.data.power') j
  WHERE j.type IN ('integer','real') AND j.key IN (
    'battery_current_ma','battery_temp_c','soc_pct','elapsed_battery_only_s',
    'battery_full_capacity_mah','charge_delta_estimated_mah','current_sample_count',
    'current_coverage_ratio','gnss_active_ms','gnss_blocked_ms'
  )
  ON CONFLICT(device_id,kind,bucket_ms,metric) DO UPDATE SET
    count=count+1,min=MIN(min,excluded.min),max=MAX(max,excluded.max),sum=sum+excluded.sum;
END;

-- Keep the immutable mapping as a tombstone when a verified archive is eventually pruned.
-- Normal duplicate retries still conflict with the existing raw primary key. If the raw row
-- is gone, only the restore allowlist can reinsert it.
CREATE TRIGGER archived_record_tombstone_blocks_insert
BEFORE INSERT ON telemetry_records
WHEN EXISTS (
  SELECT 1 FROM archived_segment_records a WHERE a.device_id=NEW.device_id AND a.record_id=NEW.record_id
) AND NOT EXISTS (
  SELECT 1 FROM telemetry_records t WHERE t.device_id=NEW.device_id AND t.record_id=NEW.record_id
) AND NOT EXISTS (
  SELECT 1 FROM archive_restore_allowlist w WHERE w.device_id=NEW.device_id AND w.record_id=NEW.record_id
)
BEGIN SELECT RAISE(ABORT,'archived_record_tombstone'); END;

CREATE INDEX archived_segments_by_device_day ON archived_segments(device_id,day_ms,generation);
CREATE INDEX archive_restore_checks_by_segment ON archive_restore_checks(owner_id,segment_id,verified_at_ms DESC);
