import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeGsiRgb, GSI_DEM_SOURCES, GSI_HEIGHTMAP_SIZE } from './gsi-terrain.ts';

test('decodes signed GSI RGB elevations and preserves the no-data marker', () => {
  assert.equal(decodeGsiRgb(0, 3, 232), 10);
  assert.equal(decodeGsiRgb(255, 255, 156), -1);
  assert.equal(decodeGsiRgb(128, 0, 0), undefined);
});

test('uses the documented high to lower resolution fallback order and a shared 65 sample grid', () => {
  assert.deepEqual(
    GSI_DEM_SOURCES.map((source) => source.id),
    ['DEM1A', 'DEM5A', 'DEM5B', 'DEM5C', 'DEM10B'],
  );
  assert.equal(GSI_HEIGHTMAP_SIZE, 65);
});

import { sourcePixel, mercatorPoint } from './gsi-terrain.ts';
test('global pixel coordinate remains identical for shared tile borders', () => {
  assert.deepEqual(sourcePixel(12 + 1, 14.5, 8, 8), sourcePixel(13 + 0, 14.5, 8, 8));
  assert.deepEqual(sourcePixel(256, 14, 8, 8), sourcePixel(0, 14, 8, 8));
  assert.equal(mercatorPoint(128, 128, 8).lon, 0);
  assert.equal(mercatorPoint(128, 128, 8).lat, 0);
});
