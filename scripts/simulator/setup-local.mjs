import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const statePath = 'scripts/simulator/.env.local';
const apiVars = 'apps/api/.dev.vars';
const webVars = 'apps/web/.env.local';
const state = existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, 'utf8'))
  : {
      deviceId: randomUUID(),
      deviceToken: randomBytes(32).toString('base64url'),
      ownerToken: randomBytes(32).toString('base64url'),
    };
const owner = 'local-owner';
if (!existsSync(statePath))
  writeFileSync(statePath, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
function writeVars(path, value) {
  if (existsSync(path)) {
    if (readFileSync(path, 'utf8') !== value)
      throw Error(
        `${path} already exists with other values. Preserve it or move it before local setup.`,
      );
  } else writeFileSync(path, value, { mode: 0o600, flag: 'wx' });
}
writeVars(
  apiVars,
  `LOCAL_MODE=true\nLOCAL_OWNER_ID=${owner}\nLOCAL_OWNER_TOKEN=${state.ownerToken}\n`,
);
writeVars(webVars, `LOCAL_API_URL=http://127.0.0.1:8787\nLOCAL_OWNER_TOKEN=${state.ownerToken}\n`);
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false' };
function wrangler(args) {
  const result = spawnSync('pnpm', ['--filter', '@geologkit/api', 'exec', 'wrangler', ...args], {
    env,
    stdio: 'inherit',
  });
  if (result.status !== 0) throw Error(`Local migration/provisioning failed: ${result.status}`);
}
wrangler(['d1', 'migrations', 'apply', 'DB', '--local']);
const tmp = mkdtempSync(join(tmpdir(), 'geologkit-local-'));
try {
  const file = join(tmp, 'seed.sql');
  const hash = createHash('sha256').update(state.deviceToken).digest('hex');
  writeFileSync(
    file,
    `INSERT OR IGNORE INTO owners(id,created_at_ms) VALUES ('${owner}',${Date.now()});\nINSERT OR IGNORE INTO devices(id,owner_id,name,token_hash,created_at_ms) VALUES ('${state.deviceId}','${owner}','Simulator (架空データ)','${hash}',${Date.now()});\n`,
  );
  wrangler(['d1', 'execute', 'DB', '--local', '--file', file]);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log('Local-only owner and synthetic device initialized.');
