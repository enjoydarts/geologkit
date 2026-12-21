import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

const device = 'synthetic-device';
const config = {
  version: 1,
  mode: 'normal_moving',
  automatic_enabled: false,
  gps_interval_s: 30,
  env_interval_s: 60,
  upload_interval_s: 300,
  fallback_cooldown_s: 3600,
  daily_fallback_budget: 10,
  monthly_fallback_budget: 30,
  high_accuracy_until_ms: 0,
  applied_version: 1,
  applied_at_ms: Date.now(),
  ack_status: 'applied',
  ack_version: 1,
  ack_reason: null,
  adaptive_schedule_supported: true,
  adaptive_stationary_gps_interval_s: 600,
  adaptive_walking_gps_interval_s: 20,
  adaptive_cycling_gps_interval_s: 10,
  adaptive_vehicle_gps_interval_s: 5,
  adaptive_long_stationary_after_s: 1800,
};
const led = {
  version: 1,
  mode: 'standard',
  applied_version: 1,
  applied_mode: 'standard',
  applied_at_ms: Date.now(),
  ack_version: 1,
  ack_status: 'applied',
  ack_reason: null,
};
let configPolls = 0;
let ledPolls = 0;
let assistance;
let lastConfigPut;
const api = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  let body = '';
  for await (const chunk of req) body += chunk;
  res.setHeader('Content-Type', 'application/json');
  if (url.pathname === '/api/devices')
    return res.end(JSON.stringify({ devices: [{ id: device, name: 'Synthetic device' }] }));
  if (url.pathname.endsWith('/summary'))
    return res.end(
      JSON.stringify({
        id: device,
        name: 'Synthetic device',
        config: { ...config },
        health: { data: { battery_pct: 80, queue_pending: 1, gnss_assistance: assistance } },
      }),
    );
  if (url.pathname.endsWith('/capabilities')) return res.end('{}');
  if (url.pathname.endsWith('/identity')) return res.end('{}');
  if (url.pathname.endsWith('/config')) {
    if (req.method === 'PUT') {
      const data = JSON.parse(body);
      lastConfigPut = data;
      Object.assign(config, data);
      config.version++;
      config.mode = data.mode;
      config.applied_version = 1;
      config.ack_status = 'pending';
      config.ack_version = config.version;
      configPolls = 0;
      return res.end(JSON.stringify({ ...config }));
    }
    if (
      (config.ack_status === 'pending' || config.ack_version < config.version) &&
      ++configPolls === 1
    ) {
      // A delayed ACK for the previous version must not be attributed to this save.
      config.ack_status = 'failed';
      config.ack_reason = 'synthetic_rejection';
      config.ack_version = config.version - 1;
    } else if (config.ack_version < config.version && configPolls >= 2) {
      config.ack_status = 'applied';
      config.applied_version = config.version;
      config.ack_version = config.version;
      config.ack_reason = null;
    }
    return res.end(JSON.stringify({ ...config }));
  }
  if (url.pathname.endsWith('/led')) {
    if (req.method === 'PUT') {
      led.version++;
      led.mode = JSON.parse(body).mode;
      led.ack_status = 'pending';
      led.ack_version = led.version;
      ledPolls = 0;
      return res.end(JSON.stringify({ ...led }));
    }
    if (led.ack_status === 'pending' && ++ledPolls >= 2) {
      led.ack_status = 'applied';
      led.applied_version = led.version;
      led.applied_mode = led.mode;
      led.ack_version = led.version;
    }
    return res.end(JSON.stringify({ ...led }));
  }
  return res.end('{}');
});
api.listen(0, '127.0.0.1');
await once(api, 'listening');
const proc = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', 'dev', '--host', '127.0.0.1', '--port', '4191', '--strictPort'],
  {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      LOCAL_API_URL: `http://127.0.0.1:${api.address().port}`,
      LOCAL_OWNER_TOKEN: 'synthetic-token',
    },
    stdio: 'inherit',
  },
);
let browser;
try {
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch('http://127.0.0.1:4191/')).ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(ready, 'Vite starts');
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
  await page.addInitScript(() => {
    const native = window.setInterval;
    window.setInterval = (fn, ms, ...args) => native(fn, Math.min(ms, 40), ...args);
  });
  await page.goto(`http://127.0.0.1:4191/devices/${device}`);
  await page.getByRole('heading', { name: '端末情報' }).waitFor();
  await page.waitForLoadState('networkidle');
  assert.match(await page.locator('body').innerText(), /A-GNSS \/ P-GPS\s*未確認/);
  assert.match(await page.locator('body').innerText(), /設定バージョン\s*1 \/ 反映 1/);
  await page.getByLabel('徒歩（15〜30秒）').fill('25');
  await page.getByLabel('長時間静止と判定するまで（1800〜86400秒）').fill('3600');
  await page.getByLabel('動作モード').selectOption('eco_moving');
  await page.getByRole('button', { name: '設定を保存', exact: true }).click();
  await page.getByText('端末に反映されました。').first().waitFor({ timeout: 20000 });
  assert.match(await page.locator('body').innerText(), /設定バージョン\s*2 \/ 反映 2/);
  assert.ok(configPolls >= 2, 'config status was polled past the stale ACK');
  assert.equal(lastConfigPut.adaptive_walking_gps_interval_s, 25);
  assert.equal(lastConfigPut.adaptive_long_stationary_after_s, 3600);
  await page.getByLabel('動作モード').click();
  await page.getByRole('radio', { name: /Eco/ }).check();
  await page.getByRole('button', { name: 'LED設定を保存' }).click();
  await page
    .locator('form.led-options')
    .getByRole('status')
    .getByText('端末に反映されました。')
    .waitFor({ timeout: 3000 });
  assert.ok(ledPolls >= 2, 'LED status was polled');
  assert.match(await page.locator('body').innerText(), /設定中のモード\s*Eco/);
  assistance = {
    agnss_enabled: true,
    pgps_enabled: false,
    events: 3,
    read_errors: 0,
    queued: 3,
    queue_drops: 0,
    expiry_checks: 2,
    expiry_errors: 0,
    expiry_requests: 1,
    provider_started: 2,
    assistance_applied: 1,
    provider_uncertain: 1,
  };
  await page.reload();
  await page.getByText('A-GNSS有効 / P-GPS無効').waitFor();
  assert.match(
    await page.locator('body').innerText(),
    /A-GNSS要求開始 \/ 適用成功 \/ 結果不確定（起動後累計）\s*2 \/ 1 \/ 1/,
  );
  assistance = {
    ...assistance,
    agnss_enabled: false,
    events: 0,
    queued: 0,
    expiry_checks: 0,
    expiry_requests: 0,
    provider_started: 0,
    assistance_applied: 0,
    provider_uncertain: 0,
  };
  await page.reload();
  await page.getByText('A-GNSS無効 / P-GPS無効').waitFor();
  assert.equal(
    await page.getByText('A-GNSS要求開始 / 適用成功 / 結果不確定（起動後累計）').count(),
    0,
  );
  console.log('Synthetic device config and LED ACK polling passed');
} finally {
  await browser?.close();
  proc.kill('SIGTERM');
  api.close();
}
