CREATE TABLE device_led_settings (
  device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 1 CHECK(version BETWEEN 1 AND 2147483647),
  mode TEXT NOT NULL DEFAULT 'standard' CHECK(mode IN ('standard','eco','silent','debug')),
  updated_at_ms INTEGER NOT NULL,
  applied_version INTEGER CHECK(applied_version IS NULL OR applied_version BETWEEN 1 AND version),
  applied_mode TEXT CHECK(applied_mode IS NULL OR applied_mode IN ('standard','eco','silent','debug')),
  applied_at_ms INTEGER,
  ack_version INTEGER CHECK(ack_version IS NULL OR ack_version BETWEEN 1 AND version),
  ack_status TEXT CHECK(ack_status IS NULL OR ack_status IN ('applied','failed')),
  ack_reason TEXT CHECK(ack_reason IS NULL OR length(ack_reason) <= 64)
);
