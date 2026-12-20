import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyFirmwareRelease } from '../src/firmware-releases';

describe('FOTA release manifest', () => {
  it('verifies the exact big-endian manifest and artifact, rejecting tampering, wrong keys, and expired releases', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const key = Buffer.concat([
      Buffer.from(jwk.x!, 'base64url'),
      Buffer.from(jwk.y!, 'base64url'),
    ]).toString('base64url');
    const image = Buffer.from('synthetic unsigned test artifact'),
      wire = Buffer.alloc(236),
      now = Date.UTC(2026, 11, 20);
    wire.write('GLFM');
    wire.writeUInt16BE(1, 4);
    wire.writeUInt16BE(0x9151, 6);
    wire.writeUInt32BE(2, 8);
    wire.writeUInt32BE(1, 12);
    wire.writeUInt32BE(image.length, 16);
    wire.writeBigUInt64BE(BigInt(now / 1000 + 3600), 20);
    wire.fill(1, 28, 44);
    createHash('sha256').update(image).digest().copy(wire, 44);
    wire.writeUInt16BE(1, 76);
    sign('sha256', wire.subarray(0, 172), { key: privateKey, dsaEncoding: 'ieee-p1363' }).copy(
      wire,
      172,
    );
    expect(await verifyFirmwareRelease(wire, image, key, now)).toMatchObject({
      version: 2,
      min_eligible_version: 1,
      image_size: image.length,
    });
    const corrupted = Buffer.from(wire);
    corrupted[10] ^= 1;
    expect(await verifyFirmwareRelease(corrupted, image, key, now)).toBeNull();
    expect(await verifyFirmwareRelease(wire, Buffer.alloc(image.length), key, now)).toBeNull();
    expect(
      await verifyFirmwareRelease(wire, image, Buffer.alloc(64).toString('base64url'), now),
    ).toBeNull();
    expect(await verifyFirmwareRelease(wire, image, key, now + 3600000)).toBeNull();
  });
});
