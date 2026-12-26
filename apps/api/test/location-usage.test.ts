import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  issueNrfCloudGrant,
  reconcileNrfCloudAttempt,
  reserveNrfCloudAttempt,
  updateNrfCloudAttemptOutcome,
  updateNrfCloudSettings,
} from '../src/cloud-usage';
import { getLocationUsage } from '../src/location-usage';
import app from '../src/index';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = resolve(import.meta.dirname, '../migrations');
  for (const file of readdirSync(migrations).sort())
    sqlite.exec(readFileSync(resolve(migrations, file), 'utf8'));
  sqlite.exec("INSERT INTO owners VALUES ('owner',0),('other',0)");
  sqlite.exec(
    "INSERT INTO devices(id,owner_id,name,token_hash,created_at_ms) VALUES ('device','owner','test','hash1',0),('other-device','other','test','hash2',0)",
  );
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          const statement = sqlite.prepare(sql);
          return {
            first: async <T>() => (statement.get(...values) as T | undefined) ?? null,
            all: async <T>() => ({ results: statement.all(...values) as T[] }),
            run: async () => ({ meta: { changes: statement.run(...values).changes } }),
            execute: () => ({ meta: { changes: statement.run(...values).changes } }),
          };
        },
      };
    },
    async batch(statements: any[]) {
      sqlite.exec('BEGIN');
      try {
        const out = statements.map((statement) => statement.execute());
        sqlite.exec('COMMIT');
        return out;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
  return { sqlite, db };
}

function location(db: DatabaseSync, id: string, time: number, data: Record<string, unknown>) {
  db.prepare(
    "INSERT INTO telemetry_records(device_id,record_id,kind,observed_at_ms,received_at_ms,boot_id,monotonic_ms,time_quality,digest,payload_json) VALUES(?,?,'location',?,?,'boot',0,'synced','x',?)",
  ).run(id, `r-${id}-${time}`, time, time, JSON.stringify({ data }));
}

describe('location usage aggregation', () => {
  it('classifies explicit fulfilled_with labels without inferring provider from accuracy', async () => {
    const { sqlite, db } = fixture();
    try {
      location(sqlite, 'device', 1000, {
        status: 'ok',
        method: 'groundfix',
        fulfilled_with: 'wifi',
        accuracy_m: 90,
      });
      location(sqlite, 'device', 2000, {
        status: 'ok',
        method: 'groundfix',
        fulfilled_with: 'mcell',
        accuracy_m: 4,
      });
      location(sqlite, 'device', 3000, { status: 'ok', method: 'groundfix', accuracy_m: 3 });
      location(sqlite, 'device', 4000, { status: 'error', method: 'cell', accuracy_m: null });
      location(sqlite, 'device', 5000, { status: 'ok', method: 'gnss', accuracy_m: 8 });
      location(sqlite, 'other-device', 1500, {
        status: 'ok',
        method: 'groundfix',
        fulfilled_with: 'scell',
      });
      const usage = await getLocationUsage(db, 'owner', 'device', { from: 0, to: 86400000 });
      const methods = Object.fromEntries(usage.methods.map((item) => [item.key, item]));
      expect(methods.wifi).toMatchObject({
        records: 1,
        successful: 1,
        accuracy_count: 1,
        average_accuracy_m: 90,
      });
      expect(methods.mcell).toMatchObject({
        records: 1,
        successful: 1,
        accuracy_count: 1,
        average_accuracy_m: 4,
      });
      expect(methods.groundfix_unknown).toMatchObject({ records: 1, successful: 1 });
      expect(methods.cell_unknown).toMatchObject({ records: 1, successful: 0 });
      expect(methods.gnss).toMatchObject({ records: 1, successful: 1 });
      expect(usage.daily).toHaveLength(4);
    } finally {
      sqlite.close();
    }
  });
  it('scopes both location and cloud usage by the requested device and time range', async () => {
    const { sqlite, db } = fixture();
    try {
      location(sqlite, 'device', 1000, { status: 'ok', method: 'wifi' });
      location(sqlite, 'device', 90000000, { status: 'ok', method: 'wifi' });
      const usage = await getLocationUsage(db, 'owner', 'device', { from: 0, to: 86400000 });
      expect(usage.methods.find((item) => item.key === 'wifi')?.records).toBe(1);
      expect(usage.cloud.groundfix.attempted).toBe(0);
    } finally {
      sqlite.close();
    }
  });
  it('counts both cloud meters and attempt states within the exact device/time window', async () => {
    const { sqlite, db } = fixture();
    try {
      const from = Date.UTC(2026, 11, 1);
      const to = Date.UTC(2027, 0, 1);
      const configured = await updateNrfCloudSettings(
        db,
        'owner',
        {
          plan: 'pro',
          period_start_ms: from,
          period_end_ms: to,
          org_scope: 'org',
          project_ref: 'project',
          policy_version: 1,
          rate_card_version: 1,
          rates_confirmed: true,
          budget_usd: 5,
          enforcement: 'warn_only',
          overage_consent: true,
          c2c_enabled: false,
          c2c_consent: false,
        },
        0,
        from,
      );
      expect(configured.ok).toBe(true);
      const grantIds = new Map<string, string>();
      for (const meter of ['groundfix', 'agnss_pgnss'] as const) {
        const grant = await issueNrfCloudGrant(db, 'owner', 'device', meter, from + 1000);
        expect(grant.ok).toBe(true);
        if (grant.ok) grantIds.set(meter, grant.grant.grant_id);
      }
      const createAttempt = async (
        meter: 'groundfix' | 'agnss_pgnss',
        suffix: string,
        at: number,
      ) => {
        const reservation = await reserveNrfCloudAttempt(
          db,
          'owner',
          'device',
          { grant_id: grantIds.get(meter), request_id: suffix, meter },
          at,
        );
        expect(reservation.ok).toBe(true);
        if (!reservation.ok) throw new Error('fixture reservation failed');
        return reservation.attempt.attempt_id;
      };
      const completed = async (
        meter: 'groundfix' | 'agnss_pgnss',
        suffix: string,
        status: 'succeeded' | 'uncertain' | 'failed',
        at: number,
      ) => {
        const id = await createAttempt(meter, suffix, at);
        expect(
          await updateNrfCloudAttemptOutcome(db, 'device', id, { status }, at + 1),
        ).toMatchObject({ ok: true });
        return id;
      };

      const cadence = 16 * 60_000;
      await completed('groundfix', 'g-ok', 'succeeded', from + cadence);
      await completed('groundfix', 'g-uncertain', 'uncertain', from + cadence * 2);
      const reconciledId = await completed(
        'groundfix',
        'g-reconciled',
        'failed',
        from + cadence * 3,
      );
      expect(
        await reconcileNrfCloudAttempt(
          db,
          'owner',
          reconciledId,
          { actual_usd: 0.001 },
          from + cadence * 3 + 1000,
        ),
      ).toMatchObject({ ok: true });
      await createAttempt('groundfix', 'g-pending', from + cadence * 4);
      await completed('agnss_pgnss', 'a-ok', 'succeeded', from + cadence * 5);
      await createAttempt('agnss_pgnss', 'a-pending', from + cadence * 6);
      const outsideId = await completed('groundfix', 'g-outside', 'succeeded', from + cadence * 7);
      sqlite
        .prepare('UPDATE nrf_cloud_usage_attempts SET created_at_ms=? WHERE attempt_id=?')
        .run(to + 1000, outsideId);

      const usage = await getLocationUsage(db, 'owner', 'device', { from, to });
      expect(usage.cloud.groundfix).toEqual({
        success_rate_pct: 25,
        attempted: 4,
        succeeded: 1,
        uncertain: 1,
        failed: 0,
        pending: 1,
        reconciled: 1,
      });
      expect(usage.cloud.agnss_pgnss).toEqual({
        success_rate_pct: 50,
        attempted: 2,
        succeeded: 1,
        uncertain: 0,
        failed: 0,
        pending: 1,
        reconciled: 0,
      });
    } finally {
      sqlite.close();
    }
  });
  it('hides another owner’s device and rejects ranges longer than 31 days', async () => {
    const { sqlite, db } = fixture();
    try {
      const env = {
        DB: db,
        LOCAL_MODE: 'true',
        LOCAL_OWNER_ID: 'owner',
        LOCAL_OWNER_TOKEN: 'owner-token',
      };
      const request = (path: string) =>
        app.request(path, { headers: { Authorization: 'Bearer owner-token' } }, env);
      expect((await request('/api/devices/other-device/location-usage')).status).toBe(404);
      expect(
        (await request('/api/devices/device/location-usage?from=0&to=2678400001')).status,
      ).toBe(422);
    } finally {
      sqlite.close();
    }
  });
});
