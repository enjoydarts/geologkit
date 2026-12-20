#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { writeFile, open, mkdtemp, link, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const HEADER = 40;
const SAMPLE = 16;
const TRAILER = 4;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_SAMPLES = 1024;
const names = new Map([
  [1, 'accelerometer'],
  [2, 'gyroscope'],
  [3, 'magnetometer'],
  [4, 'bmi270_accelerometer'],
]);

function fail(message) {
  throw new Error(`invalid capture: ${message}`);
}

export function decodeCapture(input, expected) {
  if (!(input instanceof Uint8Array) || input.byteLength === 0 || input.byteLength > MAX_BYTES)
    fail('size must be between 1 byte and 4 MiB');
  const bytes = Buffer.from(input);
  const streams = new Map();
  let offset = 0,
    globalCaptureId = null;
  while (offset < bytes.length) {
    if (bytes.length - offset < HEADER + TRAILER) fail('truncated frame header');
    if (bytes.toString('ascii', offset, offset + 4) !== 'GLWC') fail(`bad magic at byte ${offset}`);
    const version = bytes[offset + 4],
      sensor = bytes[offset + 5];
    if (version !== 1) fail(`unsupported version ${version}`);
    if (!names.has(sensor)) fail(`unknown sensor index ${sensor}`);
    if (bytes.readUInt16LE(offset + 6) !== 0 || bytes.readUInt16LE(offset + 22) !== 0)
      fail('reserved bits must be zero');
    const captureId = bytes.readBigUInt64LE(offset + 8);
    if (globalCaptureId === null) globalCaptureId = captureId;
    else if (globalCaptureId !== captureId) fail('capture id differs across sensors');
    const index = bytes.readUInt32LE(offset + 16);
    const count = bytes.readUInt16LE(offset + 20);
    const dropped = bytes.readUInt32LE(offset + 24);
    const firstUs = bytes.readBigUInt64LE(offset + 28);
    const payloadLength = bytes.readUInt32LE(offset + 36);
    if (captureId === 0n) fail('capture id must be nonzero');
    if (count === 0 || count > MAX_SAMPLES || payloadLength !== count * SAMPLE)
      fail('sample count or payload length is invalid');
    const frameLength = HEADER + payloadLength + TRAILER;
    if (offset + frameLength > bytes.length) fail('truncated frame payload');
    const expectedCrc = bytes.readUInt32LE(offset + HEADER + payloadLength);
    const actualCrc = crc32(bytes.subarray(offset, offset + HEADER + payloadLength));
    if (actualCrc !== expectedCrc) fail(`CRC mismatch in frame ${index}`);

    let state = streams.get(sensor);
    if (!state) {
      state = { nextIndex: 0, captureId, previousUs: null, count: 0, dropped: 0 };
      streams.set(sensor, state);
    }
    if (state.captureId !== captureId) fail('capture id differs within sensor stream');
    if (index !== state.nextIndex)
      fail(`frame index gap for ${names.get(sensor)}: expected ${state.nextIndex}, got ${index}`);
    let timestamp = firstUs;
    for (let i = 0; i < count; i++) {
      const delta = bytes.readUInt32LE(offset + HEADER + i * SAMPLE);
      if ((i === 0 && delta !== 0) || (i > 0 && delta === 0))
        fail('invalid sample timestamp delta');
      if (i > 0) timestamp += BigInt(delta);
      if (timestamp > 0xffffffffffffffffn) fail('timestamp overflow');
      if (state.previousUs !== null && timestamp <= state.previousUs)
        fail('timestamps are not strictly increasing');
      state.previousUs = timestamp;
    }
    state.nextIndex++;
    state.count += count;
    state.dropped += dropped;
    if (!Number.isSafeInteger(state.count) || !Number.isSafeInteger(state.dropped))
      fail('count overflow');
    offset += frameLength;
  }
  if (offset !== bytes.length || streams.size === 0) fail('empty or trailing data');
  const perSensor = {};
  let sampleCount = 0,
    droppedCount = 0;
  for (const [sensor, state] of [...streams.entries()].sort((a, b) => a[0] - b[0])) {
    perSensor[names.get(sensor)] = {
      frame_count: state.nextIndex,
      sample_count: state.count,
      dropped_count: state.dropped,
    };
    sampleCount += state.count;
    droppedCount += state.dropped;
  }
  const manifest = {
    format: 'GeoLogKit USB waveform capture',
    version: 1,
    capture_id: globalCaptureId.toString(16).padStart(16, '0'),
    encoding: 'i32_milli_units_xyz_delta_us',
    byte_order: 'little-endian',
    size_bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    frame_count: [...streams.values()].reduce((n, s) => n + s.nextIndex, 0),
    sample_count: sampleCount,
    dropped_count: droppedCount,
    sensors: perSensor,
  };
  if (expected !== undefined) {
    for (const field of [
      'capture_id',
      'version',
      'encoding',
      'size_bytes',
      'sha256',
      'frame_count',
      'sample_count',
      'dropped_count',
    ]) {
      if (expected?.[field] !== manifest[field]) fail(`manifest ${field} mismatch`);
    }
    const expectedSensors = expected.sensors;
    if (!expectedSensors || Object.keys(expectedSensors).length !== Object.keys(perSensor).length)
      fail('manifest sensor count mismatch');
    for (const [name, observed] of Object.entries(perSensor)) {
      for (const field of ['frame_count', 'sample_count', 'dropped_count']) {
        if (expectedSensors[name]?.[field] !== observed[field])
          fail(`manifest ${name} ${field} mismatch`);
      }
    }
  }
  return { manifest };
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function readBounded(path, maxBytes) {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxBytes) fail('input exceeds the allowed file size');
    const buffer = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) fail('input exceeds the allowed file size');
    return buffer.subarray(0, offset);
  } finally {
    await file.close();
  }
}

async function main(args) {
  if (args.length === 2 && args[0] === 'inspect') {
    const { manifest } = decodeCapture(await readBounded(args[1], MAX_BYTES));
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }
  if (args.length !== 4 || args[0] !== 'decode') {
    console.error(
      'Usage: node scripts/motion-capture.mjs decode <serial-stream.bin> <device-manifest.json> <validated-output.bin>',
    );
    process.exitCode = 2;
    return;
  }
  const [, inputPath, manifestPath, outputPath] = args;
  const bytes = await readBounded(inputPath, MAX_BYTES);
  const expected = JSON.parse((await readBounded(manifestPath, 65536)).toString('utf8'));
  const { manifest } = decodeCapture(bytes, expected);
  const tempDir = await mkdtemp(join(dirname(outputPath), '.geologkit-capture-'));
  const tempPath = join(tempDir, 'capture.bin');
  try {
    await writeFile(tempPath, bytes, { flag: 'wx' });
    await link(tempPath, outputPath);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ output: outputPath, ...manifest }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
