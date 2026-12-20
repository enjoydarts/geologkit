import { describe, expect, it } from 'vitest';
import { syncSoracomUsage } from '../src/soracom-sync';
import {
  SoracomProviderError,
  type SoracomDailyProvider,
  type SoracomDailyRow,
} from '../src/soracom-provider';
import { config, DAY, lineConfig, monthStart, soracomFixture } from './soracom-fixture';
const fakeRows = (from: number, to: number, value: number, omit = false): SoracomDailyRow[] =>
  Array.from({ length: Math.ceil((to - from) / DAY) }, (_, i) => {
    const day = from + i * DAY,
      complete = day + DAY <= to;
    return {
      day_ms: day,
      upload_bytes: omit ? null : value,
      download_bytes: omit ? null : value,
      period_end_ms: omit || !complete ? null : day + DAY,
      state: omit ? 'missing' : complete ? 'complete' : 'provisional',
    };
  });
const setup = () => {
  const { db, sqlite } = soracomFixture();
  return { sqlite, env: { DB: db, ...config(lineConfig()) } };
};
describe('SORACOM scheduled synchronization', () => {
  it('disables all provider, storage and notification effects when flag is false', async () => {
    const { env, sqlite } = setup();
    let fetches = 0;
    const provider = {
      async getDaily() {
        fetches++;
        return [];
      },
    };
    expect(
      await syncSoracomUsage({ ...env, SORACOM_USAGE_ENABLED: 'false' }, { provider }),
    ).toMatchObject({ status: 'disabled' });
    expect(fetches).toBe(0);
    expect(sqlite.prepare('SELECT count(*) AS n FROM soracom_lines').get()).toMatchObject({ n: 0 });
  });
  it('replaces day values, retains last good bytes on omission and records errors', async () => {
    const { env, sqlite } = setup();
    let now = monthStart + 2.5 * DAY,
      value = 100,
      omitted = false,
      fail = false;
    const calls: { from: number; to: number }[] = [];
    const provider: SoracomDailyProvider = {
      async getDaily(_sim, from, to) {
        calls.push({ from, to });
        if (fail) throw new SoracomProviderError('permission_denied', 0, 'stats_http_400_SIM0007');
        return fakeRows(from, to, value, omitted);
      },
    };
    const run = () => syncSoracomUsage(env, { clock: () => now, provider });
    expect(await run()).toMatchObject({ synced: 1 });
    expect(calls[0]?.from).toBe(monthStart);
    now += 3600000;
    value = 120;
    await run(); // daily reconciliation includes the previous month
    expect(calls[1]?.from).toBe(Date.UTC(2025, 11, 1));
    expect(
      sqlite
        .prepare(
          'SELECT upload_bytes,download_bytes FROM soracom_usage_daily WHERE line_key=? AND day_ms=?',
        )
        .get('line-a', monthStart),
    ).toMatchObject({ upload_bytes: 120, download_bytes: 120 });
    now += 3600000;
    omitted = true;
    await run();
    expect(
      sqlite
        .prepare('SELECT upload_bytes,state FROM soracom_usage_daily WHERE day_ms=?')
        .get(monthStart),
    ).toMatchObject({ upload_bytes: 120, state: 'missing' });
    const lastSuccess = now;
    now += 3600000;
    fail = true;
    await run();
    expect(
      sqlite
        .prepare('SELECT last_success_ms,last_error,last_error_detail FROM soracom_sync_state')
        .get(),
    ).toMatchObject({
      last_success_ms: lastSuccess,
      last_error: 'permission_denied',
      last_error_detail: 'stats_http_400_SIM0007',
    });
  });
  it('defers a long Retry-After across scheduled runs', async () => {
    const { env, sqlite } = setup();
    let now = monthStart + DAY + 3600000,
      calls = 0;
    const provider: SoracomDailyProvider = {
      async getDaily(_sim, from, to) {
        calls++;
        if (calls === 1) throw new SoracomProviderError('rate_limited', 7200000);
        return fakeRows(from, to, 100);
      },
    };
    await syncSoracomUsage(env, { clock: () => now, provider });
    expect(
      sqlite.prepare('SELECT last_error,lease_until_ms FROM soracom_sync_state').get(),
    ).toMatchObject({ last_error: 'rate_limited', lease_until_ms: now + 7200000 });
    now += 3600000;
    await syncSoracomUsage(env, { clock: () => now, provider });
    expect(calls).toBe(1);
    now += 3600000;
    await syncSoracomUsage(env, { clock: () => now, provider });
    expect(calls).toBe(2);
  });
  it('retries only initial transient failures on the quarter-hour bootstrap path', async () => {
    const { env, sqlite } = setup();
    let now = monthStart + DAY + 3_600_000;
    let calls = 0;
    const provider: SoracomDailyProvider = {
      async getDaily(_sim, from, to) {
        calls++;
        if (calls === 1) throw new SoracomProviderError('provider_unavailable');
        return fakeRows(from, to, 100);
      },
    };
    await syncSoracomUsage(env, { clock: () => now, provider });
    expect(sqlite.prepare('SELECT last_error FROM soracom_sync_state').get()).toMatchObject({
      last_error: 'provider_unavailable',
    });
    now += 15 * 60_000;
    expect(
      await syncSoracomUsage(env, { clock: () => now, provider, initialOnly: true }),
    ).toMatchObject({
      synced: 1,
    });
    expect(calls).toBe(2);
    now += 15 * 60_000;
    await syncSoracomUsage(env, { clock: () => now, provider, initialOnly: true });
    expect(calls).toBe(2);
  });
  it('does not quarter-hour retry initial authorization failures', async () => {
    const { env } = setup();
    let calls = 0;
    const provider: SoracomDailyProvider = {
      async getDaily() {
        calls++;
        throw new SoracomProviderError('permission_denied');
      },
    };
    await syncSoracomUsage(env, { clock: () => monthStart + DAY, provider });
    await syncSoracomUsage(env, {
      clock: () => monthStart + DAY + 15 * 60_000,
      provider,
      initialOnly: true,
    });
    expect(calls).toBe(1);
  });
  it('fences concurrent runs and expired leases so an old result cannot overwrite new data', async () => {
    const { env, sqlite } = setup();
    let now = monthStart + DAY + 3600000;
    let entered!: () => void;
    const begun = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: SoracomDailyProvider = {
      async getDaily(_sim, from, to) {
        entered();
        await gate;
        return fakeRows(from, to, 10);
      },
    };
    const fast: SoracomDailyProvider = {
      async getDaily(_sim, from, to) {
        return fakeRows(from, to, 99);
      },
    };
    const first = syncSoracomUsage(env, { clock: () => now, provider: slow });
    await begun;
    expect(await syncSoracomUsage(env, { clock: () => now, provider: fast })).toMatchObject({
      synced: 0,
    });
    now += 9 * 60000;
    expect(await syncSoracomUsage(env, { clock: () => now, provider: fast })).toMatchObject({
      synced: 1,
    });
    release();
    await first;
    expect(
      sqlite.prepare('SELECT upload_bytes FROM soracom_usage_daily WHERE day_ms=?').get(monthStart),
    ).toMatchObject({ upload_bytes: 99 });
  });
});
