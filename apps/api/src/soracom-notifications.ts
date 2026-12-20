import { validAddress, type EmailServiceBinding } from './cloud-budget-email';

type Env = { DB: D1Database; EMAIL?: EmailServiceBinding; ALERT_FROM?: string; ALERT_TO?: string };
type Input = {
  lineKey: string;
  month: string;
  deviceName: string;
  deviceId: string;
  totalBytes: number;
  capBytes: number;
  forecastBytes: number | null;
  statisticsThrough: number | null;
};
type Result = {
  status:
    | 'sent'
    | 'duplicate'
    | 'below_threshold'
    | 'invalid_input'
    | 'not_configured'
    | 'failed'
    | 'uncertain';
  thresholdPct: number | null;
};
const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
const bytes = (n: number) => `${Math.round(n).toLocaleString('ja-JP')} B`;

export async function notifySoracomUsage(
  env: Env,
  input: Input,
  now = Date.now(),
): Promise<Result> {
  const {
    lineKey,
    month,
    deviceName,
    deviceId,
    totalBytes,
    capBytes,
    forecastBytes,
    statisticsThrough,
  } = input;
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    now > 253402300799999 ||
    !/^[a-z][a-z0-9_-]{0,63}$/.test(lineKey) ||
    month !== new Date(now).toISOString().slice(0, 7) ||
    !deviceName ||
    deviceName.length > 200 ||
    !deviceId ||
    deviceId.length > 128 ||
    !Number.isSafeInteger(totalBytes) ||
    totalBytes < 0 ||
    !Number.isSafeInteger(capBytes) ||
    capBytes <= 0 ||
    (forecastBytes !== null && (!Number.isFinite(forecastBytes) || forecastBytes < 0)) ||
    (statisticsThrough !== null &&
      (!Number.isSafeInteger(statisticsThrough) ||
        statisticsThrough < 0 ||
        statisticsThrough > now))
  )
    return { status: 'invalid_input', thresholdPct: null };
  const actual = BigInt(totalBytes) * 100n,
    cap = BigInt(capBytes);
  const threshold = actual >= cap * 90n ? 90 : actual >= cap * 80n ? 80 : null;
  if (threshold === null) return { status: 'below_threshold', thresholdPct: null };
  if (!env.EMAIL || !validAddress(env.ALERT_FROM) || !validAddress(env.ALERT_TO))
    return { status: 'not_configured', thresholdPct: threshold };
  const token = crypto.randomUUID();
  // A higher claim blocks a lower alert; an already in-flight lower send must
  // finish before a higher alert can be claimed. One compound statement fences
  // concurrent runs even when their usage snapshots differ.
  const claim = await env.DB.prepare(
    `INSERT INTO soracom_usage_notifications(line_key,month,threshold_pct,state,claim_token,attempted_at_ms)
    SELECT ?,?,?,'claimed',?,? WHERE NOT EXISTS (
      SELECT 1 FROM soracom_usage_notifications WHERE line_key=? AND month=? AND
      ((threshold_pct>? AND state IN ('claimed','sent','skipped','uncertain')) OR (threshold_pct<? AND state='claimed')))
    ON CONFLICT(line_key,month,threshold_pct) DO UPDATE SET state='claimed',claim_token=excluded.claim_token,attempted_at_ms=excluded.attempted_at_ms
    WHERE soracom_usage_notifications.state='failed'`,
  )
    .bind(lineKey, month, threshold, token, now, lineKey, month, threshold, threshold)
    .run();
  if (claim.meta.changes !== 1) return { status: 'duplicate', thresholdPct: threshold };
  const url = `https://app.geologkit.com/sim-usage?device=${encodeURIComponent(deviceId)}`;
  const through = statisticsThrough === null ? '不明' : new Date(statisticsThrough).toISOString();
  const forecast = forecastBytes === null ? '不明' : bytes(forecastBytes);
  const rest = bytes(Math.max(capBytes - totalBytes, 0));
  const subject = `GeoLogKit: SORACOM通信量が${threshold}%に到達`;
  const text = `${deviceName} の月間通信量が${threshold}%に到達しました。\n対象月: ${month} (UTC)\n使用量: ${bytes(totalBytes)} / 枠: ${bytes(capBytes)}\n残容量: ${rest}\n月末予測: ${forecast}\n統計対象末: ${through} (UTC)\n確認日時: ${new Date(now).toISOString()}\n${url}`;
  const html = `<p>${esc(deviceName)} の月間通信量が${threshold}%に到達しました。</p><p>対象月: ${month} (UTC)<br>使用量: ${bytes(totalBytes)} / 枠: ${bytes(capBytes)}<br>残容量: ${rest}<br>月末予測: ${forecast}<br>統計対象末: ${esc(through)} (UTC)<br>確認日時: ${new Date(now).toISOString()}</p><p><a href="${url}">SIM通信量を確認</a></p>`;
  let delivery: { messageId: string };
  try {
    delivery = await env.EMAIL.send({
      to: env.ALERT_TO,
      from: env.ALERT_FROM,
      subject,
      text,
      html,
    });
  } catch {
    await env.DB.prepare(
      "UPDATE soracom_usage_notifications SET state='failed' WHERE line_key=? AND month=? AND threshold_pct=? AND claim_token=? AND state='claimed'",
    )
      .bind(lineKey, month, threshold, token)
      .run();
    return { status: 'failed', thresholdPct: threshold };
  }
  // After acceptance, a failed storage operation must never make the send
  // retryable. A claimed/uncertain delivery can be checked by an operator.
  try {
    if (!delivery || typeof delivery.messageId !== 'string' || !delivery.messageId) {
      await env.DB.prepare(
        "UPDATE soracom_usage_notifications SET state='uncertain' WHERE line_key=? AND month=? AND threshold_pct=? AND claim_token=? AND state='claimed'",
      )
        .bind(lineKey, month, threshold, token)
        .run();
      return { status: 'uncertain', thresholdPct: threshold };
    }
    const statements = [
      env.DB.prepare(
        "UPDATE soracom_usage_notifications SET state='sent',sent_at_ms=? WHERE line_key=? AND month=? AND threshold_pct=? AND claim_token=? AND state='claimed'",
      ).bind(now, lineKey, month, threshold, token),
    ];
    if (threshold === 90)
      statements.push(
        env.DB.prepare(
          `INSERT INTO soracom_usage_notifications(line_key,month,threshold_pct,state,attempted_at_ms)
      SELECT ?,?,80,'skipped',? WHERE EXISTS(SELECT 1 FROM soracom_usage_notifications WHERE line_key=? AND month=? AND threshold_pct=90 AND state='sent' AND claim_token=?)
      ON CONFLICT(line_key,month,threshold_pct) DO UPDATE SET state='skipped' WHERE soracom_usage_notifications.state='failed'`,
        ).bind(lineKey, month, now, lineKey, month, token),
      );
    const result = await env.DB.batch(statements);
    return {
      status: result[0]?.meta.changes === 1 ? 'sent' : 'uncertain',
      thresholdPct: threshold,
    };
  } catch {
    return { status: 'uncertain', thresholdPct: threshold };
  }
}
