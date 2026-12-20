import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ fetch, parent, url }) => {
  const parentData = await parent();
  const device =
    parentData.devices?.find(
      (entry: { id: string }) => entry.id === url.searchParams.get('device'),
    ) ?? parentData.devices?.[0];
  const currentMonth = new Date().toISOString().slice(0, 7);
  if (!device) return { simUsage: null, currentMonth, deviceId: null };

  try {
    const params = new URLSearchParams({ include_daily: 'true' });
    const month = url.searchParams.get('sim_month');
    if (month) params.set('month', month);
    const response = await fetch(
      `/api/devices/${encodeURIComponent(device.id)}/sim-usage?${params}`,
    );
    return {
      simUsage: response.ok ? await response.json() : null,
      currentMonth,
      deviceId: device.id,
    };
  } catch {
    return { simUsage: null, currentMonth, deviceId: device.id };
  }
};
