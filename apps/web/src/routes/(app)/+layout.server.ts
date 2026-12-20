import type { LayoutServerLoad } from './$types';
import { redirect } from '@sveltejs/kit';
export const load: LayoutServerLoad = async ({ fetch, url }) => {
  let r: Response;
  try {
    r = await fetch('/api/devices');
  } catch {
    return { devices: [] };
  }
  if (r.status === 401) {
    redirect(303, `/login?returnTo=${encodeURIComponent(url.pathname + url.search)}`);
  }
  try {
    const j = r.ok ? await r.json() : {};
    return { devices: j.devices ?? [] };
  } catch {
    return { devices: [] };
  }
};
