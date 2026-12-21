import { Hono } from 'hono';
import { z } from 'zod';
import type { Env, Vars } from './index';
import { readBoundedJson } from './bounded-json';

const size = 236,
  signedSize = 172,
  maxImageSize = 0xcff00;
const decode = (v: string) =>
  Uint8Array.from(
    atob(
      v
        .replace(/-/g, '+')
        .replace(/_/g, '/')
        .padEnd(Math.ceil(v.length / 4) * 4, '='),
    ),
    (c) => c.charCodeAt(0),
  );
const hex = (v: Uint8Array) => Array.from(v, (b) => b.toString(16).padStart(2, '0')).join('');
const validMcubootImage = (image: Uint8Array, manifestVersion: number) => {
  if (image.length < 32) return false;
  const view = new DataView(image.buffer, image.byteOffset, image.byteLength);
  const headerSize = view.getUint16(8, true);
  const bodySize = view.getUint32(12, true);
  const version =
    view.getUint8(20) * 0x1000000 + view.getUint8(21) * 0x10000 + view.getUint16(22, true);
  return (
    view.getUint32(0, true) === 0x96f3b83d &&
    headerSize >= 32 &&
    headerSize <= image.length &&
    bodySize > 0 &&
    bodySize <= image.length - headerSize &&
    version === manifestVersion
  );
};
const base64url = z.string().regex(/^[A-Za-z0-9_-]+$/);
const uploadSchema = z.strictObject({
  manifest: base64url.max(320),
  image: base64url.max(Math.ceil((maxImageSize * 4) / 3)),
  publishable: z.literal(true),
});
const activateSchema = z.strictObject({
  release_id: z.string().regex(/^[a-f0-9]{32}$/),
  running_version: z.number().int().min(0).max(0xffffffff),
  trusted_boot_confirmed: z.literal(true),
  trusted_boot_evidence: z.string().trim().min(10).max(512),
});
export async function verifyFirmwareRelease(
  manifest: Uint8Array,
  image: Uint8Array,
  keyXY: string,
  now = Date.now(),
) {
  if (
    manifest.length !== size ||
    image.length === 0 ||
    image.length > maxImageSize ||
    !validMcubootImage(
      image,
      new DataView(manifest.buffer, manifest.byteOffset, manifest.byteLength).getUint32(8),
    ) ||
    new TextDecoder().decode(manifest.slice(0, 4)) !== 'GLFM'
  )
    return null;
  const v = new DataView(manifest.buffer, manifest.byteOffset, manifest.byteLength),
    version = v.getUint32(8),
    min = v.getUint32(12),
    bytes = v.getUint32(16),
    expires = Number(v.getBigUint64(20)) * 1000;
  if (
    v.getUint16(4) !== 1 ||
    v.getUint16(6) !== 0x9151 ||
    version === 0 ||
    min >= version ||
    bytes !== image.length ||
    !Number.isSafeInteger(expires) ||
    expires <= now ||
    expires > now + 30 * 86400000 ||
    v.getUint16(76) !== 1 ||
    manifest.slice(78, 172).some((b) => b !== 0)
  )
    return null;
  const digest = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', image)));
  if (digest !== hex(manifest.slice(44, 76))) return null;
  try {
    const key = decode(keyXY);
    if (key.length !== 64 || key.every((b) => b === 0)) return null;
    const raw = new Uint8Array(65);
    raw[0] = 4;
    raw.set(key, 1);
    const pub = await crypto.subtle.importKey(
      'raw',
      raw,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    if (
      !(await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        pub,
        manifest.slice(signedSize),
        manifest.slice(0, signedSize),
      ))
    )
      return null;
  } catch {
    return null;
  }
  return {
    id: hex(manifest.slice(28, 44)),
    sha256: digest,
    version,
    min_eligible_version: min,
    image_size: bytes,
    expires_at_ms: expires,
  };
}
const routes = new Hono<{ Bindings: Env; Variables: Vars }>();
const error = (
  c: import('hono').Context,
  code: string,
  status: 400 | 403 | 404 | 409 | 422 | 503,
) => c.json({ code, request_id: crypto.randomUUID() }, status);
export const firmwareReleaseApiEnabled = (env: Env) =>
  env.FOTA_ENABLED === 'true' && Boolean(env.FOTA_RELEASE_PUBLIC_KEY && env.EXPORTS);

const list = async (db: D1Database, owner: string) =>
  (
    await db
      .prepare(
        'SELECT id,version,min_eligible_version,sha256,image_size,expires_at_ms,created_at_ms FROM firmware_releases WHERE owner_id=? ORDER BY version DESC LIMIT 50',
      )
      .bind(owner)
      .all()
  ).results;
routes.get('/api/firmware/releases', async (c) =>
  c.json({
    enabled: firmwareReleaseApiEnabled(c.env),
    gates: {
      rollout_enabled: c.env.FOTA_ENABLED === 'true',
      independent_release_key_configured: Boolean(c.env.FOTA_RELEASE_PUBLIC_KEY),
      artifact_storage_configured: Boolean(c.env.EXPORTS),
    },
    releases: await list(c.env.DB, c.get('ownerId')),
  }),
);
// This is an owner-scoped view of the latest device report and server-side
// offer audit. An offer is not proof that the device downloaded or installed it.
routes.get('/api/firmware/devices/:id', async (c) => {
  const owner = c.get('ownerId'),
    deviceId = c.req.param('id');
  const device = await c.env.DB.prepare(
    'SELECT id,name,firmware_version,last_seen_ms FROM devices WHERE id=? AND owner_id=? AND revoked_at_ms IS NULL',
  )
    .bind(deviceId, owner)
    .first<{
      id: string;
      name: string;
      firmware_version: string | null;
      last_seen_ms: number | null;
    }>();
  if (!device) return error(c, 'device_not_found', 404);
  const offer = await c.env.DB.prepare(
    `SELECT o.release_id,o.running_version,o.activated_at_ms,o.last_fetched_at_ms,o.revoked_at_ms,
            r.version AS target_version,r.sha256,r.expires_at_ms
       FROM firmware_device_offers o JOIN firmware_releases r
         ON r.id=o.release_id AND r.owner_id=o.owner_id
      WHERE o.device_id=? AND o.owner_id=?`,
  )
    .bind(deviceId, owner)
    .first();
  const audit = (
    await c.env.DB.prepare(
      `SELECT a.action,a.created_at_ms,r.version AS target_version,r.sha256
         FROM firmware_release_audit a LEFT JOIN firmware_releases r
           ON r.id=a.release_id AND r.owner_id=a.owner_id
        WHERE a.device_id=? AND a.owner_id=? ORDER BY a.created_at_ms DESC LIMIT 50`,
    )
      .bind(deviceId, owner)
      .all()
  ).results;
  return c.json({ device, offer: offer ?? null, audit });
});
routes.post('/api/firmware/releases', async (c) => {
  if (!firmwareReleaseApiEnabled(c.env)) return error(c, 'fota_disabled', 503);
  const input = uploadSchema.safeParse(await readBoundedJson(c.req.raw, 1200000));
  if (!input.success) return error(c, 'invalid_release', 422);
  let manifest: Uint8Array, image: Uint8Array;
  try {
    manifest = decode(input.data.manifest);
    image = decode(input.data.image);
  } catch {
    return error(c, 'invalid_release', 422);
  }
  const release = await verifyFirmwareRelease(manifest, image, c.env.FOTA_RELEASE_PUBLIC_KEY!);
  if (!release) return error(c, 'release_signature_or_image_invalid', 422);
  const owner = c.get('ownerId'),
    key = `firmware/${release.sha256}.bin`;
  const previous = await c.env.DB.prepare(
    'SELECT id,owner_id,sha256 FROM firmware_releases WHERE id=? OR (owner_id=? AND version=?)',
  )
    .bind(release.id, owner, release.version)
    .first<{ id: string; owner_id: string; sha256: string }>();
  if (previous)
    return previous.id === release.id &&
      previous.owner_id === owner &&
      previous.sha256 === release.sha256
      ? c.json({ releases: await list(c.env.DB, owner) })
      : error(c, 'release_conflict', 409);
  await c.env.EXPORTS!.put(key, image, {
    sha256: release.sha256,
    httpMetadata: { contentType: 'application/octet-stream' },
  });
  const checked = await c.env.EXPORTS!.head(key);
  if (
    !checked ||
    checked.size !== release.image_size ||
    !checked.checksums.sha256 ||
    hex(new Uint8Array(checked.checksums.sha256)) !== release.sha256
  )
    return error(c, 'artifact_verification_failed', 503);
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare(
      'INSERT INTO firmware_releases(id,owner_id,version,min_eligible_version,sha256,image_size,manifest_b64url,object_key,expires_at_ms,created_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ).bind(
      release.id,
      owner,
      release.version,
      release.min_eligible_version,
      release.sha256,
      release.image_size,
      input.data.manifest,
      key,
      release.expires_at_ms,
      now,
    ),
    c.env.DB.prepare(
      "INSERT INTO firmware_release_audit(id,owner_id,release_id,action,created_at_ms) VALUES(?,?,?,'uploaded',?)",
    ).bind(crypto.randomUUID(), owner, release.id, now),
  ]);
  return c.json({ releases: await list(c.env.DB, owner) }, 201);
});
routes.post('/api/devices/:id/firmware-offer', async (c) => {
  if (!firmwareReleaseApiEnabled(c.env)) return error(c, 'fota_disabled', 503);
  const parsed = activateSchema.safeParse(await readBoundedJson(c.req.raw, 2048));
  if (!parsed.success) return error(c, 'invalid_offer', 422);
  const owner = c.get('ownerId'),
    device = c.req.param('id'),
    v = parsed.data,
    now = Date.now();
  const result = await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO firmware_device_offers(device_id,owner_id,release_id,running_version,trusted_boot_evidence,activated_at_ms,last_fetched_at_ms,offer_generation) SELECT d.id,d.owner_id,r.id,?,?,?,NULL,? FROM devices d JOIN firmware_releases r ON r.owner_id=d.owner_id WHERE d.id=? AND d.owner_id=? AND d.revoked_at_ms IS NULL AND r.id=? AND r.expires_at_ms>? AND r.version>? AND r.min_eligible_version<=? ON CONFLICT(device_id) DO UPDATE SET release_id=excluded.release_id,running_version=excluded.running_version,trusted_boot_evidence=excluded.trusted_boot_evidence,activated_at_ms=excluded.activated_at_ms,last_fetched_at_ms=NULL,offer_generation=excluded.offer_generation,revoked_at_ms=NULL WHERE firmware_device_offers.owner_id=excluded.owner_id`,
    ).bind(
      v.running_version,
      v.trusted_boot_evidence,
      now,
      crypto.randomUUID(),
      device,
      owner,
      v.release_id,
      now,
      v.running_version,
      v.running_version,
    ),
    c.env.DB.prepare(
      `INSERT INTO firmware_release_audit(id,owner_id,release_id,device_id,action,created_at_ms) SELECT ?,owner_id,release_id,device_id,'activated',? FROM firmware_device_offers WHERE device_id=? AND owner_id=? AND activated_at_ms=?`,
    ).bind(crypto.randomUUID(), now, device, owner, now),
  ]);
  if (!result[0]?.meta.changes) return error(c, 'offer_not_eligible', 409);
  return c.json({ active: true, release_id: v.release_id });
});
routes.delete('/api/devices/:id/firmware-offer', async (c) => {
  const owner = c.get('ownerId'),
    device = c.req.param('id'),
    now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare(
      'UPDATE firmware_device_offers SET revoked_at_ms=? WHERE owner_id=? AND device_id=? AND revoked_at_ms IS NULL',
    ).bind(now, owner, device),
    c.env.DB.prepare(
      `INSERT INTO firmware_release_audit(id,owner_id,release_id,device_id,action,created_at_ms) SELECT ?,owner_id,release_id,device_id,'revoked',? FROM firmware_device_offers WHERE device_id=? AND owner_id=? AND revoked_at_ms=?`,
    ).bind(crypto.randomUUID(), now, device, owner, now),
  ]);
  return c.json({ active: false });
});
routes.post('/v1/devices/:id/firmware-offer', async (c) => {
  if (!firmwareReleaseApiEnabled(c.env)) return error(c, 'no_offer', 404);
  const input = z.strictObject({}).safeParse(await readBoundedJson(c.req.raw, 64));
  if (!input.success) return error(c, 'invalid_poll', 422);
  const row = await c.env.DB.prepare(
    `SELECT r.manifest_b64url,r.id AS release_id,o.activated_at_ms,o.offer_generation FROM firmware_device_offers o JOIN firmware_releases r ON r.id=o.release_id AND r.owner_id=o.owner_id WHERE o.device_id=? AND o.revoked_at_ms IS NULL AND r.expires_at_ms>?`,
  )
    .bind(c.get('deviceId'), Date.now())
    .first<{
      manifest_b64url: string;
      release_id: string;
      activated_at_ms: number;
      offer_generation: string;
    }>();
  if (!row) return error(c, 'no_offer', 404);
  const fetchedAt = Date.now();
  const marked = await c.env.DB.prepare(
    `UPDATE firmware_device_offers SET last_fetched_at_ms=?
      WHERE device_id=? AND release_id=? AND activated_at_ms=? AND offer_generation=? AND revoked_at_ms IS NULL
        AND EXISTS (SELECT 1 FROM firmware_releases r
          WHERE r.id=firmware_device_offers.release_id
            AND r.owner_id=firmware_device_offers.owner_id AND r.expires_at_ms>?)`,
  )
    .bind(
      fetchedAt,
      c.get('deviceId'),
      row.release_id,
      row.activated_at_ms,
      row.offer_generation,
      fetchedAt,
    )
    .run();
  if (!marked.meta.changes) return error(c, 'no_offer', 404);
  return new Response(decode(row.manifest_b64url), {
    headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private,no-store' },
  });
});
routes.get('/firmware/:file', async (c) => {
  if (!firmwareReleaseApiEnabled(c.env)) return error(c, 'not_found', 404);
  const hash = c.req.param('file').match(/^([a-f0-9]{64})\.bin$/)?.[1];
  if (!hash) return error(c, 'not_found', 404);
  const found = await c.env.DB.prepare(
    `SELECT r.object_key,r.image_size FROM firmware_releases r JOIN firmware_device_offers o ON o.release_id=r.id AND o.owner_id=r.owner_id JOIN devices d ON d.id=o.device_id AND d.owner_id=o.owner_id AND d.revoked_at_ms IS NULL WHERE r.sha256=? AND r.expires_at_ms>? AND o.revoked_at_ms IS NULL LIMIT 1`,
  )
    .bind(hash, Date.now())
    .first<{ object_key: string; image_size: number }>();
  if (!found) return error(c, 'not_found', 404);
  const range = c.req.header('Range'),
    headers = new Headers({
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      ETag: `"${hash}"`,
    });
  let offset = 0,
    length = found.image_size,
    status = 200;
  if (range) {
    const match = range.match(/^bytes=(\d+)-(\d*)$/);
    if (!match)
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${found.image_size}` },
      });
    offset = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), found.image_size - 1) : found.image_size - 1;
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(end) ||
      offset >= found.image_size ||
      end < offset
    )
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${found.image_size}` },
      });
    length = end - offset + 1;
    status = 206;
    headers.set('Content-Range', `bytes ${offset}-${end}/${found.image_size}`);
  }
  const object = await c.env.EXPORTS!.get(
    found.object_key,
    range ? { range: { offset, length } } : undefined,
  );
  if (
    !object ||
    object.size !== found.image_size ||
    !object.checksums.sha256 ||
    hex(new Uint8Array(object.checksums.sha256)) !== hash
  )
    return error(c, 'artifact_unavailable', 503);
  headers.set('Content-Length', String(length));
  return new Response(object.body, { status, headers });
});
export { routes as firmwareReleaseRoutes };
