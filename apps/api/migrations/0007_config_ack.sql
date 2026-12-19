ALTER TABLE device_config ADD COLUMN ack_version INTEGER;
UPDATE device_config SET ack_version=applied_version, applied_version=CASE WHEN ack_status='applied' THEN applied_version ELSE NULL END, applied_at_ms=CASE WHEN ack_status='applied' THEN applied_at_ms ELSE NULL END;
