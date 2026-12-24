import { z } from 'zod';
import { payloadData, point } from './mcp-location';

export const diagnosticsRangeSchema = z
  .strictObject({
    from: z.number().int().nonnegative().safe(),
    to: z.number().int().positive().safe(),
    limit: z.number().int().min(1).max(1000).default(500),
  })
  .refine(({ from, to }) => to > from && to - from <= 7 * 86400000);

type DiagnosticRange = z.infer<typeof diagnosticsRangeSchema>;
type Row = {
  observed_at_ms: number;
  received_at_ms: number;
  boot_id: string;
  payload_json: string;
};
const sampleSchema = z.object({
  count: z.number().int().nonnegative(),
  truncated: z.boolean(),
  first_observed_at_ms: z.number().nullable(),
  last_observed_at_ms: z.number().nullable(),
  first_received_at_ms: z.number().nullable(),
  last_received_at_ms: z.number().nullable(),
});
const incidentSchema = z.object({
  kind: z.enum([
    'boot_transition',
    'low_battery_observed',
    'queue_backlog_increased',
    'config_version_changed',
    'queue_drops_increased',
  ]),
  observed_at_ms: z.number(),
  received_at_ms: z.number(),
  value: z.number().nullable(),
  previous_value: z.number().nullable(),
});
const metricSchema = z.object({
  count: z.number().int().nonnegative(),
  average: z.number().nullable(),
});
export const deviceDiagnosticsSchema = z.object({
  schema_version: z.literal(1),
  device_id: z.string(),
  source: z.literal('geologkit_d1'),
  period: diagnosticsRangeSchema,
  firmware_version: z.string().nullable(),
  samples: z.object({ health: sampleSchema, location: sampleSchema, uploads: sampleSchema }),
  latest_health: z
    .object({
      observed_at_ms: z.number(),
      received_at_ms: z.number(),
      boot_id: z.string(),
      requested_mode: z.string().nullable(),
      effective_mode: z.string().nullable(),
      mode_reason: z.string().nullable(),
      config_version: z.number().nullable(),
      policy_version: z.number().nullable(),
      cellular_profile_id: z.string().nullable(),
      test_run_id: z.string().nullable(),
      gps_interval_s: z.number().nullable(),
      env_interval_s: z.number().nullable(),
      upload_interval_s: z.number().nullable(),
      battery_pct: z.number().nullable(),
      power_source: z.string().nullable(),
      charging_state: z.string().nullable(),
      queue_pending: z.number().nullable(),
      queue_dropped_total: z.number().nullable(),
      session_failures_total: z.number().nullable(),
      attach_ms: z.number().nullable(),
      pgps_cache_ready: z.boolean().nullable(),
    })
    .nullable(),
  freshness: z.object({
    status: z.enum(['unknown', 'within_expected_window', 'observed_gap']),
    receipt_age_s: z.number().nullable(),
    expected_window_s: z.number().nullable(),
  }),
  gnss: z.object({
    records: z.number(),
    gnss_attempts: z.number(),
    fix_rate: z.number().nullable(),
    successful_fixes: z.number(),
    timeout_count: z.number(),
    ttff_samples: z.number(),
    ttff_median_ms: z.number().nullable(),
    ttff_p95_ms: z.number().nullable(),
  }),
  power: z.object({
    battery_current_ma: metricSchema,
    pmic_sampling: z.object({
      windows: z.number().int().nonnegative(),
      samples: z.number().int().nonnegative(),
      covered_ms: z.number().int().nonnegative(),
      window_ms: z.number().int().nonnegative(),
      estimated_current_ma: z.number().nullable(),
    }),
    battery_only_samples: z.number(),
    usb_samples: z.number(),
  }),
  uploads: z.object({
    accepted_records: z.number(),
    duplicate_records: z.number(),
    acknowledged_batches: z.number(),
  }),
  cloud_requests: z.array(
    z.object({
      meter_key: z.string(),
      attempted: z.number(),
      succeeded: z.number(),
      failed: z.number(),
      uncertain: z.number(),
      pending: z.number(),
      reconciled: z.number(),
      first_attempt_ms: z.number(),
      last_attempt_ms: z.number(),
      estimated_usd: z.number(),
      reconciled_usd: z.number().nullable(),
    }),
  ),
  incidents: z.array(incidentSchema),
  missing: z.array(z.string()),
});
export const deviceIncidentsSchema = deviceDiagnosticsSchema
  .pick({
    schema_version: true,
    device_id: true,
    source: true,
    period: true,
    incidents: true,
    missing: true,
  })
  .extend({ samples: z.object({ health: sampleSchema }) });
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
function sample(rows: { observed_at_ms: number | null; received_at_ms: number }[], limit: number) {
  const page = rows.slice(0, limit);
  return {
    count: page.length,
    truncated: rows.length > limit,
    first_observed_at_ms: page.at(-1)?.observed_at_ms ?? null,
    last_observed_at_ms: page[0]?.observed_at_ms ?? null,
    first_received_at_ms: page.length ? Math.min(...page.map((r) => r.received_at_ms)) : null,
    last_received_at_ms: page.length ? Math.max(...page.map((r) => r.received_at_ms)) : null,
  };
}

function deriveIncidents(healthData: { row: Row; data: Record<string, unknown> }[]) {
  const incidents: z.infer<typeof incidentSchema>[] = [];
  function batteryLevel(data: Record<string, unknown>) {
    const power = obj(data.power);
    return power.soc_quality === 'measured' || power.soc_quality === 'estimated'
      ? (num(power.soc_pct) ?? num(data.battery_pct))
      : num(data.battery_pct);
  }
  for (let i = healthData.length - 1; i >= 0; i--) {
    const current = healthData[i]!,
      previous = healthData[i + 1];
    const p = obj(current.data.power);
    const value = batteryLevel(current.data);
    const prior = previous ? batteryLevel(previous.data) : null;
    const base = {
      observed_at_ms: current.row.observed_at_ms,
      received_at_ms: current.row.received_at_ms,
    };
    if (previous && previous.row.boot_id !== current.row.boot_id)
      incidents.push({ ...base, kind: 'boot_transition', value: null, previous_value: null });
    const configVersion = num(p.config_version);
    const priorVersion = num(obj(previous?.data.power).config_version);
    if (configVersion !== null && priorVersion !== null && configVersion !== priorVersion)
      incidents.push({
        ...base,
        kind: 'config_version_changed',
        value: configVersion,
        previous_value: priorVersion,
      });
    if (
      value !== null &&
      value <= 15 &&
      (prior === null || prior > 15) &&
      p.power_source === 'battery'
    )
      incidents.push({ ...base, kind: 'low_battery_observed', value, previous_value: prior });
    const queue = num(current.data.queue_pending),
      previousQueue = num(previous?.data.queue_pending);
    const drops = num(current.data.queue_dropped_total),
      previousDrops = num(previous?.data.queue_dropped_total);
    if (
      previous &&
      previous.row.boot_id === current.row.boot_id &&
      drops !== null &&
      previousDrops !== null &&
      drops > previousDrops
    )
      incidents.push({
        ...base,
        kind: 'queue_drops_increased',
        value: drops,
        previous_value: previousDrops,
      });
    if (
      previous &&
      previous.row.boot_id === current.row.boot_id &&
      queue !== null &&
      previousQueue !== null &&
      queue > previousQueue
    )
      incidents.push({
        ...base,
        kind: 'queue_backlog_increased',
        value: queue,
        previous_value: previousQueue,
      });
  }
  return incidents.reverse();
}

export async function getDeviceDiagnostics(
  db: D1Database,
  ownerId: string,
  id: string,
  input: DiagnosticRange,
) {
  const range = diagnosticsRangeSchema.parse(input);
  const device = await db
    .prepare(
      'SELECT firmware_version FROM devices WHERE id=? AND owner_id=? AND revoked_at_ms IS NULL',
    )
    .bind(id, ownerId)
    .first<{ firmware_version: string | null }>();
  if (!device) throw Error('device_unavailable');
  const records = (kind: 'health' | 'location') =>
    db
      .prepare(
        'SELECT observed_at_ms,received_at_ms,boot_id,payload_json FROM telemetry_records WHERE device_id=? AND kind=? AND observed_at_ms>=? AND observed_at_ms<? ORDER BY observed_at_ms DESC,record_id DESC LIMIT ?',
      )
      .bind(id, kind, range.from, range.to, range.limit + 1)
      .all<Row>();
  const [healthRows, locationRows, receiptRows, attemptRows] = await Promise.all([
    records('health'),
    records('location'),
    db
      .prepare(
        'SELECT NULL AS observed_at_ms,received_at_ms,accepted_count,duplicate_count FROM upload_receipts WHERE device_id=? AND received_at_ms>=? AND received_at_ms<? ORDER BY received_at_ms DESC,id DESC LIMIT ?',
      )
      .bind(id, range.from, range.to, range.limit + 1)
      .all<{
        observed_at_ms: null;
        received_at_ms: number;
        accepted_count: number;
        duplicate_count: number;
      }>(),
    db
      .prepare(
        "SELECT meter_key,COUNT(*) AS attempted,SUM(status='succeeded') AS succeeded,SUM(status='failed') AS failed,SUM(status='uncertain') AS uncertain,SUM(status IN ('reserved','dispatched')) AS pending,SUM(status='reconciled') AS reconciled,MIN(created_at_ms) AS first_attempt_ms,MAX(created_at_ms) AS last_attempt_ms,SUM(estimated_micro_usd)/1000000.0 AS estimated_usd,SUM(CASE WHEN status='reconciled' THEN actual_micro_usd END)/1000000.0 AS reconciled_usd FROM nrf_cloud_usage_attempts WHERE owner_id=? AND device_id=? AND created_at_ms>=? AND created_at_ms<? GROUP BY meter_key",
      )
      .bind(ownerId, id, range.from, range.to)
      .all<z.infer<typeof deviceDiagnosticsSchema>['cloud_requests'][number]>(),
  ]);
  const health = healthRows.results.slice(0, range.limit);
  const locations = locationRows.results.slice(0, range.limit).map(point);
  const gnss = locations.filter((p) => p.source === 'gnss');
  const fixes = gnss.filter((p) => p.status === 'ok').length;
  const uploads = receiptRows.results.slice(0, range.limit);
  const latest = health[0];
  const latestData = latest ? payloadData(latest) : {};
  let latestEnvelope: Record<string, unknown> = {};
  if (latest) {
    try {
      latestEnvelope = obj(JSON.parse(latest.payload_json));
    } catch {
      /* legacy invalid payload */
    }
  }
  const power = obj(latestData.power);
  const pgps = obj(obj(latestData.gnss_assistance).pgps);
  const now = Date.now();
  const cadence = num(power.upload_interval_s);
  const mode = str(power.effective_mode);
  const recentQuery = range.to >= now - 60_000 && range.to <= now + 60_000;
  const receiptAge =
    latest && recentQuery
      ? Math.max(0, (now - Math.max(...health.map((r) => r.received_at_ms))) / 1000)
      : null;
  const expectedWindow =
    cadence !== null &&
    cadence > 0 &&
    mode !== null &&
    !['unknown', 'critical_reserve', 'low_power'].includes(mode)
      ? Math.max(900, Math.min(7200, 2 * cadence + (num(power.env_interval_s) ?? 0)))
      : null;
  const freshness = {
    status:
      receiptAge === null || expectedWindow === null
        ? 'unknown'
        : receiptAge > expectedWindow
          ? 'observed_gap'
          : 'within_expected_window',
    receipt_age_s: receiptAge,
    expected_window_s: expectedWindow,
  };
  const ttff = locations
    .flatMap((p) => (p.ttff_ms === null ? [] : [p.ttff_ms]))
    .sort((a, b) => a - b);
  const percentile = (p: number) => (ttff.length ? ttff[Math.ceil(p * ttff.length) - 1]! : null);
  const healthData = health.map((r) => ({ row: r, data: payloadData(r) }));
  const batterySamples = healthData.filter(
    ({ data }) =>
      obj(data.power).power_source === 'battery' &&
      obj(data.power).charging_state === 'not_charging',
  );
  const currents = batterySamples.flatMap(({ data }) => {
    const power = obj(data.power);
    if (power.pmic_sampling) return [];
    const v = num(power.battery_current_ma);
    return v === null ? [] : [v];
  });
  const pmicWindows = batterySamples.flatMap(({ data }) => {
    const sample = obj(obj(data.power).pmic_sampling);
    if (sample.method !== 'battery_trapezoidal_v1') return [];
    const covered = num(sample.covered_ms) ?? 0;
    const estimate = num(sample.estimated_current_ma);
    return [
      {
        samples: num(sample.sample_count) ?? 0,
        covered,
        window: num(sample.window_ms) ?? 0,
        estimate: covered > 0 ? estimate : null,
      },
    ];
  });
  const incidents = deriveIncidents(healthData);
  const samples = {
    health: sample(healthRows.results, range.limit),
    location: sample(locationRows.results, range.limit),
    uploads: sample(receiptRows.results, range.limit),
  };
  const missing = [
    ...(health.length ? [] : ['health_unavailable']),
    ...(locations.length ? [] : ['location_unavailable']),
    ...(uploads.length ? [] : ['upload_receipts_unavailable']),
    ...(currents.length ? [] : ['battery_current_unavailable']),
    ...(ttff.length ? [] : ['gnss_ttff_unavailable']),
    ...(Object.values(samples).some((s) => s.truncated) ? ['sample_limit_reached'] : []),
    ...(incidents.length > range.limit ? ['incident_limit_reached'] : []),
    'reset_reason_unavailable',
    'provider_invoice_usage_not_attributed_to_device',
    'archived_telemetry_not_scanned',
  ];
  return deviceDiagnosticsSchema.parse({
    schema_version: 1,
    device_id: id,
    source: 'geologkit_d1',
    period: range,
    firmware_version: device.firmware_version,
    samples,
    latest_health: latest
      ? {
          observed_at_ms: latest.observed_at_ms,
          received_at_ms: latest.received_at_ms,
          boot_id: latest.boot_id,
          requested_mode: str(power.requested_mode),
          effective_mode: str(power.effective_mode),
          mode_reason: str(power.mode_reason),
          config_version: num(power.config_version),
          policy_version: num(power.policy_version),
          cellular_profile_id:
            str(latestEnvelope.cellular_profile_id) ?? str(latestData.cellular_profile_id),
          test_run_id: str(latestEnvelope.test_run_id) ?? str(latestData.test_run_id),
          gps_interval_s: num(power.gps_interval_s),
          env_interval_s: num(power.env_interval_s),
          upload_interval_s: num(power.upload_interval_s),
          battery_pct: num(power.soc_pct) ?? num(latestData.battery_pct),
          power_source: str(power.power_source),
          charging_state: str(power.charging_state),
          queue_pending: num(latestData.queue_pending),
          queue_dropped_total: num(latestData.queue_dropped_total),
          session_failures_total: num(latestData.session_failures_total),
          attach_ms: num(latestData.attach_ms),
          pgps_cache_ready: typeof pgps.cache_ready === 'boolean' ? pgps.cache_ready : null,
        }
      : null,
    freshness,
    gnss: {
      records: locations.length,
      gnss_attempts: gnss.length,
      fix_rate: gnss.length ? fixes / gnss.length : null,
      successful_fixes: fixes,
      timeout_count: locations.filter((p) => p.status === 'timeout').length,
      ttff_samples: ttff.length,
      ttff_median_ms:
        ttff.length % 2
          ? percentile(0.5)
          : ttff.length
            ? (ttff[ttff.length / 2 - 1]! + ttff[ttff.length / 2]!) / 2
            : null,
      ttff_p95_ms: percentile(0.95),
    },
    power: {
      battery_current_ma: {
        count: currents.length,
        average: currents.length ? currents.reduce((a, b) => a + b, 0) / currents.length : null,
      },
      pmic_sampling: {
        windows: pmicWindows.length,
        samples: pmicWindows.reduce((sum, item) => sum + item.samples, 0),
        covered_ms: pmicWindows.reduce((sum, item) => sum + item.covered, 0),
        window_ms: pmicWindows.reduce((sum, item) => sum + item.window, 0),
        estimated_current_ma: (() => {
          const weighted = pmicWindows.filter((item) => item.estimate !== null && item.covered > 0);
          const covered = weighted.reduce((sum, item) => sum + item.covered, 0);
          return covered
            ? weighted.reduce((sum, item) => sum + item.estimate! * item.covered, 0) / covered
            : null;
        })(),
      },
      battery_only_samples: batterySamples.length,
      usb_samples: healthData.filter(({ data }) => obj(data.power).power_source === 'usb').length,
    },
    uploads: {
      acknowledged_batches: uploads.length,
      accepted_records: uploads.reduce((a, r) => a + r.accepted_count, 0),
      duplicate_records: uploads.reduce((a, r) => a + r.duplicate_count, 0),
    },
    cloud_requests: attemptRows.results,
    incidents: incidents.slice(0, range.limit),
    missing,
  });
}
export async function getDeviceIncidents(
  db: D1Database,
  ownerId: string,
  id: string,
  range: DiagnosticRange,
) {
  const interval = diagnosticsRangeSchema.parse(range);
  const device = await db
    .prepare('SELECT id FROM devices WHERE id=? AND owner_id=? AND revoked_at_ms IS NULL')
    .bind(id, ownerId)
    .first();
  if (!device) throw Error('device_unavailable');
  const rows = await db
    .prepare(
      "SELECT observed_at_ms,received_at_ms,boot_id,payload_json FROM telemetry_records WHERE device_id=? AND kind='health' AND observed_at_ms>=? AND observed_at_ms<? ORDER BY observed_at_ms DESC,record_id DESC LIMIT ?",
    )
    .bind(id, interval.from, interval.to, interval.limit + 1)
    .all<Row>();
  const health = rows.results
    .slice(0, interval.limit)
    .map((row) => ({ row, data: payloadData(row) }));
  const incidents = deriveIncidents(health);
  return deviceIncidentsSchema.parse({
    schema_version: 1,
    source: 'geologkit_d1',
    device_id: id,
    period: interval,
    samples: { health: sample(rows.results, interval.limit) },
    incidents: incidents.slice(0, interval.limit),
    missing: [
      ...(!health.length ? ['health_unavailable'] : []),
      ...(rows.results.length > interval.limit ? ['sample_limit_reached'] : []),
      ...(incidents.length > interval.limit ? ['incident_limit_reached'] : []),
      'reset_reason_unavailable',
      'archived_telemetry_not_scanned',
    ],
  });
}
