import { describe, expect, it, vi } from 'vitest';
import { createSoracomProvider, SoracomProviderError } from '../src/soracom-provider';

const DAY = 86_400_000;
const now = 2_000_000_000_000;
const response = (data: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(data), { status, headers });
const stats = (u: number, d: number) => ({ uploadByteSizeTotal: u, downloadByteSizeTotal: d });
function fixture(
  handler: (url: URL, init: RequestInit, index: number) => Response | Promise<Response>,
) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    return handler(url, init, calls.length);
  });
  const sleeps: number[] = [];
  const provider = createSoracomProvider({
    authKeyId: 'key-id',
    authKey: 'secret',
    fetcher: fetcher as typeof fetch,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
  });
  return { provider, calls, sleeps };
}
const auth = () => response({ apiKey: 'returned-api-key', token: 'returned-token' });

describe('SoracomProvider', () => {
  it('authenticates with secret in POST body and uses returned credentials in exact headers; requests half-open Unix seconds', async () => {
    const f = fixture((url) => (url.pathname === '/v1/auth' ? auth() : response([])));
    await f.provider.getDaily('sim/id', DAY, DAY * 2);
    expect(f.calls).toHaveLength(2);
    const [a, s] = f.calls;
    expect(a.init.method).toBe('POST');
    expect(a.init.redirect).toBe('manual');
    expect(s.init.redirect).toBe('manual');
    expect(a.init.body).toBe(
      JSON.stringify({ authKeyId: 'key-id', authKey: 'secret', tokenTimeoutSeconds: 86400 }),
    );
    expect(a.init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(s.url.pathname).toBe('/v1/stats/air/sims/sim%2Fid');
    expect(Object.fromEntries(s.url.searchParams)).toEqual({
      from: String(DAY / 1000),
      to: String(Math.floor((DAY * 2 - 1) / 1000)),
      period: 'day',
    });
    expect(s.init.headers).toEqual({
      'X-Soracom-API-Key': 'returned-api-key',
      'X-Soracom-Token': 'returned-token',
    });
    expect(JSON.stringify(s.init)).not.toContain('secret');
  });
  it('does not follow authentication redirects or forward credentials', async () => {
    const f = fixture(() => response({}, 302, { Location: 'https://untrusted.invalid' }));
    await expect(f.provider.getDaily('sim', DAY, DAY * 2)).rejects.toMatchObject({
      code: 'authentication_failed',
      detail: 'auth_http_302',
    });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].init.redirect).toBe('manual');
  });
  it('calls the default Workers fetch with its global receiver', async () => {
    const calls: string[] = [];
    const receiverFetch = function (this: unknown, input: RequestInfo | URL) {
      expect(this).toBe(globalThis);
      const url = new URL(String(input));
      calls.push(url.pathname);
      return Promise.resolve(url.pathname === '/v1/auth' ? auth() : response([]));
    } as typeof fetch;
    vi.stubGlobal('fetch', receiverFetch);
    try {
      const provider = createSoracomProvider({ authKeyId: 'id', authKey: 'key', now: () => now });
      await provider.getDaily('sim', DAY, DAY * 2);
      expect(calls).toEqual(['/v1/auth', '/v1/stats/air/sims/sim']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('sums speed classes once, accepts explicit zero, and keeps omitted days missing', async () => {
    const f = fixture((url) =>
      url.pathname === '/v1/auth'
        ? auth()
        : response([
            {
              unixtime: DAY / 1000,
              date: '1970-01-02',
              dataTrafficStatsMap: { classA: stats(3, 4), classB: stats(5, 6) },
            },
            {
              unixtime: (DAY * 2) / 1000,
              date: '1970-01-03',
              dataTrafficStatsMap: { total: stats(0, 0) },
            },
          ]),
    );
    const rows = await f.provider.getDaily('sim', DAY, DAY * 3);
    expect(rows).toEqual([
      {
        day_ms: DAY,
        upload_bytes: 8,
        download_bytes: 10,
        period_end_ms: DAY * 2,
        state: 'complete',
      },
      {
        day_ms: DAY * 2,
        upload_bytes: 0,
        download_bytes: 0,
        period_end_ms: DAY * 3,
        state: 'complete',
      },
    ]);
  });
  it('marks current day provisional and empty map missing', async () => {
    const f = fixture((url) =>
      url.pathname === '/v1/auth'
        ? auth()
        : response([
            {
              unixtime: DAY / 1000,
              date: '19700102',
              dataTrafficStatsMap: { classA: stats(1, 2) },
            },
          ]),
    );
    const rows = await f.provider.getDaily('sim', DAY, DAY + 1);
    expect(rows[0]).toMatchObject({ period_end_ms: null, state: 'provisional' });
    const missing = fixture((url) =>
      url.pathname === '/v1/auth'
        ? auth()
        : response([{ unixtime: DAY / 1000, date: '1970-01-02', dataTrafficStatsMap: {} }]),
    );
    expect((await missing.provider.getDaily('sim', DAY, DAY * 2))[0]).toMatchObject({
      upload_bytes: null,
      state: 'missing',
    });
  });
  it('retries one 401 with fresh auth, then reuses credentials; does not retry 403', async () => {
    let auths = 0,
      statsCalls = 0;
    const f = fixture((url) =>
      url.pathname === '/v1/auth'
        ? response({ apiKey: `api${++auths}`, token: `token${auths}` })
        : ++statsCalls === 1
          ? response({}, 401)
          : response([]),
    );
    await f.provider.getDaily('sim', DAY, DAY * 2);
    await f.provider.getDaily('sim', DAY, DAY * 2);
    expect(auths).toBe(2);
    expect(
      f.calls.filter((x) => x.url.pathname.includes('/stats/')).map((x) => x.init.headers),
    ).toEqual([
      { 'X-Soracom-API-Key': 'api1', 'X-Soracom-Token': 'token1' },
      { 'X-Soracom-API-Key': 'api2', 'X-Soracom-Token': 'token2' },
      { 'X-Soracom-API-Key': 'api2', 'X-Soracom-Token': 'token2' },
    ]);
    const denied = fixture((url) => (url.pathname === '/v1/auth' ? auth() : response({}, 403)));
    await expect(denied.provider.getDaily('sim', DAY, DAY * 2)).rejects.toMatchObject({
      code: 'permission_denied',
    });
    expect(denied.calls.filter((x) => x.url.pathname.includes('/stats/'))).toHaveLength(1);
  });
  it('honors Retry-After and caps transient retries', async () => {
    let n = 0;
    const f = fixture((url) =>
      url.pathname === '/v1/auth'
        ? auth()
        : ++n === 1
          ? new Response('', { status: 429, headers: { 'Retry-After': '2' } })
          : response([]),
    );
    await f.provider.getDaily('sim', DAY, DAY * 2);
    expect(f.sleeps).toEqual([2000]);
    let failures = 0;
    const bad = fixture((url) =>
      url.pathname === '/v1/auth' ? auth() : (++failures, response({}, 503)),
    );
    await expect(bad.provider.getDaily('sim', DAY, DAY * 2)).rejects.toMatchObject({
      code: 'provider_unavailable',
    });
    expect(failures).toBe(3);
  });
  it('uses the official alternate endpoint for transient failures and records only safe diagnostics', async () => {
    const hosts: string[] = [];
    let statsCalls = 0;
    const fallback = fixture((url) => {
      hosts.push(url.host);
      return url.pathname === '/v1/auth'
        ? auth()
        : ++statsCalls === 2
          ? response([], 200)
          : response({}, 503);
    });
    await fallback.provider.getDaily('sim', DAY, DAY * 2);
    expect(hosts).toContain('api.soracom.io');

    const denied = fixture((url) =>
      url.pathname === '/v1/auth'
        ? auth()
        : response({ code: 'SIM0007', message: 'private response detail' }, 400),
    );
    await expect(denied.provider.getDaily('sim-private', DAY, DAY * 2)).rejects.toMatchObject({
      code: 'provider_unavailable',
      detail: 'stats_http_400_SIM0007',
    });
  });
  it('rejects total mismatch, malformed maps, unsafe totals, and provider details', async () => {
    for (const map of [
      { alpha: stats(2, 3), beta: stats(1, 1), total: stats(8, 8) },
      { alpha: stats(Number.MAX_SAFE_INTEGER, 0), beta: stats(1, 0) },
      { alpha: { uploadByteSizeTotal: -1, downloadByteSizeTotal: 0 } },
    ]) {
      const f = fixture((url) =>
        url.pathname === '/v1/auth'
          ? auth()
          : response([{ unixtime: DAY / 1000, date: '19700102', dataTrafficStatsMap: map }]),
      );
      await expect(f.provider.getDaily('sim', DAY, DAY * 2)).rejects.toBeInstanceOf(
        SoracomProviderError,
      );
      await expect(f.provider.getDaily('sim', DAY, DAY * 2)).rejects.not.toThrow(
        /secret|sim|uploadByteSizeTotal/,
      );
    }
  });
});
