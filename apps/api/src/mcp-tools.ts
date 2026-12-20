import { z } from 'zod';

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
  get_visited_places: range.extend({ cursor: z.string().max(512).optional() }),
  get_movement_statistics: envInput,
  get_data_quality: range,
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
  get_visited_places: 'precise',
  get_movement_statistics: 'read',
  get_data_quality: 'read',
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
    missing: missingSchema,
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
const date = (value: number | null | undefined) =>
  value == null ? null : new Date(value).toISOString();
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
const payloadData = (row: { payload_json: string }) => {
  try {
    return (JSON.parse(row.payload_json) as { data?: Record<string, unknown> }).data ?? {};
  } catch {
    return {};
  }
};
const period = (from: number | null, to: number | null) => ({ from: date(from), to: date(to) });
function point(row: { observed_at_ms: number | null; payload_json: string }) {
  const d = payloadData(row);
  return {
    observed_at: date(row.observed_at_ms),
    status: typeof d.status === 'string' ? d.status : 'unknown',
    lat: typeof d.lat === 'number' ? d.lat : null,
    lon: typeof d.lon === 'number' ? d.lon : null,
    altitude_m: typeof d.altitude_m === 'number' ? d.altitude_m : null,
    accuracy_m: typeof d.accuracy_m === 'number' ? d.accuracy_m : null,
    speed_mps: typeof d.speed_mps === 'number' ? d.speed_mps : null,
    source: typeof d.method === 'string' ? d.method : null,
    altitude_reference:
      d.altitude_datum === 'ellipsoid' || d.altitude_datum === 'orthometric'
        ? d.altitude_datum
        : 'unknown',
    altitude_accuracy_m: typeof d.altitude_accuracy_m === 'number' ? d.altitude_accuracy_m : null,
  };
}
function haversine(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
  const rad = Math.PI / 180,
    dLat = (b.lat - a.lat) * rad,
    dLon = (b.lon - a.lon) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 6371008.8 * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
}
type LocationPoint = ReturnType<typeof point>;
function accurateFix(p: LocationPoint, gnssOnly = false) {
  return (
    p.status === 'ok' &&
    p.lat !== null &&
    p.lon !== null &&
    p.accuracy_m !== null &&
    p.accuracy_m >= 0 &&
    p.accuracy_m <= (gnssOnly ? 30 : 100) &&
    (!gnssOnly || p.source === 'gnss')
  );
}
function movementSegments(points: LocationPoint[]) {
  const result: { a: LocationPoint; b: LocationPoint; seconds: number; distance: number }[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i];
    if (!accurateFix(a, true) || !accurateFix(b, true)) continue;
    const seconds = (Date.parse(b.observed_at ?? '') - Date.parse(a.observed_at ?? '')) / 1000;
    if (!(seconds > 0 && seconds <= 120)) continue;
    const distance = haversine({ lat: a.lat!, lon: a.lon! }, { lat: b.lat!, lon: b.lon! });
    if (distance / seconds > 100 || distance > 2000) continue;
    result.push({ a, b, seconds, distance });
  }
  return result;
}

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
  const id = args.device_id as string;
  if (!(await owned(db, ownerId, id))) throw Error('device_unavailable');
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
    if (to - from > 7 * 86400000) throw Error('range_exceeds_7_days');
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
    name === 'get_environment_summary' ||
    name === 'get_network_quality' ||
    name === 'get_power_summary' ||
    name === 'get_movement_statistics'
  ) {
    const b = args.bucket as 'hour' | 'day';
    if (name === 'get_movement_statistics') {
      const rows = await records(db, id, from, to, 'location', 10001);
      if (rows.results.length > 10000) throw Error('too_many_location_records_narrow_range');
      const locations = rows.results.map(point);
      const good = locations.filter((p) => accurateFix(p, true));
      const out = [] as {
        bucket_start: string;
        distance_m: number;
        moving_seconds: number;
        stopped_seconds: number;
        samples: number;
      }[];
      const map = new Map<number, { distance: number; moving: number; samples: number }>();
      for (const segment of movementSegments(locations)) {
        const t = Date.parse(segment.b.observed_at!);
        const size = b === 'day' ? 86400000 : 3600000;
        const key = Math.floor(t / size) * size;
        const v = map.get(key) ?? { distance: 0, moving: 0, samples: 0 };
        v.distance += segment.distance;
        if (segment.distance >= 20) v.moving += segment.seconds;
        v.samples++;
        map.set(key, v);
      }
      for (const [t, v] of [...map].sort(([a], [b]) => a - b))
        out.push({
          bucket_start: date(t)!,
          distance_m: v.distance,
          moving_seconds: v.moving,
          stopped_seconds: null as unknown as number,
          samples: v.samples,
        });
      return {
        device_id: id,
        period: period(from, to),
        data: out,
        method:
          'consecutive GNSS points, accuracy <=30m, interval <=120s, plausible speed and distance',
        missing:
          good.length < 2
            ? [{ field: 'movement', reason: 'insufficient_accurate_points' }]
            : [
                {
                  field: 'stopped_seconds',
                  reason: 'stationary intervals cannot be reliably inferred from sparse telemetry',
                },
              ],
      };
    }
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
    return {
      device_id: id,
      period: period(from, to),
      bucket: b,
      data: selected,
      ...(name === 'get_power_summary' ? { state_counts: stateCounts } : {}),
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
  if (
    name === 'get_trip_summary' ||
    name === 'get_elevation_profile' ||
    name === 'get_visited_places' ||
    name === 'get_data_quality'
  ) {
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
          points: sampled.map((p) => ({
            observed_at: p.observed_at,
            lat: p.lat,
            lon: p.lon,
            altitude_m: p.altitude_m,
            terrain_elevation_m: null,
            accuracy_m: p.accuracy_m,
            altitude_reference: p.altitude_reference,
            altitude_accuracy_m: p.altitude_accuracy_m,
          })),
          ascent_m: altitudeSegments > 0 ? up : null,
          descent_m: altitudeSegments > 0 ? down : null,
          terrain_source: null,
        },
        missing: [
          {
            field: 'terrain_elevation_m',
            reason: 'terrain elevation is not stored by the device or available in API data',
          },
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
    if (name === 'get_trip_summary') {
      let distance = 0,
        moving = 0,
        movingDistance = 0;
      const segments = movementSegments(pts);
      for (const segment of segments) {
        distance += segment.distance;
        if (segment.distance >= 20) {
          moving += segment.seconds;
          movingDistance += segment.distance;
        }
      }
      return {
        device_id: id,
        period: period(from, to),
        data: {
          distance_m: distance,
          moving_seconds: moving,
          stopped_seconds: null,
          average_speed_mps: moving ? movingDistance / moving : null,
          max_speed_mps: good.some((p) => p.speed_mps !== null)
            ? Math.max(...good.map((p) => p.speed_mps ?? 0))
            : null,
          valid_points: pts.filter((p) => accurateFix(p, true)).length,
          accepted_segments: segments.length,
          accuracy_filter_m: 30,
          method:
            'consecutive GNSS haversine; accuracy <=30m; interval <=120s; plausible speed and distance',
        },
        missing: [
          {
            field: 'stopped_seconds',
            reason: 'stationary intervals cannot be reliably inferred from sparse telemetry',
          },
          ...(segments.length === 0
            ? [{ field: 'trip_metrics', reason: 'no_consecutive_accurate_gnss_segments' }]
            : []),
        ],
      };
    }
    if (name === 'get_data_quality') {
      const total = pts.length,
        accuracy = pts.filter((p) => p.accuracy_m !== null).map((p) => p.accuracy_m!),
        delay = rows.results
          .map((r) => (r.observed_at_ms === null ? null : r.received_at_ms - r.observed_at_ms))
          .filter((v): v is number => v !== null);
      return {
        device_id: id,
        period: period(from, to),
        data: {
          location_records: total,
          valid_fixes: good.length,
          missing_fixes: pts.filter((p) => p.status !== 'ok').length,
          accuracy: {
            count: accuracy.length,
            average_m: accuracy.length
              ? accuracy.reduce((a, b) => a + b, 0) / accuracy.length
              : null,
            max_m: accuracy.length ? Math.max(...accuracy) : null,
          },
          ingest_delay_seconds: {
            count: delay.length,
            average: delay.length ? delay.reduce((a, b) => a + b, 0) / delay.length / 1000 : null,
          },
          duplicate_records: null,
          estimated_ratio: null,
        },
        missing: [
          ...(total ? [] : [{ field: 'location_quality', reason: 'no_location_records' }]),
          {
            field: 'duplicate_records',
            reason: 'deduplicated records are not retained as telemetry',
          },
          {
            field: 'estimated_ratio',
            reason:
              'recovered route segments are stored separately; no point-level spatial estimate count',
          },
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
