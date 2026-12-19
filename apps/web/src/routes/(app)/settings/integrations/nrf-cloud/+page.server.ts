import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ fetch }) => {
  const now = Date.now();
  const currentPeriodStartMs = Date.UTC(
    new Date(now).getUTCFullYear(),
    new Date(now).getUTCMonth(),
    1,
  );
  const currentPeriodEndMs = Date.UTC(
    new Date(now).getUTCFullYear(),
    new Date(now).getUTCMonth() + 1,
    1,
  );
  try {
    const response = await fetch('/api/settings/nrf-cloud');
    return {
      settings: response.ok ? await response.json() : null,
      etag: response.headers.get('ETag'),
      currentPeriodStartMs,
      currentPeriodEndMs,
      unavailable: !response.ok,
    };
  } catch {
    return {
      settings: null,
      etag: null,
      currentPeriodStartMs,
      currentPeriodEndMs,
      unavailable: true,
    };
  }
};
