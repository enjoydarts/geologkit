import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import app from '../src/index';
import { digest } from '../src/digest';
import { firmwareReleaseApiEnabled, verifyFirmwareRelease } from '../src/firmware-releases';

const deviceId = '00000000-0000-4000-8000-000000000001';
const deviceToken = 'd'.repeat(43);
const testMcubootImage = (revision = 2) => {
  const image = Buffer.alloc(36);
  image.writeUInt32LE(0x96f3b83d, 0);
  image.writeUInt16LE(32, 8);
  image.writeUInt32LE(4, 12);
  image[20] = 0;
  image[21] = 0;
  image.writeUInt16LE(revision, 22);
  image.write('test', 32);
  return image;
};

async function firmwareFixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = resolve(import.meta.dirname, '../migrations');
  for (const file of readdirSync(migrations).sort())
    sqlite.exec(readFileSync(resolve(migrations, file), 'utf8'));
  sqlite.exec("INSERT INTO owners VALUES ('owner',0)");
  sqlite
    .prepare('INSERT INTO devices(id,owner_id,name,token_hash,created_at_ms) VALUES(?,?,?,?,?)')
    .run(deviceId, 'owner', 'device', await digest(deviceToken), 0);
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: any[]) {
          const statement = sqlite.prepare(sql);
          const execute = () => ({ meta: { changes: statement.run(...values).changes } });
          return {
            first: async <T>() => (statement.get(...values) as T | undefined) ?? null,
            all: async <T>() => ({ results: statement.all(...values) as T[] }),
            run: async () => execute(),
            execute,
          };
        },
      };
    },
    async batch(statements: any[]) {
      sqlite.exec('BEGIN');
      try {
        const result = statements.map((statement) => statement.execute());
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
  const now = Date.now();
  sqlite
    .prepare(
      'INSERT INTO firmware_releases(id,owner_id,version,min_eligible_version,sha256,image_size,manifest_b64url,object_key,expires_at_ms,created_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?)',
    )
    .run(
      'a'.repeat(32),
      'owner',
      2,
      1,
      'b'.repeat(64),
      10,
      'AQID',
      'firmware/test.bin',
      now + 3600000,
      now,
    );
  sqlite
    .prepare(
      'INSERT INTO firmware_device_offers(device_id,owner_id,release_id,running_version,trusted_boot_evidence,activated_at_ms) VALUES(?,?,?,?,?,?)',
    )
    .run(deviceId, 'owner', 'a'.repeat(32), 1, 'verified on test fixture', now);
  const env = {
    DB: db,
    LOCAL_MODE: 'true',
    LOCAL_OWNER_ID: 'owner',
    LOCAL_OWNER_TOKEN: 'owner-token',
    FOTA_ENABLED: 'true',
    FOTA_RELEASE_PUBLIC_KEY: '0'.repeat(128),
    EXPORTS: {},
  };
  return { sqlite, env, now };
}

describe('FOTA release manifest', () => {
  it('keeps API release operations behind all configuration gates', () => {
    expect(
      firmwareReleaseApiEnabled({
        FOTA_ENABLED: 'true',
        FOTA_RELEASE_PUBLIC_KEY: 'key',
        EXPORTS: {},
      } as any),
    ).toBe(true);
    expect(
      firmwareReleaseApiEnabled({
        FOTA_ENABLED: 'false',
        FOTA_RELEASE_PUBLIC_KEY: 'key',
        EXPORTS: {},
      } as any),
    ).toBe(false);
    expect(firmwareReleaseApiEnabled({ FOTA_ENABLED: 'true', EXPORTS: {} } as any)).toBe(false);
    expect(
      firmwareReleaseApiEnabled({ FOTA_ENABLED: 'true', FOTA_RELEASE_PUBLIC_KEY: 'key' } as any),
    ).toBe(false);
  });

  it('records only an authenticated device offer fetch and resets that evidence on reactivation', async () => {
    const { sqlite, env } = await firmwareFixture();
    try {
      const firstStatus = await app.request(
        `/api/firmware/devices/${deviceId}`,
        {
          headers: { Authorization: 'Bearer owner-token' },
        },
        env,
      );
      expect(firstStatus.status).toBe(200);
      expect(((await firstStatus.json()) as any).offer.last_fetched_at_ms).toBeNull();

      const unauthenticated = await app.request(
        `/v1/devices/${deviceId}/firmware-offer`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        },
        env,
      );
      expect(unauthenticated.status).toBe(401);
      expect(
        sqlite
          .prepare('SELECT last_fetched_at_ms FROM firmware_device_offers WHERE device_id=?')
          .get(deviceId),
      ).toMatchObject({ last_fetched_at_ms: null });

      const poll = await app.request(
        `/v1/devices/${deviceId}/firmware-offer`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
          body: '{}',
        },
        env,
      );
      expect(poll.status).toBe(200);
      expect((await poll.arrayBuffer()).byteLength).toBe(3);
      const fetchedAt = sqlite
        .prepare(
          'SELECT last_fetched_at_ms,offer_generation FROM firmware_device_offers WHERE device_id=?',
        )
        .get(deviceId) as { last_fetched_at_ms: number; offer_generation: string };
      expect(fetchedAt.last_fetched_at_ms).toBeGreaterThan(0);

      const activation = await app.request(
        `/api/devices/${deviceId}/firmware-offer`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer owner-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            release_id: 'a'.repeat(32),
            running_version: 1,
            trusted_boot_confirmed: true,
            trusted_boot_evidence: 'verified hardware trust-chain fixture',
          }),
        },
        env,
      );
      expect(activation.status).toBe(200);
      const reactivated = sqlite
        .prepare(
          'SELECT last_fetched_at_ms,offer_generation FROM firmware_device_offers WHERE device_id=?',
        )
        .get(deviceId) as { last_fetched_at_ms: number | null; offer_generation: string };
      expect(reactivated.last_fetched_at_ms).toBeNull();
      expect(reactivated.offer_generation).not.toBe(fetchedAt.offer_generation);
      const finalStatus = await app.request(
        `/api/firmware/devices/${deviceId}`,
        {
          headers: { Authorization: 'Bearer owner-token' },
        },
        env,
      );
      expect(((await finalStatus.json()) as any).offer.last_fetched_at_ms).toBeNull();

      env.FOTA_ENABLED = 'false';
      const revoke = await app.request(
        `/api/devices/${deviceId}/firmware-offer`,
        { method: 'DELETE', headers: { Authorization: 'Bearer owner-token' } },
        env,
      );
      expect(revoke.status).toBe(200);
      expect(
        sqlite
          .prepare('SELECT revoked_at_ms FROM firmware_device_offers WHERE device_id=?')
          .get(deviceId),
      ).toMatchObject({ revoked_at_ms: expect.any(Number) });
    } finally {
      sqlite.close();
    }
  });

  it('verifies the exact big-endian manifest and artifact, rejecting tampering, wrong keys, and expired releases', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const key = Buffer.concat([
      Buffer.from(jwk.x!, 'base64url'),
      Buffer.from(jwk.y!, 'base64url'),
    ]).toString('base64url');
    const image = testMcubootImage(),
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
    const mismatched = Buffer.from(wire);
    mismatched.writeUInt32BE(3, 8);
    sign('sha256', mismatched.subarray(0, 172), {
      key: privateKey,
      dsaEncoding: 'ieee-p1363',
    }).copy(mismatched, 172);
    expect(await verifyFirmwareRelease(mismatched, image, key, now)).toBeNull();
    const arbitraryBytes = Buffer.from('not a MCUboot image');
    expect(await verifyFirmwareRelease(wire, arbitraryBytes, key, now)).toBeNull();
    expect(
      await verifyFirmwareRelease(wire, image, Buffer.alloc(64).toString('base64url'), now),
    ).toBeNull();
    expect(await verifyFirmwareRelease(wire, image, key, now + 3600000)).toBeNull();
  });
});
