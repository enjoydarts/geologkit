import type { PageServerLoad } from './$types';
import { estimateMovementMode, type LocationRecord, type MotionRecord } from '$lib/motion';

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
        latestHealth: null,
        movementEstimate: null,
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
        latestHealth: null,
        movementEstimate: null,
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
    const deviceSummary = latestResponse.ok ? await latestResponse.json() : null;
    const latest = deviceSummary?.motion ?? null;
    const latestHealth = deviceSummary?.health ?? null;
    const summaries = summaryResponse.ok ? ((await summaryResponse.json()).records ?? []) : [];
    const unknownMotionPage = unknownResponse.ok ? await unknownResponse.json() : null;
    const unknownMotionRecords = unknownMotionPage?.records ?? [];
    const ambiguousNewerMotion =
      !unknownResponse.ok ||
      Boolean(unknownMotionPage?.next_cursor) ||
      Boolean(
        latest &&
        unknownMotionRecords.some((record: any) => {
          if (
            typeof record.received_at_ms !== 'number' ||
            record.received_at_ms <= latest.observed_at_ms
          )
            return false;
          if (record.boot_id !== latest.boot_id) return true;
          return (
            typeof record.monotonic_ms !== 'number' ||
            typeof latest.monotonic_ms !== 'number' ||
            record.monotonic_ms > latest.monotonic_ms
          );
        }),
      );
    let movementEstimate = estimateMovementMode([], [], Date.now());
    if (latest && typeof latest.observed_at_ms === 'number') {
      const nowMs = Date.now();
      const from = Math.max(0, latest.observed_at_ms - 3 * 60_000);
      const to = Math.min(nowMs, latest.observed_at_ms + 1);
      let locations: LocationRecord[] = [];
      let locationsComplete = false;
      if (to > from) {
        try {
          const locationResponse = await fetch(
            `${devicePath}/locations?${new URLSearchParams({
              from: String(from),
              to: String(to),
              limit: '100',
              order: 'desc',
            })}`,
          );
          if (locationResponse.ok) {
            const page = await locationResponse.json();
            locations = page.records ?? [];
            locationsComplete = page.next_cursor == null;
          }
        } catch {
          locationsComplete = false;
        }
      }
      movementEstimate = estimateMovementMode(
        [latest, ...summaries] as MotionRecord[],
        locations,
        nowMs,
        locationsComplete,
        ambiguousNewerMotion,
        summaryResponse.ok,
      );
    }
    const eventPage = eventsResponse.ok ? await eventsResponse.json() : null;
    const events = eventPage?.records ?? [];
    const unsynced = unknownMotionRecords.sort(
      (a: { received_at_ms: number }, b: { received_at_ms: number }) =>
        b.received_at_ms - a.received_at_ms,
    );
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
      latestHealth,
      movementEstimate,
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
      latestHealth: null,
      movementEstimate: null,
      summaries: [],
      events: [],
      unsyncedEvents: [],
      days: 7,
    };
  }
};
