import type { LocationRecord } from './track';

/** Fetch chronological location pages while preserving no-fix markers. */
export async function fetchLocationPages(
  fetcher: typeof fetch,
  deviceId: string,
  from: number,
  to: number,
  maxPages: number,
) {
  const records: LocationRecord[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  let loadError = false;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    const query = new URLSearchParams({ from: String(from), to: String(to), limit: '1000' });
    if (cursor) query.set('cursor', cursor);
    try {
      const response = await fetcher(
        `/api/devices/${encodeURIComponent(deviceId)}/locations?${query}`,
      );
      if (!response.ok) throw Error('location_history_unavailable');
      const page = (await response.json()) as {
        records?: LocationRecord[];
        next_cursor?: string | null;
      };
      if (!Array.isArray(page.records)) throw Error('invalid_location_history');
      const next = page.next_cursor ?? null;
      if (next && (cursors.has(next) || !page.records.length))
        throw Error('invalid_location_cursor');
      records.push(...page.records);
      cursor = next;
      if (!cursor) break;
      cursors.add(cursor);
    } catch {
      loadError = true;
      break;
    }
  }
  return { records, truncated: cursor !== null, loadError };
}
