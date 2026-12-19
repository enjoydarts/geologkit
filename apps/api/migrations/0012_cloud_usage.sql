-- nRF Cloud usage controls. Rates are a provisional, versioned local card;
-- no provider credentials, contract secrets, or inferred plan are stored here.
CREATE TABLE nrf_cloud_rate_cards (
  version INTEGER NOT NULL,
  meter_key TEXT NOT NULL,
  rate_micro_usd INTEGER NOT NULL CHECK(rate_micro_usd >= 0),
  provisional INTEGER NOT NULL DEFAULT 1 CHECK(provisional IN (0,1)),
  effective_at_ms INTEGER NOT NULL,
  PRIMARY KEY(version, meter_key)
);

INSERT INTO nrf_cloud_rate_cards(version,meter_key,rate_micro_usd,provisional,effective_at_ms) VALUES
  (1,'wifi_cell_request',2000,0,0),
  (1,'agnss_pgnss_request',1000,0,0),
  (1,'reverse_geocoding_request',1000,0,0),
  (1,'message_routed',50,0,0),
  (1,'message_stored',100,0,0),
  (1,'trace',2000,0,0),
  (1,'reboot',100,0,0),
  (1,'log_mb',1000,0,0),
  (1,'report',300,0,0),
  (1,'active_device_month',100000,0,0),
  (1,'minimum_monthly_charge',1990000,0,0);

CREATE TABLE nrf_cloud_plan_meters (
  plan TEXT NOT NULL CHECK(plan IN ('free','pro')),
  meter_key TEXT NOT NULL,
  monthly_cap INTEGER NOT NULL CHECK(monthly_cap >= 0),
  daily_cap INTEGER NOT NULL CHECK(daily_cap >= 0),
  entitled INTEGER NOT NULL CHECK(entitled IN (0,1)),
  PRIMARY KEY(plan,meter_key)
);

INSERT INTO nrf_cloud_plan_meters(plan,meter_key,monthly_cap,daily_cap,entitled) VALUES
  ('free','wifi_cell_request',1000,40,1),
  ('free','agnss_pgnss_request',200,10,1),
  ('free','reverse_geocoding_request',0,0,0),
  ('pro','wifi_cell_request',1200,40,1),
  ('pro','agnss_pgnss_request',300,10,1),
  ('pro','reverse_geocoding_request',100,10,1);

CREATE TABLE nrf_cloud_owner_settings (
  owner_id TEXT PRIMARY KEY REFERENCES owners(id),
  plan TEXT NOT NULL DEFAULT 'unknown' CHECK(plan IN ('unknown','free','pro','enterprise')),
  plan_source TEXT NOT NULL DEFAULT 'unknown' CHECK(plan_source IN ('unknown','manual_verified','provider_verified')),
  confirmed_at_ms INTEGER,
  period_start_ms INTEGER,
  period_end_ms INTEGER,
  org_scope TEXT,
  project_ref TEXT,
  policy_version INTEGER NOT NULL DEFAULT 1,
  rate_card_version INTEGER NOT NULL DEFAULT 1,
  rates_confirmed INTEGER NOT NULL DEFAULT 0 CHECK(rates_confirmed IN (0,1)),
  budget_micro_usd INTEGER NOT NULL DEFAULT 0 CHECK(budget_micro_usd >= 0),
  enforcement TEXT NOT NULL DEFAULT 'hard_stop' CHECK(enforcement IN ('hard_stop','warn_only')),
  overage_consent INTEGER NOT NULL DEFAULT 0 CHECK(overage_consent IN (0,1)),
  c2c_enabled INTEGER NOT NULL DEFAULT 0 CHECK(c2c_enabled IN (0,1)),
  c2c_consent INTEGER NOT NULL DEFAULT 0 CHECK(c2c_consent IN (0,1)),
  version INTEGER NOT NULL DEFAULT 1,
  updated_at_ms INTEGER NOT NULL,
  CHECK(period_end_ms IS NULL OR period_start_ms IS NOT NULL AND period_end_ms > period_start_ms),
  CHECK(enforcement <> 'warn_only' OR overage_consent = 1),
  CHECK(c2c_enabled = 0 OR c2c_consent = 1)
);
CREATE UNIQUE INDEX nrf_cloud_owner_org_unique ON nrf_cloud_owner_settings(org_scope)
  WHERE org_scope IS NOT NULL;

CREATE TABLE nrf_cloud_usage_grants (
  grant_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  device_id TEXT NOT NULL REFERENCES devices(id),
  meter_key TEXT NOT NULL,
  period_start_ms INTEGER NOT NULL,
  period_end_ms INTEGER NOT NULL CHECK(period_end_ms > period_start_ms),
  expires_at_ms INTEGER NOT NULL,
  max_total INTEGER NOT NULL CHECK(max_total > 0),
  max_per_day INTEGER NOT NULL CHECK(max_per_day > 0),
  grant_version INTEGER NOT NULL CHECK(grant_version > 0),
  fallback_cooldown_s INTEGER NOT NULL DEFAULT 900 CHECK(fallback_cooldown_s BETWEEN 900 AND 86400),
  used_total INTEGER NOT NULL DEFAULT 0 CHECK(used_total >= 0),
  used_day INTEGER NOT NULL DEFAULT 0 CHECK(used_day >= 0),
  day_key INTEGER NOT NULL DEFAULT 0,
  rate_card_version INTEGER NOT NULL,
  policy_version INTEGER NOT NULL,
  unit_rate_micro_usd INTEGER NOT NULL CHECK(unit_rate_micro_usd >= 0),
  reserved_micro_usd INTEGER NOT NULL CHECK(reserved_micro_usd >= 0),
  uncertain_micro_usd INTEGER NOT NULL DEFAULT 0 CHECK(uncertain_micro_usd >= 0),
  settled_micro_usd INTEGER NOT NULL DEFAULT 0 CHECK(settled_micro_usd >= 0),
  created_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER,
  active_slot INTEGER DEFAULT 1 CHECK(active_slot IS NULL OR active_slot=1),
  UNIQUE(grant_id,owner_id,device_id,meter_key),
  UNIQUE(device_id,meter_key,period_start_ms,period_end_ms,active_slot),
  UNIQUE(device_id,meter_key,period_start_ms,period_end_ms,grant_version),
  FOREIGN KEY(rate_card_version,meter_key) REFERENCES nrf_cloud_rate_cards(version,meter_key)
);

CREATE INDEX nrf_cloud_grants_device_meter
  ON nrf_cloud_usage_grants(device_id,meter_key,expires_at_ms,created_at_ms DESC);
CREATE INDEX nrf_cloud_grants_owner_period
  ON nrf_cloud_usage_grants(owner_id,period_start_ms,period_end_ms,meter_key);

CREATE TABLE nrf_cloud_usage_attempts (
  attempt_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  device_id TEXT NOT NULL REFERENCES devices(id),
  grant_id TEXT NOT NULL REFERENCES nrf_cloud_usage_grants(grant_id),
  request_id TEXT NOT NULL,
  meter_key TEXT NOT NULL,
  units INTEGER NOT NULL DEFAULT 1 CHECK(units = 1),
  rate_micro_usd INTEGER NOT NULL CHECK(rate_micro_usd >= 0),
  estimated_micro_usd INTEGER NOT NULL CHECK(estimated_micro_usd >= 0),
  status TEXT NOT NULL CHECK(status IN ('reserved','dispatched','succeeded','failed','uncertain','reconciled')),
  actual_micro_usd INTEGER CHECK(actual_micro_usd IS NULL OR actual_micro_usd >= 0),
  provider_reference TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  reconciled_at_ms INTEGER,
  UNIQUE(device_id,meter_key,request_id),
  FOREIGN KEY(grant_id,owner_id,device_id,meter_key)
    REFERENCES nrf_cloud_usage_grants(grant_id,owner_id,device_id,meter_key)
);

CREATE INDEX nrf_cloud_attempts_owner_period
  ON nrf_cloud_usage_attempts(owner_id,created_at_ms,meter_key,status);
CREATE INDEX nrf_cloud_attempts_device_request
  ON nrf_cloud_usage_attempts(device_id,meter_key,request_id);

CREATE TABLE nrf_cloud_usage_daily (
  owner_id TEXT NOT NULL REFERENCES owners(id),
  day_ms INTEGER NOT NULL,
  meter_key TEXT NOT NULL,
  attempted INTEGER NOT NULL DEFAULT 0,
  succeeded INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  uncertain INTEGER NOT NULL DEFAULT 0,
  reserved INTEGER NOT NULL DEFAULT 0,
  settled INTEGER NOT NULL DEFAULT 0,
  estimated_micro_usd INTEGER NOT NULL DEFAULT 0,
  actual_micro_usd INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(owner_id,day_ms,meter_key)
);

CREATE INDEX nrf_cloud_usage_daily_owner_meter
  ON nrf_cloud_usage_daily(owner_id,meter_key,day_ms);

CREATE TABLE nrf_cloud_usage_audit (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  action TEXT NOT NULL CHECK(action IN ('settings_updated','grant_issued','grant_revoked','attempt_reconciled')),
  object_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX nrf_cloud_usage_audit_owner_time ON nrf_cloud_usage_audit(owner_id,created_at_ms DESC);

-- Provisional soft caps are warnings only when a verified Pro owner explicitly
-- selected warn_only. Free plan entitlements remain hard provider boundaries.
CREATE TRIGGER nrf_cloud_grant_validate BEFORE INSERT ON nrf_cloud_usage_grants
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM nrf_cloud_owner_settings s
    JOIN devices d ON d.id=NEW.device_id AND d.owner_id=s.owner_id AND d.revoked_at_ms IS NULL
    JOIN nrf_cloud_rate_cards r ON r.version=NEW.rate_card_version AND r.meter_key=NEW.meter_key
    WHERE s.owner_id=NEW.owner_id AND s.plan IN ('free','pro','enterprise')
      AND s.plan_source IN ('manual_verified','provider_verified')
      AND s.confirmed_at_ms IS NOT NULL AND s.period_start_ms IS NOT NULL AND s.period_end_ms IS NOT NULL
      AND s.period_start_ms=NEW.period_start_ms AND s.period_end_ms=NEW.period_end_ms
      AND s.org_scope IS NOT NULL AND length(s.org_scope)>0
      AND s.project_ref IS NOT NULL AND length(s.project_ref)>0
      AND s.rates_confirmed=1 AND s.rate_card_version=NEW.rate_card_version
      AND s.policy_version=NEW.policy_version
      AND r.provisional=0
      AND NEW.expires_at_ms > NEW.created_at_ms
      AND NEW.expires_at_ms <= NEW.period_end_ms
      AND NEW.expires_at_ms <= NEW.created_at_ms+86400000
      AND NEW.created_at_ms >= NEW.period_start_ms AND NEW.created_at_ms < NEW.period_end_ms
      AND (s.plan='enterprise' OR (s.plan='pro' AND s.enforcement='warn_only') OR EXISTS (
        SELECT 1 FROM nrf_cloud_plan_meters pm
        WHERE pm.plan=s.plan AND pm.meter_key=NEW.meter_key AND pm.entitled=1
          AND (s.plan='pro' AND s.enforcement='hard_stop' OR s.plan='free')
          AND NEW.max_total <= pm.monthly_cap AND NEW.max_per_day <= pm.daily_cap
      ))
      AND NEW.unit_rate_micro_usd=r.rate_micro_usd
      AND NEW.reserved_micro_usd=NEW.max_total*NEW.unit_rate_micro_usd
      AND (s.plan='pro' AND s.enforcement='warn_only' OR
        COALESCE((SELECT SUM(g.max_total) FROM nrf_cloud_usage_grants g
          WHERE g.owner_id=NEW.owner_id AND g.meter_key=NEW.meter_key
            AND g.period_start_ms=NEW.period_start_ms AND g.period_end_ms=NEW.period_end_ms
            AND g.revoked_at_ms IS NULL),0)+NEW.max_total <=
          COALESCE((SELECT pm.monthly_cap FROM nrf_cloud_plan_meters pm
            WHERE pm.plan=s.plan AND pm.meter_key=NEW.meter_key AND pm.entitled=1),0))
      AND EXISTS (SELECT 1 FROM nrf_cloud_plan_meters pm
        WHERE pm.plan=s.plan AND pm.meter_key=NEW.meter_key AND pm.entitled=1)
      AND (NEW.meter_key<>'reverse_geocoding_request' OR
        (s.plan IN ('pro','enterprise') AND s.c2c_enabled=1 AND s.c2c_consent=1))
      AND (s.enforcement='warn_only' OR
        COALESCE((SELECT SUM(reserved_micro_usd+settled_micro_usd) FROM nrf_cloud_usage_grants g
          WHERE g.owner_id=NEW.owner_id AND g.period_start_ms=NEW.period_start_ms
            AND g.period_end_ms=NEW.period_end_ms AND g.revoked_at_ms IS NULL),0)
          + NEW.reserved_micro_usd <= s.budget_micro_usd)
  ) THEN RAISE(ABORT,'nrf_cloud_grant_denied') END;
END;

CREATE TRIGGER nrf_cloud_attempt_validate BEFORE INSERT ON nrf_cloud_usage_attempts
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM nrf_cloud_usage_grants g
    JOIN nrf_cloud_owner_settings s ON s.owner_id=g.owner_id
    JOIN nrf_cloud_rate_cards r ON r.version=g.rate_card_version AND r.meter_key=g.meter_key
    WHERE g.grant_id=NEW.grant_id AND g.owner_id=NEW.owner_id AND g.device_id=NEW.device_id
      AND g.meter_key=NEW.meter_key AND g.revoked_at_ms IS NULL
      AND g.expires_at_ms > NEW.created_at_ms
      AND NEW.created_at_ms >= g.period_start_ms AND NEW.created_at_ms < g.period_end_ms
      AND g.used_total < g.max_total
      AND (g.day_key < CAST(NEW.created_at_ms/86400000 AS INTEGER) OR g.used_day < g.max_per_day)
      AND NOT EXISTS (SELECT 1 FROM nrf_cloud_usage_attempts prev
        WHERE prev.device_id=NEW.device_id AND prev.meter_key=NEW.meter_key
          AND prev.request_id<>NEW.request_id
          AND prev.created_at_ms>NEW.created_at_ms-g.fallback_cooldown_s*1000)
      AND NEW.rate_micro_usd=r.rate_micro_usd
      AND NEW.estimated_micro_usd=NEW.units*r.rate_micro_usd
      AND s.plan IN ('free','pro','enterprise')
      AND s.plan_source IN ('manual_verified','provider_verified') AND s.rates_confirmed=1
      AND (s.plan<>'free' OR EXISTS (
        SELECT 1 FROM nrf_cloud_plan_meters pm
        WHERE pm.plan='free' AND pm.meter_key=g.meter_key AND pm.entitled=1
          AND (SELECT COUNT(*) FROM nrf_cloud_usage_attempts a
            WHERE a.owner_id=NEW.owner_id AND a.meter_key=NEW.meter_key
              AND a.created_at_ms>=g.period_start_ms AND a.created_at_ms<g.period_end_ms)
            < pm.monthly_cap
          AND (SELECT COUNT(*) FROM nrf_cloud_usage_attempts a
            WHERE a.device_id=NEW.device_id AND a.meter_key=NEW.meter_key
              AND (a.created_at_ms/86400000)=(NEW.created_at_ms/86400000))
            < pm.daily_cap
      ))
      AND (g.meter_key<>'reverse_geocoding_request' OR
        (s.plan IN ('pro','enterprise') AND s.c2c_enabled=1 AND s.c2c_consent=1))
  ) THEN RAISE(ABORT,'nrf_cloud_attempt_denied') END;
END;

CREATE TRIGGER nrf_cloud_attempt_insert AFTER INSERT ON nrf_cloud_usage_attempts
BEGIN
  UPDATE nrf_cloud_usage_grants
  SET used_total=used_total+1,
      used_day=CASE WHEN day_key=CAST(NEW.created_at_ms/86400000 AS INTEGER) THEN used_day+1 ELSE 1 END,
      day_key=CAST(NEW.created_at_ms/86400000 AS INTEGER),
    reserved_micro_usd=reserved_micro_usd
  WHERE grant_id=NEW.grant_id;
  INSERT INTO nrf_cloud_usage_daily(owner_id,day_ms,meter_key,attempted,reserved,estimated_micro_usd)
  VALUES(NEW.owner_id,(NEW.created_at_ms/86400000)*86400000,NEW.meter_key,1,1,NEW.estimated_micro_usd)
  ON CONFLICT(owner_id,day_ms,meter_key) DO UPDATE SET
    attempted=attempted+1,reserved=reserved+1,estimated_micro_usd=estimated_micro_usd+excluded.estimated_micro_usd;
END;

-- Unknown and timed-out outcomes stay reserved/uncertain until a provider-side
-- reconciliation confirms charges. Local response status alone never frees grant capacity.
CREATE TRIGGER nrf_cloud_attempt_status AFTER UPDATE OF status,actual_micro_usd ON nrf_cloud_usage_attempts
WHEN NEW.status<>OLD.status OR NEW.actual_micro_usd IS NOT OLD.actual_micro_usd
BEGIN
  UPDATE nrf_cloud_usage_daily SET
    reserved=reserved-CASE WHEN OLD.status IN ('reserved','dispatched') THEN 1 ELSE 0 END
             +CASE WHEN NEW.status IN ('reserved','dispatched') THEN 1 ELSE 0 END,
    succeeded=succeeded-CASE WHEN OLD.status='succeeded' THEN 1 ELSE 0 END
              +CASE WHEN NEW.status='succeeded' THEN 1 ELSE 0 END,
    failed=failed-CASE WHEN OLD.status='failed' THEN 1 ELSE 0 END
          +CASE WHEN NEW.status='failed' THEN 1 ELSE 0 END,
    uncertain=uncertain-CASE WHEN OLD.status='uncertain' THEN 1 ELSE 0 END
              +CASE WHEN NEW.status='uncertain' THEN 1 ELSE 0 END,
    settled=settled-CASE WHEN OLD.status='reconciled' THEN 1 ELSE 0 END
            +CASE WHEN NEW.status='reconciled' THEN 1 ELSE 0 END,
    actual_micro_usd=actual_micro_usd-COALESCE(OLD.actual_micro_usd,0)+COALESCE(NEW.actual_micro_usd,0)
  WHERE owner_id=NEW.owner_id AND day_ms=(NEW.created_at_ms/86400000)*86400000
    AND meter_key=NEW.meter_key;
  UPDATE nrf_cloud_usage_grants SET
    reserved_micro_usd=reserved_micro_usd-CASE WHEN NEW.status='reconciled' THEN NEW.estimated_micro_usd ELSE 0 END,
    uncertain_micro_usd=uncertain_micro_usd-CASE WHEN OLD.status='uncertain' THEN OLD.estimated_micro_usd ELSE 0 END
                        +CASE WHEN NEW.status='uncertain' THEN NEW.estimated_micro_usd ELSE 0 END,
    settled_micro_usd=settled_micro_usd-CASE WHEN OLD.status='reconciled' THEN COALESCE(OLD.actual_micro_usd,0) ELSE 0 END
                      +CASE WHEN NEW.status='reconciled' THEN COALESCE(NEW.actual_micro_usd,0) ELSE 0 END
  WHERE grant_id=NEW.grant_id;
END;
