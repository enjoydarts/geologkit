import { describe, expect, it } from 'vitest';
import { notifySoracomUsage } from '../src/soracom-notifications';
import type { EmailServiceBinding } from '../src/cloud-budget-email';
import { device, lineConfig, config, soracomFixture } from './soracom-fixture';
import { parseSoracomConfig, registerSoracomLines } from '../src/soracom-usage';
const now = Date.UTC(2026, 0, 20),
  input = (totalBytes: number) => ({
    lineKey: 'line-a',
    month: '2026-01',
    deviceName: '<Logger>',
    deviceId: device,
    totalBytes,
    capBytes: 500,
    forecastBytes: 520.1,
    statisticsThrough: now,
  });
async function setup() {
  const { db, sqlite } = soracomFixture();
  await registerSoracomLines(db, parseSoracomConfig(config(lineConfig())).lines);
  const messages: Parameters<EmailServiceBinding['send']>[0][] = [];
  const env = {
    DB: db,
    ALERT_FROM: 'alerts@example.test',
    ALERT_TO: 'owner@example.test',
    EMAIL: {
      async send(m: Parameters<EmailServiceBinding['send']>[0]) {
        messages.push(m);
        return { messageId: 'synthetic-id' };
      },
    },
  };
  const rows = () =>
    sqlite
      .prepare('SELECT threshold_pct,state FROM soracom_usage_notifications ORDER BY threshold_pct')
      .all();
  return { env, messages, rows };
}
describe('SORACOM notifications with real SQLite claims', () => {
  it('sends only the high threshold on an initial jump, never repeats after correction', async () => {
    const s = await setup();
    await notifySoracomUsage(s.env, input(399), now);
    await notifySoracomUsage(s.env, input(460), now);
    await notifySoracomUsage(s.env, input(410), now);
    await notifySoracomUsage(s.env, input(470), now);
    expect(s.messages).toHaveLength(1);
    expect(s.rows()).toEqual([
      { threshold_pct: 80, state: 'skipped' },
      { threshold_pct: 90, state: 'sent' },
    ]);
    expect(s.messages[0]?.html).toContain('&lt;Logger&gt;');
    expect(s.messages[0]?.text).not.toContain('synthetic-sim-a');
  });
  it('sends 80 and 90 once on separate crossings and ignores past months', async () => {
    const s = await setup();
    for (const amount of [400, 450, 510]) await notifySoracomUsage(s.env, input(amount), now);
    await notifySoracomUsage(s.env, { ...input(510), month: '2025-12' }, now);
    expect(s.messages).toHaveLength(2);
    expect(s.rows()).toEqual([
      { threshold_pct: 80, state: 'sent' },
      { threshold_pct: 90, state: 'sent' },
    ]);
  });
  it('retries rejected email and prevents concurrent delivery while claimed', async () => {
    const s = await setup();
    s.env.EMAIL.send = async () => {
      throw Error('mock rejected');
    };
    expect((await notifySoracomUsage(s.env, input(460), now)).status).toBe('failed');
    let release!: () => void, entered!: () => void;
    const sent = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    s.env.EMAIL.send = async (m) => {
      s.messages.push(m);
      entered();
      await wait;
      return { messageId: 'ok' };
    };
    const first = notifySoracomUsage(s.env, input(460), now);
    await sent;
    expect((await notifySoracomUsage(s.env, input(460), now)).status).toBe('duplicate');
    expect((await notifySoracomUsage(s.env, input(410), now)).status).toBe('duplicate');
    release();
    expect((await first).status).toBe('sent');
    expect(s.messages).toHaveLength(1);
  });
});
