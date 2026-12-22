import { z } from 'zod';
import { readBoundedJson } from './bounded-json';

const MAX_CACHE_AGE_MS = 60 * 60 * 1000;
const MIN_REFRESH_INTERVAL_MS = 15 * 60 * 1000;
type Db = Pick<D1Database, 'prepare'>;
export type ShadowEnv = {
  DB: D1Database;
  NRF_CLOUD_SHADOW_READ_ENABLED?: string;
  NRF_CLOUD_SHADOW_READ_OAT?: string;
  fetch?: typeof fetch;
};
const sectionSchema = z.object({
  present: z.boolean(),
  alerts_enabled: z.boolean().nullable(),
  log_level: z.number().int().nullable(),
});
const stateSchema = z.object({
  reported: sectionSchema,
  desired: sectionSchema,
  delta: sectionSchema,
  metadata_present: z.boolean(),
  version: z.number().int().nonnegative().safe().nullable(),
});
export const nrfCloudShadowSchema = z.object({
  device_id: z.string(),
  source: z.literal('nrf_cloud_shadow_cache'),
  status: z.enum(['unknown', 'fresh', 'stale']),
  state: stateSchema.nullable(),
  provider_version: z.number().int().nullable(),
  fetched_at_ms: z.number().nullable(),
  mapped: z.boolean(),
});
const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
function section(value: unknown) {
  const state = object(value),
    control = object(state?.control);
  return {
    present: state !== null && Object.keys(state).length > 0,
    alerts_enabled: typeof control?.alertsEn === 'boolean' ? control.alertsEn : null,
    log_level:
      typeof control?.logLvl === 'number' && Number.isSafeInteger(control.logLvl)
        ? control.logLvl
        : null,
  };
}
// The provider permits arbitrary custom state, including identifiers and secrets.
// Persist only the documented typed control fields and section presence.
export function summarizeShadow(value: unknown) {
  const state = object(value);
  if (!state || !['reported', 'desired', 'delta'].some((key) => object(state[key]) !== null))
    return null;
  return stateSchema.parse({
    reported: section(state.reported),
    desired: section(state.desired),
    delta: section(state.delta),
    metadata_present: object(state.metadata) !== null,
    version:
      typeof state.version === 'number' && Number.isSafeInteger(state.version) && state.version >= 0
        ? state.version
        : null,
  });
}

export async function getNrfCloudShadow(
  db: Db,
  ownerId: string,
  deviceId: string,
  now = Date.now(),
) {
  const row = await db
    .prepare(
      `SELECT c.state_json,c.provider_version,c.fetched_at_ms FROM nrf_cloud_shadow_cache c JOIN devices d ON d.id=c.device_id AND d.owner_id=c.owner_id AND d.revoked_at_ms IS NULL WHERE c.owner_id=? AND c.device_id=?`,
    )
    .bind(ownerId, deviceId)
    .first<{
      state_json: string | null;
      provider_version: number | null;
      fetched_at_ms: number | null;
    }>();
  let state: z.infer<typeof stateSchema> | null = null;
  if (row?.state_json) {
    try {
      const parsed = stateSchema.safeParse(JSON.parse(row.state_json));
      if (parsed.success) state = parsed.data;
    } catch {
      /* corrupt cache is unknown */
    }
  }
  const status =
    !state || row?.fetched_at_ms == null
      ? 'unknown'
      : now - row.fetched_at_ms > MAX_CACHE_AGE_MS || row.fetched_at_ms > now
        ? 'stale'
        : 'fresh';
  return nrfCloudShadowSchema.parse({
    device_id: deviceId,
    source: 'nrf_cloud_shadow_cache',
    status,
    state,
    provider_version: row?.provider_version ?? null,
    fetched_at_ms: row?.fetched_at_ms ?? null,
    mapped: !!row,
  });
}

export async function refreshNrfCloudShadow(
  env: ShadowEnv,
  ownerId: string,
  deviceId: string,
  now = Date.now(),
) {
  if (env.NRF_CLOUD_SHADOW_READ_ENABLED !== 'true')
    return { ok: false as const, code: 'feature_disabled' };
  if (!env.NRF_CLOUD_SHADOW_READ_OAT)
    return { ok: false as const, code: 'provider_credentials_unavailable' };
  const mapping = await env.DB.prepare(
    `SELECT c.org_slug,c.project_slug,c.provider_device_id FROM nrf_cloud_shadow_cache c JOIN devices d ON d.id=c.device_id AND d.owner_id=c.owner_id AND d.revoked_at_ms IS NULL WHERE c.owner_id=? AND c.device_id=?`,
  )
    .bind(ownerId, deviceId)
    .first<{ org_slug: string; project_slug: string; provider_device_id: string }>();
  if (!mapping) return { ok: false as const, code: 'mapping_unconfirmed' };
  if (
    ![mapping.org_slug, mapping.project_slug, mapping.provider_device_id].every((value) =>
      /^[A-Za-z0-9_-]{1,128}$/.test(value),
    )
  )
    return { ok: false as const, code: 'invalid_mapping' };
  const claim = await env.DB.prepare(
    `INSERT INTO nrf_cloud_shadow_refresh_limits(owner_id,device_id,last_refresh_at_ms) VALUES(?,?,?) ON CONFLICT(owner_id,device_id) DO UPDATE SET last_refresh_at_ms=excluded.last_refresh_at_ms WHERE nrf_cloud_shadow_refresh_limits.last_refresh_at_ms<=?`,
  )
    .bind(ownerId, deviceId, now, now - MIN_REFRESH_INTERVAL_MS)
    .run();
  if (!claim.meta.changes) return { ok: false as const, code: 'refresh_rate_limited' };
  const path = [mapping.org_slug, mapping.project_slug, mapping.provider_device_id].map(
    encodeURIComponent,
  );
  const url = `https://api.nrfcloud.com/v1/organizations/${path[0]}/projects/${path[1]}/long-range/devices/${path[2]}/state`;
  let response: Response;
  try {
    response = await (env.fetch ?? fetch)(url, {
      headers: {
        Authorization: `Bearer ${env.NRF_CLOUD_SHADOW_READ_OAT}`,
        Accept: 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return { ok: false as const, code: 'provider_unavailable' };
  }
  if (!response.ok) return { ok: false as const, code: 'provider_unavailable' };
  const state = summarizeShadow(await readBoundedJson(response, 65536));
  if (!state) return { ok: false as const, code: 'invalid_provider_response' };
  await env.DB.prepare(
    `UPDATE nrf_cloud_shadow_cache SET state_json=?,provider_version=?,fetched_at_ms=? WHERE owner_id=? AND device_id=? AND org_slug=? AND project_slug=? AND provider_device_id=? AND (fetched_at_ms IS NULL OR fetched_at_ms<=?)`,
  )
    .bind(
      JSON.stringify(state),
      state.version,
      now,
      ownerId,
      deviceId,
      mapping.org_slug,
      mapping.project_slug,
      mapping.provider_device_id,
      now,
    )
    .run();
  return { ok: true as const, ...(await getNrfCloudShadow(env.DB, ownerId, deviceId, now)) };
}
