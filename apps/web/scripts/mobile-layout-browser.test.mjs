import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import { makeMotionBatch } from '../../../scripts/simulator/motion-fixture.mjs';

// Synthetic data tests intrinsic widths without accessing personal or live device records.
const now = Date.now();
const date = new Date(now + 9 * 3600000).toISOString().slice(0, 10);
const day = Date.parse(`${date}T00:00:00Z`);
const device = {
  id: '01234567-89ab-4cde-8123-456789abcdef',
  name: 'テスト用の長い端末名・GeoLogKit-Mobile-Tracker-Long-Display-Name',
  firmware_version: '0.1.22',
  last_seen_ms: now,
};
const record = (kind, index, data) => ({
  id: `synthetic-${kind}-${index}`,
  kind,
  boot_id: 'synthetic-boot',
  observed_at_ms: now - (5 - index) * 60000,
  received_at_ms: now - (5 - index) * 60000 + 1000,
  monotonic_ms: index * 60000,
  time_quality: 'gnss',
  data,
});
const locations = Array.from({ length: 6 }, (_, i) =>
  record(
    'location',
    i,
    i === 2
      ? { method: 'gnss', status: 'no_fix' }
      : {
          method: 'gnss',
          status: 'ok',
          lat: 35.68 + i * 0.001,
          lon: 139.76 + i * 0.001,
          accuracy_m: 5.2,
          speed_mps: 2.3,
          altitude_m: 40 + i,
          altitude_datum: 'ellipsoid',
        },
  ),
);
const environment = Array.from({ length: 6 }, (_, i) =>
  record('environment', i, {
    status: 'ok',
    temperature_c: 22.2 + i,
    humidity_pct: 51.2 + i,
    pressure_hpa: 1013.2 + i,
  }),
);
const health = Array.from({ length: 6 }, (_, i) =>
  record('health', i, {
    battery_pct: 98 - i,
    battery_mv: 4100,
    charging: false,
    queue_pending: 12,
    cellular_profile_id: 'soracom_air_jp',
    serving_plmn: '44010',
    rat: 'lte-m',
    rsrp_dbm: -86,
    rsrq_db: -10,
    snr_db: 8,
    attach_ms: 1234,
    session_failures_total: 0,
    uplink_tx_bytes_total: 1234567,
    uplink_rx_bytes_total: 123456,
    power: {
      soc_pct: 98 - i,
      power_source: 'battery',
      charging_state: 'not_charging',
      ...(i === 5
        ? {
            pmic_sampling: {
              method: 'battery_trapezoidal_v1',
              window_ms: 300000,
              covered_ms: 240000,
              sample_count: 48,
              slow_sample_count: 20,
              estimated_current_ma: 9.5,
            },
          }
        : {
            battery_current_ma: 21.2,
            current_coverage_ratio: 0.98,
            current_sample_count: 60,
            elapsed_battery_only_s: 60,
          }),
      requested_mode: 'normal_moving',
      effective_mode: 'normal_moving',
      policy_version: 7,
      gps_interval_s: 30,
      env_interval_s: 60,
      upload_interval_s: 300,
      quality_flags: ['model_accuracy_unverified'],
    },
    gnss_assistance: {
      agnss_enabled: true,
      pgps_enabled: true,
      events: 3,
      provider_started: 2,
      assistance_applied: 2,
    },
  }),
);
const motion = makeMotionBatch(now).records;
const motionEvents = [
  record('motion_event', 1, {
    event_type: 'motion_started',
    start_monotonic_ms: 0,
    end_monotonic_ms: 5000,
  }),
];
const config = {
  version: 1,
  mode: 'normal_moving',
  automatic_enabled: true,
  gps_interval_s: 30,
  env_interval_s: 60,
  upload_interval_s: 300,
  fallback_cooldown_s: 900,
  daily_fallback_budget: 10,
  monthly_fallback_budget: 30,
  high_accuracy_until_ms: 0,
  applied_version: 1,
  applied_at_ms: now,
  ack_status: 'applied',
  ack_version: 1,
  adaptive_schedule_supported: true,
  adaptive_stationary_gps_interval_s: 600,
  adaptive_walking_gps_interval_s: 20,
  adaptive_cycling_gps_interval_s: 10,
  adaptive_vehicle_gps_interval_s: 5,
  adaptive_long_stationary_after_s: 1800,
};
const plan = {
  plan: 'pro',
  source: 'manual_verified',
  org_scope: 'synthetic-organization-with-a-long-identifier',
  project_ref: 'synthetic-project',
  period_start_ms: day,
  period_end_ms: day + 30 * 86400000,
  confirmed_at_ms: now,
  active_device_count: 2,
  budget_usd: 5,
  enforcement: 'warn_only',
  rate_card_version: 1,
  policy_version: 1,
};
const meter = {
  key: 'agnss_pgnss_request',
  attempted: 300,
  succeeded: 290,
  failed: 5,
  uncertain: 5,
  cap: 1000,
  rate_usd: 0.001,
};
const recoveryRequests = [];
const pageOf = (records) => ({ records, next_cursor: null });
const simDaily = {
  day: date,
  state: 'complete',
  upload_bytes: 2000000,
  download_bytes: 1000000,
  total_bytes: 3000000,
  valid_fixes: 120,
  bytes_per_fix: 25000,
  period_end: now,
  missing: [],
};
const simLine = {
  line_key: 'synthetic-line',
  display_name: 'テスト回線・長いラベル',
  status: 'ok',
  upload_bytes: 2000000,
  download_bytes: 1000000,
  total_bytes: 3000000,
  cap_bytes: 500000000,
  remaining_bytes: 497000000,
  overage_bytes: 0,
  usage_percent: 0.6,
  forecast_bytes: 30000000,
  forecast_cost_jpy: 385,
  basic_fee_jpy: 385,
  bytes_per_mb: 1000000,
  forecast_method: 'remaining_time',
  forecast_reference: false,
  today: simDaily,
  valid_fixes: 120,
  bytes_per_fix: 25000,
  last_attempt_at: now,
  last_success_at: now,
  statistics_through: now,
  freshness_seconds: 0,
  missing: [],
  daily: [simDaily],
};
const api = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  res.setHeader('content-type', 'application/json');
  let value;
  if (req.method === 'POST' && p.endsWith('/route-recovery/jobs')) {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    recoveryRequests.push(JSON.parse(raw));
    value = {
      job: { reason_codes: [] },
      gaps: [
        {
          id: 'synthetic-estimate',
          state: 'closed',
          reconstruction_state: 'accepted',
          start_ms: now - 180000,
          end_ms: now - 60000,
          estimated_distance_m: 1234,
          mean_speed_mps: 2.1,
          uncertainty_m: 120,
          geometry_json: JSON.stringify({
            type: 'LineString',
            coordinates: [
              [139.762, 35.682],
              [139.764, 35.684],
            ],
          }),
        },
      ],
    };
  } else if (p === '/api/devices')
    value = { devices: [device, { id: 'second-device', name: 'セカンドデバイス' }] };
  else if (p.endsWith('/summary'))
    value = {
      ...device,
      config,
      location: locations.at(-1),
      last_good_location: locations.at(-1),
      environment: environment.at(-1),
      health: health.at(-1),
      motion: motion[0],
      uplink: { profile_id: 'soracom_air_jp' },
    };
  else if (p.endsWith('/capabilities'))
    value = { motion_telemetry_enabled: true, power_telemetry_enabled: true };
  else if (p.endsWith('/config')) value = config;
  else if (p.endsWith('/led'))
    value = {
      version: 1,
      mode: 'standard',
      applied_version: 1,
      applied_mode: 'standard',
      ack_status: 'applied',
      ack_version: 1,
      applied_at_ms: now,
    };
  else if (p.endsWith('/identity')) value = { active: true };
  else if (p.endsWith('/locations')) value = pageOf(locations);
  else if (p.endsWith('/environment')) value = pageOf(environment);
  else if (
    p.endsWith('/health') ||
    (p.endsWith('/power') && url.searchParams.get('resolution') === 'raw')
  )
    value = pageOf(health);
  else if (p.endsWith('/power'))
    value = pageOf([
      {
        bucket_ms: now - 3600000,
        soc_pct: { count: 6, min: 90, max: 98, average: 94 },
        battery_current_ma: { count: 6, min: 1, max: 31, average: 18 },
      },
    ]);
  else if (p.endsWith('/power/estimate'))
    value = {
      current: {
        soc_pct: 77,
        fresh: true,
        power_source: 'battery',
        charging_state: 'not_charging',
      },
      estimate: {
        remaining_hours: 60,
        reserve_soc_pct: 5,
        quality: 'medium',
        movement_breakdown: [
          { state: 'moving', sample_count: 10, duration_s: 3600, discharge_pct_per_hour: 2.15 },
          {
            state: 'stationary',
            sample_count: 30,
            duration_s: 14400,
            discharge_pct_per_hour: 0.45,
          },
        ],
      },
    };
  else if (p.endsWith('/power/modes'))
    value = {
      records: [
        {
          bucket_ms: now - 300000,
          mode_counts: { normal_moving: 4, stationary: 2 },
          sample_count: 6,
        },
      ],
      bucket_ms: 300000,
    };
  else if (p.endsWith('/power/events') || p.endsWith('/unknown-time')) value = pageOf([]);
  else if (p.endsWith('/motion/events')) value = pageOf(motionEvents);
  else if (p.endsWith('/motion')) value = pageOf(motion);
  else if (p.endsWith('/network/compare'))
    value = {
      comparisons: ['A-GNSS', 'A-GNSS + P-GPS'].map((label) => ({
        label,
        observation_from_ms: now - 3600000,
        observation_to_ms: now,
        agnss_enabled: true,
        pgps_enabled: label.includes('+'),
        ttff_ms_median: 45000,
        ttff_ms_p95: 80000,
        ttff_sample_count: 10,
        gnss_fix_rate: 0.9,
        gnss_fix_sample_count: 100,
        battery_current_ma_avg: 28.9,
        sim_usage_days: [],
      })),
    };
  else if (p.endsWith('/location-usage')) {
    const from = Number(url.searchParams.get('from') ?? now - 7 * 86400000);
    const to = Number(url.searchParams.get('to') ?? now);
    const firstDay = Math.floor(from / 86400000) * 86400000;
    const lastDay = Math.floor((to - 1) / 86400000) * 86400000;
    const days = Array.from(
      { length: Math.min(7, (lastDay - firstDay) / 86400000 + 1) },
      (_, i) => lastDay - i * 86400000,
    );
    const methods = [
      { key: 'gnss', records: 23, successful: 21, accuracy_count: 21, average_accuracy_m: 6.4 },
      { key: 'wifi', records: 7, successful: 7, accuracy_count: 7, average_accuracy_m: 29.2 },
      { key: 'scell', records: 3, successful: 3, accuracy_count: 3, average_accuracy_m: 120 },
      { key: 'mcell', records: 2, successful: 2, accuracy_count: 2, average_accuracy_m: 340 },
      {
        key: 'groundfix_unknown',
        records: 4,
        successful: 4,
        accuracy_count: 4,
        average_accuracy_m: 45,
      },
    ];
    value = {
      from,
      to,
      methods,
      daily: methods.flatMap((method) =>
        days.map((day_ms, index) => ({
          day_ms,
          key: method.key,
          successful:
            Math.floor(method.successful / days.length) +
            (index < method.successful % days.length ? 1 : 0),
        })),
      ),
      cloud: {
        groundfix: {
          attempted: 8,
          succeeded: 7,
          uncertain: 1,
          failed: 0,
          pending: 0,
          reconciled: 0,
        },
        agnss_pgnss: {
          attempted: 10,
          succeeded: 9,
          uncertain: 0,
          failed: 1,
          pending: 0,
          reconciled: 0,
        },
      },
    };
  } else if (p === '/api/usage/nrf-cloud')
    value = {
      plan,
      rates_confirmed: true,
      status: { estimate_known: true, usage_known: false },
      estimate: {
        estimated_usd: 0.3,
        minimum_usd: 0,
        forecast_usd: 1.2,
        remaining_usd: 4.7,
        reserved_usd: 0.1,
      },
      meters: [{ ...meter, success_rate_pct: (100 * meter.succeeded) / meter.attempted }],
      analytics: {
        cap_forecasts: [
          {
            meter_key: meter.key,
            current_count: 300,
            monthly_cap: 1000,
            average_daily_usage: 50,
            estimated_exhaustion_at_ms: day + 14 * 86400000,
          },
        ],
        spikes: [
          {
            meter_key: meter.key,
            count: 6,
            baseline_count: 0,
            ratio: null,
            threshold_count: 5,
            window_start_ms: now - 3600000,
            window_end_ms: now,
          },
        ],
      },
      alerts: ['budget_50_percent'],
      updated_at_ms: now,
    };
  else if (p === '/api/usage/nrf-cloud/daily')
    value = pageOf([{ day_ms: day, meter_key: meter.key, attempted: 5, estimated_usd: 0.005 }]);
  else if (p === '/api/usage/nrf-cloud/invoices') value = { invoices: [] };
  else if (p.endsWith('/sim-usage'))
    value = {
      device_id: device.id,
      month: url.searchParams.get('month') ?? date.slice(0, 7),
      period: { from: day, to: day + 86400000 },
      status: 'ok',
      lines: [simLine],
      missing: [],
    };
  else if (p.endsWith('/archives'))
    value = {
      segments: [
        {
          id: 'archive-' + 'a'.repeat(64),
          day_ms: day,
          generation: 1,
          sha256: 'a'.repeat(64),
          compressed_bytes: 32000,
          uncompressed_bytes: 64000,
          schema_version: 1,
          record_count: 240,
          range_start_ms: day,
          range_end_ms: day + 3600000,
          created_at_ms: now,
          verified_at_ms: now,
        },
      ],
    };
  else if (p === '/api/settings/nrf-cloud') value = { plan, rates_confirmed: true };
  else if (p === '/api/owner/passkeys')
    value = {
      credentials: [
        {
          id: 'credential-' + 'x'.repeat(64),
          label: 'Synthetic-device-passkey-with-an-unbroken-label',
          device_type: 'singleDevice',
          backed_up: 0,
          created_at_ms: now,
          last_used_at_ms: now,
        },
      ],
    };
  else if (p === '/api/firmware/releases')
    value = {
      enabled: true,
      gates: {
        rollout_enabled: true,
        independent_release_key_configured: true,
        artifact_storage_configured: true,
      },
      releases: [
        {
          id: 'a'.repeat(32),
          version: 0x00020003,
          min_eligible_version: 0x00010002,
          sha256: 'b'.repeat(64),
          image_size: 480000,
          expires_at_ms: now + 86400000,
        },
      ],
    };
  else if (p.startsWith('/api/firmware/devices/'))
    value = {
      device,
      offer: {
        release_id: 'a'.repeat(32),
        running_version: 0x00010002,
        activated_at_ms: now,
        revoked_at_ms: null,
        target_version: 0x00020003,
        sha256: 'b'.repeat(64),
        last_fetched_at_ms: now,
        expires_at_ms: now + 86400000,
      },
      audit: [],
    };
  else if (p === '/api/auth/passkeys/status')
    value = { enabled: true, setup_enabled: true, access_enabled: true };
  else if (p === '/api/mcp/consent')
    value = {
      intent: 'test',
      client_name: 'Synthetic client with a long name',
      client_domain: 'client.example.invalid',
      redirect_host: 'client.example.invalid',
      redirect_uri: 'https://client.example.invalid/callback/' + 'x'.repeat(80),
      loopback: false,
      scopes: ['geologkit:location'],
    };
  else if (p.endsWith('/route-recovery/gaps')) value = { gaps: [] };
  else {
    res.statusCode = 404;
    value = { code: 'synthetic_not_found' };
  }
  res.end(JSON.stringify(value));
});
api.listen(0, '127.0.0.1');
await once(api, 'listening');
const port = 4195;
const base = `http://127.0.0.1:${port}`;
const server = spawn(
  process.execPath,
  [
    'node_modules/vite/bin/vite.js',
    'dev',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
  ],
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
const failures = [];
try {
  let ready = false;
  for (let n = 0; n < 80; n++) {
    try {
      if ((await fetch(base)).ok) {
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
    args: ['--no-sandbox', '--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader'],
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(`${page.url()}: ${error.message}`));
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
  );
  const pages = [
    ['/', '位置と軌跡'],
    ['/tracks?date=' + date, '移動履歴'],
    ['/tracks/3d?date=' + date, '3D'],
    ['/environment', '環境'],
    ['/power', '電源'],
    ['/motion', 'モーション'],
    ['/network', 'ネットワーク'],
    ['/comparison', '測位比較'],
    ['/location-usage?period=7d', '日別の成功件数'],
    ['/usage', 'メーター別利用量'],
    ['/sim-usage', 'SIM通信量'],
    ['/exports', 'エクスポート'],
    ['/archives', 'アーカイブと復元'],
    [`/devices/${device.id}`, '端末情報'],
    ['/settings/security', 'Passkey'],
    ['/settings/firmware', 'ファームウェア更新'],
    ['/settings/integrations/nrf-cloud', '契約と予算'],
    ['/login', '初回セットアップ'],
    ['/mcp/authorize?intent=synthetic', 'MCP接続の認可'],
  ];
  for (const [route, expected] of pages) {
    await page.setViewportSize({ width: 390, height: 844 });
    const response = await page.goto(base + route, {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });
    const rendered = await page.locator('main').innerText();
    if (!response?.ok() || !rendered.includes(expected)) {
      failures.push(
        `${route}: missing ${expected}, HTTP ${response?.status()}, ${rendered.slice(0, 150)}`,
      );
      continue;
    }
    if (route === '/power') {
      assert(
        /9\.50 mA（電池のみ推定）.*有効 240000\/300000 ms/.test(rendered),
        'Power shows adaptive PMIC current with its covered time',
      );
      assert.match(rendered, /低頻度 20/, 'Power shows low-frequency sample count');
    }
    if (route === '/usage') {
      assert.doesNotMatch(rendered, /利用枠の予約額|期限切れを含む|Freeプランの無料枠|null倍|NaN/);
      assert.match(rendered, /2\.5\s*日/);
      assert.match(rendered, /2\.15\s*%/);
      assert.match(rendered, /0\.45\s*%/);
      assert.match(rendered, /直近1時間/);
      assert.match(rendered, /月末予測/);
      assert.match(rendered, /月間目安の到達予測/);
      assert.match(rendered, /300回/);
      assert.match(rendered, /88%/);
      assert.match(rendered, /90%/);
      assert.equal(await page.locator('.daily-bar-stack').count(), 1);
      const meterTable = page
        .locator('section')
        .filter({ has: page.getByRole('heading', { name: expected, exact: true }) })
        .getByRole('table');
      assert.equal(
        await meterTable.getByRole('columnheader', { name: '試行', exact: true }).count(),
        1,
      );
      assert.equal(
        await meterTable.getByRole('columnheader', { name: '経路', exact: true }).count(),
        0,
      );
    }
    // Exercise disclosure content such as charts' data tables and comparison forms.
    await page.locator('main details').evaluateAll((items) => {
      for (const item of items) item.open = true;
    });
    for (const width of [320, 375, 390, 768, 1280]) {
      await page.setViewportSize({ width, height: width === 1280 ? 800 : 844 });
      await page.waitForTimeout(180);
      const detail = await page.evaluate(() => {
        const viewport = document.documentElement.clientWidth;
        const scrollWidth = document.documentElement.scrollWidth;
        if (scrollWidth <= viewport + 1) return { viewport, scrollWidth };
        const intentional = (el) => {
          for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
            if (
              ['auto', 'scroll', 'hidden', 'clip'].includes(getComputedStyle(p).overflowX) &&
              p.scrollWidth > p.clientWidth
            )
              return true;
          }
          return false;
        };
        const offenders = [...document.querySelectorAll('main *, .mobile-nav *')]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.right > viewport + 1 && !intentional(el);
          })
          .slice(0, 9)
          .map((el) => ({
            tag: el.tagName,
            class: String(el.className).slice(0, 90),
            right: Math.round(el.getBoundingClientRect().right),
            text: (el.textContent ?? '').trim().slice(0, 60),
          }));
        return { viewport, scrollWidth, offenders };
      });
      if (detail.scrollWidth > detail.viewport + 1)
        failures.push(`${route} @ ${width}: ${JSON.stringify(detail)}`);
      if (process.env.GEOLOGKIT_MOBILE_SCREENSHOTS && width === 390) {
        const dir = process.env.GEOLOGKIT_MOBILE_SCREENSHOTS;
        await mkdir(dir, { recursive: true });
        const name = route.split('?')[0].replaceAll('/', '-') || 'overview';
        await page.screenshot({
          path: join(dir, `${name === '-' ? 'overview' : name}.png`),
          fullPage: false,
        });
      }
    }
    console.log(`Checked ${route}`);
  }
  await page.goto(base + '/tracks?device=' + device.id + '&date=' + date);
  const automaticRecovery = page.getByLabel(
    'この端末の道路車両ルートを、移動履歴を開いたときに自動評価する',
  );
  await page.getByRole('heading', { name: '測位欠測ルートの復旧評価' }).waitFor();
  assert.equal(
    await page.getByRole('button', { name: 'この日の欠測を評価' }).count(),
    0,
    'the tracks page does not expose manual evaluation',
  );
  assert.equal(
    await page.getByLabel('道路データセット（手動評価用）').count(),
    0,
    'the tracks page does not expose manual dataset selection',
  );
  await automaticRecovery.check();
  await page.waitForFunction(
    () => document.querySelector('[role="status"]')?.textContent?.includes('自動評価完了'),
    null,
    { timeout: 5000 },
  );
  assert.equal(recoveryRequests.length, 1, 'enabling automatic recovery evaluates the open day');
  assert.deepEqual(
    {
      mode: recoveryRequests[0].mode,
      automatic: recoveryRequests[0].automatic,
      unattended: recoveryRequests[0].unattended,
    },
    { mode: 'road_vehicle', automatic: true, unattended: true },
    'automatic evaluation is restricted to unattended road vehicle recovery',
  );
  await page.getByText('推定ルートを表示（実測距離には含めない', { exact: false }).waitFor();
  assert.match(
    await page.locator('.estimated-toggle').first().innerText(),
    /実測距離には含めない.*推定.*\+/s,
    'estimated route distance is shown separately from recorded distance',
  );
  await page.reload();
  await page.getByRole('status').filter({ hasText: '自動評価完了' }).waitFor();
  assert.equal(recoveryRequests.length, 2, 'automatic recovery preference persists after reload');
  assert.equal(recoveryRequests[1].unattended, true);
  await page.goto(base + '/location-usage?device=' + device.id + '&period=7d');
  await page.locator('.period a[aria-current="page"]').filter({ hasText: '7日' }).waitFor();
  await page.getByRole('link', { name: '24時間' }).click();
  await page.waitForURL(/period=24h/);
  assert.match(page.url(), new RegExp(`device=${device.id}`), 'period selection preserves device');
  await page.locator('.period a[aria-current="page"]').filter({ hasText: '24時間' }).waitFor();
  await page.setViewportSize({ width: 320, height: 440 });
  await page.goto(base);
  await page.waitForLoadState('networkidle');
  await page.getByLabel('その他のメニュー').click();
  const more = page.locator('.mobile-more-menu');
  const menu = await more.boundingBox();
  assert.ok(menu && menu.y >= 0 && menu.y + menu.height <= 440, 'mobile menu stays in viewport');
  const deviceSettingsLink = more.getByRole('link', { name: '端末設定' });
  await deviceSettingsLink.scrollIntoViewIfNeeded();
  await deviceSettingsLink.click();
  await page.getByText('端末情報', { exact: true }).first().waitFor();
  assert.equal(
    await page.locator('.mobile-more').getAttribute('open'),
    null,
    'menu closes after navigation',
  );
  assert.equal(pageErrors.length, 0, pageErrors.join('\n'));
  assert.equal(failures.length, 0, failures.join('\n'));
  console.log('Mobile and desktop responsive layout checks passed');
} finally {
  await browser?.close();
  server.kill('SIGTERM');
  api.close();
}
