import type { PageServerLoad } from './$types';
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
    const r = await fetch(`/api/devices/${device.id}/locations?from=${from}&to=${to}&limit=1000`);
    const result = r.ok ? await r.json() : {};
    return {
      locations: result.records ?? [],
      date: raw ?? '',
      device: device.id,
      truncated: !!result.next_cursor,
    };
  } catch {
    return { locations: [], date: raw ?? '', device: device.id };
  }
};
