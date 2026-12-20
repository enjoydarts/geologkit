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
const sparse = [0, 1, 2, 3, 4].map((n) => ({
  id: `sparse-${n}`,
  observed_at_ms: base + n * 60000,
  data:
    n === 2 || n === 4
      ? { method: 'gnss', status: 'no_fix' }
      : { method: 'gnss', status: 'ok', lat: 35.68 + n * 0.001, lon: 139.76 + n * 0.001 },
}));
const api = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/api/devices')
    return res.end(
      JSON.stringify({
        devices: [
          { id: 'synthetic-device', name: 'Synthetic city' },
          { id: 'synthetic-mountain', name: 'Synthetic mountain' },
          { id: 'synthetic-sparse', name: 'Synthetic sparse' },
        ],
      }),
    );
  if (req.url.includes('synthetic-sparse') && req.url.includes('/locations')) {
    const second = new URL(req.url, 'http://127.0.0.1').searchParams.has('cursor');
    return res.end(
      JSON.stringify({
        records: second ? sparse.slice(3) : sparse.slice(0, 3),
        next_cursor: second ? null : 'synthetic-next',
      }),
    );
  }
  const value = req.url.includes('/locations')
    ? req.url.includes('synthetic-sparse')
      ? sparse
      : req.url.includes('synthetic-mountain')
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
  await page.goto('http://127.0.0.1:4178/tracks/3d?device=synthetic-sparse&date=2026-12-20', {
    waitUntil: 'domcontentloaded',
  });
  await page.locator('.route-overlay').waitFor();
  await page.getByRole('button', { name: '全経路' }).click();
  await page.getByText('● 有効測位 3件 · 連続区間 1件').waitFor();
  assert.equal(
    await page
      .getByRole('combobox')
      .filter({ has: page.locator('option[value="track"]') })
      .inputValue(),
    'track',
  );
  await page
    .locator('.map-wrap .status')
    .filter({ hasText: /^3D地図 · / })
    .waitFor({ timeout: 45000 });
  assert.equal(
    await page
      .getByRole('combobox')
      .filter({ has: page.locator('option[value="ground"]') })
      .inputValue(),
    'ground',
  );
  const overlay = page.locator('.route-overlay');
  await page.waitForFunction(
    () => {
      const c = document.querySelector('.route-overlay');
      if (!c) return false;
      const pixels = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      return pixels.some((v, i) => i % 4 === 3 && v > 0);
    },
    {},
    { timeout: 10000 },
  );
  const hasColor = await overlay.evaluate((canvas) => {
    const ctx = canvas.getContext('2d');
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 0; i < pixels.length; i += 4)
      if (
        pixels[i + 3] > 0 &&
        (pixels[i] > pixels[i + 1] * 1.3 || pixels[i + 2] > pixels[i + 1] * 1.3)
      )
        return true;
    return false;
  });
  assert.ok(hasColor, 'foreground route overlay should contain visible colored pixels');
  await page.screenshot({ path: '/tmp/geologkit-3d-sparse-visible.png', fullPage: true });
  await page.getByRole('checkbox', { name: '軌跡を前面表示' }).uncheck();
  await page.waitForFunction(() => {
    const c = document.querySelector('.route-overlay');
    if (!c) return false;
    return !c
      .getContext('2d')
      .getImageData(0, 0, c.width, c.height)
      .data.some((v) => v > 0);
  });
  assert.equal(
    await overlay.evaluate((canvas) =>
      canvas
        .getContext('2d')
        .getImageData(0, 0, canvas.width, canvas.height)
        .data.some((v) => v > 0),
    ),
    false,
  );
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  api.close();
}
