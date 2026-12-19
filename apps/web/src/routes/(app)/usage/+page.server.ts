import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ fetch }) => {
  const periodStart = new Date();
  periodStart.setDate(1);
  periodStart.setHours(0, 0, 0, 0);
  const from = periodStart.getTime();
  const to = Date.now();

  try {
    const [overviewResponse, dailyResponse] = await Promise.all([
      fetch('/api/usage/nrf-cloud'),
      fetch(`/api/usage/nrf-cloud/daily?from=${from}&to=${to}`),
    ]);
    return {
      overview: overviewResponse.ok ? await overviewResponse.json() : null,
      daily: dailyResponse.ok ? await dailyResponse.json() : null,
      unavailable: !overviewResponse.ok,
      billingUrl: 'https://nrfcloud.com/#/billing',
    };
  } catch {
    return {
      overview: null,
      daily: null,
      unavailable: true,
      billingUrl: 'https://nrfcloud.com/#/billing',
    };
  }
};
