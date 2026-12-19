import { Hono } from 'hono';
import { z } from 'zod';
import { exportSchema, encodeExport } from './export';
import { digest } from './digest';

type Bindings = { DB: D1Database; EXPORTS?: R2Bucket; MOTION_TELEMETRY_ENABLED?: string };
type Variables = { ownerId: string; deviceId?: string };
type Context = import('hono').Context<{ Bindings: Bindings; Variables: Variables }>;
const ownerRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>();
const deviceConfigRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>();
const day = 86400000;
const defaults = {
  mode: 'normal_moving',
  gps_interval_s: 30,
  env_interval_s: 60,
  upload_interval_s: 300,
  fallback_cooldown_s: 900,
  daily_fallback_budget: 40,
  monthly_fallback_budget: 1200,
};
const configSchema = z
  .strictObject({
    mode: z.enum(['normal_moving', 'stationary', 'high_accuracy', 'low_power', 'usb_power']),
    gps_interval_s: z.number().int().min(5).max(86400),
    env_interval_s: z.number().int().min(5).max(86400),
    upload_interval_s: z.number().int().min(30).max(86400),
    fallback_cooldown_s: z.number().int().min(60).max(86400),
    daily_fallback_budget: z.number().int().min(0).max(40),
    monthly_fallback_budget: z.number().int().min(0).max(1200),
  })
  .refine(
    (v) =>
      v.daily_fallback_budget <= v.monthly_fallback_budget &&
      (v.gps_interval_s >= 10 || ['high_accuracy', 'usb_power'].includes(v.mode)),
  );
const err = (c: Context, status: 400 | 404 | 409 | 412 | 422 | 503, code: string) =>
  c.json({ code, message: code, request_id: crypto.randomUUID() }, status);
async function own(c: Context, id: string) {
  return c.env.DB.prepare(
    'SELECT id,name,last_seen_ms,firmware_version FROM devices WHERE id=? AND owner_id=? AND revoked_at_ms IS NULL',
  )
    .bind(id, c.get('ownerId'))
    .first();
}
async function config(c: Context, id: string) {
  const row = await c.env.DB.prepare('SELECT * FROM device_config WHERE device_id=?')
    .bind(id)
    .first<{
      version: number;
      config_json: string;
      applied_version: number | null;
      applied_at_ms: number | null;
      ack_status: string | null;
      ack_version: number | null;
      ack_reason: string | null;
    }>();
  return {
    version: row?.version ?? 1,
    ...(row ? JSON.parse(row.config_json) : defaults),
    applied_version: row?.applied_version ?? null,
    applied_at_ms: row?.applied_at_ms ?? null,
    ack_status: row?.ack_status ?? null,
    ack_version: row?.ack_version ?? null,
    ack_reason: row?.ack_reason ?? null,
  };
}
const etag = (version: number) => `"${version}"`;
ownerRoutes.get('/api/devices', async (c) => {
  const rows = await c.env.DB.prepare(
    'SELECT id,name,last_seen_ms,firmware_version,created_at_ms FROM devices WHERE owner_id=? AND revoked_at_ms IS NULL ORDER BY id',
  )
    .bind(c.get('ownerId'))
    .all();
  return c.json({ devices: rows.results });
});
ownerRoutes.post('/api/devices/:id/tokens/rotate', async (c) => {
  const id = c.req.param('id');
  const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const now = Date.now();
  const previousExpiresAt = now + day;
  const result = await c.env.DB.prepare(
    'UPDATE devices SET token_hash=?,token_rotated_at_ms=?,previous_token_expires_at_ms=? WHERE id=? AND owner_id=? AND revoked_at_ms IS NULL',
  )
    .bind(await digest(token), now, previousExpiresAt, id, c.get('ownerId'))
    .run();
  if (!result.meta.changes) return err(c, 404, 'device_not_found');
  return c.json({ token, previous_token_expires_at_ms: previousExpiresAt }, 201);
});
ownerRoutes.get('/api/devices/:id/summary', async (c) => {
  const id = c.req.param('id'),
    device = await own(c, id);
  if (!device) return err(c, 404, 'device_not_found');
  const latest = async (kind: string, allowUnknownTime = false) => {
    const row = await c.env.DB.prepare(
      'SELECT payload_json FROM telemetry_records WHERE device_id=? AND kind=? AND observed_at_ms IS NOT NULL ORDER BY observed_at_ms DESC,record_id DESC LIMIT 1',
    )
      .bind(id, kind)
      .first<{ payload_json: string }>();
    if (row) return JSON.parse(row.payload_json);
    if (!allowUnknownTime) return null;
    const fallback = await c.env.DB.prepare(
      'SELECT payload_json FROM telemetry_records WHERE device_id=? AND kind=? ORDER BY received_at_ms DESC,record_id DESC LIMIT 1',
    )
      .bind(id, kind)
      .first<{ payload_json: string }>();
    return fallback ? JSON.parse(fallback.payload_json) : null;
  };
  const motionEnabled = c.env.MOTION_TELEMETRY_ENABLED === 'true';
  const [location, environment, health, settings, uplink, lastGood, motion] = await Promise.all([
    latest('location'),
    latest('environment', true),
    latest('health', true),
    config(c, id),
    c.env.DB.prepare(
      'SELECT profile_id,serving_plmn,rat,test_run_id,received_at_ms,accepted_count,duplicate_count FROM upload_receipts WHERE device_id=? ORDER BY received_at_ms DESC LIMIT 1',
    )
      .bind(id)
      .first(),
    c.env.DB.prepare(
      "SELECT payload_json FROM telemetry_records WHERE device_id=? AND kind='location' AND observed_at_ms IS NOT NULL AND json_extract(payload_json,'$.data.status')='ok' ORDER BY observed_at_ms DESC,record_id DESC LIMIT 1",
    )
      .bind(id)
      .first<{ payload_json: string }>(),
    motionEnabled ? latest('motion_summary', true) : Promise.resolve(null),
  ]);
  return c.json({
    ...device,
    location,
    last_good_location: lastGood ? JSON.parse(lastGood.payload_json) : null,
    environment,
    health,
    ...(motionEnabled ? { motion } : {}),
    config: settings,
    uplink,
  });
});
const recordKinds = [
  'location',
  'environment',
  'health',
  'button_marker',
  'mode_change',
  'drop',
  'diagnostic',
];
const capabilities = (enabled: boolean) => ({
  telemetry_schema_version: 1,
  motion_telemetry_enabled: enabled,
  record_kinds: enabled
    ? [...recordKinds, 'motion_summary', 'motion_event', 'location_gap_event']
    : recordKinds,
});
ownerRoutes.get('/api/devices/:id/capabilities', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  return c.json(capabilities(c.env.MOTION_TELEMETRY_ENABLED === 'true'));
});
deviceConfigRoutes.get('/v1/devices/:id/capabilities', (c) =>
  c.json(capabilities(c.env.MOTION_TELEMETRY_ENABLED === 'true')),
);
const kinds = {
  locations: 'location',
  environment: 'environment',
  health: 'health',
  motion: 'motion_summary',
  'motion/events': 'motion_event',
  'tracks/gaps': 'location_gap_event',
} as const;
function range(c: Context, maxDays: number) {
  const to = Number(c.req.query('to') ?? Date.now()),
    from = Number(c.req.query('from') ?? to - day),
    limit = Number(c.req.query('limit') ?? 500);
  return Number.isSafeInteger(to) &&
    Number.isSafeInteger(from) &&
    from >= 0 &&
    to > from &&
    to - from <= maxDays * day &&
    Number.isInteger(limit) &&
    limit >= 1 &&
    limit <= 1000
    ? { from, to, limit }
    : null;
}
for (const [route, kind] of Object.entries(kinds))
  ownerRoutes.get(`/api/devices/:id/${route}`, async (c) => {
    const id = c.req.param('id');
    if (!(await own(c, id))) return err(c, 404, 'device_not_found');
    const motion =
      kind === 'motion_summary' || kind === 'motion_event' || kind === 'location_gap_event';
    if (motion) {
      if (c.env.MOTION_TELEMETRY_ENABLED !== 'true')
        return err(c, 404, 'motion_telemetry_disabled');
      if (c.req.query('from') === undefined || c.req.query('to') === undefined)
        return err(c, 422, 'invalid_range');
    }
    const interval = range(c, kind === 'location' || kind === 'motion_summary' ? 31 : 7);
    if (!interval) return err(c, 422, 'invalid_range');
    const { from, to, limit } = interval;
    let start = from,
      recordId = '';
    const cursor = c.req.query('cursor');
    if (cursor) {
      try {
        const decoded = JSON.parse(decodeURIComponent(atob(cursor)));
        if (
          decoded.id !== id ||
          decoded.owner !== c.get('ownerId') ||
          decoded.kind !== kind ||
          decoded.from !== from ||
          decoded.to !== to ||
          !Number.isSafeInteger(decoded.time) ||
          typeof decoded.recordId !== 'string' ||
          decoded.time < from ||
          decoded.time >= to
        )
          return err(c, 422, 'invalid_cursor');
        start = decoded.time;
        recordId = decoded.recordId;
      } catch {
        return err(c, 422, 'invalid_cursor');
      }
    }
    const rows = await c.env.DB.prepare(
      'SELECT record_id,observed_at_ms,payload_json FROM telemetry_records WHERE device_id=? AND kind=? AND observed_at_ms>=? AND observed_at_ms<? AND (observed_at_ms,record_id)>(?,?) ORDER BY observed_at_ms,record_id LIMIT ?',
    )
      .bind(id, kind, from, to, start, recordId, limit + 1)
      .all<{ record_id: string; observed_at_ms: number; payload_json: string }>();
    const page = rows.results.slice(0, limit),
      last = page.at(-1);
    return c.json({
      records: page.map((x) => JSON.parse(x.payload_json)),
      next_cursor:
        rows.results.length > limit && last
          ? btoa(
              encodeURIComponent(
                JSON.stringify({
                  id,
                  owner: c.get('ownerId'),
                  kind,
                  from,
                  to,
                  time: last.observed_at_ms,
                  recordId: last.record_id,
                }),
              ),
            )
          : null,
    });
  });
ownerRoutes.get('/api/devices/:id/rollups', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  const interval = range(c, 366);
  const kind = c.req.query('kind');
  const resolution = c.req.query('resolution') ?? 'hour';
  if (
    !interval ||
    !['environment', 'health'].includes(kind ?? '') ||
    !['hour', 'day'].includes(resolution)
  )
    return err(c, 422, 'invalid_range');
  const bucket = resolution === 'hour' ? 3600000 : 86400000;
  if (
    interval.from % bucket ||
    interval.to % bucket ||
    (resolution === 'hour' && interval.to - interval.from > 31 * day)
  )
    return err(c, 422, 'unaligned_range');
  const rows = await c.env.DB.prepare(
    'SELECT (bucket_ms/?)*? AS bucket_ms,metric,SUM(count) AS count,MIN(min) AS min,MAX(max) AS max,SUM(sum)/SUM(count) AS average FROM hourly_rollup WHERE device_id=? AND kind=? AND bucket_ms>=? AND bucket_ms<? GROUP BY (bucket_ms/?)*?,metric ORDER BY bucket_ms,metric',
  )
    .bind(bucket, bucket, id, kind, interval.from, interval.to, bucket, bucket)
    .all();
  return c.json({ resolution, records: rows.results });
});
ownerRoutes.get('/api/devices/:id/network/compare', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  const runIds = [
    ...new Set(
      (c.req.query('test_run_ids') ?? '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
  if (runIds.length < 2 || runIds.length > 8 || runIds.some((value) => value.length > 128))
    return err(c, 422, 'invalid_test_runs');
  const sampleLimit = Number(c.req.query('sample_limit') ?? 5000);
  if (!Number.isInteger(sampleLimit) || sampleLimit < 1 || sampleLimit > 20000)
    return err(c, 422, 'invalid_sample_limit');
  const placeholders = runIds.map(() => '?').join(',');
  const testRun =
    "COALESCE(json_extract(payload_json,'$.test_run_id'),json_extract(payload_json,'$.data.test_run_id'))";
  const [receiptRows, healthRows, locationRows] = await Promise.all([
    c.env.DB.prepare(
      `SELECT test_run_id,profile_id,received_at_ms,accepted_count,duplicate_count FROM upload_receipts WHERE device_id=? AND test_run_id IN (${placeholders}) ORDER BY test_run_id,received_at_ms LIMIT ?`,
    )
      .bind(id, ...runIds, sampleLimit + 1)
      .all<{
        test_run_id: string;
        profile_id: string | null;
        received_at_ms: number;
        accepted_count: number;
        duplicate_count: number;
      }>(),
    c.env.DB.prepare(
      `SELECT payload_json FROM telemetry_records WHERE device_id=? AND kind='health' AND ${testRun} IN (${placeholders}) ORDER BY ${testRun},boot_id,monotonic_ms,record_id LIMIT ?`,
    )
      .bind(id, ...runIds, sampleLimit + 1)
      .all<{ payload_json: string }>(),
    c.env.DB.prepare(
      `SELECT payload_json FROM telemetry_records WHERE device_id=? AND kind='location' AND ${testRun} IN (${placeholders}) LIMIT ?`,
    )
      .bind(id, ...runIds, sampleLimit + 1)
      .all<{ payload_json: string }>(),
  ]);
  if ([receiptRows, healthRows, locationRows].some((result) => result.results.length > sampleLimit))
    return err(c, 422, 'comparison_sample_limit_exceeded');
  const observations = (rows: { payload_json: string }[]) =>
    rows.map(({ payload_json }) => JSON.parse(payload_json));
  const healthRecords = observations(healthRows.results);
  const locationRecords = observations(locationRows.results);
  const matches = (
    record: { test_run_id?: string; data: { test_run_id?: string } },
    runId: string,
  ) => (record.test_run_id ?? record.data.test_run_id) === runId;
  const sums = (values: number[]) => values.reduce((sum, value) => sum + value, 0);
  const comparisons = [];
  for (const runId of runIds) {
    const receipts = receiptRows.results.filter((record) => record.test_run_id === runId);
    const health = healthRecords.filter((record) => matches(record, runId));
    const locations = locationRecords.filter((record) => matches(record, runId));
    if (!receipts.length && !health.length && !locations.length) continue;
    const profiles = new Set([
      ...receipts.map((record) => record.profile_id ?? 'unknown'),
      ...[...health, ...locations].map(
        (record) => record.cellular_profile_id ?? record.data.cellular_profile_id ?? 'unknown',
      ),
    ]);
    const attach = health
      .map((record) => record.attach_ms ?? record.data.attach_ms)
      .filter(Number.isFinite)
      .sort((a, b) => a - b);
    const middle = Math.floor(attach.length / 2);
    const median = !attach.length
      ? null
      : attach.length % 2
        ? attach[middle]
        : (attach[middle - 1] + attach[middle]) / 2;
    const rsrp = health.map((record) => record.data.rsrp_dbm).filter(Number.isFinite);
    const counters = new Map<string, { tx: number; rx: number }>();
    const byteDeltas: number[] = [];
    for (const record of health) {
      const data = record.data;
      const profile = record.cellular_profile_id ?? data.cellular_profile_id ?? 'unknown';
      const key = JSON.stringify([record.boot_id, profile]);
      const tx = data.uplink_tx_bytes_total;
      const rx = data.uplink_rx_bytes_total;
      if (!Number.isSafeInteger(tx) || !Number.isSafeInteger(rx)) {
        counters.delete(key);
        continue;
      }
      const previous = counters.get(key);
      if (previous && tx >= previous.tx && rx >= previous.rx)
        byteDeltas.push(tx - previous.tx + rx - previous.rx);
      counters.set(key, { tx, rx });
    }
    const gnss = locations.filter((record) => record.data.method === 'gnss');
    const fixes = gnss.filter((record) => record.data.status === 'ok').length;
    comparisons.push({
      test_run_id: runId,
      profile_id: profiles.size === 1 ? [...profiles][0] : 'mixed',
      profile_sample_count: profiles.size,
      upload_attempts: receipts.length,
      accepted_count: sums(receipts.map((record) => record.accepted_count)),
      duplicate_count: sums(receipts.map((record) => record.duplicate_count)),
      started_at_ms: receipts[0]?.received_at_ms ?? null,
      ended_at_ms: receipts.at(-1)?.received_at_ms ?? null,
      health_records: health.length,
      attach_ms_median: median,
      attach_ms_p95: attach.length ? attach[Math.ceil(0.95 * attach.length) - 1] : null,
      attach_sample_count: attach.length,
      rsrp_min_dbm: rsrp.length ? Math.min(...rsrp) : null,
      rsrp_max_dbm: rsrp.length ? Math.max(...rsrp) : null,
      rsrp_sample_count: rsrp.length,
      byte_delta_sum: sums(byteDeltas),
      byte_delta_sample_count: byteDeltas.length,
      gnss_fix_rate: gnss.length ? fixes / gnss.length : null,
      gnss_fix_sample_count: gnss.length,
    });
  }
  return c.json({ test_run_ids: runIds, comparisons });
});
ownerRoutes.get('/api/devices/:id/unknown-time', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  const kind = c.req.query('kind');
  if (
    !kind ||
    ![
      'location',
      'environment',
      'health',
      'button_marker',
      'mode_change',
      'drop',
      'diagnostic',
    ].includes(kind)
  )
    return err(c, 422, 'invalid_kind');
  const rows = await c.env.DB.prepare(
    'SELECT payload_json FROM telemetry_records WHERE device_id=? AND kind=? AND observed_at_ms IS NULL AND record_id>? ORDER BY record_id LIMIT 501',
  )
    .bind(id, kind, c.req.query('after') ?? '')
    .all<{ payload_json: string }>();
  const records = rows.results.slice(0, 500).map((r) => JSON.parse(r.payload_json));
  return c.json({ records, next_cursor: rows.results.length > 500 ? records.at(-1).id : null });
});
ownerRoutes.get('/api/devices/:id/config', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  const row = await config(c, id);
  c.header('ETag', etag(row.version));
  return c.json(row);
});
ownerRoutes.put('/api/devices/:id/config', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  const previous = await config(c, id);
  if (c.req.header('If-Match') !== etag(previous.version))
    return err(c, 412, 'config_version_conflict');
  const parsed = configSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return err(c, 422, 'invalid_config');
  const r = await c.env.DB.prepare(
    'INSERT INTO device_config(device_id,version,config_json,created_at_ms) VALUES(?,?,?,?) ON CONFLICT(device_id) DO UPDATE SET version=excluded.version,config_json=excluded.config_json,created_at_ms=excluded.created_at_ms WHERE device_config.version=?',
  )
    .bind(id, previous.version + 1, JSON.stringify(parsed.data), Date.now(), previous.version)
    .run();
  if (r.meta.changes !== 1) return err(c, 412, 'config_version_conflict');
  c.header('ETag', etag(previous.version + 1));
  return c.json(await config(c, id));
});
deviceConfigRoutes.get('/v1/devices/:id/config', async (c) => {
  const row = await config(c, c.req.param('id'));
  c.header('ETag', etag(row.version));
  if (c.req.header('If-None-Match') === etag(row.version)) return c.body(null, 304);
  return c.json(row);
});
const ackSchema = z.strictObject({
  version: z.number().int().positive(),
  status: z.enum(['applied', 'failed']),
  reason: z.string().max(128).optional(),
  boot_id: z.string().min(1).max(64),
});
deviceConfigRoutes.post('/v1/devices/:id/config-ack', async (c) => {
  const id = c.req.param('id'),
    parsed = ackSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return err(c, 422, 'invalid_ack');
  const v = parsed.data;
  const desired = await config(c, id);
  if (v.version > desired.version) return err(c, 409, 'unknown_version');
  await c.env.DB.prepare(
    'INSERT OR IGNORE INTO device_config(device_id,version,config_json,created_at_ms) VALUES(?,1,?,?)',
  )
    .bind(id, JSON.stringify(defaults), Date.now())
    .run();
  await c.env.DB.prepare(
    `UPDATE device_config SET applied_version=CASE WHEN ?='applied' AND (applied_version IS NULL OR applied_version<?) THEN ? ELSE applied_version END,applied_at_ms=CASE WHEN ?='applied' AND (applied_version IS NULL OR applied_version<?) THEN ? ELSE applied_at_ms END,ack_version=?,ack_status=?,ack_reason=? WHERE device_id=? AND version>=? AND (ack_version IS NULL OR ack_version<? OR (ack_version=? AND ack_status='failed' AND ?='applied'))`,
  )
    .bind(
      v.status,
      v.version,
      v.version,
      v.status,
      v.version,
      Date.now(),
      v.version,
      v.status,
      v.reason ?? null,
      id,
      v.version,
      v.version,
      v.version,
      v.status,
    )
    .run();
  return c.json({ ok: true });
});
ownerRoutes.post('/api/devices/:id/exports', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  const parsed = exportSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return err(c, 422, 'invalid_export');
  if (!c.env.EXPORTS) return err(c, 503, 'export_storage_unavailable');
  const spec = parsed.data;
  const rows = await c.env.DB.prepare(
    'SELECT payload_json FROM telemetry_records WHERE device_id=? AND kind=? AND observed_at_ms>=? AND observed_at_ms<? ORDER BY observed_at_ms,record_id LIMIT 10001',
  )
    .bind(id, spec.kind, spec.from, spec.to)
    .all<{ payload_json: string }>();
  if (rows.results.length > 10000) return err(c, 422, 'export_row_limit');
  const job = crypto.randomUUID(),
    key = `exports/${job}`,
    file = encodeExport(
      rows.results.map((r) => JSON.parse(r.payload_json)),
      spec.format,
    ),
    now = Date.now();
  await c.env.EXPORTS.put(key, file.body, { httpMetadata: { contentType: file.contentType } });
  try {
    await c.env.DB.prepare(
      'INSERT INTO export_jobs(id,owner_id,device_id,object_key,format,created_at_ms,expires_at_ms,record_count) VALUES(?,?,?,?,?,?,?,?)',
    )
      .bind(job, c.get('ownerId'), id, key, spec.format, now, now + day, rows.results.length)
      .run();
  } catch (e) {
    await c.env.EXPORTS.delete(key);
    throw e;
  }
  return c.json(
    { id: job, status: 'ready', record_count: rows.results.length, expires_at_ms: now + day },
    201,
  );
});
ownerRoutes.get('/api/exports/:id', async (c) => {
  const job = await c.env.DB.prepare(
    'SELECT id,format,object_key,record_count,expires_at_ms FROM export_jobs WHERE id=? AND owner_id=? AND expires_at_ms>?',
  )
    .bind(c.req.param('id'), c.get('ownerId'), Date.now())
    .first<{
      id: string;
      format: string;
      object_key: string;
      record_count: number;
      expires_at_ms: number;
    }>();
  if (!job) return err(c, 404, 'export_not_found');
  return c.json({
    id: job.id,
    status: 'ready',
    format: job.format,
    record_count: job.record_count,
    expires_at_ms: job.expires_at_ms,
    download_url: `/api/exports/${job.id}/download`,
  });
});
ownerRoutes.get('/api/exports/:id/download', async (c) => {
  const job = await c.env.DB.prepare(
    'SELECT object_key,format FROM export_jobs WHERE id=? AND owner_id=? AND expires_at_ms>?',
  )
    .bind(c.req.param('id'), c.get('ownerId'), Date.now())
    .first<{ object_key: string; format: string }>();
  if (!job) return err(c, 404, 'export_not_found');
  const object = await c.env.EXPORTS?.get(job.object_key);
  if (!object) return err(c, 404, 'export_not_found');
  return new Response(object.body, {
    headers: {
      'Content-Type': object.httpMetadata?.contentType ?? 'application/octet-stream',
      'Content-Disposition': `attachment; filename="geologkit.${job.format}"`,
      'Cache-Control': 'private, no-store',
    },
  });
});
export { ownerRoutes, deviceConfigRoutes };
