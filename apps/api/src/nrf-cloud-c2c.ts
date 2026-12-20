import { Hono } from 'hono';
import { z } from 'zod';
import { recordSchema } from '@geologkit/contracts';
import type { Env, Vars } from './index';
import { getNrfCloudSettings } from './cloud-usage';
import { reverseGeocode } from './nrf-cloud-location';
import { notifyOwnerCloudBudget } from './cloud-budget-notifications';
import { readBoundedJson } from './bounded-json';

const meter = 'reverse_geocoding_request';
const requestSchema = z.strictObject({
  request_id: z.string().uuid(),
  consent: z.literal(true),
  requery: z.boolean().default(false),
});
const safeSlug = /^[A-Za-z0-9_-]{1,128}$/;

type ReverseRequest = {
  request_id: string;
  location_record_id: string;
  attempt_id: string;
  status: string;
};

/** Atomically reserve one C2C unit in the existing organization ledger. The
 * request row provides idempotency and a per-location single-flight lock. */
export async function reserveReverseRequest(
  db: D1Database,
  input: {
    ownerId: string;
    deviceId: string;
    recordId: string;
    requestId: string;
    requery: boolean;
  },
  now = Date.now(),
) {
  const { ownerId, deviceId, recordId, requestId } = input;
  const find = () =>
    db
      .prepare(
        'SELECT request_id,location_record_id,attempt_id,status FROM nrf_cloud_reverse_requests WHERE device_id=? AND owner_id=? AND request_id=?',
      )
      .bind(deviceId, ownerId, requestId)
      .first<ReverseRequest>();
  const previous = await find();
  if (previous)
    return previous.location_record_id === recordId
      ? { ok: false as const, code: 'duplicate_request', previous }
      : { ok: false as const, code: 'idempotency_conflict' };
  if (input.requery) {
    // A terminated Worker may leave the outcome unknown. After a bounded
    // grace period an explicit new lookup can proceed, but the old unit
    // stays uncertain in the ledger and is never automatically resent.
    const cutoff = now - 120000;
    await db.batch([
      db
        .prepare(
          `UPDATE nrf_cloud_usage_attempts SET status='uncertain',updated_at_ms=?
        WHERE owner_id=? AND status IN ('reserved','dispatched') AND attempt_id IN (
          SELECT attempt_id FROM nrf_cloud_reverse_requests WHERE owner_id=? AND device_id=? AND location_record_id=? AND status='pending' AND updated_at_ms<=?)`,
        )
        .bind(now, ownerId, ownerId, deviceId, recordId, cutoff),
      db
        .prepare(
          `UPDATE nrf_cloud_reverse_requests SET status='uncertain',updated_at_ms=? WHERE owner_id=? AND device_id=? AND location_record_id=? AND status='pending' AND updated_at_ms<=?`,
        )
        .bind(now, ownerId, deviceId, recordId, cutoff),
    ]);
  }
  const grantId = crypto.randomUUID(),
    attemptId = crypto.randomUUID();
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO nrf_cloud_usage_grants(
        grant_id,owner_id,device_id,meter_key,period_start_ms,period_end_ms,expires_at_ms,
        max_total,max_per_day,grant_version,fallback_cooldown_s,rate_card_version,policy_version,
        unit_rate_micro_usd,reserved_micro_usd,created_at_ms,active_slot)
        SELECT ?,s.owner_id,?,r.meter_key,s.period_start_ms,s.period_end_ms,MIN(s.period_end_ms,?+86400000),
          1,1,COALESCE((SELECT MAX(g.grant_version) FROM nrf_cloud_usage_grants g
            WHERE g.device_id=? AND g.meter_key=r.meter_key AND g.period_start_ms=s.period_start_ms AND g.period_end_ms=s.period_end_ms),0)+1,
          900,s.rate_card_version,s.policy_version,r.rate_micro_usd,r.rate_micro_usd,?,NULL
        FROM nrf_cloud_owner_settings s
        JOIN nrf_cloud_rate_cards r ON r.version=s.rate_card_version AND r.meter_key=? AND r.provisional=0
        JOIN devices d ON d.id=? AND d.owner_id=s.owner_id AND d.revoked_at_ms IS NULL
        JOIN telemetry_records t ON t.device_id=d.id AND t.record_id=? AND t.kind='location'
        JOIN nrf_cloud_plan_meters pm ON pm.plan=s.plan AND pm.meter_key=r.meter_key AND pm.entitled=1
        WHERE s.owner_id=? AND s.plan='pro' AND s.c2c_enabled=1 AND s.c2c_consent=1
          AND s.rates_confirmed=1 AND s.confirmed_at_ms>=?-2592000000
          AND s.period_start_ms<=? AND s.period_end_ms>?
          AND (s.enforcement='warn_only' OR (SELECT COUNT(*) FROM nrf_cloud_usage_attempts a
            WHERE a.owner_id=s.owner_id AND a.meter_key=r.meter_key AND a.created_at_ms>=? AND a.created_at_ms<?)<pm.daily_cap)
          AND (?=1 OR NOT EXISTS(SELECT 1 FROM nrf_cloud_reverse_requests q WHERE q.device_id=d.id AND q.location_record_id=t.record_id))`,
        )
        .bind(
          grantId,
          deviceId,
          now,
          deviceId,
          now,
          meter,
          deviceId,
          recordId,
          ownerId,
          now,
          now,
          now,
          Math.floor(now / 86400000) * 86400000,
          Math.floor(now / 86400000) * 86400000 + 86400000,
          input.requery ? 1 : 0,
        ),
      db
        .prepare(
          `INSERT INTO nrf_cloud_usage_attempts(attempt_id,owner_id,device_id,grant_id,request_id,meter_key,units,rate_micro_usd,estimated_micro_usd,status,created_at_ms,updated_at_ms)
        VALUES(?,?,?,?,?,?,1,(SELECT unit_rate_micro_usd FROM nrf_cloud_usage_grants WHERE grant_id=?),(SELECT unit_rate_micro_usd FROM nrf_cloud_usage_grants WHERE grant_id=?),'reserved',?,?)`,
        )
        .bind(attemptId, ownerId, deviceId, grantId, requestId, meter, grantId, grantId, now, now),
      db
        .prepare(
          `INSERT INTO nrf_cloud_reverse_requests(device_id,owner_id,request_id,location_record_id,attempt_id,status,created_at_ms,updated_at_ms)
        VALUES(?,?,?,?,?,'pending',?,?)`,
        )
        .bind(deviceId, ownerId, requestId, recordId, attemptId, now, now),
      db
        .prepare(
          `INSERT INTO nrf_cloud_usage_audit(id,owner_id,action,object_id,version,created_at_ms)
        SELECT ?,owner_id,'grant_issued',grant_id,policy_version,? FROM nrf_cloud_usage_grants WHERE grant_id=?`,
        )
        .bind(crypto.randomUUID(), now, grantId),
    ]);
  } catch {
    const raced = await find();
    if (raced)
      return raced.location_record_id === recordId
        ? { ok: false as const, code: 'duplicate_request', previous: raced }
        : { ok: false as const, code: 'idempotency_conflict' };
    const last = await db
      .prepare(
        'SELECT request_id,location_record_id,attempt_id,status FROM nrf_cloud_reverse_requests WHERE device_id=? AND owner_id=? AND location_record_id=? ORDER BY created_at_ms DESC LIMIT 1',
      )
      .bind(deviceId, ownerId, recordId)
      .first<ReverseRequest>();
    if (last && (!input.requery || last.status === 'pending'))
      return {
        ok: false as const,
        code: last.status === 'pending' ? 'request_pending' : 'requery_required',
        previous: last,
      };
    return { ok: false as const, code: 'reservation_denied' };
  }
  const rate = await db
    .prepare('SELECT estimated_micro_usd FROM nrf_cloud_usage_attempts WHERE attempt_id=?')
    .bind(attemptId)
    .first<{ estimated_micro_usd: number }>();
  return { ok: true as const, attemptId, estimatedUsd: (rate?.estimated_micro_usd ?? 0) / 1e6 };
}

export const nrfCloudC2cRoutes = new Hono<{ Bindings: Env; Variables: Vars }>();
nrfCloudC2cRoutes.get('/api/settings/nrf-cloud/c2c', async (c) => {
  const { plan } = await getNrfCloudSettings(c.env.DB, c.get('ownerId'));
  return c.json({
    configured: Boolean(
      c.env.NRF_CLOUD_OAT && c.env.NRF_CLOUD_ORGANIZATION && c.env.NRF_CLOUD_PROJECT,
    ),
    enabled: plan.c2c_enabled && plan.valid,
  });
});
nrfCloudC2cRoutes.post('/api/devices/:id/locations/:recordId/reverse-geocode', async (c) => {
  const ownerId = c.get('ownerId'),
    deviceId = c.req.param('id'),
    recordId = c.req.param('recordId');
  const invalid = (code: string, status: 400 | 404 | 409 | 422 | 503 = 422) =>
    c.json({ code, request_id: crypto.randomUUID() }, status);
  if (recordId.length > 128) return invalid('invalid_location_id', 400);
  if (Number(c.req.header('Content-Length') ?? 0) > 1024) return invalid('invalid_request', 400);
  const parsed = requestSchema.safeParse(await readBoundedJson(c.req.raw, 1024));
  if (!parsed.success) return invalid('consent_required');
  const row = await c.env.DB.prepare(
    `SELECT t.payload_json FROM telemetry_records t JOIN devices d ON d.id=t.device_id AND d.owner_id=? AND d.revoked_at_ms IS NULL WHERE t.device_id=? AND t.record_id=? AND t.kind='location'`,
  )
    .bind(ownerId, deviceId, recordId)
    .first<{ payload_json: string }>();
  if (!row) return invalid('location_not_found', 404);
  const location = recordSchema.safeParse(JSON.parse(row.payload_json));
  if (
    !location.success ||
    location.data.kind !== 'location' ||
    location.data.data.status !== 'ok' ||
    location.data.observed_at_ms === null ||
    !['gnss', 'network'].includes(location.data.time_quality) ||
    location.data.test_run_id ||
    !['gnss', 'wifi', 'groundfix'].includes(location.data.data.method) ||
    typeof location.data.data.accuracy_m !== 'number' ||
    location.data.data.accuracy_m > 50
  )
    return invalid('location_accuracy_insufficient');
  const { plan, rates_confirmed } = await getNrfCloudSettings(c.env.DB, ownerId);
  const org = c.env.NRF_CLOUD_ORGANIZATION,
    project = c.env.NRF_CLOUD_PROJECT,
    token = c.env.NRF_CLOUD_OAT;
  if (!token || !org || !project || !safeSlug.test(org) || !safeSlug.test(project))
    return invalid('c2c_not_configured', 503);
  if (
    !plan.valid ||
    !rates_confirmed ||
    !plan.c2c_enabled ||
    plan.plan !== 'pro' ||
    plan.org_scope !== org ||
    plan.project_ref !== project
  )
    return invalid('c2c_not_enabled');
  const reservation = await reserveReverseRequest(c.env.DB, {
    ownerId,
    deviceId,
    recordId,
    requestId: parsed.data.request_id,
    requery: parsed.data.requery,
  });
  if (!reservation.ok)
    return c.json({ code: reservation.code, previous: reservation.previous ?? null }, 409);
  // Reservation is committed before any provider I/O. A crash after this point
  // leaves the request pending and never authorizes implicit resend.
  const result = await reverseGeocode({
    organization: org,
    project,
    token,
    plan: 'pro',
    entitlementVerified: true,
    consent: true,
    reservationId: reservation.attemptId,
    lat: location.data.data.lat,
    lon: location.data.data.lon,
    accuracy_m: location.data.data.accuracy_m,
  });
  const status = result.status === 'blocked' ? 'uncertain' : result.status;
  const outcome = status === 'ok' ? 'succeeded' : status === 'uncertain' ? 'uncertain' : 'failed';
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare(
      "UPDATE nrf_cloud_usage_attempts SET status=?,updated_at_ms=? WHERE attempt_id=? AND owner_id=? AND status='reserved'",
    ).bind(outcome, now, reservation.attemptId, ownerId),
    c.env.DB.prepare(
      "UPDATE nrf_cloud_reverse_requests SET status=?,updated_at_ms=? WHERE attempt_id=? AND owner_id=? AND status='pending'",
    ).bind(status, now, reservation.attemptId, ownerId),
  ]);
  if (c.env.EMAIL) c.executionCtx.waitUntil(notifyOwnerCloudBudget(c.env, ownerId).catch(() => []));
  return c.json({
    ...result,
    request_id: parsed.data.request_id,
    estimated_usd: reservation.estimatedUsd,
    location_accuracy_m: location.data.data.accuracy_m,
  });
});
