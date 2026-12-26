export const locationMethodKeys = [
  'gnss',
  'wifi',
  'scell',
  'mcell',
  'cell_unknown',
  'groundfix_unknown',
  'other',
] as const;
export type LocationMethodKey = (typeof locationMethodKeys)[number];
type Range = { from: number; to: number };
type MethodTotal = {
  key: LocationMethodKey;
  records: number;
  successful: number;
  accuracy_count: number;
  average_accuracy_m: number | null;
};
type CloudTotal = {
  attempted: number;
  succeeded: number;
  uncertain: number;
  failed: number;
  pending: number;
  reconciled: number;
};
const zeroCloud = () => ({
  success_rate_pct: null,
  attempted: 0,
  succeeded: 0,
  uncertain: 0,
  failed: 0,
  pending: 0,
  reconciled: 0,
});

const methodCase = `CASE
  WHEN json_extract(payload_json,'$.data.method')='gnss' THEN 'gnss'
  WHEN json_extract(payload_json,'$.data.status')='ok'
    AND json_extract(payload_json,'$.data.method') IN ('groundfix','cell','wifi')
    AND json_extract(payload_json,'$.data.fulfilled_with') IN ('wifi','scell','mcell')
    THEN json_extract(payload_json,'$.data.fulfilled_with')
  WHEN json_extract(payload_json,'$.data.method')='wifi' THEN 'wifi'
  WHEN json_extract(payload_json,'$.data.method')='cell' THEN 'cell_unknown'
  WHEN json_extract(payload_json,'$.data.method')='groundfix' THEN 'groundfix_unknown'
  ELSE 'other' END`;

export async function getLocationUsage(
  db: D1Database,
  ownerId: string,
  deviceId: string,
  range: Range,
) {
  const grouped = await db
    .prepare(
      `SELECT ${methodCase} AS key,COUNT(*) AS records,
        SUM(CASE WHEN json_extract(payload_json,'$.data.status')='ok' THEN 1 ELSE 0 END) AS successful,
        SUM(CASE WHEN json_extract(payload_json,'$.data.status')='ok'
          AND json_type(payload_json,'$.data.accuracy_m') IN ('integer','real')
          AND json_extract(payload_json,'$.data.accuracy_m')>=0 THEN 1 ELSE 0 END) AS accuracy_count,
        AVG(CASE WHEN json_extract(payload_json,'$.data.status')='ok'
          AND json_type(payload_json,'$.data.accuracy_m') IN ('integer','real')
          AND json_extract(payload_json,'$.data.accuracy_m')>=0
          THEN json_extract(payload_json,'$.data.accuracy_m') END) AS average_accuracy_m
       FROM telemetry_records
       WHERE device_id=? AND kind='location' AND observed_at_ms>=? AND observed_at_ms<?
       GROUP BY key`,
    )
    .bind(deviceId, range.from, range.to)
    .all<{
      key: LocationMethodKey;
      records: number;
      successful: number;
      accuracy_count: number;
      average_accuracy_m: number | null;
    }>();
  const byMethod = new Map(grouped.results.map((row) => [row.key, row]));
  const methods: MethodTotal[] = locationMethodKeys.map((key) => {
    const row = byMethod.get(key);
    return {
      key,
      records: row?.records ?? 0,
      successful: row?.successful ?? 0,
      accuracy_count: row?.accuracy_count ?? 0,
      average_accuracy_m: row?.average_accuracy_m ?? null,
    };
  });

  const dailyRows = await db
    .prepare(
      `SELECT (observed_at_ms/86400000)*86400000 AS day_ms,${methodCase} AS key,
        COUNT(*) AS successful
       FROM telemetry_records
       WHERE device_id=? AND kind='location' AND observed_at_ms>=? AND observed_at_ms<?
        AND json_extract(payload_json,'$.data.status')='ok'
       GROUP BY day_ms,key ORDER BY day_ms,key`,
    )
    .bind(deviceId, range.from, range.to)
    .all<{ day_ms: number; key: LocationMethodKey; successful: number }>();

  const cloudRows = await db
    .prepare(
      `SELECT meter_key,COUNT(*) AS attempted,
        SUM(CASE WHEN status='succeeded' THEN 1 ELSE 0 END) AS succeeded,
        SUM(CASE WHEN status='uncertain' THEN 1 ELSE 0 END) AS uncertain,
        SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status IN ('reserved','dispatched') THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status='reconciled' THEN 1 ELSE 0 END) AS reconciled
       FROM nrf_cloud_usage_attempts
       WHERE owner_id=? AND device_id=? AND created_at_ms>=? AND created_at_ms<?
        AND meter_key IN ('wifi_cell_request','agnss_pgnss_request')
       GROUP BY meter_key`,
    )
    .bind(ownerId, deviceId, range.from, range.to)
    .all<{ meter_key: string } & CloudTotal>();
  const byMeter = new Map(cloudRows.results.map((row) => [row.meter_key, row]));
  const cloudValue = (meter: string) => {
    const row = byMeter.get(meter);
    return row
      ? {
          attempted: row.attempted,
          success_rate_pct: row.attempted > 0 ? (row.succeeded / row.attempted) * 100 : null,
          succeeded: row.succeeded,
          uncertain: row.uncertain,
          failed: row.failed,
          pending: row.pending,
          reconciled: row.reconciled,
        }
      : zeroCloud();
  };
  return {
    from: range.from,
    to: range.to,
    methods,
    daily: dailyRows.results,
    cloud: {
      groundfix: cloudValue('wifi_cell_request'),
      agnss_pgnss: cloudValue('agnss_pgnss_request'),
    },
  };
}
