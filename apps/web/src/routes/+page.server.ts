import type { PageServerLoad } from './$types';
import { fetchLocationPages } from '$lib/location-pages';
type Device = { id: string; name?: string; firmware_version?: string | null };
export const load: PageServerLoad = async ({ fetch, url }) => {
  try {
    const response = await fetch('/api/devices');
    if (!response.ok) return { summary: null, locations: [], environmentRows: [], device: null };
    const { devices = [] } = (await response.json()) as { devices: Device[] };
    const device =
      devices.find((item) => item.id === url.searchParams.get('device')) ?? devices[0] ?? null;
    if (!device) return { summary: null, locations: [], environmentRows: [], device: null };
    const from = Date.now() - 86400000;
    const to = Date.now();
    const [summaryResponse, locationPage, environmentResponse] = await Promise.all([
      fetch(`/api/devices/${encodeURIComponent(device.id)}/summary`),
      fetchLocationPages(fetch, device.id, from, to, 3),
      fetch(`/api/devices/${encodeURIComponent(device.id)}/environment?limit=100`),
    ]);
    const summary = summaryResponse.ok ? await summaryResponse.json() : null;
    const environmentPage = environmentResponse.ok
      ? ((await environmentResponse.json()) as { records?: unknown[] })
      : null;
    return {
      summary,
      locations: locationPage.records,
      locationsTruncated: locationPage.truncated,
      locationsLoadError: locationPage.loadError,
      environmentRows: environmentPage?.records ?? [],
      device,
    };
  } catch {
    return { summary: null, locations: [], environmentRows: [], device: null };
  }
};
