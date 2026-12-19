import assert from 'node:assert/strict';
import { test } from 'node:test';
import { segments, segmentsByMethod } from './track.ts';

const record = (id, observed_at_ms, lat, lon, method = 'gnss') => ({
  id,
  observed_at_ms,
  data: { status: 'ok', method, lat, lon, accuracy_m: 8 },
});

test('keeps consecutive recorded movement points in one visible route', () => {
  const points = [
    record('a', 1_000_000, 35.68, 139.76),
    record('b', 1_030_000, 35.681, 139.761),
    record('c', 1_060_000, 35.682, 139.762),
  ];
  assert.deepEqual(segments(points), [
    [
      [139.76, 35.68],
      [139.761, 35.681],
      [139.762, 35.682],
    ],
  ]);
  assert.equal(segmentsByMethod(points).gnss[0].length, 3);
});

test('still breaks routes across long gaps and no-fix records', () => {
  const points = [
    record('a', 1_000_000, 35.68, 139.76),
    record('b', 1_030_000, 35.681, 139.761),
    { id: 'no-fix', observed_at_ms: 1_060_000, data: { status: 'no_fix', method: 'gnss' } },
    record('c', 1_090_000, 35.682, 139.762),
    record('d', 1_300_000, 35.683, 139.763),
    record('e', 1_330_000, 35.684, 139.764),
  ];
  assert.deepEqual(segments(points), [
    [
      [139.76, 35.68],
      [139.761, 35.681],
    ],
    [
      [139.763, 35.683],
      [139.764, 35.684],
    ],
  ]);
});
