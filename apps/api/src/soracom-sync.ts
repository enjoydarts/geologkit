import {
  createSoracomProvider,
  SoracomProviderError,
  type SoracomDailyProvider,
} from './soracom-provider';
import {
  DAY_MS,
  getSimUsage,
  monthBounds,
  parseSoracomConfig,
  registerSoracomLines,
  type SoracomConfigEnv,
  type SoracomLine,
} from './soracom-usage';
import { notifySoracomUsage } from './soracom-notifications';
import type { EmailServiceBinding } from './cloud-budget-email';

export type SoracomSyncEnv = SoracomConfigEnv & {
  DB: D1Database;
  SORACOM_AUTH_KEY_ID?: string;
  SORACOM_AUTH_KEY?: string;
  EMAIL?: EmailServiceBinding;
  ALERT_FROM?: string;
  ALERT_TO?: string;
};
type State = {
  last_success_ms: number | null;
  pending_from_ms: number | null;
  last_reconcile_day_ms: number | null;
};
type Clock = () => number;
const dayOf = (time: number) => Math.floor(time / DAY_MS) * DAY_MS;
const LEASE_MS = 8 * 60_000;
const MAX_SYNC_DAYS = 62;
let cachedProvider: { id: string; key: string; provider: SoracomDailyProvider } | null = null;
function providerFor(env: SoracomSyncEnv) {
  if (!env.SORACOM_AUTH_KEY_ID || !env.SORACOM_AUTH_KEY)
    throw new SoracomProviderError('missing_credentials');
  if (
    cachedProvider?.id !== env.SORACOM_AUTH_KEY_ID ||
    cachedProvider.key !== env.SORACOM_AUTH_KEY
  ) {
    cachedProvider = {
      id: env.SORACOM_AUTH_KEY_ID,
      key: env.SORACOM_AUTH_KEY,
      provider: createSoracomProvider({
        authKeyId: env.SORACOM_AUTH_KEY_ID,
        authKey: env.SORACOM_AUTH_KEY,
      }),
    };
  }
  return cachedProvider.provider;
}
function planRange(state: State, now: number) {
  const current = monthBounds(undefined, now),
    today = dayOf(now),
    previous = monthBounds(undefined, current.from - 1);
  const reconcile = state.last_success_ms !== null && state.last_reconcile_day_ms !== today;
  let from =
    state.last_success_ms === null ? current.from : reconcile ? previous.from : today - 2 * DAY_MS;
  if (state.last_success_ms !== null && now - state.last_success_ms > 2 * 60 * 60 * 1000)
    from = Math.min(from, dayOf(state.last_success_ms) - 2 * DAY_MS);
  if (state.pending_from_ms !== null) from = Math.min(from, dayOf(state.pending_from_ms));
  const earliest = new Date(now);
  earliest.setUTCMonth(earliest.getUTCMonth() - 18);
  from = Math.max(from, dayOf(earliest.getTime()));
  const to = Math.min(now, from + MAX_SYNC_DAYS * DAY_MS);
  return {
    from,
    to,
    pending: to < now ? dayOf(to) : null,
    reconcile: reconcile && from <= previous.from && to === now,
    today,
  };
}
async function claim(db: D1Database, line: string, now: number, token: string) {
  await db.prepare('INSERT OR IGNORE INTO soracom_sync_state(line_key) VALUES(?)').bind(line).run();
  return db
    .prepare(
      `UPDATE soracom_sync_state SET lease_token=?,lease_until_ms=?,last_attempt_ms=?
    WHERE line_key=? AND (lease_until_ms IS NULL OR lease_until_ms<=?)
    RETURNING last_success_ms,pending_from_ms,last_reconcile_day_ms`,
    )
    .bind(token, now + LEASE_MS, now, line, now)
    .first<State>();
}
async function failed(
  db: D1Database,
  line: string,
  token: string,
  from: number,
  code: string,
  now: number,
  retryDelayMs = 0,
  detail: string | null = null,
) {
  await db
    .prepare(
      `UPDATE soracom_sync_state SET last_error=?,last_error_detail=?,pending_from_ms=CASE WHEN pending_from_ms IS NULL THEN ? ELSE min(pending_from_ms,?) END,
    lease_token=NULL,lease_until_ms=? WHERE line_key=? AND lease_token=? AND lease_until_ms>=?`,
    )
    .bind(
      code,
      detail,
      from,
      from,
      retryDelayMs > 0 ? Math.min(Number.MAX_SAFE_INTEGER, now + retryDelayMs) : null,
      line,
      token,
      now,
    )
    .run();
}
async function syncLine(
  env: SoracomSyncEnv,
  line: SoracomLine,
  clock: Clock,
  provider?: SoracomDailyProvider,
  privateIds: string[] = [line.sim_id],
) {
  const started = clock(),
    token = crypto.randomUUID();
  const state = await claim(env.DB, line.line_key, started, token);
  if (!state) return 'locked';
  const range = planRange(state, started);
  if (range.from >= range.to) {
    await env.DB.prepare(
      'UPDATE soracom_sync_state SET lease_token=NULL,lease_until_ms=NULL WHERE line_key=? AND lease_token=?',
    )
      .bind(line.line_key, token)
      .run();
    return 'pending';
  }
  let committed = false;
  try {
    const rows = await (provider ?? providerFor(env)).getDaily(line.sim_id, range.from, range.to);
    const expected = Math.ceil((range.to - range.from) / DAY_MS);
    if (rows.length !== expected || rows.some((row, i) => row.day_ms !== range.from + i * DAY_MS))
      throw new SoracomProviderError('invalid_response');
    const acquired = clock();
    const statements = rows.map((row) =>
      env.DB.prepare(
        `INSERT INTO soracom_usage_daily(line_key,day_ms,upload_bytes,download_bytes,fetched_at_ms,period_end_ms,state)
      SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM soracom_sync_state WHERE line_key=? AND lease_token=? AND lease_until_ms>=?)
      ON CONFLICT(line_key,day_ms) DO UPDATE SET upload_bytes=CASE WHEN excluded.state='missing' THEN soracom_usage_daily.upload_bytes ELSE excluded.upload_bytes END,
      download_bytes=CASE WHEN excluded.state='missing' THEN soracom_usage_daily.download_bytes ELSE excluded.download_bytes END,
      period_end_ms=CASE WHEN excluded.state='missing' THEN soracom_usage_daily.period_end_ms ELSE excluded.period_end_ms END,
      fetched_at_ms=excluded.fetched_at_ms,state=excluded.state WHERE excluded.fetched_at_ms>=soracom_usage_daily.fetched_at_ms`,
      ).bind(
        line.line_key,
        row.day_ms,
        row.upload_bytes,
        row.download_bytes,
        acquired,
        row.period_end_ms,
        row.state,
        line.line_key,
        token,
        acquired,
      ),
    );
    statements.push(
      env.DB.prepare(
        `UPDATE soracom_sync_state SET last_success_ms=?,last_error=NULL,last_error_detail=NULL,pending_from_ms=?,
      last_reconcile_day_ms=CASE WHEN ?=1 THEN ? ELSE last_reconcile_day_ms END,lease_token=NULL,lease_until_ms=NULL
      WHERE line_key=? AND lease_token=? AND lease_until_ms>=?`,
      ).bind(
        acquired,
        range.pending,
        range.reconcile ? 1 : 0,
        range.today,
        line.line_key,
        token,
        acquired,
      ),
    );
    const results = await env.DB.batch(statements);
    committed = results.at(-1)?.meta.changes === 1;
  } catch (error) {
    await failed(
      env.DB,
      line.line_key,
      token,
      range.from,
      error instanceof SoracomProviderError ? error.code : 'storage_unavailable',
      clock(),
      error instanceof SoracomProviderError ? error.retryDelayMs : 0,
      error instanceof SoracomProviderError ? (error.detail ?? null) : null,
    );
    return 'failed';
  }
  if (!committed) return 'lease_lost';
  // Notifications are a separate delivery operation. A successful statistics
  // write is not rolled back or marked failed if the email service is down.
  const now = clock(),
    month = monthBounds(undefined, now);
  if (range.to <= month.from || range.pending !== null) return 'synced';
  try {
    const assigned = await env.DB.prepare(
      `SELECT d.id,d.name,d.owner_id FROM soracom_line_assignments a JOIN devices d ON d.id=a.device_id
      WHERE a.line_key=? AND a.from_ms<? AND COALESCE(a.to_ms,9007199254740991)>? AND d.revoked_at_ms IS NULL ORDER BY a.from_ms DESC LIMIT 1`,
    )
      .bind(line.line_key, month.to, month.from)
      .first<{ id: string; name: string; owner_id: string }>();
    if (assigned && env.EMAIL) {
      const usage = await getSimUsage(
        env.DB,
        assigned.owner_id,
        assigned.id,
        month.month,
        false,
        env,
        now,
      );
      const summary = usage.lines.find((item) => item.line_key === line.line_key);
      if (summary?.status === 'ok' && summary.total_bytes !== null && summary.cap_bytes !== null) {
        await notifySoracomUsage(
          env,
          {
            lineKey: line.line_key,
            month: month.month,
            deviceName: privateIds.some((id) => assigned.name.includes(id))
              ? line.display_name
              : assigned.name,
            deviceId: assigned.id,
            totalBytes: summary.total_bytes,
            capBytes: summary.cap_bytes,
            forecastBytes: summary.forecast_bytes,
            statisticsThrough: summary.statistics_through,
          },
          now,
        );
      }
    }
  } catch {
    /* Fixed-state notification claims preserve failure handling; never log provider content. */
  }
  return 'synced';
}

export async function syncSoracomUsage(
  env: SoracomSyncEnv,
  dependencies: { clock?: Clock; provider?: SoracomDailyProvider; initialOnly?: boolean } = {},
) {
  const config = parseSoracomConfig(env);
  if (!config.enabled) return { status: 'disabled', synced: 0, failed: 0 };
  if (config.error) return { status: config.error, synced: 0, failed: 0 };
  const clock = dependencies.clock ?? Date.now;
  const now = clock();
  try {
    await registerSoracomLines(env.DB, config.lines, now);
  } catch {
    return { status: 'invalid_configuration', synced: 0, failed: 0 };
  }
  const month = monthBounds(undefined, now),
    prior = monthBounds(undefined, month.from - 1);
  let lines = config.lines.filter((line) =>
    line.assignments.some((a) => a.from_ms < month.to && (a.to_ms ?? Infinity) > prior.from),
  );
  if (dependencies.initialOnly) {
    // The quarter-hour cron is a bootstrap retry only. Once a line has ever
    // synced successfully, leave it to the regular hourly reconciliation.
    const pending: typeof lines = [];
    for (const line of lines) {
      const state = await env.DB.prepare(
        'SELECT last_success_ms,last_error,lease_until_ms FROM soracom_sync_state WHERE line_key=?',
      )
        .bind(line.line_key)
        .first<{
          last_success_ms: number | null;
          last_error: string | null;
          lease_until_ms: number | null;
        }>();
      if (
        !state ||
        (state.last_success_ms === null &&
          (state.last_error === null ||
            state.last_error === 'provider_unavailable' ||
            state.last_error === 'rate_limited') &&
          (state.lease_until_ms === null || state.lease_until_ms <= now))
      )
        pending.push(line);
    }
    lines = pending;
  }
  let synced = 0,
    failures = 0;
  for (const line of lines) {
    try {
      const result = await syncLine(
        env,
        line,
        clock,
        dependencies.provider,
        config.lines.flatMap((line) => [line.sim_id, line.binding_nonce]),
      );
      synced += Number(result === 'synced');
      failures += Number(result === 'failed' || result === 'lease_lost');
    } catch {
      failures++;
    }
  }
  return { status: failures ? 'partial' : 'ok', synced, failed: failures };
}
