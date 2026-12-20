import type { PageServerLoad } from './$types';
import { fetchLocationPages } from '$lib/location-pages';
export const load: PageServerLoad = async ({ fetch, url, parent }) => {
  const { devices } = await parent();
  const device =
    devices.find((d: { id: string }) => d.id === url.searchParams.get('device')) ?? devices[0];
  const raw = url.searchParams.get('date');
  const from =
    raw && /^\d{4}-\d{2}-\d{2}$/.test(raw)
      ? Date.parse(raw + 'T00:00:00+09:00')
      : Date.now() - 86400000;
  const to = raw ? from + 86400000 : Date.now();
  if (!device || !Number.isFinite(from)) return { locations: [], date: raw ?? '', device: null };
  try {
    const [result, recovery, catalog] = await Promise.all([
      fetchLocationPages(fetch, device.id, from, to, 20),
      fetch(
        `/api/devices/${encodeURIComponent(device.id)}/route-recovery/gaps?from=${from}&to=${to}`,
      )
        .then((response) => (response.ok ? response.json() : null))
        .catch(() => null),
      fetch('/api/route-recovery/datasets')
        .then((response) => (response.ok ? response.json() : null))
        .catch(() => null),
    ]);
    return {
      locations: result.records,
      date: raw ?? '',
      device: device.id,
      truncated: result.truncated,
      locationsLoadError: result.loadError,
      from,
      to,
      gaps: recovery?.gaps ?? [],
      recoveryAvailable: recovery !== null,
      datasets: catalog?.datasets ?? [],
    };
  } catch {
    return {
      locations: [],
      locationsLoadError: true,
      date: raw ?? '',
      device: device.id,
      from,
      to,
      gaps: [],
      recoveryAvailable: false,
      datasets: [],
    };
  }
};
