CREATE INDEX devices_by_owner ON devices(owner_id,id);
CREATE INDEX telemetry_by_received ON telemetry_records(device_id,received_at_ms,record_id);
