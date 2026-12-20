import { z } from 'zod';
import { summarizeUsage } from './soracom-math';

export const DAY_MS = 86_400_000;
const MAX_TIME = 253_402_300_799_999;
const safeInteger = z.number().int().safe().nonnegative();
const timestamp = safeInteger.max(MAX_TIME);
const monthValue = z.string().regex(/^(?:20\d{2}|21\d{2})-(?:0[1-9]|1[0-2])$/);
const assignmentSchema = z
  .strictObject({
    device_id: z.string().min(1).max(128),
    from_ms: timestamp,
    to_ms: timestamp.nullable(),
  })
  .refine((a) => a.to_ms === null || a.from_ms < a.to_ms);
const planSchema = z
  .strictObject({
    month: monthValue,
    quota_mb: z.number().finite().positive().max(1_000_000_000),
    bytes_per_mb: safeInteger.positive().nullable().default(null),
    basic_fee_jpy: z.number().finite().nonnegative().max(1_000_000_000).nullable().default(null),
    overage_unit_mb: z.number().finite().positive().max(1_000_000_000).nullable().default(null),
    overage_unit_fee_jpy: z
      .number()
      .finite()
      .nonnegative()
      .max(1_000_000_000)
      .nullable()
      .default(null),
    carry_forward: z.boolean().default(false),
    verified: z.boolean(),
  })
  .refine((p) => p.bytes_per_mb === null || Number.isSafeInteger(p.quota_mb * p.bytes_per_mb))
  .refine((p) => (p.overage_unit_mb === null) === (p.overage_unit_fee_jpy === null))
  .refine(
    (p) =>
      p.overage_unit_mb === null ||
      (p.bytes_per_mb !== null && Number.isSafeInteger(p.overage_unit_mb * p.bytes_per_mb)),
  )
  .refine(
    (p) => !p.carry_forward || (p.verified && p.bytes_per_mb !== null && p.basic_fee_jpy !== null),
  );
const lineSchema = z.strictObject({
  line_key: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  sim_id: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9-]+$/),
  display_name: z.string().min(1).max(80),
  binding_nonce: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .refine((value) => !/^0{64}$/.test(value)),
  assignments: z.array(assignmentSchema).min(1).max(48),
  plans: z.array(planSchema).max(60),
});
export type SoracomLine = z.infer<typeof lineSchema>;
export type SoracomConfigEnv = { SORACOM_USAGE_ENABLED?: string; SORACOM_USAGE_CONFIG?: string };
export const simUsageInputSchema = z.strictObject({
  device_id: z.string().min(1).max(128),
  month: monthValue.optional(),
  include_daily: z.boolean().default(false),
});
const missingSchema = z.array(z.object({ field: z.string(), reason: z.string() }));
const amount = z.number().finite().nonnegative().nullable();
const byteCount = safeInteger.nullable();
const dailySchema = z.object({
  day: z.string(),
  state: z.enum(['complete', 'provisional', 'missing']),
  upload_bytes: byteCount,
  download_bytes: byteCount,
  total_bytes: byteCount,
  valid_fixes: byteCount,
  bytes_per_fix: amount,
  period_end: timestamp.nullable(),
  missing: missingSchema,
});
const lineOutputSchema = z.object({
  line_key: z.string(),
  display_name: z.string(),
  status: z.enum(['pending', 'partial', 'delayed', 'external_error', 'ok']),
  upload_bytes: byteCount,
  download_bytes: byteCount,
  total_bytes: byteCount,
  cap_bytes: byteCount,
  remaining_bytes: byteCount,
  overage_bytes: byteCount,
  usage_percent: amount,
  forecast_bytes: amount,
  forecast_method: z.enum(['remaining_time', 'calendar_average']).nullable(),
  forecast_reference: z.boolean(),
  reference_forecast_bytes: amount,
  forecast_overage_fee_jpy: amount,
  forecast_cost_jpy: amount,
  carried_from_month: monthValue.nullable(),
  basic_fee_jpy: amount,
  bytes_per_mb: byteCount,
  today: dailySchema.nullable(),
  valid_fixes: byteCount,
  bytes_per_fix: amount,
  last_attempt_at: timestamp.nullable(),
  last_success_at: timestamp.nullable(),
  statistics_through: timestamp.nullable(),
  freshness_seconds: amount,
  missing: missingSchema,
  daily: z.array(dailySchema).optional(),
});
export const simUsageOutputSchema = z.object({
  device_id: z.string(),
  month: monthValue,
  period: z.object({ from: timestamp, to: timestamp }),
  status: z.enum([
    'disabled',
    'not_configured',
    'invalid_configuration',
    'device_unavailable',
    'pending',
    'partial',
    'delayed',
    'external_error',
    'ok',
  ]),
  lines: z.array(lineOutputSchema),
  missing: missingSchema,
});
export type SimUsage = z.infer<typeof simUsageOutputSchema>;
export type SimUsageLine = z.infer<typeof lineOutputSchema>;
const overlap = (
  a: { from_ms: number; to_ms: number | null },
  b: { from_ms: number; to_ms: number | null },
) => a.from_ms < (b.to_ms ?? Infinity) && b.from_ms < (a.to_ms ?? Infinity);
export function parseSoracomConfig(env: SoracomConfigEnv): {
  enabled: boolean;
  lines: SoracomLine[];
  error: string | null;
} {
  if (env.SORACOM_USAGE_ENABLED !== 'true') return { enabled: false, lines: [], error: null };
  try {
    const { lines } = z
      .strictObject({ lines: z.array(lineSchema).max(16) })
      .parse(JSON.parse(env.SORACOM_USAGE_CONFIG ?? '{"lines":[]}'));
    const keys = new Set<string>(),
      sims = new Set<string>();
    const assignments = lines.flatMap((line) =>
      line.assignments.map((value) => ({ ...value, line_key: line.line_key })),
    );
    if (assignments.length > 96) throw Error('invalid_configuration');
    for (const line of lines) {
      if (
        keys.has(line.line_key) ||
        sims.has(line.sim_id) ||
        line.line_key.includes(line.sim_id) ||
        line.display_name.includes(line.sim_id) ||
        new Set(line.plans.map((p) => p.month)).size !== line.plans.length
      )
        throw Error('invalid_configuration');
      keys.add(line.line_key);
      sims.add(line.sim_id);
    }
    if (
      lines.some((line) =>
        lines.some(
          (secret) =>
            line.line_key.includes(secret.sim_id) ||
            line.display_name.includes(secret.sim_id) ||
            line.display_name.includes(secret.binding_nonce),
        ),
      )
    )
      throw Error('invalid_configuration');
    for (let i = 0; i < assignments.length; i++)
      for (let j = i + 1; j < assignments.length; j++) {
        const a = assignments[i]!,
          b = assignments[j]!;
        if ((a.device_id === b.device_id || a.line_key === b.line_key) && overlap(a, b))
          throw Error('invalid_configuration');
      }
    return { enabled: true, lines, error: null };
  } catch {
    return { enabled: true, lines: [], error: 'invalid_configuration' };
  }
}
export function monthBounds(month?: string, now = Date.now()) {
  const value = monthValue.parse(month ?? new Date(now).toISOString().slice(0, 7));
  const [year, number] = value.split('-').map(Number);
  return { month: value, from: Date.UTC(year!, number! - 1, 1), to: Date.UTC(year!, number!, 1) };
}

async function bindingFingerprint(line: SoracomLine) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(line.binding_nonce),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`${line.line_key}\n${line.sim_id}`),
  );
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

/** Persist only internal lineage and plan settings. Closing an existing open
 * interval is allowed; past assignments cannot be rewritten or deleted. */
export async function registerSoracomLines(db: D1Database, lines: SoracomLine[], now = Date.now()) {
  if (!lines.length) return;
  const ids = [...new Set(lines.flatMap((line) => line.assignments.map((a) => a.device_id)))];
  const devices = await db
    .prepare(`SELECT id,owner_id FROM devices WHERE id IN (${ids.map(() => '?').join(',')})`)
    .bind(...ids)
    .all<{ id: string; owner_id: string }>();
  const owners = new Map(devices.results.map((d) => [d.id, d.owner_id]));
  const prior = await db
    .prepare(
      `SELECT line_key,owner_id,binding_fingerprint FROM soracom_lines WHERE line_key IN (${lines.map(() => '?').join(',')})`,
    )
    .bind(...lines.map((l) => l.line_key))
    .all<{ line_key: string; owner_id: string; binding_fingerprint: string }>();
  const priorLines = new Map(prior.results.map((l) => [l.line_key, l]));
  const statements: D1PreparedStatement[] = [],
    closures: D1PreparedStatement[] = [],
    changes: D1PreparedStatement[] = [];
  for (const line of lines) {
    const owner = owners.get(line.assignments[0]!.device_id);
    const fingerprint = await bindingFingerprint(line);
    const existing = priorLines.get(line.line_key);
    if (
      !owner ||
      line.assignments.some((a) => owners.get(a.device_id) !== owner) ||
      (existing && (existing.owner_id !== owner || existing.binding_fingerprint !== fingerprint))
    )
      throw Error('invalid_configuration');
    statements.push(
      db
        .prepare(
          'INSERT INTO soracom_lines(line_key,owner_id,display_name,binding_fingerprint) VALUES(?,?,?,?) ON CONFLICT(line_key) DO UPDATE SET display_name=excluded.display_name,owner_id=excluded.owner_id,binding_fingerprint=excluded.binding_fingerprint',
        )
        .bind(line.line_key, owner, line.display_name, fingerprint),
    );
    for (const assignment of [...line.assignments].sort((a, b) => a.from_ms - b.from_ms)) {
      if (assignment.to_ms !== null)
        closures.push(
          db
            .prepare(
              'UPDATE soracom_line_assignments SET to_ms=? WHERE line_key=? AND device_id=? AND from_ms=? AND to_ms IS NULL',
            )
            .bind(assignment.to_ms, line.line_key, assignment.device_id, assignment.from_ms),
        );
      changes.push(
        db
          .prepare(
            'INSERT INTO soracom_line_assignments(line_key,device_id,from_ms,to_ms) VALUES(?,?,?,?) ON CONFLICT(line_key,from_ms) DO UPDATE SET device_id=excluded.device_id,to_ms=excluded.to_ms',
          )
          .bind(line.line_key, assignment.device_id, assignment.from_ms, assignment.to_ms),
      );
    }
    for (const plan of line.plans)
      statements.push(
        db
          .prepare(
            'INSERT INTO soracom_line_plans(line_key,month,quota_mb,bytes_per_mb,basic_fee_jpy,verified,overage_unit_mb,overage_unit_fee_jpy,carry_forward,carried_from_month) VALUES(?,?,?,?,?,?,?,?,?,NULL) ON CONFLICT(line_key,month) DO UPDATE SET quota_mb=excluded.quota_mb,bytes_per_mb=excluded.bytes_per_mb,basic_fee_jpy=excluded.basic_fee_jpy,verified=excluded.verified,overage_unit_mb=excluded.overage_unit_mb,overage_unit_fee_jpy=excluded.overage_unit_fee_jpy,carry_forward=excluded.carry_forward,carried_from_month=NULL',
          )
          .bind(
            line.line_key,
            plan.month,
            plan.quota_mb,
            plan.bytes_per_mb,
            plan.basic_fee_jpy,
            plan.verified ? 1 : 0,
            plan.overage_unit_mb,
            plan.overage_unit_fee_jpy,
            plan.carry_forward ? 1 : 0,
          ),
      );
    const currentBounds = monthBounds(undefined, now);
    const current = currentBounds.month;
    const active = line.assignments.some((assignment) =>
      overlap(assignment, { from_ms: currentBounds.from, to_ms: currentBounds.to }),
    );
    if (!active || line.plans.some((plan) => plan.month === current)) continue;
    const source = [...line.plans]
      .filter((plan) => plan.month < current)
      .sort((a, b) => b.month.localeCompare(a.month))[0];
    if (!source?.carry_forward) continue;
    statements.push(
      db
        .prepare(
          `INSERT INTO soracom_line_plans(line_key,month,quota_mb,bytes_per_mb,basic_fee_jpy,verified,overage_unit_mb,overage_unit_fee_jpy,carry_forward,carried_from_month)
           VALUES(?,?,?,?,?,1,?,?,1,?) ON CONFLICT(line_key,month) DO NOTHING`,
        )
        .bind(
          line.line_key,
          current,
          source.quota_mb,
          source.bytes_per_mb,
          source.basic_fee_jpy,
          source.overage_unit_mb,
          source.overage_unit_fee_jpy,
          source.month,
        ),
    );
  }
  // Close all previous open assignments before inserting new ones across lines.
  await db.batch([...statements, ...closures, ...changes]);
}

type UsageRow = {
  day_ms: number;
  upload_bytes: number | null;
  download_bytes: number | null;
  period_end_ms: number | null;
  state: 'complete' | 'provisional' | 'missing';
};
type SyncRow = {
  last_attempt_ms: number | null;
  last_success_ms: number | null;
  last_error: string | null;
};
type StoredAssignment = { from_ms: number; to_ms: number | null };
type StoredPlan = {
  quota_mb: number;
  bytes_per_mb: number | null;
  basic_fee_jpy: number | null;
  overage_unit_mb: number | null;
  overage_unit_fee_jpy: number | null;
  carried_from_month: string | null;
  verified: number;
};
const dayOf = (time: number) => Math.floor(time / DAY_MS) * DAY_MS;
const blankDay = (day: number): UsageRow => ({
  day_ms: day,
  state: 'missing',
  upload_bytes: null,
  download_bytes: null,
  period_end_ms: null,
});
const totalBytes = (row: UsageRow) =>
  row.upload_bytes === null ||
  row.download_bytes === null ||
  !Number.isSafeInteger(row.upload_bytes + row.download_bytes)
    ? null
    : row.upload_bytes + row.download_bytes;
function covers(assignments: StoredAssignment[], from: number, to: number) {
  let covered = from;
  for (const a of assignments) {
    if (a.from_ms > covered) break;
    if ((a.to_ms ?? Infinity) > covered) covered = a.to_ms ?? Infinity;
    if (covered >= to) return true;
  }
  return false;
}

/** Read observation-time counts, using completed coordinate-free daily rollups
 * where available. Pruned raw data without a clean daily aggregate stays unknown. */
async function locationCounts(db: D1Database, device: string, from: number, to: number) {
  const [raw, cached, archived, unsynchronized] = await db.batch([
    db
      .prepare(
        `SELECT (observed_at_ms/86400000)*86400000 AS day_ms,COUNT(*) AS records,
      SUM(CASE WHEN json_extract(payload_json,'$.data.status')='ok' AND json_extract(payload_json,'$.data.method')='gnss'
      AND json_type(payload_json,'$.data.lat') IN ('integer','real') AND json_extract(payload_json,'$.data.lat') BETWEEN -90 AND 90
      AND json_type(payload_json,'$.data.lon') IN ('integer','real') AND json_extract(payload_json,'$.data.lon') BETWEEN -180 AND 180
      AND json_type(payload_json,'$.data.accuracy_m') IN ('integer','real') AND json_extract(payload_json,'$.data.accuracy_m') BETWEEN 0 AND 30 THEN 1 ELSE 0 END) AS fixes,
      SUM(CASE WHEN json_extract(payload_json,'$.data.method') IS NULL OR json_extract(payload_json,'$.data.method') NOT IN ('gnss','wifi','cell','groundfix','none') THEN 1 ELSE 0 END) AS unknown
      FROM telemetry_records WHERE device_id=? AND kind='location' AND observed_at_ms>=? AND observed_at_ms<? GROUP BY day_ms`,
      )
      .bind(device, from, to),
    db
      .prepare(
        `SELECT day_ms,json_extract(summary_json,'$.gnssPoints') AS fixes,json_extract(summary_json,'$.total') AS records FROM mcp_location_days
      WHERE device_id=? AND day_ms>=? AND day_ms<? AND generation=computed_generation AND summary_json IS NOT NULL`,
      )
      .bind(device, from, to),
    db
      .prepare(
        `SELECT DISTINCT s.day_ms FROM archived_segments s JOIN archived_segment_records a ON a.segment_id=s.id
      WHERE s.device_id=? AND s.day_ms>=? AND s.day_ms<? AND NOT EXISTS (SELECT 1 FROM telemetry_records t WHERE t.device_id=a.device_id AND t.record_id=a.record_id)`,
      )
      .bind(device, from, to),
    db
      .prepare(
        `SELECT DISTINCT (received_at_ms/86400000)*86400000 AS day_ms FROM telemetry_records WHERE device_id=? AND kind='location' AND observed_at_ms IS NULL AND received_at_ms>=? AND received_at_ms<?`,
      )
      .bind(device, from, to),
  ]);
  const rawByDay = new Map(
    (raw!.results as { day_ms: number; records: number; fixes: number; unknown: number }[]).map(
      (row) => [row.day_ms, row],
    ),
  );
  const cachedByDay = new Map(
    (cached!.results as { day_ms: number; records: number; fixes: number }[]).map((row) => [
      row.day_ms,
      row,
    ]),
  );
  const prunedDays = new Set((archived!.results as { day_ms: number }[]).map((row) => row.day_ms));
  const unknownTimeDays = new Set(
    (unsynchronized!.results as { day_ms: number }[]).map((row) => row.day_ms),
  );
  return (row: UsageRow): { count: number | null; reason: string | null } => {
    const day = row.day_ms;
    if (!row.period_end_ms) return { count: null, reason: 'statistics_period_end_unknown' };
    if (unknownTimeDays.has(day)) return { count: null, reason: 'observation_time_unsynchronized' };
    const measured = rawByDay.get(day);
    const cache = row.period_end_ms === day + DAY_MS ? cachedByDay.get(day) : undefined;
    if (prunedDays.has(day))
      return cache && cache.records > 0 && Number.isSafeInteger(cache.fixes)
        ? { count: cache.fixes, reason: cache.fixes === 0 ? 'no_valid_fixes' : null }
        : { count: null, reason: 'location_archive_restore_required' };
    if (!measured?.records) return { count: null, reason: 'location_records_missing' };
    if (measured.unknown > 0) return { count: null, reason: 'location_source_unknown' };
    if (row.period_end_ms !== day + DAY_MS && row.period_end_ms !== to)
      return { count: null, reason: 'statistics_period_mismatch' };
    return { count: measured.fixes, reason: measured.fixes === 0 ? 'no_valid_fixes' : null };
  };
}

export async function getSimUsage(
  db: D1Database,
  ownerId: string,
  deviceId: string,
  month: string | undefined,
  includeDaily: boolean,
  env: SoracomConfigEnv,
  now = Date.now(),
): Promise<SimUsage> {
  const selected = monthBounds(month, now);
  if (selected.from > now) throw Error('invalid_month');
  const base = {
    device_id: deviceId,
    month: selected.month,
    period: { from: selected.from, to: selected.to },
  };
  const config = parseSoracomConfig(env);
  const owned = await db
    .prepare('SELECT 1 AS ok FROM devices WHERE id=? AND owner_id=? AND revoked_at_ms IS NULL')
    .bind(deviceId, ownerId)
    .first();
  if (!owned)
    return {
      ...base,
      status: 'device_unavailable',
      lines: [],
      missing: [{ field: 'device', reason: 'device_unavailable' }],
    };
  if (!config.enabled) return { ...base, status: 'disabled', lines: [], missing: [] };
  if (config.error)
    return {
      ...base,
      status: 'invalid_configuration',
      lines: [],
      missing: [{ field: 'configuration', reason: config.error }],
    };
  // Ensure a secret reconfiguration cannot make a previously registered line's
  // history appear to belong to a different provider SIM, even before sync.
  const configured = config.lines.filter((line) =>
    line.assignments.some(
      (a) => a.device_id === deviceId && overlap(a, { from_ms: selected.from, to_ms: selected.to }),
    ),
  );
  if (configured.length) {
    const prior = await db
      .prepare(
        `SELECT line_key,owner_id,binding_fingerprint FROM soracom_lines WHERE line_key IN (${configured.map(() => '?').join(',')})`,
      )
      .bind(...configured.map((line) => line.line_key))
      .all<{ line_key: string; owner_id: string; binding_fingerprint: string }>();
    for (const line of configured) {
      const stored = prior.results.find((row) => row.line_key === line.line_key);
      if (
        stored &&
        (stored.owner_id !== ownerId ||
          stored.binding_fingerprint !== (await bindingFingerprint(line)))
      )
        return {
          ...base,
          status: 'invalid_configuration',
          lines: [],
          missing: [{ field: 'configuration', reason: 'invalid_configuration' }],
        };
    }
  }
  const stored = await db
    .prepare(
      `SELECT l.line_key,l.display_name,a.from_ms,a.to_ms FROM soracom_line_assignments a
    JOIN soracom_lines l ON l.line_key=a.line_key WHERE a.device_id=? AND l.owner_id=? AND a.from_ms<? AND COALESCE(a.to_ms,9007199254740991)>? ORDER BY a.from_ms`,
    )
    .bind(deviceId, ownerId, selected.to, selected.from)
    .all<{ line_key: string; display_name: string; from_ms: number; to_ms: number | null }>();
  const lineAssignments = new Map<
    string,
    { display_name: string; assignments: StoredAssignment[] }
  >();
  for (const row of stored.results) {
    const item = lineAssignments.get(row.line_key) ?? {
      display_name: row.display_name,
      assignments: [],
    };
    item.assignments.push({ from_ms: row.from_ms, to_ms: row.to_ms });
    lineAssignments.set(row.line_key, item);
  }
  const lines: SimUsageLine[] = [];
  const end = Math.min(selected.to, now);
  for (const [lineKey, assignment] of lineAssignments) {
    const [records, stateResult, planResult] = await db.batch([
      db
        .prepare(
          'SELECT day_ms,upload_bytes,download_bytes,period_end_ms,state FROM soracom_usage_daily WHERE line_key=? AND day_ms>=? AND day_ms<? ORDER BY day_ms',
        )
        .bind(lineKey, selected.from, end),
      db
        .prepare(
          'SELECT last_attempt_ms,last_success_ms,last_error FROM soracom_sync_state WHERE line_key=?',
        )
        .bind(lineKey),
      db
        .prepare(
          'SELECT quota_mb,bytes_per_mb,basic_fee_jpy,verified,overage_unit_mb,overage_unit_fee_jpy,carried_from_month FROM soracom_line_plans WHERE line_key=? AND month=?',
        )
        .bind(lineKey, selected.month),
    ]);
    const storedDays = new Map(
      (records!.results as unknown as UsageRow[]).map((row) => [row.day_ms, row]),
    );
    const state = (stateResult!.results[0] ?? null) as SyncRow | null;
    const plan = (planResult!.results[0] ?? null) as StoredPlan | null;
    const cap = plan?.verified && plan.bytes_per_mb ? plan.quota_mb * plan.bytes_per_mb : null;
    const rawEnd = Math.max(
      selected.from,
      ...[...storedDays.values()]
        .filter((row) => row.state !== 'missing')
        .map((row) => row.period_end_ms ?? selected.from),
    );
    const countFor =
      rawEnd > selected.from
        ? await locationCounts(db, deviceId, selected.from, rawEnd)
        : () => ({ count: null, reason: 'statistics_period_end_unknown' });
    const days = [] as Array<UsageRow & { valid_fixes: number | null; fix_reason: string | null }>;
    for (let day = selected.from; day < end; day += DAY_MS) {
      const row = storedDays.get(day) ?? blankDay(day);
      const fix =
        row.state === 'missing'
          ? { count: null, reason: 'usage_missing' }
          : row.period_end_ms === null
            ? { count: null, reason: 'statistics_period_end_unknown' }
            : !covers(assignment.assignments, day, row.period_end_ms)
              ? { count: null, reason: 'assignment_period_mismatch' }
              : countFor(row);
      days.push({ ...row, valid_fixes: fix.count, fix_reason: fix.reason });
    }
    const summary = summarizeUsage(
      days,
      selected.from,
      selected.to,
      now,
      state?.last_success_ms ?? null,
      cap,
      plan?.verified ? plan.basic_fee_jpy : null,
      plan?.verified && plan.bytes_per_mb && plan.overage_unit_mb
        ? plan.overage_unit_mb * plan.bytes_per_mb
        : null,
      plan?.verified ? plan.overage_unit_fee_jpy : null,
    );
    const daily = days.map((row) => ({
      day: new Date(row.day_ms).toISOString().slice(0, 10),
      state: row.state,
      upload_bytes: row.upload_bytes,
      download_bytes: row.download_bytes,
      total_bytes: totalBytes(row),
      valid_fixes: row.valid_fixes,
      bytes_per_fix:
        row.state !== 'missing' && row.valid_fixes && totalBytes(row) !== null
          ? totalBytes(row)! / row.valid_fixes
          : null,
      period_end: row.period_end_ms,
      missing: [
        ...(row.state === 'missing' ? [{ field: 'usage', reason: 'usage_missing' }] : []),
        ...(row.fix_reason ? [{ field: 'bytes_per_fix', reason: row.fix_reason }] : []),
      ],
    }));
    const missing = [
      ...(!summary.complete ? [{ field: 'usage', reason: 'partial_usage' }] : []),
      ...(summary.stale ? [{ field: 'sync', reason: 'sync_delayed' }] : []),
      ...(state?.last_error ? [{ field: 'sync', reason: state.last_error }] : []),
      ...(cap === null ? [{ field: 'cap_bytes', reason: 'plan_or_unit_unverified' }] : []),
      ...(summary.bytes_per_fix === null
        ? [
            {
              field: 'bytes_per_fix',
              reason:
                [...new Set(days.map((row) => row.fix_reason).filter(Boolean))].join(',') ||
                'no_valid_fixes',
            },
          ]
        : []),
      ...(now < selected.to && summary.forecast_bytes === null
        ? [{ field: 'forecast_bytes', reason: 'forecast_unavailable' }]
        : []),
    ];
    const status = state?.last_error
      ? 'external_error'
      : !state?.last_success_ms
        ? 'pending'
        : summary.stale
          ? 'delayed'
          : !summary.complete
            ? 'partial'
            : 'ok';
    const { complete: _, stale: __, ...metrics } = summary;
    lines.push({
      line_key: lineKey,
      display_name: assignment.display_name,
      status,
      ...metrics,
      cap_bytes: cap,
      basic_fee_jpy: plan?.verified ? plan.basic_fee_jpy : null,
      carried_from_month: plan?.carried_from_month ?? null,
      bytes_per_mb: plan?.verified ? plan.bytes_per_mb : null,
      today:
        daily.find((row) => row.day === new Date(dayOf(now)).toISOString().slice(0, 10)) ?? null,
      last_attempt_at: state?.last_attempt_ms ?? null,
      last_success_at: state?.last_success_ms ?? null,
      freshness_seconds:
        state?.last_success_ms == null
          ? null
          : Math.max(0, Math.floor((now - state.last_success_ms) / 1000)),
      missing,
      ...(includeDaily ? { daily } : {}),
    });
  }
  // Configuration itself is private. Until the scheduled job has registered the
  // immutable lineage, do not return stored data for a newly configured key.
  const pending = config.lines.some(
    (line) =>
      !lineAssignments.has(line.line_key) &&
      line.assignments.some(
        (a) =>
          a.device_id === deviceId && overlap(a, { from_ms: selected.from, to_ms: selected.to }),
      ),
  );
  const status = !lines.length
    ? pending
      ? 'pending'
      : 'not_configured'
    : lines.some((line) => line.status === 'external_error')
      ? 'external_error'
      : lines.some((line) => line.status === 'delayed')
        ? 'delayed'
        : pending || lines.some((line) => line.status === 'partial' || line.status === 'pending')
          ? 'partial'
          : 'ok';
  return simUsageOutputSchema.parse({
    ...base,
    status,
    lines,
    missing: pending
      ? [{ field: 'sync', reason: 'initial_sync_pending' }]
      : !lines.length
        ? [{ field: 'line', reason: 'not_configured' }]
        : [],
  });
}
