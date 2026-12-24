export type LocationRecord = {
  id: string;
  boot_id?: string;
  observed_at_ms: number | null;
  data: {
    method: string;
    status: string;
    lat?: number | null;
    lon?: number | null;
    accuracy_m?: number | null;
    speed_mps?: number | null;
    altitude_m?: number | null;
    altitude_datum?: 'ellipsoid' | 'orthometric' | 'unknown';
    altitude_accuracy_m?: number | null;
  };
};
export function recordSegments(records: LocationRecord[]) {
  const paths: LocationRecord[][] = [];
  let path: LocationRecord[] = [];
  let prev: LocationRecord | undefined;
  const flush = () => {
    if (path.length > 1) paths.push(path);
    path = [];
  };
  for (const r of records) {
    const { lat, lon, status, method, accuracy_m } = r.data;
    if (
      status !== 'ok' ||
      typeof lat !== 'number' ||
      typeof lon !== 'number' ||
      r.observed_at_ms === null ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lon)
    ) {
      flush();
      prev = undefined;
      continue;
    }
    if (
      prev &&
      (r.observed_at_ms - prev.observed_at_ms! > 120000 ||
        method !== prev.data.method ||
        Math.abs(lon - prev.data.lon!) > 180 ||
        (accuracy_m != null && accuracy_m > 100) ||
        (prev.data.accuracy_m != null && prev.data.accuracy_m > 100))
    )
      flush();
    path.push(r);
    prev = r;
  }
  flush();
  return paths;
}
export function segments(records: LocationRecord[]) {
  return recordSegments(records).map((path) =>
    path.map((r) => [r.data.lon!, r.data.lat!] as [number, number]),
  );
}
/** Split valid paths by positioning method without joining across failures, stale gaps, or poor fixes. */
export function segmentsByMethod(records: LocationRecord[]) {
  const methods = ['gnss', 'wifi', 'cell', 'groundfix'] as const;
  return Object.fromEntries(
    methods.map((method) => [
      method,
      segments(
        records.map((record) =>
          record.data.method === method
            ? record
            : { ...record, data: { ...record.data, status: 'no_fix' } },
        ),
      ),
    ]),
  ) as Record<(typeof methods)[number], [number, number][][]>;
}
export function distanceKm(records: LocationRecord[]) {
  const valid = records.map((r) =>
    r.data.method === 'gnss' && r.data.accuracy_m != null && r.data.accuracy_m <= 30
      ? r
      : { ...r, data: { ...r.data, status: 'no_fix' } },
  );
  let sum = 0;
  for (const path of segments(valid)) {
    for (let i = 1; i < path.length; i++) {
      const [a, b] = path[i - 1],
        [c, d] = path[i],
        rad = Math.PI / 180;
      const h =
        Math.sin(((d - b) * rad) / 2) ** 2 +
        Math.cos(b * rad) * Math.cos(d * rad) * Math.sin(((c - a) * rad) / 2) ** 2;
      sum += 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
    }
  }
  return sum;
}
