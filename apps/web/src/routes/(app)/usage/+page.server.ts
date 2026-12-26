import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ fetch, parent, url }) => {
  const { devices } = await parent();
  const selected = url.searchParams.get('device');
  const device = devices.find((item: { id: string }) => item.id === selected) ?? devices[0];
  const devicePath = device ? `/api/devices/${encodeURIComponent(device.id)}` : null;
  const now = new Date();
  const from = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const to = now.getTime();

  // The owner-wide ledger is still useful when an individual device has no data.
  async function read(path: string) {
    try {
      const response = await fetch(path);
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  }

  const [overview, daily, invoices, locationUsage, batteryEstimate] = await Promise.all([
    read('/api/usage/nrf-cloud'),
    read(`/api/usage/nrf-cloud/daily?from=${from}&to=${to}`),
    read('/api/usage/nrf-cloud/invoices'),
    devicePath ? read(`${devicePath}/location-usage?from=${from}&to=${to}`) : null,
    devicePath
      ? read(`${devicePath}/power/estimate?from=${to - 12 * 3600000}&to=${to}&reserve_soc_pct=5`)
      : null,
  ]);
  return {
    overview,
    daily,
    invoices: invoices?.invoices ?? [],
    locationUsage,
    batteryEstimate,
    device: device ?? null,
    unavailable: !overview,
    billingUrl: 'https://nrfcloud.com/#/billing',
  };
};
