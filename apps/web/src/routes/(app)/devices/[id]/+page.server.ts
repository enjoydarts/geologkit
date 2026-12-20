import type { PageServerLoad } from './$types';
export const load: PageServerLoad = async ({ fetch, params, url }) => {
  try {
    const base = `/api/devices/${encodeURIComponent(params.id)}`;
    const [r, capabilities, led, identity, simUsage] = await Promise.all([
      fetch(`${base}/summary`),
      fetch(`${base}/capabilities`).catch(() => null),
      fetch(`${base}/led`).catch(() => null),
      fetch(`${base}/identity`).catch(() => null),
      fetch(
        `${base}/sim-usage?${new URLSearchParams({ include_daily: 'true', ...(url.searchParams.has('sim_month') ? { month: url.searchParams.get('sim_month')! } : {}) })}`,
      ).catch(() => null),
    ]);
    return {
      summary: r.ok ? await r.json() : null,
      capabilities: capabilities?.ok ? await capabilities.json() : null,
      led: led?.ok ? await led.json() : null,
      identity: identity?.ok ? await identity.json() : null,
      simUsage: simUsage?.ok ? await simUsage.json() : null,
      currentMonth: new Date().toISOString().slice(0, 7),
    };
  } catch {
    return {
      summary: null,
      capabilities: null,
      led: null,
      identity: null,
      simUsage: null,
      currentMonth: new Date().toISOString().slice(0, 7),
    };
  }
};
