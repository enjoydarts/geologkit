import { Hono } from 'hono';
import { telemetrySchema } from '@geologkit/contracts';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { ownerRoutes, deviceConfigRoutes } from './routes';
import { digest } from './digest';
import type { EmailServiceBinding } from './cloud-budget-email';
import { authenticateDeviceJwt, enrollDeviceIdentity } from './device-identity';
import { nrfCloudC2cRoutes } from './nrf-cloud-c2c';
import { invoiceRoutes } from './nrf-cloud-invoices';
import {
  authenticatePasskeySession,
  passkeyOwnerRoutes,
  passkeyPublicRoutes,
  passkeySessionToken,
} from './passkeys';
import { routeRecoveryRoutes } from './route-recovery-routes';
import { archiveRoutes } from './archive-routes';
import { firmwareReleaseRoutes } from './firmware-releases';
import { japaneseReverseGeocodeRoutes } from './reverse-geocode-japanese';
import { mcpAuthRoutes } from './mcp-auth';
import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';

import { getSimUsage, simUsageInputSchema } from './soracom-usage';
export type Env = {
  DB: D1Database;
  OAUTH_KV?: KVNamespace;
  OAUTH_PROVIDER?: OAuthHelpers;
  MCP_ENABLED?: string;
  MCP_PUBLIC_ORIGIN?: string;
  MCP_APP_ORIGIN?: string;
  EXPORTS?: R2Bucket;
  ACCESS_JWKS?: string;
  ACCESS_ISSUER?: string;
  ACCESS_AUDIENCE?: string;
  OWNER_AUTH_MODE?: string;
  LOCAL_OWNER_ID?: string;
  LOCAL_OWNER_TOKEN?: string;
  LOCAL_MODE?: string;
  MOTION_TELEMETRY_ENABLED?: string;
  POWER_TELEMETRY_ENABLED?: string;
  EMAIL?: EmailServiceBinding;
  ALERT_FROM?: string;
  ALERT_TO?: string;
  ALERT_THRESHOLDS?: string;
  NRF_CLOUD_OAT?: string;
  NRF_CLOUD_ORGANIZATION?: string;
  NRF_CLOUD_PROJECT?: string;
  NRF_CLOUD_SHADOW_READ_ENABLED?: string;
  NRF_CLOUD_SHADOW_READ_OAT?: string;
  PASSKEY_ORIGIN?: string;
  PASSKEY_SETUP_CONFIG?: string;
  FOTA_ENABLED?: string;
  FOTA_RELEASE_PUBLIC_KEY?: string;
  SORACOM_USAGE_ENABLED?: string;
  SORACOM_USAGE_CONFIG?: string;
  SORACOM_AUTH_KEY_ID?: string;
  SORACOM_AUTH_KEY?: string;
};
export type Vars = { ownerId: string; deviceId?: string };
const app = new Hono<{ Bindings: Env; Variables: Vars }>();
const error = (
  c: import('hono').Context,
  status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 503,
  code: string,
  message: string,
) => c.json({ code, message, request_id: crypto.randomUUID() }, status);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => JSON.stringify(key) + ':' + canonical(item))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}
function bearer(value: string | undefined) {
  return value?.match(/^Bearer ([^\s]+)$/i)?.[1] ?? '';
}
app.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  await next();
});
app.onError((_err, c) => {
  c.header('Retry-After', '30');
  return error(c, 503, 'storage_unavailable', 'Retry later');
});
app.get('/health', (c) => c.json({ ok: true }));
app.route('/', passkeyPublicRoutes);
app.use('/api/*', async (c, next) => {
  const token =
    bearer(c.req.header('Authorization')) || c.req.header('Cf-Access-Jwt-Assertion') || '';
  const sessionOwner = await authenticatePasskeySession(c.env, c.req.header('Authorization'));
  if (sessionOwner) {
    if (
      !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) &&
      c.req.header('X-GeoLogKit-Origin') !== c.env.PASSKEY_ORIGIN
    )
      return error(c, 403, 'invalid_origin', 'Origin rejected');
    c.set('ownerId', sessionOwner);
  } else if (
    passkeySessionToken(c.req.header('Authorization')) &&
    !c.req.header('Cf-Access-Jwt-Assertion')
  ) {
    return error(c, 401, 'unauthorized', 'Authentication required');
  } else if (c.env.OWNER_AUTH_MODE === 'passkey') {
    return error(c, 401, 'unauthorized', 'Authentication required');
  } else if (c.env.ACCESS_JWKS && c.env.ACCESS_ISSUER && c.env.ACCESS_AUDIENCE) {
    try {
      const jwks = createRemoteJWKSet(new URL(c.env.ACCESS_JWKS));
      const { payload } = await jwtVerify(token, jwks, {
        issuer: c.env.ACCESS_ISSUER,
        audience: c.env.ACCESS_AUDIENCE,
        requiredClaims: ['sub', 'exp'],
      });
      if (typeof payload.sub !== 'string') throw Error();
      c.set('ownerId', payload.sub);
    } catch {
      return error(c, 401, 'unauthorized', 'Authentication required');
    }
  } else if (
    c.env.LOCAL_MODE === 'true' &&
    c.env.LOCAL_OWNER_ID &&
    c.env.LOCAL_OWNER_TOKEN &&
    token === c.env.LOCAL_OWNER_TOKEN
  ) {
    c.set('ownerId', c.env.LOCAL_OWNER_ID);
  } else return error(c, 401, 'unauthorized', 'Authentication required');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
    const origin = c.req.header('Origin');
    if (origin && origin !== new URL(c.req.url).origin)
      return error(c, 403, 'invalid_origin', 'Origin rejected');
  }
  await next();
});
app.use('/v1/devices/:id/*', async (c, next) => {
  const id = c.req.param('id'),
    token = bearer(c.req.header('Authorization'));
  if (!uuid.test(id)) return error(c, 400, 'invalid_device_id', 'Invalid device ID');
  if (!token || token.length < 43 || token.length > 2048)
    return error(c, 401, 'unauthorized', 'Invalid token');
  let device: { id: string; revoked_at_ms: number | null; expires_at_ms: number | null } | null =
    null;
  if (token.length <= 512) {
    const hash = await digest(token);
    device = await c.env.DB.prepare(
      'SELECT d.id,d.revoked_at_ms,t.expires_at_ms FROM device_tokens t JOIN devices d ON d.id=t.device_id WHERE t.token_hash=?',
    )
      .bind(hash)
      .first<{ id: string; revoked_at_ms: number | null; expires_at_ms: number | null }>();
  }
  const now = Date.now();
  const identityPath = new URL(c.req.url).pathname === `/v1/devices/${id}/identity`;
  const legacyValid =
    device &&
    device.id === id &&
    device.revoked_at_ms === null &&
    (device.expires_at_ms === null || device.expires_at_ms > now);
  if (device && device.id !== id) return error(c, 403, 'forbidden', 'Device unavailable');
  if (!legacyValid) {
    if (identityPath) return error(c, 401, 'unauthorized', 'Legacy authentication required');
    if (
      device &&
      (device.revoked_at_ms !== null ||
        (device.expires_at_ms !== null && device.expires_at_ms <= now))
    )
      return error(c, 403, 'forbidden', 'Device unavailable');
    try {
      const body = await readBoundedBytes(c.req.raw.clone());
      const url = new URL(c.req.url);
      const routeSuffix = `${url.pathname.slice(`/v1/devices/${id}`.length)}${url.search}`;
      const valid = await authenticateDeviceJwt(
        c.env.DB,
        id,
        token,
        c.req.method,
        routeSuffix,
        body,
        now,
      );
      if (!valid) return error(c, 401, 'unauthorized', 'Invalid token');
    } catch (e) {
      return e instanceof RangeError
        ? error(c, 413, 'too_large', 'Request too large')
        : error(c, 401, 'unauthorized', 'Invalid token');
    }
  }
  c.set('deviceId', id);
  await next();
});
app.post('/v1/devices/:id/identity', async (c) => {
  let input: unknown;
  try {
    const raw = await readBounded(c.req.raw);
    input = JSON.parse(raw);
  } catch (e) {
    return e instanceof RangeError
      ? error(c, 413, 'too_large', 'Request too large')
      : error(c, 400, 'invalid_json', 'Invalid JSON');
  }
  const result = await enrollDeviceIdentity(c.env.DB, c.get('deviceId')!, input);
  if (!result.ok) {
    if (result.code === 'identity_already_bound')
      return error(c, 409, result.code, 'Identity already bound');
    if (result.code === 'invalid_identity_proof')
      return error(c, 401, result.code, 'Invalid identity proof');
    return error(c, 422, result.code, 'Invalid identity');
  }
  return c.json({ auth_method: 'modem_es256', ...result }, result.duplicate ? 200 : 201);
});
app.delete('/api/devices/:id/identity', async (c) => {
  const id = c.req.param('id');
  if (!uuid.test(id)) return error(c, 400, 'invalid_device_id', 'Invalid device ID');
  const now = Date.now();
  const result = await c.env.DB.prepare(
    `UPDATE device_auth_keys SET revoked_at_ms=?
    WHERE device_id=? AND revoked_at_ms IS NULL AND EXISTS (
      SELECT 1 FROM devices WHERE devices.id=device_auth_keys.device_id AND devices.owner_id=?
        AND devices.revoked_at_ms IS NULL
    )`,
  )
    .bind(now, id, c.get('ownerId'))
    .run();
  if (!result.meta.changes) return error(c, 404, 'identity_not_found', 'Identity unavailable');
  return c.json({ revoked: true, revoked_at_ms: now });
});
app.get('/api/devices/:id/identity', async (c) => {
  const id = c.req.param('id');
  if (!uuid.test(id)) return error(c, 400, 'invalid_device_id', 'Invalid device ID');
  const device = await c.env.DB.prepare(
    `SELECT id FROM devices
    WHERE id=? AND owner_id=? AND revoked_at_ms IS NULL`,
  )
    .bind(id, c.get('ownerId'))
    .first<{ id: string }>();
  if (!device) return error(c, 404, 'device_not_found', 'Device unavailable');
  const key = await c.env.DB.prepare(
    `SELECT key_version,created_at_ms,revoked_at_ms
    FROM device_auth_keys WHERE device_id=? ORDER BY key_version DESC LIMIT 1`,
  )
    .bind(id)
    .first<{ key_version: number; created_at_ms: number; revoked_at_ms: number | null }>();
  return c.json({
    active: key?.revoked_at_ms === null,
    key_version: key?.key_version ?? null,
    enrolled_at_ms: key?.created_at_ms ?? null,
    revoked_at_ms: key?.revoked_at_ms ?? null,
  });
});
async function readBounded(request: Request) {
  if (Number(request.headers.get('Content-Length') ?? 0) > 65536) throw new RangeError();
  const reader = request.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let total = 0;
  let raw = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 65536) {
        await reader.cancel();
        throw new RangeError();
      }
      raw += decoder.decode(value, { stream: true });
    }
    return raw + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}
async function readBoundedBytes(request: Request): Promise<Uint8Array> {
  if (Number(request.headers.get('Content-Length') ?? 0) > 65536) throw new RangeError();
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 65536) {
        await reader.cancel();
        throw new RangeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}
app.post('/v1/devices/:id/telemetry', async (c) => {
  const device = c.req.param('id');
  const minute = Math.floor(Date.now() / 60000) * 60000;
  const rate = await c.env.DB.prepare(
    'INSERT INTO device_ingest_rate(device_id,bucket_ms,requests) VALUES(?,?,1) ON CONFLICT(device_id) DO UPDATE SET bucket_ms=excluded.bucket_ms,requests=CASE WHEN bucket_ms=excluded.bucket_ms THEN requests+1 ELSE 1 END WHERE bucket_ms<>excluded.bucket_ms OR requests<30',
  )
    .bind(device, minute)
    .run();
  if (!rate.meta.changes) {
    c.header('Retry-After', String(Math.max(1, Math.ceil((minute + 60000 - Date.now()) / 1000))));
    return error(c, 429, 'rate_limited', 'Retry later');
  }

  if (c.req.header('Content-Encoding') && c.req.header('Content-Encoding') !== 'identity')
    return error(c, 400, 'unsupported_encoding', 'Compression unsupported');
  if (!c.req.header('Content-Type')?.startsWith('application/json'))
    return error(c, 400, 'invalid_content_type', 'JSON required');
  let raw: string;
  try {
    raw = await readBounded(c.req.raw);
  } catch (e) {
    return e instanceof RangeError
      ? error(c, 413, 'too_large', 'Request too large')
      : error(c, 400, 'invalid_json', 'Invalid body');
  }
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return error(c, 400, 'invalid_json', 'Invalid JSON');
  }
  const parsed = telemetrySchema.safeParse(input);
  if (!parsed.success) return error(c, 422, 'invalid_payload', 'Invalid telemetry payload');
  const batch = parsed.data;
  const motionKinds = new Set(['motion_summary', 'motion_event', 'location_gap_event']);
  if (
    c.env.MOTION_TELEMETRY_ENABLED !== 'true' &&
    batch.records.some((rec) => motionKinds.has(rec.kind))
  )
    return error(c, 422, 'motion_telemetry_disabled', 'Motion telemetry is disabled');
  const hasPowerTelemetry = batch.records.some(
    (rec) => rec.kind === 'power_event' || (rec.kind === 'health' && rec.data.power !== undefined),
  );
  if (c.env.POWER_TELEMETRY_ENABLED !== 'true' && hasPowerTelemetry)
    return error(c, 422, 'power_telemetry_disabled', 'Power telemetry is disabled');
  const ids = new Set<string>();
  const records = [];
  const received = Date.now();
  const receiptId = crypto.randomUUID();
  for (const rec of batch.records) {
    if (ids.has(rec.id)) return error(c, 422, 'duplicate_id', 'Repeated record ID');
    if (rec.observed_at_ms !== null && rec.observed_at_ms > received + 86400000)
      return error(c, 422, 'future_timestamp', 'Invalid observed time');
    ids.add(rec.id);
    const payload = canonical(rec);
    records.push({ rec, payload, digest: await digest(payload) });
  }
  const archivedDuplicates = new Set<string>();
  for (let offset = 0; offset < records.length; offset += 90) {
    const chunk = records.slice(offset, offset + 90);
    const slots = chunk.map(() => '?').join(',');
    const archived = await c.env.DB.prepare(
      `SELECT record_id,record_digest FROM archived_segment_records WHERE device_id=? AND record_id IN (${slots})`,
    )
      .bind(device, ...chunk.map((record) => record.rec.id))
      .all<{ record_id: string; record_digest: string }>();
    const byId = new Map(archived.results.map((row) => [row.record_id, row.record_digest]));
    for (const record of chunk) {
      const archivedDigest = byId.get(record.rec.id);
      if (archivedDigest === undefined) continue;
      if (archivedDigest !== record.digest)
        return error(c, 409, 'id_collision', 'Record ID payload conflict');
      archivedDuplicates.add(record.rec.id);
    }
  }
  const toInsert = records.filter((record) => !archivedDuplicates.has(record.rec.id));
  const statements = toInsert.map((x) =>
    c.env.DB.prepare(
      'INSERT INTO telemetry_records(device_id,record_id,kind,observed_at_ms,received_at_ms,boot_id,monotonic_ms,time_quality,digest,payload_json,ingest_receipt_id) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(device_id,record_id) DO NOTHING',
    ).bind(
      device,
      x.rec.id,
      x.rec.kind,
      x.rec.observed_at_ms,
      received,
      x.rec.boot_id,
      x.rec.monotonic_ms,
      x.rec.time_quality,
      x.digest,
      x.payload,
      receiptId,
    ),
  );
  statements.push(
    c.env.DB.prepare(
      'UPDATE devices SET last_seen_ms=MAX(COALESCE(last_seen_ms,0),?),firmware_version=? WHERE id=?',
    ).bind(received, batch.firmware_version, device),
  );
  const p = batch.uplink;
  statements.push(
    c.env.DB.prepare(
      'INSERT INTO upload_receipts(id,device_id,received_at_ms,profile_id,serving_plmn,rat,test_run_id,accepted_count,duplicate_count) VALUES(?,?,?,?,?,?,?,?,?)',
    ).bind(
      receiptId,
      device,
      received,
      p?.profile_id ?? null,
      p?.serving_plmn ?? null,
      p?.rat ?? null,
      p?.test_run_id ?? null,
      0,
      records.length,
    ),
  );
  // Count only records committed by this receipt. Each bounded PK lookup uses
  // at most 94 record IDs, so no statement exceeds D1's parameter limit.
  for (let offset = 0; offset < toInsert.length; offset += 94) {
    const chunk = toInsert.slice(offset, offset + 94);
    const slots = chunk.map(() => '?').join(',');
    const countSql = `SELECT COUNT(*) FROM telemetry_records WHERE device_id=? AND ingest_receipt_id=? AND record_id IN (${slots})`;
    statements.push(
      c.env.DB.prepare(
        `UPDATE upload_receipts SET accepted_count=accepted_count+(${countSql}) WHERE id=?`,
      ).bind(device, receiptId, ...chunk.map((x) => x.rec.id), receiptId),
    );
  }
  statements.push(
    c.env.DB.prepare(
      'UPDATE upload_receipts SET duplicate_count=duplicate_count-accepted_count WHERE id=?',
    ).bind(receiptId),
  );
  let results;
  try {
    results = await c.env.DB.batch(statements);
  } catch (e) {
    if (String(e).includes('record_id_collision'))
      return error(c, 409, 'id_collision', 'Record ID payload conflict');
    c.header('Retry-After', '30');
    return error(c, 503, 'storage_unavailable', 'Retry request');
  }
  const accepted: string[] = [],
    duplicates: string[] = [];
  const acceptedIds = new Set<string>();
  toInsert.forEach((record, i) => {
    if ((results[i]?.meta?.changes ?? 0) > 0) acceptedIds.add(record.rec.id);
  });
  records.forEach((record) =>
    (acceptedIds.has(record.rec.id) ? accepted : duplicates).push(record.rec.id),
  );
  return c.json({
    schema_version: 1,
    batch_id: batch.batch_id,
    accepted,
    duplicates,
    server_time_ms: received,
  });
});
app.get('/api/devices/:id/sim-usage', async (c) => {
  const daily = c.req.query('include_daily');
  if (daily !== undefined && daily !== 'true' && daily !== 'false')
    return error(c, 422, 'invalid_query', 'Invalid include_daily');
  const parsed = simUsageInputSchema.safeParse({
    device_id: c.req.param('id'),
    month: c.req.query('month'),
    include_daily: daily === 'true',
  });
  if (!parsed.success) return error(c, 422, 'invalid_query', 'Invalid SIM usage query');
  try {
    const data = await getSimUsage(
      c.env.DB,
      c.get('ownerId'),
      parsed.data.device_id,
      parsed.data.month,
      parsed.data.include_daily,
      c.env,
    );
    if (data.status === 'device_unavailable')
      return error(c, 404, 'device_not_found', 'Device not found');
    return c.json(data);
  } catch (cause) {
    if (cause instanceof Error && cause.message === 'invalid_month')
      return error(c, 422, 'invalid_month', 'Invalid month');
    throw cause;
  }
});
app.route('/', ownerRoutes);
app.route('/', routeRecoveryRoutes);
app.route('/', archiveRoutes);
app.route('/', deviceConfigRoutes);
app.route('/', nrfCloudC2cRoutes);
app.route('/', invoiceRoutes);
app.route('/', passkeyOwnerRoutes);
app.route('/', firmwareReleaseRoutes);
app.route('/', japaneseReverseGeocodeRoutes);
app.route('/', mcpAuthRoutes);
export default app;
