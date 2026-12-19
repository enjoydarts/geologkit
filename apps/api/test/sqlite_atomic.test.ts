import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '..');
const migration = [
  '0001_initial.sql',
  '0003_fail_closed_collision.sql',
  '0004_operations.sql',
  '0006_ingest_receipts.sql',
].map((file) => readFileSync(resolve(root, 'migrations', file), 'utf8'));
const source = readFileSync(resolve(root, 'src/index.ts'), 'utf8');
const insertSql = source.match(/INSERT INTO telemetry_records\([^']+/)?.[0];

const runSqlite = (testCase: string) => {
  const script = `import sqlite3, json\nc=sqlite3.connect(':memory:')\nc.execute('PRAGMA foreign_keys=ON')\n${migration.map((sql) => `c.executescript(${JSON.stringify(sql)})`).join('\n')}\nc.execute("INSERT INTO owners VALUES('owner',0)")\nc.execute("INSERT INTO devices(id,owner_id,name,token_hash,revoked_at_ms,created_at_ms) VALUES('device','owner','test','hash',NULL,0)")\n${insertSql ? `sql=${JSON.stringify(insertSql)}` : "raise RuntimeError('API insert SQL missing')"}\ndef ins(rid,digest,payload):\n c.execute(sql+' ON CONFLICT(device_id,record_id) DO NOTHING',('device',rid,'health',1,2,'boot',0,'unknown',digest,payload,'receipt'))\n${testCase}`;
  return spawnSync('python3', ['-c', script], { encoding: 'utf8' });
};

describe('SQLite telemetry atomicity', () => {
  it('matches the insertion SQL used by the API', () => {
    expect(insertSql).toContain('INSERT INTO telemetry_records');
    expect(source).toContain('ON CONFLICT(device_id,record_id) DO NOTHING');
    expect(insertSql).toContain('digest,payload_json,ingest_receipt_id) VALUES');
  });
  it('treats a retry with the same digest as a duplicate', () => {
    const result = runSqlite(
      "ins('a','same','{}')\nc.commit()\nins('a','same','{}')\nc.commit()\nassert c.execute('select count(*) from telemetry_records').fetchone()[0] == 1\n",
    );
    expect(result.status, result.stderr).toBe(0);
  });
  it('rolls the entire transaction back when a later row collides', () => {
    const result = runSqlite(
      "ins('a','one','{}')\nc.commit()\ntry:\n c.execute('BEGIN')\n ins('b','new','{}')\n ins('a','different','{}')\n c.commit()\n raise AssertionError('collision did not abort')\nexcept sqlite3.IntegrityError as e:\n assert 'record_id_collision' in str(e)\n c.rollback()\nassert c.execute('select count(*) from telemetry_records').fetchone()[0] == 1\nassert c.execute(\"select digest from telemetry_records where record_id='a'\").fetchone()[0] == 'one'\n",
    );
    expect(result.status, result.stderr).toBe(0);
  });
  it('uses the time index for device, kind and time range queries', () => {
    const result = runSqlite(
      "plan=c.execute(\"EXPLAIN QUERY PLAN SELECT record_id FROM telemetry_records WHERE device_id='device' AND kind='health' AND observed_at_ms>=0 AND observed_at_ms<10 ORDER BY observed_at_ms,record_id\").fetchall()\nassert any('telemetry_by_time' in row[3] for row in plan), plan\n",
    );
    expect(result.status, result.stderr).toBe(0);
  });
});
