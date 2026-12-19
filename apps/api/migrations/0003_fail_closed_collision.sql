CREATE TRIGGER telemetry_digest_collision
BEFORE INSERT ON telemetry_records
WHEN EXISTS (
  SELECT 1 FROM telemetry_records
  WHERE device_id = NEW.device_id
    AND record_id = NEW.record_id
    AND digest != NEW.digest
)
BEGIN
  SELECT RAISE(ABORT, 'record_id_collision');
END;
