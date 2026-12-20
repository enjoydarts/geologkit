export const date = (value: number | null | undefined) =>
  value == null ? null : new Date(value).toISOString();

export const payloadData = (row: { payload_json: string }) => {
  try {
    return (JSON.parse(row.payload_json) as { data?: Record<string, unknown> }).data ?? {};
  } catch {
    return {};
  }
};
export function point(row: { observed_at_ms: number | null; payload_json: string }) {
  const d = payloadData(row);
  return {
    observed_at: date(row.observed_at_ms),
    status: typeof d.status === 'string' ? d.status : 'unknown',
    lat: typeof d.lat === 'number' ? d.lat : null,
    lon: typeof d.lon === 'number' ? d.lon : null,
    altitude_m: typeof d.altitude_m === 'number' ? d.altitude_m : null,
    accuracy_m: typeof d.accuracy_m === 'number' ? d.accuracy_m : null,
    speed_mps: typeof d.speed_mps === 'number' ? d.speed_mps : null,
    ttff_ms:
      d.status === 'ok' &&
      d.method === 'gnss' &&
      typeof d.ttff_ms === 'number' &&
      Number.isFinite(d.ttff_ms) &&
      d.ttff_ms >= 0
        ? d.ttff_ms
        : null,
    source: typeof d.method === 'string' ? d.method : null,
    altitude_reference:
      d.altitude_datum === 'ellipsoid' || d.altitude_datum === 'orthometric'
        ? d.altitude_datum
        : 'unknown',
    altitude_accuracy_m: typeof d.altitude_accuracy_m === 'number' ? d.altitude_accuracy_m : null,
  };
}
function haversine(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
  const rad = Math.PI / 180,
    dLat = (b.lat - a.lat) * rad,
    dLon = (b.lon - a.lon) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 6371008.8 * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
}
type LocationPoint = ReturnType<typeof point>;
export function accurateFix(p: LocationPoint, gnssOnly = false) {
  return (
    p.status === 'ok' &&
    p.lat !== null &&
    p.lon !== null &&
    p.accuracy_m !== null &&
    p.accuracy_m >= 0 &&
    p.accuracy_m <= (gnssOnly ? 30 : 100) &&
    (!gnssOnly || p.source === 'gnss')
  );
}
export function movementSegments(points: LocationPoint[]) {
  const result: { a: LocationPoint; b: LocationPoint; seconds: number; distance: number }[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i];
    if (!accurateFix(a, true) || !accurateFix(b, true)) continue;
    const seconds = (Date.parse(b.observed_at ?? '') - Date.parse(a.observed_at ?? '')) / 1000;
    if (!(seconds > 0 && seconds <= 120)) continue;
    const distance = haversine({ lat: a.lat!, lon: a.lon! }, { lat: b.lat!, lon: b.lon! });
    if (distance / seconds > 100 || distance > 2000) continue;
    result.push({ a, b, seconds, distance });
  }
  return result;
}
