import type { PageServerLoad } from './$types';
type Device = { id: string; name?: string };
export const load: PageServerLoad = async ({ fetch, url }) => {
  try {
    const response = await fetch('/api/devices');
    if (!response.ok) return { summary: null, locations: [], environmentRows: [], device: null };
    const { devices = [] } = (await response.json()) as { devices: Device[] };
    const device =
      devices.find((item) => item.id === url.searchParams.get('device')) ?? devices[0] ?? null;
    if (!device) return { summary: null, locations: [], environmentRows: [], device: null };
    const [summaryResponse, locationsResponse, environmentResponse] = await Promise.all([
      fetch(`/api/devices/${encodeURIComponent(device.id)}/summary`),
      fetch(`/api/devices/${encodeURIComponent(device.id)}/locations?limit=100`),
      fetch(`/api/devices/${encodeURIComponent(device.id)}/environment?limit=100`),
    ]);
    const summary = summaryResponse.ok ? await summaryResponse.json() : null;
    const locationPage = locationsResponse.ok
      ? ((await locationsResponse.json()) as { records?: unknown[]; next_cursor: string | null })
      : null;
    const environmentPage = environmentResponse.ok
      ? ((await environmentResponse.json()) as { records?: unknown[] })
      : null;
    return {
      summary,
      locations: locationPage?.records ?? [],
      environmentRows: environmentPage?.records ?? [],
      device,
    };
  } catch {
    return { summary: null, locations: [], environmentRows: [], device: null };
  }
};
