import test from 'node:test';
import assert from 'node:assert/strict';
import { dynamicRms, motionChartRows } from './motion.ts';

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
