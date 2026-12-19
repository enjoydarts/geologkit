CREATE INDEX latest_good_location ON telemetry_records(device_id,observed_at_ms DESC,record_id DESC) WHERE kind='location' AND observed_at_ms IS NOT NULL AND json_extract(payload_json,'$.data.status')='ok';
CREATE TABLE hourly_rollup (
  device_id TEXT NOT NULL REFERENCES devices(id), kind TEXT NOT NULL, bucket_ms INTEGER NOT NULL,
  metric TEXT NOT NULL, count INTEGER NOT NULL, min REAL NOT NULL, max REAL NOT NULL, sum REAL NOT NULL,
  PRIMARY KEY(device_id,kind,bucket_ms,metric)
);
-- Only newly inserted records update summaries. Duplicate retries never fire this trigger.
CREATE TRIGGER telemetry_rollup AFTER INSERT ON telemetry_records
WHEN NEW.observed_at_ms IS NOT NULL AND NEW.kind IN ('environment','health')
BEGIN
  INSERT INTO hourly_rollup(device_id,kind,bucket_ms,metric,count,min,max,sum)
  SELECT NEW.device_id,NEW.kind,(NEW.observed_at_ms/3600000)*3600000,j.key,1,j.value,j.value,j.value
  FROM json_each(NEW.payload_json,'$.data') j
  WHERE j.type IN ('integer','real') AND j.key IN ('temperature_c','humidity_pct','pressure_hpa','gas_resistance_ohm','battery_pct','battery_mv','rsrp_dbm','rsrq_db','snr_db')
  ON CONFLICT(device_id,kind,bucket_ms,metric) DO UPDATE SET
    count=count+1,min=MIN(min,excluded.min),max=MAX(max,excluded.max),sum=sum+excluded.sum;
END;
-- Backfill records that existed before this migration.
INSERT INTO hourly_rollup(device_id,kind,bucket_ms,metric,count,min,max,sum)
SELECT r.device_id,r.kind,(r.observed_at_ms/3600000)*3600000,j.key,COUNT(*),MIN(j.value),MAX(j.value),SUM(j.value)
FROM telemetry_records r, json_each(r.payload_json,'$.data') j
WHERE r.observed_at_ms IS NOT NULL AND r.kind IN ('environment','health')
AND j.type IN ('integer','real') AND j.key IN ('temperature_c','humidity_pct','pressure_hpa','gas_resistance_ohm','battery_pct','battery_mv','rsrp_dbm','rsrq_db','snr_db')
GROUP BY r.device_id,r.kind,(r.observed_at_ms/3600000)*3600000,j.key;
