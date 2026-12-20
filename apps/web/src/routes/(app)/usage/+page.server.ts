import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ fetch }) => {
  const periodStart = new Date();
  periodStart.setDate(1);
  periodStart.setHours(0, 0, 0, 0);
  const from = periodStart.getTime();
  const to = Date.now();

  try {
    const [overviewResponse, dailyResponse, invoiceResponse] = await Promise.all([
      fetch('/api/usage/nrf-cloud'),
      fetch(`/api/usage/nrf-cloud/daily?from=${from}&to=${to}`),
      fetch('/api/usage/nrf-cloud/invoices'),
    ]);
    return {
      overview: overviewResponse.ok ? await overviewResponse.json() : null,
      daily: dailyResponse.ok ? await dailyResponse.json() : null,
      invoices: invoiceResponse.ok ? (await invoiceResponse.json()).invoices : [],
      unavailable: !overviewResponse.ok,
      billingUrl: 'https://nrfcloud.com/#/billing',
    };
  } catch {
    return {
      overview: null,
      daily: null,
      invoices: [],
      unavailable: true,
      billingUrl: 'https://nrfcloud.com/#/billing',
    };
  }
};
