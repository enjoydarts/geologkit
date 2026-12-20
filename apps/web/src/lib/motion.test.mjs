import test from 'node:test';
import assert from 'node:assert/strict';
import { dynamicRms, estimateMovementMode, motionChartRows } from './motion.ts';

function estimateFixture({
  speeds = [1.2, 1.4],
  rms = 1,
  state = 'moving',
  boot = 'boot-a',
  locationBoot = boot,
  now = 1_000_000,
  latestFixAge = 5_000,
  locationsComplete = true,
  motionTimeQuality = 'network',
  locationTimeQuality = 'gnss',
  motionOffsetMs = 0,
  motionSeparationMs = 60_000,
  accelCount = 21,
  dropCount,
} = {}) {
  const asOf = now - 1_000;
  const motions = [0, motionSeparationMs].map((age) => ({
    monotonic_ms: 300_000 - motionOffsetMs - age,
    boot_id: boot,
    observed_at_ms: asOf - motionOffsetMs - age,
    time_quality: motionTimeQuality,
    data: {
      status: 'ok',
      motion_state: state,
      sample_counts: { accel: accelCount },
      ...(dropCount === undefined ? {} : { drop_count: dropCount }),
      window_start_monotonic_ms: 295_000 - motionOffsetMs - age,
      window_end_monotonic_ms: 300_000 - motionOffsetMs - age,
      accel_mps2: { dynamic_rms: rms },
    },
  }));
  const times = [asOf - Math.max(60_000, latestFixAge + 50_000), asOf - latestFixAge];
  const locations = times.map((time, index) => ({
    boot_id: locationBoot,
    observed_at_ms: time,
    time_quality: locationTimeQuality,
    data: { status: 'ok', method: 'gnss', accuracy_m: 5, speed_mps: speeds[index] },
  }));
  return estimateMovementMode(motions, locations, now, locationsComplete);
}

test('derives dynamic RMS from firmware population variances', () => {
  const record = {
    observed_at_ms: 20,
    data: {
      algorithm_version: 'welford-v1',
      accel_mps2: { variance: [0.00009, 0.00049, 0.00006], mean: [1, 2, 3], norm_peak: 9.58 },
    },
  };
  assert.ok(Math.abs(dynamicRms(record) - Math.sqrt(0.00064)) < 1e-12);
  assert.equal(motionChartRows([record])[0].data.accel_z, 3);
});

test('preserves explicit RMS and rejects invalid or unknown variance', () => {
  assert.equal(
    dynamicRms({
      data: {
        algorithm_version: 'welford-v1',
        accel_mps2: { dynamic_rms: 2.5, variance: [1, 1, 1] },
      },
    }),
    2.5,
  );
  assert.equal(
    dynamicRms({ data: { algorithm_version: 'welford-v1', accel_mps2: { variance: [1, -1, 1] } } }),
    null,
  );
  assert.equal(
    dynamicRms({ data: { algorithm_version: 'other', accel_mps2: { variance: [1, 1, 1] } } }),
    null,
  );
});

test('keeps chart timestamps chronological and excludes unknown observation times', () => {
  const rows = motionChartRows([
    {
      observed_at_ms: 30,
      data: { algorithm_version: 'welford-v1', accel_mps2: { variance: [1, 1, 1] } },
    },
    {
      observed_at_ms: null,
      data: { algorithm_version: 'welford-v1', accel_mps2: { variance: [1, 1, 1] } },
    },
    {
      observed_at_ms: 10,
      data: { algorithm_version: 'welford-v1', accel_mps2: { variance: [1, 1, 1] } },
    },
  ]);
  assert.deepEqual(
    rows.map((row) => row.observed_at_ms),
    [10, 30],
  );
});

test('estimates walking and stationary only when GNSS and motion agree', () => {
  assert.equal(estimateFixture().mode, 'walking');
  assert.equal(
    estimateFixture({ state: 'stationary', rms: 0.1, speeds: [0.1, 0.2] }).mode,
    'stationary',
  );
  assert.equal(estimateFixture({ speeds: [0.1, 1.3] }).mode, 'unknown');
});

test('keeps fast, stale, missing, invalid and cross-boot evidence unknown', () => {
  assert.match(estimateFixture({ speeds: [7, 8] }).reason, /高速移動/);
  assert.match(estimateFixture({ latestFixAge: 91_000 }).reason, /90秒/);
  assert.equal(estimateFixture({ locationsComplete: false }).mode, 'unknown');
  assert.equal(estimateFixture({ locationBoot: 'other' }).mode, 'unknown');
  assert.equal(estimateFixture({ motionTimeQuality: 'estimated' }).mode, 'unknown');
  assert.equal(estimateFixture({ locationTimeQuality: 'estimated' }).mode, 'unknown');
});

test('rejects invalid GNSS values and stale latest motion records', () => {
  const now = 1_000_000;
  const motions = [0, 60_000].map((age) => ({
    monotonic_ms: 300_000 - age,
    boot_id: 'boot-a',
    observed_at_ms: now - 1_000 - age,
    time_quality: 'network',
    data: {
      status: 'ok',
      motion_state: 'moving',
      sample_counts: { accel: 21 },
      window_start_monotonic_ms: 295_000 - age,
      window_end_monotonic_ms: 300_000 - age,
      accel_mps2: { dynamic_rms: 1 },
    },
  }));
  const locations = [now - 61_000, now - 11_000].map((time) => ({
    boot_id: 'boot-a',
    observed_at_ms: time,
    time_quality: 'gnss',
    data: { status: 'ok', method: 'gnss', accuracy_m: 5, speed_mps: -1 },
  }));
  assert.equal(estimateMovementMode(motions, locations, now).mode, 'unknown');
  assert.match(estimateMovementMode(motions, locations, now + 700_000).reason, /古い/);
  const unknownLatest = [{ ...motions[0], time_quality: 'unknown' }, motions[1]];
  assert.match(estimateMovementMode(unknownLatest, locations, now).reason, /最新のモーション記録/);
});

test('rejects bad accuracy, RMS, motion gaps, duplicate windows and unresolved newer records', () => {
  const base = estimateFixture();
  const now = 1_000_000;
  const motions = [0, 60_000].map((age) => ({
    monotonic_ms: 300_000 - age,
    boot_id: 'boot-a',
    observed_at_ms: now - 1_000 - age,
    time_quality: 'network',
    data: {
      status: 'ok',
      motion_state: 'moving',
      sample_counts: { accel: 21 },
      window_start_monotonic_ms: 295_000 - age,
      window_end_monotonic_ms: 300_000 - age,
      accel_mps2: { dynamic_rms: 1 },
    },
  }));
  const locations = [now - 61_000, now - 11_000].map((time) => ({
    boot_id: 'boot-a',
    observed_at_ms: time,
    time_quality: 'gnss',
    data: { status: 'ok', method: 'gnss', accuracy_m: 5, speed_mps: 1.2 },
  }));
  assert.equal(
    estimateMovementMode(
      motions,
      locations.map((record, i) =>
        i
          ? record
          : {
              ...record,
              data: { ...record.data, accuracy_m: -1 },
            },
      ),
      now,
    ).mode,
    'unknown',
  );
  const badRms = motions.map((record, i) =>
    i
      ? record
      : {
          ...record,
          data: {
            ...record.data,
            algorithm_version: 'welford-v1',
            accel_mps2: { dynamic_rms: -1, variance: [1, 1, 1] },
          },
        },
  );
  assert.equal(estimateMovementMode(badRms, locations, now).mode, 'unknown');
  assert.equal(
    estimateMovementMode([motions[0], { ...motions[1], boot_id: 'new-boot' }], locations, now).mode,
    'unknown',
  );
  assert.equal(estimateMovementMode([motions[0], motions[0]], locations, now).mode, 'unknown');
  assert.equal(
    estimateMovementMode(
      [
        { ...motions[0], id: 'window-a' },
        { ...motions[0], id: 'window-b', monotonic_ms: 1 },
      ],
      locations,
      now,
    ).mode,
    'unknown',
  );
  assert.equal(estimateMovementMode(motions, locations, now, true, true).mode, 'unknown');
  assert.notEqual(base.mode, 'unknown');
});

test('requires enough valid motion samples, observation width, and overlapping GNSS windows', () => {
  assert.equal(estimateFixture({ motionSeparationMs: 10_000 }).mode, 'unknown');
  assert.equal(estimateFixture({ motionOffsetMs: 150_000 }).mode, 'unknown');
  assert.equal(estimateFixture({ accelCount: 7 }).mode, 'unknown');
  assert.equal(estimateFixture({ dropCount: 11 }).mode, 'unknown');
});
