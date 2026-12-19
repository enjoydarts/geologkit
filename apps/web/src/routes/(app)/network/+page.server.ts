import type { PageServerLoad } from './$types';
export const load: PageServerLoad = async ({ fetch, url, parent }) => {
  try {
    const r = await fetch('/api/devices'),
      j = r.ok ? await r.json() : {},
      d =
        j.devices?.find((device: { id: string }) => device.id === url.searchParams.get('device')) ??
        j.devices?.[0];
    if (!d) return { rows: [], summary: null, deviceId: null, devices: [] };
    const [a, b] = await Promise.all([
      fetch(`/api/devices/${d.id}/health?limit=500`),
      fetch(`/api/devices/${d.id}/summary`),
    ]);
    return {
      rows: a.ok ? ((await a.json()).records ?? []) : [],
      summary: b.ok ? await b.json() : null,
      deviceId: d.id,
      devices: j.devices ?? [],
    };
  } catch {
    return { rows: [], summary: null, deviceId: null, devices: [] };
  }
};
