CREATE INDEX upload_receipts_by_test_run
ON upload_receipts(device_id,test_run_id,received_at_ms,profile_id);

CREATE INDEX health_by_test_run
ON telemetry_records(
  device_id,
  COALESCE(json_extract(payload_json,'$.test_run_id'),json_extract(payload_json,'$.data.test_run_id')),
  boot_id,
  monotonic_ms,
  record_id
)
WHERE kind='health';

CREATE INDEX locations_by_test_run
ON telemetry_records(
  device_id,
  COALESCE(json_extract(payload_json,'$.test_run_id'),json_extract(payload_json,'$.data.test_run_id')),
  record_id
)
WHERE kind='location';
