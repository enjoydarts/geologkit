-- Owner-consented HeartRails requests. Keep receipt metadata only: do not
-- persist coordinates or provider-derived address content.
CREATE TABLE japanese_reverse_geocode_requests (
  device_id TEXT NOT NULL REFERENCES devices(id),
  owner_id TEXT NOT NULL REFERENCES owners(id),
  request_id TEXT NOT NULL,
  location_record_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider='heartrails'),
  status TEXT NOT NULL CHECK(status IN ('pending','ok','not_found','uncertain','failed')),
  consent_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY(device_id,request_id)
);
CREATE UNIQUE INDEX japanese_reverse_geocode_inflight
  ON japanese_reverse_geocode_requests(device_id,location_record_id) WHERE status='pending';
CREATE INDEX japanese_reverse_geocode_receipt
  ON japanese_reverse_geocode_requests(device_id,location_record_id,created_at_ms DESC);
