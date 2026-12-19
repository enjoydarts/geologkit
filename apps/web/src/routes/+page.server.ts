import type { PageServerLoad } from './$types';
type Device = { id: string; name?: string };
export const load: PageServerLoad = async ({ fetch, url }) => {
  try {
    const response = await fetch('/api/devices');
    if (!response.ok) return { summary: null, locations: [], environmentRows: [], device: null };
    const { devices = [] } = (await response.json()) as { devices: Device[] };
    const device =
      devices.find((item) => item.id === url.searchParams.get('device')) ?? devices[0] ?? null;
    if (!device) return { summary: null, locations: [], environmentRows: [], device: null };
    const from = Date.now() - 86400000;
    const to = Date.now();
    const [summaryResponse, locationResponse, environmentResponse] = await Promise.all([
      fetch(`/api/devices/${encodeURIComponent(device.id)}/summary`),
      fetch(
        `/api/devices/${encodeURIComponent(device.id)}/locations?from=${from}&to=${to}&limit=1000`,
      ),
      fetch(`/api/devices/${encodeURIComponent(device.id)}/environment?limit=100`),
    ]);
    const summary = summaryResponse.ok ? await summaryResponse.json() : null;
    let locations: unknown[] = [];
    let nextCursor: string | null = null;
    if (locationResponse.ok) {
      const firstPage = (await locationResponse.json()) as {
        records?: unknown[];
        next_cursor?: string | null;
      };
      locations = firstPage.records ?? [];
      nextCursor = firstPage.next_cursor ?? null;
      let pageCount = 1;
      while (nextCursor && pageCount < 3 && locations.length < 3000) {
        const previousCursor = nextCursor;
        const pageResponse = await fetch(
          `/api/devices/${encodeURIComponent(device.id)}/locations?from=${from}&to=${to}&limit=1000&cursor=${encodeURIComponent(nextCursor)}`,
        );
        if (!pageResponse.ok) break;
        const page = (await pageResponse.json()) as {
          records?: unknown[];
          next_cursor?: string | null;
        };
        const pageRecords = page.records ?? [];
        if (!pageRecords.length) break;
        locations = [...locations, ...pageRecords];
        pageCount += 1;
        nextCursor = page.next_cursor ?? null;
        if (nextCursor === previousCursor) break;
      }
    }
    const environmentPage = environmentResponse.ok
      ? ((await environmentResponse.json()) as { records?: unknown[] })
      : null;
    return {
      summary,
      locations,
      locationsTruncated: !!nextCursor,
      environmentRows: environmentPage?.records ?? [],
      device,
    };
  } catch {
    return { summary: null, locations: [], environmentRows: [], device: null };
  }
};
