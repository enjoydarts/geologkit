import type { PageServerLoad } from './$types';

const DAY_MS = 24 * 60 * 60 * 1000;

export const load: PageServerLoad = async ({ fetch, url, parent }) => {
  const parentData = await parent();
  const devices = (parentData.devices ?? []) as { id: string; name?: string }[];
  const device = devices.find((item) => item.id === url.searchParams.get('device')) ?? devices[0];
  const requestedPeriod = url.searchParams.get('period');
  const period = requestedPeriod === '24h' || requestedPeriod === '30d' ? requestedPeriod : '7d';
  const to = Date.now();
  const from = to - (period === '24h' ? DAY_MS : period === '30d' ? 30 * DAY_MS : 7 * DAY_MS);
  if (!device) return { devices, deviceId: null, result: null, loadError: false, from, to, period };
  try {
    const response = await fetch(
      `/api/devices/${encodeURIComponent(device.id)}/location-usage?from=${from}&to=${to}`,
    );
    return {
      devices,
      deviceId: device.id,
      result: response.ok ? await response.json() : null,
      loadError: !response.ok,
      from,
      to,
      period,
    };
  } catch {
    return { devices, deviceId: device.id, result: null, loadError: true, from, to, period };
  }
};
