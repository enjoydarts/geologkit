import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ fetch, url }) => {
  try {
    const devicesResponse = await fetch('/api/devices');
    const { devices = [] } = devicesResponse.ok ? await devicesResponse.json() : {};
    const device =
      devices.find((item: { id: string }) => item.id === url.searchParams.get('device')) ??
      devices[0];
    if (!device)
      return {
        device: null,
        enabled: false,
        latest: null,
        summaries: [],
        events: [],
        unsyncedEvents: [],
        days: 7,
      };
    const devicePath = `/api/devices/${encodeURIComponent(device.id)}`;
    const capabilityResponse = await fetch(`${devicePath}/capabilities`);
    const capability = capabilityResponse.ok ? await capabilityResponse.json() : null;
    const enabled = capability?.motion_telemetry_enabled === true;
    if (!enabled)
      return {
        device,
        enabled,
        latest: null,
        summaries: [],
        events: [],
        unsyncedEvents: [],
        days: 7,
      };
    const now = Date.now();
    const days = url.searchParams.get('days') === '30' ? 30 : 7;
    const query = new URLSearchParams({
      from: String(now - days * 86400000),
      to: String(now),
      limit: '1000',
      order: 'desc',
    });
    const eventQuery = new URLSearchParams({
      from: String(now - 7 * 86400000),
      to: String(now),
      limit: '1000',
      order: 'desc',
    });
    const [
      latestResponse,
      summaryResponse,
      eventsResponse,
      unknownResponse,
      unknownEventsResponse,
    ] = await Promise.all([
      fetch(`${devicePath}/summary`),
      fetch(`${devicePath}/motion?${query}`),
      fetch(`${devicePath}/motion/events?${eventQuery}`),
      fetch(`${devicePath}/unknown-time?kind=motion_summary`),
      fetch(`${devicePath}/unknown-time?kind=motion_event`),
    ]);
    const latest = latestResponse.ok ? ((await latestResponse.json()).motion ?? null) : null;
    const summaries = summaryResponse.ok ? ((await summaryResponse.json()).records ?? []) : [];
    const eventPage = eventsResponse.ok ? await eventsResponse.json() : null;
    const events = eventPage?.records ?? [];
    const unsynced = unknownResponse.ok
      ? ((await unknownResponse.json()).records ?? []).sort(
          (a: { received_at_ms: number }, b: { received_at_ms: number }) =>
            b.received_at_ms - a.received_at_ms,
        )
      : [];
    const unsyncedEvents = unknownEventsResponse.ok
      ? ((await unknownEventsResponse.json()).records ?? []).sort(
          (a: { received_at_ms: number }, b: { received_at_ms: number }) =>
            b.received_at_ms - a.received_at_ms,
        )
      : [];
    return {
      device,
      enabled,
      latest,
      summaries,
      events,
      eventsNextCursor: eventPage?.next_cursor ?? null,
      eventRange: { from: now - 7 * 86400000, to: now },
      unsyncedEvents,
      days,
      unsynced,
      motionHistoryAvailable: summaryResponse.ok,
      unknownTimeAvailable: unknownResponse.ok,
      unsyncedEventsAvailable: unknownEventsResponse.ok,
    };
  } catch {
    return {
      device: null,
      enabled: false,
      latest: null,
      summaries: [],
      events: [],
      unsyncedEvents: [],
      days: 7,
    };
  }
};
