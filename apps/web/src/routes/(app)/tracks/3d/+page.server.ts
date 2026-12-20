import type { LocationRecord } from '$lib/track';
import type { PageServerLoad } from './$types';

export type TrackPoint = LocationRecord & {
  temperature_c?: number;
  rsrp_dbm?: number;
};

type SensorRecord = {
  observed_at_ms: number | null;
  data: Record<string, unknown>;
};

async function page(
  fetcher: typeof fetch,
  path: string,
  from: number,
  to: number,
  cursor?: string,
) {
  const query = new URLSearchParams({ from: String(from), to: String(to), limit: '1000' });
  if (cursor) query.set('cursor', cursor);
  const response = await fetcher(path + '?' + query);
  if (!response.ok) throw Error('history_unavailable');
  return (await response.json()) as { records: SensorRecord[]; next_cursor: string | null };
}

// An entire normal-cadence day spans more than 1,000 raw records.
// Keep every successful measured point up to the display limit and retain one
// failure marker for each gap, so a later measurement cannot bridge it.
async function locationPages(
  fetcher: typeof fetch,
  path: string,
  from: number,
  to: number,
  cursor?: string,
) {
  const points: TrackPoint[] = [];
  let nextCursor = cursor ?? null,
    valid = 0;
  for (let index = 0; index < 4; index++) {
    const result = await page(fetcher, path, from, to, nextCursor ?? undefined);
    const records = result.records as unknown as TrackPoint[];
    const successful = (record: TrackPoint) =>
      record.data.status === 'ok' &&
      record.observed_at_ms !== null &&
      Number.isFinite(record.data.lat) &&
      Number.isFinite(record.data.lon);
    const count = records.filter(successful).length;
    if (index > 0 && valid + count > 1000) break;
    for (const record of records) {
      if (successful(record) || !points.length || successful(points[points.length - 1]))
        points.push(record);
    }
    valid += count;
    nextCursor = result.next_cursor;
    if (!nextCursor || valid >= 1000) break;
  }
  return { records: points, next_cursor: nextCursor };
}

function associate(
  points: TrackPoint[],
  samples: SensorRecord[],
  metric: 'temperature_c' | 'rsrp_dbm',
) {
  const valid = samples.filter(
    (sample) =>
      sample.observed_at_ms !== null &&
      typeof sample.data[metric] === 'number' &&
      Number.isFinite(sample.data[metric]),
  );
  let i = 0;
  for (const point of points) {
    if (point.observed_at_ms === null || !valid.length) continue;
    const time = point.observed_at_ms;
    while (
      i + 1 < valid.length &&
      Math.abs(valid[i + 1].observed_at_ms! - time) <= Math.abs(valid[i].observed_at_ms! - time)
    )
      i++;
    if (Math.abs(valid[i].observed_at_ms! - time) <= 300000)
      point[metric] = valid[i].data[metric] as number;
  }
}

export const load: PageServerLoad = async ({ fetch, url, parent }) => {
  const { devices } = await parent();
  const selected = url.searchParams.get('device');
  const device = devices.find((item: { id: string }) => item.id === selected) ?? devices[0];
  const date =
    url.searchParams.get('date') ?? new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  const dayStart = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(`${date}T00:00:00+09:00`) : NaN;
  const startTime = url.searchParams.get('start') ?? '00:00';
  const endTime = url.searchParams.get('end') ?? '24:00';
  const parse = (value: string) =>
    /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
      ? +value.slice(0, 2) * 3600000 + +value.slice(3) * 60000
      : value === '24:00'
        ? 86400000
        : NaN;
  const from = dayStart + parse(startTime);
  const to = dayStart + parse(endTime);
  const empty = {
    device: device?.id ?? '',
    date,
    startTime,
    endTime,
    points: [] as TrackPoint[],
    estimates: [] as [number, number][][],
    next_cursor: null as string | null,
    from,
    to,
  };
  if (!device || !Number.isFinite(from) || !Number.isFinite(to) || from >= to)
    return { ...empty, error: '日付と区間を確認してください。' };
  const path = `/api/devices/${encodeURIComponent(device.id)}`;
  try {
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const [locations, env, health, recovery] = await Promise.all([
      locationPages(fetch, path + '/locations', from, to, cursor),
      page(fetch, path + '/environment', from, to).catch(() => null),
      page(fetch, path + '/health', from, to).catch(() => null),
      fetch(path + '/route-recovery/gaps?from=' + from + '&to=' + to)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ]);
    const points = locations.records as unknown as TrackPoint[];
    associate(points, env?.records ?? [], 'temperature_c');
    associate(points, health?.records ?? [], 'rsrp_dbm');
    const estimates = (recovery?.gaps ?? []).flatMap(
      (gap: { reconstruction_state: string; geometry_json?: string }) => {
        if (gap.reconstruction_state !== 'accepted' || !gap.geometry_json) return [];
        try {
          const geometry = JSON.parse(gap.geometry_json);
          if (
            geometry.type !== 'LineString' ||
            !Array.isArray(geometry.coordinates) ||
            geometry.coordinates.length > 2000
          )
            return [];
          return [geometry.coordinates as [number, number][]];
        } catch {
          return [];
        }
      },
    );
    return { ...empty, points, estimates, next_cursor: locations.next_cursor, error: null };
  } catch {
    return { ...empty, error: '軌跡の取得に失敗しました。' };
  }
};
