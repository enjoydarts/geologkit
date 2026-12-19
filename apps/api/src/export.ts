import { z } from 'zod';
export const exportSchema = z
  .strictObject({
    format: z.enum(['csv', 'gpx', 'geojson']),
    kind: z.enum(['location', 'environment', 'health', 'power', 'power_event']),
    from: z.number().int().nonnegative(),
    to: z.number().int().positive(),
  })
  .refine(
    (v) =>
      v.to > v.from &&
      v.to - v.from <= 31 * 86400000 &&
      (v.format === 'csv' || v.kind === 'location'),
  );
interface RecordData {
  id: string;
  kind: string;
  observed_at_ms: number | null;
  time_quality: string;
  data: Record<string, unknown>;
}
const csvCell = (value: unknown) => {
  let str = value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (typeof value === 'string' && /^[\s]*[=+\-@\t\r]/.test(str)) str = "'" + str;
  return '"' + str.replaceAll('"', '""') + '"';
};
const iso = (v: number | null) => (v === null ? '' : new Date(v).toISOString());
function location(r: RecordData) {
  return (
    r.kind === 'location' &&
    r.data.status === 'ok' &&
    typeof r.data.lat === 'number' &&
    typeof r.data.lon === 'number' &&
    r.observed_at_ms !== null
  );
}
export function encodeExport(records: RecordData[], format: 'csv' | 'gpx' | 'geojson') {
  if (format === 'csv') {
    const keys = Array.from(new Set(records.flatMap((r) => Object.keys(r.data)))).sort();
    return {
      contentType: 'text/csv; charset=utf-8',
      body:
        [
          ['record_id', 'kind', 'observed_at_utc', 'time_quality', ...keys].map(csvCell).join(','),
          ...records.map((r) =>
            [r.id, r.kind, iso(r.observed_at_ms), r.time_quality, ...keys.map((k) => r.data[k])]
              .map(csvCell)
              .join(','),
          ),
        ].join('\r\n') + '\r\n',
    };
  }
  if (format === 'geojson')
    return {
      contentType: 'application/geo+json',
      body: JSON.stringify({
        type: 'FeatureCollection',
        features: records.filter(location).map((r) => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [r.data.lon, r.data.lat] },
          properties: {
            record_id: r.id,
            observed_at: iso(r.observed_at_ms),
            method: r.data.method,
            accuracy_m: r.data.accuracy_m ?? null,
          },
        })),
      }),
    };
  const segments: string[][] = [];
  let segment: string[] = [];
  let previous: RecordData | undefined;
  for (const r of records) {
    if (!location(r)) {
      if (segment.length) segments.push(segment);
      segment = [];
      previous = undefined;
      continue;
    }
    if (
      previous &&
      (r.data.method !== previous.data.method ||
        r.observed_at_ms! - previous.observed_at_ms! > 120000 ||
        Math.abs(Number(r.data.lon) - Number(previous.data.lon)) > 180)
    ) {
      segments.push(segment);
      segment = [];
    }
    segment.push(
      `<trkpt lat="${r.data.lat}" lon="${r.data.lon}">${typeof r.data.altitude_m === 'number' ? `<ele>${r.data.altitude_m}</ele>` : ''}<time>${iso(r.observed_at_ms)}</time></trkpt>`,
    );
    previous = r;
  }
  if (segment.length) segments.push(segment);
  return {
    contentType: 'application/gpx+xml',
    body:
      '<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="GeoLogKit" xmlns="http://www.topografix.com/GPX/1/1"><trk>' +
      segments.map((s) => '<trkseg>' + s.join('') + '</trkseg>').join('') +
      '</trk></gpx>',
  };
}
