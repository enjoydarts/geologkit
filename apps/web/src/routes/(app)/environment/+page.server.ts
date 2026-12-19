import type { PageServerLoad } from './$types';
export const load: PageServerLoad = async ({ fetch, url }) => {
  try {
    const r = await fetch('/api/devices'),
      j = r.ok ? await r.json() : {},
      d =
        j.devices?.find((device: { id: string }) => device.id === url.searchParams.get('device')) ??
        j.devices?.[0];
    if (!d) return { rows: [] };
    const x = await fetch(`/api/devices/${d.id}/environment?limit=500`);
    return { rows: x.ok ? ((await x.json()).records ?? []) : [] };
  } catch {
    return { rows: [] };
  }
};
