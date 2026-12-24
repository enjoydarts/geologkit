import type { PageServerLoad } from './$types';
import { fetchLocationPages } from '$lib/location-pages';
import type { LocationRecord } from '$lib/track';

function hasClosedGnssGap(records: LocationRecord[]) {
  const byBoot = new Map<string, { anchorMs: number; failureMs: number | null }>();
  for (const record of records) {
    const time = record.observed_at_ms;
    if (!record.boot_id || time == null || record.data.method !== 'gnss') continue;
    const prior = byBoot.get(record.boot_id);
    if (
      record.data.status === 'ok' &&
      typeof record.data.lat === 'number' &&
      typeof record.data.lon === 'number' &&
      typeof record.data.accuracy_m === 'number'
    ) {
      if (prior?.failureMs != null && prior.failureMs < time) return true;
      byBoot.set(record.boot_id, { anchorMs: time, failureMs: prior?.failureMs ?? null });
    } else if (
      prior &&
      prior.anchorMs < time &&
      ['no_fix', 'timeout', 'error'].includes(record.data.status)
    ) {
      prior.failureMs ??= time;
    }
  }
  return false;
}

export const load: PageServerLoad = async ({ fetch, url, parent }) => {
  const { devices } = await parent();
  const device =
    devices.find((d: { id: string }) => d.id === url.searchParams.get('device')) ?? devices[0];
  const raw = url.searchParams.get('date');
  const now = Date.now();
  const from =
    raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? Date.parse(raw + 'T00:00:00+09:00') : now - 86400000;
  const to = raw ? from + 86400000 : now;
  if (!device || !Number.isFinite(from)) return { locations: [], date: raw ?? '', device: null };
  try {
    const [result, recovery] = await Promise.all([
      fetchLocationPages(fetch, device.id, from, to, 20),
      fetch(
        `/api/devices/${encodeURIComponent(device.id)}/route-recovery/gaps?from=${from}&to=${to}`,
      )
        .then((response) => (response.ok ? response.json() : null))
        .catch(() => null),
    ]);
    return {
      locations: result.records,
      date: raw ?? '',
      device: device.id,
      truncated: result.truncated,
      locationsLoadError: result.loadError,
      from,
      to,
      gaps: recovery?.gaps ?? [],
      recoveryAvailable: recovery !== null,
      automaticRecoveryEligible:
        recovery !== null &&
        !result.loadError &&
        !result.truncated &&
        result.records.length <= 10000 &&
        hasClosedGnssGap(result.records),
    };
  } catch {
    return {
      locations: [],
      locationsLoadError: true,
      date: raw ?? '',
      device: device.id,
      from,
      to,
      gaps: [],
      recoveryAvailable: false,
    };
  }
};
