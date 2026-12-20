import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import app from '../src/index';
import { digest } from '../src/digest';

const device = '00000000-0000-4000-8000-000000000001';
const token = 'a'.repeat(43);
const DAY = Date.UTC(2026, 0, 1);
const OLD_DAY = Math.floor((Date.now() - 400 * 86400000) / 86400000) * 86400000;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => JSON.stringify(key) + ':' + canonical(item))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}

async function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = resolve(import.meta.dirname, '../migrations');
  for (const file of readdirSync(migrations).sort())
    sqlite.exec(readFileSync(resolve(migrations, file), 'utf8'));
  sqlite.exec("INSERT INTO owners VALUES ('owner',0)");
  sqlite
    .prepare('INSERT INTO devices(id,owner_id,name,token_hash,created_at_ms) VALUES (?,?,?,?,?)')
    .run(device, 'owner', 'archive-test', await digest(token), 0);
  let beforeBatch: (() => void) | null = null;
  const DB = {
    prepare(sql: string) {
      return {
        bind(...values: Parameters<ReturnType<typeof sqlite.prepare>['run']>) {
          const statement = sqlite.prepare(sql);
          const execute = () => ({ meta: { changes: statement.run(...values).changes } });
          return {
            first: async () => statement.get(...values) ?? null,
            all: async () => ({ results: statement.all(...values) }),
            run: async () => execute(),
            execute,
          };
        },
      };
    },
    async batch(statements: Array<{ execute: () => { meta: { changes: number | bigint } } }>) {
      beforeBatch?.();
      beforeBatch = null;
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.execute());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const objects = new Map<string, { body: Uint8Array; customMetadata?: Record<string, string> }>();
  const controls = { corruptRead: false };
  const EXPORTS = {
    async put(key: string, body: Uint8Array, options: { customMetadata?: Record<string, string> }) {
      objects.set(key, { body: new Uint8Array(body), customMetadata: options.customMetadata });
    },
    async head(key: string) {
      const item = objects.get(key);
      return item ? { size: item.body.byteLength, customMetadata: item.customMetadata } : null;
    },
    async get(key: string) {
      const item = objects.get(key);
      return item
        ? {
            size: item.body.byteLength,
            arrayBuffer: async () => {
              const body = item.body.slice();
              if (controls.corruptRead && body.length) body[0] ^= 0xff;
              return body.buffer;
            },
          }
        : null;
    },
  };
  const env = {
    DB: DB as unknown as D1Database,
    EXPORTS: EXPORTS as unknown as R2Bucket,
    LOCAL_MODE: 'true',
    LOCAL_OWNER_ID: 'owner',
    LOCAL_OWNER_TOKEN: 'owner-token',
    MOTION_TELEMETRY_ENABLED: 'true',
    POWER_TELEMETRY_ENABLED: 'true',
  };
  const request = (path: string, auth = 'owner-token', method = 'GET', body?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
    );
  return {
    sqlite,
    request,
    objects,
    controls,
    setBeforeBatch(callback: () => void) {
      beforeBatch = callback;
    },
  };
}

function archivedRecord(id: string, time: number, kind: 'location' | 'health') {
  return kind === 'location'
    ? {
        id,
        kind,
        observed_at_ms: time,
        boot_id: 'boot-1',
        monotonic_ms: time,
        time_quality: 'gnss',
        data: {
          method: 'gnss',
          status: 'ok',
          lat: 35.6,
          lon: 139.7,
          accuracy_m: 5,
          speed_mps: 0,
          altitude_m: null,
        },
      }
    : {
        id,
        kind,
        observed_at_ms: time,
        boot_id: 'boot-1',
        monotonic_ms: time,
        time_quality: 'network',
        data: {
          battery_pct: 55,
          power: { soc_pct: 55, power_source: 'battery', charging_state: 'not_charging' },
        },
      };
}

function insertRecord(sqlite: DatabaseSync, record: ReturnType<typeof archivedRecord>) {
  const payload = canonical(record);
  sqlite
    .prepare(
      'INSERT INTO telemetry_records(device_id,record_id,kind,observed_at_ms,received_at_ms,boot_id,monotonic_ms,time_quality,digest,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?)',
    )
    .run(
      device,
      record.id,
      record.kind,
      record.observed_at_ms,
      record.observed_at_ms,
      record.boot_id,
      record.monotonic_ms,
      record.time_quality,
      'pending',
      payload,
    );
  sqlite
    .prepare('UPDATE telemetry_records SET digest=? WHERE device_id=? AND record_id=?')
    .run(createHashForTest(payload), device, record.id);
}

function createHashForTest(payload: string) {
  // Fixture sync helper; routes calculate the same Web Crypto SHA-256 for the same canonical payload.
  return createHash('sha256').update(payload).digest('hex');
}

describe('private raw archive segments', () => {
  it('verifies actual stored R2 bytes before committing a D1 manifest', async () => {
    const { sqlite, request, controls } = await fixture();
    try {
      insertRecord(sqlite, archivedRecord('corrupt-storage', DAY + 1000, 'location'));
      controls.corruptRead = true;
      const response = await request(`/api/devices/${device}/archives`, 'owner-token', 'POST', {
        day_ms: DAY,
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: 'archive_object_verification_failed' });
      expect(sqlite.prepare('SELECT count(*) AS n FROM archived_segments').get()).toMatchObject({
        n: 0,
      });
      expect(
        sqlite.prepare('SELECT count(*) AS n FROM archived_segment_records').get(),
      ).toMatchObject({ n: 0 });
    } finally {
      sqlite.close();
    }
  });

  it('writes verified daily segments and creates a separate generation for late arrivals', async () => {
    const { sqlite, request, objects } = await fixture();
    try {
      const before = archivedRecord('location-1', DAY + 1000, 'location');
      const health = archivedRecord('health-1', DAY + 2000, 'health');
      insertRecord(sqlite, before);
      insertRecord(sqlite, health);
      const path = `/api/devices/${device}/archives`;
      const archive = () => request(path, 'owner-token', 'POST', { day_ms: DAY });
      const created = await archive();
      expect(created.status).toBe(200);
      const first = await created.json();
      expect(first).toMatchObject({ archived: true, late_segment: false });
      expect(first.segment).toMatchObject({ generation: 1, record_count: 2, schema_version: 1 });
      expect(first.segment.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(objects.size).toBe(1);
      expect(await (await archive()).json()).toMatchObject({ archived: false, record_count: 0 });

      insertRecord(sqlite, archivedRecord('late-location', DAY + 3000, 'location'));
      const late = await (await archive()).json();
      expect(late).toMatchObject({ archived: true, late_segment: true });
      expect(late.segment.generation).toBe(2);
      expect(late.segment.record_count).toBe(1);
      const listed = await (
        await request(
          `/api/devices/${device}/archives?from_day_ms=${DAY}&to_day_ms=${DAY + 86400000}`,
        )
      ).json();
      expect(listed.segments.map((segment: { generation: number }) => segment.generation)).toEqual([
        2, 1,
      ]);
    } finally {
      sqlite.close();
    }
  });

  it('verifies dry-run, restores idempotently, preserves tombstones and original rollups', async () => {
    const { sqlite, request } = await fixture();
    try {
      const location = archivedRecord('restore-location', DAY + 1000, 'location');
      const health = archivedRecord('restore-health', DAY + 2000, 'health');
      insertRecord(sqlite, location);
      insertRecord(sqlite, health);
      const archive = await (
        await request(`/api/devices/${device}/archives`, 'owner-token', 'POST', { day_ms: DAY })
      ).json();
      const segmentId = archive.segment.id;
      const priorPower = sqlite
        .prepare(
          "SELECT count,sum FROM hourly_rollup WHERE device_id=? AND kind='power' AND metric='soc_pct'",
        )
        .get(device) as { count: number; sum: number };
      expect(priorPower).toMatchObject({ count: 1, sum: 55 });
      sqlite
        .prepare('DELETE FROM telemetry_records WHERE device_id=? AND record_id IN (?,?)')
        .run(device, location.id, health.id);
      const payload = {
        schema_version: 1,
        batch_id: 'archive-replay-1',
        firmware_version: 'test',
        records: [location],
      };
      const replay = await request(`/v1/devices/${device}/telemetry`, token, 'POST', payload);
      expect(replay.status).toBe(200);
      expect((await replay.json()).duplicates).toEqual([location.id]);
      expect(
        (
          await request(`/v1/devices/${device}/telemetry`, token, 'POST', {
            ...payload,
            batch_id: 'archive-replay-conflict',
            records: [{ ...location, data: { ...location.data, lat: 36 } }],
          })
        ).status,
      ).toBe(409);

      const restorePath = `/api/archives/${segmentId}/restore`;
      const noDryRun = await request(restorePath, 'owner-token', 'POST', {
        dry_run: false,
        confirm: true,
      });
      expect(noDryRun.status).toBe(409);
      const dryRun = await request(restorePath, 'owner-token', 'POST', { dry_run: true });
      const check = await dryRun.json();
      expect(check).toMatchObject({
        safe_to_restore: true,
        record_count: 2,
        existing_count: 0,
        missing_count: 2,
        collision_count: 0,
      });
      sqlite
        .prepare('UPDATE archive_restore_checks SET verified_at_ms=? WHERE id=?')
        .run(Date.now() - 24 * 60 * 60 * 1000 - 1, check.restore_check_id);
      const staleCheck = await request(restorePath, 'owner-token', 'POST', {
        dry_run: false,
        confirm: true,
      });
      expect(staleCheck.status).toBe(409);
      expect(await staleCheck.json()).toMatchObject({ code: 'restore_dry_run_required' });
      const freshCheck = await request(restorePath, 'owner-token', 'POST', { dry_run: true });
      expect((await freshCheck.json()).safe_to_restore).toBe(true);
      const restored = await request(restorePath, 'owner-token', 'POST', {
        dry_run: false,
        confirm: true,
      });
      expect(restored.status).toBe(200);
      expect(await restored.json()).toMatchObject({
        restored_count: 2,
        rollups: 'preserved_from_original_ingest',
      });
      expect(
        sqlite
          .prepare(
            "SELECT count,sum FROM hourly_rollup WHERE device_id=? AND kind='power' AND metric='soc_pct'",
          )
          .get(device),
      ).toMatchObject({ count: 1, sum: 55 });
      expect(
        sqlite
          .prepare(
            "SELECT count,sum FROM hourly_rollup WHERE device_id=? AND kind='health' AND metric='battery_pct'",
          )
          .get(device),
      ).toMatchObject({ count: 1, sum: 55 });
      const repeat = await request(restorePath, 'owner-token', 'POST', {
        dry_run: false,
        confirm: true,
      });
      expect(await repeat.json()).toMatchObject({ restored_count: 0, existing_count: 2 });
      expect(
        sqlite.prepare('SELECT count(*) AS n FROM archived_segment_records').get(),
      ).toMatchObject({ n: 2 });
    } finally {
      sqlite.close();
    }
  });

  it('prunes only verified old raw rows and restores without double-counting other segments in the hour', async () => {
    const { sqlite, request } = await fixture();
    try {
      const first = archivedRecord('old-health-1', OLD_DAY + 1000, 'health');
      const later = archivedRecord('old-health-2', OLD_DAY + 2000, 'health');
      insertRecord(sqlite, first);
      const archivePath = `/api/devices/${device}/archives`;
      const firstSegment = (
        await (await request(archivePath, 'owner-token', 'POST', { day_ms: OLD_DAY })).json()
      ).segment;
      insertRecord(sqlite, later);
      const secondSegment = (
        await (await request(archivePath, 'owner-token', 'POST', { day_ms: OLD_DAY })).json()
      ).segment;
      expect(secondSegment.generation).toBe(2);
      expect(
        sqlite
          .prepare(
            "SELECT count,sum FROM hourly_rollup WHERE device_id=? AND kind='power' AND metric='soc_pct'",
          )
          .get(device),
      ).toMatchObject({ count: 2, sum: 110 });

      const restorePath = `/api/archives/${firstSegment.id}/restore`;
      const prunePath = `/api/archives/${firstSegment.id}/prune`;
      const initialCheck = await (
        await request(restorePath, 'owner-token', 'POST', { dry_run: true })
      ).json();
      expect(initialCheck).toMatchObject({
        missing_count: 0,
        collision_count: 0,
        safe_to_restore: true,
      });
      sqlite
        .prepare(
          "INSERT INTO route_gap(id,owner_id,device_id,anchor_before_id,start_ms,state,quality,created_at_ms) VALUES('protected-gap','owner',?,?,?,'open','test',?)",
        )
        .run(device, first.id, OLD_DAY + 1000, OLD_DAY + 1000);
      expect(
        await (await request(prunePath, 'owner-token', 'POST', { dry_run: true })).json(),
      ).toMatchObject({ eligible: false, route_anchor_count: 1 });
      sqlite.prepare("DELETE FROM route_gap WHERE id='protected-gap'").run();
      const preview = await (
        await request(prunePath, 'owner-token', 'POST', { dry_run: true })
      ).json();
      expect(preview).toMatchObject({ eligible: true, record_count: 1, matching_raw_count: 1 });
      const pruned = await request(prunePath, 'owner-token', 'POST', {
        dry_run: false,
        confirm: true,
      });
      expect(await pruned.json()).toMatchObject({
        pruned_count: 1,
        tombstones_preserved: true,
        rollups: 'preserved',
      });
      expect(
        sqlite
          .prepare('SELECT count(*) AS n FROM telemetry_records WHERE device_id=? AND record_id=?')
          .get(device, first.id),
      ).toMatchObject({ n: 0 });
      expect(
        sqlite
          .prepare(
            "SELECT count,sum FROM hourly_rollup WHERE device_id=? AND kind='power' AND metric='soc_pct'",
          )
          .get(device),
      ).toMatchObject({ count: 2, sum: 110 });

      const afterPruneCheck = await (
        await request(restorePath, 'owner-token', 'POST', { dry_run: true })
      ).json();
      expect(afterPruneCheck).toMatchObject({
        missing_count: 1,
        collision_count: 0,
        safe_to_restore: true,
      });
      expect(
        (await request(restorePath, 'owner-token', 'POST', { dry_run: false, confirm: true }))
          .status,
      ).toBe(200);
      expect(
        sqlite
          .prepare(
            "SELECT count,sum FROM hourly_rollup WHERE device_id=? AND kind='power' AND metric='soc_pct'",
          )
          .get(device),
      ).toMatchObject({ count: 2, sum: 110 });

      const postRestoreCheck = await (
        await request(restorePath, 'owner-token', 'POST', { dry_run: true })
      ).json();
      expect(postRestoreCheck).toMatchObject({ missing_count: 0, collision_count: 0 });
      expect(
        (
          await (
            await request(prunePath, 'owner-token', 'POST', { dry_run: false, confirm: true })
          ).json()
        ).pruned_count,
      ).toBe(1);
      const repeatDryRun = await (
        await request(prunePath, 'owner-token', 'POST', { dry_run: true })
      ).json();
      expect(repeatDryRun).toMatchObject({ eligible: false, matching_raw_count: 0 });
    } finally {
      sqlite.close();
    }
  });

  it('does not report a successful restore when a conflicting row races into D1', async () => {
    const { sqlite, request, setBeforeBatch } = await fixture();
    try {
      const location = archivedRecord('restore-race', DAY + 1000, 'location');
      insertRecord(sqlite, location);
      const archive = await (
        await request(`/api/devices/${device}/archives`, 'owner-token', 'POST', { day_ms: DAY })
      ).json();
      sqlite
        .prepare('DELETE FROM telemetry_records WHERE device_id=? AND record_id=?')
        .run(device, location.id);
      const restorePath = `/api/archives/${archive.segment.id}/restore`;
      await request(restorePath, 'owner-token', 'POST', { dry_run: true });
      const conflict = canonical({ ...location, data: { ...location.data, lat: 36 } });
      setBeforeBatch(() => {
        sqlite
          .prepare(
            'INSERT INTO archive_restore_allowlist(owner_id,device_id,record_id,segment_id) VALUES(?,?,?,?)',
          )
          .run('owner', device, location.id, archive.segment.id);
        sqlite
          .prepare(
            'INSERT INTO telemetry_records(device_id,record_id,kind,observed_at_ms,received_at_ms,boot_id,monotonic_ms,time_quality,digest,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?)',
          )
          .run(
            device,
            location.id,
            location.kind,
            location.observed_at_ms,
            location.observed_at_ms,
            location.boot_id,
            location.monotonic_ms,
            location.time_quality,
            createHashForTest(canonical(location)),
            canonical(location),
          );
        sqlite
          .prepare(
            'UPDATE telemetry_records SET digest=?,payload_json=? WHERE device_id=? AND record_id=?',
          )
          .run(createHashForTest(conflict), conflict, device, location.id);
      });
      const response = await request(restorePath, 'owner-token', 'POST', {
        dry_run: false,
        confirm: true,
      });
      const responseBody = await response.text();
      expect(response.status, responseBody).toBe(409);
      expect(responseBody).toContain('restore_record_collision');
      expect(
        sqlite
          .prepare('SELECT digest FROM telemetry_records WHERE device_id=? AND record_id=?')
          .get(device, location.id),
      ).toMatchObject({ digest: createHashForTest(conflict) });
    } finally {
      sqlite.close();
    }
  });
});
