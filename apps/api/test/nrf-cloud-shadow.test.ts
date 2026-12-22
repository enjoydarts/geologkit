import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { getNrfCloudShadow, refreshNrfCloudShadow, summarizeShadow } from '../src/nrf-cloud-shadow';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = resolve(import.meta.dirname, '../migrations');
  for (const file of readdirSync(migrations).sort())
    sqlite.exec(readFileSync(resolve(migrations, file), 'utf8'));
  sqlite.exec("INSERT INTO owners VALUES ('owner',0)");
  sqlite.exec(
    "INSERT INTO devices(id,owner_id,name,token_hash,created_at_ms) VALUES ('device','owner','test','hash',0)",
  );
  sqlite.exec(`INSERT INTO nrf_cloud_shadow_cache(owner_id,device_id,org_slug,project_slug,provider_device_id,state_json,provider_version,fetched_at_ms)
    VALUES('owner','device','org','project','provider-device','{}',null,null)`);
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          const statement = sqlite.prepare(sql);
          return {
            first: async <T>() => (statement.get(...values) as T | undefined) ?? null,
            run: async () => ({ meta: { changes: statement.run(...values).changes } }),
          };
        },
      };
    },
  };
  return { sqlite, DB: db as unknown as D1Database };
}

describe('nRF Cloud shadow cache', () => {
  it('persists and returns only a bounded typed summary', () => {
    const summary = summarizeShadow({
      reported: { control: { alertsEn: true, logLvl: 2 }, secret: 'hide me', deviceId: 'private' },
      desired: { control: { alertsEn: false, logLvl: 3 }, token: 'secret' },
      delta: {},
      metadata: { version: 12, secret: 'hidden' },
      version: 12,
      arbitrary: 'drop',
    });
    expect(summary).toEqual({
      reported: { present: true, alerts_enabled: true, log_level: 2 },
      desired: { present: true, alerts_enabled: false, log_level: 3 },
      delta: { present: false, alerts_enabled: null, log_level: null },
      metadata_present: true,
      version: 12,
    });
    expect(JSON.stringify(summary)).not.toContain('secret');
    expect(summarizeShadow({ arbitrary: 'data' })).toBeNull();
  });

  it('reports unknown, fresh and expired cache states without provider calls', async () => {
    const { sqlite, DB } = fixture();
    try {
      const fetch = vi.fn();
      expect(await getNrfCloudShadow(DB, 'owner', 'missing', 1000)).toMatchObject({
        status: 'unknown',
        mapped: false,
      });
      expect(await getNrfCloudShadow(DB, 'owner', 'device', 1000)).toMatchObject({
        status: 'unknown',
        mapped: true,
      });
      const summary = summarizeShadow({ reported: { control: { alertsEn: true } }, version: 4 });
      sqlite
        .prepare(
          'UPDATE nrf_cloud_shadow_cache SET state_json=?,provider_version=?,fetched_at_ms=?',
        )
        .run(JSON.stringify(summary), 4, 1000);
      expect(await getNrfCloudShadow(DB, 'owner', 'device', 1000)).toMatchObject({
        status: 'fresh',
        provider_version: 4,
      });
      expect(await getNrfCloudShadow(DB, 'owner', 'device', 3_601_001)).toMatchObject({
        status: 'stale',
      });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      sqlite.close();
    }
  });

  it('does not fetch while disabled or without owner-confirmed mapping', async () => {
    const { sqlite, DB } = fixture();
    try {
      const fetch = vi.fn();
      expect(
        await refreshNrfCloudShadow(
          { DB, fetch, NRF_CLOUD_SHADOW_READ_OAT: 'oat' },
          'owner',
          'device',
          1000,
        ),
      ).toMatchObject({ ok: false, code: 'feature_disabled' });
      expect(
        await refreshNrfCloudShadow(
          { DB, fetch, NRF_CLOUD_SHADOW_READ_ENABLED: 'true', NRF_CLOUD_SHADOW_READ_OAT: 'oat' },
          'other-owner',
          'device',
          1000,
        ),
      ).toMatchObject({ ok: false, code: 'mapping_unconfirmed' });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      sqlite.close();
    }
  });

  it('refreshes the mapped provider state once per rate window and stores only its summary', async () => {
    const { sqlite, DB } = fixture();
    try {
      const fetch = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              reported: { control: { alertsEn: true, logLvl: 2 }, password: 'do-not-store' },
              desired: {},
              delta: {},
              metadata: { hidden: 'metadata' },
              version: 9,
              raw: 'drop',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      );
      const env = {
        DB,
        fetch,
        NRF_CLOUD_SHADOW_READ_ENABLED: 'true',
        NRF_CLOUD_SHADOW_READ_OAT: 'test-oat',
      };
      expect(await refreshNrfCloudShadow(env, 'owner', 'device', 1_000_000)).toMatchObject({
        ok: true,
        status: 'fresh',
        provider_version: 9,
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0][0]).toContain(
        '/organizations/org/projects/project/long-range/devices/provider-device/state',
      );
      expect(fetch.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer test-oat' });
      const stored = sqlite.prepare('SELECT state_json FROM nrf_cloud_shadow_cache').get() as {
        state_json: string;
      };
      expect(stored.state_json).not.toContain('password');
      expect(stored.state_json).not.toContain('hidden');
      expect(stored.state_json).not.toContain('raw');
      expect(await refreshNrfCloudShadow(env, 'owner', 'device', 1_000_001)).toMatchObject({
        ok: false,
        code: 'refresh_rate_limited',
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      sqlite.close();
    }
  });
  it('preserves the previous summary on invalid, oversized or unavailable provider responses', async () => {
    const { sqlite, DB } = fixture();
    try {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ reported: { control: { alertsEn: true } }, version: 2 })),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ reported: { secret: 'x'.repeat(70_000) } })),
        )
        .mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
      const env = {
        DB,
        fetch,
        NRF_CLOUD_SHADOW_READ_ENABLED: 'true',
        NRF_CLOUD_SHADOW_READ_OAT: 'test-oat',
      };
      const now = 1_000_000;
      expect(await refreshNrfCloudShadow(env, 'owner', 'device', now)).toMatchObject({
        ok: true,
        provider_version: 2,
      });
      expect(await refreshNrfCloudShadow(env, 'owner', 'device', now + 900_000)).toMatchObject({
        ok: false,
        code: 'invalid_provider_response',
      });
      expect(await refreshNrfCloudShadow(env, 'owner', 'device', now + 1_800_000)).toMatchObject({
        ok: false,
        code: 'provider_unavailable',
      });
      expect(await getNrfCloudShadow(DB, 'owner', 'device', now + 3_600_001)).toMatchObject({
        status: 'stale',
        provider_version: 2,
        fetched_at_ms: now,
      });
    } finally {
      sqlite.close();
    }
  });
});
