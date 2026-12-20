import assert from 'node:assert/strict';
import { decodeCapture } from './motion-capture.mjs';

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function frame(sensor, index, firstUs, deltas = [0, 1000], dropped = 0) {
  const b = Buffer.alloc(40 + deltas.length * 16 + 4);
  b.write('GLWC', 0);
  b[4] = 1;
  b[5] = sensor;
  b.writeBigUInt64LE(44n, 8);
  b.writeUInt32LE(index, 16);
  b.writeUInt16LE(deltas.length, 20);
  b.writeUInt32LE(dropped, 24);
  b.writeBigUInt64LE(BigInt(firstUs), 28);
  b.writeUInt32LE(deltas.length * 16, 36);
  deltas.forEach((delta, i) => {
    const p = 40 + i * 16;
    b.writeUInt32LE(delta, p);
    b.writeInt32LE(i, p + 4);
  });
  b.writeUInt32LE(crc32(b.subarray(0, b.length - 4)), b.length - 4);
  return b;
}
function stream(...frames) {
  return Buffer.concat(frames);
}

const valid = stream(
  frame(1, 0, 1000, [0, 200]),
  frame(2, 0, 3000, [0], 1),
  frame(4, 0, 3500, [0]),
  frame(1, 1, 1201, [0]),
);
const result = decodeCapture(valid).manifest;
assert.equal(result.sample_count, 5);
assert.equal(result.frame_count, 4);
assert.equal(result.dropped_count, 1);
assert.equal(result.sensors.accelerometer.frame_count, 2);
assert.equal(result.sensors.bmi270_accelerometer.sample_count, 1);
assert.equal(result.size_bytes, valid.length);
assert.equal(result.sha256.length, 64);
assert.deepEqual(decodeCapture(valid, result).manifest, result);
assert.throws(
  () => decodeCapture(valid, { ...result, sha256: '0'.repeat(64) }),
  /manifest sha256 mismatch/,
);
assert.throws(
  () => decodeCapture(valid, { ...result, sample_count: 999 }),
  /manifest sample_count mismatch/,
);
assert.throws(() => decodeCapture(Buffer.alloc(4 * 1024 * 1024 + 1)), /4 MiB/);
assert.throws(() => decodeCapture(valid.subarray(0, valid.length - 1)), /truncated/);
const corrupt = Buffer.from(valid);
corrupt[45] ^= 1;
assert.throws(() => decodeCapture(corrupt), /CRC mismatch/);
assert.throws(() => decodeCapture(stream(frame(1, 1, 1000))), /frame index gap/);
assert.throws(() => decodeCapture(stream(frame(1, 0, 1000, [0, 0]))), /timestamp delta/);
assert.throws(
  () => decodeCapture(stream(frame(1, 0, 1000), frame(1, 1, 1000))),
  /strictly increasing/,
);
console.log('motion-capture tests passed');
