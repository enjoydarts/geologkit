PRAGMA foreign_keys=ON;
CREATE TABLE owners(id TEXT PRIMARY KEY, created_at_ms INTEGER NOT NULL);
CREATE TABLE devices(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES owners(id), name TEXT NOT NULL, token_hash TEXT NOT NULL, revoked_at_ms INTEGER, created_at_ms INTEGER NOT NULL);
CREATE TABLE telemetry_records(device_id TEXT NOT NULL REFERENCES devices(id),record_id TEXT NOT NULL,kind TEXT NOT NULL,observed_at_ms INTEGER,received_at_ms INTEGER NOT NULL,boot_id TEXT NOT NULL,monotonic_ms INTEGER NOT NULL,time_quality TEXT NOT NULL,digest TEXT NOT NULL,payload_json TEXT NOT NULL,PRIMARY KEY(device_id,record_id));
CREATE INDEX telemetry_by_time ON telemetry_records(device_id,kind,observed_at_ms,record_id);
CREATE TABLE device_config(device_id TEXT PRIMARY KEY REFERENCES devices(id),version INTEGER NOT NULL,config_json TEXT NOT NULL,created_at_ms INTEGER NOT NULL);
