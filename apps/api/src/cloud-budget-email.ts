const ALLOWED_THRESHOLDS = [50, 80, 95, 100] as const;
const DEFAULT_EMAIL_THRESHOLDS = [100] as const;
const MAX_SAFE_MICRO_USD = Number.MAX_SAFE_INTEGER;

type SendEmailMessage = {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
};

export type EmailServiceBinding = {
  send(message: SendEmailMessage): Promise<{ messageId: string }>;
};

export type CloudBudgetEmailEnv = {
  DB: D1Database;
  EMAIL?: EmailServiceBinding;
  ALERT_FROM?: string;
  ALERT_TO?: string;
  /** Comma-separated subset of 50,80,95,100. Defaults to 100 only. */
  ALERT_THRESHOLDS?: string;
};

type CloudBudgetThresholdBase = {
  ownerId: string;
  orgScope: string;
  periodStartMs: number;
  periodEndMs: number;
  meterKey: string;
  thresholdPct: number;
};

export type CloudBudgetThreshold =
  | (CloudBudgetThresholdBase & {
      kind?: 'budget';
      amountMicroUsd: number;
      budgetMicroUsd: number;
    })
  | (CloudBudgetThresholdBase & {
      kind: 'count';
      count: number;
      cap: number;
      unit: 'requests' | 'devices' | 'messages' | 'traces' | 'MB' | 'reboots';
    });

export type CloudBudgetEmailResult =
  | { status: 'sent'; thresholdPct: number }
  | { status: 'duplicate'; thresholdPct: number }
  | { status: 'uncertain'; thresholdPct: number }
  | {
      status: 'not_configured' | 'below_threshold' | 'threshold_not_enabled' | 'invalid_input';
      thresholdPct: number;
    };

function enabledThresholds(raw: string | undefined): ReadonlySet<number> | null {
  if (raw === undefined || raw.trim() === '') return new Set(DEFAULT_EMAIL_THRESHOLDS);
  const parsed = raw.split(',').map((value) => Number(value.trim()));
  if (
    parsed.some(
      (value) => !ALLOWED_THRESHOLDS.includes(value as (typeof ALLOWED_THRESHOLDS)[number]),
    )
  ) {
    return null;
  }
  return new Set(parsed);
}

export function validAddress(value: string | undefined): value is string {
  return !!value && value.length <= 320 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value);
}

function validInput(alert: CloudBudgetThreshold): boolean {
  const validTime = (value: number) =>
    Number.isSafeInteger(value) && Math.abs(value) <= 8_640_000_000_000_000;
  return (
    alert.ownerId.length > 0 &&
    alert.orgScope.length > 0 &&
    alert.orgScope.length <= 200 &&
    validTime(alert.periodStartMs) &&
    validTime(alert.periodEndMs) &&
    alert.periodEndMs > alert.periodStartMs &&
    /^[a-z][a-z0-9_]{0,63}$/.test(alert.meterKey) &&
    ALLOWED_THRESHOLDS.includes(alert.thresholdPct as (typeof ALLOWED_THRESHOLDS)[number]) &&
    (alert.kind === 'count'
      ? Number.isSafeInteger(alert.count) &&
        alert.count >= 0 &&
        Number.isSafeInteger(alert.cap) &&
        alert.cap > 0
      : Number.isSafeInteger(alert.amountMicroUsd) &&
        alert.amountMicroUsd >= 0 &&
        alert.amountMicroUsd <= MAX_SAFE_MICRO_USD &&
        Number.isSafeInteger(alert.budgetMicroUsd) &&
        alert.budgetMicroUsd > 0 &&
        alert.budgetMicroUsd <= MAX_SAFE_MICRO_USD)
  );
}

function money(microUsd: number): string {
  return `$${(microUsd / 1_000_000).toFixed(2)} USD`;
}

function date(value: number): string {
  return new Date(value).toISOString().slice(0, 10);
}

function emailContent(alert: CloudBudgetThreshold) {
  if (alert.kind === 'count' && alert.meterKey.startsWith('spike_')) {
    const subject = 'GeoLogKit: nRF Cloudのリクエストが急増しました';
    const detail = `${alert.meterKey.slice(6)} の試行が直近1時間で${alert.count}回に達しました。今回の検知基準は${alert.cap}回です。`;
    const guidance = '「クラウド使用量」でリクエストの成功率と日別の推移を確認してください。';
    return {
      subject,
      text: [detail, guidance].join('\n'),
      html: `<p>${detail}</p><p>${guidance}</p>`,
    };
  }
  const pct = alert.thresholdPct;
  const status = pct >= 100 ? '到達または超過しました' : `約${pct}%に達しました`;
  const period = `${date(alert.periodStartMs)} – ${date(alert.periodEndMs)}`;
  const usageBased = alert.meterKey === 'budget_usage_usd';
  const heading =
    alert.kind === 'count'
      ? `nRF Cloudの${alert.meterKey}利用数が${status}`
      : `nRF Cloudの${usageBased ? '推定利用額' : '予約を含む予算判定額'}が月間予算の${pct}%に${pct >= 100 ? '到達または超過しました' : '達しました'}`;
  const subject = `GeoLogKit: ${alert.kind === 'count' ? 'nRF Cloud利用枠' : 'nRF Cloud利用予算'}が${pct}%に到達`;
  const detail =
    alert.kind === 'count'
      ? `使用数: ${alert.count.toLocaleString('ja-JP')} ${alert.unit} / 上限: ${alert.cap.toLocaleString('ja-JP')} ${alert.unit}`
      : `${usageBased ? '推定利用額' : '予算判定額'}: ${money(alert.amountMicroUsd)} / 月間予算: ${money(alert.budgetMicroUsd)}`;
  const disclaimer =
    alert.kind === 'count'
      ? 'この利用数はGeoLogKitの予算判定用集計で、provider側の確定利用数とは異なる場合があります。'
      : usageBased
        ? '記録されたリクエストと料金表に基づく見積額です。nRF Cloudの確定請求額とは異なる場合があります。'
        : '端末向け利用枠の予約額を含むGeoLogKitの予算判定額です。nRF Cloudの確定請求額とは異なる場合があります。';
  const text = [
    `${heading}。`,
    `対象期間: ${period} (UTC)`,
    detail,
    '',
    disclaimer,
    '利用状況と停止理由はGeoLogKitの「クラウド使用量」で確認してください。',
  ].join('\n');
  const html = `<p>${heading}。</p><p>対象期間: ${period} (UTC)<br>${detail}</p><p>${disclaimer}</p><p>利用状況と停止理由はGeoLogKitの「クラウド使用量」で確認してください。</p>`;
  return { subject, text, html };
}

function thresholdReached(alert: CloudBudgetThreshold): boolean {
  return alert.kind === 'count'
    ? BigInt(alert.count) * 100n >= BigInt(alert.cap) * BigInt(alert.thresholdPct)
    : BigInt(alert.amountMicroUsd) * 100n >=
        BigInt(alert.budgetMicroUsd) * BigInt(alert.thresholdPct);
}

/**
 * Sends at most one transactional email for an org/billing period/meter/threshold.
 * Claiming is an atomic D1 insert before calling Email Service. A thrown provider
 * error is treated as uncertain and never retried automatically, because the
 * provider may have accepted the email before the connection failed.
 */
export async function sendCloudBudgetThresholdEmail(
  env: CloudBudgetEmailEnv,
  alert: CloudBudgetThreshold,
  nowMs = Date.now(),
): Promise<CloudBudgetEmailResult> {
  const thresholdPct = alert.thresholdPct;
  if (
    !validInput(alert) ||
    !Number.isSafeInteger(nowMs) ||
    Math.abs(nowMs) > 8_640_000_000_000_000
  ) {
    return { status: 'invalid_input', thresholdPct };
  }
  if (!thresholdReached(alert)) {
    return { status: 'below_threshold', thresholdPct };
  }
  const thresholds = enabledThresholds(env.ALERT_THRESHOLDS);
  if (!thresholds || !thresholds.has(thresholdPct)) {
    return { status: 'threshold_not_enabled', thresholdPct };
  }
  if (!env.EMAIL || !validAddress(env.ALERT_FROM) || !validAddress(env.ALERT_TO)) {
    return { status: 'not_configured', thresholdPct };
  }

  const claim = await env.DB.prepare(
    `INSERT INTO nrf_cloud_budget_email_notifications
      (owner_id,org_scope,period_start_ms,period_end_ms,meter_key,threshold_pct,
       notification_kind,amount_micro_usd,budget_micro_usd,usage_count,usage_cap,usage_unit,
       status,claimed_at_ms,updated_at_ms)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'claimed',?,?)
     ON CONFLICT(owner_id,org_scope,period_start_ms,period_end_ms,meter_key,threshold_pct) DO NOTHING`,
  )
    .bind(
      alert.ownerId,
      alert.orgScope,
      alert.periodStartMs,
      alert.periodEndMs,
      alert.meterKey,
      thresholdPct,
      alert.kind === 'count' ? 'count' : 'budget',
      alert.kind === 'count' ? null : alert.amountMicroUsd,
      alert.kind === 'count' ? null : alert.budgetMicroUsd,
      alert.kind === 'count' ? alert.count : null,
      alert.kind === 'count' ? alert.cap : null,
      alert.kind === 'count' ? alert.unit : null,
      nowMs,
      nowMs,
    )
    .run();
  if (claim.meta.changes !== 1) return { status: 'duplicate', thresholdPct };

  const content = emailContent(alert);
  try {
    const result = await env.EMAIL.send({
      to: env.ALERT_TO,
      from: env.ALERT_FROM,
      ...content,
    });
    if (
      !result ||
      typeof result.messageId !== 'string' ||
      !/^[A-Za-z0-9._:-]{1,255}$/.test(result.messageId)
    ) {
      try {
        await markUncertain(env.DB, alert, nowMs);
      } catch {
        // The claimed row still blocks another send if D1 is temporarily unavailable.
      }
      return { status: 'uncertain', thresholdPct };
    }
    const markedSent = await env.DB.prepare(
      `UPDATE nrf_cloud_budget_email_notifications
       SET status='sent',provider_message_id=?,updated_at_ms=?
       WHERE owner_id=? AND org_scope=? AND period_start_ms=? AND period_end_ms=?
         AND meter_key=? AND threshold_pct=? AND status='claimed'`,
    )
      .bind(
        result.messageId.slice(0, 255),
        nowMs,
        alert.ownerId,
        alert.orgScope,
        alert.periodStartMs,
        alert.periodEndMs,
        alert.meterKey,
        thresholdPct,
      )
      .run();
    return markedSent.meta.changes === 1
      ? { status: 'sent', thresholdPct }
      : { status: 'uncertain', thresholdPct };
  } catch {
    try {
      await markUncertain(env.DB, alert, nowMs);
    } catch {
      // The claimed row still blocks another send if D1 is temporarily unavailable.
    }
    return { status: 'uncertain', thresholdPct };
  }
}

async function markUncertain(
  db: D1Database,
  alert: CloudBudgetThreshold,
  nowMs: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE nrf_cloud_budget_email_notifications
       SET status='uncertain',updated_at_ms=?
       WHERE owner_id=? AND org_scope=? AND period_start_ms=? AND period_end_ms=?
         AND meter_key=? AND threshold_pct=? AND status='claimed'`,
    )
    .bind(
      nowMs,
      alert.ownerId,
      alert.orgScope,
      alert.periodStartMs,
      alert.periodEndMs,
      alert.meterKey,
      alert.thresholdPct,
    )
    .run();
}
