import { Hono } from 'hono';
import { z } from 'zod';
import type { RegistrationResponseJSON, AuthenticationResponseJSON } from '@simplewebauthn/server';
import { digest } from './digest';
import type { Env, Vars } from './index';
import { readBoundedJson } from './bounded-json';

const SESSION_MS = 7 * 86400000,
  CHALLENGE_MS = 300000;
export const SESSION_COOKIE = '__Host-geologkit_session';
const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const decode = (value: string) =>
  Uint8Array.from(
    atob(
      value
        .replace(/-/g, '+')
        .replace(/_/g, '/')
        .padEnd(Math.ceil(value.length / 4) * 4, '='),
    ),
    (x) => x.charCodeAt(0),
  );
const tokenSchema = /^[A-Za-z0-9_-]{43}$/;
const credentialId = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[A-Za-z0-9_-]+$/);
const handleFor = async (owner: string) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(owner)));
function rp(env: Env) {
  if (!env.PASSKEY_ORIGIN) return null;
  try {
    const url = new URL(env.PASSKEY_ORIGIN);
    return url.protocol === 'https:' && url.origin === env.PASSKEY_ORIGIN
      ? { origin: url.origin, rpID: url.hostname }
      : null;
  } catch {
    return null;
  }
}
export function passkeySessionToken(header: string | undefined) {
  const token = header?.match(/^Passkey ([A-Za-z0-9_-]{43})$/)?.[1];
  return token && tokenSchema.test(token) ? token : null;
}
export async function authenticatePasskeySession(
  env: Env,
  header: string | undefined,
  now = Date.now(),
) {
  if (!rp(env)) return null;
  const token = passkeySessionToken(header);
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT s.owner_id FROM passkey_sessions s JOIN passkey_credentials p ON p.id=s.credential_id AND p.owner_id=s.owner_id AND p.revoked_at_ms IS NULL WHERE s.token_hash=? AND s.revoked_at_ms IS NULL AND s.expires_at_ms>?`,
  )
    .bind(await digest(token), now)
    .first<{ owner_id: string }>();
  return row?.owner_id ?? null;
}
export async function consumePasskeyChallenge(
  db: D1Database,
  id: string,
  purpose: 'register' | 'authenticate',
  owner: string | null,
  now = Date.now(),
  setupBinding: string | null = null,
) {
  const result = await db
    .prepare(
      `UPDATE passkey_challenges SET used_at_ms=? WHERE id=? AND purpose=? AND owner_id IS ? AND used_at_ms IS NULL AND expires_at_ms>? AND setup_binding IS ? RETURNING challenge`,
    )
    .bind(now, id, purpose, owner, now, setupBinding)
    .first<{ challenge: string }>();
  return result?.challenge ?? null;
}
async function limit(db: D1Database, subject: string, max: number) {
  const bucket = Math.floor(Date.now() / 60000) * 60000;
  const result = await db
    .prepare(
      `INSERT INTO passkey_rate_limits(subject,bucket_ms,requests) VALUES(?,?,1) ON CONFLICT(subject) DO UPDATE SET bucket_ms=excluded.bucket_ms,requests=CASE WHEN passkey_rate_limits.bucket_ms=excluded.bucket_ms THEN requests+1 ELSE 1 END WHERE passkey_rate_limits.bucket_ms<>excluded.bucket_ms OR passkey_rate_limits.requests<?`,
    )
    .bind(subject, bucket, max)
    .run();
  return result.meta.changes === 1;
}
type CredentialRow = {
  id: string;
  owner_id: string;
  user_handle: string;
  public_key_b64url: string;
  counter: number;
  label: string;
  device_type: string;
  backed_up: number;
  created_at_ms: number;
  last_used_at_ms: number | null;
};
const list = async (db: D1Database, owner: string) =>
  (
    await db
      .prepare(
        `SELECT id,label,device_type,backed_up,created_at_ms,last_used_at_ms FROM passkey_credentials WHERE owner_id=? AND revoked_at_ms IS NULL ORDER BY created_at_ms,id LIMIT 20`,
      )
      .bind(owner)
      .all()
  ).results;
const responseSchema = z.strictObject({
  challenge_id: z.string().uuid(),
  credential: z
    .object({
      id: credentialId,
      rawId: credentialId,
      type: z.literal('public-key'),
      response: z.record(z.string(), z.unknown()),
      clientExtensionResults: z.record(z.string(), z.unknown()),
    })
    .passthrough(),
});
const registrationSchema = responseSchema.extend({ label: z.string().trim().min(1).max(80) });
const setupCode = z.string().regex(tokenSchema);
const setupConfigSchema = z.strictObject({
  owner_id: z.string().uuid(),
  code_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  expires_at_ms: z.number().int().positive(),
});
type SetupConfig = z.infer<typeof setupConfigSchema>;
function setupConfig(env: Env): SetupConfig | null {
  if (env.OWNER_AUTH_MODE !== 'passkey' || !rp(env) || !env.PASSKEY_SETUP_CONFIG) return null;
  try {
    const parsed = setupConfigSchema.safeParse(JSON.parse(env.PASSKEY_SETUP_CONFIG));
    return parsed.success && parsed.data.expires_at_ms > Date.now() ? parsed.data : null;
  } catch {
    return null;
  }
}
async function setupAvailable(env: Env, config: SetupConfig | null) {
  if (!config) return false;
  const row = await env.DB.prepare(
    `SELECT 1 AS available WHERE NOT EXISTS (SELECT 1 FROM passkey_credentials) AND NOT EXISTS (SELECT 1 FROM owners WHERE id<>?)`,
  )
    .bind(config.owner_id)
    .first<{ available: number }>();
  return row?.available === 1;
}
async function validSetupCode(code: string, config: SetupConfig) {
  const actual = await digest(code);
  let mismatch = 0;
  for (let i = 0; i < 64; i++) mismatch |= actual.charCodeAt(i) ^ config.code_sha256.charCodeAt(i);
  return mismatch === 0;
}
const setupBinding = (config: SetupConfig) =>
  digest(JSON.stringify([config.owner_id, config.code_sha256, config.expires_at_ms]));
const publicRoutes = new Hono<{ Bindings: Env; Variables: Vars }>(),
  ownerRoutes = new Hono<{ Bindings: Env; Variables: Vars }>();
function allowed(c: import('hono').Context) {
  const settings = rp(c.env);
  return settings &&
    (c.req.header('X-GeoLogKit-Origin') === settings.origin ||
      c.req.header('Origin') === settings.origin)
    ? settings
    : null;
}
const error = (
  c: import('hono').Context,
  code: string,
  status: 400 | 401 | 403 | 404 | 409 | 429 | 503,
) => c.json({ code, request_id: crypto.randomUUID() }, status);
async function createChallenge(
  db: D1Database,
  owner: string | null,
  purpose: 'register' | 'authenticate',
  challenge: string,
  binding: string | null = null,
) {
  const id = crypto.randomUUID(),
    now = Date.now();
  await db.batch([
    db
      .prepare(
        'DELETE FROM passkey_challenges WHERE id IN (SELECT id FROM passkey_challenges WHERE expires_at_ms<? LIMIT 100)',
      )
      .bind(now),
    db
      .prepare(
        'INSERT INTO passkey_challenges(id,owner_id,purpose,challenge,expires_at_ms,created_at_ms,setup_binding) VALUES(?,?,?,?,?,?,?)',
      )
      .bind(id, owner, purpose, challenge, now + CHALLENGE_MS, now, binding),
  ]);
  return id;
}
// These routes are mounted before the Access/owner middleware. The login
// ceremony itself verifies a registered authenticator and creates a session.
publicRoutes.get('/api/auth/passkeys/status', async (c) =>
  c.json({
    enabled: Boolean(rp(c.env)),
    access_enabled:
      c.env.OWNER_AUTH_MODE !== 'passkey' &&
      Boolean(c.env.ACCESS_JWKS && c.env.ACCESS_ISSUER && c.env.ACCESS_AUDIENCE),
    setup_enabled: await setupAvailable(c.env, setupConfig(c.env)),
  }),
);
async function registrationOptions(
  settings: NonNullable<ReturnType<typeof rp>>,
  owner: string,
  existing: Awaited<ReturnType<typeof list>>,
) {
  const { generateRegistrationOptions } = await import('@simplewebauthn/server');
  return generateRegistrationOptions({
    rpName: 'GeoLogKit',
    rpID: settings.rpID,
    userName: `GeoLogKit ${owner.slice(0, 8)}`,
    userID: await handleFor(owner),
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    supportedAlgorithmIDs: [-7, -257],
    excludeCredentials: existing.map((row) => ({ id: String(row.id) })),
    timeout: 120000,
  });
}
async function verifiedRegistration(
  settings: NonNullable<ReturnType<typeof rp>>,
  response: z.infer<typeof registrationSchema>['credential'],
  challenge: string,
) {
  try {
    const { verifyRegistrationResponse } = await import('@simplewebauthn/server');
    const result = await verifyRegistrationResponse({
      response: response as unknown as RegistrationResponseJSON,
      expectedChallenge: challenge,
      expectedOrigin: settings.origin,
      expectedRPID: settings.rpID,
      requireUserVerification: true,
      supportedAlgorithmIDs: [-7, -257],
    });
    return result.verified ? (result.registrationInfo ?? null) : null;
  } catch {
    return null;
  }
}
function setSessionCookie(c: import('hono').Context, token: string) {
  c.header(
    'Set-Cookie',
    `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_MS / 1000}`,
  );
}
publicRoutes.post('/api/auth/passkeys/setup/options', async (c) => {
  const settings = allowed(c),
    config = setupConfig(c.env);
  if (!settings || !config || !(await setupAvailable(c.env, config)))
    return error(c, 'setup_unavailable', 403);
  if (!(await limit(c.env.DB, 'setup-options', 6))) return error(c, 'rate_limited', 429);
  const input = z
    .strictObject({ code: setupCode })
    .safeParse(await readBoundedJson(c.req.raw, 512));
  if (!input.success || !(await validSetupCode(input.data.code, config)))
    return error(c, 'setup_invalid', 401);
  const options = await registrationOptions(settings, config.owner_id, []);
  // A fresh database has no owner row yet. Bind the challenge to the setup
  // configuration without creating an owner until verification succeeds.
  const challenge_id = await createChallenge(
    c.env.DB,
    null,
    'register',
    options.challenge,
    await setupBinding(config),
  );
  return c.json({ challenge_id, options });
});
publicRoutes.post('/api/auth/passkeys/setup/verify', async (c) => {
  const settings = allowed(c),
    config = setupConfig(c.env);
  if (!settings || !config || !(await setupAvailable(c.env, config)))
    return error(c, 'setup_unavailable', 403);
  if (!(await limit(c.env.DB, 'setup-verify', 6))) return error(c, 'rate_limited', 429);
  const input = registrationSchema
    .extend({ code: setupCode })
    .safeParse(await readBoundedJson(c.req.raw, 32768));
  if (!input.success || !(await validSetupCode(input.data.code, config)))
    return error(c, 'setup_invalid', 401);
  const challenge = await consumePasskeyChallenge(
    c.env.DB,
    input.data.challenge_id,
    'register',
    null,
    Date.now(),
    await setupBinding(config),
  );
  if (!challenge) return error(c, 'challenge_expired', 401);
  const info = await verifiedRegistration(settings, input.data.credential, challenge);
  if (!info) return error(c, 'passkey_invalid', 401);
  const now = Date.now();
  if (now >= config.expires_at_ms) return error(c, 'setup_unavailable', 403);
  const owner = config.owner_id;
  const { credential, credentialDeviceType, credentialBackedUp } = info;
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const batch = await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO owners(id,created_at_ms) SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM owners) AND NOT EXISTS (SELECT 1 FROM passkey_credentials) ON CONFLICT(id) DO NOTHING`,
    ).bind(owner, now),
    c.env.DB.prepare(
      `INSERT INTO passkey_credentials(id,owner_id,user_handle,public_key_b64url,counter,label,device_type,backed_up,created_at_ms) SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM passkey_credentials) AND EXISTS (SELECT 1 FROM owners WHERE id=?) AND NOT EXISTS (SELECT 1 FROM owners WHERE id<>?) ON CONFLICT(id) DO NOTHING`,
    ).bind(
      credential.id,
      owner,
      base64url(await handleFor(owner)),
      base64url(credential.publicKey),
      credential.counter,
      input.data.label,
      credentialDeviceType,
      credentialBackedUp ? 1 : 0,
      now,
      owner,
      owner,
    ),
    c.env.DB.prepare(
      `INSERT INTO passkey_sessions(token_hash,owner_id,credential_id,created_at_ms,expires_at_ms) SELECT ?,owner_id,id,?,? FROM passkey_credentials WHERE id=? AND owner_id=? AND changes()=1`,
    ).bind(await digest(token), now, now + SESSION_MS, credential.id, owner),
  ]);
  if (batch[1]?.meta.changes !== 1 || batch[2]?.meta.changes !== 1)
    return error(c, 'setup_unavailable', 409);
  setSessionCookie(c, token);
  return c.json({ ok: true }, 201);
});
publicRoutes.post('/api/auth/passkeys/options', async (c) => {
  const settings = allowed(c);
  if (!settings) return error(c, 'passkey_unavailable', 403);
  if (!(await limit(c.env.DB, 'authentication', 60))) return error(c, 'rate_limited', 429);
  const { generateAuthenticationOptions } = await import('@simplewebauthn/server');
  const options = await generateAuthenticationOptions({
    rpID: settings.rpID,
    userVerification: 'required',
    timeout: 120000,
  });
  const challenge_id = await createChallenge(c.env.DB, null, 'authenticate', options.challenge);
  return c.json({ challenge_id, options });
});
publicRoutes.post('/api/auth/passkeys/verify', async (c) => {
  const settings = allowed(c);
  if (!settings) return error(c, 'passkey_unavailable', 403);
  if (!(await limit(c.env.DB, 'verification', 60))) return error(c, 'rate_limited', 429);
  if (Number(c.req.header('Content-Length') ?? 0) > 32768) return error(c, 'invalid_response', 400);
  const input = responseSchema.safeParse(await readBoundedJson(c.req.raw, 32768));
  if (!input.success) return error(c, 'invalid_response', 400);
  const challenge = await consumePasskeyChallenge(
    c.env.DB,
    input.data.challenge_id,
    'authenticate',
    null,
  );
  if (!challenge) return error(c, 'challenge_expired', 401);
  const stored = await c.env.DB.prepare(
    'SELECT * FROM passkey_credentials WHERE id=? AND revoked_at_ms IS NULL',
  )
    .bind(input.data.credential.id)
    .first<CredentialRow>();
  if (!stored) return error(c, 'passkey_invalid', 401);
  const response = input.data.credential as unknown as AuthenticationResponseJSON;
  if (response.response.userHandle && response.response.userHandle !== stored.user_handle)
    return error(c, 'passkey_invalid', 401);
  let verified;
  try {
    const { verifyAuthenticationResponse } = await import('@simplewebauthn/server');
    verified = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: settings.origin,
      expectedRPID: settings.rpID,
      credential: {
        id: stored.id,
        publicKey: decode(stored.public_key_b64url),
        counter: stored.counter,
      },
      requireUserVerification: true,
    });
  } catch {
    return error(c, 'passkey_invalid', 401);
  }
  if (!verified.verified) return error(c, 'passkey_invalid', 401);
  const now = Date.now(),
    token = base64url(crypto.getRandomValues(new Uint8Array(32))),
    hash = await digest(token);
  const batch = await c.env.DB.batch([
    c.env.DB.prepare(
      'UPDATE passkey_credentials SET counter=?,device_type=?,backed_up=?,last_used_at_ms=? WHERE id=? AND counter=? AND revoked_at_ms IS NULL',
    ).bind(
      verified.authenticationInfo.newCounter,
      verified.authenticationInfo.credentialDeviceType,
      verified.authenticationInfo.credentialBackedUp ? 1 : 0,
      now,
      stored.id,
      stored.counter,
    ),
    c.env.DB.prepare(
      `INSERT INTO passkey_sessions(token_hash,owner_id,credential_id,created_at_ms,expires_at_ms) SELECT ?,owner_id,id,?,? FROM passkey_credentials WHERE id=? AND revoked_at_ms IS NULL AND counter=? AND last_used_at_ms=? AND changes()=1`,
    ).bind(hash, now, now + SESSION_MS, stored.id, verified.authenticationInfo.newCounter, now),
  ]);
  if (!batch[0]?.meta.changes || !batch[1]?.meta.changes) return error(c, 'passkey_invalid', 401);
  setSessionCookie(c, token);
  return c.json({ ok: true });
});
ownerRoutes.get('/api/owner/passkeys', async (c) =>
  c.json({ enabled: Boolean(rp(c.env)), credentials: await list(c.env.DB, c.get('ownerId')) }),
);
ownerRoutes.post('/api/owner/passkeys/options', async (c) => {
  const settings = allowed(c);
  if (!settings) return error(c, 'passkey_unavailable', 403);
  const owner = c.get('ownerId');
  if (!(await limit(c.env.DB, `register:${owner}`, 5))) return error(c, 'rate_limited', 429);
  const existing = await list(c.env.DB, owner);
  if (existing.length >= 20) return error(c, 'credential_limit', 409);
  const options = await registrationOptions(settings, owner, existing);
  const challenge_id = await createChallenge(c.env.DB, owner, 'register', options.challenge);
  return c.json({ challenge_id, options });
});
ownerRoutes.post('/api/owner/passkeys/verify', async (c) => {
  const settings = allowed(c);
  if (!settings) return error(c, 'passkey_unavailable', 403);
  const owner = c.get('ownerId');
  if (!(await limit(c.env.DB, `register-verify:${owner}`, 5))) return error(c, 'rate_limited', 429);
  if (Number(c.req.header('Content-Length') ?? 0) > 32768) return error(c, 'invalid_response', 400);
  const input = registrationSchema.safeParse(await readBoundedJson(c.req.raw, 32768));
  if (!input.success) return error(c, 'invalid_response', 400);
  const challenge = await consumePasskeyChallenge(
    c.env.DB,
    input.data.challenge_id,
    'register',
    owner,
  );
  if (!challenge) return error(c, 'challenge_expired', 401);
  const info = await verifiedRegistration(settings, input.data.credential, challenge);
  if (!info) return error(c, 'passkey_invalid', 401);
  const { credential, credentialDeviceType, credentialBackedUp } = info;
  const saved = await c.env.DB.prepare(
    `INSERT INTO passkey_credentials(id,owner_id,user_handle,public_key_b64url,counter,label,device_type,backed_up,created_at_ms) SELECT ?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM passkey_credentials WHERE owner_id=? AND revoked_at_ms IS NULL)<20 ON CONFLICT(id) DO NOTHING`,
  )
    .bind(
      credential.id,
      owner,
      base64url(await handleFor(owner)),
      base64url(credential.publicKey),
      credential.counter,
      input.data.label,
      credentialDeviceType,
      credentialBackedUp ? 1 : 0,
      Date.now(),
      owner,
    )
    .run();
  if (!saved.meta.changes) return error(c, 'credential_exists_or_limit', 409);
  return c.json({ credentials: await list(c.env.DB, owner) }, 201);
});
ownerRoutes.delete('/api/owner/passkeys/:id', async (c) => {
  if (!allowed(c)) return error(c, 'passkey_unavailable', 403);
  const owner = c.get('ownerId'),
    id = c.req.param('id'),
    now = Date.now();
  const result = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE passkey_credentials SET revoked_at_ms=? WHERE id=? AND owner_id=? AND revoked_at_ms IS NULL AND (SELECT COUNT(*) FROM passkey_credentials WHERE owner_id=? AND revoked_at_ms IS NULL)>1`,
    ).bind(now, id, owner, owner),
    c.env.DB.prepare(
      'UPDATE passkey_sessions SET revoked_at_ms=? WHERE credential_id=? AND owner_id=? AND revoked_at_ms IS NULL AND EXISTS(SELECT 1 FROM passkey_credentials WHERE id=? AND owner_id=? AND revoked_at_ms=?)',
    ).bind(now, id, owner, id, owner, now),
  ]);
  if (!result[0]?.meta.changes) return error(c, 'credential_not_found_or_last', 409);
  return c.json({ credentials: await list(c.env.DB, owner) });
});
ownerRoutes.post('/api/owner/passkeys/logout', async (c) => {
  if (!allowed(c)) return error(c, 'passkey_unavailable', 403);
  const token = passkeySessionToken(c.req.header('Authorization'));
  if (token)
    await c.env.DB.prepare(
      'UPDATE passkey_sessions SET revoked_at_ms=? WHERE token_hash=? AND owner_id=?',
    )
      .bind(Date.now(), await digest(token), c.get('ownerId'))
      .run();
  c.header(
    'Set-Cookie',
    `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`,
  );
  return c.json({ ok: true });
});
export { publicRoutes as passkeyPublicRoutes, ownerRoutes as passkeyOwnerRoutes };
