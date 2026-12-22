import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

const intent = '22222222-2222-4222-8222-222222222222';
const requestId = '11111111-1111-4111-8111-111111111111';
let observed;
let expireNext = false;
const api = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (req.method === 'POST')
    observed = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks).toString(),
    };
  res.setHeader('content-type', 'application/json');
  if (req.method === 'GET' && req.url === '/api/devices')
    return res.end(JSON.stringify({ devices: [] }));
  if (req.method === 'GET')
    return res.end(
      JSON.stringify({
        intent,
        client_name: 'Synthetic MCP client',
        client_domain: 'client.example',
        redirect_host: '127.0.0.1',
        redirect_uri: 'http://127.0.0.1:4199/callback',
        loopback: true,
        scopes: ['geologkit:location'],
      }),
    );
  if (expireNext) {
    expireNext = false;
    res.statusCode = 400;
    return res.end(JSON.stringify({ code: 'expired_intent' }));
  }
  res.end(JSON.stringify({ redirect: 'http://127.0.0.1:4199/callback?code=synthetic' }));
});
api.listen(0, '127.0.0.1');
await once(api, 'listening');
const apiPort = api.address().port;
const callback = createServer((req, res) => {
  res.end('callback reached');
});
callback.listen(4199, '127.0.0.1');
await once(callback, 'listening');
const child = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', 'dev', '--host', '127.0.0.1', '--port', '4178', '--strictPort'],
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
      if ((await fetch('http://127.0.0.1:4178/')).ok) {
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
  await page.goto(
    `http://127.0.0.1:4178/mcp/authorize?request_id=${requestId}&name=Synthetic%20MCP&scope=geologkit%3Alocation`,
  );
  await page.waitForLoadState('networkidle');
  await page.getByText('Synthetic MCP client').waitFor();
  await page.getByRole('checkbox', { name: /正確な座標/ }).check();
  await page.getByRole('button', { name: '許可する' }).click();
  await page.waitForURL('http://127.0.0.1:4199/callback?code=synthetic');
  assert.deepEqual(JSON.parse(observed.body), { intent, allow: true, precise_location: true });
  assert.equal(observed.headers.authorization, 'Bearer synthetic-test-token');
  assert.equal(observed.headers['x-geologkit-origin'], 'http://127.0.0.1:4178');
  console.log('MCP consent browser flow passed');
  expireNext = true;
  await page.goto(`http://127.0.0.1:4178/mcp/authorize?request_id=${requestId}`);
  await page.waitForLoadState('networkidle');
  await page.getByRole('button', { name: '許可する' }).click();
  await page.getByRole('alert').filter({ hasText: '認可要求が期限切れ' }).waitFor();
  console.log('MCP consent expired intent feedback passed');
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  api.close();
  callback.close();
}
