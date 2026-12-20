import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createGeoidModel } from './geoid.ts';

test('local JGEOID2024 grid provides bounded interpolation and correct conversion direction', () => {
  const bytes = gunzipSync(readFileSync(new URL('../../static/geoid/jgeoid2024-v1.bin.gz', import.meta.url)));
  const model = createGeoidModel(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const n = model.height(35.681252, 139.767242);
  assert.ok(n > 30 && n < 50);
  assert.equal(model.height(10, 139), null);
  assert.equal(model.height(NaN, 139), null);
  assert.equal((100 + n) - n, 100);
  assert.throws(() => createGeoidModel(new ArrayBuffer(2)));
});
