import { calculateJwkThumbprint, exportJWK, importJWK, importSPKI, jwtVerify } from 'jose';

type DeviceIdentityDb = Pick<D1Database, 'prepare'>;
type DeviceKeyRow = {
  key_id: string;
  device_id: string;
  key_version: number;
  public_jwk: string;
  key_thumbprint: string;
  modem_issuer: string;
  modem_uuid: string;
  created_at_ms: number;
};

const maxTokenAgeSeconds = 300;
const clockToleranceSeconds = 10;
const emptyBodyHash = '47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU';
const modemIssuerPattern =
  /^(?:[A-Za-z0-9_-]{1,32}\.)?([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;
const noncePattern = /^[0-9a-f]{32}$/;

function b64UrlBytes(value: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < value.length; offset += 0x8000)
    binary += String.fromCharCode(
      ...value.subarray(offset, Math.min(offset + 0x8000, value.length)),
    );
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function decodeB64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length > 2048) return null;
  try {
    const base64 =
      value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
    const binary = atob(base64);
    const output = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) output[i] = binary.charCodeAt(i);
    return output;
  } catch {
    return null;
  }
}

function pemFromDer(der: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < der.length; offset += 0x8000)
    binary += String.fromCharCode(...der.subarray(offset, Math.min(offset + 0x8000, der.length)));
  const encoded =
    btoa(binary)
      .match(/.{1,64}/g)
      ?.join('\n') ?? '';
  return `-----BEGIN PUBLIC KEY-----\n${encoded}\n-----END PUBLIC KEY-----`;
}

export function runtimeDeviceAudience(
  method: string,
  routeSuffix: string,
  bodyHash: string,
  nonce: string,
) {
  return `geologkit:${method.toUpperCase()}:${routeSuffix}:${bodyHash}:${nonce}`;
}

export async function bodyHashBase64Url(body: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', body);
  return b64UrlBytes(new Uint8Array(hash));
}

export async function enrollDeviceIdentity(
  db: DeviceIdentityDb,
  deviceId: string,
  input: unknown,
  now = Date.now(),
) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return { ok: false as const, code: 'invalid_identity' };
  const body = input as Record<string, unknown>;
  if (
    Object.keys(body).some(
      (key) => !['public_key_spki_b64url', 'proof_nonce', 'proof_jwt'].includes(key),
    ) ||
    typeof body.public_key_spki_b64url !== 'string' ||
    typeof body.proof_nonce !== 'string' ||
    !noncePattern.test(body.proof_nonce) ||
    typeof body.proof_jwt !== 'string' ||
    body.proof_jwt.length > 2048
  )
    return { ok: false as const, code: 'invalid_identity' };

  const der = decodeB64Url(body.public_key_spki_b64url);
  if (!der || der.length < 80 || der.length > 256)
    return { ok: false as const, code: 'invalid_public_key' };
  let publicKey: CryptoKey;
  let jwk: Record<string, unknown>;
  let thumbprint: string;
  try {
    publicKey = await importSPKI(pemFromDer(der), 'ES256');
    jwk = (await exportJWK(publicKey)) as Record<string, unknown>;
    if (
      jwk.kty !== 'EC' ||
      jwk.crv !== 'P-256' ||
      typeof jwk.x !== 'string' ||
      typeof jwk.y !== 'string'
    )
      return { ok: false as const, code: 'invalid_public_key' };
    thumbprint = await calculateJwkThumbprint(jwk as unknown as JsonWebKey, 'sha256');
  } catch {
    return { ok: false as const, code: 'invalid_public_key' };
  }

  const expectedAudience = `geologkit:identity:${body.proof_nonce}`;
  let issuer: string;
  let modemUuid: string;
  try {
    const verified = await jwtVerify(body.proof_jwt, publicKey, {
      algorithms: ['ES256'],
      audience: expectedAudience,
      maxTokenAge: `${maxTokenAgeSeconds}s`,
      clockTolerance: clockToleranceSeconds,
      requiredClaims: ['iss', 'sub', 'aud', 'iat', 'exp'],
    });
    const { payload } = verified;
    const nowS = Math.floor(now / 1000);
    if (
      payload.sub !== deviceId ||
      typeof payload.iss !== 'string' ||
      typeof payload.aud !== 'string' ||
      payload.aud !== expectedAudience ||
      !Number.isSafeInteger(payload.iat) ||
      !Number.isSafeInteger(payload.exp) ||
      (payload.iat as number) > nowS + clockToleranceSeconds ||
      (payload.exp as number) <= nowS ||
      (payload.exp as number) - (payload.iat as number) > maxTokenAgeSeconds
    )
      return { ok: false as const, code: 'invalid_identity_proof' };
    const match = payload.iss.match(modemIssuerPattern);
    if (!match) return { ok: false as const, code: 'invalid_identity_proof' };
    issuer = payload.iss;
    modemUuid = match[1].toLowerCase();
  } catch {
    return { ok: false as const, code: 'invalid_identity_proof' };
  }

  const active = await db
    .prepare(
      `SELECT * FROM device_auth_keys
    WHERE device_id=? AND revoked_at_ms IS NULL`,
    )
    .bind(deviceId)
    .first<DeviceKeyRow>();
  if (active) {
    return active.key_thumbprint === thumbprint && active.modem_issuer === issuer
      ? {
          ok: true as const,
          duplicate: true,
          key_version: active.key_version,
          enrolled_at_ms: active.created_at_ms,
        }
      : { ok: false as const, code: 'identity_already_bound' };
  }

  const version = await db
    .prepare(
      `SELECT COALESCE(MAX(key_version),0)+1 AS next_version
    FROM device_auth_keys WHERE device_id=?`,
    )
    .bind(deviceId)
    .first<{ next_version: number }>();
  const keyId = crypto.randomUUID();
  try {
    await db
      .prepare(
        `INSERT INTO device_auth_keys
      (key_id,device_id,key_version,public_jwk,key_thumbprint,modem_issuer,modem_uuid,created_at_ms)
      VALUES(?,?,?,?,?,?,?,?)`,
      )
      .bind(
        keyId,
        deviceId,
        version?.next_version ?? 1,
        JSON.stringify(jwk),
        thumbprint,
        issuer,
        modemUuid,
        now,
      )
      .run();
  } catch {
    const raced = await db
      .prepare('SELECT * FROM device_auth_keys WHERE device_id=? AND revoked_at_ms IS NULL')
      .bind(deviceId)
      .first<DeviceKeyRow>();
    if (raced?.key_thumbprint === thumbprint && raced.modem_issuer === issuer)
      return {
        ok: true as const,
        duplicate: true,
        key_version: raced.key_version,
        enrolled_at_ms: raced.created_at_ms,
      };
    return { ok: false as const, code: 'identity_already_bound' };
  }
  return {
    ok: true as const,
    duplicate: false,
    key_version: version?.next_version ?? 1,
    enrolled_at_ms: now,
  };
}

export async function authenticateDeviceJwt(
  db: DeviceIdentityDb,
  deviceId: string,
  token: string,
  method: string,
  routeSuffix: string,
  body: Uint8Array,
  now = Date.now(),
) {
  if (token.length > 2048 || token.length < 80) return false;
  const keyRow = await db
    .prepare(
      `SELECT public_jwk,modem_issuer FROM device_auth_keys
    WHERE device_id=? AND revoked_at_ms IS NULL`,
    )
    .bind(deviceId)
    .first<{ public_jwk: string; modem_issuer: string }>();
  if (!keyRow) return false;

  let payload;
  try {
    const key = await importJWK(JSON.parse(keyRow.public_jwk), 'ES256');
    ({ payload } = await jwtVerify(token, key, {
      algorithms: ['ES256'],
      issuer: keyRow.modem_issuer,
      maxTokenAge: `${maxTokenAgeSeconds}s`,
      clockTolerance: clockToleranceSeconds,
      requiredClaims: ['iss', 'sub', 'aud', 'iat', 'exp'],
    }));
  } catch {
    return false;
  }

  const nowS = Math.floor(now / 1000);
  if (
    payload.sub !== deviceId ||
    typeof payload.iss !== 'string' ||
    payload.iss !== keyRow.modem_issuer ||
    typeof payload.aud !== 'string' ||
    !Number.isSafeInteger(payload.iat) ||
    !Number.isSafeInteger(payload.exp) ||
    (payload.iat as number) > nowS + clockToleranceSeconds ||
    (payload.exp as number) <= nowS ||
    (payload.exp as number) - (payload.iat as number) > maxTokenAgeSeconds
  )
    return false;
  const nonce = payload.aud.split(':').at(-1) ?? '';
  if (!noncePattern.test(nonce)) return false;
  const bodyHash = await bodyHashBase64Url(body);
  const expectedAudience = runtimeDeviceAudience(method, routeSuffix, bodyHash, nonce);
  if (payload.aud !== expectedAudience) return false;

  const nonceHash = await (async () => {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(nonce));
    return Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, '0')).join(
      '',
    );
  })();
  const expiryMs = (payload.exp as number) * 1000;
  // Retain only unexpired nonces. The indexed, limited purge bounds write work
  // while not weakening expiration checks for any accepted JWT.
  await db
    .prepare(
      `DELETE FROM device_auth_replays WHERE rowid IN (
      SELECT rowid FROM device_auth_replays WHERE expires_at_ms<=? ORDER BY expires_at_ms LIMIT 64
    )`,
    )
    .bind(now)
    .run();
  const inserted = await db
    .prepare(
      `INSERT INTO device_auth_replays(device_id,nonce_hash,expires_at_ms,created_at_ms)
      VALUES(?,?,?,?) ON CONFLICT(device_id,nonce_hash) DO NOTHING`,
    )
    .bind(deviceId, nonceHash, expiryMs, now)
    .run();
  return inserted.meta.changes === 1;
}

export const deviceJwtEmptyBodyHash = emptyBodyHash;
