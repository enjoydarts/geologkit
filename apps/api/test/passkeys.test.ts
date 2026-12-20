import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generateKeyPairSync, createHash, randomBytes, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { describe, it, expect } from 'vitest';
import app, { type Env } from '../src/index';
import { digest } from '../src/digest';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = resolve(import.meta.dirname, '../migrations');
  for (const file of readdirSync(migrations).sort())
    sqlite.exec(readFileSync(resolve(migrations, file), 'utf8'));
  sqlite.exec("INSERT INTO owners VALUES ('owner',0)");
  const db = {
    prepare(sql: string) {
      return {
        bind(...v: any[]) {
          const stmt = sqlite.prepare(sql);
          const execute = () => ({ meta: { changes: stmt.run(...v).changes } });
          return {
            first: async <T>() => (stmt.get(...v) as T | undefined) ?? null,
            all: async <T>() => ({ results: stmt.all(...v) as T[] }),
            run: async () => execute(),
            execute,
          };
        },
      };
    },
    async batch(statements: any[]) {
      sqlite.exec('BEGIN');
      try {
        const out = statements.map((s) => s.execute());
        sqlite.exec('COMMIT');
        return out;
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
    },
  };
  const env: Env & { PASSKEY_ORIGIN: string } = {
    DB: db as unknown as D1Database,
    LOCAL_MODE: 'true',
    LOCAL_OWNER_ID: 'owner',
    LOCAL_OWNER_TOKEN: 'owner-token',
    PASSKEY_ORIGIN: 'https://app.geologkit.com',
  };
  const request = (
    path: string,
    method = 'GET',
    body?: unknown,
    auth?: string,
    origin = env.PASSKEY_ORIGIN,
  ) =>
    app.request(
      path,
      {
        method,
        headers: {
          ...(auth ? { Authorization: auth } : {}),
          'X-GeoLogKit-Origin': origin,
          'Content-Type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
    );
  return { sqlite, env, request };
}
const hash = (value: Buffer | string) => createHash('sha256').update(value).digest();
const client = (type: string, challenge: string) =>
  Buffer.from(
    JSON.stringify({ type, challenge, origin: 'https://app.geologkit.com', crossOrigin: false }),
  );

function registrationResponse(registration: {
  challenge_id: string;
  options: { challenge: string };
}) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }),
    id = randomBytes(16),
    id64 = id.toString('base64url');
  const cose = isoCBOR.encode(
    new Map([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwk.x!, 'base64url'))],
      [-3, new Uint8Array(Buffer.from(jwk.y!, 'base64url'))],
    ] as any),
  );
  const length = Buffer.alloc(2);
  length.writeUInt16BE(id.length);
  const authData = Buffer.concat([
    hash('app.geologkit.com'),
    Buffer.from([0x45]),
    Buffer.alloc(4),
    Buffer.alloc(16),
    length,
    id,
    cose,
  ]);
  const attestation = isoCBOR.encode(
    new Map([
      ['fmt', 'none'],
      ['authData', new Uint8Array(authData)],
      ['attStmt', new Map()],
    ] as any),
  );
  const register = {
    challenge_id: registration.challenge_id,
    label: 'synthetic',
    credential: {
      id: id64,
      rawId: id64,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        attestationObject: Buffer.from(attestation).toString('base64url'),
        clientDataJSON: client('webauthn.create', registration.options.challenge).toString(
          'base64url',
        ),
        transports: ['internal'],
      },
    },
  };
  return { register, privateKey, id64 };
}

describe('independent passkey authentication', () => {
  it('verifies a real synthetic ES256 authenticator ceremony, single-use challenges, and hashed revocable sessions', async () => {
    const { sqlite, request, env } = fixture();
    try {
      expect((await request('/api/owner/passkeys/options', 'POST', {})).status).toBe(401);
      expect(
        (await request('/api/auth/passkeys/options', 'POST', {}, undefined, 'https://wrong.test'))
          .status,
      ).toBe(403);
      const registration = await (
        await request('/api/owner/passkeys/options', 'POST', {}, 'Bearer owner-token')
      ).json();
      const { register, privateKey, id64 } = registrationResponse(registration);
      expect(
        (await request('/api/owner/passkeys/verify', 'POST', register, 'Bearer owner-token'))
          .status,
      ).toBe(201);
      expect(
        (await request('/api/owner/passkeys/verify', 'POST', register, 'Bearer owner-token'))
          .status,
      ).toBe(401);
      env.OWNER_AUTH_MODE = 'passkey';
      expect((await request('/api/devices', 'GET', undefined, 'Bearer owner-token')).status).toBe(
        401,
      );
      expect((await request('/api/auth/passkeys/status')).status).toBe(200);
      expect(await (await request('/api/auth/passkeys/status')).json()).toEqual({
        enabled: true,
        access_enabled: false,
        setup_enabled: false,
      });
      const login = await (await request('/api/auth/passkeys/options', 'POST', {})).json();
      const counter = Buffer.alloc(4);
      counter.writeUInt32BE(1);
      const assertion = Buffer.concat([hash('app.geologkit.com'), Buffer.from([5]), counter]);
      const clientData = client('webauthn.get', login.options.challenge);
      const signature = sign('sha256', Buffer.concat([assertion, hash(clientData)]), privateKey);
      const auth = {
        challenge_id: login.challenge_id,
        credential: {
          id: id64,
          rawId: id64,
          type: 'public-key',
          clientExtensionResults: {},
          response: {
            authenticatorData: assertion.toString('base64url'),
            clientDataJSON: clientData.toString('base64url'),
            signature: signature.toString('base64url'),
            userHandle: registration.options.user.id,
          },
        },
      };
      const logged = await request('/api/auth/passkeys/verify', 'POST', auth);
      expect(logged.status).toBe(200);
      const cookie = logged.headers.get('set-cookie')!;
      expect(cookie).toContain('HttpOnly; Secure; SameSite=Strict');
      const token = cookie.match(/__Host-geologkit_session=([A-Za-z0-9_-]+)/)![1];
      expect(sqlite.prepare('SELECT token_hash FROM passkey_sessions').get()).toMatchObject({
        token_hash: await digest(token),
      });
      expect((await request('/api/devices', 'GET', undefined, `Passkey ${token}`)).status).toBe(
        200,
      );
      expect(
        (
          await request(
            '/api/owner/passkeys/logout',
            'POST',
            {},
            `Passkey ${token}`,
            'https://wrong.test',
          )
        ).status,
      ).toBe(403);
      expect((await request('/api/auth/passkeys/verify', 'POST', auth)).status).toBe(401);
      expect(
        (await request('/api/owner/passkeys/logout', 'POST', {}, `Passkey ${token}`)).status,
      ).toBe(200);
      expect((await request('/api/devices', 'GET', undefined, `Passkey ${token}`)).status).toBe(
        401,
      );
    } finally {
      sqlite.close();
    }
  });
  it('rejects Access assertions before fetching signing keys in passkey-only mode', async () => {
    const { sqlite, env } = fixture();
    try {
      env.OWNER_AUTH_MODE = 'passkey';
      env.ACCESS_JWKS = 'https://invalid.example/jwks';
      env.ACCESS_ISSUER = 'https://invalid.example';
      env.ACCESS_AUDIENCE = 'test';
      const response = await app.request(
        '/api/devices',
        {
          headers: { 'Cf-Access-Jwt-Assertion': 'unused' },
        },
        env,
      );
      expect(response.status).toBe(401);
    } finally {
      sqlite.close();
    }
  });
  it('enrolls exactly the first passkey using a valid, expiring setup code', async () => {
    const { sqlite, request, env } = fixture();
    try {
      const owner = '7d295f1c-a209-43cf-8ae7-574cc044e4cf';
      const code = randomBytes(32).toString('base64url');
      const config = {
        owner_id: owner,
        code_sha256: await digest(code),
        expires_at_ms: Date.now() + 600000,
      };
      env.OWNER_AUTH_MODE = 'passkey';
      env.PASSKEY_SETUP_CONFIG = JSON.stringify(config);
      // An unrelated existing owner must never be replaced.
      expect((await request('/api/auth/passkeys/setup/options', 'POST', { code })).status).toBe(
        403,
      );
      sqlite.exec('DELETE FROM owners');
      expect((await (await request('/api/auth/passkeys/status')).json()).setup_enabled).toBe(true);
      expect(
        (
          await request('/api/auth/passkeys/setup/options', 'POST', {
            code: randomBytes(32).toString('base64url'),
          })
        ).status,
      ).toBe(401);
      env.PASSKEY_SETUP_CONFIG = JSON.stringify({ ...config, expires_at_ms: Date.now() - 1 });
      expect((await request('/api/auth/passkeys/setup/options', 'POST', { code })).status).toBe(
        403,
      );
      env.PASSKEY_SETUP_CONFIG = JSON.stringify(config);
      const response = await request('/api/auth/passkeys/setup/options', 'POST', { code });
      expect(response.status).toBe(200);
      const registration = await response.json();
      const { register } = registrationResponse(registration);
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM owners').get()).toMatchObject({ n: 0 });
      // A separately issued challenge must also stop working after the first success.
      const other = await (
        await request('/api/auth/passkeys/setup/options', 'POST', { code })
      ).json();
      const second = registrationResponse(other).register;
      const verified = await request('/api/auth/passkeys/setup/verify', 'POST', {
        ...register,
        code,
      });
      expect(verified.status).toBe(201);
      const cookie = verified.headers.get('set-cookie')!;
      expect(cookie).toContain('HttpOnly; Secure; SameSite=Strict');
      const session = cookie.match(/__Host-geologkit_session=([A-Za-z0-9_-]+)/)![1];
      expect((await request('/api/devices', 'GET', undefined, `Passkey ${session}`)).status).toBe(
        200,
      );
      expect(sqlite.prepare('SELECT id FROM owners').get()).toMatchObject({ id: owner });
      expect((await (await request('/api/auth/passkeys/status')).json()).setup_enabled).toBe(false);
      expect(
        (await request('/api/auth/passkeys/setup/verify', 'POST', { ...second, code })).status,
      ).toBe(403);
      expect((await request('/api/auth/passkeys/setup/options', 'POST', { code })).status).toBe(
        403,
      );
      sqlite.exec('UPDATE passkey_credentials SET revoked_at_ms=1');
      expect((await request('/api/auth/passkeys/setup/options', 'POST', { code })).status).toBe(
        403,
      );
    } finally {
      sqlite.close();
    }
  });
});
