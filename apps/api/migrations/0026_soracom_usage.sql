-- Provider SIM IDs and authentication credentials remain in Worker Secrets.
CREATE TABLE soracom_lines (
  line_key TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  display_name TEXT NOT NULL,
  binding_fingerprint TEXT NOT NULL CHECK(length(binding_fingerprint)=64)
);
CREATE TRIGGER soracom_line_identity BEFORE UPDATE ON soracom_lines
WHEN OLD.owner_id<>NEW.owner_id OR OLD.binding_fingerprint<>NEW.binding_fingerprint
BEGIN SELECT RAISE(ABORT,'soracom_line_identity_immutable'); END;
CREATE TABLE soracom_line_assignments (
  line_key TEXT NOT NULL REFERENCES soracom_lines(line_key),
  device_id TEXT NOT NULL REFERENCES devices(id),
  from_ms INTEGER NOT NULL CHECK(from_ms>=0),
  to_ms INTEGER CHECK(to_ms IS NULL OR to_ms>from_ms),
  PRIMARY KEY(line_key,from_ms)
);
CREATE INDEX soracom_assignments_device ON soracom_line_assignments(device_id,from_ms,to_ms);
CREATE TRIGGER soracom_assignment_insert BEFORE INSERT ON soracom_line_assignments
BEGIN
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM soracom_lines l JOIN devices d ON d.owner_id=l.owner_id WHERE l.line_key=NEW.line_key AND d.id=NEW.device_id)
    THEN RAISE(ABORT,'soracom_assignment_owner') END;
  SELECT CASE WHEN EXISTS (SELECT 1 FROM soracom_line_assignments a
    WHERE (a.line_key=NEW.line_key OR a.device_id=NEW.device_id)
      AND NOT (a.line_key=NEW.line_key AND a.from_ms=NEW.from_ms)
      AND a.from_ms<COALESCE(NEW.to_ms,9007199254740991) AND NEW.from_ms<COALESCE(a.to_ms,9007199254740991))
    THEN RAISE(ABORT,'soracom_assignment_overlap') END;
END;
CREATE TRIGGER soracom_assignment_update BEFORE UPDATE ON soracom_line_assignments
BEGIN
  SELECT CASE WHEN OLD.line_key<>NEW.line_key OR OLD.device_id<>NEW.device_id OR OLD.from_ms<>NEW.from_ms
    OR (OLD.to_ms IS NOT NULL AND OLD.to_ms IS NOT NEW.to_ms)
    THEN RAISE(ABORT,'soracom_assignment_immutable') END;
  SELECT CASE WHEN EXISTS (SELECT 1 FROM soracom_line_assignments a
    WHERE (a.line_key=NEW.line_key OR a.device_id=NEW.device_id)
      AND NOT (a.line_key=NEW.line_key AND a.from_ms=NEW.from_ms)
      AND a.from_ms<COALESCE(NEW.to_ms,9007199254740991) AND NEW.from_ms<COALESCE(a.to_ms,9007199254740991))
    THEN RAISE(ABORT,'soracom_assignment_overlap') END;
END;
CREATE TABLE soracom_line_plans (
  line_key TEXT NOT NULL REFERENCES soracom_lines(line_key),
  month TEXT NOT NULL,
  quota_mb REAL NOT NULL CHECK(quota_mb>0),
  bytes_per_mb INTEGER CHECK(bytes_per_mb IS NULL OR bytes_per_mb>0),
  basic_fee_jpy REAL CHECK(basic_fee_jpy IS NULL OR basic_fee_jpy>=0),
  verified INTEGER NOT NULL CHECK(verified IN (0,1)),
  PRIMARY KEY(line_key,month)
);
CREATE TABLE soracom_usage_daily (
  line_key TEXT NOT NULL REFERENCES soracom_lines(line_key),
  day_ms INTEGER NOT NULL CHECK(day_ms>=0 AND day_ms%86400000=0),
  upload_bytes INTEGER CHECK(upload_bytes IS NULL OR upload_bytes>=0),
  download_bytes INTEGER CHECK(download_bytes IS NULL OR download_bytes>=0),
  fetched_at_ms INTEGER NOT NULL,
  period_end_ms INTEGER CHECK(period_end_ms IS NULL OR (period_end_ms>day_ms AND period_end_ms<=day_ms+86400000)),
  state TEXT NOT NULL CHECK(state IN ('complete','provisional','missing')),
  CHECK((upload_bytes IS NULL)=(download_bytes IS NULL)),
  CHECK(state='missing' OR upload_bytes IS NOT NULL),
  CHECK(state<>'complete' OR period_end_ms=day_ms+86400000),
  PRIMARY KEY(line_key,day_ms)
);
CREATE TABLE soracom_sync_state (
  line_key TEXT PRIMARY KEY REFERENCES soracom_lines(line_key),
  last_attempt_ms INTEGER,
  last_success_ms INTEGER,
  last_error TEXT,
  pending_from_ms INTEGER,
  last_reconcile_day_ms INTEGER,
  lease_token TEXT,
  lease_until_ms INTEGER
);
CREATE TABLE soracom_usage_notifications (
  line_key TEXT NOT NULL REFERENCES soracom_lines(line_key),
  month TEXT NOT NULL,
  threshold_pct INTEGER NOT NULL CHECK(threshold_pct IN (80,90)),
  state TEXT NOT NULL CHECK(state IN ('claimed','sent','skipped','failed','uncertain')),
  claim_token TEXT,
  attempted_at_ms INTEGER,
  sent_at_ms INTEGER,
  PRIMARY KEY(line_key,month,threshold_pct)
);
