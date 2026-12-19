import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  sendCloudBudgetThresholdEmail,
  type CloudBudgetEmailEnv,
  type CloudBudgetThreshold,
  type EmailServiceBinding,
} from '../src/cloud-budget-email';

const migration = readFileSync(
  resolve(import.meta.dirname, '../migrations/0013_cloud_budget_alert_mail.sql'),
  'utf8',
);

function fakeDb() {
  const rows = new Map<string, { status: string; providerMessageId?: string }>();
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async run() {
              statements.push({ sql, values });
              if (sql.includes('INSERT INTO nrf_cloud_budget_email_notifications')) {
                const key = values.slice(0, 6).join('|');
                if (rows.has(key)) return { meta: { changes: 0 } };
                rows.set(key, { status: 'claimed' });
                return { meta: { changes: 1 } };
              }
              if (sql.includes("SET status='sent'")) {
                const row = rows.get(values.slice(2, 8).join('|'));
                if (row?.status === 'claimed') {
                  row.status = 'sent';
                  row.providerMessageId = String(values[0]);
                }
              } else if (sql.includes("SET status='uncertain'")) {
                const row = rows.get(values.slice(1, 7).join('|'));
                if (row?.status === 'claimed') row.status = 'uncertain';
              }
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };
  return { db: db as unknown as D1Database, rows, statements };
}

const alert: CloudBudgetThreshold = {
  ownerId: 'owner-1',
  orgScope: 'private-org-scope',
  periodStartMs: Date.UTC(2026, 11, 1),
  periodEndMs: Date.UTC(2027, 0, 1),
  meterKey: 'budget_usd',
  thresholdPct: 100,
  amountMicroUsd: 5_100_000,
  budgetMicroUsd: 5_000_000,
};

function fakeSender(shouldThrow = false) {
  const messages: Parameters<EmailServiceBinding['send']>[0][] = [];
  const binding: EmailServiceBinding = {
    async send(message) {
      messages.push(message);
      if (shouldThrow) throw new Error('provider response unavailable');
      return { messageId: 'provider-message-123' };
    },
  };
  return { binding, messages };
}

function configuredEnv(db: D1Database, email: EmailServiceBinding): CloudBudgetEmailEnv {
  return {
    DB: db,
    EMAIL: email,
    ALERT_FROM: 'alerts@example.test',
    ALERT_TO: 'account@example.test',
  };
}

describe('Cloud budget email alerts', () => {
  it('emails only at 100% by default and skips lower thresholds', async () => {
    const { db, statements } = fakeDb();
    const { binding, messages } = fakeSender();
    const result = await sendCloudBudgetThresholdEmail(configuredEnv(db, binding), {
      ...alert,
      thresholdPct: 95,
      amountMicroUsd: 4_800_000,
    });
    expect(result.status).toBe('threshold_not_enabled');
    expect(messages).toHaveLength(0);
    expect(statements).toHaveLength(0);
  });

  it('does not claim or send before the requested threshold is crossed', async () => {
    const { db, statements } = fakeDb();
    const { binding, messages } = fakeSender();
    const result = await sendCloudBudgetThresholdEmail(configuredEnv(db, binding), {
      ...alert,
      amountMicroUsd: 4_900_000,
    });
    expect(result.status).toBe('below_threshold');
    expect(messages).toHaveLength(0);
    expect(statements).toHaveLength(0);
  });

  it('claims atomically and sends concise Japanese text only once', async () => {
    const { db, rows } = fakeDb();
    const { binding, messages } = fakeSender();
    const env = configuredEnv(db, binding);
    expect((await sendCloudBudgetThresholdEmail(env, alert)).status).toBe('sent');
    expect((await sendCloudBudgetThresholdEmail(env, alert)).status).toBe('duplicate');
    expect(messages).toHaveLength(1);
    expect(messages[0].to).toBe('account@example.test');
    expect(messages[0].from).toBe('alerts@example.test');
    expect(messages[0].subject).toContain('100%');
    expect(messages[0].text).toContain('予算判定額: $5.10 USD / 月間予算: $5.00 USD');
    expect(messages[0].text).toContain('確定請求額とは異なる場合があります');
    expect(messages[0].text).not.toContain('private-org-scope');
    expect([...rows.values()][0].status).toBe('sent');
  });

  it('marks ambiguous provider failures uncertain and never retries them', async () => {
    const { db, rows } = fakeDb();
    const { binding, messages } = fakeSender(true);
    const env = configuredEnv(db, binding);
    expect((await sendCloudBudgetThresholdEmail(env, alert)).status).toBe('uncertain');
    expect((await sendCloudBudgetThresholdEmail(env, alert)).status).toBe('duplicate');
    expect(messages).toHaveLength(1);
    expect([...rows.values()][0].status).toBe('uncertain');
  });

  it('permits explicitly configured threshold emails and validates addresses', async () => {
    const { db } = fakeDb();
    const { binding, messages } = fakeSender();
    const env = configuredEnv(db, binding);
    env.ALERT_THRESHOLDS = '50,80,95,100';
    expect(
      (
        await sendCloudBudgetThresholdEmail(env, {
          ...alert,
          thresholdPct: 50,
          amountMicroUsd: 2_500_000,
        })
      ).status,
    ).toBe('sent');
    expect(messages).toHaveLength(1);

    const { db: noDb, statements } = fakeDb();
    env.DB = noDb;
    env.ALERT_TO = 'bad recipient';
    expect((await sendCloudBudgetThresholdEmail(env, alert)).status).toBe('not_configured');
    expect(statements).toHaveLength(0);
  });

  it('formats count caps in requests and shares the same threshold dedupe key', async () => {
    const { db, rows } = fakeDb();
    const { binding, messages } = fakeSender();
    const env = configuredEnv(db, binding);
    env.ALERT_THRESHOLDS = '50,80,95,100';
    const countAlert: CloudBudgetThreshold = {
      ownerId: alert.ownerId,
      orgScope: alert.orgScope,
      periodStartMs: alert.periodStartMs,
      periodEndMs: alert.periodEndMs,
      meterKey: 'wifi_cell_request',
      thresholdPct: 95,
      kind: 'count',
      count: 38,
      cap: 40,
      unit: 'requests',
    };
    expect((await sendCloudBudgetThresholdEmail(env, countAlert)).status).toBe('sent');
    expect((await sendCloudBudgetThresholdEmail(env, countAlert)).status).toBe('duplicate');
    expect(messages).toHaveLength(1);
    expect(messages[0].text).toContain('使用数: 38 requests / 上限: 40 requests');
    expect(messages[0].text).not.toContain('microUSD');
    expect([...rows.values()][0].status).toBe('sent');
  });

  it('allows only one concurrent provider send', async () => {
    const { db } = fakeDb();
    const { binding, messages } = fakeSender();
    const env = configuredEnv(db, binding);
    const results = await Promise.all([
      sendCloudBudgetThresholdEmail(env, alert),
      sendCloudBudgetThresholdEmail(env, alert),
    ]);
    expect(results.map(({ status }) => status).sort()).toEqual(['duplicate', 'sent']);
    expect(messages).toHaveLength(1);
  });

  it('uses a constrained unique key without storing recipient or message content', () => {
    expect(migration).toContain(
      'PRIMARY KEY(owner_id,org_scope,period_start_ms,period_end_ms,meter_key,threshold_pct)',
    );
    expect(migration).toContain('CHECK(threshold_pct IN (50,80,95,100))');
    expect(migration).toContain("'claimed','sent','failed','uncertain'");
    const schema = migration.replace(/--.*$/gm, '');
    expect(schema).not.toMatch(/recipient|email_body|token|latitude|longitude/i);

    const script = `import sqlite3\nc=sqlite3.connect(':memory:')\nc.execute('CREATE TABLE owners(id TEXT PRIMARY KEY)')\nc.execute("INSERT INTO owners VALUES('owner-1')")\nc.executescript(${JSON.stringify(migration)})\nsql="INSERT INTO nrf_cloud_budget_email_notifications(owner_id,org_scope,period_start_ms,period_end_ms,meter_key,threshold_pct,notification_kind,amount_micro_usd,budget_micro_usd,usage_count,usage_cap,usage_unit,status,claimed_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,'budget',?,?,NULL,NULL,NULL,'claimed',?,?) ON CONFLICT(owner_id,org_scope,period_start_ms,period_end_ms,meter_key,threshold_pct) DO NOTHING"\nvalues=('owner-1','org',1,2,'budget_usd',100,100,100,3,3)\nc.execute(sql,values)\nassert c.execute(sql,values).rowcount == 0\ncount_sql="INSERT INTO nrf_cloud_budget_email_notifications(owner_id,org_scope,period_start_ms,period_end_ms,meter_key,threshold_pct,notification_kind,amount_micro_usd,budget_micro_usd,usage_count,usage_cap,usage_unit,status,claimed_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,'count',NULL,NULL,?,?,?,'claimed',?,?)"\nc.execute(count_sql,('owner-1','org',1,2,'wifi_cell_request',95,38,40,'requests',3,3))\nassert c.execute('SELECT count(*) FROM nrf_cloud_budget_email_notifications').fetchone()[0] == 2\n`;
    const result = spawnSync('python3', ['-c', script], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  });
});
