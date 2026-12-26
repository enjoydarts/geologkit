import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { digest } from '../src/digest';
import { makeBatch } from '../../../scripts/simulator/generate.mjs';

const device = '00000000-0000-4000-8000-000000000001';
const otherDevice = '00000000-0000-4000-8000-000000000002';
const oldToken = 'a'.repeat(43);
const otherToken = 'b'.repeat(43);

async function fixture(motionTelemetry = false, powerTelemetry = false) {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = resolve(import.meta.dirname, '../migrations');
  for (const file of readdirSync(migrations).sort()) {
    sqlite.exec(readFileSync(resolve(migrations, file), 'utf8'));
  }
  sqlite.exec("INSERT INTO owners VALUES ('owner',0),('other',0)");
  const insert = sqlite.prepare(
    'INSERT INTO devices(id,owner_id,name,token_hash,created_at_ms) VALUES (?,?,?,?,?)',
  );
  insert.run(device, 'owner', 'test', await digest(oldToken), 0);
  insert.run(otherDevice, 'other', 'other', await digest(otherToken), 0);

  // Run the worker's SQL against SQLite, including the migration triggers.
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
    async batch(statements: { execute: () => { meta: { changes: number | bigint } } }[]) {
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
  const env = {
    DB: DB as unknown as D1Database,
    LOCAL_MODE: 'true',
    LOCAL_OWNER_ID: 'owner',
    LOCAL_OWNER_TOKEN: 'owner-token',
    ...(motionTelemetry ? { MOTION_TELEMETRY_ENABLED: 'true' } : {}),
    ...(powerTelemetry ? { POWER_TELEMETRY_ENABLED: 'true' } : {}),
  };
  const request = (
    path: string,
    token: string,
    method = 'GET',
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(
      path,
      {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
    );
  return { sqlite, request };
}

describe('LED configuration', () => {
  it('keeps desired and applied modes separate across versioned updates and authenticated device ACKs', async () => {
    const { sqlite, request } = await fixture();
    try {
      const ownerPath = `/api/devices/${device}/led`;
      const devicePath = `/v1/devices/${device}/led-config`;
      const ackPath = `/v1/devices/${device}/led-config-ack`;
      expect(await (await request(ownerPath, 'owner-token')).json()).toMatchObject({
        version: 1,
        mode: 'standard',
        applied_version: null,
        applied_mode: null,
      });
      const unchanged = await request(
        ownerPath,
        'owner-token',
        'PUT',
        { mode: 'standard' },
        { 'If-Match': '"1"' },
      );
      expect(unchanged.status).toBe(200);
      expect(unchanged.headers.get('ETag')).toBe('"1"');
      expect((await request(`/api/devices/${otherDevice}/led`, 'owner-token')).status).toBe(404);
      expect((await request(ownerPath, 'owner-token', 'PUT', { mode: 'silent' })).status).toBe(412);
      const changed = await request(
        ownerPath,
        'owner-token',
        'PUT',
        { mode: 'silent' },
        { 'If-Match': '"1"' },
      );
      expect(changed.status).toBe(200);
      expect(await changed.json()).toMatchObject({
        version: 2,
        mode: 'silent',
        applied_mode: null,
      });
      expect(
        (await request(ownerPath, 'owner-token', 'PUT', { mode: 'eco' }, { 'If-Match': '"1"' }))
          .status,
      ).toBe(412);
      expect(await (await request(devicePath, oldToken, 'POST', {})).json()).toEqual({
        version: 2,
        mode: 'silent',
      });
      expect(
        (
          await request(ackPath, otherToken, 'POST', {
            version: 2,
            mode: 'silent',
            status: 'applied',
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(ackPath, oldToken, 'POST', {
            version: 1,
            mode: 'standard',
            status: 'applied',
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await request(ackPath, oldToken, 'POST', {
            version: 2,
            mode: 'silent',
            status: 'failed',
            reason: 'storage_error',
          })
        ).status,
      ).toBe(200);
      expect(await (await request(ownerPath, 'owner-token')).json()).toMatchObject({
        mode: 'silent',
        applied_mode: null,
        ack_status: 'failed',
        ack_reason: 'storage_error',
      });
      expect(
        (
          await request(ackPath, oldToken, 'POST', {
            version: 2,
            mode: 'silent',
            status: 'applied',
          })
        ).status,
      ).toBe(200);
      expect(await (await request(ownerPath, 'owner-token')).json()).toMatchObject({
        version: 2,
        mode: 'silent',
        applied_version: 2,
        applied_mode: 'silent',
        ack_status: 'applied',
      });
    } finally {
      sqlite.close();
    }
  });

  it('keeps latest failed ACK visible after success and refreshes the last apply timestamp', async () => {
    const { sqlite, request } = await fixture();
    try {
      const ownerPath = `/api/devices/${device}/led`;
      const ackPath = `/v1/devices/${device}/led-config-ack`;
      const update = await request(
        ownerPath,
        'owner-token',
        'PUT',
        { mode: 'silent' },
        { 'If-Match': '"1"' },
      );
      expect(update.status).toBe(200);

      const ack = (status: 'applied' | 'failed', reason?: string) =>
        request(ackPath, oldToken, 'POST', {
          version: 2,
          mode: 'silent',
          status,
          ...(reason ? { reason } : {}),
        });

      expect((await ack('applied')).status).toBe(200);
      sqlite
        .prepare('UPDATE device_led_settings SET applied_at_ms=1 WHERE device_id=?')
        .run(device);
      expect((await ack('applied')).status).toBe(200);
      const afterReapply = await (await request(ownerPath, 'owner-token')).json();
      expect(afterReapply.applied_at_ms).toBeGreaterThan(1);

      expect((await ack('failed', 'storage_error')).status).toBe(200);
      expect(await (await request(ownerPath, 'owner-token')).json()).toMatchObject({
        version: 2,
        mode: 'silent',
        applied_version: 2,
        applied_mode: 'silent',
        ack_version: 2,
        ack_status: 'failed',
        ack_reason: 'storage_error',
      });
    } finally {
      sqlite.close();
    }
  });
});

describe('device token rotation', () => {
  it('preserves versioned adaptive cadence and sends it only to capable firmware', async () => {
    const { sqlite, request } = await fixture(false, true);
    try {
      const path = `/api/devices/${device}/config`;
      const pollPath = `/v1/devices/${device}/config`;
      const manual = {
        mode: 'normal_moving',
        automatic_enabled: true,
        gps_interval_s: 30,
        env_interval_s: 60,
        upload_interval_s: 300,
        fallback_cooldown_s: 900,
        daily_fallback_budget: 40,
        monthly_fallback_budget: 1200,
      };
      const cadence = {
        adaptive_stationary_gps_interval_s: 900,
        adaptive_walking_gps_interval_s: 15,
        adaptive_cycling_gps_interval_s: 5,
        adaptive_vehicle_gps_interval_s: 1,
        adaptive_long_stationary_after_s: 3600,
      };
      const initial = await (await request(path, 'owner-token')).json();
      expect(initial).toMatchObject({
        adaptive_stationary_gps_interval_s: 600,
        adaptive_walking_gps_interval_s: 20,
        adaptive_cycling_gps_interval_s: 10,
        adaptive_vehicle_gps_interval_s: 5,
        adaptive_long_stationary_after_s: 1800,
        adaptive_schedule_supported: false,
      });
      const oldPoll = await (await request(pollPath, oldToken, 'POST', {})).json();
      expect(oldPoll).not.toHaveProperty('adaptive_stationary_gps_interval_s');
      expect(await (await request(pollPath, oldToken)).json()).not.toHaveProperty(
        'adaptive_stationary_gps_interval_s',
      );
      const rejected = await request(
        path,
        'owner-token',
        'PUT',
        { ...manual, ...cadence },
        {
          'If-Match': '"1"',
        },
      );
      expect(rejected.status).toBe(422);
      expect((await rejected.json()).code).toBe('adaptive_schedule_unsupported');
      expect(
        (
          await request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', {
            schema_version: 1,
            batch_id: 'adaptive-config-support',
            firmware_version: '0.1.17',
            records: [
              {
                id: 'adaptive-config-health',
                kind: 'health',
                observed_at_ms: Date.now(),
                boot_id: 'new-policy',
                monotonic_ms: 1000,
                time_quality: 'network',
                data: { power: { policy_version: 5, effective_mode: 'stationary' } },
              },
            ],
          })
        ).status,
      ).toBe(200);
      const supported = await (await request(path, 'owner-token')).json();
      expect(supported.adaptive_schedule_supported).toBe(true);
      const saved = await request(
        path,
        'owner-token',
        'PUT',
        { ...manual, ...cadence },
        {
          'If-Match': '"1"',
        },
      );
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ version: 2, ...cadence });
      const newPoll = await (
        await request(pollPath, oldToken, 'POST', {
          adaptive_schedule_supported: true,
        })
      ).json();
      expect(newPoll).toMatchObject({ version: 2, ...cadence });
      expect(await (await request(pollPath, oldToken, 'POST', {})).json()).not.toHaveProperty(
        'adaptive_vehicle_gps_interval_s',
      );
      for (const invalid of [
        { adaptive_stationary_gps_interval_s: 299 },
        { adaptive_walking_gps_interval_s: 31 },
        { adaptive_cycling_gps_interval_s: 4 },
        { adaptive_vehicle_gps_interval_s: 0 },
        { adaptive_long_stationary_after_s: 86401 },
      ]) {
        expect(
          (
            await request(
              path,
              'owner-token',
              'PUT',
              { ...manual, ...invalid },
              {
                'If-Match': '"2"',
              },
            )
          ).status,
        ).toBe(422);
      }
      const preserve = await request(
        path,
        'owner-token',
        'PUT',
        {
          ...manual,
          env_interval_s: 120,
        },
        { 'If-Match': '"2"' },
      );
      expect(preserve.status).toBe(200);
      expect(await preserve.json()).toMatchObject({ version: 3, ...cadence, env_interval_s: 120 });
      expect(
        (
          await request(
            path,
            'owner-token',
            'PUT',
            { ...manual, ...cadence },
            {
              'If-Match': '"2"',
            },
          )
        ).status,
      ).toBe(412);
      expect(
        (
          await request(
            `/api/devices/${otherDevice}/config`,
            'owner-token',
            'PUT',
            {
              ...manual,
              ...cadence,
            },
            { 'If-Match': '"1"' },
          )
        ).status,
      ).toBe(404);
    } finally {
      sqlite.close();
    }
  });

  it('keeps GET polling compatible and validates versioned manual and automatic settings', async () => {
    const { sqlite, request } = await fixture();
    try {
      const devicePath = `/api/devices/${device}/config`;
      const initial = await (await request(devicePath, 'owner-token')).json();
      expect(initial).toMatchObject({
        version: 1,
        automatic_enabled: false,
        high_accuracy_until_ms: 0,
      });

      const saved = await request(
        devicePath,
        'owner-token',
        'PUT',
        {
          mode: 'eco_moving',
          automatic_enabled: true,
          gps_interval_s: 300,
          env_interval_s: 300,
          upload_interval_s: 900,
          fallback_cooldown_s: 900,
          daily_fallback_budget: 40,
          monthly_fallback_budget: 1200,
        },
        { 'If-Match': '"1"' },
      );
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({
        version: 2,
        mode: 'eco_moving',
        automatic_enabled: true,
      });
      const invalidInterval = await request(
        devicePath,
        'owner-token',
        'PUT',
        {
          mode: 'normal_moving',
          automatic_enabled: true,
          gps_interval_s: 30,
          env_interval_s: 60,
          upload_interval_s: 3601,
          fallback_cooldown_s: 900,
          daily_fallback_budget: 40,
          monthly_fallback_budget: 1200,
        },
        { 'If-Match': '"2"' },
      );
      expect(invalidInterval.status).toBe(422);
      const beforeHighAccuracy = Date.now();
      const highAccuracy = await request(
        devicePath,
        'owner-token',
        'PUT',
        {
          mode: 'high_accuracy',
          gps_interval_s: 5,
          env_interval_s: 30,
          upload_interval_s: 60,
          fallback_cooldown_s: 900,
          daily_fallback_budget: 40,
          monthly_fallback_budget: 1200,
        },
        { 'If-Match': '"2"' },
      );
      const highAccuracyConfig = await highAccuracy.json();
      expect(highAccuracy.status).toBe(200);
      expect(highAccuracyConfig.high_accuracy_until_ms).toBeGreaterThanOrEqual(
        beforeHighAccuracy + 3600000,
      );
      expect(highAccuracyConfig.high_accuracy_until_ms).toBeLessThanOrEqual(Date.now() + 3600000);
      const tooShort = await request(
        devicePath,
        'owner-token',
        'PUT',
        {
          mode: 'high_accuracy',
          high_accuracy_duration_s: 299,
          gps_interval_s: 5,
          env_interval_s: 30,
          upload_interval_s: 60,
          fallback_cooldown_s: 900,
          daily_fallback_budget: 40,
          monthly_fallback_budget: 1200,
        },
        { 'If-Match': '"3"' },
      );
      expect(tooShort.status).toBe(422);
      const durationOnNormal = await request(
        devicePath,
        'owner-token',
        'PUT',
        {
          mode: 'normal_moving',
          high_accuracy_duration_s: 300,
          gps_interval_s: 30,
          env_interval_s: 60,
          upload_interval_s: 300,
          fallback_cooldown_s: 900,
          daily_fallback_budget: 40,
          monthly_fallback_budget: 1200,
        },
        { 'If-Match': '"3"' },
      );
      expect(durationOnNormal.status).toBe(422);
      const normal = await request(
        devicePath,
        'owner-token',
        'PUT',
        {
          mode: 'normal_moving',
          automatic_enabled: true,
          gps_interval_s: 30,
          env_interval_s: 60,
          upload_interval_s: 300,
          fallback_cooldown_s: 900,
          daily_fallback_budget: 40,
          monthly_fallback_budget: 1200,
        },
        { 'If-Match': '"3"' },
      );
      expect(await normal.json()).toMatchObject({
        mode: 'normal_moving',
        high_accuracy_until_ms: 0,
      });
      expect(
        (await (await request(`/v1/devices/${device}/config`, oldToken)).json()).automatic_enabled,
      ).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  it('scopes rotation to the owner and preserves old tokens only during their grace period', async () => {
    const { sqlite, request } = await fixture();
    try {
      const rotate = (id: string, token: string) =>
        request(`/api/devices/${id}/tokens/rotate`, token, 'POST');
      const config = (id: string, token: string) => request(`/v1/devices/${id}/config`, token);

      expect((await rotate(device, oldToken)).status).toBe(401);
      expect((await rotate(otherDevice, 'owner-token')).status).toBe(404);
      expect((await config(otherDevice, oldToken)).status).toBe(403);
      expect((await request(`/api/devices/${otherDevice}/summary`, 'owner-token')).status).toBe(
        404,
      );
      const devices = await (await request('/api/devices', 'owner-token')).json();
      expect(devices.devices.map((record) => record.id)).toEqual([device]);

      const response = await rotate(device, 'owner-token');
      expect(response.status).toBe(201);
      expect(response.headers.get('Cache-Control')).toContain('no-store');
      const { token, previous_token_expires_at_ms } = (await response.json()) as {
        token: string;
        previous_token_expires_at_ms: number;
      };
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(token).not.toBe(oldToken);
      expect(previous_token_expires_at_ms).toBeGreaterThan(Date.now());
      expect((await config(device, token)).status).toBe(200);
      expect((await config(device, oldToken)).status).toBe(200);
      expect((await config(otherDevice, token)).status).toBe(403);

      const hashes = sqlite.prepare('SELECT token_hash FROM device_tokens').all();
      expect(hashes.map((row) => row.token_hash)).toContain(await digest(token));
      expect(hashes.map((row) => row.token_hash)).not.toContain(token);
      sqlite
        .prepare('UPDATE device_tokens SET expires_at_ms=0 WHERE token_hash=?')
        .run(await digest(oldToken));
      expect((await config(device, oldToken)).status).toBe(403);
      sqlite.prepare('UPDATE devices SET revoked_at_ms=1 WHERE id=?').run(device);
      expect((await config(device, token)).status).toBe(403);
      expect((await rotate(device, 'owner-token')).status).toBe(404);
      expect(sqlite.prepare('SELECT action FROM audit_events').all()).toEqual([
        { action: 'device_token_rotated' },
      ]);
    } finally {
      sqlite.close();
    }
  });
});

describe('telemetry ingestion against SQLite', () => {
  it('gates motion telemetry by capability and scopes timed motion queries', async () => {
    const disabled = await fixture();
    try {
      const old = makeBatch({ count: 1 });
      expect(
        (await disabled.request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', old)).status,
      ).toBe(200);
      const motion = {
        id: 'motion-1',
        kind: 'motion_summary',
        observed_at_ms: Date.now() - 500,
        time_quality: 'network',
        boot_id: 'boot',
        monotonic_ms: 1,
        data: {
          status: 'ok',
          window_start_monotonic_ms: 0,
          window_end_monotonic_ms: 1,
          frame_id: 'f1',
          sample_counts: { accel: 1 },
          quality_flags: [],
          algorithm_version: '1',
        },
      };
      const batch = {
        schema_version: 1,
        batch_id: 'motion-disabled',
        firmware_version: 'test',
        records: [motion],
      };
      expect(
        (await disabled.request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', batch)).status,
      ).toBe(422);
      const caps = await (
        await disabled.request(`/api/devices/${device}/capabilities`, 'owner-token')
      ).json();
      expect(caps).toMatchObject({ telemetry_schema_version: 1, motion_telemetry_enabled: false });
      expect(
        (
          await disabled.request(
            `/api/devices/${device}/unknown-time?kind=motion_summary`,
            'owner-token',
          )
        ).status,
      ).toBe(404);
    } finally {
      disabled.sqlite.close();
    }

    const enabled = await fixture(true);
    try {
      const now = Date.now() - 1;
      const motion = {
        id: 'motion-1',
        kind: 'motion_summary',
        observed_at_ms: now - 500,
        time_quality: 'network',
        boot_id: 'boot',
        monotonic_ms: 1,
        data: {
          status: 'ok',
          window_start_monotonic_ms: 0,
          window_end_monotonic_ms: 1,
          frame_id: 'f1',
          sample_counts: { accel: 1 },
          quality_flags: [],
          algorithm_version: '1',
        },
      };
      const untimed = {
        ...motion,
        id: 'motion-unknown',
        observed_at_ms: null,
        time_quality: 'unknown',
      };
      const motionEvent = {
        id: 'motion-event-1',
        kind: 'motion_event',
        observed_at_ms: now - 300,
        time_quality: 'network',
        boot_id: 'boot',
        monotonic_ms: 700,
        data: {
          event_type: 'high_accel',
          start_monotonic_ms: 500,
          end_monotonic_ms: 700,
          peak_accel_mps2: 21.4,
          threshold_mps2: 19.6133,
          capture_id: null,
          quality_flags: ['partial'],
          algorithm_version: 'bounded-window-v1',
        },
      };
      const untimedMotionEvent = {
        ...motionEvent,
        id: 'motion-event-unknown',
        observed_at_ms: null,
        time_quality: 'unknown',
      };
      const motionEvent2 = {
        ...motionEvent,
        id: 'motion-event-2',
        observed_at_ms: now - 200,
        monotonic_ms: 900,
        data: {
          event_type: 'motion_started',
          start_monotonic_ms: 700,
          end_monotonic_ms: 900,
          peak_accel_mps2: null,
          threshold_mps2: null,
          capture_id: null,
          quality_flags: [],
          algorithm_version: 'bounded-window-v1',
        },
      };
      const batch = {
        schema_version: 1,
        batch_id: 'motion-enabled',
        firmware_version: 'test',
        records: [motion, untimed, motionEvent, untimedMotionEvent, motionEvent2],
      };
      const post = () =>
        enabled.request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', batch);
      expect((await post()).status).toBe(200);
      expect((await (await post()).json()).duplicates).toEqual([
        'motion-1',
        'motion-unknown',
        'motion-event-1',
        'motion-event-unknown',
        'motion-event-2',
      ]);
      const summary = await (
        await enabled.request(`/api/devices/${device}/summary`, 'owner-token')
      ).json();
      expect(summary.motion.id).toBe('motion-1');
      const path = `/api/devices/${device}/motion?from=${now - 1000}&to=${now}`;
      expect((await enabled.request(`/api/devices/${device}/motion`, 'owner-token')).status).toBe(
        422,
      );
      const page = await (await enabled.request(path, 'owner-token')).json();
      expect(page.records.map((r: { id: string }) => r.id)).toEqual(['motion-1']);
      expect(page.next_cursor).toBeNull();
      const eventPath = `/api/devices/${device}/motion/events?from=${now - 1000}&to=${now}&limit=1&order=desc`;
      const eventPage = await (await enabled.request(eventPath, 'owner-token')).json();
      expect(eventPage.records).toHaveLength(1);
      expect(eventPage.records[0].id).toBe('motion-event-2');
      expect(eventPage.next_cursor).toEqual(expect.any(String));
      const nextEventPage = await (
        await enabled.request(
          `${eventPath}&cursor=${encodeURIComponent(eventPage.next_cursor)}`,
          'owner-token',
        )
      ).json();
      expect(nextEventPage.records).toHaveLength(1);
      expect(nextEventPage.next_cursor).toBeNull();
      expect(nextEventPage.records[0]).toMatchObject({
        id: 'motion-event-1',
        data: {
          event_type: 'high_accel',
          start_monotonic_ms: 500,
          end_monotonic_ms: 700,
          peak_accel_mps2: 21.4,
          threshold_mps2: 19.6133,
          algorithm_version: 'bounded-window-v1',
        },
      });
      const unsyncedEvents = await (
        await enabled.request(
          `/api/devices/${device}/unknown-time?kind=motion_event`,
          'owner-token',
        )
      ).json();
      expect(unsyncedEvents.records).toHaveLength(1);
      expect(unsyncedEvents.records[0]).toMatchObject({
        id: 'motion-event-unknown',
        observed_at_ms: null,
        received_at_ms: expect.any(Number),
        data: { event_type: 'high_accel', quality_flags: ['partial'] },
      });
      const unsynced = await (
        await enabled.request(
          `/api/devices/${device}/unknown-time?kind=motion_summary`,
          'owner-token',
        )
      ).json();
      expect(unsynced.records).toHaveLength(1);
      expect(unsynced.records[0]).toMatchObject({
        id: 'motion-unknown',
        observed_at_ms: null,
        received_at_ms: expect.any(Number),
      });
      expect(
        (
          await enabled.request(
            `/api/devices/${otherDevice}/unknown-time?kind=motion_summary`,
            'owner-token',
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await enabled.request(
            `/api/devices/${otherDevice}/motion?from=${now - 1000}&to=${now}`,
            'owner-token',
          )
        ).status,
      ).toBe(404);
      expect((await enabled.request(`/v1/devices/${device}/capabilities`, oldToken)).status).toBe(
        200,
      );
    } finally {
      enabled.sqlite.close();
    }
  });

  it('shows latest received untimed environment in summary while preferring timed data', async () => {
    const { sqlite, request } = await fixture();
    try {
      const record = (id: string, kind: string, observed_at_ms: number | null, data: object) => ({
        id,
        kind,
        observed_at_ms,
        time_quality: observed_at_ms === null ? 'unknown' : 'network',
        boot_id: 'hardware-boot',
        monotonic_ms: id.endsWith('2') ? 120000 : 60000,
        data,
      });
      const post = async (records: object[], batch_id: string) =>
        request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', {
          schema_version: 1,
          batch_id,
          firmware_version: '0.1.0',
          records,
        });
      const untimedEnvironment = record('hardware-env-1', 'environment', null, {
        status: 'ok',
        temperature_c: 19.07,
        humidity_pct: 40.838,
        pressure_hpa: 1021.27,
      });
      expect((await post([untimedEnvironment], 'untimed-env')).status).toBe(200);

      let summary = await (await request(`/api/devices/${device}/summary`, 'owner-token')).json();
      expect(summary.environment).toMatchObject({ data: { temperature_c: 19.07 } });
      expect(summary.location).toBeNull();

      const timedEnvironment = record('timed-env-1', 'environment', Date.now() - 120000, {
        status: 'ok',
        temperature_c: 18,
      });
      expect((await post([timedEnvironment], 'timed-env')).status).toBe(200);
      const newerUntimedEnvironment = record('hardware-env-2', 'environment', null, {
        status: 'ok',
        temperature_c: 20,
      });
      expect((await post([newerUntimedEnvironment], 'newer-untimed-env')).status).toBe(200);

      summary = await (await request(`/api/devices/${device}/summary`, 'owner-token')).json();
      expect(summary.environment).toMatchObject({ data: { temperature_c: 18 } });

      const untimedLocation = record('hardware-location-1', 'location', null, {
        method: 'gnss',
        status: 'ok',
        lat: 35,
        lon: 139,
      });
      expect((await post([untimedLocation], 'untimed-location')).status).toBe(200);
      summary = await (await request(`/api/devices/${device}/summary`, 'owner-token')).json();
      expect(summary.location).toBeNull();
      expect(summary.last_good_location).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it('rejects an invalid batch and concurrent conflicting records atomically', async () => {
    const { sqlite, request } = await fixture();
    try {
      const telemetry = (batch: unknown) =>
        request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', batch);
      const count = () =>
        sqlite.prepare('SELECT COUNT(*) AS count FROM telemetry_records').get()?.count;
      const batch = makeBatch({ count: 2 });
      const invalid = structuredClone(batch);
      invalid.records.at(-1).id = '';
      expect((await telemetry(invalid)).status).toBe(422);
      expect(count()).toBe(0);
      const competing = structuredClone(batch);
      competing.records[0].monotonic_ms += 1;
      competing.records[1].id = 'competing-only';
      const responses = await Promise.all([telemetry(batch), telemetry(competing)]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      expect(count()).toBe(batch.records.length);
      const winner = responses[0].status === 200 ? batch : competing;
      const retry = await telemetry(winner);
      expect(retry.status).toBe(200);
      expect((await retry.json()).duplicates).toHaveLength(winner.records.length);
      expect(count()).toBe(winner.records.length);
    } finally {
      sqlite.close();
    }
  });

  it('returns 429 with Retry-After and resets the per-device limit in the next minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-19T02:00:00.000Z'));
    const { sqlite, request } = await fixture();
    try {
      const post = () => request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', {});
      for (let i = 0; i < 30; i++) expect((await post()).status).toBe(422);
      const limited = await post();
      expect(limited.status).toBe(429);
      expect(limited.headers.get('Retry-After')).toBe('60');
      expect(
        (await request(`/v1/devices/${otherDevice}/telemetry`, otherToken, 'POST', {})).status,
      ).toBe(422);
      vi.setSystemTime(new Date('2026-12-19T02:01:00.000Z'));
      expect((await post()).status).toBe(422);
    } finally {
      sqlite.close();
      vi.useRealTimers();
    }
  });

  it('keeps legacy health compatible, gates power writes, and exposes bounded owner-only estimates', async () => {
    const disabled = await fixture();
    try {
      const legacy = makeBatch({ count: 1 });
      expect(
        (await disabled.request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', legacy))
          .status,
      ).toBe(200);
      const powerBatch = {
        schema_version: 1,
        batch_id: 'power-disabled',
        firmware_version: 'test',
        records: [
          {
            id: 'power-disabled-1',
            kind: 'health',
            observed_at_ms: Date.now(),
            boot_id: 'power-boot',
            monotonic_ms: 1,
            time_quality: 'network',
            data: { power: { soc_pct: 80 } },
          },
        ],
      };
      expect(
        (await disabled.request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', powerBatch))
          .status,
      ).toBe(422);
      const caps = await (
        await disabled.request(`/api/devices/${device}/capabilities`, 'owner-token')
      ).json();
      expect(caps.power_telemetry_enabled).toBe(false);
      const unavailable = await (
        await disabled.request(`/api/devices/${device}/power/estimate`, 'owner-token')
      ).json();
      expect(unavailable.estimate).toMatchObject({
        method: 'unavailable',
        quality: 'unavailable',
        remaining_hours: null,
      });
      expect(
        (await disabled.request(`/api/devices/${otherDevice}/power`, 'owner-token')).status,
      ).toBe(404);
    } finally {
      disabled.sqlite.close();
    }

    const enabled = await fixture(false, true);
    try {
      const now = Date.now() - 1000;
      const records = Array.from({ length: 12 }, (_, i) => ({
        id: `power-${i}`,
        kind: 'health',
        observed_at_ms: now - (11 - i) * 33 * 60_000 - 1000,
        boot_id: 'power-boot',
        monotonic_ms: i * 33 * 60_000,
        time_quality: 'network',
        data: {
          battery_pct: 90 - i * 0.3,
          charging: false,
          power: {
            soc_pct: 90 - i * 0.3,
            soc_quality: 'estimated',
            power_source: 'battery',
            charging_state: 'not_charging',
            elapsed_battery_only_s: 1980,
            requested_mode: 'normal_moving',
            effective_mode: 'normal_moving',
            quality_flags: [],
          },
        },
      }));
      const batch = {
        schema_version: 1,
        batch_id: 'power-enabled',
        firmware_version: 'test',
        records,
      };
      expect(
        (await enabled.request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', batch)).status,
      ).toBe(200);
      const event = {
        id: 'power-event-1',
        kind: 'power_event',
        observed_at_ms: now,
        boot_id: 'power-boot',
        monotonic_ms: 12 * 33 * 60_000,
        time_quality: 'network',
        data: {
          event_type: 'charging_changed',
          start_monotonic_ms: 0,
          end_monotonic_ms: 0,
          before: 'charging',
          after: 'not_charging',
        },
      };
      expect(
        (
          await enabled.request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', {
            schema_version: 1,
            batch_id: 'power-event-batch',
            firmware_version: 'test',
            records: [event],
          })
        ).status,
      ).toBe(200);
      const caps = await (
        await enabled.request(`/api/devices/${device}/capabilities`, 'owner-token')
      ).json();
      expect(caps).toMatchObject({
        power_telemetry_enabled: true,
        record_kinds: expect.arrayContaining(['power_event']),
      });
      const history = await (
        await enabled.request(
          `/api/devices/${device}/power?from=${now - 7 * 3600000}&to=${now + 1}&limit=20`,
          'owner-token',
        )
      ).json();
      expect(history.records).toHaveLength(12);
      const rollup = await (
        await enabled.request(
          `/api/devices/${device}/power?resolution=hour&from=${now - 7 * 3600000}&to=${now + 1}&limit=20`,
          'owner-token',
        )
      ).json();
      expect(rollup.resolution).toBe('hour');
      expect(
        rollup.records.some((record: { soc_pct?: { count: number } }) => record.soc_pct?.count > 0),
      ).toBe(true);
      const estimate = await (
        await enabled.request(
          `/api/devices/${device}/power/estimate?from=${now - 7 * 3600000}&to=${now}`,
          'owner-token',
        )
      ).json();
      expect(estimate.estimate).toMatchObject({
        method: 'observed_soc_slope',
        quality: 'low',
        window: { sample_count: 12 },
      });
      expect(estimate.estimate.remaining_hours).toBeGreaterThan(0);
      expect(estimate.estimate.window.mode).toBe('normal_moving');
      const events = await (
        await enabled.request(
          `/api/devices/${device}/power/events?from=${now - 60000}&to=${now + 1}`,
          'owner-token',
        )
      ).json();
      expect(events.records.map((record: { id: string }) => record.id)).toEqual(['power-event-1']);
      expect(
        (await enabled.request(`/api/devices/${otherDevice}/power/estimate`, 'owner-token')).status,
      ).toBe(404);
      expect(
        (
          await enabled.request(
            `/api/devices/${device}/power/estimate?from=${now - 5 * 3600000}&to=${now}`,
            'owner-token',
          )
        ).status,
      ).toBe(422);
    } finally {
      enabled.sqlite.close();
    }
  });

  it('estimates an adaptive battery session across modes and honors the latest upload cadence', async () => {
    const enabled = await fixture(false, true);
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    try {
      const minutes = [0, 20, 40, 60, 120, 180, 240, 300, 340, 360, 370, 380];
      const modes = minutes.map((_, i) =>
        i < 4 || i === 8 ? 'walking' : i < 8 ? 'long_stationary' : 'stationary',
      );
      const soc = [90, 89.5, 89, 88.5, 88.4, 88.3, 88.2, 88.1, 87.5, 87.2, 87, 86.8];
      const start = now - (380 + 20) * 60_000;
      const records = minutes.map((minute, i) => ({
        id: `adaptive-power-${i}`,
        kind: 'health',
        observed_at_ms: start + minute * 60_000,
        boot_id: 'adaptive-boot',
        monotonic_ms: minute * 60_000,
        time_quality: 'network',
        data: {
          power: {
            soc_pct: soc[i],
            soc_quality: 'estimated',
            power_source: 'battery',
            charging_state: 'not_charging',
            elapsed_battery_only_s: i === 0 ? 0 : (minute - minutes[i - 1]!) * 60,
            requested_mode: 'normal_moving',
            effective_mode: modes[i],
            upload_interval_s: modes[i] === 'walking' ? 300 : 900,
            gps_interval_s: modes[i] === 'walking' ? 20 : modes[i] === 'stationary' ? 600 : 0,
            env_interval_s: modes[i] === 'walking' ? 60 : 300,
            quality_flags: [],
          },
        },
      }));
      expect(
        (
          await enabled.request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', {
            schema_version: 1,
            batch_id: 'adaptive-power',
            firmware_version: 'test',
            records,
          })
        ).status,
      ).toBe(200);
      const getEstimate = async () =>
        (await enabled.request(`/api/devices/${device}/power/estimate`, 'owner-token')).json();
      const result = await getEstimate();
      expect(result.estimate).toMatchObject({
        method: 'observed_mixed_profile',
        window: { mode: 'mixed', sample_count: 12, coverage_ratio: 1 },
        transition_duration_s: 120 * 60,
      });
      expect(result.current.fresh).toBe(true);
      expect(result.estimate.discharge_pct_per_hour).toBeCloseTo(3.2 / (380 / 60));
      expect(result.estimate.remaining_hours).toBeGreaterThan(0);
      expect(result.estimate.mode_breakdown).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            mode: 'walking',
            sample_count: 5,
            duration_s: 60 * 60,
            soc_drop_pct: 1.5,
          }),
          expect.objectContaining({
            mode: 'long_stationary',
            sample_count: 4,
            duration_s: 180 * 60,
          }),
          expect.objectContaining({ mode: 'stationary', sample_count: 3, duration_s: 20 * 60 }),
        ]),
      );
      expect(result.estimate.movement_breakdown).toMatchObject([
        {
          state: 'moving',
          sample_count: 5,
          duration_s: 60 * 60,
          soc_drop_pct: 1.5,
          eligible_intervals: 3,
        },
        {
          state: 'stationary',
          sample_count: 7,
          duration_s: 200 * 60,
          eligible_intervals: 5,
        },
      ]);
      expect(result.estimate.movement_breakdown[0].discharge_pct_per_hour).toBeCloseTo(1.5);
      expect(result.estimate.movement_breakdown[1].soc_drop_pct).toBeCloseTo(0.7);
      expect(result.estimate.movement_breakdown[1].discharge_pct_per_hour).toBeCloseTo(
        0.7 / (200 / 60),
      );
      vi.setSystemTime(now + 16 * 60_000);
      const stale = await getEstimate();
      expect(stale.current.fresh).toBe(false);
      expect(stale.estimate).toMatchObject({
        method: 'unavailable',
        remaining_hours: null,
        reason_codes: expect.arrayContaining(['stale']),
      });
    } finally {
      vi.useRealTimers();
      enabled.sqlite.close();
    }
  });

  it('groups observed effective power modes by time bucket without filling missing data', async () => {
    const enabled = await fixture(false, true);
    const bucket = 5 * 60_000;
    const from = Math.floor((Date.now() - 3600_000) / bucket) * bucket;
    const to = from + 3 * bucket;
    try {
      const observations = [
        { offset: 0, power: { requested_mode: 'normal_moving', effective_mode: 'walking' } },
        { offset: 1000, power: { effective_mode: 'stationary' } },
        { offset: 2000, power: { effective_mode: 'walking' } },
        { offset: 3000, power: { requested_mode: 'normal_moving' } },
        { offset: bucket + 1000, power: undefined },
        { offset: 2 * bucket, power: { effective_mode: 'long_stationary' } },
        { offset: 3 * bucket, power: { effective_mode: 'vehicle' } },
      ];
      const records = observations.map(({ offset, power }, i) => ({
        id: `power-mode-history-${i}`,
        kind: 'health',
        observed_at_ms: from + offset,
        boot_id: 'power-mode-history-boot',
        monotonic_ms: offset,
        time_quality: 'network',
        data: power ? { power: { ...power, soc_pct: 80 } } : { battery_pct: 90 },
      }));
      expect(
        (
          await enabled.request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', {
            schema_version: 1,
            batch_id: 'power-mode-history',
            firmware_version: 'test',
            records,
          })
        ).status,
      ).toBe(200);
      const endpoint = `/api/devices/${device}/power/modes?from=${from}&to=${to}`;
      const result = await (
        await enabled.request(`${endpoint}&resolution=5min`, 'owner-token')
      ).json();
      expect(result).toEqual({
        resolution: '5min',
        bucket_ms: bucket,
        records: [
          {
            bucket_ms: from,
            mode_counts: { walking: 2, stationary: 1, unknown: 1 },
            sample_count: 4,
          },
          { bucket_ms: from + 2 * bucket, mode_counts: { long_stationary: 1 }, sample_count: 1 },
        ],
      });
      for (const resolution of ['hour', 'day']) {
        const grouped = await (
          await enabled.request(`${endpoint}&resolution=${resolution}`, 'owner-token')
        ).json();
        expect(
          grouped.records.reduce(
            (sum: number, record: { sample_count: number }) => sum + record.sample_count,
            0,
          ),
        ).toBe(5);
        const rollup = await (
          await enabled.request(
            `/api/devices/${device}/power?from=${from}&to=${to}&resolution=${resolution}`,
            'owner-token',
          )
        ).json();
        const firstBucketSize = resolution === 'hour' ? 3600_000 : 86400_000;
        expect(rollup.records[0].bucket_ms).toBe(
          Math.floor(from / firstBucketSize) * firstBucketSize,
        );
        expect(rollup.records[0].soc_pct.count).toBeGreaterThan(0);
      }
      expect((await enabled.request(`${endpoint}&resolution=invalid`, 'owner-token')).status).toBe(
        422,
      );
      expect(
        (
          await enabled.request(
            `/api/devices/${device}/power/modes?from=${from - 2 * 86400000}&to=${to}&resolution=5min`,
            'owner-token',
          )
        ).status,
      ).toBe(422);
      expect(
        (
          await enabled.request(
            `/api/devices/${otherDevice}/power/modes?from=${from}&to=${to}`,
            'owner-token',
          )
        ).status,
      ).toBe(404);
    } finally {
      enabled.sqlite.close();
    }
  });
});

describe('network history pagination', () => {
  it('pages newest first with stable same-time ordering and keeps old ascending cursors compatible', async () => {
    const { sqlite, request } = await fixture();
    try {
      const now = Date.now() - 1000;
      const records = ['a', 'b', 'c', 'd'].map((id, index) => ({
        id: `health-${id}`,
        kind: 'health',
        observed_at_ms: now - (index === 0 ? 100 : 0),
        time_quality: 'network',
        boot_id: 'boot',
        monotonic_ms: index,
        data: { queue_pending: index },
      }));
      const upload = await request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', {
        schema_version: 1,
        batch_id: 'network-history',
        firmware_version: 'test',
        records,
      });
      expect(upload.status).toBe(200);
      const path = `/api/devices/${device}/health?from=${now - 1000}&to=${now + 1000}&limit=2`;
      const first = await (await request(`${path}&order=desc`, 'owner-token')).json();
      expect(first.records.map((record: { id: string }) => record.id)).toEqual([
        'health-d',
        'health-c',
      ]);
      const cursor = encodeURIComponent(first.next_cursor);
      const second = await (
        await request(`${path}&order=desc&cursor=${cursor}`, 'owner-token')
      ).json();
      expect(second.records.map((record: { id: string }) => record.id)).toEqual([
        'health-b',
        'health-a',
      ]);
      expect(second.next_cursor).toBeNull();
      expect((await request(`${path}&cursor=${cursor}`, 'owner-token')).status).toBe(422);
      const ascending = await (await request(path, 'owner-token')).json();
      expect(ascending.records.map((record: { id: string }) => record.id)).toEqual([
        'health-a',
        'health-b',
      ]);
      const legacyCursor = JSON.parse(decodeURIComponent(atob(ascending.next_cursor)));
      delete legacyCursor.order;
      const legacy = encodeURIComponent(btoa(encodeURIComponent(JSON.stringify(legacyCursor))));
      const finalPage = await (await request(`${path}&cursor=${legacy}`, 'owner-token')).json();
      expect(finalPage.records.map((record: { id: string }) => record.id)).toEqual([
        'health-c',
        'health-d',
      ]);
    } finally {
      sqlite.close();
    }
  });
});

describe('network comparison', () => {
  it('ingests and reports the separate Onomondo production profile', async () => {
    const { sqlite, request } = await fixture();
    try {
      const batch = makeBatch({ count: 1 });
      batch.uplink = { profile_id: 'onomondo_production', test_run_id: 'production-run' };
      for (const record of batch.records) {
        record.cellular_profile_id = 'onomondo_production';
        record.test_run_id = 'production-run';
        if (record.kind === 'health')
          record.data = { ...record.data, cellular_profile_id: 'onomondo_production' };
      }
      const ingest = await request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', batch);
      expect(ingest.status).toBe(200);
      const receipt = sqlite.prepare('SELECT profile_id,test_run_id FROM upload_receipts').get();
      expect(receipt).toEqual({ profile_id: 'onomondo_production', test_run_id: 'production-run' });
      const comparison = await request(
        `/api/devices/${device}/network/compare?test_run_ids=production-run,missing-run`,
        'owner-token',
      );
      expect(comparison.status).toBe(200);
      expect((await comparison.json()).comparisons[0]).toMatchObject({
        test_run_id: 'production-run',
        profile_id: 'onomondo_production',
        upload_attempts: 1,
      });
    } finally {
      sqlite.close();
    }
  });

  it('compares independent runs and handles counter gaps, resets and GNSS-only samples', async () => {
    const { sqlite, request } = await fixture(false, true);
    try {
      const utcDay = Math.floor((Date.now() - 86400000) / 86400000) * 86400000;
      const time = utcDay + 3600000;
      sqlite
        .prepare(
          'INSERT INTO soracom_lines(line_key,owner_id,display_name,binding_fingerprint) VALUES(?,?,?,?)',
        )
        .run('test-line', 'owner', 'Test SIM', 'a'.repeat(64));
      sqlite
        .prepare('INSERT INTO soracom_line_assignments(line_key,device_id,from_ms) VALUES(?,?,?)')
        .run('test-line', device, utcDay);
      sqlite
        .prepare(
          'INSERT INTO soracom_usage_daily(line_key,day_ms,upload_bytes,download_bytes,fetched_at_ms,period_end_ms,state) VALUES(?,?,?,?,?,?,?)',
        )
        .run('test-line', utcDay, 100, 200, utcDay + 86400000, utcDay + 86400000, 'complete');
      const health = (index: number, data: Record<string, unknown>, boot = 'boot-a') => ({
        id: `health-${index}`,
        kind: 'health',
        boot_id: boot,
        monotonic_ms: index * 1000,
        observed_at_ms: time + index * 1000,
        time_quality: 'network',
        cellular_profile_id: 'soracom_air_jp',
        test_run_id: 'run-a',
        data,
      });
      const counter = (tx: number, rx: number) => ({
        uplink_tx_bytes_total: tx,
        uplink_rx_bytes_total: rx,
      });
      const location = (index: number, method: string, status: string) => ({
        ...health(index, {}),
        id: `location-${index}`,
        kind: 'location',
        data: {
          method,
          status,
          lat: status === 'ok' ? 0.1 : null,
          lon: status === 'ok' ? 0.1 : null,
          ttff_ms: index * 100,
        },
      });
      const power = (soc: number, current: number) => ({
        soc_pct: soc,
        soc_quality: 'estimated',
        battery_current_ma: current,
        current_sample_count: 1,
        current_coverage_ratio: 1,
        power_source: 'battery',
        charging_state: 'not_charging',
        elapsed_battery_only_s: 1,
      });
      const assistance = {
        agnss_enabled: true,
        pgps_enabled: true,
        events: 0,
        read_errors: 0,
        queued: 0,
        queue_drops: 0,
        expiry_checks: 0,
        expiry_errors: 0,
        expiry_requests: 0,
        provider_started: 0,
        assistance_applied: 0,
        provider_uncertain: 0,
        pgps: {
          stage: 'stored',
          code: 0,
          cache_ready: true,
          fill_started: 1,
          fill_stored: 1,
          fill_failed: 0,
          inject_applied: 2,
          inject_failed: 0,
          http_status: 200,
          response_bytes: 100,
        },
      };
      const batch = {
        schema_version: 1,
        batch_id: 'test-run-batch',
        firmware_version: 'simulator',
        uplink: { profile_id: 'soracom_air_jp', test_run_id: 'run-a' },
        records: [
          health(1, {
            ...counter(100, 100),
            attach_ms: 10,
            rsrp_dbm: -90,
            power: power(90, 100),
            gnss_assistance: assistance,
          }),
          health(2, {
            ...counter(120, 130),
            attach_ms: 30,
            rsrp_dbm: -80,
            power: power(89, 130),
            gnss_assistance: assistance,
          }),
          health(3, {
            power: {
              power_source: 'battery',
              charging_state: 'not_charging',
              pmic_sampling: {
                method: 'battery_trapezoidal_v1',
                window_ms: 5000,
                covered_ms: 4000,
                sample_count: 8,
                slow_sample_count: 6,
                estimated_current_ma: 10,
              },
            },
          }),
          health(4, counter(140, 150)),
          health(5, counter(10, 20)),
          health(6, counter(20, 40)),
          health(7, counter(1000, 2000), 'boot-b'),
          location(8, 'gnss', 'ok'),
          location(9, 'gnss', 'timeout'),
          location(10, 'wifi', 'ok'),
          {
            ...health(11, {
              test_run_id: 'run-b',
              cellular_profile_id: 'onomondo_trial',
              attach_ms: 50,
            }),
            test_run_id: undefined,
            cellular_profile_id: undefined,
          },
          { ...health(12, {}), test_run_id: undefined },
        ],
      };
      expect(
        (await request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', batch)).status,
      ).toBe(200);
      const path = `/api/devices/${device}/network/compare?test_run_ids=run-a,run-b`;
      const result = await request(path, 'owner-token');
      expect(result.status).toBe(200);
      const body = await result.json();
      expect(body.comparisons).toMatchObject([
        {
          test_run_id: 'run-a',
          profile_id: 'soracom_air_jp',
          upload_attempts: 1,
          health_records: 7,
          attach_ms_median: 20,
          attach_ms_p95: 30,
          attach_sample_count: 2,
          rsrp_min_dbm: -90,
          rsrp_max_dbm: -80,
          byte_delta_sum: 80,
          byte_delta_sample_count: 2,
          gnss_fix_rate: 0.5,
          gnss_fix_sample_count: 2,
          ttff_ms_median: 800,
          ttff_ms_p95: 800,
          ttff_sample_count: 1,
          battery_current_ma_avg: 115,
          pmic_estimated_current_ma_avg: 10,
          pmic_sampling_windows: 1,
          pmic_sampling_samples: 8,
          pmic_sampling_covered_ms: 4000,
          pmic_sampling_window_ms: 5000,
          pmic_slow_sample_count: 6,
          soc_start_pct: 90,
          soc_end_pct: 89,
          soc_delta_pct: -1,
          battery_discharge_seconds: 1,
          battery_discharge_windows: 1,
          pgps_fill_started_max: 1,
          pgps_inject_applied_max: 2,
          sim_usage_days: [
            {
              day_ms: utcDay,
              upload_bytes: 100,
              download_bytes: 200,
              state: 'complete',
              whole_day_in_window: false,
            },
          ],
        },
        {
          test_run_id: 'run-b',
          profile_id: 'onomondo_trial',
          upload_attempts: 0,
          health_records: 1,
          attach_ms_median: 50,
        },
      ]);
      expect(body.comparisons[0].battery_discharge_mah_estimate).toBeCloseTo(130 / 3600);
      const automatic = await request(
        `/api/devices/${device}/network/compare?auto=true`,
        'owner-token',
      );
      expect(automatic.status).toBe(200);
      expect(await automatic.json()).toMatchObject({
        comparison_mode: 'auto',
        auto_selection: { selected_modes: ['A-GNSS + P-GPS'], missing_modes: ['A-GNSS単独'] },
        comparisons: [
          {
            test_run_id: 'A-GNSS + P-GPS',
            pgps_cache_ready_observed: true,
            pgps_inject_applied_max: 2,
          },
        ],
      });
      const windows = [
        { label: 'First window', from_ms: time + 1000, to_ms: time + 11000 },
        { label: 'Second window', from_ms: time + 11000, to_ms: time + 13000 },
      ];
      const intervalPath = `/api/devices/${device}/network/compare?windows=${encodeURIComponent(JSON.stringify(windows))}`;
      const interval = await request(intervalPath, 'owner-token');
      expect(interval.status).toBe(200);
      expect(await interval.json()).toMatchObject({
        comparison_mode: 'windows',
        comparisons: [
          {
            test_run_id: 'First window',
            observation_from_ms: windows[0].from_ms,
            observation_to_ms: windows[0].to_ms,
            health_records: 7,
            ttff_sample_count: 1,
            ttff_ms_median: 800,
            sim_usage_days: [
              {
                day_ms: utcDay,
                upload_bytes: 100,
                download_bytes: 200,
                whole_day_in_window: false,
              },
            ],
          },
          {
            test_run_id: 'Second window',
            health_records: 2,
            ttff_sample_count: 0,
            pgps_enabled: null,
            sim_usage_days: [
              {
                day_ms: utcDay,
                upload_bytes: 100,
                download_bytes: 200,
                whole_day_in_window: false,
              },
            ],
          },
        ],
      });
      const days = [
        { label: 'Complete day', from_ms: utcDay, to_ms: utcDay + 86400000 },
        { label: 'Missing day', from_ms: utcDay + 86400000, to_ms: utcDay + 2 * 86400000 },
      ];
      const dayComparison = await request(
        `/api/devices/${device}/network/compare?windows=${encodeURIComponent(JSON.stringify(days))}`,
        'owner-token',
      );
      expect(dayComparison.status).toBe(200);
      expect(await dayComparison.json()).toMatchObject({
        comparisons: [
          { sim_usage_complete_day_count: 1, sim_usage_complete_day_bytes: 300 },
          {
            sim_usage_complete_day_count: 0,
            sim_usage_complete_day_bytes: null,
            sim_usage_days: [{ state: 'missing' }],
          },
        ],
      });
      expect((await request(intervalPath + '&sample_limit=1', 'owner-token')).status).toBe(422);
      expect(
        (await request(intervalPath + '&test_run_ids=run-a,run-b', 'owner-token')).status,
      ).toBe(422);
      expect((await request(path + '&sample_limit=1', 'owner-token')).status).toBe(422);
      expect(
        (
          await request(
            `/api/devices/${otherDevice}/network/compare?test_run_ids=run-a,run-b`,
            'owner-token',
          )
        ).status,
      ).toBe(404);
      const agnssOnly = { ...assistance, pgps_enabled: false, pgps: undefined };
      const automaticRecords = {
        schema_version: 1,
        batch_id: 'automatic-comparison',
        firmware_version: 'simulator',
        records: [
          ...[60, 660, 1260, 1860].map((index) => ({
            ...health(index, { gnss_assistance: agnssOnly }, 'boot-agnss'),
            test_run_id: undefined,
          })),
          ...[3600, 4200, 4800].map((index) => ({
            ...health(index, { gnss_assistance: assistance }, 'boot-pgps'),
            test_run_id: undefined,
          })),
          // A new boot with only one sample cannot replace an earlier eligible period.
          { ...health(6000, { gnss_assistance: assistance }, 'boot-new'), test_run_id: undefined },
          { ...location(700, 'gnss', 'ok'), boot_id: 'boot-agnss', test_run_id: undefined },
          { ...location(3900, 'gnss', 'ok'), boot_id: 'boot-pgps', test_run_id: undefined },
          { ...location(3910, 'gnss', 'ok'), boot_id: 'boot-unrelated', test_run_id: undefined },
        ],
      };
      expect(
        (await request(`/v1/devices/${device}/telemetry`, oldToken, 'POST', automaticRecords))
          .status,
      ).toBe(200);
      const both = await request(`/api/devices/${device}/network/compare?auto=true`, 'owner-token');
      expect(both.status).toBe(200);
      expect(await both.json()).toMatchObject({
        comparison_mode: 'auto',
        auto_selection: { selected_modes: ['A-GNSS単独', 'A-GNSS + P-GPS'], missing_modes: [] },
        comparisons: [
          {
            test_run_id: 'A-GNSS単独',
            observation_from_ms: time + 660000,
            observation_to_ms: time + 1860001,
            health_records: 3,
            pgps_enabled: false,
            ttff_sample_count: 1,
            ttff_ms_median: 70000,
          },
          {
            test_run_id: 'A-GNSS + P-GPS',
            observation_from_ms: time + 3600000,
            observation_to_ms: time + 4800001,
            health_records: 3,
            pgps_cache_ready_observed: true,
            ttff_sample_count: 1,
            ttff_ms_median: 390000,
          },
        ],
      });
      expect((await request(intervalPath + '&auto=true', 'owner-token')).status).toBe(422);
    } finally {
      sqlite.close();
    }
  });
});
