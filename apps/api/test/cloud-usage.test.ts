import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  getNrfCloudUsageSpikes,
  getNrfCloudUsageOverview,
  issueNrfCloudGrant,
  reserveNrfCloudAttempt,
  updateNrfCloudSettings,
} from '../src/cloud-usage';
import { reserveReverseRequest } from '../src/nrf-cloud-c2c';
import app from '../src/index';

function dbFixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = resolve(import.meta.dirname, '../migrations');
  for (const file of readdirSync(migrations).sort())
    sqlite.exec(readFileSync(resolve(migrations, file), 'utf8'));
  sqlite.exec("INSERT INTO owners VALUES ('owner',0)");
  sqlite.exec(
    "INSERT INTO devices(id,owner_id,name,token_hash,created_at_ms) VALUES ('device','owner','test','hash',0)",
  );
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: any[]) {
          const statement = sqlite.prepare(sql);
          const execute = () => ({ meta: { changes: statement.run(...values).changes } });
          return {
            first: async <T>() => (statement.get(...values) as T | undefined) ?? null,
            all: async <T>() => ({ results: statement.all(...values) as T[] }),
            run: async () => execute(),
            execute,
          };
        },
      };
    },
    async batch(statements: any[]) {
      sqlite.exec('BEGIN');
      try {
        const out = statements.map((x) => x.execute());
        sqlite.exec('COMMIT');
        return out;
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
    },
  };
  return { sqlite, db: db as unknown as D1Database };
}

describe('nRF Cloud usage controls', () => {
  it('reports cap forecasts, meter success rates and one-hour usage spikes', async () => {
    const { sqlite, db } = dbFixture();
    try {
      const now = Date.UTC(2026, 11, 10, 12);
      const day = 86400000;
      const input = {
        plan: 'pro',
        period_start_ms: Date.UTC(2026, 11, 1),
        period_end_ms: Date.UTC(2027, 0, 1),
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
      };
      expect((await updateNrfCloudSettings(db, 'owner', input, 0, now)).ok).toBe(true);
      sqlite.exec(
        "UPDATE nrf_cloud_plan_meters SET monthly_cap=10 WHERE plan='pro' AND meter_key='wifi_cell_request'",
      );
      const grants: Array<{ deviceId: string; grantId: string }> = [];
      for (let i = 0; i < 7; i++) {
        const deviceId = i === 0 ? 'device' : `device-${i}`;
        if (i > 0)
          sqlite
            .prepare(
              "INSERT INTO devices(id,owner_id,name,token_hash,created_at_ms) VALUES(?,?,'test',?,0)",
            )
            .run(deviceId, 'owner', `hash-${i}`);
        const issued = await issueNrfCloudGrant(db, 'owner', deviceId, 'groundfix', now);
        if (!issued.ok) throw new Error('grant missing');
        grants.push({ deviceId, grantId: issued.grant.grant_id });
      }
      const insertAttempt = (id: number, createdAt: number, status: string) =>
        sqlite
          .prepare(
            `INSERT INTO nrf_cloud_usage_attempts
              (attempt_id,owner_id,device_id,grant_id,request_id,meter_key,rate_micro_usd,estimated_micro_usd,status,created_at_ms,updated_at_ms)
             VALUES(?,?,?,?,?,'wifi_cell_request',2000,2000,?,?,?)`,
          )
          .run(
            `a-${id}`,
            'owner',
            grants[id].deviceId,
            grants[id].grantId,
            `r-${id}`,
            status,
            createdAt,
            createdAt,
          );
      for (let i = 0; i < 6; i++)
        insertAttempt(i, now - (i + 1) * 1000, i < 3 ? 'succeeded' : 'failed');
      insertAttempt(6, now - 2 * day, 'failed');

      const spikes = await getNrfCloudUsageSpikes(db, 'owner', now);
      expect(spikes).toMatchObject([
        {
          meter_key: 'wifi_cell_request',
          count: 6,
          baseline_count: 1 / (7 * 24),
          ratio: 1008,
          threshold_count: 5,
        },
      ]);
      const overview = await getNrfCloudUsageOverview(db, 'owner', now);
      expect(overview.meters.find((meter) => meter.key === 'wifi_cell_request')).toMatchObject({
        attempted: 7,
        succeeded: 3,
        success_rate_pct: (3 / 7) * 100,
      });
      expect(overview.analytics.cap_forecasts).toContainEqual({
        meter_key: 'wifi_cell_request',
        current_count: 7,
        monthly_cap: 10,
        average_daily_usage: 7 / 9.5,
        estimated_exhaustion_at_ms: now + Math.ceil((3 / (7 / 9.5)) * day),
      });
      expect(overview.alerts).toContain('usage_spike');
    } finally {
      sqlite.close();
    }
  });

  it('rejects new reservations at grant expiry but keeps existing requests idempotent and reconcilable', async () => {
    const { sqlite, db } = dbFixture();
    try {
      const now = Date.UTC(2026, 11, 19, 12);
      const settings = await updateNrfCloudSettings(
        db,
        'owner',
        {
          plan: 'pro',
          period_start_ms: Date.UTC(2026, 11, 1),
          period_end_ms: Date.UTC(2027, 0, 1),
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
        now,
      );
      expect(settings.ok).toBe(true);
      const issued = await issueNrfCloudGrant(db, 'owner', 'device', 'groundfix', now);
      if (!issued.ok) throw new Error('grant missing');
      const expiry = sqlite
        .prepare('SELECT expires_at_ms FROM nrf_cloud_usage_grants WHERE grant_id=?')
        .get(issued.grant.grant_id).expires_at_ms as number;
      const newRequest = {
        grant_id: issued.grant.grant_id,
        meter: 'groundfix',
        request_id: 'expired-new-request',
        result: 'reserved',
      };
      expect(await reserveNrfCloudAttempt(db, 'owner', 'device', newRequest, expiry)).toMatchObject(
        { ok: false, code: 'reservation_expired' },
      );
      expect(
        sqlite.prepare('SELECT COUNT(*) AS count FROM nrf_cloud_usage_attempts').get(),
      ).toMatchObject({ count: 0 });
      const emptyOverview = await getNrfCloudUsageOverview(db, 'owner', expiry);
      expect(emptyOverview.meters.find((meter) => meter.key === 'wifi_cell_request')).toMatchObject(
        { attempted: 0 },
      );

      const existingRequest = { ...newRequest, request_id: 'created-before-expiry' };
      expect(
        await reserveNrfCloudAttempt(db, 'owner', 'device', existingRequest, expiry - 1),
      ).toMatchObject({ ok: true, duplicate: false });
      expect(
        await reserveNrfCloudAttempt(db, 'owner', 'device', existingRequest, expiry),
      ).toMatchObject({ ok: true, duplicate: true, attempt: { status: 'reserved' } });
      expect(
        await reserveNrfCloudAttempt(
          db,
          'owner',
          'device',
          { ...existingRequest, result: 'uncertain' },
          expiry + 1,
        ),
      ).toMatchObject({ ok: true, duplicate: true, attempt: { status: 'uncertain' } });
      expect(
        await reserveNrfCloudAttempt(
          db,
          'owner',
          'device',
          { ...existingRequest, result: 'succeeded' },
          expiry + 2,
        ),
      ).toMatchObject({ ok: true, duplicate: true, attempt: { status: 'uncertain' } });

      const finalOverview = await getNrfCloudUsageOverview(db, 'owner', expiry + 3);
      expect(finalOverview.meters.find((meter) => meter.key === 'wifi_cell_request')).toMatchObject(
        { attempted: 1, succeeded: 0, uncertain: 1 },
      );
      expect(finalOverview.estimate.estimated_usd).toBe(1.99);
    } finally {
      sqlite.close();
    }
  });

  it('keeps manual confirmed invoice records separate from estimated attempts', async () => {
    const { sqlite, db } = dbFixture();
    try {
      const now = Date.now(),
        current = new Date(now),
        start = Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), 1);
      const end = Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 1),
        previous = Date.UTC(current.getUTCFullYear(), current.getUTCMonth() - 1, 1);
      await updateNrfCloudSettings(
        db,
        'owner',
        {
          plan: 'pro',
          period_start_ms: start,
          period_end_ms: end,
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
        now,
      );
      const env = {
        DB: db,
        LOCAL_MODE: 'true',
        LOCAL_OWNER_ID: 'owner',
        LOCAL_OWNER_TOKEN: 'owner-token',
      };
      const body = {
        period_start_ms: previous,
        period_end_ms: start,
        invoice_ref: 'invoice-1',
        currency: 'USD',
        total_usd: 2.5,
        tax_usd: 0.2,
        meters: [{ meter: 'wifi_cell_request', units: 100, cost_usd: 0.2 }],
        source: 'manual',
        confirmed: true,
      };
      const request = (data: unknown) =>
        app.request(
          '/api/usage/nrf-cloud/invoices',
          {
            method: 'POST',
            headers: { Authorization: 'Bearer owner-token', 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
          },
          env,
        );
      expect((await request({ ...body, confirmed: false })).status).toBe(422);
      const saved = await request(body);
      expect(saved.status).toBe(201);
      expect(await saved.json()).toMatchObject({
        invoices: [
          {
            total_usd: 2.5,
            tax_usd: 0.2,
            meters: [{ units: 100, local_attempted: 0, unit_difference: 100 }],
          },
        ],
      });
      expect((await request(body)).status).toBe(409);
      expect(sqlite.prepare('SELECT COUNT(*) n FROM nrf_cloud_usage_attempts').get()).toMatchObject(
        { n: 0 },
      );
    } finally {
      sqlite.close();
    }
  });
  it('reserves each explicit C2C lookup exactly once and rejects concurrent lookups', async () => {
    const { sqlite, db } = dbFixture();
    try {
      const now = Date.UTC(2026, 11, 19, 12);
      sqlite
        .prepare(
          `INSERT INTO telemetry_records(device_id,record_id,kind,observed_at_ms,received_at_ms,boot_id,monotonic_ms,time_quality,digest,payload_json) VALUES('device','loc-1','location',?,?, 'boot',1,'gnss','hash','{}')`,
        )
        .run(now, now);
      const input = {
        ownerId: 'owner',
        deviceId: 'device',
        recordId: 'loc-1',
        requestId: crypto.randomUUID(),
        requery: false,
      };
      expect(await reserveReverseRequest(db, input, now)).toMatchObject({
        ok: false,
        code: 'reservation_denied',
      });
      await updateNrfCloudSettings(
        db,
        'owner',
        {
          plan: 'pro',
          period_start_ms: Date.UTC(2026, 11, 1),
          period_end_ms: Date.UTC(2027, 0, 1),
          org_scope: 'org',
          project_ref: 'project',
          policy_version: 1,
          rate_card_version: 1,
          rates_confirmed: true,
          budget_usd: 5,
          enforcement: 'warn_only',
          overage_consent: true,
          c2c_enabled: true,
          c2c_consent: true,
        },
        0,
        now,
      );
      const first = await reserveReverseRequest(db, input, now);
      expect(first).toMatchObject({ ok: true, estimatedUsd: 0.001 });
      expect(await reserveReverseRequest(db, input, now + 1)).toMatchObject({
        ok: false,
        code: 'duplicate_request',
      });
      expect(
        await reserveReverseRequest(
          db,
          { ...input, requestId: crypto.randomUUID(), requery: true },
          now + 2,
        ),
      ).toMatchObject({ ok: false, code: 'request_pending' });
      sqlite.exec("UPDATE nrf_cloud_reverse_requests SET status='ok'");
      expect(
        await reserveReverseRequest(db, { ...input, requestId: crypto.randomUUID() }, now + 3),
      ).toMatchObject({ ok: false, code: 'requery_required' });
      expect(
        await reserveReverseRequest(
          db,
          { ...input, requestId: crypto.randomUUID(), requery: true },
          now + 4,
        ),
      ).toMatchObject({ ok: true, estimatedUsd: 0.001 });
      expect(
        sqlite
          .prepare(
            "SELECT COUNT(*) n FROM nrf_cloud_usage_attempts WHERE meter_key='reverse_geocoding_request'",
          )
          .get(),
      ).toMatchObject({ n: 2 });
    } finally {
      sqlite.close();
    }
  });
  it('requires explicit owner settings and issues idempotent finite grants with durable attempt reservations', async () => {
    const { sqlite, db } = dbFixture();
    try {
      const now = Date.UTC(2026, 11, 19, 12);
      const start = Date.UTC(2026, 11, 1);
      const end = Date.UTC(2027, 0, 1);
      const blocked = await issueNrfCloudGrant(db, 'owner', 'device', 'groundfix', now);
      expect(blocked).toMatchObject({ ok: false, code: 'plan_unknown' });
      const settings = await updateNrfCloudSettings(
        db,
        'owner',
        {
          plan: 'pro',
          period_start_ms: start,
          period_end_ms: end,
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
        now,
      );
      expect(settings.ok).toBe(true);
      const a = await issueNrfCloudGrant(db, 'owner', 'device', 'groundfix', now);
      const b = await issueNrfCloudGrant(db, 'owner', 'device', 'groundfix', now);
      expect(a.ok && b.ok && a.grant.grant_id === b.grant.grant_id).toBe(true);
      if (!a.ok || !b.ok) throw new Error('grant missing');
      expect(a.grant).toMatchObject({
        meter: 'groundfix',
        version: 1,
        max_per_day: 96,
        warn_only: true,
      });
      const body = {
        grant_id: a.grant.grant_id,
        request_id: 'req-1',
        meter: 'groundfix',
        result: 'reserved',
      };
      const first = await reserveNrfCloudAttempt(db, 'owner', 'device', body, now + 1000);
      const duplicate = await reserveNrfCloudAttempt(db, 'owner', 'device', body, now + 2000);
      expect(first).toMatchObject({ ok: true, duplicate: false });
      expect(duplicate).toMatchObject({ ok: true, duplicate: true });
      const overview = await getNrfCloudUsageOverview(db, 'owner', now + 3000);
      expect(overview.status).toMatchObject({ usage_known: false, estimate_known: true });
      expect(overview.estimate.actual_usd).toBeNull();
      expect(overview.meters.find((m) => m.key === 'wifi_cell_request')).toMatchObject({
        attempted: 1,
        cap: 1200,
        day_cap: 40,
      });
    } finally {
      sqlite.close();
    }
  });

  it('bases warning-only budgets on recorded attempts despite expired grant reservations', async () => {
    const { sqlite, db } = dbFixture();
    try {
      const now = Date.UTC(2026, 11, 19, 12);
      const day = 86_400_000;
      const input = {
        plan: 'pro',
        period_start_ms: Date.UTC(2026, 11, 1),
        period_end_ms: Date.UTC(2027, 0, 1),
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
      };
      expect((await updateNrfCloudSettings(db, 'owner', input, 0, now)).ok).toBe(true);
      const first = await issueNrfCloudGrant(db, 'owner', 'device', 'groundfix', now);
      const second = await issueNrfCloudGrant(db, 'owner', 'device', 'groundfix', now + day);
      const third = await issueNrfCloudGrant(db, 'owner', 'device', 'groundfix', now + 2 * day);
      if (!first.ok || !second.ok || !third.ok) throw new Error('grant missing');
      const request = {
        grant_id: third.grant.grant_id,
        meter: 'groundfix',
        request_id: 'ground-1',
      };
      expect(
        await reserveNrfCloudAttempt(
          db,
          'owner',
          'device',
          { ...request, result: 'reserved' },
          now + 2 * day + 1,
        ),
      ).toMatchObject({ ok: true });
      expect(
        await reserveNrfCloudAttempt(
          db,
          'owner',
          'device',
          { ...request, result: 'uncertain' },
          now + 2 * day + 2,
        ),
      ).toMatchObject({ ok: true });

      const overview = await getNrfCloudUsageOverview(db, 'owner', now + 3 * day);
      expect(overview.estimate.reserved_usd).toBeGreaterThan(5);
      expect(overview.estimate).toMatchObject({
        estimated_usd: 1.99,
        uncertain_usd: 0.002,
        remaining_usd: 3.01,
        forecast_usd: 1.99,
      });
      expect(overview.alerts).not.toContain('budget_100_percent');
      expect(overview.meters.find((m) => m.key === 'wifi_cell_request')).toMatchObject({
        attempted: 1,
        uncertain: 1,
      });

      expect(
        (
          await updateNrfCloudSettings(
            db,
            'owner',
            { ...input, enforcement: 'hard_stop', overage_consent: false },
            1,
            now + 3 * day,
          )
        ).ok,
      ).toBe(true);
      const hardStop = await getNrfCloudUsageOverview(db, 'owner', now + 3 * day);
      expect(hardStop.estimate.remaining_usd).toBeLessThan(0);
      expect(hardStop.alerts).toContain('budget_100_percent');

      // Use a higher fixture-only rate to exercise a real usage-based budget crossing.
      sqlite.exec(
        "UPDATE nrf_cloud_rate_cards SET rate_micro_usd=5000000 WHERE meter_key='agnss_pgnss_request'",
      );
      expect((await updateNrfCloudSettings(db, 'owner', input, 2, now + 3 * day)).ok).toBe(true);
      const assistance = await issueNrfCloudGrant(
        db,
        'owner',
        'device',
        'agnss_pgnss',
        now + 3 * day,
      );
      if (!assistance.ok) throw new Error('grant missing');
      expect(
        await reserveNrfCloudAttempt(
          db,
          'owner',
          'device',
          {
            grant_id: assistance.grant.grant_id,
            meter: 'agnss_pgnss',
            request_id: 'assist-1',
            result: 'reserved',
          },
          now + 3 * day + 1,
        ),
      ).toMatchObject({ ok: true });
      const exceeded = await getNrfCloudUsageOverview(db, 'owner', now + 3 * day + 2);
      expect(exceeded.estimate).toMatchObject({ estimated_usd: 5.102, remaining_usd: -0.102 });
      expect(exceeded.alerts).toContain('budget_100_percent');
    } finally {
      sqlite.close();
    }
  });

  it('limits ground-fix frequency while allowing distinct assistance requests within their quota', async () => {
    const { sqlite, db } = dbFixture();
    try {
      const now = Date.UTC(2026, 11, 19, 12);
      const settings = await updateNrfCloudSettings(
        db,
        'owner',
        {
          plan: 'pro',
          period_start_ms: Date.UTC(2026, 11, 1),
          period_end_ms: Date.UTC(2027, 0, 1),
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
        now,
      );
      expect(settings.ok).toBe(true);
      const ground = await issueNrfCloudGrant(db, 'owner', 'device', 'groundfix', now);
      const assistance = await issueNrfCloudGrant(db, 'owner', 'device', 'agnss_pgnss', now);
      if (!ground.ok || !assistance.ok) throw new Error('grant missing');

      const reserve = (grantId: string, meter: string, requestId: string, time: number) =>
        reserveNrfCloudAttempt(
          db,
          'owner',
          'device',
          { grant_id: grantId, meter, request_id: requestId, result: 'reserved' },
          time,
        );

      expect(
        await reserve(ground.grant.grant_id, 'groundfix', 'ground-1', now + 1000),
      ).toMatchObject({
        ok: true,
      });
      expect(
        await reserve(ground.grant.grant_id, 'groundfix', 'ground-2', now + 12 * 60000),
      ).toMatchObject({
        ok: false,
        code: 'attempt_denied',
      });
      expect(
        await reserve(ground.grant.grant_id, 'groundfix', 'ground-2', now + 901000),
      ).toMatchObject({
        ok: true,
      });

      expect(
        await reserve(assistance.grant.grant_id, 'agnss_pgnss', 'assist-1', now + 1000),
      ).toMatchObject({
        ok: true,
      });
      expect(
        await reserve(assistance.grant.grant_id, 'agnss_pgnss', 'assist-2', now + 12 * 60000),
      ).toMatchObject({
        ok: true,
      });
      expect(
        await reserve(assistance.grant.grant_id, 'agnss_pgnss', 'assist-2', now + 12 * 60000 + 1),
      ).toMatchObject({
        ok: true,
        duplicate: true,
      });
      for (let i = 3; i <= assistance.grant.max_per_day; i++) {
        expect(
          await reserve(
            assistance.grant.grant_id,
            'agnss_pgnss',
            `assist-${i}`,
            now + 12 * 60000 + i,
          ),
        ).toMatchObject({
          ok: true,
        });
      }
      expect(
        await reserve(
          assistance.grant.grant_id,
          'agnss_pgnss',
          'assist-over-limit',
          now + 13 * 60000,
        ),
      ).toMatchObject({
        ok: false,
        code: 'attempt_denied',
      });
    } finally {
      sqlite.close();
    }
  });

  it('rejects non-calendar billing periods and expired confirmations', async () => {
    const { sqlite, db } = dbFixture();
    try {
      const now = Date.UTC(2026, 11, 19);
      const input = {
        plan: 'pro',
        period_start_ms: Date.UTC(2026, 11, 2),
        period_end_ms: Date.UTC(2027, 0, 2),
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
      };
      expect(await updateNrfCloudSettings(db, 'owner', input, 0, now)).toMatchObject({
        ok: false,
        code: 'period_not_utc_calendar_month',
      });
      const ok = await updateNrfCloudSettings(
        db,
        'owner',
        { ...input, period_start_ms: Date.UTC(2026, 11, 1), period_end_ms: Date.UTC(2027, 0, 1) },
        0,
        now,
      );
      expect(ok.ok).toBe(true);
      sqlite
        .prepare('UPDATE nrf_cloud_owner_settings SET confirmed_at_ms=? WHERE owner_id=?')
        .run(now - 31 * 86400000, 'owner');
      const expired = await issueNrfCloudGrant(db, 'owner', 'device', 'groundfix', now + 1000);
      expect(expired).toMatchObject({ ok: false, code: 'confirmation_expired' });
    } finally {
      sqlite.close();
    }
  });
});
