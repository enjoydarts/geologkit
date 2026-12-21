import type { PageServerLoad } from './$types';
export const load: PageServerLoad = async ({ fetch, url, parent }) => {
  const inherited = await parent();
  const devices = (inherited.devices ?? []) as { id: string; name: string }[];
  const device = devices.find((d) => d.id === url.searchParams.get('device')) ?? devices[0] ?? null;
  try {
    const [r, deviceResponse] = await Promise.all([
      fetch('/api/firmware/releases'),
      device
        ? fetch(`/api/firmware/devices/${encodeURIComponent(device.id)}`)
        : Promise.resolve(null),
    ]);
    return {
      firmware: r.ok ? await r.json() : null,
      device,
      deviceFirmware: deviceResponse?.ok ? await deviceResponse.json() : null,
    };
  } catch {
    return { firmware: null, device, deviceFirmware: null };
  }
};
