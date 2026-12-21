import { Hono } from 'hono';
import { z } from 'zod';
import { exportSchema, encodeExport } from './export';
import { digest } from './digest';
import {
  getNrfCloudDailyUsage,
  getNrfCloudGrant,
  getNrfCloudSettings,
  getNrfCloudUsageOverview,
  issueNrfCloudGrant,
  reserveNrfCloudAttempt,
  updateNrfCloudAttemptOutcome,
  updateNrfCloudSettings,
} from './cloud-usage';
import { notifyOwnerCloudBudget } from './cloud-budget-notifications';
import type { EmailServiceBinding } from './cloud-budget-email';

type Bindings = {
  DB: D1Database;
  EXPORTS?: R2Bucket;
  MOTION_TELEMETRY_ENABLED?: string;
  POWER_TELEMETRY_ENABLED?: string;
  EMAIL?: EmailServiceBinding;
  ALERT_FROM?: string;
  ALERT_TO?: string;
  ALERT_THRESHOLDS?: string;
};
type Variables = { ownerId: string; deviceId?: string };
type Context = import('hono').Context<{ Bindings: Bindings; Variables: Variables }>;
const ownerRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>();
const deviceConfigRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>();
const day = 86400000;
const adaptiveCadenceDefaults = {
  adaptive_stationary_gps_interval_s: 600,
  adaptive_walking_gps_interval_s: 20,
  adaptive_cycling_gps_interval_s: 10,
  adaptive_vehicle_gps_interval_s: 5,
  adaptive_long_stationary_after_s: 1800,
};
const defaults = {
  mode: 'normal_moving',
  automatic_enabled: false,
  gps_interval_s: 30,
  env_interval_s: 60,
  upload_interval_s: 300,
  fallback_cooldown_s: 900,
  daily_fallback_budget: 40,
  monthly_fallback_budget: 1200,
  high_accuracy_until_ms: 0,
  ...adaptiveCadenceDefaults,
};
const configSchema = z
  .strictObject({
    mode: z.enum([
      'normal_moving',
      'stationary',
      'high_accuracy',
      'eco_moving',
      'low_power',
      'usb_power',
    ]),
    automatic_enabled: z.boolean().default(false),
    gps_interval_s: z.number().int().min(5).max(86400),
    env_interval_s: z.number().int().min(5).max(86400),
    upload_interval_s: z.number().int().min(60).max(3600),
    fallback_cooldown_s: z.number().int().min(60).max(86400),
    daily_fallback_budget: z.number().int().min(0).max(40),
    monthly_fallback_budget: z.number().int().min(0).max(1200),
    high_accuracy_duration_s: z.number().int().min(300).max(86400).optional(),
    adaptive_stationary_gps_interval_s: z.number().int().min(300).max(900).optional(),
    adaptive_walking_gps_interval_s: z.number().int().min(15).max(30).optional(),
    adaptive_cycling_gps_interval_s: z.number().int().min(5).max(10).optional(),
    adaptive_vehicle_gps_interval_s: z.number().int().min(1).max(5).optional(),
    adaptive_long_stationary_after_s: z.number().int().min(1800).max(86400).optional(),
  })
  .refine(
    (v) =>
      v.daily_fallback_budget <= v.monthly_fallback_budget &&
      (v.mode === 'high_accuracy' || v.high_accuracy_duration_s === undefined) &&
      (v.gps_interval_s >= 10 || ['high_accuracy', 'usb_power'].includes(v.mode)),
  );
const configPollSchema = z.strictObject({ adaptive_schedule_supported: z.boolean().optional() });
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
    ...(row ? { ...defaults, ...JSON.parse(row.config_json) } : defaults),
    applied_version: row?.applied_version ?? null,
    applied_at_ms: row?.applied_at_ms ?? null,
    ack_status: row?.ack_status ?? null,
    ack_version: row?.ack_version ?? null,
    ack_reason: row?.ack_reason ?? null,
  };
}
// The policy version comes from an actual health observation, not the desired
// settings or a firmware version inferred from mixed-version upload batches.
async function adaptiveScheduleSupported(c: Context, id: string) {
  const row = await c.env.DB.prepare(
    "SELECT json_extract(payload_json,'$.data.power.policy_version') AS policy_version FROM telemetry_records WHERE device_id=? AND kind='health' AND observed_at_ms IS NOT NULL AND json_type(payload_json,'$.data.power')='object' ORDER BY observed_at_ms DESC,record_id DESC LIMIT 1",
  )
    .bind(id)
    .first<{ policy_version: number | null }>();
  return typeof row?.policy_version === 'number' && row.policy_version >= 5;
}
async function ownerConfig(c: Context, id: string) {
  const [settings, supported] = await Promise.all([
    config(c, id),
    adaptiveScheduleSupported(c, id),
  ]);
  return { ...settings, adaptive_schedule_supported: supported };
}
const etag = (version: number) => `"${version}"`;

const ledMode = z.enum(['standard', 'eco', 'silent', 'debug']);
const ledConfigSchema = z.strictObject({ mode: ledMode });
const ledAckSchema = z.strictObject({
  version: z.number().int().min(1).max(2147483647),
  mode: ledMode,
  status: z.enum(['applied', 'failed']),
  reason: z.enum(['hardware_unavailable', 'storage_error', 'invalid_mode']).optional(),
});

async function ledSettings(c: Context, id: string) {
  return (
    (await c.env.DB.prepare(
      'SELECT version,mode,updated_at_ms,applied_version,applied_mode,applied_at_ms,ack_version,ack_status,ack_reason FROM device_led_settings WHERE device_id=?',
    )
      .bind(id)
      .first()) ?? {
      version: 1,
      mode: 'standard',
      updated_at_ms: null,
      applied_version: null,
      applied_mode: null,
      applied_at_ms: null,
      ack_version: null,
      ack_status: null,
      ack_reason: null,
    }
  );
}

ownerRoutes.get('/api/devices/:id/led', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  const row = await ledSettings(c, id);
  c.header('ETag', etag(Number(row.version)));
  return c.json(row);
});
ownerRoutes.put('/api/devices/:id/led', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  const previous = await ledSettings(c, id);
  const version = Number(previous.version);
  if (c.req.header('If-Match') !== etag(version)) return err(c, 412, 'config_version_conflict');
  const parsed = ledConfigSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return err(c, 422, 'invalid_led_mode');
  if (parsed.data.mode === previous.mode) {
    // Guard even no-op writes with the version read above. Otherwise a
    // concurrent PUT could advance the mode after the read and this request
    // would return stale success despite its If-Match value.
    const result = await c.env.DB.prepare(
      `INSERT INTO device_led_settings(device_id,version,mode,updated_at_ms) VALUES(?,?,?,?)
       ON CONFLICT(device_id) DO UPDATE SET mode=device_led_settings.mode
       WHERE device_led_settings.version=? AND device_led_settings.mode=?`,
    )
      .bind(id, version, parsed.data.mode, Date.now(), version, parsed.data.mode)
      .run();
    if (result.meta.changes !== 1) return err(c, 412, 'config_version_conflict');
    const row = await ledSettings(c, id);
    c.header('ETag', etag(Number(row.version)));
    return c.json(row);
  }
  if (version >= 2147483647) return err(c, 409, 'version_exhausted');
  const result = await c.env.DB.prepare(
    `INSERT INTO device_led_settings(device_id,version,mode,updated_at_ms) VALUES(?,?,?,?)
     ON CONFLICT(device_id) DO UPDATE SET version=excluded.version,mode=excluded.mode,updated_at_ms=excluded.updated_at_ms
     WHERE device_led_settings.version=?`,
  )
    .bind(id, version + 1, parsed.data.mode, Date.now(), version)
    .run();
  if (result.meta.changes !== 1) return err(c, 412, 'config_version_conflict');
  const row = await ledSettings(c, id);
  c.header('ETag', etag(Number(row.version)));
  return c.json(row);
});
deviceConfigRoutes.post('/v1/devices/:id/led-config', async (c) => {
  const id = c.req.param('id');
  const row = await ledSettings(c, id);
  return c.json({ version: row.version, mode: row.mode });
});
deviceConfigRoutes.post('/v1/devices/:id/led-config-ack', async (c) => {
  const id = c.req.param('id');
  const parsed = ledAckSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return err(c, 422, 'invalid_led_ack');
  const ack = parsed.data;
  const desired = await ledSettings(c, id);
  if (ack.version !== desired.version || ack.mode !== desired.mode)
    return err(c, 409, 'stale_led_config');
  await c.env.DB.prepare(
    "INSERT OR IGNORE INTO device_led_settings(device_id,version,mode,updated_at_ms) VALUES(?,1,'standard',?)",
  )
    .bind(id, Date.now())
    .run();
  const now = Date.now();
  const result = await c.env.DB.prepare(
    `UPDATE device_led_settings SET
      applied_version=CASE WHEN ?='applied' THEN ? ELSE applied_version END,
      applied_mode=CASE WHEN ?='applied' THEN ? ELSE applied_mode END,
      applied_at_ms=CASE WHEN ?='applied' THEN ? ELSE applied_at_ms END,
      ack_version=?,ack_status=?,ack_reason=?
      WHERE device_id=? AND version=? AND mode=?`,
  )
    .bind(
      ack.status,
      ack.version,
      ack.status,
      ack.mode,
      ack.status,
      now,
      ack.version,
      ack.status,
      ack.reason ?? null,
      id,
      ack.version,
      ack.mode,
    )
    .run();
  if (result.meta.changes !== 1) return err(c, 409, 'stale_led_config');
  return c.json({ version: ack.version, mode: ack.mode, status: ack.status });
});

ownerRoutes.get('/api/settings/nrf-cloud', async (c) => {
  const result = await getNrfCloudSettings(c.env.DB, c.get('ownerId'));
  c.header('ETag', etag(result.plan.version));
  return c.json(result);
});
ownerRoutes.put('/api/settings/nrf-cloud', async (c) => {
  const match = c.req.header('If-Match');
  const version = match ? Number(match.replace(/^"|"$/g, '')) : NaN;
  if (!Number.isSafeInteger(version) || version < 0)
    return err(c, 412, 'settings_version_required');
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return err(c, 422, 'invalid_settings');
  }
  const result = await updateNrfCloudSettings(c.env.DB, c.get('ownerId'), body, version);
  if (!result.ok) return err(c, result.code === 'version_conflict' ? 412 : 422, result.code);
  c.header('ETag', etag(result.plan.version));
  if (c.env.EMAIL)
    c.executionCtx.waitUntil(notifyOwnerCloudBudget(c.env, c.get('ownerId')).catch(() => []));
  return c.json(result);
});
ownerRoutes.get('/api/usage/nrf-cloud', async (c) =>
  c.json(await getNrfCloudUsageOverview(c.env.DB, c.get('ownerId'))),
);
ownerRoutes.get('/api/usage/nrf-cloud/daily', async (c) => {
  const from = Number(c.req.query('from'));
  const to = Number(c.req.query('to'));
  const limit = Number(c.req.query('limit') ?? 500);
  const result = await getNrfCloudDailyUsage(
    c.env.DB,
    c.get('ownerId'),
    from,
    to,
    c.req.query('meter'),
    c.req.query('cursor'),
    limit,
  );
  if (!result.ok) return err(c, 422, result.code);
  return c.json(result);
});

function jsonBody(c: Context) {
  return c.req.json().catch(() => null);
}
function usageError(c: Context, code: string) {
  const status =
    code === 'device_not_found' || code === 'grant_not_found' || code === 'attempt_not_found'
      ? 404
      : code === 'idempotency_conflict' ||
          code === 'grant_denied' ||
          code === 'attempt_denied' ||
          code === 'reservation_required'
        ? 409
        : 422;
  return c.json(
    { code, message: code, request_id: crypto.randomUUID() },
    status as 404 | 409 | 422,
  );
}

deviceConfigRoutes.get('/v1/devices/:id/cloud-budget', async (c) => {
  const owner = await c.env.DB.prepare(
    'SELECT owner_id FROM devices WHERE id=? AND revoked_at_ms IS NULL',
  )
    .bind(c.get('deviceId'))
    .first<{ owner_id: string }>();
  if (!owner) return usageError(c, 'device_not_found');
  const meter = c.req.query('meter') ?? 'groundfix';
  const result = await getNrfCloudGrant(c.env.DB, owner.owner_id, c.get('deviceId')!, meter);
  if (!result.ok) return usageError(c, result.code);
  return c.json(result.grant);
});
deviceConfigRoutes.post('/v1/devices/:id/cloud-budget', async (c) => {
  const owner = await c.env.DB.prepare(
    'SELECT owner_id FROM devices WHERE id=? AND revoked_at_ms IS NULL',
  )
    .bind(c.get('deviceId'))
    .first<{ owner_id: string }>();
  if (!owner) return usageError(c, 'device_not_found');
  const body = await jsonBody(c);
  const meter = body && typeof body === 'object' ? (body as { meter?: unknown }).meter : undefined;
  const result = await issueNrfCloudGrant(c.env.DB, owner.owner_id, c.get('deviceId')!, meter);
  if (!result.ok) return usageError(c, result.code);
  if (c.env.EMAIL)
    c.executionCtx.waitUntil(notifyOwnerCloudBudget(c.env, owner.owner_id).catch(() => []));
  return c.json(result.grant);
});
deviceConfigRoutes.post('/v1/devices/:id/cloud-budget/attempts', async (c) => {
  const owner = await c.env.DB.prepare(
    'SELECT owner_id FROM devices WHERE id=? AND revoked_at_ms IS NULL',
  )
    .bind(c.get('deviceId'))
    .first<{ owner_id: string }>();
  if (!owner) return usageError(c, 'device_not_found');
  const result = await reserveNrfCloudAttempt(
    c.env.DB,
    owner.owner_id,
    c.get('deviceId')!,
    await jsonBody(c),
  );
  if (!result.ok) return usageError(c, result.code);
  if (c.env.EMAIL)
    c.executionCtx.waitUntil(notifyOwnerCloudBudget(c.env, owner.owner_id).catch(() => []));
  return c.json(result.attempt);
});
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
    ownerConfig(c, id),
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
const capabilities = (motionEnabled: boolean, powerEnabled: boolean) => ({
  telemetry_schema_version: 1,
  motion_telemetry_enabled: motionEnabled,
  power_telemetry_enabled: powerEnabled,
  record_kinds: [
    ...(motionEnabled
      ? [...recordKinds, 'motion_summary', 'motion_event', 'location_gap_event']
      : recordKinds),
    ...(powerEnabled ? ['power_event'] : []),
  ],
});
ownerRoutes.get('/api/devices/:id/capabilities', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  return c.json(
    capabilities(
      c.env.MOTION_TELEMETRY_ENABLED === 'true',
      c.env.POWER_TELEMETRY_ENABLED === 'true',
    ),
  );
});
deviceConfigRoutes.get('/v1/devices/:id/capabilities', (c) =>
  c.json(
    capabilities(
      c.env.MOTION_TELEMETRY_ENABLED === 'true',
      c.env.POWER_TELEMETRY_ENABLED === 'true',
    ),
  ),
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
    const order = c.req.query('order') ?? 'asc';
    if (order !== 'asc' && order !== 'desc') return err(c, 422, 'invalid_order');
    let start = order === 'desc' ? to : from,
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
          (decoded.order ?? 'asc') !== order ||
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
    const query =
      order === 'desc'
        ? 'SELECT record_id,observed_at_ms,payload_json FROM telemetry_records WHERE device_id=? AND kind=? AND observed_at_ms>=? AND observed_at_ms<? AND (observed_at_ms,record_id)<(?,?) ORDER BY observed_at_ms DESC,record_id DESC LIMIT ?'
        : 'SELECT record_id,observed_at_ms,payload_json FROM telemetry_records WHERE device_id=? AND kind=? AND observed_at_ms>=? AND observed_at_ms<? AND (observed_at_ms,record_id)>(?,?) ORDER BY observed_at_ms,record_id LIMIT ?';
    const rows = await c.env.DB.prepare(query)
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
                  order,
                  time: last.observed_at_ms,
                  recordId: last.record_id,
                }),
              ),
            )
          : null,
    });
  });

type PowerPoint = {
  record_id: string;
  observed_at_ms: number | null;
  received_at_ms: number;
  boot_id: string;
  payload_json: string;
};
type PowerValue = Record<string, unknown>;
const MAX_POWER_WINDOW_MS = 24 * 60 * 60_000;
const MIN_POWER_WINDOW_MS = 6 * 60 * 60_000;
const POWER_STALE_MS = 15 * 60_000;
const POWER_MAX_POINTS = 1000;

function powerPageRange(c: Context, maxDays = 31) {
  return range(c, maxDays);
}

function currentPower(records: PowerPoint[]) {
  for (let i = records.length - 1; i >= 0; --i) {
    const record = JSON.parse(records[i]!.payload_json);
    const power = record?.data?.power;
    if (power && typeof power === 'object')
      return {
        soc_pct: power.soc_pct ?? null,
        power_source: power.power_source ?? 'unknown',
        charging_state: power.charging_state ?? 'unknown',
        requested_mode: power.requested_mode ?? 'unknown',
        effective_mode: power.effective_mode ?? 'unknown',
        mode_reason: power.mode_reason ?? null,
        soc_quality: power.soc_quality ?? 'unavailable',
        quality_flags: power.quality_flags ?? [],
        observed_at_ms: record.observed_at_ms ?? null,
        received_at_ms: records[i]!.received_at_ms,
      };
  }
  return null;
}

function estimatePower(
  records: PowerPoint[],
  from: number,
  to: number,
  now: number,
  reserveSoc: number,
) {
  const reasons = new Set<string>();
  const candidate: {
    time: number;
    soc: number;
    elapsedBatteryS: number | null;
    boot: string;
    mode: string;
  }[] = [];
  let lastObserved: number | null = null;
  let lastReceived = 0;
  let freshnessMs = POWER_STALE_MS;
  let previousBoot: string | null = null;
  for (const row of records) {
    let record: any;
    try {
      record = JSON.parse(row.payload_json);
    } catch {
      candidate.length = 0;
      reasons.add('invalid_record');
      continue;
    }
    const power = record?.data?.power as PowerValue | undefined;
    if (power) {
      lastObserved = row.observed_at_ms;
      lastReceived = row.received_at_ms;
      freshnessMs = POWER_STALE_MS;
      const uploadInterval = power.upload_interval_s;
      const envInterval = power.env_interval_s;
      if (
        typeof uploadInterval === 'number' &&
        Number.isFinite(uploadInterval) &&
        uploadInterval > 0
      ) {
        const expected =
          2 * uploadInterval * 1000 +
          (typeof envInterval === 'number' && Number.isFinite(envInterval) && envInterval > 0
            ? envInterval * 1000
            : 0);
        freshnessMs = Math.max(POWER_STALE_MS, Math.min(2 * 60 * 60_000, expected));
      }
    }
    const time = row.observed_at_ms;
    const soc = power?.soc_pct;
    const mode = power?.effective_mode ?? power?.requested_mode;
    const flags = Array.isArray(power?.quality_flags) ? power.quality_flags : [];
    if (!power) {
      candidate.length = 0;
      reasons.add('power_missing');
      continue;
    }
    if (time === null || !Number.isSafeInteger(time)) {
      candidate.length = 0;
      reasons.add('time_unknown');
      continue;
    }
    if (power.power_source !== 'battery') {
      candidate.length = 0;
      reasons.add(power.power_source === 'usb' ? 'usb_powered' : 'power_source_unknown');
      continue;
    }
    if (power.charging_state !== 'not_charging') {
      candidate.length = 0;
      reasons.add(
        power.charging_state === 'charging' || power.charging_state === 'charged'
          ? 'charging'
          : 'charging_state_unknown',
      );
      continue;
    }
    if (
      typeof soc !== 'number' ||
      !Number.isFinite(soc) ||
      soc < 0 ||
      soc > 100 ||
      (power.soc_quality !== 'measured' && power.soc_quality !== 'estimated') ||
      flags.some((flag) => flag === 'stale' || flag === 'unavailable')
    ) {
      candidate.length = 0;
      reasons.add('soc_unusable');
      continue;
    }
    if (typeof mode !== 'string' || mode === 'unknown') {
      candidate.length = 0;
      reasons.add('mode_unknown');
      continue;
    }
    if (previousBoot !== null && previousBoot !== row.boot_id) {
      candidate.length = 0;
      reasons.add('reboot_boundary');
    }
    if (candidate.length && time <= candidate[candidate.length - 1]!.time) {
      candidate.length = 0;
      reasons.add('time_order');
    }
    if (!candidate.length) reasons.clear();
    const elapsed = power.elapsed_battery_only_s;
    candidate.push({
      time,
      soc,
      elapsedBatteryS:
        typeof elapsed === 'number' && Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null,
      boot: row.boot_id,
      mode,
    });
    previousBoot = row.boot_id;
  }

  if (lastObserved === null || now - lastObserved > freshnessMs || now - lastReceived > freshnessMs)
    reasons.add('stale');
  if (candidate.length < 2) reasons.add('insufficient_samples');
  const spanMs = candidate.length >= 2 ? candidate.at(-1)!.time - candidate[0]!.time : 0;
  if (spanMs < MIN_POWER_WINDOW_MS) reasons.add('insufficient_duration');
  if (candidate.length && candidate[0]!.soc - candidate.at(-1)!.soc < 3)
    reasons.add('insufficient_soc_drop');
  let coveredMs = 0;
  let hasCoverage = candidate.length >= 2;
  for (let i = 1; i < candidate.length; ++i) {
    const intervalMs = candidate[i]!.time - candidate[i - 1]!.time;
    const elapsedS = candidate[i]!.elapsedBatteryS;
    if (elapsedS === null) {
      hasCoverage = false;
      continue;
    }
    coveredMs += Math.min(intervalMs, elapsedS * 1000);
  }
  const coverage = hasCoverage && spanMs > 0 ? Math.min(1, coveredMs / spanMs) : null;
  if (coverage === null) reasons.add('coverage_unknown');
  else if (coverage < 0.7) reasons.add('insufficient_coverage');

  const slopes: number[] = [];
  if (candidate.length <= 1000) {
    for (let i = 0; i < candidate.length; ++i)
      for (let j = i + 1; j < candidate.length; ++j) {
        const hours = (candidate[j]!.time - candidate[i]!.time) / 3600000;
        const slope = (candidate[i]!.soc - candidate[j]!.soc) / hours;
        if (hours > 0 && Number.isFinite(slope) && slope > 0) slopes.push(slope);
      }
  }
  slopes.sort((a, b) => a - b);
  const percentile = (p: number) =>
    slopes.length
      ? slopes[Math.min(slopes.length - 1, Math.floor((slopes.length - 1) * p))]!
      : null;
  const robustSlope = percentile(0.5);
  const modes = [...new Set(candidate.map((point) => point.mode))];
  const mixedRate =
    spanMs > 0 && candidate.length >= 2
      ? (candidate[0]!.soc - candidate.at(-1)!.soc) / (spanMs / 3600000)
      : null;
  const rate = modes.length > 1 ? mixedRate : robustSlope;
  const medianRate = rate !== null && rate > 0 ? rate : null;
  const modeBreakdown = modes.map((mode) => {
    const points = candidate.filter((point) => point.mode === mode);
    let durationMs = 0;
    let dischargePct = 0;
    let eligibleIntervals = 0;
    for (let i = 1; i < candidate.length; ++i) {
      if (candidate[i - 1]!.mode === mode && candidate[i]!.mode === mode) {
        durationMs += candidate[i]!.time - candidate[i - 1]!.time;
        dischargePct += candidate[i - 1]!.soc - candidate[i]!.soc;
        eligibleIntervals += 1;
      }
    }
    const hours = durationMs / 3600000;
    return {
      mode,
      sample_count: points.length,
      duration_s: durationMs / 1000,
      soc_drop_pct: eligibleIntervals > 0 ? dischargePct : null,
      discharge_pct_per_hour: hours > 0 && dischargePct > 0 ? dischargePct / hours : null,
      eligible_intervals: eligibleIntervals,
    };
  });
  const transitionDurationS = Math.max(
    0,
    spanMs / 1000 - modeBreakdown.reduce((sum, point) => sum + point.duration_s, 0),
  );
  const estimateMode = modes.length > 1 ? 'mixed' : (modes[0] ?? null);
  if (!medianRate) reasons.add('discharge_rate_unavailable');
  const unusable = [...reasons].some((reason) =>
    [
      'stale',
      'usb_powered',
      'power_source_unknown',
      'charging',
      'charging_state_unknown',
      'soc_unusable',
      'mode_unknown',
      'reboot_boundary',
      'time_unknown',
      'time_order',
      'power_missing',
      'invalid_record',
      'insufficient_samples',
      'insufficient_duration',
      'insufficient_soc_drop',
      'coverage_unknown',
      'insufficient_coverage',
      'discharge_rate_unavailable',
    ].includes(reason),
  );
  const current = currentPower(records);
  let estimate: Record<string, unknown>;
  if (unusable || !current || medianRate === null) {
    estimate = {
      remaining_hours: null,
      range_low_hours: null,
      range_high_hours: null,
      discharge_pct_per_hour: medianRate,
      reserve_soc_pct: reserveSoc,
      method: 'unavailable',
      quality: 'unavailable',
      reason_codes: [...reasons],
      window: {
        from_ms: candidate[0]?.time ?? null,
        to_ms: candidate.at(-1)?.time ?? null,
        duration_s: spanMs > 0 ? spanMs / 1000 : null,
        sample_count: candidate.length,
        coverage_ratio: coverage,
        boot_id: candidate.at(-1)?.boot ?? null,
        mode: estimateMode,
      },
      mode_breakdown: modeBreakdown,
      transition_duration_s: transitionDurationS,
    };
  } else {
    const lowRate =
      modes.length > 1
        ? Math.max(medianRate, percentile(0.75) ?? medianRate)
        : (percentile(0.75) ?? medianRate);
    const slowRate =
      modes.length > 1
        ? Math.min(medianRate, percentile(0.25) ?? medianRate)
        : (percentile(0.25) ?? medianRate);
    const soc = Number(current.soc_pct);
    const remaining = Math.max(0, soc - reserveSoc) / medianRate;
    const low = Math.max(0, soc - reserveSoc) / lowRate;
    const high = Math.max(0, soc - reserveSoc) / slowRate;
    const quality =
      candidate.length >= 24 && spanMs >= 12 * 3600000 && (coverage ?? 0) >= 0.9 ? 'medium' : 'low';
    estimate = {
      remaining_hours: Math.min(720, remaining),
      range_low_hours: Math.min(720, low),
      range_high_hours: Math.min(720, Math.max(low, high)),
      discharge_pct_per_hour: medianRate,
      reserve_soc_pct: reserveSoc,
      method: modes.length > 1 ? 'observed_mixed_profile' : 'observed_soc_slope',
      quality,
      reason_codes: [],
      window: {
        from_ms: candidate[0]!.time,
        to_ms: candidate.at(-1)!.time,
        duration_s: spanMs / 1000,
        sample_count: candidate.length,
        coverage_ratio: coverage,
        boot_id: candidate.at(-1)!.boot,
        mode: estimateMode,
      },
      mode_breakdown: modeBreakdown,
      transition_duration_s: transitionDurationS,
      profile_assumption: 'future operation follows the observed mode mixture and cadence',
    };
  }
  return {
    as_of_ms: now,
    current: current
      ? {
          ...current,
          fresh:
            lastObserved !== null &&
            now - lastObserved <= freshnessMs &&
            now - lastReceived <= freshnessMs,
        }
      : null,
    estimate,
  };
}

ownerRoutes.get('/api/devices/:id/power', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  const resolution = c.req.query('resolution') ?? 'raw';
  if (!['raw', 'hour', 'day'].includes(resolution)) return err(c, 422, 'invalid_resolution');
  const interval = powerPageRange(c, resolution === 'day' ? 366 : 31);
  if (!interval) return err(c, 422, 'invalid_range');
  const { from, to, limit } = interval;
  const bucket = resolution === 'day' ? day : 3600000;
  const startBucket = Math.floor(from / bucket) * bucket;
  let start = from,
    recordId = '',
    afterBucket = startBucket - bucket;
  const cursor = c.req.query('cursor');
  if (cursor) {
    try {
      const decoded = JSON.parse(decodeURIComponent(atob(cursor)));
      if (
        decoded.id !== id ||
        decoded.owner !== c.get('ownerId') ||
        decoded.kind !== 'power' ||
        decoded.resolution !== resolution ||
        decoded.from !== from ||
        decoded.to !== to ||
        !Number.isSafeInteger(decoded.time) ||
        (resolution === 'raw' &&
          (typeof decoded.recordId !== 'string' || decoded.time < from || decoded.time >= to)) ||
        (resolution !== 'raw' && (decoded.time < startBucket || decoded.time >= to))
      )
        return err(c, 422, 'invalid_cursor');
      if (resolution === 'raw') {
        start = decoded.time;
        recordId = decoded.recordId;
      } else afterBucket = decoded.time;
    } catch {
      return err(c, 422, 'invalid_cursor');
    }
  }
  if (resolution === 'raw') {
    const rows = await c.env.DB.prepare(
      "SELECT record_id,observed_at_ms,payload_json FROM telemetry_records WHERE device_id=? AND kind='health' AND observed_at_ms>=? AND observed_at_ms<? AND json_type(payload_json,'$.data.power')='object' AND (observed_at_ms,record_id)>(?,?) ORDER BY observed_at_ms,record_id LIMIT ?",
    )
      .bind(id, from, to, start, recordId, limit + 1)
      .all<{ record_id: string; observed_at_ms: number; payload_json: string }>();
    const page = rows.results.slice(0, limit),
      last = page.at(-1);
    return c.json({
      resolution,
      records: page.map((row) => JSON.parse(row.payload_json)),
      next_cursor:
        rows.results.length > limit && last
          ? btoa(
              encodeURIComponent(
                JSON.stringify({
                  id,
                  owner: c.get('ownerId'),
                  kind: 'power',
                  resolution,
                  from,
                  to,
                  time: last.observed_at_ms,
                  recordId: last.record_id,
                }),
              ),
            )
          : null,
    });
  }
  const endBucket = Math.ceil(to / bucket) * bucket;
  const rows = await c.env.DB.prepare(
    `WITH grouped AS (
       SELECT (CAST(bucket_ms / ? AS INTEGER)*?) AS bucket_ms,metric,SUM(count) AS count,MIN(min) AS min,MAX(max) AS max,SUM(sum)/SUM(count) AS average
       FROM hourly_rollup WHERE device_id=? AND kind IN ('health','power')
         AND metric IN ('battery_pct','battery_mv','soc_pct','battery_current_ma','battery_temp_c','current_coverage_ratio')
         AND bucket_ms>=? AND bucket_ms<? AND (CAST(bucket_ms / ? AS INTEGER)*?)>?
       GROUP BY (CAST(bucket_ms / ? AS INTEGER)*?),metric
     ), buckets AS (SELECT DISTINCT bucket_ms FROM grouped ORDER BY bucket_ms LIMIT ?)
     SELECT grouped.bucket_ms,grouped.metric,grouped.count,grouped.min,grouped.max,grouped.average
     FROM grouped JOIN buckets USING(bucket_ms) ORDER BY grouped.bucket_ms,grouped.metric`,
  )
    .bind(
      bucket,
      bucket,
      id,
      startBucket,
      endBucket,
      bucket,
      bucket,
      afterBucket,
      bucket,
      bucket,
      limit + 1,
    )
    .all<{
      bucket_ms: number;
      metric: string;
      count: number;
      min: number;
      max: number;
      average: number;
    }>();
  const recordsByBucket = new Map<number, Record<string, unknown>>();
  for (const row of rows.results) {
    const record = recordsByBucket.get(row.bucket_ms) ?? { bucket_ms: row.bucket_ms };
    record[row.metric] = { count: row.count, min: row.min, max: row.max, average: row.average };
    recordsByBucket.set(row.bucket_ms, record);
  }
  const allBuckets = [...recordsByBucket.keys()].sort((a, b) => a - b);
  const more = allBuckets.length > limit;
  const pageBuckets = allBuckets.slice(0, limit);
  const lastBucket = pageBuckets.at(-1);
  return c.json({
    resolution,
    records: pageBuckets.map((time) => recordsByBucket.get(time)),
    next_cursor:
      more && lastBucket !== undefined
        ? btoa(
            encodeURIComponent(
              JSON.stringify({
                id,
                owner: c.get('ownerId'),
                kind: 'power',
                resolution,
                from,
                to,
                time: lastBucket,
              }),
            ),
          )
        : null,
  });
});

ownerRoutes.get('/api/devices/:id/power/modes', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  const resolution = c.req.query('resolution') ?? '5min';
  const resolutions = {
    '5min': { bucketMs: 5 * 60_000, maxDays: 1 },
    hour: { bucketMs: 60 * 60_000, maxDays: 7 },
    day: { bucketMs: day, maxDays: 31 },
  } as const;
  if (!Object.hasOwn(resolutions, resolution)) return err(c, 422, 'invalid_resolution');
  const { bucketMs, maxDays } = resolutions[resolution as keyof typeof resolutions];
  const interval = powerPageRange(c, maxDays);
  if (!interval) return err(c, 422, 'invalid_range');
  const { from, to } = interval;
  // A mode is known only at the observation time. Keep sample counts, including
  // unreported modes, without estimating how long a device stayed in a mode.
  const rows = await c.env.DB.prepare(
    `SELECT CAST(observed_at_ms / ? AS INTEGER) * ? AS bucket_ms,
       COALESCE(json_extract(payload_json,'$.data.power.effective_mode'),'unknown') AS mode,
       COUNT(*) AS sample_count
     FROM telemetry_records
     WHERE device_id=? AND kind='health' AND observed_at_ms>=? AND observed_at_ms<?
       AND json_type(payload_json,'$.data.power')='object'
     GROUP BY bucket_ms,mode ORDER BY bucket_ms,mode`,
  )
    .bind(bucketMs, bucketMs, id, from, to)
    .all<{ bucket_ms: number; mode: string; sample_count: number }>();
  const records = new Map<
    number,
    { bucket_ms: number; mode_counts: Record<string, number>; sample_count: number }
  >();
  for (const row of rows.results) {
    const record = records.get(row.bucket_ms) ?? {
      bucket_ms: row.bucket_ms,
      mode_counts: {},
      sample_count: 0,
    };
    record.mode_counts[row.mode] = row.sample_count;
    record.sample_count += row.sample_count;
    records.set(row.bucket_ms, record);
  }
  return c.json({ resolution, bucket_ms: bucketMs, records: [...records.values()] });
});

ownerRoutes.get('/api/devices/:id/power/events', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  const interval = powerPageRange(c);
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
        decoded.kind !== 'power_event' ||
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
    "SELECT record_id,observed_at_ms,payload_json FROM telemetry_records WHERE device_id=? AND kind='power_event' AND observed_at_ms>=? AND observed_at_ms<? AND (observed_at_ms,record_id)>(?,?) ORDER BY observed_at_ms,record_id LIMIT ?",
  )
    .bind(id, from, to, start, recordId, limit + 1)
    .all<{ record_id: string; observed_at_ms: number; payload_json: string }>();
  const page = rows.results.slice(0, limit),
    last = page.at(-1);
  return c.json({
    records: page.map((row) => JSON.parse(row.payload_json)),
    next_cursor:
      rows.results.length > limit && last
        ? btoa(
            encodeURIComponent(
              JSON.stringify({
                id,
                owner: c.get('ownerId'),
                kind: 'power_event',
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

ownerRoutes.get('/api/devices/:id/power/estimate', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  const to = Number(c.req.query('to') ?? Date.now());
  const from = Number(c.req.query('from') ?? to - MAX_POWER_WINDOW_MS);
  const reserveSoc = Number(c.req.query('reserve_soc_pct') ?? 5);
  const now = Date.now();
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    to > now ||
    from < 0 ||
    to <= from ||
    to - from < MIN_POWER_WINDOW_MS ||
    to - from > MAX_POWER_WINDOW_MS ||
    !Number.isFinite(reserveSoc) ||
    reserveSoc < 0 ||
    reserveSoc > 20
  )
    return err(c, 422, 'invalid_estimate_range');
  const rows = await c.env.DB.prepare(
    "SELECT record_id,observed_at_ms,received_at_ms,boot_id,payload_json FROM telemetry_records WHERE device_id=? AND kind='health' AND observed_at_ms>=? AND observed_at_ms<? ORDER BY observed_at_ms,record_id LIMIT ?",
  )
    .bind(id, from, to, POWER_MAX_POINTS + 1)
    .all<PowerPoint>();
  if (rows.results.length > POWER_MAX_POINTS) return err(c, 422, 'estimate_sample_limit');
  return c.json(estimatePower(rows.results, from, to, now, reserveSoc));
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
type ComparisonReceipt = {
  test_run_id: string | null;
  profile_id: string | null;
  received_at_ms: number;
  accepted_count: number;
  duplicate_count: number;
};
const comparisonWindowSchema = z
  .strictObject({
    label: z.string().trim().min(1).max(128),
    from_ms: z.number().int().min(0).max(253402300799999),
    to_ms: z.number().int().min(0).max(253402300799999),
  })
  .refine((window) => window.to_ms > window.from_ms && window.to_ms - window.from_ms <= 30 * day);
type ComparisonWindow = z.infer<typeof comparisonWindowSchema> & { boot_id?: string };

async function comparisonSimDays(c: Context, id: string, from: number | null, to: number | null) {
  if (from === null || to === null || to <= from || to - from > 30 * day) return [];
  const fromDay = Math.floor(from / day) * day;
  const toDay = Math.ceil(to / day) * day;
  // The provider measures the complete SIM's UTC day. Keep assignment and
  // period boundaries visible, and never prorate the provider's byte totals.
  const { results } = await c.env.DB.prepare(
    `SELECT l.line_key,l.display_name,a.from_ms,a.to_ms,u.day_ms,u.upload_bytes,u.download_bytes,u.state
       FROM soracom_line_assignments a JOIN soracom_lines l ON l.line_key=a.line_key
       LEFT JOIN soracom_usage_daily u ON u.line_key=a.line_key AND u.day_ms>=? AND u.day_ms<?
       AND u.day_ms+86400000>a.from_ms AND u.day_ms<COALESCE(a.to_ms,9007199254740991)
       WHERE a.device_id=? AND l.owner_id=? AND a.from_ms<? AND COALESCE(a.to_ms,9007199254740991)>?
       ORDER BY a.from_ms,u.day_ms`,
  )
    .bind(fromDay, toDay, id, c.get('ownerId'), to, from)
    .all<{
      line_key: string;
      display_name: string;
      from_ms: number;
      to_ms: number | null;
      day_ms: number | null;
      upload_bytes: number | null;
      download_bytes: number | null;
      state: 'complete' | 'provisional' | 'missing' | null;
    }>();
  const assignments = new Map<
    string,
    {
      line_key: string;
      display_name: string;
      from_ms: number;
      to_ms: number | null;
      usage: Map<number, (typeof results)[number]>;
    }
  >();
  for (const row of results) {
    const key = JSON.stringify([row.line_key, row.from_ms]);
    let assignment = assignments.get(key);
    if (!assignment) {
      assignment = {
        line_key: row.line_key,
        display_name: row.display_name,
        from_ms: row.from_ms,
        to_ms: row.to_ms,
        usage: new Map(),
      };
      assignments.set(key, assignment);
    }
    if (row.day_ms !== null) assignment.usage.set(row.day_ms, row);
  }
  const days = [];
  for (let dayMs = fromDay; dayMs < toDay; dayMs += day) {
    const matching = [...assignments.values()].filter(
      (assignment) =>
        Math.max(from, dayMs, assignment.from_ms) <
        Math.min(to, dayMs + day, assignment.to_ms ?? Infinity),
    );
    if (!matching.length) {
      days.push({
        day_ms: dayMs,
        line_key: null,
        display_name: null,
        state: 'unassigned',
        upload_bytes: null,
        download_bytes: null,
        whole_day_in_window: false,
      });
      continue;
    }
    const seenLines = new Set<string>();
    for (const assignment of matching) {
      if (seenLines.has(assignment.line_key)) continue;
      seenLines.add(assignment.line_key);
      const usage = assignment.usage.get(dayMs);
      days.push({
        day_ms: dayMs,
        line_key: assignment.line_key,
        display_name: assignment.display_name,
        state: usage?.state ?? 'missing',
        upload_bytes: usage?.upload_bytes ?? null,
        download_bytes: usage?.download_bytes ?? null,
        whole_day_in_window:
          from <= dayMs &&
          to >= dayMs + day &&
          assignment.from_ms <= dayMs &&
          (assignment.to_ms ?? Infinity) >= dayMs + day,
      });
    }
  }
  return days;
}

ownerRoutes.get('/api/devices/:id/network/compare', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  const sampleLimit = Number(c.req.query('sample_limit') ?? 5000);
  if (!Number.isInteger(sampleLimit) || sampleLimit < 1 || sampleLimit > 20000)
    return err(c, 422, 'invalid_sample_limit');
  const auto = c.req.query('auto') === 'true';
  const windowsInput = c.req.query('windows');
  let windows: ComparisonWindow[] | null = null;
  if (windowsInput !== undefined) {
    if (c.req.query('test_run_ids') !== undefined || windowsInput.length > 8192)
      return err(c, 422, 'invalid_comparison_windows');
    let raw: unknown;
    try {
      raw = JSON.parse(windowsInput);
    } catch {
      return err(c, 422, 'invalid_comparison_windows');
    }
    const parsed = z.array(comparisonWindowSchema).min(2).max(8).safeParse(raw);
    if (
      !parsed.success ||
      new Set(parsed.data.map((window) => window.label)).size !== parsed.data.length
    )
      return err(c, 422, 'invalid_comparison_windows');
    windows = parsed.data;
  }
  let autoSelection: Record<string, unknown> | null = null;
  if (auto) {
    if (windowsInput !== undefined || c.req.query('test_run_ids') !== undefined)
      return err(c, 422, 'invalid_comparison_mode');
    const now = Date.now();
    const cutoff = now - 30 * day;
    const modes = [
      { key: 'agnss_only', label: 'A-GNSS単独', pgps: 0 },
      { key: 'pgps_enabled', label: 'A-GNSS + P-GPS', pgps: 1 },
    ];
    const candidates = await Promise.all(
      modes.map(async (mode) => {
        const rows = await c.env.DB.prepare(
          "SELECT boot_id,observed_at_ms FROM telemetry_records WHERE device_id=? AND kind='health' AND observed_at_ms>=? AND observed_at_ms<=? AND json_extract(payload_json,'$.data.gnss_assistance.agnss_enabled')=1 AND json_extract(payload_json,'$.data.gnss_assistance.pgps_enabled')=? ORDER BY observed_at_ms DESC,record_id DESC LIMIT ?",
        )
          .bind(id, cutoff, now, mode.pgps, sampleLimit)
          .all<{ boot_id: string; observed_at_ms: number }>();
        return { key: mode.key, label: mode.label, records: rows.results };
      }),
    );
    const spans = candidates.map((candidate) => {
      const byBoot = new Map<string, typeof candidate.records>();
      for (const record of candidate.records) {
        const records = byBoot.get(record.boot_id) ?? [];
        records.push(record);
        byBoot.set(record.boot_id, records);
      }
      const runs: (typeof candidate.records)[] = [];
      for (const bootRecords of byBoot.values()) {
        bootRecords.sort((a, b) => a.observed_at_ms - b.observed_at_ms);
        let span: typeof bootRecords = [];
        for (const record of bootRecords) {
          // Health is normally recorded every 10–15 minutes; a 30-minute hole marks a new period.
          if (span.length && record.observed_at_ms - span.at(-1)!.observed_at_ms > 30 * 60_000) {
            runs.push(span);
            span = [];
          }
          span.push(record);
        }
        if (span.length) runs.push(span);
      }
      const records =
        runs
          .filter((run) => run.length >= 2 && run.at(-1)!.observed_at_ms > run[0].observed_at_ms)
          .sort((a, b) => b.at(-1)!.observed_at_ms - a.at(-1)!.observed_at_ms)[0] ?? [];
      return {
        ...candidate,
        records,
        from: records[0]?.observed_at_ms,
        to: records.at(-1)?.observed_at_ms,
      };
    });
    const available = spans.filter(
      (span) => span.records.length >= 2 && Number.isFinite(span.from) && Number.isFinite(span.to),
    );
    const rule =
      '直近30日の各構成から、同一起動内で30分以内の間隔で続く2件以上のヘルス観測を選びます。両構成があれば最新の適格期間を同じ長さ（最大24時間）に揃えます。異なる日時・環境での参考比較です。';
    if (available.length) {
      const duration = Math.min(
        24 * 60 * 60_000,
        ...available.map((span) => Math.max(1, span.to! - span.from! + 1)),
      );
      windows = available.map((span) => ({
        label: span.label,
        from_ms: Math.max(span.from!, span.to! - duration + 1),
        to_ms: span.to! + 1,
        boot_id: span.records[0].boot_id,
      }));
      autoSelection = {
        rule,
        lookback_days: 30,
        max_duration_ms: 24 * 60 * 60_000,
        selected_modes: windows.map((window) => window.label),
        missing_modes: modes
          .filter((mode) => !available.some((span) => span.key === mode.key))
          .map((mode) => mode.label),
        minimum_health_records: 2,
      };
    } else {
      autoSelection = {
        rule,
        lookback_days: 30,
        selected_modes: [],
        missing_modes: modes.map((mode) => mode.label),
        minimum_health_records: 2,
        empty_reason: '比較対象となる連続したhealth観測が見つかりません。',
      };
      windows = [];
    }
  }
  const runIds = windows?.map((window) => window.label) ?? [
    ...new Set(
      (c.req.query('test_run_ids') ?? '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
  if (
    (!auto && runIds.length < 2) ||
    runIds.length > 8 ||
    runIds.some((value) => value.length > 128)
  )
    return err(c, 422, 'invalid_test_runs');
  const testRun =
    "COALESCE(json_extract(payload_json,'$.test_run_id'),json_extract(payload_json,'$.data.test_run_id'))";
  const observations = (rows: { payload_json: string }[]) =>
    rows.map(({ payload_json }) => JSON.parse(payload_json));
  const matches = (
    record: { test_run_id?: string; data: { test_run_id?: string } },
    runId: string,
  ) => (record.test_run_id ?? record.data.test_run_id) === runId;
  const sums = (values: number[]) => values.reduce((sum, value) => sum + value, 0);
  const groups: {
    runId: string;
    window: ComparisonWindow | null;
    receipts: ComparisonReceipt[];
    health: any[];
    locations: any[];
  }[] = [];
  if (windows) {
    let receiptCount = 0,
      healthCount = 0,
      locationCount = 0;
    for (const window of windows) {
      const [receiptRows, healthRows, locationRows] = await Promise.all([
        c.env.DB.prepare(
          'SELECT test_run_id,profile_id,received_at_ms,accepted_count,duplicate_count FROM upload_receipts WHERE device_id=? AND received_at_ms>=? AND received_at_ms<? ORDER BY received_at_ms LIMIT ?',
        )
          .bind(id, window.from_ms, window.to_ms, sampleLimit - receiptCount + 1)
          .all<ComparisonReceipt>(),
        c.env.DB.prepare(
          `SELECT payload_json FROM telemetry_records WHERE device_id=? AND kind='health' AND observed_at_ms>=? AND observed_at_ms<? ${window.boot_id ? 'AND boot_id=?' : ''} ORDER BY boot_id,monotonic_ms,record_id LIMIT ?`,
        )
          .bind(
            ...(window.boot_id
              ? [id, window.from_ms, window.to_ms, window.boot_id, sampleLimit - healthCount + 1]
              : [id, window.from_ms, window.to_ms, sampleLimit - healthCount + 1]),
          )
          .all<{ payload_json: string }>(),
        c.env.DB.prepare(
          `SELECT payload_json FROM telemetry_records WHERE device_id=? AND kind='location' AND observed_at_ms>=? AND observed_at_ms<? ${window.boot_id ? 'AND boot_id=?' : ''} LIMIT ?`,
        )
          .bind(
            ...(window.boot_id
              ? [id, window.from_ms, window.to_ms, window.boot_id, sampleLimit - locationCount + 1]
              : [id, window.from_ms, window.to_ms, sampleLimit - locationCount + 1]),
          )
          .all<{ payload_json: string }>(),
      ]);
      receiptCount += receiptRows.results.length;
      healthCount += healthRows.results.length;
      locationCount += locationRows.results.length;
      if (Math.max(receiptCount, healthCount, locationCount) > sampleLimit)
        return err(c, 422, 'comparison_sample_limit_exceeded');
      groups.push({
        runId: window.label,
        window,
        receipts: receiptRows.results,
        health: observations(healthRows.results),
        locations: observations(locationRows.results),
      });
    }
  } else {
    const placeholders = runIds.map(() => '?').join(',');
    const [receiptRows, healthRows, locationRows] = await Promise.all([
      c.env.DB.prepare(
        `SELECT test_run_id,profile_id,received_at_ms,accepted_count,duplicate_count FROM upload_receipts WHERE device_id=? AND test_run_id IN (${placeholders}) ORDER BY test_run_id,received_at_ms LIMIT ?`,
      )
        .bind(id, ...runIds, sampleLimit + 1)
        .all<ComparisonReceipt>(),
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
    if (
      [receiptRows, healthRows, locationRows].some((result) => result.results.length > sampleLimit)
    )
      return err(c, 422, 'comparison_sample_limit_exceeded');
    const healthRecords = observations(healthRows.results);
    const locationRecords = observations(locationRows.results);
    for (const runId of runIds) {
      const receipts = receiptRows.results.filter((record) => record.test_run_id === runId);
      const health = healthRecords.filter((record) => matches(record, runId));
      const locations = locationRecords.filter((record) => matches(record, runId));
      if (receipts.length || health.length || locations.length)
        groups.push({ runId, window: null, receipts, health, locations });
    }
  }
  const comparisons = [];
  for (const { runId, window, receipts, health, locations } of groups) {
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
    const ttff = gnss
      .filter((record) => record.data.status === 'ok')
      .map((record) => record.data.ttff_ms)
      .filter((value) => Number.isFinite(value) && value >= 0)
      .sort((a, b) => a - b);
    const byObserved = health
      .filter((record) => Number.isFinite(record.observed_at_ms))
      .sort((a, b) => a.observed_at_ms - b.observed_at_ms);
    const power = health.map((record) => record.data.power ?? {});
    const currents = power.map((record) => record.battery_current_ma).filter(Number.isFinite);
    const coverage = power.map((record) => record.current_coverage_ratio).filter(Number.isFinite);
    const soc = byObserved.map((record) => record.data.power?.soc_pct).filter(Number.isFinite);
    let dischargeMah = 0,
      dischargeSeconds = 0,
      dischargeWindows = 0;
    const prevHealth = new Map<string, any>();
    // Only estimate consumption across complete, battery-only observation
    // windows with sufficient current and power-source sampling coverage.
    for (const record of health) {
      const previous = prevHealth.get(record.boot_id);
      prevHealth.set(record.boot_id, record);
      const p = record.data.power;
      if (
        !previous ||
        !p ||
        !Number.isFinite(record.monotonic_ms) ||
        !Number.isFinite(previous.monotonic_ms)
      )
        continue;
      const elapsed = (record.monotonic_ms - previous.monotonic_ms) / 1000;
      if (
        elapsed <= 0 ||
        p.power_source !== 'battery' ||
        previous.data.power?.power_source !== 'battery' ||
        p.charging_state !== 'not_charging' ||
        !Number.isFinite(p.battery_current_ma) ||
        p.battery_current_ma < 0 ||
        !Number.isFinite(p.current_coverage_ratio) ||
        p.current_coverage_ratio < 0.9 ||
        !Number.isFinite(p.elapsed_battery_only_s) ||
        p.elapsed_battery_only_s < elapsed * 0.95 ||
        p.elapsed_battery_only_s > elapsed + 1
      )
        continue;
      const seconds = Math.min(elapsed, p.elapsed_battery_only_s);
      dischargeMah += (p.battery_current_ma * seconds) / 3600;
      dischargeSeconds += seconds;
      dischargeWindows++;
    }
    const pgps = health.map((record) => record.data.gnss_assistance?.pgps).filter(Boolean);
    const assistance = health.map((record) => record.data.gnss_assistance).filter(Boolean);
    const agnssFlags = new Set(
      assistance.map((record) => record.agnss_enabled).filter((flag) => typeof flag === 'boolean'),
    );
    const pgpsFlags = new Set(
      assistance.map((record) => record.pgps_enabled).filter((flag) => typeof flag === 'boolean'),
    );
    const runTimes = [...health, ...locations]
      .map((record) => record.observed_at_ms)
      .filter(Number.isFinite);
    const runStart = window?.from_ms ?? (runTimes.length ? Math.min(...runTimes) : null);
    const runEnd = window?.to_ms ?? (runTimes.length ? Math.max(...runTimes) + 1 : null);
    const simDays = await comparisonSimDays(c, id, runStart, runEnd);
    const completeDays = simDays.filter(
      (row) =>
        row.whole_day_in_window &&
        row.state === 'complete' &&
        row.upload_bytes !== null &&
        row.download_bytes !== null,
    );
    comparisons.push({
      test_run_id: runId,
      profile_id: profiles.size === 1 ? [...profiles][0] : profiles.size ? 'mixed' : 'unknown',
      profile_sample_count: profiles.size,
      upload_attempts: receipts.length,
      accepted_count: sums(receipts.map((record) => record.accepted_count)),
      duplicate_count: sums(receipts.map((record) => record.duplicate_count)),
      started_at_ms: window?.from_ms ?? receipts[0]?.received_at_ms ?? null,
      ended_at_ms: window?.to_ms ?? receipts.at(-1)?.received_at_ms ?? null,
      observation_from_ms: runStart,
      observation_to_ms: runEnd,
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
      ttff_ms_median: ttff.length
        ? ttff.length % 2
          ? ttff[Math.floor(ttff.length / 2)]
          : (ttff[ttff.length / 2 - 1] + ttff[ttff.length / 2]) / 2
        : null,
      ttff_ms_p95: ttff.length ? ttff[Math.ceil(0.95 * ttff.length) - 1] : null,
      ttff_sample_count: ttff.length,
      battery_current_ma_avg: currents.length ? sums(currents) / currents.length : null,
      battery_current_sample_count: currents.length,
      current_coverage_avg: coverage.length ? sums(coverage) / coverage.length : null,
      soc_start_pct: soc[0] ?? null,
      soc_end_pct: soc.at(-1) ?? null,
      soc_delta_pct: soc.length > 1 ? soc.at(-1)! - soc[0] : null,
      charging_sample_count: power.filter((record) => record.charging_state === 'charging').length,
      battery_discharge_mah_estimate: dischargeWindows ? dischargeMah : null,
      battery_discharge_seconds: dischargeSeconds,
      battery_discharge_windows: dischargeWindows,
      agnss_enabled: agnssFlags.size === 1 ? [...agnssFlags][0] : null,
      pgps_enabled: pgpsFlags.size === 1 ? [...pgpsFlags][0] : null,
      agnss_mixed: agnssFlags.size > 1,
      pgps_mixed: pgpsFlags.size > 1,
      agnss_provider_started_max: assistance.length
        ? Math.max(...assistance.map((record) => record.provider_started ?? 0))
        : null,
      agnss_assistance_applied_max: assistance.length
        ? Math.max(...assistance.map((record) => record.assistance_applied ?? 0))
        : null,
      agnss_provider_uncertain_max: assistance.length
        ? Math.max(...assistance.map((record) => record.provider_uncertain ?? 0))
        : null,
      pgps_cache_ready_observed: pgps.length
        ? pgps.some((record) => record.cache_ready === true)
        : null,
      pgps_fill_started_max: pgps.length
        ? Math.max(...pgps.map((record) => record.fill_started ?? 0))
        : null,
      pgps_fill_stored_max: pgps.length
        ? Math.max(...pgps.map((record) => record.fill_stored ?? 0))
        : null,
      pgps_fill_failed_max: pgps.length
        ? Math.max(...pgps.map((record) => record.fill_failed ?? 0))
        : null,
      pgps_inject_applied_max: pgps.length
        ? Math.max(...pgps.map((record) => record.inject_applied ?? 0))
        : null,
      pgps_inject_failed_max: pgps.length
        ? Math.max(...pgps.map((record) => record.inject_failed ?? 0))
        : null,
      sim_usage_days: simDays,
      sim_usage_complete_day_count: completeDays.length,
      sim_usage_complete_day_bytes: completeDays.length
        ? sums(completeDays.map((row) => row.upload_bytes! + row.download_bytes!))
        : null,
      sim_usage_utc_days: [
        ...new Set(simDays.map((row) => new Date(row.day_ms).toISOString().slice(0, 10))),
      ],
    });
  }
  return c.json({
    test_run_ids: runIds,
    comparison_mode: auto ? 'auto' : windows ? 'windows' : 'test_runs',
    ...(auto ? { auto_selection: autoSelection } : {}),
    comparisons,
  });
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
      'motion_summary',
      'motion_event',
      'location_gap_event',
    ].includes(kind)
  )
    return err(c, 422, 'invalid_kind');
  if (
    ['motion_summary', 'motion_event', 'location_gap_event'].includes(kind) &&
    c.env.MOTION_TELEMETRY_ENABLED !== 'true'
  )
    return err(c, 404, 'motion_telemetry_disabled');
  const rows = await c.env.DB.prepare(
    'SELECT record_id,received_at_ms,payload_json FROM telemetry_records WHERE device_id=? AND kind=? AND observed_at_ms IS NULL AND record_id>? ORDER BY record_id LIMIT 501',
  )
    .bind(id, kind, c.req.query('after') ?? '')
    .all<{ record_id: string; received_at_ms: number; payload_json: string }>();
  const records = rows.results.slice(0, 500).map((r) => ({
    ...JSON.parse(r.payload_json),
    received_at_ms: r.received_at_ms,
  }));
  return c.json({ records, next_cursor: rows.results.length > 500 ? records.at(-1).id : null });
});
ownerRoutes.get('/api/devices/:id/config', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  const row = await ownerConfig(c, id);
  c.header('ETag', etag(row.version));
  return c.json(row);
});
ownerRoutes.put('/api/devices/:id/config', async (c) => {
  const id = c.req.param('id');
  if (!(await own(c, id))) return err(c, 404, 'device_not_found');
  const previous = await ownerConfig(c, id);
  if (c.req.header('If-Match') !== etag(previous.version))
    return err(c, 412, 'config_version_conflict');
  const parsed = configSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return err(c, 422, 'invalid_config');
  const { high_accuracy_duration_s, ...configValues } = parsed.data;
  const cadence = {
    adaptive_stationary_gps_interval_s:
      parsed.data.adaptive_stationary_gps_interval_s ?? previous.adaptive_stationary_gps_interval_s,
    adaptive_walking_gps_interval_s:
      parsed.data.adaptive_walking_gps_interval_s ?? previous.adaptive_walking_gps_interval_s,
    adaptive_cycling_gps_interval_s:
      parsed.data.adaptive_cycling_gps_interval_s ?? previous.adaptive_cycling_gps_interval_s,
    adaptive_vehicle_gps_interval_s:
      parsed.data.adaptive_vehicle_gps_interval_s ?? previous.adaptive_vehicle_gps_interval_s,
    adaptive_long_stationary_after_s:
      parsed.data.adaptive_long_stationary_after_s ?? previous.adaptive_long_stationary_after_s,
  };
  if (
    !previous.adaptive_schedule_supported &&
    (Object.keys(cadence) as Array<keyof typeof cadence>).some(
      (key) => cadence[key] !== previous[key],
    )
  )
    return err(c, 422, 'adaptive_schedule_unsupported');
  const configJson = {
    ...configValues,
    ...cadence,
    high_accuracy_until_ms:
      parsed.data.mode === 'high_accuracy'
        ? Date.now() + (high_accuracy_duration_s ?? 3600) * 1000
        : 0,
  };
  const r = await c.env.DB.prepare(
    'INSERT INTO device_config(device_id,version,config_json,created_at_ms) VALUES(?,?,?,?) ON CONFLICT(device_id) DO UPDATE SET version=excluded.version,config_json=excluded.config_json,created_at_ms=excluded.created_at_ms WHERE device_config.version=?',
  )
    .bind(id, previous.version + 1, JSON.stringify(configJson), Date.now(), previous.version)
    .run();
  if (r.meta.changes !== 1) return err(c, 412, 'config_version_conflict');
  c.header('ETag', etag(previous.version + 1));
  return c.json(await ownerConfig(c, id));
});
deviceConfigRoutes.get('/v1/devices/:id/config', async (c) => {
  const row = await config(c, c.req.param('id'));
  c.header('ETag', etag(row.version));
  if (c.req.header('If-None-Match') === etag(row.version)) return c.body(null, 304);
  const legacyRow = { ...row };
  for (const key of Object.keys(adaptiveCadenceDefaults)) delete legacyRow[key];
  return c.json(legacyRow);
});
// Device JWTs bind the HTTP method and raw body. Keep GET above for legacy
// clients, and offer the authenticated POST shape used by production firmware.
deviceConfigRoutes.post('/v1/devices/:id/config', async (c) => {
  const parsed = configPollSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return err(c, 422, 'invalid_config_poll');
  // Zephyr's pinned JSON decoder rejects null tokens even in unknown fields.
  // Return only the settings the device consumes; owner/legacy GET retains ACK metadata.
  const row = await config(c, c.req.param('id'));
  return c.json({
    version: row.version,
    mode: row.mode,
    automatic_enabled: row.automatic_enabled,
    gps_interval_s: row.gps_interval_s,
    env_interval_s: row.env_interval_s,
    upload_interval_s: row.upload_interval_s,
    fallback_cooldown_s: row.fallback_cooldown_s,
    daily_fallback_budget: row.daily_fallback_budget,
    monthly_fallback_budget: row.monthly_fallback_budget,
    high_accuracy_until_ms: row.high_accuracy_until_ms,
    ...(parsed.data.adaptive_schedule_supported
      ? {
          adaptive_stationary_gps_interval_s: row.adaptive_stationary_gps_interval_s,
          adaptive_walking_gps_interval_s: row.adaptive_walking_gps_interval_s,
          adaptive_cycling_gps_interval_s: row.adaptive_cycling_gps_interval_s,
          adaptive_vehicle_gps_interval_s: row.adaptive_vehicle_gps_interval_s,
          adaptive_long_stationary_after_s: row.adaptive_long_stationary_after_s,
        }
      : {}),
  });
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
  const storedKind = spec.kind === 'power' ? 'health' : spec.kind;
  const powerFilter =
    spec.kind === 'power' ? " AND json_type(payload_json,'$.data.power')='object'" : '';
  const rows = await c.env.DB.prepare(
    `SELECT payload_json FROM telemetry_records WHERE device_id=? AND kind=? AND observed_at_ms>=? AND observed_at_ms<?${powerFilter} ORDER BY observed_at_ms,record_id LIMIT 10001`,
  )
    .bind(id, storedKind, spec.from, spec.to)
    .all<{ payload_json: string }>();
  if (rows.results.length > 10000) return err(c, 422, 'export_row_limit');
  const job = crypto.randomUUID(),
    key = `exports/${job}`,
    file = encodeExport(
      rows.results.map((r) => {
        const record = JSON.parse(r.payload_json);
        return spec.kind === 'power'
          ? { ...record, kind: 'power', data: record.data.power }
          : record;
      }),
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
