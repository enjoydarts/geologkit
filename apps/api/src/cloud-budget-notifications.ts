import { getNrfCloudDailyUsage, getNrfCloudUsageOverview } from './cloud-usage';
import {
  sendCloudBudgetThresholdEmail,
  type CloudBudgetEmailEnv,
  type CloudBudgetEmailResult,
} from './cloud-budget-email';

const DAY_MS = 86_400_000;
const THRESHOLDS = [50, 80, 95, 100] as const;

function validAddress(value: string | undefined): boolean {
  return !!value && value.length <= 320 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value);
}

function microUsd(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const rounded = Math.round(value * 1_000_000);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

function signedMicroUsd(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value * 1_000_000);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

function verifiedCurrentPlan(overview: any, now: number): boolean {
  const plan = overview?.plan;
  return (
    overview?.status?.estimate_known === true &&
    plan?.valid === true &&
    (plan?.source === 'manual_verified' || plan?.source === 'provider_verified') &&
    plan?.plan !== 'unknown' &&
    Number.isSafeInteger(plan?.period_start_ms) &&
    Number.isSafeInteger(plan?.period_end_ms) &&
    plan.period_start_ms <= now &&
    now < plan.period_end_ms
  );
}

/**
 * Evaluates the verified current nRF Cloud plan and sends configured threshold
 * emails. Safe to invoke after multiple committed usage updates: the email
 * helper's unique D1 claim deduplicates by owner/org/period/meter/threshold.
 */
export async function notifyOwnerCloudBudget(
  env: CloudBudgetEmailEnv,
  ownerId: string,
  now = Date.now(),
): Promise<CloudBudgetEmailResult[]> {
  if (!env.EMAIL || !validAddress(env.ALERT_FROM) || !validAddress(env.ALERT_TO)) return [];

  try {
    const overview = await getNrfCloudUsageOverview(env.DB, ownerId, now);
    if (!verifiedCurrentPlan(overview, now)) return [];
    const plan = overview.plan;
    if (
      typeof plan.org_scope !== 'string' ||
      typeof plan.period_start_ms !== 'number' ||
      typeof plan.period_end_ms !== 'number'
    ) {
      return [];
    }
    const orgScope = plan.org_scope;
    const periodStartMs = plan.period_start_ms;
    const periodEndMs = plan.period_end_ms;
    const results: CloudBudgetEmailResult[] = [];

    const budgetMicroUsd = microUsd(plan.budget_usd);
    const remainingMicroUsd = signedMicroUsd(overview.estimate?.remaining_usd);
    const warningOnly = overview.enforcement === 'warn_only';
    if (budgetMicroUsd !== null && budgetMicroUsd > 0 && remainingMicroUsd !== null) {
      const budgetAmountMicroUsd = Math.max(0, budgetMicroUsd - remainingMicroUsd);
      for (const thresholdPct of THRESHOLDS) {
        results.push(
          await sendCloudBudgetThresholdEmail(
            env,
            {
              ownerId,
              orgScope,
              periodStartMs,
              periodEndMs,
              // Usage-based warnings need their own claim so earlier reservation warnings cannot suppress them.
              meterKey: warningOnly ? 'budget_usage_usd' : 'budget_usd',
              thresholdPct,
              amountMicroUsd: budgetAmountMicroUsd,
              budgetMicroUsd,
            },
            now,
          ),
        );
      }
    }

    const meters = Array.isArray(overview.meters) ? overview.meters : [];
    for (const meter of meters) {
      const cap = meter?.cap;
      const count = meter?.attempted;
      if (
        typeof meter?.key !== 'string' ||
        !Number.isSafeInteger(cap) ||
        cap <= 0 ||
        !Number.isSafeInteger(count) ||
        count < 0
      ) {
        continue;
      }
      for (const thresholdPct of THRESHOLDS) {
        results.push(
          await sendCloudBudgetThresholdEmail(
            env,
            {
              ownerId,
              orgScope,
              periodStartMs,
              periodEndMs,
              meterKey: meter.key,
              thresholdPct,
              kind: 'count',
              count,
              cap,
              unit: 'requests',
            },
            now,
          ),
        );
      }
    }

    const dayStartMs = Math.floor(now / DAY_MS) * DAY_MS;
    const dayEndMs = dayStartMs + DAY_MS;
    // Keep spike claims separate from daily planning limits for the same meter.
    for (const spike of overview.analytics?.spikes ?? []) {
      results.push(
        await sendCloudBudgetThresholdEmail(
          env,
          {
            ownerId,
            orgScope,
            periodStartMs: dayStartMs,
            periodEndMs: dayEndMs,
            meterKey: `spike_${spike.meter_key}`,
            thresholdPct: 100,
            kind: 'count',
            count: spike.count,
            cap: spike.threshold_count,
            unit: 'requests',
          },
          now,
        ),
      );
    }
    const daily = await getNrfCloudDailyUsage(
      env.DB,
      ownerId,
      dayStartMs,
      dayEndMs,
      undefined,
      undefined,
      1000,
    );
    if (!daily.ok) return results;
    const dailyByMeter = new Map(daily.records.map((row) => [row.meter_key, row]));
    for (const meter of meters) {
      const cap = meter?.day_cap;
      const count = dailyByMeter.get(meter?.key)?.attempted;
      if (
        typeof meter?.key !== 'string' ||
        !Number.isSafeInteger(cap) ||
        cap <= 0 ||
        !Number.isSafeInteger(count) ||
        count < 0
      ) {
        continue;
      }
      for (const thresholdPct of THRESHOLDS) {
        results.push(
          await sendCloudBudgetThresholdEmail(
            env,
            {
              ownerId,
              orgScope,
              periodStartMs: dayStartMs,
              periodEndMs: dayEndMs,
              meterKey: meter.key,
              thresholdPct,
              kind: 'count',
              count,
              cap,
              unit: 'requests',
            },
            now,
          ),
        );
      }
    }
    return results;
  } catch {
    // Notification failures must not undo the committed grant or usage attempt.
    return [];
  }
}
