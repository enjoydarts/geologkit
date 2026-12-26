import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { executeMcpTool, mcpToolOutputSchemas, mcpToolSchemas } from '../src/mcp-tools';
import { refreshLocationDays } from '../src/mcp-location-rollup';

const device = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const base = Date.UTC(2026, 0, 1, 12);

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = resolve(import.meta.dirname, '../migrations');
  for (const file of readdirSync(migrations).sort())
    sqlite.exec(readFileSync(resolve(migrations, file), 'utf8'));
  sqlite.exec("INSERT INTO owners VALUES ('owner',0),('other-owner',0)");
  const insertDevice = sqlite.prepare(
    'INSERT INTO devices(id,owner_id,name,token_hash,created_at_ms) VALUES(?,?,?,?,?)',
  );
  insertDevice.run(device, 'owner', 'test', 'hash', 0);
  insertDevice.run(other, 'other-owner', 'private', 'hash2', 0);
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          const statement = sqlite.prepare(sql);
          return {
            first: async () => statement.get(...values) ?? null,
            all: async () => ({ results: statement.all(...values) }),
            run: async () => ({ meta: { changes: statement.run(...values).changes } }),
          };
        },
      };
    },
  } as unknown as D1Database;
  const insert = sqlite.prepare(
    'INSERT INTO telemetry_records(device_id,record_id,kind,observed_at_ms,received_at_ms,boot_id,monotonic_ms,time_quality,digest,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?)',
  );
  const record = (id: string, kind: string, time: number, data: object, quality = 'gnss') =>
    insert.run(
      id,
      `${kind}-${time}`,
      kind,
      time,
      time + 2000,
      'boot',
      time,
      quality,
      'a'.repeat(64),
      JSON.stringify({ data }),
    );
  record(device, 'location', base, {
    status: 'ok',
    lat: 35,
    lon: 139,
    accuracy_m: 5,
    ttff_ms: 12345,
    altitude_m: 12,
    method: 'gnss',
    altitude_datum: 'orthometric',
  });
  record(device, 'location', base + 60_000, {
    status: 'ok',
    lat: 35.001,
    lon: 139.001,
    accuracy_m: 7,
    altitude_m: 18,
    method: 'gnss',
  });
  record(device, 'environment', base + 30_000, {
    status: 'ok',
    temperature_c: 21,
    humidity_pct: 40,
  });
  record(device, 'health', base + 90_000, {
    rsrp_dbm: -95,
    power: { soc_pct: 76, power_source: 'battery', charging_state: 'not_charging' },
  });
  return { db, record, sqlite };
}

describe('MCP data tools', () => {
  it('defines a schema and output contract for every read tool', () => {
    expect(Object.keys(mcpToolSchemas)).toHaveLength(21);
    expect(Object.keys(mcpToolOutputSchemas)).toEqual(Object.keys(mcpToolSchemas));
    expect(
      mcpToolSchemas.get_trip_summary.safeParse({
        device_id: device,
        from: '2026-01-01T00:00:00Z',
        to: '2026-01-01T00:00:00+09:00',
      }).success,
    ).toBe(false);
  });

  it('exposes bounded location and owner nRF Cloud usage through read-only schemas', async () => {
    const { db, sqlite } = fixture();
    const from = new Date(base - 60_000).toISOString();
    const to = new Date(base + 120_000).toISOString();
    const locationInput = { device_id: device, from, to };
    expect(mcpToolSchemas.get_location_usage.safeParse(locationInput).success).toBe(true);
    expect(
      mcpToolSchemas.get_location_usage.safeParse({
        ...locationInput,
        to: new Date(base + 32 * 86400000).toISOString(),
      }).success,
    ).toBe(false);
    const location = (await executeMcpTool(
      db,
      'owner',
      'get_location_usage',
      locationInput,
    )) as any;
    expect(mcpToolOutputSchemas.get_location_usage.safeParse(location).success).toBe(true);
    expect(location.methods).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: 'gnss', records: 2, successful: 2 })]),
    );
    expect(location.cloud).toMatchObject({
      groundfix: expect.objectContaining({ attempted: 0 }),
      agnss_pgnss: expect.objectContaining({ attempted: 0 }),
    });

    expect(mcpToolSchemas.get_nrf_cloud_usage.safeParse({}).success).toBe(true);
    const overview = (await executeMcpTool(db, 'owner', 'get_nrf_cloud_usage', {})) as any;
    expect(mcpToolOutputSchemas.get_nrf_cloud_usage.safeParse(overview).success).toBe(true);
    expect(overview).toMatchObject({
      status: { usage_known: false },
      estimate: { actual_usd: null },
      analytics: { cap_forecasts: [], spikes: [] },
      meters: expect.arrayContaining([expect.objectContaining({ success_rate_pct: null })]),
    });
    const dailyFrom = new Date(Math.floor(base / 86400000) * 86400000).toISOString();
    const dailyTo = new Date(Math.floor(base / 86400000) * 86400000 + 2 * 86400000).toISOString();
    const dailyInput = {
      from: dailyFrom,
      to: dailyTo,
      meter: 'wifi_cell_request',
      limit: 1,
    };
    const day = Math.floor(base / 86400000) * 86400000;
    sqlite
      .prepare(
        'INSERT INTO nrf_cloud_usage_daily(owner_id,day_ms,meter_key,attempted,succeeded,failed,uncertain,estimated_micro_usd) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run('owner', day, 'wifi_cell_request', 3, 2, 1, 0, 6000);
    sqlite
      .prepare(
        'INSERT INTO nrf_cloud_usage_daily(owner_id,day_ms,meter_key,attempted,succeeded,failed,uncertain,estimated_micro_usd) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run('owner', day + 86400000, 'wifi_cell_request', 1, 1, 0, 0, 2000);
    sqlite
      .prepare(
        'INSERT INTO nrf_cloud_usage_daily(owner_id,day_ms,meter_key,attempted,succeeded,failed,uncertain,estimated_micro_usd) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run('other-owner', day, 'wifi_cell_request', 99, 99, 0, 0, 198000);
    expect(mcpToolSchemas.get_nrf_cloud_daily_usage.safeParse(dailyInput).success).toBe(true);
    const daily = (await executeMcpTool(
      db,
      'owner',
      'get_nrf_cloud_daily_usage',
      dailyInput,
    )) as any;
    expect(mcpToolOutputSchemas.get_nrf_cloud_daily_usage.safeParse(daily).success).toBe(true);
    expect(daily).toMatchObject({
      ok: true,
      records: [
        {
          day_ms: day,
          meter_key: 'wifi_cell_request',
          attempted: 3,
          succeeded: 2,
          failed: 1,
          estimated_usd: 0.006,
        },
      ],
      next_cursor: expect.any(String),
    });
    const nextPage = (await executeMcpTool(db, 'owner', 'get_nrf_cloud_daily_usage', {
      ...dailyInput,
      cursor: daily.next_cursor,
    })) as any;
    expect(nextPage.records).toMatchObject([
      { day_ms: day + 86400000, meter_key: 'wifi_cell_request', attempted: 1, succeeded: 1 },
    ]);
    expect(nextPage.next_cursor).toBeNull();
    expect(
      mcpToolSchemas.get_nrf_cloud_daily_usage.safeParse({ ...dailyInput, meter: 'invalid' })
        .success,
    ).toBe(false);
  });

  it('returns a usable battery estimate and excludes transitions from state rates', async () => {
    const { db, record } = fixture();
    const end = Date.now() - 60000;
    for (let i = 0; i <= 7; i++) {
      record(device, 'health', end - (7 - i) * 3600000, {
        power: {
          soc_pct: 90 - i,
          soc_quality: 'estimated',
          power_source: 'battery',
          charging_state: 'not_charging',
          elapsed_battery_only_s: 3600,
          effective_mode: i < 4 ? 'walking' : 'stationary',
        },
      });
    }
    const result = mcpToolOutputSchemas.get_battery_estimate.parse(
      await executeMcpTool(db, 'owner', 'get_battery_estimate', { device_id: device }),
    );
    expect(result.estimate.remaining_hours).toBe(78);
    expect(result.estimate.movement_breakdown).toMatchObject([
      { state: 'moving', duration_s: 10800, discharge_pct_per_hour: 1 },
      { state: 'stationary', duration_s: 10800, discharge_pct_per_hour: 1 },
    ]);
    expect(result.estimate.window).not.toHaveProperty('boot_id');
  });

  it('reports unavailable runtime explicitly and rejects access to other devices', async () => {
    const { db } = fixture();
    const result = mcpToolOutputSchemas.get_battery_estimate.parse(
      await executeMcpTool(db, 'owner', 'get_battery_estimate', { device_id: device }),
    );
    expect(result.estimate).toMatchObject({ remaining_hours: null, quality: 'unavailable' });
    await expect(
      executeMcpTool(db, 'owner', 'get_battery_estimate', { device_id: other }),
    ).rejects.toThrow('device_unavailable');
  });

  it('keeps usage queries scoped to the authenticated owner', async () => {
    const { db } = fixture();
    await expect(
      executeMcpTool(db, 'owner', 'get_location_usage', {
        device_id: other,
        from: new Date(base - 1000).toISOString(),
        to: new Date(base + 1000).toISOString(),
      }),
    ).rejects.toThrow('device_unavailable');
    const own = (await executeMcpTool(db, 'owner', 'get_nrf_cloud_daily_usage', {
      from: new Date(base - 86400000).toISOString(),
      to: new Date(base + 86400000).toISOString(),
    })) as any;
    expect(own.ok).toBe(true);
  });

  it('hides precise coordinates from status while precise location returns datum as stored', async () => {
    const { db } = fixture();
    const status = (await executeMcpTool(db, 'owner', 'get_device_status', {
      device_id: device,
    })) as Record<string, any>;
    expect(mcpToolOutputSchemas.get_device_status.safeParse(status).success).toBe(true);
    expect(status.data).not.toHaveProperty('lat');
    expect(status.data).not.toHaveProperty('lon');
    const latest = (await executeMcpTool(db, 'owner', 'get_latest_location', {
      device_id: device,
    })) as Record<string, any>;
    expect(mcpToolOutputSchemas.get_latest_location.safeParse(latest).success).toBe(true);
    expect(latest.data).toMatchObject({ lat: 35.001, lon: 139.001, altitude_reference: 'unknown' });
  });

  it('checks device ownership and does not return foreign data', async () => {
    const { db } = fixture();
    await expect(
      executeMcpTool(db, 'owner', 'get_latest_location', { device_id: other }),
    ).rejects.toThrow('device_unavailable');
  });

  it('summarizes bounded diagnostics without precise coordinates or inferred restart reasons', async () => {
    const { db, record } = fixture();
    record(device, 'health', base + 120_000, {
      power: {
        soc_pct: 12,
        soc_quality: 'measured',
        power_source: 'battery',
        charging_state: 'not_charging',
        battery_current_ma: 6,
      },
      queue_pending: 2,
    });
    record(other, 'health', base + 120_000, { battery_pct: 1 });
    const input = {
      device_id: device,
      from: new Date(base - 1000).toISOString(),
      to: new Date(base + 180_000).toISOString(),
      limit: 1,
    };
    const result = await executeMcpTool(db, 'owner', 'get_device_diagnostics', input);
    expect(result).toMatchObject({
      samples: { health: { count: 1, truncated: true }, location: { count: 1, truncated: true } },
      gnss: { records: 1, successful_fixes: 1, ttff_samples: 0 },
      power: { battery_current_ma: { count: 1, average: 6 } },
      incidents: [{ kind: 'low_battery_observed', value: 12 }],
    });
    expect(JSON.stringify(result)).not.toContain('"lat"');
    expect(JSON.stringify(result)).not.toContain('"lon"');
    await expect(
      executeMcpTool(db, 'other-owner', 'get_device_diagnostics', input),
    ).rejects.toThrow('device_unavailable');
    expect(
      mcpToolSchemas.get_device_diagnostics.safeParse({
        ...input,
        from: new Date(base - 8 * 86400000).toISOString(),
      }).success,
    ).toBe(false);
  });

  it('compares existing run IDs through the shared comparison calculation', async () => {
    const { db, record } = fixture();
    record(device, 'location', base + 200_000, {
      test_run_id: 'run-a',
      status: 'ok',
      method: 'gnss',
      ttff_ms: 500,
      lat: 35,
      lon: 139,
    });
    record(device, 'location', base + 210_000, {
      test_run_id: 'run-b',
      status: 'timeout',
      method: 'gnss',
    });
    const result = await executeMcpTool(db, 'owner', 'compare_device_firmware_metrics', {
      device_id: device,
      run_ids: ['run-a', 'run-b', 'missing'],
    });
    expect(result).toMatchObject({
      matched_conditions_verified: false,
      missing_run_ids: ['missing'],
      comparisons: [
        { test_run_id: 'run-a', gnss_fix_rate: 1, ttff_ms_median: 500, ttff_sample_count: 1 },
        { test_run_id: 'run-b', gnss_fix_rate: 0, ttff_ms_median: null },
      ],
    });
    expect(JSON.stringify(result)).not.toContain('"lat"');
  });

  it('limits raw history to thirty days and returns ordered, bounded pages', async () => {
    const { db } = fixture();
    const input = {
      device_id: device,
      from: new Date(base - 30 * 86400000 - 120_000).toISOString(),
      to: new Date(base + 120_000).toISOString(),
    };
    await expect(executeMcpTool(db, 'owner', 'get_location_history', input)).rejects.toThrow(
      'range_exceeds_30_days',
    );
    const history = (await executeMcpTool(db, 'owner', 'get_location_history', {
      ...input,
      from: new Date(base - 30 * 86400000 + 120_000).toISOString(),
      to: new Date(base + 120_000).toISOString(),
      limit: 1,
    })) as Record<string, any>;
    expect(mcpToolOutputSchemas.get_location_history.safeParse(history).success).toBe(true);
    expect(history.data).toHaveLength(1);
    expect(history.data[0].ttff_ms).toBe(12345);
    expect(history.has_more).toBe(true);
    const next = (await executeMcpTool(db, 'owner', 'get_location_history', {
      ...input,
      from: new Date(base - 30 * 86400000 + 120_000).toISOString(),
      to: new Date(base + 120_000).toISOString(),
      limit: 1,
      cursor: history.next_cursor,
    })) as Record<string, any>;
    expect(next.data).toHaveLength(1);
    expect(next.data[0].ttff_ms).toBeNull();
    expect(next.has_more).toBe(false);
  });

  it('does not bridge failed fixes or long gaps when computing movement', async () => {
    const { db, record } = fixture();
    record(device, 'location', base + 120000, { status: 'no_fix', method: 'gnss' });
    record(device, 'location', base + 150000, {
      status: 'ok',
      method: 'gnss',
      lat: 35.0012,
      lon: 139.0012,
      accuracy_m: 3,
    });
    record(device, 'location', base + 7200000, {
      status: 'ok',
      method: 'gnss',
      lat: 35.002,
      lon: 139.002,
      accuracy_m: 3,
    });
    const result = (await executeMcpTool(db, 'owner', 'get_trip_summary', {
      device_id: device,
      from: new Date(base - 1000).toISOString(),
      to: new Date(base + 7300000).toISOString(),
    })) as any;
    expect(result.data.accepted_segments).toBeLessThanOrEqual(1);
    expect(result.data.moving_seconds).toBeLessThanOrEqual(120);
  });

  it('materializes large exact daily ranges and refreshes a late cross-day fix', async () => {
    const { db, record, sqlite } = fixture();
    const day = 86400000;
    const start = Date.UTC(2026, 1, 1);
    const position = (lon: number) => ({
      status: 'ok',
      method: 'gnss',
      lat: 35,
      lon,
      accuracy_m: 5,
      speed_mps: 1,
    });
    // Over 10,000 records, with a deliberate 60-second segment crossing midnight.
    sqlite.exec('BEGIN');
    for (let d = 0; d < 5; d++) {
      for (let i = 0; i < 2200; i++) {
        record(device, 'location', start + d * day + i * 30000, position(139 + (i % 2) * 0.0003));
      }
    }
    record(device, 'location', start + day - 30000, position(139.0003));
    sqlite.exec('COMMIT');
    const input = {
      device_id: device,
      from: new Date(start).toISOString(),
      to: new Date(start + 5 * day).toISOString(),
    };
    await expect(executeMcpTool(db, 'owner', 'get_trip_summary', input)).rejects.toThrow(
      'location_rollup_pending',
    );
    await refreshLocationDays(db, start + 6 * day);
    await refreshLocationDays(db, start + 6 * day);
    const quality = (await executeMcpTool(db, 'owner', 'get_data_quality', input)) as any;
    expect(quality.data).toMatchObject({
      location_records: 11001,
      valid_fixes: 11001,
      missing_fixes: 0,
      accuracy: { count: 11001, average_m: 5, max_m: 5 },
    });
    const trip = (await executeMcpTool(db, 'owner', 'get_trip_summary', input)) as any;
    expect(trip.data.accepted_segments).toBe(10996);
    const movement = (await executeMcpTool(db, 'owner', 'get_movement_statistics', {
      ...input,
      bucket: 'day',
    })) as any;
    expect(movement.data.reduce((sum: number, row: any) => sum + row.samples, 0)).toBe(
      trip.data.accepted_segments,
    );
    expect(movement.data.reduce((sum: number, row: any) => sum + row.distance_m, 0)).toBeCloseTo(
      trip.data.distance_m,
      7,
    );
    const second = {
      ...input,
      from: new Date(start + day).toISOString(),
      to: new Date(start + 2 * day).toISOString(),
    };
    const secondTrip = (await executeMcpTool(db, 'owner', 'get_trip_summary', second)) as any;
    expect(secondTrip.data.accepted_segments).toBe(2199); // excludes preceding day
    record(device, 'location', start + day - 15000, { status: 'no_fix', method: 'gnss' });
    const updated = (await executeMcpTool(db, 'owner', 'get_trip_summary', input)) as any;
    expect(updated.data.accepted_segments).toBe(trip.data.accepted_segments - 1);
    const partial = {
      ...input,
      from: new Date(start + day - 30000).toISOString(),
      to: new Date(start + day + 30001).toISOString(),
    };
    const partialQuality = (await executeMcpTool(db, 'owner', 'get_data_quality', partial)) as any;
    expect(partialQuality.data).toMatchObject({
      location_records: 4,
      valid_fixes: 3,
      missing_fixes: 1,
    });
    const partialTrip = (await executeMcpTool(db, 'owner', 'get_trip_summary', partial)) as any;
    expect(partialTrip.data.accepted_segments).toBe(1);
  });

  it('preserves a computed full-day summary after archival and rejects incomplete raw scans', async () => {
    const { db, record, sqlite } = fixture();
    const day = Date.UTC(2026, 0, 1);
    const input = {
      device_id: device,
      from: new Date(day).toISOString(),
      to: new Date(day + 86400000).toISOString(),
    };
    const before = (await executeMcpTool(db, 'owner', 'get_data_quality', input)) as any;
    expect(before.data.location_records).toBe(2);
    sqlite
      .prepare(
        `INSERT INTO archived_segments(id,owner_id,device_id,day_ms,generation,object_key,sha256,compressed_bytes,uncompressed_bytes,schema_version,record_count,range_start_ms,range_end_ms,input_fingerprint,created_at_ms,verified_at_ms) VALUES('archive','owner',?, ?,1,'archive-key',?,10,10,1,1,?,?, 'fingerprint',?,?)`,
      )
      .run(device, day, 'a'.repeat(64), base, base, base, base);
    sqlite
      .prepare("INSERT INTO archived_segment_records VALUES ('owner',?,?,?,'archive',?)")
      .run(device, `location-${base}`, 'a'.repeat(64), base);
    sqlite
      .prepare('DELETE FROM telemetry_records WHERE device_id=? AND record_id=?')
      .run(device, `location-${base}`);
    expect(((await executeMcpTool(db, 'owner', 'get_data_quality', input)) as any).data).toEqual(
      before.data,
    );
    await expect(
      executeMcpTool(db, 'owner', 'get_trip_summary', {
        ...input,
        from: new Date(base - 1000).toISOString(),
      }),
    ).rejects.toThrow('location_archive_restore_required');
    record(device, 'location', base + 30000, { status: 'no_fix', method: 'gnss' });
    await expect(executeMcpTool(db, 'owner', 'get_data_quality', input)).rejects.toThrow(
      'location_archive_restore_required',
    );
    sqlite
      .prepare("INSERT INTO archive_restore_allowlist VALUES ('owner',?,?, 'archive')")
      .run(device, `location-${base}`);
    record(device, 'location', base, {
      status: 'ok',
      method: 'gnss',
      accuracy_m: 5,
      lat: 35,
      lon: 139,
    });
    const restored = (await executeMcpTool(db, 'owner', 'get_data_quality', input)) as any;
    expect(restored.data).toMatchObject({ location_records: 3, valid_fixes: 2, missing_fixes: 1 });
  });

  it('uses telemetry rollups for environment output and marks unavailable terrain explicitly', async () => {
    const { db } = fixture();
    const env = (await executeMcpTool(db, 'owner', 'get_environment_summary', {
      device_id: device,
      from: new Date(base - 3600000).toISOString(),
      to: new Date(base + 3600000).toISOString(),
    })) as Record<string, any>;
    expect(mcpToolOutputSchemas.get_environment_summary.safeParse(env).success).toBe(true);
    expect(env.data.flatMap((b: any) => Object.keys(b.metrics))).toContain('temperature_c');
    const profile = (await executeMcpTool(db, 'owner', 'get_elevation_profile', {
      device_id: device,
      from: new Date(base - 3600000).toISOString(),
      to: new Date(base + 3600000).toISOString(),
    })) as Record<string, any>;
    expect(mcpToolOutputSchemas.get_elevation_profile.safeParse(profile).success).toBe(true);
    expect(profile.data.points[0].terrain_elevation_m).toBeNull();
    expect(profile.missing[0].field).toBe('terrain_elevation_m');
  });

  it('samples verified cached public terrain separately from measured altitude', async () => {
    const { db } = fixture();
    const z = 14,
      x = Math.floor(((139 + 180) / 360) * 2 ** z),
      y = Math.floor(((1 - Math.asinh(Math.tan((35 * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z);
    const elevations_cm = Array<number>(65 * 65).fill(1234);
    const tile = {
      schema_version: 1,
      source_uri: `https://cyberjapandata.gsi.go.jp/xyz/dem_png/${z}/${x}/${y}.png`,
      source_sha256: 'a'.repeat(64),
      fetched_at: '2026-12-20T00:00:00Z',
      z,
      x,
      y,
      size: 65,
      elevations_cm,
      datum: 'orthometric',
      data_sha256: createHash('sha256').update(JSON.stringify(elevations_cm)).digest('hex'),
    };
    const requests: string[] = [];
    const bucket = {
      get: async (key: string) => {
        requests.push(key);
        if (key !== `terrain/gsi/v1/dem10b/${z}/${x}/${y}.json`) return null;
        const bytes = new TextEncoder().encode(JSON.stringify(tile));
        return { size: bytes.byteLength, body: new Response(bytes).body };
      },
    } as unknown as R2Bucket;
    const input = {
      device_id: device,
      from: new Date(base - 1000).toISOString(),
      to: new Date(base + 120000).toISOString(),
    };
    const profile = (await executeMcpTool(
      db,
      'owner',
      'get_elevation_profile',
      input,
      bucket,
    )) as any;
    expect(profile.data.points[0]).toMatchObject({
      terrain_elevation_m: 12.34,
      altitude_m: 12,
      altitude_reference: 'orthometric',
    });
    expect(profile.data.terrain_source).toContain('DEM10B');
    expect(requests).toContain(`terrain/gsi/v1/dem10b/${z}/${x}/${y}.json`);
    tile.elevations_cm.fill(9999); // corrupt the source grid without updating its checked digest
    const corrupt = (await executeMcpTool(
      db,
      'owner',
      'get_elevation_profile',
      input,
      bucket,
    )) as any;
    expect(corrupt.data.points[0].terrain_elevation_m).toBeNull();
    expect(corrupt.data.terrain_source).toBeNull();
    expect(corrupt.missing).toContainEqual({
      field: 'terrain_elevation_m',
      reason: 'public_terrain_tile_not_cached_or_no_data',
    });
  });

  it('returns power and network aggregates with observed state counts', async () => {
    const { db } = fixture();
    const args = {
      device_id: device,
      from: new Date(base - 3600000).toISOString(),
      to: new Date(base + 3600000).toISOString(),
    };
    const power = (await executeMcpTool(db, 'owner', 'get_power_summary', args)) as Record<
      string,
      any
    >;
    expect(mcpToolOutputSchemas.get_power_summary.safeParse(power).success).toBe(true);
    expect(power.state_counts).toMatchObject({
      'charging_state:not_charging': 1,
      'power_source:battery': 1,
    });
    const network = (await executeMcpTool(db, 'owner', 'get_network_quality', args)) as Record<
      string,
      any
    >;
    expect(mcpToolOutputSchemas.get_network_quality.safeParse(network).success).toBe(true);
    expect(network.missing).toContainEqual({
      field: 'transmission_success_rate',
      reason: 'successful and failed upload totals are not both stored',
    });
  });
  it('returns adaptive PMIC windows separately from legacy power aggregates', async () => {
    const { db, record } = fixture();
    record(device, 'health', base + 120_000, {
      power: {
        power_source: 'battery',
        charging_state: 'not_charging',
        pmic_sampling: {
          method: 'battery_trapezoidal_v1',
          window_ms: 300000,
          covered_ms: 240000,
          sample_count: 48,
          slow_sample_count: 20,
          estimated_current_ma: 9.5,
        },
      },
    });
    const power = (await executeMcpTool(db, 'owner', 'get_power_summary', {
      device_id: device,
      from: new Date(base).toISOString(),
      to: new Date(base + 3600000).toISOString(),
    })) as Record<string, any>;
    expect(mcpToolOutputSchemas.get_power_summary.safeParse(power).success).toBe(true);
    expect(power.pmic_sampling).toEqual([
      {
        bucket_start: new Date(base).toISOString(),
        windows: 1,
        samples: 48,
        covered_ms: 240000,
        window_ms: 300000,
        estimated_current_ma: 9.5,
        truncated: false,
      },
    ]);
    expect(power.pmic_sampling_assignment).toBe('health_record_observation_time');
  });
});
