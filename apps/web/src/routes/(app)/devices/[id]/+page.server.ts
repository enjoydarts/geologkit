import type { PageServerLoad } from './$types';
export const load: PageServerLoad = async ({ fetch, params }) => {
  try {
    const base = `/api/devices/${encodeURIComponent(params.id)}`;
    const [r, capabilities, led, identity] = await Promise.all([
      fetch(`${base}/summary`),
      fetch(`${base}/capabilities`).catch(() => null),
      fetch(`${base}/led`).catch(() => null),
      fetch(`${base}/identity`).catch(() => null),
    ]);
    return {
      summary: r.ok ? await r.json() : null,
      capabilities: capabilities?.ok ? await capabilities.json() : null,
      led: led?.ok ? await led.json() : null,
      identity: identity?.ok ? await identity.json() : null,
    };
  } catch {
    return {
      summary: null,
      capabilities: null,
      led: null,
      identity: null,
    };
  }
};
