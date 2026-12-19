import type { PageServerLoad } from './$types';
export const load: PageServerLoad = async ({ fetch, params }) => {
  try {
    const r = await fetch(`/api/devices/${params.id}/summary`);
    return { summary: r.ok ? await r.json() : null };
  } catch {
    return { summary: null };
  }
};
