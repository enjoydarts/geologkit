import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { executeMcpTool, mcpToolOutputSchemas, mcpToolSchemas } from '../src/mcp-tools';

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
      'digest',
      JSON.stringify({ data }),
    );
  record(device, 'location', base, {
    status: 'ok',
    lat: 35,
    lon: 139,
    accuracy_m: 5,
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
  return { db, record };
}

describe('MCP data tools', () => {
  it('defines a schema and output contract for every read tool', () => {
    expect(Object.keys(mcpToolSchemas)).toHaveLength(12);
    expect(Object.keys(mcpToolOutputSchemas)).toEqual(Object.keys(mcpToolSchemas));
    expect(
      mcpToolSchemas.get_trip_summary.safeParse({
        device_id: device,
        from: '2026-01-01T00:00:00Z',
        to: '2026-01-01T00:00:00+09:00',
      }).success,
    ).toBe(false);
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

  it('limits raw history to seven days and returns ordered, bounded points', async () => {
    const { db } = fixture();
    const input = {
      device_id: device,
      from: new Date(base - 8 * 86400000).toISOString(),
      to: new Date(base + 120_000).toISOString(),
    };
    await expect(executeMcpTool(db, 'owner', 'get_location_history', input)).rejects.toThrow();
    const history = (await executeMcpTool(db, 'owner', 'get_location_history', {
      ...input,
      from: new Date(base - 86400000).toISOString(),
    })) as Record<string, any>;
    expect(mcpToolOutputSchemas.get_location_history.safeParse(history).success).toBe(true);
    expect(history.data).toHaveLength(2);
    expect(history.has_more).toBe(false);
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
});
