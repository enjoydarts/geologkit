ALTER TABLE telemetry_records ADD COLUMN ingest_receipt_id TEXT;
CREATE TABLE device_ingest_rate(device_id TEXT PRIMARY KEY REFERENCES devices(id), bucket_ms INTEGER NOT NULL, requests INTEGER NOT NULL);
