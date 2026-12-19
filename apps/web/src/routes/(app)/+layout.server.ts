import type { LayoutServerLoad } from './$types';
export const load: LayoutServerLoad = async ({ fetch }) => {
  try {
    const r = await fetch('/api/devices');
    const j = r.ok ? await r.json() : {};
    return { devices: j.devices ?? [] };
  } catch {
    return { devices: [] };
  }
};
