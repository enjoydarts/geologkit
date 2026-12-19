import type { PageServerLoad } from './$types';
export const load: PageServerLoad = async ({ fetch, params }) => {
  try {
    const base = `/api/devices/${encodeURIComponent(params.id)}`;
    const [r, capabilities] = await Promise.all([
      fetch(`${base}/summary`),
      fetch(`${base}/capabilities`).catch(() => null),
    ]);
    return {
      summary: r.ok ? await r.json() : null,
      capabilities: capabilities?.ok ? await capabilities.json() : null,
    };
  } catch {
    return { summary: null, capabilities: null };
  }
};
