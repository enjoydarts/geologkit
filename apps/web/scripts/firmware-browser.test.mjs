import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

const device = 'synthetic-fota-device';
const api = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  res.setHeader('content-type', 'application/json');
  if (url.pathname === '/api/devices')
    return res.end(JSON.stringify({ devices: [{ id: device, name: 'Synthetic FOTA device' }] }));
  if (url.pathname === '/api/firmware/releases')
    return res.end(
      JSON.stringify({
        enabled: false,
        gates: {
          rollout_enabled: false,
          independent_release_key_configured: false,
          artifact_storage_configured: true,
        },
        releases: [],
      }),
    );
  if (url.pathname === `/api/firmware/devices/${device}`)
    return res.end(
      JSON.stringify({
        device: {
          id: device,
          name: 'Synthetic FOTA device',
          firmware_version: '0.1.2',
          last_seen_ms: Date.now(),
        },
        offer: {
          release_id: 'a'.repeat(32),
          running_version: 0x00010002,
          activated_at_ms: Date.now() - 120000,
          revoked_at_ms: null,
          target_version: 0x00020003,
          sha256: 'b'.repeat(64),
          last_fetched_at_ms: Date.now() - 60000,
          expires_at_ms: Date.now() + 86400000,
        },
        audit: [
          {
            action: 'activated',
            created_at_ms: Date.now() - 120000,
            target_version: 0x00020003,
          },
        ],
      }),
    );
  res.statusCode = 404;
  res.end(JSON.stringify({ code: 'not_found' }));
});
api.listen(0, '127.0.0.1');
await once(api, 'listening');
const apiPort = api.address().port;
const child = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', 'dev', '--host', '127.0.0.1', '--port', '4177', '--strictPort'],
  {
    cwd: new URL('..', import.meta.url),
    stdio: 'inherit',
    env: {
      ...process.env,
      LOCAL_API_URL: `http://127.0.0.1:${apiPort}`,
      LOCAL_OWNER_TOKEN: 'synthetic-test-token',
    },
  },
);
let browser;
try {
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch('http://127.0.0.1:4177/')).ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!ready) throw Error('Vite did not start');
  browser = await chromium.launch({
    executablePath:
      process.env.GEOLOGKIT_CHROME ??
      (existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
        ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
        : '/usr/bin/google-chrome'),
    headless: true,
    args: ['--no-sandbox'],
  });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:4177/settings/firmware?device=${device}`);
  await page.getByText('Synthetic FOTA device の更新').waitFor();
  await page.getByText(/manifest応答を準備した時刻/).waitFor();
  await page.getByText(/受信・署名確認・更新適用・ロールバック結果は未確認/).waitFor();
  await page.getByText(/独立したリリース公開鍵: 未設定/).waitFor();
  assert.equal(await page.getByRole('button', { name: '配信を開始' }).count(), 0);
  assert.equal(await page.getByLabel('署名済みリリースJSON').count(), 0);
  assert.equal(await page.getByRole('button', { name: '配信オファーを取消' }).count(), 1);
  console.log('Disabled FOTA management browser flow passed');
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  api.close();
}
