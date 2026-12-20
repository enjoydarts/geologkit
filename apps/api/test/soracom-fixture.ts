import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

export const device = '00000000-0000-4000-8000-000000000701';
export const foreign = '00000000-0000-4000-8000-000000000702';
export const monthStart = Date.UTC(2026, 0, 1);
export const DAY = 86400000;
export function soracomFixture(migrate = true) {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = resolve(import.meta.dirname, '../migrations');
  for (const file of readdirSync(migrations).sort())
    if (migrate || !['0026', '0028', '0029', '0030'].some((prefix) => file.startsWith(prefix)))
      sqlite.exec(readFileSync(resolve(migrations, file), 'utf8'));
  sqlite.exec("INSERT INTO owners VALUES ('owner',0),('foreign-owner',0)");
  const addDevice = sqlite.prepare(
    'INSERT INTO devices(id,owner_id,name,token_hash,created_at_ms) VALUES(?,?,?,?,?)',
  );
  addDevice.run(device, 'owner', 'Logger', 'device-hash-1', 0);
  addDevice.run(foreign, 'foreign-owner', 'Other', 'device-hash-2', 0);
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: any[]) {
          const statement = sqlite.prepare(sql);
          const write = () => ({
            success: true,
            results: [],
            meta: { changes: Number(statement.run(...values).changes) },
          });
          const read = () => ({
            success: true,
            results: statement.all(...values),
            meta: { changes: 0 },
          });
          return {
            first: async () => statement.get(...values) ?? null,
            all: async () => read(),
            run: async () => write(),
            execute: () => (statement.columns().length ? read() : write()),
          };
        },
      };
    },
    async batch(statements: Array<{ execute(): unknown }>) {
      sqlite.exec('BEGIN');
      try {
        const result = statements.map((statement) => statement.execute());
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
  return {
    sqlite,
    db,
    applyMigration: () =>
      sqlite.exec(readFileSync(resolve(migrations, '0026_soracom_usage.sql'), 'utf8')),
  };
}
export function lineConfig(overrides: Record<string, unknown> = {}) {
  return {
    line_key: 'line-a',
    sim_id: 'synthetic-sim-a',
    binding_nonce: 'a'.repeat(64),
    display_name: 'SIM A',
    assignments: [{ device_id: device, from_ms: monthStart, to_ms: null }],
    plans: [
      {
        month: '2026-01',
        quota_mb: 500,
        bytes_per_mb: 1000000,
        basic_fee_jpy: 385,
        verified: true,
      },
    ],
    ...overrides,
  };
}
export function config(...lines: ReturnType<typeof lineConfig>[]) {
  return { SORACOM_USAGE_ENABLED: 'true', SORACOM_USAGE_CONFIG: JSON.stringify({ lines }) };
}
