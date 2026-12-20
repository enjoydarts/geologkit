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
type ProviderFailure = {
  reason:
    | 'provider_http_error'
    | 'provider_response_invalid'
    | 'provider_response_too_large'
    | 'provider_redirect'
    | 'timeout'
    | 'transport_error';
  http_status?: number;
  transport_kind?: 'runtime' | 'tls' | 'network' | 'response_stream';
};
class HeartrailsError extends Error {
  constructor(readonly failure: ProviderFailure) {
    super(failure.reason);
  }
}

const failure = (reason: ProviderFailure['reason'], extras: Omit<ProviderFailure, 'reason'> = {}) =>
  new HeartrailsError({ reason, ...extras });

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

export async function lookupHeartrails(lat: number, lon: number, fetcher?: typeof fetch) {
  const send =
    fetcher ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const url = new URL('https://geoapi.heartrails.com/api/json');
  url.searchParams.set('method', 'searchByGeoLocation');
  url.searchParams.set('x', String(lon));
  url.searchParams.set('y', String(lat));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    let response: Response;
    try {
      response = await send(url.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: { accept: 'application/json' },
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('Location');
        let target: URL | null = null;
        try {
          if (location) target = new URL(location, url);
        } catch {
          /* reject malformed redirect */
        }
        const allowed =
          target &&
          target.protocol === 'https:' &&
          target.hostname === 'geoapi.heartrails.com' &&
          !target.username &&
          !target.password &&
          !target.port &&
          target.pathname === url.pathname &&
          target.search === url.search &&
          target.hash === '';
        if (!allowed || !target || target.href === url.href)
          throw failure('provider_redirect', { http_status: response.status });
        await response.body?.cancel();
        response = await send(target.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: { accept: 'application/json' },
        });
      }
    } catch (error) {
      if (error instanceof HeartrailsError) throw error;
      if (controller.signal.aborted) throw failure('timeout');
      throw failure('transport_error', { transport_kind: classifyTransportError(error) });
    }
    if (!response.ok) throw failure('provider_http_error', { http_status: response.status });
    if (!response.body)
      throw failure('provider_response_invalid', { http_status: response.status });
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
          throw failure('provider_response_too_large', { http_status: response.status });
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof HeartrailsError) throw error;
      throw controller.signal.aborted
        ? failure('timeout')
        : failure('transport_error', {
            http_status: response.status,
            transport_kind: 'response_stream',
          });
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
      throw failure('provider_response_invalid', { http_status: response.status });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw failure('provider_response_invalid', { http_status: response.status });
    }
    const responseObject = (parsed as { response?: { location?: unknown; error?: unknown } })
      ?.response;
    if (!responseObject || typeof responseObject !== 'object')
      throw failure('provider_response_invalid', { http_status: response.status });
    if (responseObject.error !== undefined)
      throw failure('provider_response_invalid', { http_status: response.status });
    const locations = responseObject.location;
    if (!Array.isArray(locations))
      throw failure('provider_response_invalid', { http_status: response.status });
    if (locations.length === 0) return null;
    if (locations.length > 64)
      throw failure('provider_response_invalid', { http_status: response.status });
    const candidates = locations
      .flatMap((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
        const town = entry as HeartRailsTown;
        const names = [town.prefecture, town.city, town.town];
        if (
          !names.every(
            (value) => typeof value === 'string' && value.length > 0 && value.length <= 128,
          )
        )
          return [];
        const x = typeof town.x === 'string' ? Number(town.x) : town.x;
        const y = typeof town.y === 'string' ? Number(town.y) : town.y;
        if (
          typeof x !== 'number' ||
          !Number.isFinite(x) ||
          typeof y !== 'number' ||
          !Number.isFinite(y) ||
          !japanBounds(y, x)
        )
          return [];
        const townName = String(names[2]);
        const floorSpecific = floorSuffix.test(townName);
        return [
          {
            names: [String(names[0]), String(names[1]), townName.replace(floorSuffix, '')],
            distance: distanceMeters(lat, lon, y, x),
            floorSpecific,
            postal:
              !floorSpecific &&
              typeof town.postal === 'string' &&
              /^\d{3}-?\d{4}$/.test(town.postal)
                ? town.postal
                : undefined,
          },
        ];
      })
      .sort((a, b) => a.distance - b.distance);
    if (candidates.length === 0)
      throw failure('provider_response_invalid', { http_status: response.status });
    const selected = candidates[0];
    if (!selected) return null;
    if (selected.distance > 10_000) return null;
    return {
      formatted: `${selected.names[0]}${selected.names[1]}${selected.names[2]}`,
      uncertainty: selected.distance,
      granularity: selected.floorSpecific ? ('town_or_facility' as const) : ('town' as const),
      ...(selected.postal ? { postal_code: selected.postal } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}

function classifyTransportError(error: unknown): ProviderFailure['transport_kind'] {
  const message = error instanceof Error ? error.message : '';
  if (/illegal invocation|is not a function/i.test(message)) return 'runtime';
  if (/tls|certificate|ssl/i.test(message)) return 'tls';
  return 'network';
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
    let providerFailure: ProviderFailure | undefined;
    try {
      result = await lookupHeartrails(lat, lon);
      if (!result) status = 'not_found';
    } catch (error) {
      status = 'uncertain';
      providerFailure =
        error instanceof HeartrailsError
          ? error.failure
          : { reason: 'transport_error', transport_kind: classifyTransportError(error) };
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
        ...(status === 'uncertain' ? { code: 'provider_unavailable', ...providerFailure } : {}),
      },
      status === 'uncertain' ? 503 : 200,
    );
  },
);
