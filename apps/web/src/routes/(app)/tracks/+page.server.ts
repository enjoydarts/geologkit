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
    const [r, recoveryResponse, datasetsResponse] = await Promise.all([
      fetch(
        `/api/devices/${encodeURIComponent(device.id)}/locations?from=${from}&to=${to}&limit=1000`,
      ),
      fetch(
        `/api/devices/${encodeURIComponent(device.id)}/route-recovery/gaps?from=${from}&to=${to}`,
      ).catch(() => null),
      fetch('/api/route-recovery/datasets').catch(() => null),
    ]);
    const result = r.ok ? await r.json() : {};
    const recovery = recoveryResponse?.ok ? await recoveryResponse.json() : null;
    const catalog = datasetsResponse?.ok ? await datasetsResponse.json() : null;
    return {
      locations: result.records ?? [],
      date: raw ?? '',
      device: device.id,
      truncated: !!result.next_cursor,
      from,
      to,
      gaps: recovery?.gaps ?? [],
      recoveryAvailable: recoveryResponse?.ok === true,
      datasets: catalog?.datasets ?? [],
    };
  } catch {
    return {
      locations: [],
      date: raw ?? '',
      device: device.id,
      from,
      to,
      gaps: [],
      recoveryAvailable: false,
      datasets: [],
    };
  }
};
