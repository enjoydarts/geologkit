import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

const base = Date.parse('2026-12-20T03:00:00Z');
const records = [0, 1, 2, 3, 4, 5].map((n) => ({
  id: `synthetic-${n}`,
  observed_at_ms: base + n * 60000,
  data:
    n === 3
      ? { method: 'gnss', status: 'no_fix' }
      : {
          method: 'gnss',
          status: 'ok',
          lat: 35.68 + n * 0.001,
          lon: 139.76 + n * 0.001,
          altitude_m: 20 + n * 5,
          altitude_datum: 'ellipsoid',
          accuracy_m: 5,
          altitude_accuracy_m: 4,
        },
}));
const mountain = records.map((record, i) => ({
  ...record,
  data:
    record.data.status === 'ok'
      ? {
          ...record.data,
          lat: 35.3606 + i * 0.001,
          lon: 138.7274 + i * 0.001,
          altitude_m: 3600 + i * 5,
        }
      : record.data,
}));
const api = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/api/devices')
    return res.end(
      JSON.stringify({
        devices: [
          { id: 'synthetic-device', name: 'Synthetic city' },
          { id: 'synthetic-mountain', name: 'Synthetic mountain' },
        ],
      }),
    );
  const value = req.url.includes('/locations')
    ? req.url.includes('synthetic-mountain')
      ? mountain
      : records
    : req.url.includes('/environment')
      ? records.map((r, i) => ({
          observed_at_ms: r.observed_at_ms,
          data: { temperature_c: 18 + i },
        }))
      : records.map((r, i) => ({ observed_at_ms: r.observed_at_ms, data: { rsrp_dbm: -85 - i } }));
  res.end(JSON.stringify({ records: value, next_cursor: null }));
});
api.listen(0, '127.0.0.1');
await once(api, 'listening');
const apiPort = api.address().port;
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
      const r = await fetch('http://127.0.0.1:4178/');
      if (r.ok) {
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
    args: ['--no-sandbox', '--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader'],
  });
  const page = await browser.newPage();
  const liveTiles = { imagery: 0, dem: 0, plateau: 0, ion: 0 };
  page.on('request', (r) => {
    if (new URL(r.url()).hostname === 'api.cesium.com') liveTiles.ion++;
  });
  page.on('response', (r) => {
    if (!r.ok()) return;
    const url = r.url();
    if (url.includes('cyberjapandata.gsi.go.jp/xyz/std/')) liveTiles.imagery++;
    if (url.includes('cyberjapandata.gsi.go.jp/xyz/dem')) liveTiles.dem++;
    if (url.includes('assets.cms.plateau.reearth.io')) liveTiles.plateau++;
  });
  page.on('console', (m) => console.log('CONSOLE', m.type(), m.text()));
  page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
  page.on('requestfailed', (r) => console.log('REQUESTFAILED', r.url(), r.failure()?.errorText));
  await page.goto('http://127.0.0.1:4178/tracks/3d?device=synthetic-device&date=2026-12-20', {
    waitUntil: 'domcontentloaded',
    timeout: 90000,
  });
  try {
    await page.locator('.cesium-widget').waitFor({ timeout: 25000 });
    await page
      .locator('.map-wrap .status')
      .filter({ hasText: /^3D地図 · / })
      .waitFor({ timeout: 45000 });
  } catch (error) {
    console.log('BODY', (await page.locator('body').innerText()).slice(0, 4000));
    await page.screenshot({ path: '/tmp/geologkit-3d-error.png', fullPage: true });
    throw error;
  }
  assert.equal(await page.locator('.cesium-widget canvas').count(), 1);
  await page.getByRole('button', { name: '全経路' }).click();
  for (
    let attempt = 0;
    attempt < 20 && !(liveTiles.imagery && liveTiles.dem && liveTiles.plateau);
    attempt++
  )
    await page.waitForTimeout(500);
  await page.screenshot({ path: '/tmp/geologkit-3d-city.png', fullPage: true });
  assert.equal(liveTiles.ion, 0, '3D viewer should not contact Cesium ion');
  console.log('PUBLIC_TILE_RESPONSES', liveTiles);
  await page
    .getByRole('combobox')
    .filter({ has: page.locator('option[value="raw"]') })
    .selectOption('raw');
  await page.getByRole('button', { name: '再生' }).click();
  await page.waitForTimeout(1200);
  assert.ok(Number(await page.getByRole('slider', { name: '時刻カーソル' }).inputValue()) > 0);
  await page.getByRole('checkbox', { name: '地形' }).uncheck();
  await page.getByRole('checkbox', { name: '地形' }).check();
  await page.getByRole('checkbox', { name: '建物' }).uncheck();
  await page.waitForTimeout(500);
  await page.screenshot({ path: '/tmp/geologkit-3d.png', fullPage: true });
  console.log('TITLE', await page.title());
  console.log('BODY', (await page.locator('body').innerText()).slice(0, 4000));
  console.log(
    'CESIUM',
    await page.locator('.cesium-widget').count(),
    'CANVAS',
    await page.locator('canvas').count(),
  );
  console.log('BUTTONS', await page.getByRole('button').allTextContents());
  await page.goto('http://127.0.0.1:4178/tracks/3d?device=synthetic-mountain&date=2026-12-20', {
    waitUntil: 'domcontentloaded',
  });
  await page.locator('.cesium-widget').waitFor({ timeout: 25000 });
  await page
    .locator('.map-wrap .status')
    .filter({ hasText: /^3D地図 · / })
    .waitFor({ timeout: 45000 });
  await page
    .getByRole('combobox')
    .filter({ has: page.locator('option[value="comparison"]') })
    .selectOption('comparison');
  await page.waitForTimeout(4000);
  await page.screenshot({ path: '/tmp/geologkit-3d-mountain.png', fullPage: true });
  assert.equal(await page.locator('.cesium-widget canvas').count(), 1);
  console.log('MOUNTAIN_STATUS', await page.locator('.map-wrap .status').innerText());
  assert.equal(liveTiles.ion, 0);
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  api.close();
}
