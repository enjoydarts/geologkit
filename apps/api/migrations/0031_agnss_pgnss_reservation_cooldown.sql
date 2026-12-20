-- Apply the ground-fix cooldown only to Wi-Fi/cell ground-fix requests.
-- A-GNSS/P-GPS still consume the same durable, finite per-meter grant and daily quota.
DROP TRIGGER nrf_cloud_attempt_validate;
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
      AND (NEW.meter_key<>'wifi_cell_request' OR NOT EXISTS (SELECT 1 FROM nrf_cloud_usage_attempts prev
        WHERE prev.device_id=NEW.device_id AND prev.meter_key=NEW.meter_key
          AND prev.request_id<>NEW.request_id
          AND prev.created_at_ms>NEW.created_at_ms-g.fallback_cooldown_s*1000))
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
