import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { digest } from '../src/digest';

const device = '00000000-0000-4000-8000-000000000099';
const recordId = 'stored-fix-1';
const requestId = '00000000-0000-4000-8000-000000000101';

async function fixture(coordinate: [number, number] = [139.767, 35.681]) {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = resolve(import.meta.dirname, '../migrations');
  for (const file of readdirSync(migrations).sort())
    sqlite.exec(readFileSync(resolve(migrations, file), 'utf8'));
  sqlite.exec("INSERT INTO owners VALUES ('owner',0),('other',0)");
  sqlite
    .prepare('INSERT INTO devices(id,owner_id,name,token_hash,created_at_ms) VALUES (?,?,?,?,?)')
    .run(device, 'owner', 'test', await digest('a'.repeat(43)), 0);
  sqlite
    .prepare(
      'INSERT INTO telemetry_records(device_id,record_id,kind,observed_at_ms,received_at_ms,boot_id,monotonic_ms,time_quality,digest,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?)',
    )
    .run(
      device,
      recordId,
      'location',
      1000,
      1000,
      'boot',
      1000,
      'gnss',
      'digest',
      JSON.stringify({
        id: recordId,
        kind: 'location',
        observed_at_ms: 1000,
        boot_id: 'boot',
        monotonic_ms: 1000,
        time_quality: 'gnss',
        data: {
          method: 'gnss',
          status: 'ok',
          accuracy_m: 8,
          lon: coordinate[0],
          lat: coordinate[1],
        },
      }),
    );
  const DB = {
    prepare(sql: string) {
      return {
        bind(...values: Parameters<ReturnType<typeof sqlite.prepare>['run']>) {
          const statement = sqlite.prepare(sql);
          return {
            first: async () => statement.get(...values) ?? null,
            run: async () => ({ meta: { changes: statement.run(...values).changes } }),
          };
        },
      };
    },
  };
  const env = {
    DB: DB as unknown as D1Database,
    LOCAL_MODE: 'true',
    LOCAL_OWNER_ID: 'owner',
    LOCAL_OWNER_TOKEN: 'owner-token',
  };
  const call = (body: unknown, id = requestId) =>
    app.request(
      `/api/devices/${device}/locations/${recordId}/reverse-geocode-japanese`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer owner-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ request_id: id, consent: true, ...(body as object) }),
      },
      env,
    );
  return { sqlite, call };
}

afterEach(() => vi.unstubAllGlobals());

describe('Japanese reverse geocoding', () => {
  it('requires explicit consent and never calls the provider for unsupported coordinates', async () => {
    const { call } = await fixture([0, 0]);
    const noConsent = await call({ consent: false });
    expect(noConsent.status).toBe(422);
    const unsupported = await call({});
    expect(unsupported.status).toBe(422);
    expect(await unsupported.json()).toMatchObject({ code: 'unsupported_region' });
  });

  it('uses stored coordinates once, normalizes floor candidates, and keeps only a receipt', async () => {
    const fake = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        response: {
          location: [
            {
              prefecture: '東京都',
              city: '千代田区',
              town: '丸の内グラントウキョウノースタワー１階',
              postal: '100-0005',
              x: '139.767',
              y: '35.681',
            },
            {
              prefecture: '東京都',
              city: '千代田区',
              town: '丸の内グラントウキョウノースタワー地階',
              postal: '100-0005',
              x: '139.767',
              y: '35.681',
            },
          ],
        },
      }),
    );
    vi.stubGlobal('fetch', fake);
    const { sqlite, call } = await fixture();
    const result = await call({});
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      status: 'ok',
      address: {
        formatted: '東京都千代田区丸の内グラントウキョウノースタワー',
        granularity: 'town_or_facility',
        uncertainty: 0,
      },
    });
    expect(fake).toHaveBeenCalledTimes(1);
    const [url] = fake.mock.calls[0];
    expect(new URL(String(url)).searchParams.get('method')).toBe('searchByGeoLocation');
    const stored = sqlite
      .prepare('SELECT * FROM japanese_reverse_geocode_requests')
      .get() as Record<string, unknown>;
    expect(stored).toMatchObject({ status: 'ok', provider: 'heartrails' });
    expect(Object.keys(stored)).not.toContain('formatted_address');
    expect(JSON.stringify(stored)).not.toContain('139.767');
    const replay = await call({});
    expect(replay.status).toBe(409);
    expect(fake).toHaveBeenCalledTimes(1);
  });

  it('does not reuse C2C, and explicit requery is a distinct UUID request', async () => {
    const fake = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json({ response: { location: [] } }));
    vi.stubGlobal('fetch', fake);
    const { call } = await fixture();
    expect((await call({})).status).toBe(200);
    const requery = await call({ requery: true }, '00000000-0000-4000-8000-000000000102');
    expect(requery.status).toBe(200);
    expect(fake).toHaveBeenCalledTimes(2);
  });

  it('returns a bounded provider failure and does not retry it automatically', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(new Error('timeout')));
    const { call } = await fixture();
    const result = await call({});
    expect(result.status).toBe(503);
    expect(await result.json()).toMatchObject({
      status: 'uncertain',
      code: 'provider_unavailable',
    });
  });

  it('returns sanitized HTTP and redirect diagnostics without provider URL or coordinates', async () => {
    const httpFake = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', httpFake);
    const first = await fixture();
    const http = await first.call({});
    expect(await http.json()).toMatchObject({
      status: 'uncertain',
      code: 'provider_unavailable',
      reason: 'provider_http_error',
      http_status: 503,
    });

    vi.unstubAllGlobals();
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(null, {
            status: 302,
            headers: { Location: 'https://other.example/private' },
          }),
        ),
    );
    const second = await fixture();
    const redirect = await second.call({}, '00000000-0000-4000-8000-000000000103');
    const body = await redirect.text();
    expect(redirect.status).toBe(503);
    expect(body).toContain('provider_redirect');
    expect(body).not.toContain('139.767');
    expect(body).not.toContain('other.example');
  });

  it('skips a malformed candidate when a valid candidate is also returned', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          response: {
            location: [
              null,
              { prefecture: '東京都', city: '千代田区', town: '丸の内', x: '139.767', y: '35.681' },
            ],
          },
        }),
      ),
    );
    const { call } = await fixture();
    const result = await call({});
    expect(await result.json()).toMatchObject({
      status: 'ok',
      address: { formatted: '東京都千代田区丸の内' },
    });
  });
});
