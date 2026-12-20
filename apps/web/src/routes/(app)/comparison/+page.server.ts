import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ fetch, url, parent }) => {
  const parentData = await parent();
  const devices = (parentData.devices ?? []) as { id: string; name?: string }[];
  const device = devices.find((item) => item.id === url.searchParams.get('device')) ?? devices[0];
  if (!device) return { devices, deviceId: null, automatic: null, loadError: false };
  try {
    const response = await fetch(
      `/api/devices/${encodeURIComponent(device.id)}/network/compare?auto=true&sample_limit=20000`,
    );
    return {
      devices,
      deviceId: device.id,
      automatic: response.ok ? await response.json() : null,
      loadError: !response.ok,
    };
  } catch {
    return { devices, deviceId: device.id, automatic: null, loadError: true };
  }
};
