import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmailServiceBinding } from '../src/cloud-budget-email';

const usage = vi.hoisted(() => ({
  overview: vi.fn(),
  daily: vi.fn(),
}));
vi.mock('../src/cloud-usage', () => ({
  getNrfCloudUsageOverview: usage.overview,
  getNrfCloudDailyUsage: usage.daily,
}));

import { notifyOwnerCloudBudget } from '../src/cloud-budget-notifications';

function fakeDb() {
  const claims = new Set<string>();
  const statuses = new Map<string, string>();
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async run() {
              if (sql.includes('INSERT INTO nrf_cloud_budget_email_notifications')) {
                const key = values.slice(0, 6).join('|');
                if (claims.has(key)) return { meta: { changes: 0 } };
                claims.add(key);
                statuses.set(key, 'claimed');
                return { meta: { changes: 1 } };
              }
              const key = sql.includes("SET status='sent'")
                ? values.slice(2, 8).join('|')
                : values.slice(1, 7).join('|');
              const status = sql.includes("SET status='sent'") ? 'sent' : 'uncertain';
              statuses.set(key, status);
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };
  return { DB: db as unknown as D1Database, claims, statuses };
}

function fakeEmail(throws = false) {
  const messages: Parameters<EmailServiceBinding['send']>[0][] = [];
  const EMAIL: EmailServiceBinding = {
    async send(message) {
      messages.push(message);
      if (throws) throw new Error('unknown email result');
      return { messageId: `message-${messages.length}` };
    },
  };
  return { EMAIL, messages };
}

const now = Date.UTC(2026, 11, 19, 12);
const periodStart = Date.UTC(2026, 11, 1);
const periodEnd = Date.UTC(2027, 0, 1);
const dayStart = Math.floor(now / 86_400_000) * 86_400_000;

const verifiedOverview = {
  plan: {
    plan: 'pro',
    source: 'manual_verified',
    valid: true,
    org_scope: 'private-org-scope',
    period_start_ms: periodStart,
    period_end_ms: periodEnd,
    budget_usd: 5,
  },
  status: { usage_known: false, estimate_known: true },
  estimate: { remaining_usd: -0.5 },
  meters: [
    { key: 'wifi_cell_request', attempted: 1200, cap: 1200, day_cap: 40 },
    { key: 'agnss_pgnss_request', attempted: 30, cap: 300, day_cap: 10 },
  ],
};

describe('owner cloud budget notifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usage.overview.mockResolvedValue(verifiedOverview);
    usage.daily.mockResolvedValue({
      ok: true,
      records: [
        { meter_key: 'wifi_cell_request', attempted: 40 },
        { meter_key: 'agnss_pgnss_request', attempted: 3 },
      ],
    });
  });

  it('deduplicates hourly spikes independently of the daily count alert', async () => {
    usage.overview.mockResolvedValue({
      ...verifiedOverview,
      analytics: { spikes: [{ meter_key: 'wifi_cell_request', count: 8, threshold_count: 6 }] },
    });
    const email = fakeEmail();
    const env = {
      ...fakeDb(),
      ...email,
      ALERT_FROM: 'alerts@example.test',
      ALERT_TO: 'owner@example.test',
    };
    await notifyOwnerCloudBudget(env, 'owner-1', now);
    await notifyOwnerCloudBudget(env, 'owner-1', now + 60_000);
    const spikes = email.messages.filter((m) => m.subject.includes('急増'));
    expect(spikes).toHaveLength(1);
    expect(spikes[0]?.text).toContain('直近1時間で8回');
    expect(spikes[0]?.text).toContain('検知基準は6回');
    expect(email.messages).toHaveLength(4);
  });

  it('sends default 100% alerts for projected budget, monthly cap and daily cap', async () => {
    const db = fakeDb();
    const email = fakeEmail();
    const results = await notifyOwnerCloudBudget(
      { ...db, ...email, ALERT_FROM: 'alerts@example.test', ALERT_TO: 'owner@example.test' },
      'owner-1',
      now,
    );
    expect(results.filter((row) => row.status === 'sent')).toHaveLength(3);
    expect(email.messages).toHaveLength(3);
    expect(
      email.messages.some((message) => message.text.includes('$5.50 USD / 月間予算: $5.00 USD')),
    ).toBe(true);
    expect(email.messages.filter((message) => message.text.includes('requests'))).toHaveLength(2);
    expect(
      email.messages.some((message) =>
        message.text.includes('使用数: 40 requests / 上限: 40 requests'),
      ),
    ).toBe(true);
    expect(email.messages.every((message) => !message.text.includes('private-org-scope'))).toBe(
      true,
    );
    expect(db.claims.size).toBe(3);
    expect([...db.claims].some((key) => key.includes(String(periodStart)))).toBe(true);
    expect([...db.claims].some((key) => key.includes(String(dayStart)))).toBe(true);
    expect(usage.daily).toHaveBeenCalledWith(
      db.DB,
      'owner-1',
      dayStart,
      dayStart + 86_400_000,
      undefined,
      undefined,
      1000,
    );
  });

  it('does no database reads without email binding or recipient configuration', async () => {
    const db = fakeDb();
    const result = await notifyOwnerCloudBudget({ ...db }, 'owner-1', now);
    expect(result).toEqual([]);
    expect(usage.overview).not.toHaveBeenCalled();
    expect(usage.daily).not.toHaveBeenCalled();
  });

  it('allows a genuine usage-based budget alert after a legacy reservation-based claim', async () => {
    const db = fakeDb();
    const email = fakeEmail();
    const env = {
      ...db,
      ...email,
      ALERT_FROM: 'alerts@example.test',
      ALERT_TO: 'owner@example.test',
    };
    const prefix = ['owner-1', 'private-org-scope', periodStart, periodEnd].join('|');
    db.claims.add(`${prefix}|budget_usd|100`);
    usage.daily.mockResolvedValue({ ok: true, records: [] });
    const warningOverview = { ...verifiedOverview, enforcement: 'warn_only', meters: [] };
    usage.overview.mockResolvedValueOnce({ ...warningOverview, estimate: { remaining_usd: 3.01 } });
    expect(
      (await notifyOwnerCloudBudget(env, 'owner-1', now)).filter((row) => row.status === 'sent'),
    ).toHaveLength(0);
    usage.overview.mockResolvedValue({ ...warningOverview, estimate: { remaining_usd: -0.5 } });
    expect(
      (await notifyOwnerCloudBudget(env, 'owner-1', now)).filter((row) => row.status === 'sent'),
    ).toHaveLength(1);
    expect(
      (await notifyOwnerCloudBudget(env, 'owner-1', now)).filter(
        (row) => row.status === 'duplicate',
      ),
    ).toHaveLength(1);
    expect(email.messages).toHaveLength(1);
    expect(email.messages[0].text).toContain('推定利用額: $5.50 USD');
    expect(db.claims.has(`${prefix}|budget_usage_usd|100`)).toBe(true);
  });

  it('skips unknown and invalid plans, and isolates query failures', async () => {
    const db = fakeDb();
    const email = fakeEmail();
    const env = {
      ...db,
      ...email,
      ALERT_FROM: 'alerts@example.test',
      ALERT_TO: 'owner@example.test',
    };
    usage.overview.mockResolvedValueOnce({
      ...verifiedOverview,
      plan: { ...verifiedOverview.plan, valid: false, source: 'unknown' },
    });
    expect(await notifyOwnerCloudBudget(env, 'owner-1', now)).toEqual([]);
    expect(usage.daily).not.toHaveBeenCalled();
    expect(email.messages).toHaveLength(0);

    usage.overview.mockRejectedValueOnce(new Error('storage unavailable'));
    expect(await notifyOwnerCloudBudget(env, 'owner-1', now)).toEqual([]);
    expect(email.messages).toHaveLength(0);
  });

  it('does not let email provider uncertainty repeat a notification', async () => {
    const db = fakeDb();
    const email = fakeEmail(true);
    const env = {
      ...db,
      ...email,
      ALERT_FROM: 'alerts@example.test',
      ALERT_TO: 'owner@example.test',
    };
    const first = await notifyOwnerCloudBudget(env, 'owner-1', now);
    const second = await notifyOwnerCloudBudget(env, 'owner-1', now);
    expect(first.filter((row) => row.status === 'uncertain')).toHaveLength(3);
    expect(second.filter((row) => row.status === 'duplicate')).toHaveLength(3);
    expect(email.messages).toHaveLength(3);
  });
});
