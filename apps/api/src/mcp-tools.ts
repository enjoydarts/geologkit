import { z } from 'zod';
import { getDevicePowerEstimate } from './routes';
import { date, payloadData, point, accurateFix, movementSegments } from './mcp-location';
import { locationAggregate } from './mcp-location-rollup';
import { readTerrain } from './mcp-terrain';
import {
  deviceDiagnosticsSchema,
  deviceIncidentsSchema,
  getDeviceDiagnostics,
  getDeviceIncidents,
} from './device-diagnostics';
import { nrfCloudShadowSchema, getNrfCloudShadow } from './nrf-cloud-shadow';
import { compareDeviceRuns } from './device-comparison';
import { getLocationUsage, locationMethodKeys } from './location-usage';
import { CLOUD_METERS, getNrfCloudDailyUsage, getNrfCloudUsageOverview } from './cloud-usage';
import {
  getSimUsage,
  simUsageInputSchema,
  simUsageOutputSchema,
  type SoracomConfigEnv,
} from './soracom-usage';

type Db = D1Database;
type Range = { device_id: string; from: string; to: string };
const deviceId = z.string().min(1).max(128);
const iso = z
  .string()
  .datetime({ offset: true })
  .refine((v) => v.endsWith('Z'), 'UTC required');
const range = z.strictObject({ device_id: deviceId, from: iso, to: iso }).superRefine((v, ctx) => {
  const a = Date.parse(v.from),
    b = Date.parse(v.to);
  if (!(a < b)) ctx.addIssue({ code: 'custom', message: 'from must precede to', path: ['to'] });
  if (b - a > 366 * 86400000)
    ctx.addIssue({ code: 'custom', message: 'range exceeds 366 days', path: ['to'] });
});
const bucket = z.enum(['hour', 'day']).default('hour');
const boundedLimit = z.number().int().min(1).max(1000).default(100);
const historyBase = range.extend({ cursor: z.string().max(512).optional(), limit: boundedLimit });
const diagnosticsInput = range
  .extend({ limit: boundedLimit })
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= 7 * 86400000, 'range exceeds 7 days');
const locationUsageInput = range.refine(
  (v) => Date.parse(v.to) - Date.parse(v.from) <= 31 * 86400000,
  'range exceeds 31 days',
);
const ownerDailyUsageInput = z
  .strictObject({
    from: iso,
    to: iso,
    meter: z.enum(CLOUD_METERS).optional(),
    cursor: z.string().max(2048).optional(),
    limit: z.number().int().min(1).max(1000).default(500),
  })
  .superRefine((v, ctx) => {
    if (Date.parse(v.from) >= Date.parse(v.to))
      ctx.addIssue({ code: 'custom', message: 'from must precede to', path: ['to'] });
    if (Date.parse(v.to) - Date.parse(v.from) > 366 * 86400000)
      ctx.addIssue({ code: 'custom', message: 'range exceeds 366 days', path: ['to'] });
  });
const comparisonInput = z
  .strictObject({
    device_id: deviceId,
    run_ids: z.array(z.string().trim().min(1).max(128)).min(2).max(8),
  })
  .refine((v) => new Set(v.run_ids).size === v.run_ids.length, 'duplicate run IDs');
const locationCloudSchema = z.object({
  success_rate_pct: z.number().nullable(),
  attempted: z.number(),
  succeeded: z.number(),
  uncertain: z.number(),
  failed: z.number(),
  pending: z.number(),
  reconciled: z.number(),
});
const comparisonOutput = z.object({
  device_id: z.string(),
  source: z.literal('geologkit_d1'),
  matched_conditions_verified: z.literal(false),
  missing_run_ids: z.array(z.string()),
  comparisons: z.array(
    z.object({
      test_run_id: z.string(),
      profile_id: z.string(),
      observation_from_ms: z.number().nullable(),
      observation_to_ms: z.number().nullable(),
      health_records: z.number(),
      gnss_fix_rate: z.number().nullable(),
      gnss_fix_sample_count: z.number(),
      ttff_ms_median: z.number().nullable(),
      ttff_ms_p95: z.number().nullable(),
      ttff_sample_count: z.number(),
      battery_current_ma_avg: z.number().nullable(),
      battery_current_sample_count: z.number(),
      pmic_estimated_current_ma_avg: z.number().nullable(),
      pmic_sampling_windows: z.number(),
      pmic_sampling_samples: z.number(),
      pmic_sampling_covered_ms: z.number(),
      pmic_sampling_window_ms: z.number(),
      pmic_slow_sample_count: z.number(),
      battery_discharge_mah_estimate: z.number().nullable(),
      battery_discharge_seconds: z.number(),
      battery_discharge_windows: z.number(),
      current_coverage_avg: z.number().nullable(),
      soc_start_pct: z.number().nullable(),
      soc_end_pct: z.number().nullable(),
      agnss_enabled: z.boolean().nullable(),
      pgps_enabled: z.boolean().nullable(),
      pgps_cache_ready_observed: z.boolean().nullable(),
      sim_usage_complete_day_count: z.number(),
      sim_usage_complete_day_bytes: z.number().nullable(),
      accepted_count: z.number(),
      duplicate_count: z.number(),
      attach_ms_median: z.number().nullable(),
      attach_sample_count: z.number(),
    }),
  ),
});
const envInput = range.extend({ bucket });
const profileInput = range.extend({ max_points: z.number().int().min(2).max(1000).default(200) });
const deviceSchema = z.object({
  device_id: z.string(),
  name: z.string(),
  last_observed_at: z.string().nullable(),
});
const locationPoint = z.object({
  observed_at: z.string().nullable(),
  status: z.string(),
  lat: z.number().nullable(),
  lon: z.number().nullable(),
  altitude_m: z.number().nullable(),
  accuracy_m: z.number().nullable(),
  speed_mps: z.number().nullable(),
  source: z.string().nullable(),
  altitude_reference: z.enum(['ellipsoid', 'orthometric', 'unknown']),
  altitude_accuracy_m: z.number().nullable(),
});
const metric = z.object({
  count: z.number().int().nonnegative(),
  min: z.number().nullable(),
  max: z.number().nullable(),
  average: z.number().nullable(),
  unit: z.string(),
});
const bucketRecord = z.object({ bucket_start: z.string(), metrics: z.record(z.string(), metric) });
const missingSchema = z.array(z.object({ field: z.string(), reason: z.string() }));
const envelopeSchema = (data: z.ZodType) =>
  z.object({
    device_id: z.string(),
    period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
    data,
    missing: missingSchema,
  });
const timeAndPoint = z.object({
  observed_at: z.string().nullable(),
  status: z.string(),
  lat: z.number().nullable(),
  lon: z.number().nullable(),
  altitude_m: z.number().nullable(),
  accuracy_m: z.number().nullable(),
  speed_mps: z.number().nullable(),
  ttff_ms: z.number().nonnegative().nullable(),
  source: z.string().nullable(),
  altitude_reference: z.enum(['ellipsoid', 'orthometric', 'unknown']),
  altitude_accuracy_m: z.number().nullable(),
});

export const mcpToolSchemas = {
  list_devices: z.strictObject({ cursor: z.string().max(512).optional(), limit: boundedLimit }),
  get_device_status: z.strictObject({ device_id: deviceId }),
  get_latest_location: z.strictObject({ device_id: deviceId }),
  get_location_history: historyBase,
  get_trip_summary: range,
  get_elevation_profile: profileInput,
  get_environment_summary: envInput,
  get_network_quality: envInput,
  get_power_summary: envInput,
  get_battery_estimate: z.strictObject({ device_id: deviceId }),
  get_visited_places: range.extend({ cursor: z.string().max(512).optional() }),
  get_movement_statistics: envInput,
  get_data_quality: range,
  get_sim_usage: simUsageInputSchema,
  get_device_diagnostics: diagnosticsInput,
  get_device_incidents: diagnosticsInput,
  get_nrf_cloud_device_status: z.strictObject({ device_id: deviceId }),
  compare_device_firmware_metrics: comparisonInput,
  get_location_usage: locationUsageInput,
  get_nrf_cloud_usage: z.strictObject({}),
  get_nrf_cloud_daily_usage: ownerDailyUsageInput,
} as const;
export type McpToolName = keyof typeof mcpToolSchemas;
export const mcpToolScopes: Record<McpToolName, 'read' | 'precise'> = {
  list_devices: 'read',
  get_device_status: 'read',
  get_latest_location: 'precise',
  get_location_history: 'precise',
  get_trip_summary: 'read',
  get_elevation_profile: 'precise',
  get_environment_summary: 'read',
  get_network_quality: 'read',
  get_power_summary: 'read',
  get_battery_estimate: 'read',
  get_visited_places: 'precise',
  get_movement_statistics: 'read',
  get_data_quality: 'read',
  get_sim_usage: 'read',
  get_device_diagnostics: 'read',
  get_device_incidents: 'read',
  get_nrf_cloud_device_status: 'read',
  compare_device_firmware_metrics: 'read',
  get_location_usage: 'read',
  get_nrf_cloud_usage: 'read',
  get_nrf_cloud_daily_usage: 'read',
};
export const mcpToolOutputSchemas: Record<McpToolName, z.ZodType> = {
  list_devices: z.object({ devices: z.array(deviceSchema), next_cursor: z.string().nullable() }),
  get_device_status: envelopeSchema(
    z.object({
      last_location_at: z.string().nullable(),
      location_status: z.string().nullable(),
      location_accuracy_m: z.number().nullable(),
      location_source: z.string().nullable(),
      battery_pct: z.number().nullable(),
      power_source: z.string().nullable(),
      charging_state: z.string().nullable(),
      network: z.object({
        rsrp_dbm: z.number().nullable(),
        rsrq_db: z.number().nullable(),
        snr_db: z.number().nullable(),
      }),
      last_environment_at: z.string().nullable(),
      freshness_seconds: z.number().nullable(),
    }),
  ),
  get_latest_location: envelopeSchema(timeAndPoint.nullable()),
  get_location_history: z.object({
    device_id: z.string(),
    period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
    data: z.array(timeAndPoint),
    next_cursor: z.string().nullable(),
    has_more: z.boolean(),
    missing: missingSchema,
  }),
  get_trip_summary: envelopeSchema(
    z.object({
      distance_m: z.number(),
      moving_seconds: z.number(),
      stopped_seconds: z.number().nullable(),
      average_speed_mps: z.number().nullable(),
      max_speed_mps: z.number().nullable(),
      valid_points: z.number(),
      accepted_segments: z.number(),
      accuracy_filter_m: z.number(),
      method: z.string(),
    }),
  ),
  get_elevation_profile: envelopeSchema(
    z.object({
      points: z.array(
        z.object({
          observed_at: z.string().nullable(),
          lat: z.number(),
          lon: z.number(),
          altitude_m: z.number().nullable(),
          terrain_elevation_m: z.number().nullable(),
          accuracy_m: z.number().nullable(),
          altitude_reference: z.enum(['ellipsoid', 'orthometric', 'unknown']),
          altitude_accuracy_m: z.number().nullable(),
        }),
      ),
      ascent_m: z.number().nullable(),
      descent_m: z.number().nullable(),
      terrain_source: z.string().nullable(),
    }),
  ),
  get_environment_summary: z.object({
    device_id: z.string(),
    period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
    bucket: z.enum(['hour', 'day']),
    data: z.array(bucketRecord),
    missing: missingSchema,
  }),
  get_network_quality: z.object({
    device_id: z.string(),
    period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
    bucket: z.enum(['hour', 'day']),
    data: z.array(bucketRecord),
    missing: missingSchema,
  }),
  get_power_summary: z.object({
    device_id: z.string(),
    period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
    bucket: z.enum(['hour', 'day']),
    data: z.array(bucketRecord),
    state_counts: z.record(z.string(), z.number().int().nonnegative()),
    pmic_sampling: z.array(
      z.object({
        bucket_start: z.string(),
        windows: z.number().int().nonnegative(),
        samples: z.number().int().nonnegative(),
        covered_ms: z.number().int().nonnegative(),
        window_ms: z.number().int().nonnegative(),
        estimated_current_ma: z.number().nullable(),
        truncated: z.boolean(),
      }),
    ),
    pmic_sampling_assignment: z.literal('health_record_observation_time'),
    missing: missingSchema,
  }),
  get_battery_estimate: z.object({
    device_id: z.string(),
    as_of_ms: z.number(),
    current: z
      .object({
        soc_pct: z.number().nullable(),
        power_source: z.string(),
        charging_state: z.string(),
        fresh: z.boolean(),
        observed_at_ms: z.number().nullable(),
      })
      .nullable(),
    estimate: z.object({
      remaining_hours: z.number().nullable(),
      range_low_hours: z.number().nullable(),
      range_high_hours: z.number().nullable(),
      discharge_pct_per_hour: z.number().nullable(),
      reserve_soc_pct: z.number(),
      method: z.string(),
      quality: z.string(),
      reason_codes: z.array(z.string()),
      window: z.object({
        from_ms: z.number().nullable(),
        to_ms: z.number().nullable(),
        duration_s: z.number().nullable(),
        sample_count: z.number(),
        coverage_ratio: z.number().nullable(),
        mode: z.string().nullable(),
      }),
      movement_breakdown: z.array(
        z.object({
          state: z.enum(['moving', 'stationary']),
          sample_count: z.number(),
          duration_s: z.number(),
          soc_drop_pct: z.number().nullable(),
          discharge_pct_per_hour: z.number().nullable(),
          eligible_intervals: z.number(),
        }),
      ),
      movement_unclassified_sample_count: z.number(),
    }),
  }),
  get_visited_places: z.object({
    device_id: z.string(),
    period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
    data: z.array(
      z.object({
        latitude: z.number(),
        longitude: z.number(),
        first_at: z.string().nullable(),
        last_at: z.string().nullable(),
        duration_seconds: z.number(),
        samples: z.number(),
        accuracy_m: z.number(),
        quality: z.literal('estimated'),
      }),
    ),
    next_cursor: z.string().nullable(),
    missing: missingSchema,
  }),
  get_movement_statistics: z.object({
    device_id: z.string(),
    period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
    data: z.array(
      z.object({
        bucket_start: z.string(),
        distance_m: z.number(),
        moving_seconds: z.number(),
        stopped_seconds: z.number().nullable(),
        samples: z.number(),
      }),
    ),
    method: z.string(),
    missing: missingSchema,
  }),
  get_data_quality: envelopeSchema(
    z.object({
      location_records: z.number(),
      valid_fixes: z.number(),
      missing_fixes: z.number(),
      accuracy: z.object({
        count: z.number(),
        average_m: z.number().nullable(),
        max_m: z.number().nullable(),
      }),
      ingest_delay_seconds: z.object({ count: z.number(), average: z.number().nullable() }),
      duplicate_records: z.number().nullable(),
      estimated_ratio: z.number().nullable(),
    }),
  ),
  get_sim_usage: simUsageOutputSchema,
  get_device_diagnostics: deviceDiagnosticsSchema,
  get_device_incidents: deviceIncidentsSchema,
  get_nrf_cloud_device_status: nrfCloudShadowSchema,
  compare_device_firmware_metrics: comparisonOutput,
  get_location_usage: z.object({
    device_id: z.string(),
    from: z.number().int(),
    to: z.number().int(),
    methods: z.array(
      z.object({
        key: z.enum(locationMethodKeys),
        records: z.number(),
        successful: z.number(),
        accuracy_count: z.number(),
        average_accuracy_m: z.number().nullable(),
      }),
    ),
    daily: z.array(
      z.object({ day_ms: z.number(), key: z.enum(locationMethodKeys), successful: z.number() }),
    ),
    cloud: z.object({ groundfix: locationCloudSchema, agnss_pgnss: locationCloudSchema }),
  }),
  get_nrf_cloud_usage: z.object({
    plan: z.object({
      plan: z.enum(['free', 'pro', 'enterprise', 'unknown']),
      period_start_ms: z.number().nullable(),
      period_end_ms: z.number().nullable(),
      budget_usd: z.number(),
      active_device_count: z.number(),
    }),
    status: z.object({
      blocked_reason: z.string().nullable(),
      usage_known: z.boolean(),
      estimate_known: z.boolean(),
    }),
    estimate: z.object({
      estimated_usd: z.number().nullable(),
      minimum_usd: z.number().nullable(),
      reserved_usd: z.number().nullable(),
      uncertain_usd: z.number().nullable(),
      remaining_usd: z.number().nullable(),
      actual_usd: z.number().nullable(),
      forecast_usd: z.number().nullable(),
    }),
    meters: z.array(
      z.object({
        key: z.string(),
        rate_usd: z.number(),
        attempted: z.number(),
        succeeded: z.number(),
        success_rate_pct: z.number().nullable(),
        failed: z.number(),
        uncertain: z.number(),
        reserved: z.number(),
        settled: z.number(),
        cap: z.number(),
        day_cap: z.number(),
      }),
    ),
    analytics: z.object({
      cap_forecasts: z.array(
        z.object({
          meter_key: z.string(),
          current_count: z.number(),
          monthly_cap: z.number(),
          average_daily_usage: z.number().nullable(),
          estimated_exhaustion_at_ms: z.number().nullable(),
        }),
      ),
      spikes: z.array(
        z.object({
          meter_key: z.string(),
          window_start_ms: z.number(),
          window_end_ms: z.number(),
          count: z.number(),
          threshold_count: z.number(),
          baseline_count: z.number(),
          ratio: z.number().nullable(),
        }),
      ),
    }),
    alerts: z.array(z.string()),
    rates_confirmed: z.boolean(),
    updated_at_ms: z.number().nullable(),
    enforcement: z.string(),
  }),
  get_nrf_cloud_daily_usage: z.object({
    requested_from: z.number(),
    requested_to: z.number(),
    bucket_from_ms: z.number(),
    bucket_to_ms: z.number(),
    ok: z.literal(true),
    records: z.array(
      z.object({
        day_ms: z.number(),
        meter_key: z.string(),
        attempted: z.number(),
        succeeded: z.number(),
        failed: z.number(),
        uncertain: z.number(),
        estimated_usd: z.number(),
      }),
    ),
    next_cursor: z.string().nullable(),
  }),
};

const units: Record<string, string> = {
  temperature_c: '°C',
  humidity_pct: '%',
  pressure_hpa: 'hPa',
  gas_resistance_ohm: 'Ω',
  rsrp_dbm: 'dBm',
  rsrq_db: 'dB',
  snr_db: 'dB',
  battery_pct: '%',
  battery_mv: 'mV',
  soc_pct: '%',
  battery_current_ma: 'mA',
  battery_temp_c: '°C',
  elapsed_battery_only_s: 's',
  charge_delta_estimated_mah: 'mAh',
  current_coverage_ratio: 'ratio',
};
const epoch = (value: string) => Date.parse(value);
const decodeCursor = (
  cursor: string | undefined,
  binding: string,
): { time: number; id: string } | null => {
  if (!cursor) return null;
  try {
    const value = JSON.parse(atob(cursor)) as { time?: unknown; id?: unknown; binding?: unknown };
    if (
      Number.isSafeInteger(value.time) &&
      typeof value.id === 'string' &&
      value.binding === binding
    )
      return { time: value.time as number, id: value.id };
    throw new Error('invalid_cursor');
  } catch {
    throw new Error('invalid_cursor');
  }
};
const encodeCursor = (time: number, id: string, binding: string) =>
  btoa(JSON.stringify({ time, id, binding }));
async function owned(db: Db, owner: string, id: string): Promise<boolean> {
  return Boolean(
    await db
      .prepare('SELECT 1 AS ok FROM devices WHERE id=? AND owner_id=? AND revoked_at_ms IS NULL')
      .bind(id, owner)
      .first(),
  );
}
async function records(db: Db, id: string, from: number, to: number, kind: string, limit: number) {
  return db
    .prepare(
      'SELECT record_id,observed_at_ms,received_at_ms,time_quality,payload_json FROM telemetry_records WHERE device_id=? AND kind=? AND observed_at_ms>=? AND observed_at_ms<? ORDER BY observed_at_ms,record_id LIMIT ?',
    )
    .bind(id, kind, from, to, limit)
    .all<{
      record_id: string;
      observed_at_ms: number | null;
      received_at_ms: number;
      time_quality: string;
      payload_json: string;
    }>();
}
const period = (from: number | null, to: number | null) => ({ from: date(from), to: date(to) });

async function aggregated(
  db: Db,
  id: string,
  kind: string,
  from: number,
  to: number,
  bucket: 'hour' | 'day',
) {
  const size = bucket === 'day' ? 86400000 : 3600000;
  if (bucket === 'hour' && to - from > 31 * 86400000)
    throw new Error('hourly_range_exceeds_31_days');
  const firstFull = Math.ceil(from / size) * size,
    lastFull = Math.floor(to / size) * size;
  const summaries = new Map<
    number,
    Map<string, { count: number; min: number; max: number; sum: number }>
  >();
  const add = (t: number, key: string, value: number) => {
    const b = Math.floor(t / size) * size;
    const row = summaries.get(b) ?? new Map();
    const old = row.get(key);
    row.set(
      key,
      old
        ? {
            count: old.count + 1,
            min: Math.min(old.min, value),
            max: Math.max(old.max, value),
            sum: old.sum + value,
          }
        : { count: 1, min: value, max: value, sum: value },
    );
    summaries.set(b, row);
  };
  if (lastFull > firstFull) {
    const rows = await db
      .prepare(
        'SELECT (bucket_ms / ?)*? AS t,metric,SUM(count) AS count,MIN(min) AS min,MAX(max) AS max,SUM(sum) AS sum FROM hourly_rollup WHERE device_id=? AND kind=? AND bucket_ms>=? AND bucket_ms<? GROUP BY (bucket_ms / ?),metric ORDER BY t LIMIT 9001',
      )
      .bind(size, size, id, kind, firstFull, lastFull, size)
      .all<{ t: number; metric: string; count: number; min: number; max: number; sum: number }>();
    if (rows.results.length > 9000) throw Error('aggregate_limit_narrow_range');
    for (const r of rows.results) {
      const row = summaries.get(r.t) ?? new Map();
      row.set(r.metric, { count: r.count, min: r.min, max: r.max, sum: r.sum });
      summaries.set(r.t, row);
    }
  }
  const edgeRanges: [number, number][] =
    lastFull <= firstFull
      ? [[from, to]]
      : [
          [from, Math.min(to, firstFull)],
          [Math.max(from, lastFull), to],
        ];
  for (const [a, b] of edgeRanges) {
    if (b <= a) continue;
    const rows = await db
      .prepare(
        'SELECT observed_at_ms,payload_json FROM telemetry_records WHERE device_id=? AND kind=? AND observed_at_ms>=? AND observed_at_ms<? ORDER BY observed_at_ms LIMIT 4000',
      )
      .bind(id, kind === 'power' ? 'health' : kind, a, b)
      .all<{ observed_at_ms: number; payload_json: string }>();
    if (rows.results.length >= 4000) throw new Error('too_many_edge_records_narrow_range');
    for (const r of rows.results) {
      const d = payloadData(r);
      const data =
        kind === 'power'
          ? d.power && typeof d.power === 'object'
            ? (d.power as Record<string, unknown>)
            : {}
          : d;
      for (const [k, v] of Object.entries(data))
        if (typeof v === 'number' && Number.isFinite(v) && units[k]) add(r.observed_at_ms, k, v);
    }
  }
  return [...summaries.entries()]
    .sort(([a], [b]) => a - b)
    .map(([t, values]) => ({
      bucket_start: date(t)!,
      metrics: Object.fromEntries(
        [...values.entries()].map(([key, v]) => [
          key,
          {
            count: v.count,
            min: v.min,
            max: v.max,
            average: v.sum / v.count,
            unit: units[key] ?? 'unknown',
          },
        ]),
      ),
    }));
}

export async function executeMcpTool(
  db: Db,
  ownerId: string,
  name: McpToolName,
  input: unknown,
  terrainBucket?: R2Bucket,
  soracomEnv: SoracomConfigEnv = {},
): Promise<unknown> {
  const args = mcpToolSchemas[name].parse(input) as Record<string, unknown>;
  if (name === 'list_devices') {
    const limit = args.limit as number,
      cursor = decodeCursor(
        args.cursor as string | undefined,
        JSON.stringify([ownerId, 'devices']),
      );
    const rows = await db
      .prepare(
        'SELECT d.id,d.name,(SELECT observed_at_ms FROM telemetry_records WHERE device_id=d.id AND observed_at_ms IS NOT NULL ORDER BY observed_at_ms DESC LIMIT 1) AS last_ms FROM devices d WHERE d.owner_id=? AND d.revoked_at_ms IS NULL AND (? IS NULL OR d.id>?) ORDER BY d.id LIMIT ?',
      )
      .bind(ownerId, cursor?.id ?? null, cursor?.id ?? null, limit + 1)
      .all<{ id: string; name: string; last_ms: number | null }>();
    const page = rows.results.slice(0, limit),
      last = page.at(-1);
    return {
      devices: page.map((r) => ({
        device_id: r.id,
        name: r.name,
        last_observed_at: date(r.last_ms),
      })),
      next_cursor:
        rows.results.length > limit && last
          ? encodeCursor(0, last.id, JSON.stringify([ownerId, 'devices']))
          : null,
    };
  }
  if (name === 'get_nrf_cloud_usage') {
    const overview = await getNrfCloudUsageOverview(db, ownerId);
    // Deliberately omit organization/project references and internal policy/rate card versions.
    return {
      plan: {
        plan: overview.plan.plan,
        period_start_ms: overview.plan.period_start_ms,
        period_end_ms: overview.plan.period_end_ms,
        budget_usd: overview.plan.budget_usd,
        active_device_count: overview.plan.active_device_count,
      },
      status: overview.status,
      estimate: overview.estimate,
      meters: overview.meters,
      analytics: overview.analytics,
      alerts: overview.alerts,
      rates_confirmed: overview.rates_confirmed,
      updated_at_ms: overview.updated_at_ms,
      enforcement: overview.enforcement,
    };
  }
  if (name === 'get_nrf_cloud_daily_usage') {
    const from = Date.parse(args.from as string);
    const to = Date.parse(args.to as string);
    const result = await getNrfCloudDailyUsage(
      db,
      ownerId,
      from,
      to,
      args.meter as string | undefined,
      args.cursor as string | undefined,
      args.limit as number,
    );
    if (!result.ok) throw Error(result.code);
    return {
      requested_from: from,
      requested_to: to,
      bucket_from_ms: Math.floor(from / 86400000) * 86400000,
      bucket_to_ms: Math.ceil(to / 86400000) * 86400000,
      ...result,
    };
  }
  const id = args.device_id as string;
  if (!(await owned(db, ownerId, id))) throw Error('device_unavailable');
  if (name === 'get_battery_estimate') {
    const now = Date.now();
    return {
      device_id: id,
      ...(await getDevicePowerEstimate(db, id, now - 12 * 3600000, now, now)),
    };
  }
  if (name === 'get_nrf_cloud_device_status') return getNrfCloudShadow(db, ownerId, id);
  if (name === 'get_location_usage')
    return {
      device_id: id,
      ...(await getLocationUsage(db, ownerId, id, {
        from: Date.parse(args.from as string),
        to: Date.parse(args.to as string),
      })),
    };
  if (name === 'compare_device_firmware_metrics') {
    const runIds = args.run_ids as string[];
    const comparisons = await compareDeviceRuns(db, ownerId, id, runIds, 5000);
    return comparisonOutput.parse({
      device_id: id,
      source: 'geologkit_d1',
      matched_conditions_verified: false,
      missing_run_ids: runIds.filter((run) => !comparisons.some((row) => row.test_run_id === run)),
      comparisons,
    });
  }
  if (name === 'get_device_diagnostics' || name === 'get_device_incidents') {
    const interval = {
      from: Date.parse(args.from as string),
      to: Date.parse(args.to as string),
      limit: args.limit as number,
    };
    return name === 'get_device_diagnostics'
      ? getDeviceDiagnostics(db, ownerId, id, interval)
      : getDeviceIncidents(db, ownerId, id, interval);
  }
  if (name === 'get_sim_usage')
    return getSimUsage(
      db,
      ownerId,
      id,
      args.month as string | undefined,
      args.include_daily as boolean,
      soracomEnv,
    );
  if (name === 'get_latest_location') {
    const loc = await db
      .prepare(
        "SELECT observed_at_ms,payload_json FROM telemetry_records WHERE device_id=? AND kind='location' AND observed_at_ms IS NOT NULL AND json_extract(payload_json,'$.data.status')='ok' ORDER BY observed_at_ms DESC,record_id DESC LIMIT 1",
      )
      .bind(id)
      .first<{ observed_at_ms: number; payload_json: string }>();
    return {
      device_id: id,
      period: period(loc?.observed_at_ms ?? null, loc?.observed_at_ms ?? null),
      data: loc ? point(loc) : null,
      missing: loc ? [] : [{ field: 'location', reason: 'no_valid_location_record' }],
    };
  }
  if (name === 'get_device_status') {
    const [loc, health, env, net] = await Promise.all([
      db
        .prepare(
          "SELECT observed_at_ms,payload_json FROM telemetry_records WHERE device_id=? AND kind='location' AND observed_at_ms IS NOT NULL ORDER BY observed_at_ms DESC,record_id DESC LIMIT 1",
        )
        .bind(id)
        .first<{ observed_at_ms: number; payload_json: string }>(),
      db
        .prepare(
          "SELECT observed_at_ms,payload_json FROM telemetry_records WHERE device_id=? AND kind='health' AND observed_at_ms IS NOT NULL ORDER BY observed_at_ms DESC,record_id DESC LIMIT 1",
        )
        .bind(id)
        .first<{ observed_at_ms: number; payload_json: string }>(),
      db
        .prepare(
          "SELECT observed_at_ms,payload_json FROM telemetry_records WHERE device_id=? AND kind='environment' AND observed_at_ms IS NOT NULL ORDER BY observed_at_ms DESC,record_id DESC LIMIT 1",
        )
        .bind(id)
        .first<{ observed_at_ms: number; payload_json: string }>(),
      db
        .prepare(
          "SELECT observed_at_ms,payload_json FROM telemetry_records WHERE device_id=? AND kind='health' AND observed_at_ms IS NOT NULL ORDER BY observed_at_ms DESC,record_id DESC LIMIT 1",
        )
        .bind(id)
        .first<{ observed_at_ms: number; payload_json: string }>(),
    ]);
    const l = loc ? point(loc) : null,
      hd = health ? payloadData(health) : {},
      nd = net ? payloadData(net) : {},
      ed = env ? payloadData(env) : {};
    const power =
      hd.power && typeof hd.power === 'object' ? (hd.power as Record<string, unknown>) : {};
    return {
      device_id: id,
      period: period(health?.observed_at_ms ?? null, health?.observed_at_ms ?? null),
      data: {
        last_location_at: date(loc?.observed_at_ms),
        location_status: l?.status ?? null,
        location_accuracy_m: l?.accuracy_m ?? null,
        location_source: l?.source ?? null,
        battery_pct: power.soc_pct ?? hd.battery_pct ?? null,
        power_source: power.power_source ?? null,
        charging_state: power.charging_state ?? null,
        network: {
          rsrp_dbm: hd.rsrp_dbm ?? null,
          rsrq_db: hd.rsrq_db ?? null,
          snr_db: hd.snr_db ?? null,
        },
        last_environment_at: date(env?.observed_at_ms),
        freshness_seconds: health
          ? Math.max(0, Math.floor((Date.now() - health.observed_at_ms) / 1000))
          : null,
      },
      missing: [
        ...(!loc ? [{ field: 'location', reason: 'no_location_record' }] : []),
        ...(power.soc_pct == null && hd.battery_pct == null
          ? [{ field: 'battery_pct', reason: 'not_reported' }]
          : []),
        ...(!Object.keys(nd).length ? [{ field: 'network_quality', reason: 'not_reported' }] : []),
        ...(!Object.keys(ed).length ? [{ field: 'environment', reason: 'not_reported' }] : []),
      ],
    };
  }
  if (name === 'get_location_history') {
    const from = epoch(args.from as string),
      to = epoch(args.to as string),
      limit = args.limit as number,
      binding = JSON.stringify([ownerId, id, from, to]),
      cursor = decodeCursor(args.cursor as string | undefined, binding);
    if (to - from > 30 * 86400000) throw Error('range_exceeds_30_days');
    const rows = await db
      .prepare(
        "SELECT record_id,observed_at_ms,payload_json FROM telemetry_records WHERE device_id=? AND kind='location' AND observed_at_ms>=? AND observed_at_ms<? AND (? IS NULL OR (observed_at_ms,record_id)>(?,?)) ORDER BY observed_at_ms,record_id LIMIT ?",
      )
      .bind(id, from, to, cursor?.time ?? null, cursor?.time ?? 0, cursor?.id ?? '', limit + 1)
      .all<{ record_id: string; observed_at_ms: number | null; payload_json: string }>();
    const page = rows.results.slice(0, limit),
      last = page.at(-1);
    return {
      device_id: id,
      period: period(from, to),
      data: page.map(point),
      next_cursor:
        rows.results.length > limit && last
          ? encodeCursor(last.observed_at_ms ?? 0, last.record_id, binding)
          : null,
      has_more: rows.results.length > limit,
      missing: page.length ? [] : [{ field: 'locations', reason: 'no_records_in_range' }],
    };
  }
  const from = epoch(args.from as string),
    to = epoch(args.to as string);
  if (
    name === 'get_trip_summary' ||
    name === 'get_movement_statistics' ||
    name === 'get_data_quality'
  ) {
    return locationAggregate(db, id, from, to, name, args.bucket as 'hour' | 'day' | undefined);
  }
  if (
    name === 'get_environment_summary' ||
    name === 'get_network_quality' ||
    name === 'get_power_summary'
  ) {
    const b = args.bucket as 'hour' | 'day';
    const kind =
      name === 'get_power_summary'
        ? 'power'
        : name === 'get_environment_summary'
          ? 'environment'
          : 'health';
    let all = await aggregated(db, id, kind, from, to, b);
    if (name === 'get_power_summary') {
      const legacy = await aggregated(db, id, 'health', from, to, b);
      const byBucket = new Map(all.map((row) => [row.bucket_start, row.metrics]));
      for (const row of legacy) {
        const metrics = byBucket.get(row.bucket_start) ?? {};
        for (const [key, value] of Object.entries(row.metrics)) {
          if (key !== 'battery_pct' && key !== 'battery_mv') continue;
          const prior = metrics[key];
          metrics[key] = prior
            ? {
                count: prior.count + value.count,
                min: Math.min(prior.min ?? value.min!, value.min!),
                max: Math.max(prior.max ?? value.max!, value.max!),
                average:
                  ((prior.average ?? 0) * prior.count + (value.average ?? 0) * value.count) /
                  (prior.count + value.count),
                unit: value.unit,
              }
            : value;
        }
        byBucket.set(row.bucket_start, metrics);
      }
      all = [...byBucket.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([bucket_start, metrics]) => ({ bucket_start, metrics }));
    }
    const allowed =
      name === 'get_environment_summary'
        ? ['temperature_c', 'humidity_pct', 'pressure_hpa', 'gas_resistance_ohm']
        : name === 'get_network_quality'
          ? ['rsrp_dbm', 'rsrq_db', 'snr_db', 'session_failures_total', 'attach_ms']
          : [
              'soc_pct',
              'battery_pct',
              'battery_mv',
              'battery_current_ma',
              'battery_temp_c',
              'elapsed_battery_only_s',
              'charge_delta_estimated_mah',
              'current_coverage_ratio',
            ];
    const selected = all
      .map((r) => ({
        ...r,
        metrics: Object.fromEntries(
          Object.entries(r.metrics).filter(([key]) => allowed.includes(key)),
        ),
      }))
      .filter((r) => Object.keys(r.metrics).length);
    const present = new Set(selected.flatMap((r) => Object.keys(r.metrics)));
    const stateCounts: Record<string, number> = {};
    if (name === 'get_power_summary') {
      const states = await db
        .prepare(
          "SELECT 'charging_state:' || state AS state,COUNT(*) AS count FROM (SELECT COALESCE(json_extract(payload_json,'$.data.power.charging_state'),CASE WHEN json_extract(payload_json,'$.data.charging')=1 THEN 'charging' WHEN json_extract(payload_json,'$.data.charging')=0 THEN 'not_charging' END) AS state FROM telemetry_records WHERE device_id=? AND kind='health' AND observed_at_ms>=? AND observed_at_ms<?) WHERE state IS NOT NULL GROUP BY state UNION ALL SELECT 'power_source:' || state AS state,COUNT(*) AS count FROM (SELECT json_extract(payload_json,'$.data.power.power_source') AS state FROM telemetry_records WHERE device_id=? AND kind='health' AND observed_at_ms>=? AND observed_at_ms<?) WHERE state IS NOT NULL GROUP BY state",
        )
        .bind(id, from, to, id, from, to)
        .all<{ state: string | null; count: number }>();
      for (const row of states.results) if (row.state) stateCounts[row.state] = row.count;
    }
    let pmicSampling: Array<{
      bucket_start: string;
      windows: number;
      samples: number;
      covered_ms: number;
      window_ms: number;
      estimated_current_ma: number | null;
      truncated: boolean;
    }> = [];
    if (name === 'get_power_summary') {
      const size = b === 'hour' ? 3600000 : 86400000;
      const rows = await db
        .prepare(
          "SELECT observed_at_ms,json_extract(payload_json,'$.data.power.pmic_sampling.window_ms') AS window_ms,json_extract(payload_json,'$.data.power.pmic_sampling.covered_ms') AS covered_ms,json_extract(payload_json,'$.data.power.pmic_sampling.sample_count') AS sample_count,json_extract(payload_json,'$.data.power.pmic_sampling.estimated_current_ma') AS estimated_current_ma FROM telemetry_records WHERE device_id=? AND kind='health' AND observed_at_ms>=? AND observed_at_ms<? AND json_extract(payload_json,'$.data.power.pmic_sampling.method')='battery_trapezoidal_v1' ORDER BY observed_at_ms LIMIT 10001",
        )
        .bind(id, from, to)
        .all<{
          observed_at_ms: number;
          window_ms: number;
          covered_ms: number;
          sample_count: number;
          estimated_current_ma: number | null;
        }>();
      const buckets = new Map<
        number,
        { windows: number; samples: number; covered: number; window: number; weighted: number }
      >();
      for (const row of rows.results.slice(0, 10000)) {
        const t = Math.floor(row.observed_at_ms / size) * size;
        const item = buckets.get(t) ?? {
          windows: 0,
          samples: 0,
          covered: 0,
          window: 0,
          weighted: 0,
        };
        item.windows++;
        item.samples += row.sample_count;
        item.covered += row.covered_ms;
        item.window += row.window_ms;
        if (row.covered_ms > 0 && row.estimated_current_ma !== null)
          item.weighted += row.estimated_current_ma * row.covered_ms;
        buckets.set(t, item);
      }
      pmicSampling = [...buckets.entries()]
        .sort(([a], [b]) => a - b)
        .map(([t, item]) => ({
          bucket_start: new Date(t).toISOString(),
          windows: item.windows,
          samples: item.samples,
          covered_ms: item.covered,
          window_ms: item.window,
          estimated_current_ma: item.covered ? item.weighted / item.covered : null,
          truncated: rows.results.length > 10000,
        }));
    }
    return {
      device_id: id,
      period: period(from, to),
      bucket: b,
      data: selected,
      ...(name === 'get_power_summary' ? { state_counts: stateCounts } : {}),
      ...(name === 'get_power_summary' ? { pmic_sampling: pmicSampling } : {}),
      ...(name === 'get_power_summary'
        ? { pmic_sampling_assignment: 'health_record_observation_time' as const }
        : {}),
      missing: [
        ...allowed
          .filter((key) => !present.has(key))
          .map((key) => ({ field: key, reason: 'not_reported_in_range' })),
        ...(name === 'get_network_quality'
          ? [
              {
                field: 'transmission_success_rate',
                reason: 'successful and failed upload totals are not both stored',
              },
            ]
          : []),
        ...(name === 'get_power_summary' &&
        !Object.keys(stateCounts).some((key) => key.startsWith('charging_state:'))
          ? [{ field: 'charging_state', reason: 'not_reported_in_range' }]
          : []),
        ...(name === 'get_power_summary' &&
        !Object.keys(stateCounts).some((key) => key.startsWith('power_source:'))
          ? [{ field: 'power_source', reason: 'not_reported_in_range' }]
          : []),
      ],
    };
  }
  if (name === 'get_elevation_profile' || name === 'get_visited_places') {
    const max = name === 'get_elevation_profile' ? (args.max_points as number) : 10000;
    const rows = await records(
      db,
      id,
      from,
      to,
      'location',
      name === 'get_elevation_profile' ? 10001 : max + 1,
    );
    if (rows.results.length > 10000) throw new Error('too_many_location_records_narrow_range');
    if (rows.results.length > max && name !== 'get_elevation_profile')
      throw new Error('result_exceeds_safe_limit_narrow_range');
    const pts = rows.results.map(point),
      good = pts.filter(
        (p) =>
          p.status === 'ok' &&
          p.lat !== null &&
          p.lon !== null &&
          p.accuracy_m !== null &&
          p.accuracy_m <= 100,
      );
    if (name === 'get_elevation_profile') {
      const sampled =
        good.length <= max
          ? good
          : good
              .filter(
                (_, i) =>
                  i === 0 || i === good.length - 1 || i % Math.ceil(good.length / (max - 1)) === 0,
              )
              .slice(0, max);
      const terrain = await readTerrain(
        terrainBucket,
        sampled.map((p) => ({ lat: p.lat!, lon: p.lon! })),
      );
      let up = 0,
        down = 0,
        altitudeSegments = 0;
      for (const { a, b } of movementSegments(pts)) {
        if (
          a.altitude_m === null ||
          b.altitude_m === null ||
          a.altitude_reference === 'unknown' ||
          a.altitude_reference !== b.altitude_reference ||
          a.altitude_accuracy_m === null ||
          b.altitude_accuracy_m === null ||
          a.altitude_accuracy_m > 30 ||
          b.altitude_accuracy_m > 30
        )
          continue;
        const delta = b.altitude_m - a.altitude_m;
        if (Math.abs(delta) > 100) continue;
        altitudeSegments++;
        if (Math.abs(delta) <= Math.hypot(a.altitude_accuracy_m, b.altitude_accuracy_m)) continue;
        if (delta > 0) up += delta;
        else down -= delta;
      }
      return {
        device_id: id,
        period: period(from, to),
        data: {
          points: sampled.map((p, index) => ({
            observed_at: p.observed_at,
            lat: p.lat,
            lon: p.lon,
            altitude_m: p.altitude_m,
            terrain_elevation_m: terrain.elevations_m[index] ?? null,
            accuracy_m: p.accuracy_m,
            altitude_reference: p.altitude_reference,
            altitude_accuracy_m: p.altitude_accuracy_m,
          })),
          ascent_m: altitudeSegments > 0 ? up : null,
          descent_m: altitudeSegments > 0 ? down : null,
          terrain_source: terrain.terrain_source,
        },
        missing: [
          ...(terrain.missing_count || !sampled.length
            ? [
                {
                  field: 'terrain_elevation_m',
                  reason: terrain.tile_limit_reached
                    ? 'terrain_tile_limit_narrow_range'
                    : 'public_terrain_tile_not_cached_or_no_data',
                },
              ]
            : []),
          ...(altitudeSegments > 0
            ? []
            : [
                {
                  field: 'ascent_descent',
                  reason:
                    'requires consecutive GNSS altitude measurements with matching known datum and <=30m accuracy',
                },
              ]),
        ],
      };
    }
    const places = [] as {
      latitude: number;
      longitude: number;
      first_at: string | null;
      last_at: string | null;
      duration_seconds: number;
      samples: number;
      accuracy_m: number;
    }[];
    let group: (typeof places)[number] | null = null;
    for (const p of pts) {
      if (!accurateFix(p)) {
        group = null;
        continue;
      }
      const t = Date.parse(p.observed_at ?? '');
      if (!Number.isFinite(t)) continue;
      const latitude = Math.round(p.lat! * 1000) / 1000,
        longitude = Math.round(p.lon! * 1000) / 1000;
      if (
        !group ||
        group.latitude !== latitude ||
        group.longitude !== longitude ||
        t - Date.parse(group.last_at ?? '') > 300000
      ) {
        group = {
          latitude,
          longitude,
          first_at: p.observed_at,
          last_at: p.observed_at,
          duration_seconds: 0,
          samples: 1,
          accuracy_m: p.accuracy_m!,
        };
        places.push(group);
      } else {
        group.last_at = p.observed_at;
        group.samples++;
        group.duration_seconds = Math.max(0, (t - Date.parse(group.first_at ?? '')) / 1000);
        group.accuracy_m = Math.max(group.accuracy_m, p.accuracy_m!);
      }
    }
    const visits = places.filter((place) => place.samples >= 2 && place.duration_seconds >= 300);
    const binding = JSON.stringify([ownerId, id, from, to]);
    const cursor = decodeCursor(args.cursor as string | undefined, binding);
    const remaining = visits.filter((p) => !cursor || (p.first_at ?? '') > cursor.id);
    const page = remaining
      .slice(0, 100)
      .map((place) => ({ ...place, quality: 'estimated' as const }));
    return {
      device_id: id,
      period: period(from, to),
      data: page,
      next_cursor:
        remaining.length > page.length && page.length
          ? encodeCursor(0, page.at(-1)!.first_at ?? '', binding)
          : null,
      missing: visits.length
        ? []
        : [
            {
              field: 'visited_places',
              reason: good.length
                ? 'no_dwell_of_5_minutes_with_two_or_more_samples'
                : 'no_sufficiently_accurate_locations',
            },
          ],
    };
  }
  return null;
}
