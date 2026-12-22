import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

const current = new Date().toISOString().slice(0, 7);
const carriedDate = new Date(`${current}-01T00:00:00Z`);
carriedDate.setUTCMonth(carriedDate.getUTCMonth() - 1);
const carriedFrom = carriedDate.toISOString().slice(0, 7);
const now = Date.now();
const device = 'synthetic-logger';
const secondDevice = 'synthetic-logger-2';
let disabled = false;
let requestedMonths = [];
function fixture(month) {
  const first = Date.parse(`${month}-01T00:00:00Z`),
    next = new Date(first);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const day = (i, total, state = 'complete') => ({
    day: new Date(first + (i - 1) * 86400000).toISOString().slice(0, 10),
    state,
    upload_bytes: total === null ? null : Math.round((total * 2) / 3),
    download_bytes: total === null ? null : total - Math.round((total * 2) / 3),
    total_bytes: total,
    valid_fixes: total === null ? null : 100,
    bytes_per_fix: total === null ? null : total / 100,
    period_end: state === 'complete' ? first + i * 86400000 : null,
    missing: [],
  });
  const base = {
    line_key: 'line-a',
    display_name: '回線 A',
    status: 'ok',
    upload_bytes: 21000000,
    download_bytes: 10500000,
    total_bytes: 31500000,
    cap_bytes: 500000000,
    remaining_bytes: 468500000,
    overage_bytes: 0,
    usage_percent: 6.3,
    forecast_bytes: month === current ? 93000000 : null,
    reference_forecast_bytes: null,
    forecast_method: month === current ? 'remaining_time' : null,
    forecast_reference: false,
    forecast_cost_jpy: month === current ? 385 : null,
    forecast_overage_fee_jpy: month === current ? 0 : null,
    carried_from_month: month === current ? carriedFrom : null,
    basic_fee_jpy: 385,
    bytes_per_mb: 1000000,
    today: month === current ? day(11, 1500000, 'provisional') : null,
    valid_fixes: 1100,
    bytes_per_fix: 28636,
    last_attempt_at: now,
    last_success_at: now,
    statistics_through: now,
    freshness_seconds: 0,
    missing: [],
    daily: [
      ...Array.from({ length: 10 }, (_, i) => day(i + 1, 3000000)),
      day(11, 1500000, 'provisional'),
    ],
  };
  const partial = {
    ...base,
    line_key: 'line-b',
    display_name: '回線 B',
    status: 'partial',
    total_bytes: 0,
    upload_bytes: 0,
    download_bytes: 0,
    cap_bytes: null,
    remaining_bytes: null,
    overage_bytes: null,
    usage_percent: null,
    forecast_bytes: null,
    reference_forecast_bytes: month === current ? 72000000 : null,
    forecast_cost_jpy: null,
    forecast_overage_fee_jpy: null,
    carried_from_month: null,
    forecast_method: null,
    basic_fee_jpy: null,
    bytes_per_mb: null,
    valid_fixes: null,
    bytes_per_fix: null,
    today: null,
    missing: [
      { field: 'usage', reason: 'partial_usage' },
      { field: 'cap_bytes', reason: 'plan_or_unit_unverified' },
    ],
    daily: [day(1, 0), day(2, null, 'missing')],
  };
  return {
    device_id: device,
    month,
    period: { from: first, to: next.getTime() },
    status: disabled ? 'disabled' : 'partial',
    lines: disabled ? [] : [base, partial],
    missing: [],
  };
}
const api = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  res.setHeader('Content-Type', 'application/json');
  if (url.pathname === '/api/devices')
    return res.end(
      JSON.stringify({
        devices: [
          { id: device, name: 'Synthetic logger' },
          { id: secondDevice, name: 'Synthetic logger 2' },
        ],
      }),
    );
  if (url.pathname.endsWith('/sim-usage')) {
    const month = url.searchParams.get('month') ?? current;
    requestedMonths.push(month);
    return res.end(JSON.stringify(fixture(month)));
  }
  if (url.pathname.endsWith('/summary'))
    return res.end(
      JSON.stringify({
        id: url.pathname.split('/')[3],
        name:
          url.pathname.split('/')[3] === secondDevice ? 'Synthetic logger 2' : 'Synthetic logger',
        health: { data: { battery_pct: 98, cellular_profile_id: 'soracom_air_jp' } },
      }),
    );
  return res.end('{}');
});
api.listen(0, '127.0.0.1');
await once(api, 'listening');
const proc = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', 'dev', '--host', '127.0.0.1', '--port', '4189', '--strictPort'],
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
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      if ((await fetch('http://127.0.0.1:4189/')).ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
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
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const external = [];
  page.on('request', (req) => {
    if (req.url().includes('api.soracom.io')) external.push(req.url());
  });
  await page.goto(`http://127.0.0.1:4189/devices/${device}`);
  await page.getByRole('heading', { name: '端末情報' }).waitFor();
  assert.equal(
    await page.locator('section.sim-usage').count(),
    0,
    'SIM panel moved off device details',
  );
  await page.locator('main').getByRole('link', { name: 'SIM通信量' }).click();
  await page.waitForURL(/\/sim-usage\?device=synthetic-logger$/);
  const devices = await page.locator('#device-select option').allTextContents();
  assert.deepEqual(devices, ['Synthetic logger', 'Synthetic logger 2']);
  await page.waitForLoadState('networkidle');
  await Promise.all([
    page.waitForURL(/device=synthetic-logger-2/, { waitUntil: 'load' }),
    page.getByLabel('表示するデバイス').selectOption(secondDevice),
  ]);
  const panel = page.locator('section.sim-usage');
  await panel.getByRole('heading', { name: 'SIM通信量' }).waitFor();
  const body = await panel.innerText();
  const forecastPanel = panel.getByRole('region', { name: '月末予測' }).first();
  const normalForecast = await forecastPanel.innerText();
  assert.ok(body.includes(`契約設定を ${carriedFrom.replace('-', '年')}月から引き継いでいます。`));
  for (const value of ['93 MB', '予測使用率 18.6%', '¥385', '超過料 ¥0'])
    assert.ok(normalForecast.includes(value), `normal forecast contains ${value}`);
  assert.ok(normalForecast.includes('現在のペース'), 'complete data uses the normal forecast');
  const referenceForecast = await panel
    .locator('.usage-line')
    .nth(1)
    .locator('.forecast-panel')
    .innerText();
  assert.ok(referenceForecast.includes('68.66 MiB'), 'partial data shows a reference forecast');
  assert.ok(referenceForecast.includes('参考'), 'partial forecast is labeled as a reference');
  assert.ok(
    referenceForecast.includes('基本料の確認待ち'),
    'unknown fee configuration is explained',
  );
  for (const value of [
    '31.5 MB',
    '468.5 MB',
    '6.3%',
    '93 MB',
    '欠損',
    '暫定',
    '実測ゼロ',
    '毎朝9時',
  ])
    assert.ok(body.includes(value), `panel contains ${value}`);
  await panel.screenshot({ path: '/tmp/geologkit-soracom-desktop.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(
    await panel.evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
    'no mobile overflow in SIM panel',
  );
  await panel.screenshot({ path: '/tmp/geologkit-soracom-mobile.png' });
  await panel.getByRole('link', { name: '前月' }).click();
  await page.waitForURL(
    /sim_month=.*device=synthetic-logger-2|device=synthetic-logger-2.*sim_month=/,
  );
  assert.equal(new URL(page.url()).searchParams.get('device'), secondDevice);
  await panel.getByRole('heading', { name: 'SIM通信量' }).waitFor();
  assert.notEqual(requestedMonths.at(-1), current);
  assert.equal(await panel.locator('.forecast-panel').count(), 0, 'past months hide forecasts');
  disabled = true;
  await page.reload();
  await page.getByText('SIM通信量の同期は無効です。').waitFor();
  assert.equal(await panel.count(), 0);
  assert.equal(external.length, 0);
  console.log('SORACOM desktop/mobile, month navigation and disabled SSR verification passed');
} finally {
  await browser?.close();
  proc.kill('SIGTERM');
  api.close();
}
