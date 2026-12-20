import type { PageServerLoad } from './$types';
export const load: PageServerLoad = async ({ fetch, url, parent }) => {
  const inherited = await parent();
  const devices = (inherited.devices ?? []) as { id: string; name: string }[];
  try {
    const r = await fetch('/api/firmware/releases');
    return {
      firmware: r.ok ? await r.json() : null,
      device: devices.find((d) => d.id === url.searchParams.get('device')) ?? devices[0] ?? null,
    };
  } catch {
    return { firmware: null, device: null };
  }
};
