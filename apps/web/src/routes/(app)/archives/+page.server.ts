import type { PageServerLoad } from './$types';

const DAY_MS = 86400000;

export const load: PageServerLoad = async ({ fetch, url, parent }) => {
  const { devices } = await parent();
  const selected =
    devices.find((device: { id: string }) => device.id === url.searchParams.get('device')) ??
    devices[0];
  const rawDate = url.searchParams.get('date');
  const day =
    rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
      ? Date.parse(`${rawDate}T00:00:00.000Z`)
      : Math.floor(Date.now() / DAY_MS - 1) * DAY_MS;
  if (!selected || !Number.isSafeInteger(day))
    return { device: null, devices, date: rawDate ?? '', day, segments: [], available: false };
  try {
    const response = await fetch(
      `/api/devices/${encodeURIComponent(selected.id)}/archives?from_day_ms=${day}&to_day_ms=${day + DAY_MS}`,
    );
    const result = response.ok ? await response.json() : null;
    return {
      device: selected.id,
      devices,
      date: new Date(day).toISOString().slice(0, 10),
      day,
      segments: result?.segments ?? [],
      available: response.ok,
    };
  } catch {
    return {
      device: selected.id,
      devices,
      date: rawDate ?? '',
      day,
      segments: [],
      available: false,
    };
  }
};
