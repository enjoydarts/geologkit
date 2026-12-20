#!/usr/bin/env node
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const [configPath, suppliedOwnerId] = process.argv.slice(2);
if (!configPath || process.argv.length > 4) {
  process.stderr.write('Usage: node scripts/create-passkey-setup.mjs <production-wrangler-config> [owner-id]\n');
  process.exit(2);
}
if (suppliedOwnerId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(suppliedOwnerId)) {
  process.stderr.write('Owner ID must be a UUID.\n');
  process.exit(2);
}
const code = randomBytes(32).toString('base64url');
const ownerId = suppliedOwnerId ?? randomUUID();
const secret = JSON.stringify({
  owner_id: ownerId,
  code_sha256: createHash('sha256').update(code).digest('hex'),
  expires_at_ms: Date.now() + 30 * 60 * 1000,
});
const result = spawnSync('pnpm', [
  '--filter', '@geologkit/api', 'exec', 'wrangler', 'secret', 'put',
  'PASSKEY_SETUP_CONFIG', '--config', resolve(configPath), '--env', 'production',
], { input: `${secret}\n`, encoding: 'utf8', stdio: ['pipe', 'ignore', 'pipe'] });
if (result.error || result.status !== 0) {
  process.stderr.write('Could not register the one-time setup secret. No setup code was issued.\n');
  process.exit(1);
}
process.stdout.write(`One-time first-passkey setup code (expires in 30 minutes):\n${code}\n`);
