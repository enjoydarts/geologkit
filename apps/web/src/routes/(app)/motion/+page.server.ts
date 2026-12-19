import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ fetch, url }) => {
  try {
    const devicesResponse = await fetch('/api/devices');
    const { devices = [] } = devicesResponse.ok ? await devicesResponse.json() : {};
    const device =
      devices.find((item: { id: string }) => item.id === url.searchParams.get('device')) ??
      devices[0];
    if (!device) return { device: null, enabled: false, latest: null, summaries: [], events: [] };
    const devicePath = `/api/devices/${encodeURIComponent(device.id)}`;
    const capabilityResponse = await fetch(`${devicePath}/capabilities`);
    const capability = capabilityResponse.ok ? await capabilityResponse.json() : null;
    const enabled = capability?.motion_telemetry_enabled === true;
    if (!enabled) return { device, enabled, latest: null, summaries: [], events: [] };
    const now = Date.now();
    const query = new URLSearchParams({
      from: String(now - 7 * 86400000),
      to: String(now),
      limit: '100',
    });
    const [latestResponse, summaryResponse, eventsResponse] = await Promise.all([
      fetch(`${devicePath}/summary`),
      fetch(`${devicePath}/motion?${query}`),
      fetch(`${devicePath}/motion/events?${query}`),
    ]);
    const latest = latestResponse.ok ? ((await latestResponse.json()).motion ?? null) : null;
    const summaries = summaryResponse.ok ? ((await summaryResponse.json()).records ?? []) : [];
    const events = eventsResponse.ok ? ((await eventsResponse.json()).records ?? []) : [];
    return {
      device,
      enabled,
      latest,
      summaries,
      events,
    };
  } catch {
    return { device: null, enabled: false, latest: null, summaries: [], events: [] };
  }
};
