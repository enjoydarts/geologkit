import { Hono } from 'hono';
import { z } from 'zod';
import { recordSchema } from '@geologkit/contracts';
import type { Env, Vars } from './index';
import { readBoundedJson } from './bounded-json';

const requestSchema = z.strictObject({
  request_id: z.string().uuid(),
  consent: z.literal(true),
  requery: z.boolean().default(false),
});
type Receipt = { location_record_id: string; status: string };
type HeartRailsTown = {
  prefecture?: unknown;
  city?: unknown;
  town?: unknown;
  postal?: unknown;
  x?: unknown;
  y?: unknown;
};
const floorSuffix = /(?:[0-9０-９]+階|地階|地下(?:[0-9０-９]+階)?|B[0-9０-９]+F)$/i;

const japanBounds = (lat: number, lon: number) =>
  lat >= 20 && lat <= 46 && lon >= 122 && lon <= 154;
const distanceMeters = (lat1: number, lon1: number, lat2: number, lon2: number) => {
  const rad = (value: number) => (value * Math.PI) / 180;
  const dLat = rad(lat2 - lat1),
    dLon = rad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
};

async function lookupHeartrails(lat: number, lon: number) {
  const url = new URL('https://geoapi.heartrails.com/api/json');
  url.searchParams.set('method', 'searchByGeoLocation');
  url.searchParams.set('x', String(lon));
  url.searchParams.set('y', String(lat));
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    headers: { accept: 'application/json' },
  });
  if (!response.ok) throw new Error('provider_http');
  if (!response.body) throw new Error('provider_body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 32_768) {
        await reader.cancel();
        throw new Error('provider_size');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let body: string;
  try {
    body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('provider_encoding');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error('provider_json');
  }
  const locations = (parsed as { response?: { location?: unknown } })?.response?.location;
  if (!Array.isArray(locations) || locations.length === 0) return null;
  if (locations.length > 64) throw new Error('provider_schema');
  const candidates = locations
    .map((entry) => {
      const town = entry as HeartRailsTown;
      const names = [town.prefecture, town.city, town.town];
      if (
        !names.every(
          (value) => typeof value === 'string' && value.length > 0 && value.length <= 128,
        )
      )
        throw new Error('provider_schema');
      const x = typeof town.x === 'string' ? Number(town.x) : town.x;
      const y = typeof town.y === 'string' ? Number(town.y) : town.y;
      if (
        typeof x !== 'number' ||
        !Number.isFinite(x) ||
        typeof y !== 'number' ||
        !Number.isFinite(y) ||
        !japanBounds(y, x)
      )
        throw new Error('provider_schema');
      const townName = String(names[2]);
      const floorSpecific = floorSuffix.test(townName);
      return {
        names: [String(names[0]), String(names[1]), townName.replace(floorSuffix, '')],
        distance: distanceMeters(lat, lon, y, x),
        floorSpecific,
        postal:
          !floorSpecific && typeof town.postal === 'string' && /^\d{3}-?\d{4}$/.test(town.postal)
            ? town.postal
            : undefined,
      };
    })
    .filter((candidate) => candidate.names[2].length > 0)
    .sort(
      (a, b) => a.distance - b.distance || a.names.join('').localeCompare(b.names.join(''), 'ja'),
    );
  const selected = candidates[0];
  if (!selected) return null;
  if (selected.distance > 10_000) return null;
  return {
    formatted: `${selected.names[0]}${selected.names[1]}${selected.names[2]}`,
    uncertainty: selected.distance,
    granularity: selected.floorSpecific ? ('town_or_facility' as const) : ('town' as const),
    ...(selected.postal ? { postal_code: selected.postal } : {}),
  };
}

export const japaneseReverseGeocodeRoutes = new Hono<{ Bindings: Env; Variables: Vars }>();
japaneseReverseGeocodeRoutes.post(
  '/api/devices/:id/locations/:recordId/reverse-geocode-japanese',
  async (c) => {
    const ownerId = c.get('ownerId'),
      deviceId = c.req.param('id'),
      recordId = c.req.param('recordId');
    const fail = (code: string, status: 400 | 404 | 409 | 422 | 503 = 422) =>
      c.json({ code }, status);
    if (recordId.length > 128 || Number(c.req.header('Content-Length') ?? 0) > 1024)
      return fail('invalid_request', 400);
    const parsed = requestSchema.safeParse(await readBoundedJson(c.req.raw, 1024));
    if (!parsed.success) return fail('consent_required');

    const row = await c.env.DB.prepare(
      `SELECT t.payload_json FROM telemetry_records t JOIN devices d ON d.id=t.device_id AND d.owner_id=? AND d.revoked_at_ms IS NULL WHERE t.device_id=? AND t.record_id=? AND t.kind='location'`,
    )
      .bind(ownerId, deviceId, recordId)
      .first<{ payload_json: string }>();
    if (!row) return fail('location_not_found', 404);
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      return fail('location_invalid');
    }
    const location = recordSchema.safeParse(payload);
    if (
      !location.success ||
      location.data.kind !== 'location' ||
      location.data.data.status !== 'ok' ||
      location.data.observed_at_ms === null ||
      !['gnss', 'network'].includes(location.data.time_quality) ||
      location.data.test_run_id ||
      !['gnss', 'wifi', 'groundfix'].includes(location.data.data.method) ||
      typeof location.data.data.accuracy_m !== 'number' ||
      location.data.data.accuracy_m > 50
    )
      return fail('location_accuracy_insufficient');
    const { lat, lon } = location.data.data;
    if (!japanBounds(lat, lon)) return fail('unsupported_region');

    const now = Date.now(),
      requestId = parsed.data.request_id;
    const existing = await c.env.DB.prepare(
      'SELECT location_record_id,status FROM japanese_reverse_geocode_requests WHERE device_id=? AND owner_id=? AND request_id=?',
    )
      .bind(deviceId, ownerId, requestId)
      .first<Receipt>();
    if (existing)
      return c.json(
        {
          code:
            existing.location_record_id === recordId ? 'duplicate_request' : 'idempotency_conflict',
          previous_status: existing.status,
        },
        409,
      );
    const prior = await c.env.DB.prepare(
      "SELECT request_id,status FROM japanese_reverse_geocode_requests WHERE device_id=? AND owner_id=? AND location_record_id=? AND status='ok' LIMIT 1",
    )
      .bind(deviceId, ownerId, recordId)
      .first<{ request_id: string; status: string }>();
    if (prior && !parsed.data.requery)
      return c.json({ code: 'already_processed', previous_status: prior.status }, 409);
    if (parsed.data.requery) {
      await c.env.DB.prepare(
        "UPDATE japanese_reverse_geocode_requests SET status='uncertain',updated_at_ms=? WHERE device_id=? AND owner_id=? AND location_record_id=? AND status='pending' AND updated_at_ms<=?",
      )
        .bind(now, deviceId, ownerId, recordId, now - 120_000)
        .run();
    }
    try {
      const inserted = await c.env.DB.prepare(
        `INSERT INTO japanese_reverse_geocode_requests(device_id,owner_id,request_id,location_record_id,provider,status,consent_at_ms,created_at_ms,updated_at_ms)
       SELECT ?,?, ?,?,'heartrails','pending',?,?,?
       WHERE NOT EXISTS (
         SELECT 1 FROM japanese_reverse_geocode_requests WHERE device_id=? AND owner_id=? AND request_id=?
       ) AND (?=1 OR NOT EXISTS (
         SELECT 1 FROM japanese_reverse_geocode_requests WHERE device_id=? AND owner_id=? AND location_record_id=? AND status='ok'
       ))`,
      )
        .bind(
          deviceId,
          ownerId,
          requestId,
          recordId,
          now,
          now,
          now,
          deviceId,
          ownerId,
          requestId,
          parsed.data.requery ? 1 : 0,
          deviceId,
          ownerId,
          recordId,
        )
        .run();
      if ((inserted.meta.changes ?? 0) === 0) return c.json({ code: 'already_processed' }, 409);
    } catch {
      return c.json({ code: 'request_pending' }, 409);
    }

    let result: Awaited<ReturnType<typeof lookupHeartrails>> = null;
    let status = 'ok';
    try {
      result = await lookupHeartrails(lat, lon);
      if (!result) status = 'not_found';
    } catch {
      status = 'uncertain';
    }
    await c.env.DB.prepare(
      "UPDATE japanese_reverse_geocode_requests SET status=?,updated_at_ms=? WHERE device_id=? AND owner_id=? AND request_id=? AND status='pending'",
    )
      .bind(status, Date.now(), deviceId, ownerId, requestId)
      .run();
    if (status === 'ok' && result)
      return c.json({ status: 'ok', request_id: requestId, address: result });
    return c.json(
      {
        status,
        request_id: requestId,
        ...(status === 'uncertain' ? { code: 'provider_unavailable' } : {}),
      },
      status === 'uncertain' ? 503 : 200,
    );
  },
);
