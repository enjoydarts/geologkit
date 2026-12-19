import type { PageServerLoad } from './$types';

const pageSize = 100;

export const load: PageServerLoad = async ({ fetch, url }) => {
  const now = Date.now();
  const windowMs = 7 * 24 * 60 * 60_000;
  const requestedFrom = Number(url.searchParams.get('from'));
  const requestedTo = Number(url.searchParams.get('to'));
  const validRange =
    Number.isSafeInteger(requestedFrom) &&
    Number.isSafeInteger(requestedTo) &&
    requestedFrom > 0 &&
    requestedTo > requestedFrom &&
    requestedTo - requestedFrom <= windowMs;
  const from = validRange ? requestedFrom : now - windowMs;
  const to = validRange ? requestedTo : now;
  const cursor = validRange ? (url.searchParams.get('cursor') ?? '') : '';
  const previousCursors = cursor ? url.searchParams.getAll('prev') : [];
  const paging = { pageSize, from, to, cursor, previousCursors };
  try {
    const devicesResponse = await fetch('/api/devices');
    const deviceList = devicesResponse.ok ? await devicesResponse.json() : {};
    const devices = deviceList.devices ?? [];
    const device =
      devices.find((item: { id: string }) => item.id === url.searchParams.get('device')) ??
      devices[0];
    if (!device)
      return {
        rows: [],
        nextCursor: null,
        summary: null,
        deviceId: null,
        devices,
        ...paging,
        loadError: false,
      };
    const params = new URLSearchParams({
      limit: String(pageSize),
      order: 'desc',
      from: String(from),
      to: String(to),
    });
    if (cursor) params.set('cursor', cursor);
    const [recordsResponse, summaryResponse] = await Promise.all([
      fetch(`/api/devices/${encodeURIComponent(device.id)}/health?${params}`),
      fetch(`/api/devices/${encodeURIComponent(device.id)}/summary`),
    ]);
    const result = recordsResponse.ok ? await recordsResponse.json() : {};
    return {
      rows: result.records ?? [],
      nextCursor: result.next_cursor ?? null,
      summary: summaryResponse.ok ? await summaryResponse.json() : null,
      deviceId: device.id,
      devices,
      ...paging,
      loadError: !recordsResponse.ok,
    };
  } catch {
    return {
      rows: [],
      nextCursor: null,
      summary: null,
      deviceId: null,
      devices: [],
      ...paging,
      loadError: true,
    };
  }
};
