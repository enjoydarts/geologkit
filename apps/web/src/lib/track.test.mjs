import assert from 'node:assert/strict';
import { test } from 'node:test';
import { segments, segmentsByMethod } from './track.ts';
import { fetchLocationPages } from './location-pages.ts';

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

test('loads the next location page when the earliest thousand records have no fixes', async () => {
  const noFix = Array.from({ length: 1000 }, (_, i) => ({
    id: `no-fix-${i}`,
    observed_at_ms: i * 1000,
    data: { status: 'no_fix', method: 'gnss' },
  }));
  const successful = [
    record('a', 1_000_000, 35.68, 139.76),
    record('b', 1_030_000, 35.681, 139.761),
  ];
  const seen = [];
  const fetcher = async (path) => {
    const url = new URL(path, 'https://example.test');
    seen.push(url.searchParams.get('cursor'));
    assert.equal(url.searchParams.get('from'), '0');
    assert.equal(url.searchParams.get('to'), '2000000');
    return Response.json(
      url.searchParams.has('cursor')
        ? { records: successful, next_cursor: null }
        : { records: noFix, next_cursor: 'next-page' },
    );
  };
  const result = await fetchLocationPages(fetcher, 'device', 0, 2_000_000, 20);
  assert.deepEqual(seen, [null, 'next-page']);
  assert.equal(result.records.length, 1002);
  assert.equal(result.truncated, false);
  assert.equal(result.loadError, false);
  assert.equal(segments(result.records).length, 1);
});

test('retains location records when a later page fails or the cursor repeats', async () => {
  const firstPage = [record('a', 1000, 35.68, 139.76)];
  for (const laterPage of [
    () => new Response(null, { status: 503 }),
    () => Response.json({ records: firstPage, next_cursor: 'same' }),
  ]) {
    let calls = 0;
    const result = await fetchLocationPages(
      async () =>
        ++calls === 1 ? Response.json({ records: firstPage, next_cursor: 'same' }) : laterPage(),
      'device',
      0,
      5000,
      3,
    );
    assert.equal(calls, 2);
    assert.deepEqual(result.records, firstPage);
    assert.equal(result.truncated, true);
    assert.equal(result.loadError, true);
  }
});
