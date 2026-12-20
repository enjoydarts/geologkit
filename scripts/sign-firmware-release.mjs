#!/usr/bin/env node
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

// Offline operation. The private release key stays on the operator's machine.
const [keyPath, imagePath, versionArg, minimumArg, expiresArg, outputPath] = process.argv.slice(2);
if (
  !keyPath ||
  !imagePath ||
  !versionArg ||
  minimumArg === undefined ||
  !expiresArg ||
  !outputPath
) {
  console.error(
    'Usage: node scripts/sign-firmware-release.mjs release-private.pem signed-app.bin version minimum-version UTC-expiry output.json',
  );
  process.exit(1);
}
const version = Number(versionArg),
  minimum = Number(minimumArg),
  expires = Math.floor(Date.parse(expiresArg) / 1000);
const now = Math.floor(Date.now() / 1000);
if (
  !Number.isInteger(version) ||
  version < 1 ||
  version > 0xffffffff ||
  !Number.isInteger(minimum) ||
  minimum < 0 ||
  minimum >= version ||
  !Number.isSafeInteger(expires) ||
  expires <= now ||
  expires > now + 30 * 86400
)
  throw Error('Invalid version or expiry');
const image = readFileSync(imagePath);
if (!image.length || image.length > 0xcff00)
  throw Error('Image does not fit the MCUboot secondary slot');
const key = createPrivateKey(readFileSync(keyPath));
if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1')
  throw Error('Release key must be independent P-256');
const bytes = Buffer.alloc(236);
bytes.write('GLFM', 0, 'ascii');
bytes.writeUInt16BE(1, 4);
bytes.writeUInt16BE(0x9151, 6);
bytes.writeUInt32BE(version, 8);
bytes.writeUInt32BE(minimum, 12);
bytes.writeUInt32BE(image.length, 16);
bytes.writeBigUInt64BE(BigInt(expires), 20);
randomBytes(16).copy(bytes, 28);
createHash('sha256').update(image).digest().copy(bytes, 44);
bytes.writeUInt16BE(1, 76);
sign('sha256', bytes.subarray(0, 172), { key, dsaEncoding: 'ieee-p1363' }).copy(bytes, 172);
writeFileSync(
  outputPath,
  JSON.stringify({
    manifest: bytes.toString('base64url'),
    image: image.toString('base64url'),
    publishable: true,
  }),
  { mode: 0o600, flag: 'wx' },
);
const pub = createPublicKey(key).export({ format: 'jwk' });
console.log(
  JSON.stringify({
    release_id: bytes.subarray(28, 44).toString('hex'),
    sha256: bytes.subarray(44, 76).toString('hex'),
    public_key_xy: Buffer.concat([
      Buffer.from(pub.x, 'base64url'),
      Buffer.from(pub.y, 'base64url'),
    ]).toString('base64url'),
    image_bytes: image.length,
  }),
);
