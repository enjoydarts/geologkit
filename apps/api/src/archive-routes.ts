import { Hono } from 'hono';
import { z } from 'zod';
import { digest } from './digest';

type Bindings = { DB: D1Database; EXPORTS?: R2Bucket };
type Variables = { ownerId: string };
type Context = import('hono').Context<{ Bindings: Bindings; Variables: Variables }>;
const routes = new Hono<{ Bindings: Bindings; Variables: Variables }>();
const DAY = 86400000;
const MAX_ROWS = 98;
const MAX_PLAIN_BYTES = 2 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 3 * 1024 * 1024;
const bad = (c: Context, status: 400 | 404 | 409 | 413 | 422 | 503, code: string) =>
  c.json({ code, message: code, request_id: crypto.randomUUID() }, status);

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => JSON.stringify(key) + ':' + canonical(item))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}
async function hashBytes(bytes: Uint8Array) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, '0')).join('');
}
async function compress(input: Uint8Array) {
  return new Uint8Array(
    await new Response(
      new Blob([input]).stream().pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer(),
  );
}
async function decompress(input: Uint8Array) {
  const reader = new Blob([input])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'))
    .getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_PLAIN_BYTES) {
        await reader.cancel();
        throw new RangeError('decompressed_size_limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

const daySchema = z.strictObject({ day_ms: z.number().int().nonnegative() });
const restoreSchema = z.strictObject({ dry_run: z.boolean(), confirm: z.literal(true).optional() });
const pruneSchema = z.strictObject({ dry_run: z.boolean(), confirm: z.literal(true).optional() });
const RETENTION_MS = 365 * DAY;

async function ownedDevice(c: Context, id: string) {
  return c.env.DB.prepare(
    'SELECT id FROM devices WHERE id=? AND owner_id=? AND revoked_at_ms IS NULL',
  )
    .bind(id, c.get('ownerId'))
    .first<{ id: string }>();
}

routes.get('/api/devices/:id/archives', async (c) => {
  const id = c.req.param('id');
  if (!(await ownedDevice(c, id))) return bad(c, 404, 'device_not_found');
  const from = Number(c.req.query('from_day_ms'));
  const to = Number(c.req.query('to_day_ms'));
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    to <= from ||
    from % DAY !== 0 ||
    to % DAY !== 0 ||
    to - from > 366 * DAY
  )
    return bad(c, 422, 'invalid_archive_range');
  const rows = await c.env.DB.prepare(
    `SELECT id,device_id,day_ms,generation,sha256,compressed_bytes,uncompressed_bytes,schema_version,
      record_count,range_start_ms,range_end_ms,created_at_ms,verified_at_ms
     FROM archived_segments WHERE owner_id=? AND device_id=? AND day_ms>=? AND day_ms<?
     ORDER BY day_ms DESC,generation DESC LIMIT 1000`,
  )
    .bind(c.get('ownerId'), id, from, to)
    .all();
  return c.json({ segments: rows.results });
});

routes.post('/api/devices/:id/archives', async (c) => {
  const id = c.req.param('id');
  if (!(await ownedDevice(c, id))) return bad(c, 404, 'device_not_found');
  if (!c.env.EXPORTS) return bad(c, 503, 'archive_storage_unavailable');
  const parsed = daySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success || parsed.data.day_ms % DAY !== 0) return bad(c, 422, 'invalid_archive_day');
  const dayMs = parsed.data.day_ms;
  const rows = await c.env.DB.prepare(
    `SELECT t.record_id,t.kind,t.observed_at_ms,t.received_at_ms,t.boot_id,t.monotonic_ms,
      t.time_quality,t.digest,t.payload_json,t.ingest_receipt_id
     FROM telemetry_records t
     WHERE t.device_id=?
       AND ((t.observed_at_ms>=? AND t.observed_at_ms<?)
         OR (t.observed_at_ms IS NULL AND t.received_at_ms>=? AND t.received_at_ms<?))
       AND NOT EXISTS (SELECT 1 FROM archived_segment_records a
         WHERE a.device_id=t.device_id AND a.record_id=t.record_id)
     ORDER BY COALESCE(t.observed_at_ms,t.received_at_ms),t.record_id LIMIT ?`,
  )
    .bind(id, dayMs, dayMs + DAY, dayMs, dayMs + DAY, MAX_ROWS + 1)
    .all<{
      record_id: string;
      kind: string;
      observed_at_ms: number | null;
      received_at_ms: number;
      boot_id: string;
      monotonic_ms: number;
      time_quality: string;
      digest: string;
      payload_json: string;
      ingest_receipt_id: string | null;
    }>();
  if (!rows.results.length)
    return c.json({ archived: false, record_count: 0, late_segment: false });
  const selected = [];
  const lines: string[] = [];
  let plainLength = 0;
  for (const row of rows.results.slice(0, MAX_ROWS)) {
    const line =
      JSON.stringify({
        schema_version: 1,
        owner_id: c.get('ownerId'),
        device_id: id,
        record_id: row.record_id,
        kind: row.kind,
        observed_at_ms: row.observed_at_ms,
        received_at_ms: row.received_at_ms,
        boot_id: row.boot_id,
        monotonic_ms: row.monotonic_ms,
        time_quality: row.time_quality,
        source_digest: row.digest,
        ingest_receipt_id: row.ingest_receipt_id,
        payload: JSON.parse(row.payload_json),
      }) + '\n';
    const lineLength = new TextEncoder().encode(line).byteLength;
    if (plainLength + lineLength > MAX_PLAIN_BYTES) break;
    selected.push(row);
    lines.push(line);
    plainLength += lineLength;
  }
  if (!selected.length) return bad(c, 413, 'archive_segment_too_large');
  const plain = new TextEncoder().encode(lines.join(''));
  if (plain.byteLength > MAX_PLAIN_BYTES) return bad(c, 413, 'archive_segment_too_large');
  const inputFingerprint = await digest(
    JSON.stringify([
      c.get('ownerId'),
      id,
      dayMs,
      selected.map((row) => [row.record_id, row.digest]),
    ]),
  );
  const segmentId = `archive-${inputFingerprint.slice(0, 40)}`;
  const generationRow = await c.env.DB.prepare(
    'SELECT COALESCE(MAX(generation),0) AS generation FROM archived_segments WHERE owner_id=? AND device_id=? AND day_ms=?',
  )
    .bind(c.get('ownerId'), id, dayMs)
    .first<{ generation: number }>();
  const existingSegment = await c.env.DB.prepare(
    'SELECT id,sha256,compressed_bytes,record_count FROM archived_segments WHERE id=? AND owner_id=?',
  )
    .bind(segmentId, c.get('ownerId'))
    .first<{ id: string; sha256: string; compressed_bytes: number; record_count: number }>();
  const generation = existingSegment?.id
    ? Number(
        (
          await c.env.DB.prepare('SELECT generation FROM archived_segments WHERE id=?')
            .bind(segmentId)
            .first<{ generation: number }>()
        )?.generation,
      )
    : (generationRow?.generation ?? 0) + 1;
  const objectKey = `archives/${c.get('ownerId')}/${id}/${dayMs}/${segmentId}.jsonl.gz`;
  const compressed = await compress(plain);
  if (compressed.byteLength > MAX_ARCHIVE_BYTES) return bad(c, 413, 'archive_segment_too_large');
  const sha256 = await hashBytes(compressed);
  if (
    existingSegment &&
    (existingSegment.sha256 !== sha256 ||
      existingSegment.record_count !== selected.length ||
      existingSegment.compressed_bytes !== compressed.byteLength)
  )
    return bad(c, 409, 'archive_manifest_collision');
  const object = await c.env.EXPORTS.head(objectKey);
  if (object) {
    if (object.size !== compressed.byteLength || object.customMetadata?.sha256 !== sha256)
      return bad(c, 409, 'archive_object_collision');
  } else {
    await c.env.EXPORTS.put(objectKey, compressed, {
      httpMetadata: { contentType: 'application/gzip' },
      customMetadata: { sha256, schema_version: '1', record_count: String(selected.length) },
    });
  }
  const verifiedObject = await c.env.EXPORTS.head(objectKey);
  if (
    !verifiedObject ||
    verifiedObject.size !== compressed.byteLength ||
    verifiedObject.customMetadata?.sha256 !== sha256
  )
    return bad(c, 503, 'archive_object_verification_failed');
  const storedObject = await c.env.EXPORTS.get(objectKey);
  if (!storedObject || storedObject.size !== compressed.byteLength)
    return bad(c, 503, 'archive_object_verification_failed');
  let storedBytes: Uint8Array;
  try {
    storedBytes = new Uint8Array(await storedObject.arrayBuffer());
  } catch {
    return bad(c, 503, 'archive_object_verification_failed');
  }
  if (
    storedBytes.byteLength !== compressed.byteLength ||
    storedBytes.byteLength > MAX_ARCHIVE_BYTES ||
    (await hashBytes(storedBytes)) !== sha256
  )
    return bad(c, 503, 'archive_object_verification_failed');
  const observedTimes = selected.map((row) => row.observed_at_ms ?? row.received_at_ms);
  const now = Date.now();
  const statements = [
    c.env.DB.prepare(
      `INSERT OR IGNORE INTO archived_segments(id,owner_id,device_id,day_ms,generation,object_key,sha256,
       compressed_bytes,uncompressed_bytes,schema_version,record_count,range_start_ms,range_end_ms,input_fingerprint,
       created_at_ms,verified_at_ms) VALUES(?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?)`,
    ).bind(
      segmentId,
      c.get('ownerId'),
      id,
      dayMs,
      generation,
      objectKey,
      sha256,
      compressed.byteLength,
      plain.byteLength,
      selected.length,
      Math.min(...observedTimes),
      Math.max(...observedTimes),
      inputFingerprint,
      now,
      now,
    ),
    ...selected.map((row) =>
      c.env.DB.prepare(
        'INSERT OR IGNORE INTO archived_segment_records(owner_id,device_id,record_id,record_digest,segment_id,archived_at_ms) VALUES(?,?,?,?,?,?)',
      ).bind(c.get('ownerId'), id, row.record_id, row.digest, segmentId, now),
    ),
    c.env.DB.prepare(
      "INSERT OR IGNORE INTO archive_audit_events(id,owner_id,device_id,segment_id,action,created_at_ms) VALUES(?,?,?,?, 'segment_created',?)",
    ).bind(crypto.randomUUID(), c.get('ownerId'), id, segmentId, now),
  ];
  await c.env.DB.batch(statements);
  const manifest = await c.env.DB.prepare(
    'SELECT id,day_ms,generation,sha256,compressed_bytes,uncompressed_bytes,schema_version,record_count,range_start_ms,range_end_ms,created_at_ms,verified_at_ms FROM archived_segments WHERE id=? AND owner_id=?',
  )
    .bind(segmentId, c.get('ownerId'))
    .first();
  return c.json({ archived: true, late_segment: generation > 1, segment: manifest });
});

async function loadSegment(c: Context, segmentId: string) {
  const manifest = await c.env.DB.prepare(
    'SELECT * FROM archived_segments WHERE id=? AND owner_id=?',
  )
    .bind(segmentId, c.get('ownerId'))
    .first<Record<string, any>>();
  if (!manifest) return { manifest: null, entries: null, bytes: null };
  const object = await c.env.EXPORTS?.get(manifest.object_key);
  if (!object) return { manifest, entries: null, bytes: null };
  if (object.size > MAX_ARCHIVE_BYTES) return { manifest, entries: null, bytes: null };
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (
    bytes.byteLength !== manifest.compressed_bytes ||
    bytes.byteLength > MAX_ARCHIVE_BYTES ||
    (await hashBytes(bytes)) !== manifest.sha256
  )
    return { manifest, entries: null, bytes };
  let plain: Uint8Array;
  try {
    plain = await decompress(bytes);
  } catch {
    return { manifest, entries: null, bytes };
  }
  if (plain.byteLength !== manifest.uncompressed_bytes || plain.byteLength > MAX_PLAIN_BYTES)
    return { manifest, entries: null, bytes };
  const lines = new TextDecoder('utf-8', { fatal: true }).decode(plain).split('\n').filter(Boolean);
  if (lines.length !== manifest.record_count) return { manifest, entries: null, bytes };
  const entries = [];
  const seen = new Set<string>();
  for (const line of lines) {
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      return { manifest, entries: null, bytes };
    }
    if (
      entry.schema_version !== manifest.schema_version ||
      entry.owner_id !== manifest.owner_id ||
      entry.device_id !== manifest.device_id ||
      typeof entry.record_id !== 'string' ||
      seen.has(entry.record_id) ||
      typeof entry.payload !== 'object' ||
      entry.payload?.id !== entry.record_id ||
      entry.payload?.kind !== entry.kind ||
      entry.payload?.observed_at_ms !== entry.observed_at_ms ||
      entry.payload?.boot_id !== entry.boot_id ||
      entry.payload?.monotonic_ms !== entry.monotonic_ms ||
      entry.payload?.time_quality !== entry.time_quality ||
      (await digest(canonical(entry.payload))) !== entry.source_digest
    )
      return { manifest, entries: null, bytes };
    seen.add(entry.record_id);
    entries.push(entry);
  }
  return { manifest, entries, bytes };
}

routes.post('/api/archives/:id/restore', async (c) => {
  if (!c.env.EXPORTS) return bad(c, 503, 'archive_storage_unavailable');
  const parsed = restoreSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return bad(c, 422, 'invalid_restore_request');
  const loaded = await loadSegment(c, c.req.param('id'));
  if (!loaded.manifest) return bad(c, 404, 'archive_not_found');
  if (!loaded.entries || !loaded.bytes) return bad(c, 409, 'archive_verification_failed');
  const manifest = loaded.manifest;
  const entries = loaded.entries;
  let missing = 0;
  let existing = 0;
  let collisions = 0;
  for (let offset = 0; offset < entries.length; offset += 50) {
    const chunk = entries.slice(offset, offset + 50);
    const slots = chunk.map(() => '?').join(',');
    const raw = await c.env.DB.prepare(
      `SELECT record_id,digest FROM telemetry_records WHERE device_id=? AND record_id IN (${slots})`,
    )
      .bind(manifest.device_id, ...chunk.map((entry: any) => entry.record_id))
      .all<{ record_id: string; digest: string }>();
    const rawById = new Map(raw.results.map((row) => [row.record_id, row.digest]));
    const tombstones = await c.env.DB.prepare(
      `SELECT record_id,record_digest FROM archived_segment_records WHERE device_id=? AND segment_id=? AND record_id IN (${slots})`,
    )
      .bind(manifest.device_id, manifest.id, ...chunk.map((entry: any) => entry.record_id))
      .all<{ record_id: string; record_digest: string }>();
    const tombstoneById = new Map(
      tombstones.results.map((row) => [row.record_id, row.record_digest]),
    );
    for (const entry of chunk as any[]) {
      const expected = entry.source_digest;
      if (tombstoneById.get(entry.record_id) !== expected) collisions++;
      const actual = rawById.get(entry.record_id);
      if (actual === undefined) missing++;
      else if (actual === expected) existing++;
      else collisions++;
    }
  }
  const checkId = crypto.randomUUID();
  const now = Date.now();
  if (parsed.data.dry_run) {
    await c.env.DB.prepare(
      'INSERT INTO archive_restore_checks(id,owner_id,segment_id,verified_sha256,record_count,existing_count,missing_count,collision_count,verified_at_ms) VALUES(?,?,?,?,?,?,?,?,?)',
    )
      .bind(
        checkId,
        c.get('ownerId'),
        manifest.id,
        manifest.sha256,
        entries.length,
        existing,
        missing,
        collisions,
        now,
      )
      .run();
    return c.json({
      dry_run: true,
      segment_id: manifest.id,
      verified_sha256: manifest.sha256,
      record_count: entries.length,
      existing_count: existing,
      missing_count: missing,
      collision_count: collisions,
      restore_check_id: checkId,
      safe_to_restore: collisions === 0,
    });
  }
  if (parsed.data.confirm !== true) return bad(c, 422, 'restore_confirmation_required');
  if (collisions) return bad(c, 409, 'restore_record_collision');
  const lastCheck = await c.env.DB.prepare(
    'SELECT id,verified_sha256,collision_count,verified_at_ms FROM archive_restore_checks WHERE owner_id=? AND segment_id=? ORDER BY verified_at_ms DESC,rowid DESC LIMIT 1',
  )
    .bind(c.get('ownerId'), manifest.id)
    .first<{
      id: string;
      verified_sha256: string;
      collision_count: number;
      verified_at_ms: number;
    }>();
  const restoreNow = Date.now();
  if (
    !lastCheck ||
    lastCheck.verified_sha256 !== manifest.sha256 ||
    lastCheck.collision_count !== 0 ||
    lastCheck.verified_at_ms > restoreNow ||
    lastCheck.verified_at_ms < restoreNow - 24 * 60 * 60 * 1000
  )
    return bad(c, 409, 'restore_dry_run_required');
  const missingEntries = [];
  for (const entry of entries as any[]) {
    const existingRow = await c.env.DB.prepare(
      'SELECT digest FROM telemetry_records WHERE device_id=? AND record_id=?',
    )
      .bind(manifest.device_id, entry.record_id)
      .first<{ digest: string }>();
    if (!existingRow) missingEntries.push(entry);
    else if (existingRow.digest !== entry.source_digest)
      return bad(c, 409, 'restore_record_collision');
  }
  let restoredCount = 0;
  for (let offset = 0; offset < missingEntries.length; offset += 32) {
    const chunk = missingEntries.slice(offset, offset + 32);
    const statements = [];
    for (const entry of chunk as any[]) {
      statements.push(
        c.env.DB.prepare(
          'INSERT OR IGNORE INTO archive_restore_allowlist(owner_id,device_id,record_id,segment_id) VALUES(?,?,?,?)',
        ).bind(c.get('ownerId'), manifest.device_id, entry.record_id, manifest.id),
      );
      statements.push(
        c.env.DB.prepare(
          'INSERT OR IGNORE INTO telemetry_records(device_id,record_id,kind,observed_at_ms,received_at_ms,boot_id,monotonic_ms,time_quality,digest,payload_json,ingest_receipt_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        ).bind(
          manifest.device_id,
          entry.record_id,
          entry.kind,
          entry.observed_at_ms,
          entry.received_at_ms,
          entry.boot_id,
          entry.monotonic_ms,
          entry.time_quality,
          entry.source_digest,
          canonical(entry.payload),
          entry.ingest_receipt_id ?? null,
        ),
      );
      statements.push(
        c.env.DB.prepare(
          'DELETE FROM archive_restore_allowlist WHERE device_id=? AND record_id=? AND segment_id=?',
        ).bind(manifest.device_id, entry.record_id, manifest.id),
      );
    }
    let restoreBatch: D1Result[];
    try {
      restoreBatch = await c.env.DB.batch(statements);
    } catch (error) {
      const reason = String(error);
      if (reason.includes('record_id_collision') || reason.includes('archived_record_tombstone'))
        return bad(c, 409, 'restore_record_collision');
      throw error;
    }
    for (let index = 1; index < restoreBatch.length; index += 3)
      if ((restoreBatch[index]?.meta?.changes ?? 0) > 0) restoredCount++;
  }
  // Recheck the complete segment after all bounded batches. A row could race
  // into D1 after the preflight reads; INSERT OR IGNORE must never make that
  // look like a successful restore when its digest differs.
  for (let offset = 0; offset < entries.length; offset += 50) {
    const chunk = entries.slice(offset, offset + 50) as any[];
    const slots = chunk.map(() => '?').join(',');
    const raw = await c.env.DB.prepare(
      `SELECT record_id,digest FROM telemetry_records WHERE device_id=? AND record_id IN (${slots})`,
    )
      .bind(manifest.device_id, ...chunk.map((entry) => entry.record_id))
      .all<{ record_id: string; digest: string }>();
    const rawById = new Map(raw.results.map((row) => [row.record_id, row.digest]));
    if (chunk.some((entry) => rawById.get(entry.record_id) !== entry.source_digest))
      return bad(c, 409, 'restore_postcondition_failed');
  }
  await c.env.DB.prepare(
    "INSERT OR IGNORE INTO archive_audit_events(id,owner_id,device_id,segment_id,action,created_at_ms) VALUES(?,?,?,?, 'restore_completed',?)",
  )
    .bind(crypto.randomUUID(), c.get('ownerId'), manifest.device_id, manifest.id, Date.now())
    .run();
  return c.json({
    dry_run: false,
    segment_id: manifest.id,
    restored_count: restoredCount,
    existing_count: existing,
    rollups: 'preserved_from_original_ingest',
  });
});

routes.post('/api/archives/:id/prune', async (c) => {
  if (!c.env.EXPORTS) return bad(c, 503, 'archive_storage_unavailable');
  const parsed = pruneSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return bad(c, 422, 'invalid_prune_request');
  const loaded = await loadSegment(c, c.req.param('id'));
  if (!loaded.manifest) return bad(c, 404, 'archive_not_found');
  if (!loaded.entries || !loaded.bytes) return bad(c, 409, 'archive_verification_failed');
  const manifest = loaded.manifest;
  const entries = loaded.entries as any[];
  const now = Date.now();
  if (Number(manifest.day_ms) + RETENTION_MS > now)
    return bad(c, 409, 'archive_retention_age_not_met');
  let rawCount = 0;
  let collisions = 0;
  let mismatchedTombstones = 0;
  for (let offset = 0; offset < entries.length; offset += 40) {
    const chunk = entries.slice(offset, offset + 40);
    const slots = chunk.map(() => '?').join(',');
    const raw = await c.env.DB.prepare(
      `SELECT record_id,digest FROM telemetry_records WHERE device_id=? AND record_id IN (${slots})`,
    )
      .bind(manifest.device_id, ...chunk.map((entry) => entry.record_id))
      .all<{ record_id: string; digest: string }>();
    const rawById = new Map(raw.results.map((row) => [row.record_id, row.digest]));
    const tombstones = await c.env.DB.prepare(
      `SELECT record_id,record_digest FROM archived_segment_records WHERE device_id=? AND segment_id=? AND record_id IN (${slots})`,
    )
      .bind(manifest.device_id, manifest.id, ...chunk.map((entry) => entry.record_id))
      .all<{ record_id: string; record_digest: string }>();
    const tombstoneById = new Map(
      tombstones.results.map((row) => [row.record_id, row.record_digest]),
    );
    for (const entry of chunk) {
      if (rawById.has(entry.record_id)) {
        rawCount++;
        if (rawById.get(entry.record_id) !== entry.source_digest) collisions++;
      }
      if (tombstoneById.get(entry.record_id) !== entry.source_digest) mismatchedTombstones++;
    }
  }
  const ids = entries.map((entry) => entry.record_id);
  let routeAnchors = 0;
  for (let offset = 0; offset < ids.length; offset += 80) {
    const chunk = ids.slice(offset, offset + 80);
    const slots = chunk.map(() => '?').join(',');
    const result = await c.env.DB.prepare(
      `SELECT COUNT(*) AS count FROM route_gap WHERE device_id=? AND (anchor_before_id IN (${slots}) OR anchor_after_id IN (${slots}))`,
    )
      .bind(manifest.device_id, ...chunk, ...chunk)
      .first<{ count: number }>();
    routeAnchors += Number(result?.count ?? 0);
  }
  const lastCheck = await c.env.DB.prepare(
    'SELECT verified_sha256,collision_count,missing_count,verified_at_ms FROM archive_restore_checks WHERE owner_id=? AND segment_id=? ORDER BY verified_at_ms DESC,rowid DESC LIMIT 1',
  )
    .bind(c.get('ownerId'), manifest.id)
    .first<{
      verified_sha256: string;
      collision_count: number;
      missing_count: number;
      verified_at_ms: number;
    }>();
  const recentFullRestore = Boolean(
    lastCheck &&
    lastCheck.verified_sha256 === manifest.sha256 &&
    lastCheck.collision_count === 0 &&
    lastCheck.missing_count === 0 &&
    lastCheck.verified_at_ms >= now - 24 * 60 * 60 * 1000,
  );
  const safe =
    rawCount === entries.length &&
    collisions === 0 &&
    mismatchedTombstones === 0 &&
    routeAnchors === 0 &&
    recentFullRestore;
  if (parsed.data.dry_run)
    return c.json({
      dry_run: true,
      segment_id: manifest.id,
      verified_sha256: manifest.sha256,
      record_count: entries.length,
      matching_raw_count: rawCount,
      collision_count: collisions,
      tombstone_mismatch_count: mismatchedTombstones,
      route_anchor_count: routeAnchors,
      recent_verified_restore: recentFullRestore,
      eligible: safe,
    });
  if (parsed.data.confirm !== true) return bad(c, 422, 'prune_confirmation_required');
  if (!safe) return bad(c, 409, 'archive_prune_preconditions_failed');
  const statements = [
    c.env.DB.prepare(
      'INSERT OR REPLACE INTO archive_prune_guard(owner_id,device_id,segment_id,sha256,record_count) VALUES(?,?,?,?,?)',
    ).bind(
      c.get('ownerId'),
      manifest.device_id,
      manifest.id,
      manifest.sha256,
      manifest.record_count,
    ),
    ...entries.map((entry) =>
      c.env.DB.prepare(
        'DELETE FROM telemetry_records WHERE device_id=? AND record_id=? AND digest=?',
      ).bind(manifest.device_id, entry.record_id, entry.source_digest),
    ),
  ];
  statements.push(
    c.env.DB.prepare(
      "INSERT OR IGNORE INTO archive_audit_events(id,owner_id,device_id,segment_id,action,created_at_ms) VALUES(?,?,?,?, 'raw_pruned',?)",
    ).bind(crypto.randomUUID(), c.get('ownerId'), manifest.device_id, manifest.id, now),
  );
  const deleted = await c.env.DB.batch(statements);
  const deletedCount = deleted
    .slice(0, entries.length)
    .reduce((total, result) => total + Number(result?.meta?.changes ?? 0), 0);
  if (deletedCount !== entries.length) return bad(c, 409, 'archive_prune_race_detected');
  return c.json({
    dry_run: false,
    segment_id: manifest.id,
    pruned_count: deletedCount,
    tombstones_preserved: true,
    rollups: 'preserved',
  });
});

export { routes as archiveRoutes };
