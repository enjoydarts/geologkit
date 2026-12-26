import { z } from 'zod';

export const CLOUD_METERS = [
  'wifi_cell_request',
  'agnss_pgnss_request',
  'reverse_geocoding_request',
  'message_routed',
  'message_stored',
  'trace',
  'reboot',
  'log_mb',
  'report',
  'active_device_month',
] as const;
export type CloudMeter = (typeof CLOUD_METERS)[number];
export type D2CGrantMeter = 'groundfix' | 'agnss_pgnss';

/* Owner-authenticated, explicit confirmation. org_scope/project_ref are public
 * identifiers only; OATs, device secrets, and provider credentials never enter D1. */
export const nrfCloudSettingsSchema = z
  .strictObject({
    plan: z.enum(['free', 'pro', 'enterprise']),
    period_start_ms: z.number().int().nonnegative().safe(),
    period_end_ms: z.number().int().positive().safe(),
    org_scope: z.string().trim().min(1).max(128),
    project_ref: z.string().trim().min(1).max(128),
    policy_version: z.number().int().min(1).max(65535),
    rate_card_version: z.number().int().min(1).max(65535),
    rates_confirmed: z.boolean(),
    budget_usd: z.number().finite().min(0).max(1_000_000),
    enforcement: z.enum(['hard_stop', 'warn_only']),
    overage_consent: z.boolean(),
    c2c_enabled: z.boolean(),
    c2c_consent: z.boolean(),
  })
  .refine(
    (v) =>
      v.period_end_ms > v.period_start_ms && v.period_end_ms - v.period_start_ms <= 366 * 86400000,
  )
  .refine((v) => (v.plan === 'free' ? v.budget_usd === 0 : v.budget_usd > 0))
  .refine((v) => (v.plan === 'free' ? v.enforcement === 'hard_stop' : true))
  .refine((v) => v.enforcement !== 'warn_only' || (v.plan === 'pro' && v.overage_consent))
  .refine((v) => !v.c2c_enabled || (v.plan === 'pro' && v.c2c_consent));

export type NrfCloudSettingsInput = z.infer<typeof nrfCloudSettingsSchema>;
type CloudDb = Pick<D1Database, 'prepare' | 'batch'>;
type SettingsRow = {
  owner_id: string;
  plan: 'unknown' | 'free' | 'pro' | 'enterprise';
  plan_source: 'unknown' | 'manual_verified' | 'provider_verified';
  confirmed_at_ms: number | null;
  period_start_ms: number | null;
  period_end_ms: number | null;
  org_scope: string | null;
  project_ref: string | null;
  policy_version: number;
  rate_card_version: number;
  rates_confirmed: number;
  budget_micro_usd: number;
  enforcement: 'hard_stop' | 'warn_only';
  overage_consent: number;
  c2c_enabled: number;
  c2c_consent: number;
  version: number;
  updated_at_ms: number;
};

const d2cMeters: Record<D2CGrantMeter, CloudMeter> = {
  groundfix: 'wifi_cell_request',
  agnss_pgnss: 'agnss_pgnss_request',
};
const aliasToD2c = (meter: unknown): D2CGrantMeter | null =>
  meter === 'groundfix' || meter === 'agnss_pgnss' ? meter : null;
const usd = (micro: number) => micro / 1_000_000;
const microUsd = (dollars: number) => Math.round(dollars * 1_000_000);

function settingsValid(row: SettingsRow | null, now: number) {
  if (
    !row ||
    row.plan === 'unknown' ||
    row.plan_source === 'unknown' ||
    row.confirmed_at_ms === null
  )
    return 'plan_unknown';
  if (
    row.period_start_ms === null ||
    row.period_end_ms === null ||
    now < row.period_start_ms ||
    now >= row.period_end_ms
  )
    return 'period_invalid';
  if (now - row.confirmed_at_ms > 30 * 86400000) return 'confirmation_expired';
  if (!row.org_scope || !row.project_ref) return 'org_scope_unknown';
  if (!row.rates_confirmed) return 'rate_card_unconfirmed';
  if (row.enforcement === 'warn_only' && (!row.overage_consent || row.plan !== 'pro'))
    return 'overage_consent_required';
  return null;
}

export async function getNrfCloudSettings(db: CloudDb, ownerId: string, now = Date.now()) {
  const row = await db
    .prepare('SELECT * FROM nrf_cloud_owner_settings WHERE owner_id=?')
    .bind(ownerId)
    .first<SettingsRow>();
  const active = await db
    .prepare('SELECT COUNT(*) AS count FROM devices WHERE owner_id=? AND revoked_at_ms IS NULL')
    .bind(ownerId)
    .first<{ count: number }>();
  const rates = await db
    .prepare(
      'SELECT COUNT(*) AS total,SUM(CASE WHEN provisional=0 THEN 1 ELSE 0 END) AS confirmed FROM nrf_cloud_rate_cards WHERE version=?',
    )
    .bind(row?.rate_card_version ?? 1)
    .first<{ total: number; confirmed: number | null }>();
  const minRow = await db
    .prepare(
      "SELECT rate_micro_usd FROM nrf_cloud_rate_cards WHERE version=? AND meter_key='minimum_monthly_charge'",
    )
    .bind(row?.rate_card_version ?? 1)
    .first<{ rate_micro_usd: number }>();
  const blocked = settingsValid(row, now);
  return {
    plan: {
      plan: row?.plan ?? 'unknown',
      source: row?.plan_source ?? 'unknown',
      confirmed_at_ms: row?.confirmed_at_ms ?? null,
      period_start_ms: row?.period_start_ms ?? null,
      period_end_ms: row?.period_end_ms ?? null,
      org_scope: row?.org_scope ?? null,
      project_ref: row?.project_ref ?? null,
      policy_version: row?.policy_version ?? 1,
      rate_card_version: row?.rate_card_version ?? 1,
      budget_usd: usd(row?.budget_micro_usd ?? 0),
      active_device_count: active?.count ?? 0,
      c2c_enabled: row?.c2c_enabled === 1,
      valid: blocked === null,
      enforcement: row?.enforcement ?? 'hard_stop',
      version: row?.version ?? 0,
    },
    rates_confirmed: Boolean(
      row?.rates_confirmed && rates?.total && rates.total > 0 && rates.confirmed === rates.total,
    ),
    minimum_monthly_usd: usd(minRow?.rate_micro_usd ?? 0),
    blocked_reason: blocked,
    updated_at_ms: row?.updated_at_ms ?? null,
  };
}

export async function updateNrfCloudSettings(
  db: CloudDb,
  ownerId: string,
  input: unknown,
  expectedVersion: number,
  now = Date.now(),
) {
  const parsed = nrfCloudSettingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, code: 'invalid_settings' };
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0)
    return { ok: false as const, code: 'invalid_version' };
  const value = parsed.data;
  if (value.period_start_ms > now || value.period_end_ms <= now)
    return { ok: false as const, code: 'period_invalid' };
  const start = new Date(value.period_start_ms);
  const expectedEnd = Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1);
  if (
    start.getUTCDate() !== 1 ||
    start.getUTCHours() !== 0 ||
    start.getUTCMinutes() !== 0 ||
    start.getUTCSeconds() !== 0 ||
    start.getUTCMilliseconds() !== 0 ||
    value.period_end_ms !== expectedEnd
  )
    return { ok: false as const, code: 'period_not_utc_calendar_month' };
  const current = await db
    .prepare('SELECT * FROM nrf_cloud_owner_settings WHERE owner_id=?')
    .bind(ownerId)
    .first<SettingsRow>();
  if (
    current &&
    (current.org_scope !== value.org_scope || current.project_ref !== value.project_ref)
  ) {
    const history = await db
      .prepare(
        `SELECT
      (SELECT COUNT(*) FROM nrf_cloud_usage_grants WHERE owner_id=?) +
      (SELECT COUNT(*) FROM nrf_cloud_usage_attempts WHERE owner_id=?) AS count`,
      )
      .bind(ownerId, ownerId)
      .first<{ count: number }>();
    if ((history?.count ?? 0) > 0)
      return { ok: false as const, code: 'org_scope_change_requires_reconciliation' };
  }
  const scopeOwner = await db
    .prepare(
      `SELECT owner_id FROM nrf_cloud_owner_settings
    WHERE owner_id<>? AND (org_scope=? OR project_ref=?) LIMIT 1`,
    )
    .bind(ownerId, value.org_scope, value.project_ref)
    .first<{ owner_id: string }>();
  if (scopeOwner) return { ok: false as const, code: 'org_scope_already_assigned' };
  const card = await db
    .prepare(
      'SELECT COUNT(*) AS total,SUM(CASE WHEN provisional=0 THEN 1 ELSE 0 END) AS confirmed FROM nrf_cloud_rate_cards WHERE version=?',
    )
    .bind(value.rate_card_version)
    .first<{ total: number; confirmed: number | null }>();
  if (!card || !card.total || card.confirmed !== card.total)
    return { ok: false as const, code: 'rate_card_unconfirmed' };

  const batch = await db.batch([
    db
      .prepare(
        `INSERT INTO nrf_cloud_owner_settings(
      owner_id,plan,plan_source,confirmed_at_ms,period_start_ms,period_end_ms,org_scope,project_ref,
      policy_version,rate_card_version,rates_confirmed,budget_micro_usd,enforcement,overage_consent,
      c2c_enabled,c2c_consent,version,updated_at_ms
    ) VALUES(?,?,'manual_verified',?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)
    ON CONFLICT(owner_id) DO UPDATE SET
      plan=excluded.plan,plan_source=excluded.plan_source,confirmed_at_ms=excluded.confirmed_at_ms,
      period_start_ms=excluded.period_start_ms,period_end_ms=excluded.period_end_ms,
      org_scope=excluded.org_scope,project_ref=excluded.project_ref,policy_version=excluded.policy_version,
      rate_card_version=excluded.rate_card_version,rates_confirmed=excluded.rates_confirmed,
      budget_micro_usd=excluded.budget_micro_usd,enforcement=excluded.enforcement,
      overage_consent=excluded.overage_consent,c2c_enabled=excluded.c2c_enabled,
      c2c_consent=excluded.c2c_consent,version=nrf_cloud_owner_settings.version+1,
      updated_at_ms=excluded.updated_at_ms
    WHERE nrf_cloud_owner_settings.version=? OR (?=0 AND nrf_cloud_owner_settings.version=0)`,
      )
      .bind(
        ownerId,
        value.plan,
        now,
        value.period_start_ms,
        value.period_end_ms,
        value.org_scope,
        value.project_ref,
        value.policy_version,
        value.rate_card_version,
        1,
        microUsd(value.budget_usd),
        value.enforcement,
        value.overage_consent ? 1 : 0,
        value.c2c_enabled ? 1 : 0,
        value.c2c_consent ? 1 : 0,
        now,
        expectedVersion,
        expectedVersion,
      ),
    db
      .prepare(
        `INSERT INTO nrf_cloud_usage_audit(id,owner_id,action,object_id,version,created_at_ms)
      SELECT ?,?,'settings_updated',?,version,? FROM nrf_cloud_owner_settings
      WHERE owner_id=? AND version=? AND updated_at_ms=?`,
      )
      .bind(crypto.randomUUID(), ownerId, ownerId, now, ownerId, expectedVersion + 1, now),
  ]);
  if (!batch[0]?.meta.changes) return { ok: false as const, code: 'version_conflict' };
  return { ok: true as const, ...(await getNrfCloudSettings(db, ownerId, now)) };
}

function blockedFromSettings(row: SettingsRow | null, now: number) {
  return settingsValid(row, now);
}

export async function issueNrfCloudGrant(
  db: CloudDb,
  ownerId: string,
  deviceId: string,
  rawMeter: unknown,
  now = Date.now(),
) {
  const alias = aliasToD2c(rawMeter);
  if (!alias) return { ok: false as const, code: 'invalid_meter' };
  const meter = d2cMeters[alias];
  const settings = await db
    .prepare('SELECT * FROM nrf_cloud_owner_settings WHERE owner_id=?')
    .bind(ownerId)
    .first<SettingsRow>();
  const blocked = blockedFromSettings(settings, now);
  if (blocked) return { ok: false as const, code: blocked };
  const device = await db
    .prepare('SELECT id FROM devices WHERE id=? AND owner_id=? AND revoked_at_ms IS NULL')
    .bind(deviceId, ownerId)
    .first<{ id: string }>();
  if (!device) return { ok: false as const, code: 'device_not_found' };
  const meterRow = await db
    .prepare(
      'SELECT rate_micro_usd FROM nrf_cloud_rate_cards WHERE version=? AND meter_key=? AND provisional=0',
    )
    .bind(settings!.rate_card_version, meter)
    .first<{ rate_micro_usd: number }>();
  const planMeter = await db
    .prepare(
      'SELECT monthly_cap,daily_cap,entitled FROM nrf_cloud_plan_meters WHERE plan=? AND meter_key=?',
    )
    .bind(settings!.plan, meter)
    .first<{ monthly_cap: number; daily_cap: number; entitled: number }>();
  if (!meterRow || !planMeter || !planMeter.entitled)
    return { ok: false as const, code: 'meter_not_entitled' };

  // The Pro count thresholds are warning thresholds in warn_only mode. The
  // server grant remains finite and period-bound. The 15-minute ground-fix
  // cooldown and free provider entitlement caps are enforced separately.
  const warnOnly = settings!.enforcement === 'warn_only';
  const daysRemaining = Math.max(1, Math.ceil((settings!.period_end_ms! - now) / 86400000));
  const maxPerDay = warnOnly && settings!.plan === 'pro' ? 96 : planMeter.daily_cap;
  let maxTotal =
    warnOnly && settings!.plan === 'pro'
      ? Math.min(daysRemaining * maxPerDay, 1000000)
      : planMeter.monthly_cap;
  if (settings!.plan === 'free') {
    const used = await db
      .prepare(
        `SELECT COALESCE(SUM(max_total),0) AS allocated
      FROM nrf_cloud_usage_grants WHERE owner_id=? AND meter_key=?
       AND period_start_ms=? AND period_end_ms=?`,
      )
      .bind(ownerId, meter, settings!.period_start_ms, settings!.period_end_ms)
      .first<{ allocated: number }>();
    maxTotal = Math.max(0, Math.min(maxTotal - (used?.allocated ?? 0), daysRemaining * maxPerDay));
  }
  if (!maxTotal || !maxPerDay) return { ok: false as const, code: 'meter_cap_reached' };
  const expires = Math.min(now + 86400000, settings!.period_end_ms!);
  const grantId = crypto.randomUUID();
  const budget = maxTotal * meterRow.rate_micro_usd;
  try {
    await db
      .prepare(
        `UPDATE nrf_cloud_usage_grants SET active_slot=NULL
      WHERE device_id=? AND meter_key=? AND period_start_ms=? AND period_end_ms=?
        AND active_slot=1 AND (expires_at_ms<=? OR revoked_at_ms IS NOT NULL)`,
      )
      .bind(deviceId, meter, settings!.period_start_ms, settings!.period_end_ms, now)
      .run();
    const versionRow = await db
      .prepare(
        `SELECT COALESCE(MAX(grant_version),0)+1 AS next_version
      FROM nrf_cloud_usage_grants WHERE device_id=? AND meter_key=? AND period_start_ms=? AND period_end_ms=?`,
      )
      .bind(deviceId, meter, settings!.period_start_ms, settings!.period_end_ms)
      .first<{ next_version: number }>();
    await db
      .prepare(
        `INSERT INTO nrf_cloud_usage_grants(
      grant_id,owner_id,device_id,meter_key,period_start_ms,period_end_ms,expires_at_ms,
      max_total,max_per_day,grant_version,fallback_cooldown_s,rate_card_version,policy_version,
      unit_rate_micro_usd,reserved_micro_usd,created_at_ms,active_slot
    ) VALUES(?,?,?,?,?,?,?,?,?,?,900,?,?,?, ?,?,1)
    ON CONFLICT(device_id,meter_key,period_start_ms,period_end_ms,active_slot) DO NOTHING`,
      )
      .bind(
        grantId,
        ownerId,
        deviceId,
        meter,
        settings!.period_start_ms,
        settings!.period_end_ms,
        expires,
        maxTotal,
        maxPerDay,
        versionRow?.next_version ?? 1,
        settings!.rate_card_version,
        settings!.policy_version,
        meterRow.rate_micro_usd,
        budget,
        now,
      )
      .run();
  } catch {
    return { ok: false as const, code: 'grant_denied' };
  }
  const row = await db
    .prepare(
      `SELECT g.*,s.enforcement FROM nrf_cloud_usage_grants g
    JOIN nrf_cloud_owner_settings s ON s.owner_id=g.owner_id
    WHERE g.device_id=? AND g.meter_key=? AND g.period_start_ms=? AND g.period_end_ms=?
      AND g.active_slot=1 AND g.expires_at_ms>? AND g.revoked_at_ms IS NULL`,
    )
    .bind(deviceId, meter, settings!.period_start_ms, settings!.period_end_ms, now)
    .first<any>();
  if (!row) return { ok: false as const, code: 'grant_unavailable' };
  await db
    .prepare(
      `INSERT INTO nrf_cloud_usage_audit(id,owner_id,action,object_id,version,created_at_ms)
    SELECT ?,?,'grant_issued',?,policy_version,? FROM nrf_cloud_owner_settings WHERE owner_id=?`,
    )
    .bind(crypto.randomUUID(), ownerId, row.grant_id, now, ownerId)
    .run();
  return { ok: true as const, grant: grantDto(row, alias) };
}

function grantDto(row: any, alias?: D2CGrantMeter) {
  return {
    device_id: row.device_id,
    period_id: `${row.period_start_ms}:${row.period_end_ms}`,
    grant_id: row.grant_id,
    meter: alias ?? (row.meter_key === 'wifi_cell_request' ? 'groundfix' : 'agnss_pgnss'),
    version: row.grant_version,
    issued_at_utc_s: Math.floor(row.created_at_ms / 1000),
    expires_at_utc_s: Math.floor(row.expires_at_ms / 1000),
    max_allocation: row.max_total,
    max_per_day: row.max_per_day,
    fallback_cooldown_s: row.fallback_cooldown_s,
    warn_only: row.enforcement === 'warn_only',
  };
}

export async function getNrfCloudGrant(
  db: CloudDb,
  ownerId: string,
  deviceId: string,
  rawMeter: unknown,
  now = Date.now(),
) {
  const alias = aliasToD2c(rawMeter);
  if (!alias) return { ok: false as const, code: 'invalid_meter' };
  const row = await db
    .prepare(
      `SELECT g.*,s.enforcement FROM nrf_cloud_usage_grants g
    JOIN nrf_cloud_owner_settings s ON s.owner_id=g.owner_id
    JOIN devices d ON d.id=g.device_id AND d.owner_id=g.owner_id AND d.revoked_at_ms IS NULL
    WHERE g.owner_id=? AND g.device_id=? AND g.meter_key=? AND g.active_slot=1
      AND g.expires_at_ms>? AND g.revoked_at_ms IS NULL`,
    )
    .bind(ownerId, deviceId, d2cMeters[alias], now)
    .first<any>();
  return { ok: true as const, grant: row ? grantDto(row, alias) : null };
}

const requestIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.:-]+$/);
export async function reserveNrfCloudAttempt(
  db: CloudDb,
  ownerId: string,
  deviceId: string,
  input: unknown,
  now = Date.now(),
) {
  const schema = z.strictObject({
    grant_id: z.string().uuid(),
    request_id: requestIdSchema,
    meter: z.enum(['groundfix', 'agnss_pgnss']),
    result: z.enum(['reserved', 'succeeded', 'uncertain']).default('reserved'),
  });
  const parsed = schema.safeParse(input);
  if (!parsed.success) return { ok: false as const, code: 'invalid_attempt' };
  const alias = parsed.data.meter;
  const meter = d2cMeters[alias];
  const grant = await db
    .prepare(
      `SELECT * FROM nrf_cloud_usage_grants
    WHERE grant_id=? AND owner_id=? AND device_id=? AND meter_key=?`,
    )
    .bind(parsed.data.grant_id, ownerId, deviceId, meter)
    .first<any>();
  if (!grant) return { ok: false as const, code: 'grant_not_found' };
  const existing = await db
    .prepare(
      `SELECT * FROM nrf_cloud_usage_attempts
    WHERE device_id=? AND meter_key=? AND request_id=?`,
    )
    .bind(deviceId, meter, parsed.data.request_id)
    .first<any>();
  if (existing) {
    if (existing.grant_id !== grant.grant_id || existing.owner_id !== ownerId)
      return { ok: false as const, code: 'idempotency_conflict' };
    if (parsed.data.result !== 'reserved' && existing.status !== 'reconciled') {
      await db
        .prepare(
          `UPDATE nrf_cloud_usage_attempts SET status=?,updated_at_ms=?
        WHERE attempt_id=? AND device_id=? AND status IN ('reserved','dispatched')`,
        )
        .bind(parsed.data.result, now, existing.attempt_id, deviceId)
        .run();
    }
    const updated = await db
      .prepare('SELECT * FROM nrf_cloud_usage_attempts WHERE attempt_id=?')
      .bind(existing.attempt_id)
      .first<any>();
    return { ok: true as const, attempt: attemptDto(updated, alias), duplicate: true };
  }
  if (parsed.data.result !== 'reserved')
    return { ok: false as const, code: 'reservation_required' };
  if (grant.expires_at_ms <= now) return { ok: false as const, code: 'reservation_expired' };
  const attemptId = crypto.randomUUID();
  try {
    await db
      .prepare(
        `INSERT INTO nrf_cloud_usage_attempts(
      attempt_id,owner_id,device_id,grant_id,request_id,meter_key,units,rate_micro_usd,
      estimated_micro_usd,status,created_at_ms,updated_at_ms
    ) SELECT ?,?,?,?,?,?,1,r.rate_micro_usd,r.rate_micro_usd,'reserved',?,?
      FROM nrf_cloud_usage_grants g JOIN nrf_cloud_rate_cards r
        ON r.version=g.rate_card_version AND r.meter_key=g.meter_key
      WHERE g.grant_id=? AND g.owner_id=? AND g.device_id=? AND g.meter_key=?
      ON CONFLICT(device_id,meter_key,request_id) DO NOTHING`,
      )
      .bind(
        attemptId,
        ownerId,
        deviceId,
        grant.grant_id,
        parsed.data.request_id,
        meter,
        now,
        now,
        grant.grant_id,
        ownerId,
        deviceId,
        meter,
      )
      .run();
  } catch {
    return { ok: false as const, code: 'attempt_denied' };
  }
  const row = await db
    .prepare(
      `SELECT * FROM nrf_cloud_usage_attempts
    WHERE device_id=? AND meter_key=? AND request_id=?`,
    )
    .bind(deviceId, meter, parsed.data.request_id)
    .first<any>();
  if (!row || row.attempt_id !== attemptId) return { ok: false as const, code: 'attempt_denied' };
  return { ok: true as const, attempt: attemptDto(row, alias), duplicate: false };
}

function attemptDto(row: any, meter?: D2CGrantMeter) {
  return {
    attempt_id: row.attempt_id,
    grant_id: row.grant_id,
    request_id: row.request_id,
    meter: meter ?? (row.meter_key === 'wifi_cell_request' ? 'groundfix' : 'agnss_pgnss'),
    status: row.status,
    created_at_ms: row.created_at_ms,
  };
}

const attemptStatusSchema = z.strictObject({
  status: z.enum(['dispatched', 'succeeded', 'failed', 'uncertain']),
});
export async function updateNrfCloudAttemptOutcome(
  db: CloudDb,
  deviceId: string,
  attemptId: string,
  input: unknown,
  now = Date.now(),
) {
  const parsed = attemptStatusSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, code: 'invalid_attempt_status' };
  const row = await db
    .prepare('SELECT * FROM nrf_cloud_usage_attempts WHERE attempt_id=? AND device_id=?')
    .bind(attemptId, deviceId)
    .first<any>();
  if (!row) return { ok: false as const, code: 'attempt_not_found' };
  if (row.status === 'reconciled') return { ok: false as const, code: 'attempt_reconciled' };
  if (row.status !== 'reserved' && row.status !== parsed.data.status) {
    if (row.status === 'uncertain' || row.status === 'succeeded' || row.status === 'failed')
      return {
        ok: true as const,
        attempt: attemptDto(row),
        duplicate: row.status === parsed.data.status,
      };
  }
  await db
    .prepare(
      `UPDATE nrf_cloud_usage_attempts SET status=?,updated_at_ms=?
    WHERE attempt_id=? AND device_id=? AND status IN ('reserved','dispatched')`,
    )
    .bind(parsed.data.status, now, attemptId, deviceId)
    .run();
  const updated = await db
    .prepare('SELECT * FROM nrf_cloud_usage_attempts WHERE attempt_id=?')
    .bind(attemptId)
    .first<any>();
  return {
    ok: true as const,
    attempt: attemptDto(updated),
    duplicate: updated?.status === row.status,
  };
}

const reconciliationSchema = z.strictObject({
  actual_usd: z.number().finite().min(0).max(1_000_000),
  provider_reference: z.string().max(128).optional(),
});
export async function reconcileNrfCloudAttempt(
  db: CloudDb,
  ownerId: string,
  attemptId: string,
  input: unknown,
  now = Date.now(),
) {
  const parsed = reconciliationSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, code: 'invalid_reconciliation' };
  const actual = microUsd(parsed.data.actual_usd);
  const existing = await db
    .prepare('SELECT * FROM nrf_cloud_usage_attempts WHERE attempt_id=? AND owner_id=?')
    .bind(attemptId, ownerId)
    .first<any>();
  if (!existing) return { ok: false as const, code: 'attempt_not_found' };
  if (existing.status === 'reconciled') {
    return existing.actual_micro_usd === actual
      ? { ok: true as const, duplicate: true }
      : { ok: false as const, code: 'reconciliation_conflict' };
  }
  const result = await db
    .prepare(
      `UPDATE nrf_cloud_usage_attempts SET status='reconciled',actual_micro_usd=?,
    provider_reference=?,updated_at_ms=?,reconciled_at_ms=?
    WHERE attempt_id=? AND owner_id=? AND status<>'reconciled'`,
    )
    .bind(actual, parsed.data.provider_reference ?? null, now, now, attemptId, ownerId)
    .run();
  if (!result.meta.changes) return { ok: false as const, code: 'reconciliation_conflict' };
  await db
    .prepare(
      `INSERT INTO nrf_cloud_usage_audit(id,owner_id,action,object_id,version,created_at_ms)
    SELECT ?,?,'attempt_reconciled',?,policy_version,? FROM nrf_cloud_owner_settings WHERE owner_id=?`,
    )
    .bind(crypto.randomUUID(), ownerId, attemptId, now, ownerId)
    .run();
  return { ok: true as const, duplicate: false };
}

export async function getNrfCloudUsageOverview(db: CloudDb, ownerId: string, now = Date.now()) {
  const settings = await db
    .prepare('SELECT * FROM nrf_cloud_owner_settings WHERE owner_id=?')
    .bind(ownerId)
    .first<SettingsRow>();
  const settingDto = await getNrfCloudSettings(db, ownerId, now);
  const rates = await db
    .prepare(
      `SELECT r.meter_key,r.rate_micro_usd,r.version,
    COALESCE(pm.monthly_cap,0) AS cap,COALESCE(pm.daily_cap,0) AS day_cap,COALESCE(pm.entitled,0) AS entitled
    FROM nrf_cloud_rate_cards r LEFT JOIN nrf_cloud_plan_meters pm ON pm.plan=? AND pm.meter_key=r.meter_key
    WHERE r.version=? AND r.meter_key<>'minimum_monthly_charge' AND r.meter_key<>'active_device_month'
    ORDER BY r.meter_key`,
    )
    .bind(settings?.plan ?? 'unknown', settings?.rate_card_version ?? 1)
    .all<any>();
  const usage = await db
    .prepare(
      `SELECT meter_key,COUNT(*) AS attempted,
    SUM(CASE WHEN status='succeeded' THEN 1 ELSE 0 END) AS succeeded,
    SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
    SUM(CASE WHEN status='uncertain' THEN 1 ELSE 0 END) AS uncertain,
    SUM(CASE WHEN status IN ('reserved','dispatched') THEN 1 ELSE 0 END) AS reserved,
    SUM(CASE WHEN status='reconciled' THEN 1 ELSE 0 END) AS settled,
    SUM(estimated_micro_usd) AS estimated_micro_usd,
    SUM(CASE WHEN status='reconciled' THEN COALESCE(actual_micro_usd,0) ELSE 0 END) AS actual_micro_usd
    FROM nrf_cloud_usage_attempts WHERE owner_id=? AND created_at_ms>=? AND created_at_ms<? GROUP BY meter_key`,
    )
    .bind(ownerId, settings?.period_start_ms ?? now, settings?.period_end_ms ?? now + 1)
    .all<any>();
  const usageByMeter = new Map<string, any>(usage.results.map((x: any) => [x.meter_key, x]));
  const grants = await db
    .prepare(
      `SELECT COALESCE(SUM(reserved_micro_usd),0) AS reserved,
      COALESCE(SUM(uncertain_micro_usd),0) AS uncertain,
      COALESCE(SUM(settled_micro_usd),0) AS settled
    FROM nrf_cloud_usage_grants WHERE owner_id=? AND period_start_ms=? AND period_end_ms=?`,
    )
    .bind(ownerId, settings?.period_start_ms ?? -1, settings?.period_end_ms ?? -1)
    .first<{ reserved: number; uncertain: number; settled: number }>();
  const active = await db
    .prepare('SELECT COUNT(*) AS count FROM devices WHERE owner_id=? AND revoked_at_ms IS NULL')
    .bind(ownerId)
    .first<{ count: number }>();
  const min = await db
    .prepare(
      `SELECT rate_micro_usd FROM nrf_cloud_rate_cards
    WHERE version=? AND meter_key='minimum_monthly_charge'`,
    )
    .bind(settings?.rate_card_version ?? 1)
    .first<{ rate_micro_usd: number }>();
  const activeFee = await db
    .prepare(
      `SELECT rate_micro_usd FROM nrf_cloud_rate_cards
    WHERE version=? AND meter_key='active_device_month'`,
    )
    .bind(settings?.rate_card_version ?? 1)
    .first<{ rate_micro_usd: number }>();
  const meters = rates.results.map((rate: any) => {
    const counted = usageByMeter.get(rate.meter_key) ?? {};
    const attempted = counted.attempted ?? 0;
    return {
      key: rate.meter_key,
      rate_usd: usd(rate.rate_micro_usd),
      attempted,
      succeeded: counted.succeeded ?? 0,
      success_rate_pct: attempted > 0 ? ((counted.succeeded ?? 0) / attempted) * 100 : null,
      failed: counted.failed ?? 0,
      uncertain: counted.uncertain ?? 0,
      reserved: counted.reserved ?? 0,
      settled: counted.settled ?? 0,
      cap: rate.entitled ? rate.cap : 0,
      day_cap: rate.entitled ? rate.day_cap : 0,
    };
  });
  const attemptsEstimate = usage.results.reduce(
    (sum: number, row: any) => sum + (row.estimated_micro_usd ?? 0),
    0,
  );
  const minCost =
    settings?.plan === 'pro' || settings?.plan === 'enterprise' ? (min?.rate_micro_usd ?? 0) : 0;
  const activeCost =
    settings?.plan === 'pro' || settings?.plan === 'enterprise'
      ? (active?.count ?? 0) * (activeFee?.rate_micro_usd ?? 0)
      : 0;
  const variableEstimate = attemptsEstimate;
  const estimated = Math.max(minCost, activeCost + variableEstimate);
  const budget = settings?.budget_micro_usd ?? 0;
  const reserved = grants?.reserved ?? 0;
  const settled = grants?.settled ?? 0;
  const uncertain = grants?.uncertain ?? 0;
  const elapsedDays =
    settings?.period_start_ms === null || !settings?.period_start_ms
      ? 0
      : Math.max(0, (now - settings.period_start_ms) / 86400000);
  const periodDays =
    settings?.period_start_ms === null ||
    settings?.period_end_ms === null ||
    !settings?.period_start_ms
      ? 0
      : Math.max(0, (settings.period_end_ms - settings.period_start_ms) / 86400000);
  const forecast =
    elapsedDays >= 7 && periodDays > elapsedDays
      ? Math.max(minCost, activeCost + Math.round((variableEstimate * periodDays) / elapsedDays))
      : null;
  const capForecasts = meters
    .filter((meter) => meter.cap > 0 && elapsedDays < periodDays)
    .map((meter) => {
      const averageDailyUsage = elapsedDays >= 1 ? meter.attempted / elapsedDays : null;
      const remaining = Math.max(0, meter.cap - meter.attempted);
      const exhaustionAt =
        meter.attempted < meter.cap && averageDailyUsage && averageDailyUsage > 0
          ? now + Math.ceil((remaining / averageDailyUsage) * 86400000)
          : null;
      return {
        meter_key: meter.key,
        current_count: meter.attempted,
        monthly_cap: meter.cap,
        average_daily_usage: averageDailyUsage,
        estimated_exhaustion_at_ms:
          exhaustionAt !== null && exhaustionAt < (settings?.period_end_ms ?? 0)
            ? exhaustionAt
            : null,
      };
    });
  const spikes = await getNrfCloudUsageSpikes(db, ownerId, now);
  const blocked = settingDto.blocked_reason;
  const alerts: string[] = [];
  if (blocked) alerts.push(blocked);
  if (!settingDto.rates_confirmed) alerts.push('rate_card_unconfirmed');
  const reservationProjected = Math.max(
    estimated,
    activeCost + Math.max(reserved + uncertain + settled, attemptsEstimate),
  );
  const budgetAmount = settings?.enforcement === 'warn_only' ? estimated : reservationProjected;
  if (budget > 0) {
    for (const threshold of [50, 80, 95, 100])
      if (budgetAmount * 100 >= budget * threshold) alerts.push(`budget_${threshold}_percent`);
  }
  return {
    plan: {
      ...settingDto.plan,
      budget_usd: usd(budget),
      active_device_count: active?.count ?? 0,
    },
    status: {
      blocked_reason: blocked,
      usage_known: false,
      estimate_known: Boolean(settings && settingDto.rates_confirmed),
    },
    estimate: {
      estimated_usd: settingDto.rates_confirmed ? usd(estimated) : null,
      minimum_usd: settingDto.rates_confirmed ? usd(minCost) : null,
      reserved_usd: settingDto.rates_confirmed ? usd(reserved) : null,
      uncertain_usd: settingDto.rates_confirmed ? usd(uncertain) : null,
      remaining_usd: settingDto.rates_confirmed ? usd(budget - budgetAmount) : null,
      actual_usd: null,
      forecast_usd: !settingDto.rates_confirmed || forecast === null ? null : usd(forecast),
    },
    analytics: { cap_forecasts: capForecasts, spikes },
    meters,
    alerts: [...new Set([...alerts, ...(spikes.length ? ['usage_spike'] : [])])],
    rates_confirmed: settingDto.rates_confirmed,
    updated_at_ms: settings?.updated_at_ms ?? null,
    enforcement: settings?.enforcement ?? 'hard_stop',
  };
}

/** Detect a short-term increase against the preceding seven-day hourly average. */
export async function getNrfCloudUsageSpikes(db: CloudDb, ownerId: string, now = Date.now()) {
  const hourMs = 60 * 60 * 1000;
  const currentStart = now - hourMs;
  const baselineStart = currentStart - 7 * 24 * hourMs;
  const rows = await db
    .prepare(
      `SELECT meter_key,
        SUM(CASE WHEN created_at_ms>=? THEN 1 ELSE 0 END) AS current_count,
        SUM(CASE WHEN created_at_ms<? THEN 1 ELSE 0 END) AS baseline_count
       FROM nrf_cloud_usage_attempts
       WHERE owner_id=? AND created_at_ms>=? AND created_at_ms<?
       GROUP BY meter_key`,
    )
    .bind(currentStart, currentStart, ownerId, baselineStart, now)
    .all<{ meter_key: string; current_count: number; baseline_count: number }>();
  return rows.results
    .map((row) => {
      const count = row.current_count ?? 0;
      const baselineCount = (row.baseline_count ?? 0) / (7 * 24);
      const thresholdCount = Math.max(5, Math.ceil(baselineCount * 3));
      return {
        meter_key: row.meter_key,
        window_start_ms: currentStart,
        window_end_ms: now,
        count,
        baseline_count: baselineCount,
        ratio: baselineCount > 0 ? count / baselineCount : null,
        threshold_count: thresholdCount,
      };
    })
    .filter((spike) => spike.count >= spike.threshold_count)
    .sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0) || a.meter_key.localeCompare(b.meter_key));
}

export async function getNrfCloudDailyUsage(
  db: CloudDb,
  ownerId: string,
  from: number,
  to: number,
  meterKey?: string,
  cursor?: string,
  limit = 500,
) {
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    to <= from ||
    to - from > 366 * 86400000 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 1000 ||
    (meterKey && !CLOUD_METERS.includes(meterKey as CloudMeter))
  )
    return { ok: false as const, code: 'invalid_range' };
  let afterDay = from - 86400000;
  let afterMeter = '';
  if (cursor) {
    try {
      const decoded = JSON.parse(decodeURIComponent(atob(cursor)));
      if (
        decoded.owner !== ownerId ||
        decoded.from !== from ||
        decoded.to !== to ||
        decoded.meter !== (meterKey ?? null) ||
        !Number.isSafeInteger(decoded.day) ||
        typeof decoded.key !== 'string'
      )
        throw Error();
      afterDay = decoded.day;
      afterMeter = decoded.key;
    } catch {
      return { ok: false as const, code: 'invalid_cursor' };
    }
  }
  const rows = await db
    .prepare(
      `SELECT day_ms,meter_key,attempted,succeeded,failed,uncertain,estimated_micro_usd
    FROM nrf_cloud_usage_daily WHERE owner_id=? AND day_ms>=? AND day_ms<?
      AND (day_ms,meter_key)>(?,?) AND (? IS NULL OR meter_key=?)
    ORDER BY day_ms,meter_key LIMIT ?`,
    )
    .bind(
      ownerId,
      Math.floor(from / 86400000) * 86400000,
      Math.ceil(to / 86400000) * 86400000,
      afterDay,
      afterMeter,
      meterKey ?? null,
      meterKey ?? null,
      limit + 1,
    )
    .all<any>();
  const page = rows.results.slice(0, limit);
  const last = page.at(-1);
  const next =
    rows.results.length > limit && last
      ? btoa(
          encodeURIComponent(
            JSON.stringify({
              owner: ownerId,
              from,
              to,
              meter: meterKey ?? null,
              day: last.day_ms,
              key: last.meter_key,
            }),
          ),
        )
      : null;
  return {
    ok: true as const,
    records: page.map((row: any) => ({
      day_ms: row.day_ms,
      meter_key: row.meter_key,
      attempted: row.attempted,
      succeeded: row.succeeded,
      failed: row.failed,
      uncertain: row.uncertain,
      estimated_usd: usd(row.estimated_micro_usd),
    })),
    next_cursor: next,
  };
}
