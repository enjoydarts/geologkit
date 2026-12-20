CREATE INDEX IF NOT EXISTS telemetry_device_observed ON telemetry_records(device_id, observed_at_ms DESC);
