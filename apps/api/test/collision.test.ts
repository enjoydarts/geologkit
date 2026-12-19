import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('telemetry collision protection', () => {
  it('installs a before-insert trigger that aborts mismatched digests', () => {
    const migration = readFileSync(
      resolve(import.meta.dirname, '../migrations/0003_fail_closed_collision.sql'),
      'utf8',
    );
    expect(migration).toContain('BEFORE INSERT ON telemetry_records');
    expect(migration).toContain('digest != NEW.digest');
    expect(migration).toContain("RAISE(ABORT, 'record_id_collision')");
  });
  it('uses D1 changes metadata to classify insert versus duplicate', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../src/index.ts'), 'utf8');
    expect(source).toContain('INSERT INTO telemetry_records');
    expect(source).toContain('results[i]?.meta?.changes');
  });
});
