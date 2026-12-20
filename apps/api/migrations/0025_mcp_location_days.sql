-- Durable generations keep delayed, out-of-order locations from making a
-- completed day appear current. Summaries contain aggregates, no coordinates.
CREATE TABLE mcp_location_days (
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  day_ms INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  computed_generation INTEGER,
  summary_json TEXT,
  error_code TEXT,
  PRIMARY KEY(device_id, day_ms)
);
CREATE INDEX mcp_location_days_pending ON mcp_location_days(day_ms, device_id)
  WHERE computed_generation IS NULL OR computed_generation <> generation;
INSERT OR IGNORE INTO mcp_location_days(device_id,day_ms)
SELECT device_id,(observed_at_ms/86400000)*86400000 FROM telemetry_records
WHERE kind='location' AND observed_at_ms IS NOT NULL GROUP BY device_id,(observed_at_ms/86400000);
-- Archived raw data that predates the migration cannot silently become empty days.
INSERT OR IGNORE INTO mcp_location_days(device_id,day_ms)
SELECT device_id,day_ms FROM archived_segments GROUP BY device_id,day_ms;
CREATE TRIGGER mcp_location_dirty AFTER INSERT ON telemetry_records
WHEN NEW.kind='location' AND NEW.observed_at_ms IS NOT NULL
BEGIN
  INSERT INTO mcp_location_days(device_id,day_ms)
  VALUES(NEW.device_id,(NEW.observed_at_ms/86400000)*86400000)
  ON CONFLICT(device_id,day_ms) DO UPDATE SET generation=generation+1;
  -- A delayed point can also change the first segment of the following day.
  INSERT INTO mcp_location_days(device_id,day_ms)
  SELECT NEW.device_id,(NEW.observed_at_ms/86400000+1)*86400000
  WHERE NEW.observed_at_ms%86400000 >= 86400000-120000
  ON CONFLICT(device_id,day_ms) DO UPDATE SET generation=generation+1;
END;
-- Pruning verified raw archives preserves already computed aggregates. If a
-- rebuild is in progress, invalidate it so it cannot publish a partial scan.
CREATE TRIGGER mcp_location_pruned_dirty AFTER DELETE ON telemetry_records
WHEN OLD.kind='location' AND OLD.observed_at_ms IS NOT NULL
BEGIN
  UPDATE mcp_location_days SET generation=generation+1
  WHERE device_id=OLD.device_id
    AND (day_ms=(OLD.observed_at_ms/86400000)*86400000 OR
      (OLD.observed_at_ms%86400000>=86400000-120000 AND
       day_ms=(OLD.observed_at_ms/86400000+1)*86400000))
    AND (computed_generation IS NULL OR computed_generation<>generation);
END;
CREATE INDEX IF NOT EXISTS mcp_archive_records_by_segment ON archived_segment_records(segment_id,device_id,record_id);
-- An archive containing only non-location records can still block a conservative
-- scan. Restoring it makes the affected cached error eligible for recomputation.
CREATE TRIGGER mcp_location_archive_restored AFTER INSERT ON telemetry_records
WHEN NEW.kind<>'location' AND EXISTS (
  SELECT 1 FROM archive_restore_allowlist a WHERE a.device_id=NEW.device_id AND a.record_id=NEW.record_id
)
BEGIN
  UPDATE mcp_location_days SET generation=generation+1
  WHERE device_id=NEW.device_id AND error_code='location_archive_restore_required'
    AND day_ms IN ((COALESCE(NEW.observed_at_ms,NEW.received_at_ms)/86400000)*86400000,
                   (COALESCE(NEW.observed_at_ms,NEW.received_at_ms)/86400000+1)*86400000);
END;
