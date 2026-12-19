-- Keep power history rollups separate from existing health metrics. All inputs
-- are still immutable health records; null and absent values never become zero.
CREATE TRIGGER telemetry_power_rollup AFTER INSERT ON telemetry_records
WHEN NEW.observed_at_ms IS NOT NULL AND NEW.kind='health'
 AND json_type(NEW.payload_json,'$.data.power')='object'
BEGIN
  INSERT INTO hourly_rollup(device_id,kind,bucket_ms,metric,count,min,max,sum)
  SELECT NEW.device_id,'power',(NEW.observed_at_ms/3600000)*3600000,j.key,1,j.value,j.value,j.value
  FROM json_each(NEW.payload_json,'$.data.power') j
  WHERE j.type IN ('integer','real') AND j.key IN (
    'battery_current_ma','battery_temp_c','soc_pct','elapsed_battery_only_s',
    'battery_full_capacity_mah','charge_delta_estimated_mah','current_sample_count',
    'current_coverage_ratio','gnss_active_ms','gnss_blocked_ms'
  )
  ON CONFLICT(device_id,kind,bucket_ms,metric) DO UPDATE SET
    count=count+1,min=MIN(min,excluded.min),max=MAX(max,excluded.max),sum=sum+excluded.sum;
END;

INSERT INTO hourly_rollup(device_id,kind,bucket_ms,metric,count,min,max,sum)
SELECT r.device_id,'power',(r.observed_at_ms/3600000)*3600000,j.key,
       COUNT(*),MIN(j.value),MAX(j.value),SUM(j.value)
FROM telemetry_records r, json_each(r.payload_json,'$.data.power') j
WHERE r.kind='health' AND r.observed_at_ms IS NOT NULL
  AND json_type(r.payload_json,'$.data.power')='object'
  AND j.type IN ('integer','real') AND j.key IN (
    'battery_current_ma','battery_temp_c','soc_pct','elapsed_battery_only_s',
    'battery_full_capacity_mah','charge_delta_estimated_mah','current_sample_count',
    'current_coverage_ratio','gnss_active_ms','gnss_blocked_ms'
  )
GROUP BY r.device_id,(r.observed_at_ms/3600000)*3600000,j.key
ON CONFLICT(device_id,kind,bucket_ms,metric) DO NOTHING;
