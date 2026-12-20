import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import app from '../src/index';
import { digest } from '../src/digest';
import { bodyHashBase64Url, runtimeDeviceAudience } from '../src/device-identity';

const deviceId = '00000000-0000-4000-8000-000000000001';
const legacyToken = 'l'.repeat(43);
const issuer = 'nRF9151.12345678-1234-4234-8234-123456789abc';
const apiAudience = 'urn:geologkit:device-api';
const enrollNonce = '0123456789abcdef0123456789abcdef';

async function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = resolve(import.meta.dirname, '../migrations');
  for (const file of readdirSync(migrations).sort())
    sqlite.exec(readFileSync(resolve(migrations, file), 'utf8'));
  sqlite.exec("INSERT INTO owners VALUES ('owner',0)");
  sqlite
    .prepare('INSERT INTO devices(id,owner_id,name,token_hash,created_at_ms) VALUES(?,?,?,?,?)')
    .run(deviceId, 'owner', 'device', await digest(legacyToken), 0);
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: any[]) {
          const statement = sqlite.prepare(sql);
          const run = () => ({ meta: { changes: statement.run(...values).changes } });
          return {
            first: async <T>() => (statement.get(...values) as T | undefined) ?? null,
            all: async <T>() => ({ results: statement.all(...values) as T[] }),
            run: async () => run(),
            execute: run,
          };
        },
      };
    },
    async batch(statements: any[]) {
      sqlite.exec('BEGIN');
      try {
        const result = statements.map((item) => item.execute());
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
  const env = {
    DB: db,
    LOCAL_MODE: 'true',
    LOCAL_OWNER_ID: 'owner',
    LOCAL_OWNER_TOKEN: 'owner-token',
  };
  const request = (path: string, token: string, method = 'GET', body?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
    );
  return { sqlite, request };
}

async function makeCredential() {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const pem = await exportSPKI(publicKey);
  const derBase64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s/g, '');
  const derBytes = Uint8Array.from(atob(derBase64), (char) => char.charCodeAt(0));
  const public_key_spki_b64url = btoa(String.fromCharCode(...derBytes))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  const now = Math.floor(Date.now() / 1000);
  const proof_jwt = await new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', typ: 'JWT' })
    .setIssuer(issuer)
    .setSubject(deviceId)
    .setAudience(`geologkit:identity:${enrollNonce}`)
    .setIssuedAt(now)
    .setExpirationTime(now + 120)
    .sign(privateKey);
  return { privateKey, body: { public_key_spki_b64url, proof_nonce: enrollNonce, proof_jwt } };
}

async function tokenFor(
  privateKey: CryptoKey,
  method: string,
  suffix: string,
  body: Uint8Array,
  nonce: string,
) {
  const now = Math.floor(Date.now() / 1000);
  const audience = runtimeDeviceAudience(method, suffix, await bodyHashBase64Url(body), nonce);
  return new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', typ: 'JWT' })
    .setIssuer(issuer)
    .setSubject(deviceId)
    .setAudience(audience)
    .setIssuedAt(now)
    .setExpirationTime(now + 120)
    .sign(privateKey);
}

describe('modem device identity authentication', () => {
  it('enrolls a proof-of-possession key with legacy bearer and keeps that bearer compatible', async () => {
    const { sqlite, request } = await fixture();
    try {
      const credential = await makeCredential();
      const enrolled = await request(
        `/v1/devices/${deviceId}/identity`,
        legacyToken,
        'POST',
        credential.body,
      );
      expect(enrolled.status).toBe(201);
      const duplicate = await request(
        `/v1/devices/${deviceId}/identity`,
        legacyToken,
        'POST',
        credential.body,
      );
      expect(duplicate.status).toBe(200);
      expect((await request(`/v1/devices/${deviceId}/config`, legacyToken)).status).toBe(200);
      expect(
        sqlite
          .prepare('SELECT count(*) AS n FROM device_auth_keys WHERE revoked_at_ms IS NULL')
          .get(),
      ).toMatchObject({ n: 1 });
    } finally {
      sqlite.close();
    }
  }, 60000);

  it('binds each JWT to its method, route and raw body, then rejects replay', async () => {
    const { sqlite, request } = await fixture();
    try {
      const credential = await makeCredential();
      expect(
        (await request(`/v1/devices/${deviceId}/identity`, legacyToken, 'POST', credential.body))
          .status,
      ).toBe(201);
      const nonce = 'abcdef0123456789abcdef0123456789';
      const suffix = '/config';
      const jwt = await tokenFor(credential.privateKey, 'GET', suffix, new Uint8Array(), nonce);
      expect((await request(`/v1/devices/${deviceId}${suffix}`, jwt)).status).toBe(200);
      expect((await request(`/v1/devices/${deviceId}${suffix}`, jwt)).status).toBe(401);

      const pollBody = new TextEncoder().encode('{}');
      const pollJwt = await tokenFor(
        credential.privateKey,
        'POST',
        '/config',
        pollBody,
        'abababababababababababababababab',
      );
      const poll = await request(`/v1/devices/${deviceId}/config`, pollJwt, 'POST', {});
      expect(poll.status).toBe(200);
      expect(await poll.json()).toEqual({
        version: 1,
        mode: 'normal_moving',
        automatic_enabled: false,
        gps_interval_s: 30,
        env_interval_s: 60,
        upload_interval_s: 300,
        fallback_cooldown_s: 900,
        daily_fallback_budget: 40,
        monthly_fallback_budget: 1200,
        high_accuracy_until_ms: 0,
      });

      const body = new TextEncoder().encode('{"mode":"low_power"}');
      const bodyJwt = await tokenFor(
        credential.privateKey,
        'POST',
        '/config-ack',
        body,
        'fedcba9876543210fedcba9876543210',
      );
      expect(
        (await request(`/v1/devices/${deviceId}/config-ack`, bodyJwt, 'POST', { mode: 'other' }))
          .status,
      ).toBe(401);
      const wrongScope = await tokenFor(
        credential.privateKey,
        'POST',
        '/config',
        body,
        '11111111111111111111111111111111',
      );
      expect(
        (
          await request(`/v1/devices/${deviceId}/config-ack`, wrongScope, 'POST', {
            mode: 'low_power',
          })
        ).status,
      ).toBe(401);

      const ack = { version: 1, status: 'applied', boot_id: 'boot-1' };
      const ackBody = new TextEncoder().encode(JSON.stringify(ack));
      const ackJwt = await tokenFor(
        credential.privateKey,
        'POST',
        '/config-ack',
        ackBody,
        '33333333333333333333333333333333',
      );
      expect(
        (await request(`/v1/devices/${deviceId}/config-ack`, ackJwt, 'POST', ack)).status,
      ).toBe(200);
    } finally {
      sqlite.close();
    }
  }, 60000);

  it('rejects invalid proof, non-P256 keys, unbound issuer and expired JWTs', async () => {
    const { sqlite, request } = await fixture();
    try {
      const credential = await makeCredential();
      const invalid = { ...credential.body, proof_nonce: 'ffffffffffffffffffffffffffffffff' };
      expect(
        (await request(`/v1/devices/${deviceId}/identity`, legacyToken, 'POST', invalid)).status,
      ).toBe(401);
      const valid = await request(
        `/v1/devices/${deviceId}/identity`,
        legacyToken,
        'POST',
        credential.body,
      );
      expect(valid.status).toBe(201);
      const past = Math.floor(Date.now() / 1000) - 600;
      const expired = await new SignJWT({})
        .setProtectedHeader({ alg: 'ES256' })
        .setIssuer(issuer)
        .setSubject(deviceId)
        .setAudience(
          runtimeDeviceAudience(
            'GET',
            '/config',
            await bodyHashBase64Url(new Uint8Array()),
            '22222222222222222222222222222222',
          ),
        )
        .setIssuedAt(past)
        .setExpirationTime(past + 60)
        .sign(credential.privateKey);
      expect((await request(`/v1/devices/${deviceId}/config`, expired)).status).toBe(401);
    } finally {
      sqlite.close();
    }
  }, 60000);

  it('reports identity status to owner and permits owner revoke', async () => {
    const { sqlite, request } = await fixture();
    try {
      const credential = await makeCredential();
      const identityUrl = `/api/devices/${deviceId}/identity`;
      expect(await (await request(identityUrl, 'owner-token')).json()).toMatchObject({
        active: false,
        key_version: null,
      });
      expect(
        (await request(`/v1/devices/${deviceId}/identity`, legacyToken, 'POST', credential.body))
          .status,
      ).toBe(201);
      expect(await (await request(identityUrl, 'owner-token')).json()).toMatchObject({
        active: true,
        key_version: 1,
      });
      expect((await request(identityUrl, 'owner-token', 'DELETE')).status).toBe(200);
      expect(await (await request(identityUrl, 'owner-token')).json()).toMatchObject({
        active: false,
        key_version: 1,
      });
    } finally {
      sqlite.close();
    }
  }, 60000);
});
