import { describe, expect, it } from 'vitest';
import app from '../src/index';
import { executeMcpTool, mcpToolOutputSchemas } from '../src/mcp-tools';
import {
  getSimUsage,
  monthBounds,
  parseSoracomConfig,
  registerSoracomLines,
} from '../src/soracom-usage';
import {
  config,
  DAY,
  device,
  foreign,
  lineConfig,
  monthStart,
  soracomFixture,
} from './soracom-fixture';

async function registered(...lines: ReturnType<typeof lineConfig>[]) {
  const fixture = soracomFixture();
  const env = config(...(lines.length ? lines : [lineConfig()]));
  await registerSoracomLines(fixture.db, parseSoracomConfig(env).lines);
  return { ...fixture, env };
}
function addDaily(
  sqlite: ReturnType<typeof soracomFixture>['sqlite'],
  line: string,
  day: number,
  up: number | null,
  down: number | null,
  end: number | null,
  state = 'complete',
  now = day + DAY + 1000,
) {
  sqlite
    .prepare('INSERT INTO soracom_usage_daily VALUES(?,?,?,?,?,?,?)')
    .run(line, day, up, down, now, end, state);
}
function setSync(sqlite: ReturnType<typeof soracomFixture>['sqlite'], line: string, now: number) {
  sqlite
    .prepare(
      'INSERT INTO soracom_sync_state(line_key,last_attempt_ms,last_success_ms) VALUES(?,?,?) ON CONFLICT(line_key) DO UPDATE SET last_attempt_ms=excluded.last_attempt_ms,last_success_ms=excluded.last_success_ms',
    )
    .run(line, now, now);
}
function addLocation(
  sqlite: ReturnType<typeof soracomFixture>['sqlite'],
  id: string,
  time: number,
  data: object,
) {
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO telemetry_records(device_id,record_id,kind,observed_at_ms,received_at_ms,boot_id,monotonic_ms,time_quality,digest,payload_json) VALUES(?,?,'location',?,?, 'boot',?,'gnss',?,?)",
    )
    .run(device, id, time, time + 1000, time, 'a'.repeat(64), JSON.stringify({ data }));
}
const valid = { status: 'ok', method: 'gnss', lat: 35, lon: 139, accuracy_m: 5 };

describe('SORACOM usage shared D1 service', () => {
  it('uses UTC billing month at the Japanese 09:00 cutoff and leap years', () => {
    expect(monthBounds(undefined, Date.parse('2026-02-01T08:59:59+09:00')).month).toBe('2026-01');
    expect(monthBounds(undefined, Date.parse('2026-02-01T09:00:00+09:00')).month).toBe('2026-02');
    const feb = monthBounds('2028-02');
    expect(feb.to - feb.from).toBe(29 * DAY);
  });
  it('carries an explicitly verified plan into active UTC months without overwriting explicit plans', async () => {
    const { db, sqlite } = soracomFixture();
    const carry = lineConfig({
      plans: [
        {
          month: '2026-01',
          quota_mb: 500,
          bytes_per_mb: 1000000,
          basic_fee_jpy: 385,
          overage_unit_mb: 500,
          overage_unit_fee_jpy: 110,
          verified: true,
          carry_forward: true,
        },
      ],
    });
    const lines = parseSoracomConfig(config(carry)).lines;
    await registerSoracomLines(db, lines, Date.parse('2026-02-01T08:59:59+09:00'));
    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM soracom_line_plans WHERE month='2026-02'").get(),
    ).toMatchObject({ n: 0 });
    await registerSoracomLines(db, lines, Date.parse('2026-02-01T00:00:00Z'));
    await registerSoracomLines(db, lines, Date.parse('2026-02-01T01:00:00Z'));
    expect(
      sqlite
        .prepare(
          "SELECT month,carried_from_month,carry_forward FROM soracom_line_plans WHERE month='2026-02'",
        )
        .get(),
    ).toMatchObject({
      month: '2026-02',
      carried_from_month: '2026-01',
      carry_forward: 1,
    });
    expect(
      (
        await getSimUsage(
          db,
          'owner',
          device,
          '2026-02',
          false,
          config(carry),
          Date.parse('2026-02-01T01:00:00Z'),
        )
      ).lines[0],
    ).toMatchObject({ carried_from_month: '2026-01', basic_fee_jpy: 385, cap_bytes: 500000000 });
    await registerSoracomLines(db, lines, Date.parse('2026-03-01T00:00:00Z'));
    expect(
      sqlite
        .prepare("SELECT carried_from_month FROM soracom_line_plans WHERE month='2026-03'")
        .get(),
    ).toMatchObject({
      carried_from_month: '2026-01',
    });
    const explicit = lineConfig({
      plans: [
        ...carry.plans,
        {
          month: '2026-04',
          quota_mb: 1000,
          bytes_per_mb: 1000000,
          basic_fee_jpy: 500,
          verified: true,
          carry_forward: true,
        },
      ],
    });
    await registerSoracomLines(
      db,
      parseSoracomConfig(config(explicit)).lines,
      Date.parse('2026-04-03T00:00:00Z'),
    );
    expect(
      sqlite
        .prepare("SELECT quota_mb,carried_from_month FROM soracom_line_plans WHERE month='2026-04'")
        .get(),
    ).toMatchObject({ quota_mb: 1000, carried_from_month: null });
    const stopped = lineConfig({
      plans: [{ ...carry.plans[0]!, month: '2026-05', carry_forward: false }],
    });
    await registerSoracomLines(
      db,
      parseSoracomConfig(config(stopped)).lines,
      Date.parse('2026-05-01T00:00:00Z'),
    );
    await registerSoracomLines(
      db,
      parseSoracomConfig(config(stopped)).lines,
      Date.parse('2026-06-01T00:00:00Z'),
    );
    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM soracom_line_plans WHERE month='2026-06'").get(),
    ).toMatchObject({ n: 0 });
  });
  it('does not inherit from a removed, unverified, or ended plan', async () => {
    const { db, sqlite } = soracomFixture();
    const plan = { ...lineConfig().plans[0]!, carry_forward: true };
    const rollover = Date.parse('2026-02-01T00:00:00Z');
    const valid = config(lineConfig({ plans: [plan] }));
    await registerSoracomLines(db, parseSoracomConfig(valid).lines, monthStart);
    await registerSoracomLines(
      db,
      parseSoracomConfig(config(lineConfig({ plans: [] }))).lines,
      rollover,
    );
    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM soracom_line_plans WHERE month='2026-02'").get(),
    ).toMatchObject({ n: 0 });
    expect(
      parseSoracomConfig(config(lineConfig({ plans: [{ ...plan, verified: false }] }))).error,
    ).toBe('invalid_configuration');
    await registerSoracomLines(
      db,
      parseSoracomConfig(
        config(
          lineConfig({
            plans: [plan],
            assignments: [{ device_id: device, from_ms: monthStart, to_ms: rollover }],
          }),
        ),
      ).lines,
      rollover,
    );
    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM soracom_line_plans WHERE month='2026-02'").get(),
    ).toMatchObject({ n: 0 });
  });
  it('rejects duplicate SIM keys and overlapping assignments, while disabled ignores invalid secrets', () => {
    expect(
      parseSoracomConfig({ SORACOM_USAGE_ENABLED: 'false', SORACOM_USAGE_CONFIG: 'bad' }).enabled,
    ).toBe(false);
    expect(parseSoracomConfig(config(lineConfig())).lines).toHaveLength(1);
    expect(parseSoracomConfig(config(lineConfig(), lineConfig({ line_key: 'line-b' }))).error).toBe(
      'invalid_configuration',
    );
    expect(
      parseSoracomConfig(
        config(lineConfig(), lineConfig({ line_key: 'line-b', sim_id: 'synthetic-sim-b' })),
      ).error,
    ).toBe('invalid_configuration');
    expect(parseSoracomConfig(config(lineConfig({ display_name: 'synthetic-sim-a' }))).error).toBe(
      'invalid_configuration',
    );
  });
  it('migrates existing telemetry without changing raw observations', () => {
    const { sqlite, applyMigration } = soracomFixture(false);
    addLocation(sqlite, 'existing', monthStart, valid);
    applyMigration();
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM telemetry_records').get()).toMatchObject({
      n: 1,
    });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM soracom_usage_daily').get()).toMatchObject({
      n: 0,
    });
  });
  it('returns verified quota and 93MB prediction with exact cutoff and partial-day reference', async () => {
    const { db, sqlite, env } = await registered();
    const now = monthStart + 10.5 * DAY;
    for (let i = 0; i < 10; i++)
      addDaily(
        sqlite,
        'line-a',
        monthStart + i * DAY,
        2000000,
        1000000,
        monthStart + (i + 1) * DAY,
      );
    addDaily(sqlite, 'line-a', monthStart + 10 * DAY, 1000000, 500000, now, 'provisional', now);
    setSync(sqlite, 'line-a', now);
    const usage = await getSimUsage(db, 'owner', device, '2026-01', true, env, now);
    expect(usage.lines[0]).toMatchObject({
      status: 'ok',
      total_bytes: 31500000,
      remaining_bytes: 468500000,
      usage_percent: 6.3,
      forecast_bytes: 93000000,
      forecast_method: 'remaining_time',
      basic_fee_jpy: 385,
      forecast_cost_jpy: 385,
      forecast_overage_fee_jpy: 0,
      today: { total_bytes: 1500000, state: 'provisional' },
    });
    expect(usage.lines[0]!.daily).toHaveLength(11);
    expect(JSON.stringify(usage)).not.toContain('synthetic-sim-a');
    sqlite
      .prepare('UPDATE soracom_usage_daily SET period_end_ms=NULL WHERE day_ms=?')
      .run(monthStart + 10 * DAY);
    expect(
      (await getSimUsage(db, 'owner', device, '2026-01', false, env, now)).lines[0],
    ).toMatchObject({
      forecast_bytes: 93000000,
      forecast_method: 'calendar_average',
      statistics_through: null,
    });
  });
  it('uses explicitly configured verified overage pricing for monthly reference costs', async () => {
    const plan = {
      ...lineConfig().plans[0]!,
      quota_mb: 50,
      overage_unit_mb: 10,
      overage_unit_fee_jpy: 110,
    };
    const { db, sqlite, env } = await registered(lineConfig({ plans: [plan] }));
    const now = monthStart + 10.5 * DAY;
    addDaily(sqlite, 'line-a', monthStart + 9 * DAY, 3000000, 0, monthStart + 10 * DAY);
    addDaily(sqlite, 'line-a', monthStart + 10 * DAY, 1500000, 0, null, 'provisional', now);
    setSync(sqlite, 'line-a', now);
    const result = await getSimUsage(db, 'owner', device, '2026-01', true, env, now);
    expect(result.lines[0]).toMatchObject({
      status: 'partial',
      forecast_bytes: null,
      reference_forecast_bytes: 66000000,
      forecast_overage_fee_jpy: 220,
      forecast_cost_jpy: 605,
    });
    expect(
      parseSoracomConfig(config(lineConfig({ plans: [{ ...plan, overage_unit_fee_jpy: null }] })))
        .error,
    ).toBe('invalid_configuration');
  });
  it('counts only deduplicated valid GNSS records in the same assigned period', async () => {
    const { db, sqlite, env } = await registered();
    const now = monthStart + DAY;
    addDaily(sqlite, 'line-a', monthStart, 240000, 60000, now);
    setSync(sqlite, 'line-a', now);
    for (let i = 0; i < 100; i++) addLocation(sqlite, `fix-${i}`, monthStart + i * 1000, valid);
    for (let i = 0; i < 5; i++) addLocation(sqlite, `fix-${i}`, monthStart + i * 1000, valid);
    addLocation(sqlite, 'wifi', monthStart + 100001, { ...valid, method: 'wifi' });
    addLocation(sqlite, 'bad', monthStart + 100002, { status: 'no_fix', method: 'gnss' });
    const data = await getSimUsage(db, 'owner', device, '2026-01', true, env, now);
    expect(data.lines[0]).toMatchObject({
      valid_fixes: 100,
      bytes_per_fix: 3000,
      daily: [{ valid_fixes: 100, bytes_per_fix: 3000 }],
    });
    const other = await getSimUsage(db, 'foreign-owner', device, '2026-01', true, env, now);
    expect(other.status).toBe('device_unavailable');
    expect(other.lines).toEqual([]);
  });
  it('keeps separate SIM allowances and immutable assignment history on midmonth exchange', async () => {
    const { db, sqlite } = await registered();
    const swap = monthStart + 10.5 * DAY;
    await expect(
      registerSoracomLines(
        db,
        parseSoracomConfig(config(lineConfig({ sim_id: 'synthetic-changed-sim' }))).lines,
      ),
    ).rejects.toThrow('invalid_configuration');
    const old = lineConfig({
        assignments: [{ device_id: device, from_ms: monthStart, to_ms: swap }],
      }),
      next = lineConfig({
        line_key: 'line-b',
        sim_id: 'synthetic-sim-b',
        display_name: 'SIM B',
        assignments: [{ device_id: device, from_ms: swap, to_ms: null }],
      });
    const env = config(next, old);
    await registerSoracomLines(db, parseSoracomConfig(env).lines);
    addDaily(sqlite, 'line-a', monthStart, 100, 200, monthStart + DAY);
    addDaily(sqlite, 'line-b', monthStart + 10 * DAY, 300, 400, monthStart + 11 * DAY);
    const now = monthStart + 12 * DAY;
    setSync(sqlite, 'line-a', now);
    setSync(sqlite, 'line-b', now);
    const data = await getSimUsage(db, 'owner', device, '2026-01', true, env, now);
    expect(data.lines.map((line) => [line.line_key, line.total_bytes, line.cap_bytes])).toEqual([
      ['line-a', 300, 500000000],
      ['line-b', 700, 500000000],
    ]);
    expect(data.lines[1]?.daily?.[10]?.valid_fixes).toBeNull();
    expect(data.lines[0]?.forecast_bytes).toBeNull();
    await expect(
      registerSoracomLines(
        db,
        parseSoracomConfig(
          config(
            lineConfig({ assignments: [{ device_id: foreign, from_ms: monthStart, to_ms: null }] }),
          ),
        ).lines,
      ),
    ).rejects.toThrow();
  });
  it('exposes only bytes for unverified plan and withholds forecast for missing or stale coverage', async () => {
    const { db, sqlite, env } = await registered(
      lineConfig({
        plans: [
          {
            month: '2026-01',
            quota_mb: 500,
            bytes_per_mb: null,
            basic_fee_jpy: 385,
            verified: false,
          },
        ],
      }),
    );
    const now = monthStart + 2 * DAY;
    addDaily(sqlite, 'line-a', monthStart, 100, 200, monthStart + DAY);
    setSync(sqlite, 'line-a', now - 7200001);
    expect(
      (await getSimUsage(db, 'owner', device, '2026-01', true, env, now)).lines[0],
    ).toMatchObject({
      total_bytes: 300,
      cap_bytes: null,
      usage_percent: null,
      forecast_bytes: null,
      basic_fee_jpy: null,
      status: 'delayed',
      daily: [{ state: 'complete' }, { state: 'missing', total_bytes: null }],
    });
  });
  it('shares the API and MCP response and blocks unauthorized device tokens', async () => {
    const { db, sqlite, env } = await registered();
    const date = new Date();
    const current = monthBounds(undefined, date.getTime());
    const enabled = config(
      lineConfig({
        assignments: [{ device_id: device, from_ms: monthStart, to_ms: null }],
        plans: [
          {
            month: current.month,
            quota_mb: 500,
            bytes_per_mb: 1000000,
            basic_fee_jpy: 385,
            verified: true,
          },
        ],
      }),
    );
    await registerSoracomLines(db, parseSoracomConfig(enabled).lines);
    const day = current.from;
    addDaily(sqlite, 'line-a', day, 100, 200, day + DAY);
    setSync(sqlite, 'line-a', Date.now());
    const bindings = {
      DB: db,
      LOCAL_MODE: 'true',
      LOCAL_OWNER_ID: 'owner',
      LOCAL_OWNER_TOKEN: 'owner-test-token',
      ...env,
      ...enabled,
    };
    const url = `/api/devices/${device}/sim-usage?month=${current.month}&include_daily=true`;
    const response = await app.request(
      url,
      { headers: { Authorization: 'Bearer owner-test-token' } },
      bindings as any,
    );
    expect(response.status).toBe(200);
    const http = (await response.json()) as any;
    const mcp = (await executeMcpTool(
      db,
      'owner',
      'get_sim_usage',
      { device_id: device, month: current.month, include_daily: true },
      undefined,
      bindings,
    )) as any;
    expect(mcpToolOutputSchemas.get_sim_usage.safeParse(mcp).success).toBe(true);
    expect(http.lines[0].total_bytes).toBe(mcp.lines[0].total_bytes);
    expect(http.lines[0].daily).toEqual(mcp.lines[0].daily);
    expect(
      (
        await app.request(
          url,
          { headers: { Authorization: 'Bearer device-hash-1' } },
          bindings as any,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request(
          `/api/devices/${foreign}/sim-usage`,
          { headers: { Authorization: 'Bearer owner-test-token' } },
          bindings as any,
        )
      ).status,
    ).toBe(404);
    await expect(
      executeMcpTool(db, 'owner', 'get_sim_usage', { device_id: foreign }, undefined, bindings),
    ).rejects.toThrow('device_unavailable');
  });
});
