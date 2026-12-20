import { accurateFix, date, movementSegments, point } from './mcp-location';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MAX_ROWS = 10_000;
const MAX_INLINE_REBUILDS = 3;
const dayOf = (time: number) => Math.floor(time / DAY) * DAY;

type RawLocation = {
  observed_at_ms: number;
  received_at_ms: number;
  payload_json: string;
};
type SegmentTotals = {
  distance: number;
  moving: number;
  movingDistance: number;
  segments: number;
};
type Hour = SegmentTotals & { time: number };
type DaySummary = {
  total: number;
  good: number;
  missing: number;
  accuracyCount: number;
  accuracySum: number;
  accuracyMax: number | null;
  delaySumMs: number;
  gnssPoints: number;
  maxSpeed: number | null;
  hours: Hour[];
  incoming: Hour | null;
};
type DayRow = {
  device_id: string;
  day_ms: number;
  generation: number;
  computed_generation: number | null;
  summary_json: string | null;
  error_code: string | null;
};
const zero = (): SegmentTotals => ({ distance: 0, moving: 0, movingDistance: 0, segments: 0 });
const maximum = (a: number | null, b: number | null) =>
  a === null ? b : b === null ? a : Math.max(a, b);
const add = (a: SegmentTotals, b: SegmentTotals, sign = 1) => {
  a.distance += sign * b.distance;
  a.moving += sign * b.moving;
  a.movingDistance += sign * b.movingDistance;
  a.segments += sign * b.segments;
};

function summarize(rows: RawLocation[], preceding: RawLocation | null): DaySummary {
  const points = rows.map(point);
  const result: DaySummary = {
    total: rows.length,
    good: 0,
    missing: 0,
    accuracyCount: 0,
    accuracySum: 0,
    accuracyMax: null,
    delaySumMs: 0,
    gnssPoints: 0,
    maxSpeed: null,
    hours: [],
    incoming: null,
  };
  for (const [index, p] of points.entries()) {
    if (p.status !== 'ok') result.missing++;
    if (p.accuracy_m !== null) {
      result.accuracyCount++;
      result.accuracySum += p.accuracy_m;
      result.accuracyMax = maximum(result.accuracyMax, p.accuracy_m);
    }
    if (
      p.status === 'ok' &&
      p.lat !== null &&
      p.lon !== null &&
      p.accuracy_m !== null &&
      p.accuracy_m <= 100
    ) {
      result.good++;
      result.maxSpeed = maximum(result.maxSpeed, p.speed_mps);
    }
    if (accurateFix(p, true)) result.gnssPoints++;
    result.delaySumMs += rows[index]!.received_at_ms - rows[index]!.observed_at_ms;
  }
  const hours = new Map<number, Hour>();
  const prior = preceding ? point(preceding) : null;
  for (const segment of movementSegments(prior ? [prior, ...points] : points)) {
    const time = Math.floor(Date.parse(segment.b.observed_at!) / HOUR) * HOUR;
    const hour = hours.get(time) ?? { time, ...zero() };
    const contribution = {
      time,
      distance: segment.distance,
      segments: 1,
      moving: segment.distance >= 20 ? segment.seconds : 0,
      movingDistance: segment.distance >= 20 ? segment.distance : 0,
    };
    add(hour, contribution);
    hours.set(time, hour);
    if (segment.a === prior) result.incoming = contribution;
  }
  result.hours = [...hours.values()];
  return result;
}

// An archive can contain multiple record kinds; if any potentially relevant raw
// record is absent we cannot reconstruct exact adjacency from the remaining rows.
async function assertRawAvailable(db: D1Database, id: string, from: number, to: number) {
  const missing = await db
    .prepare(
      `SELECT 1 AS missing FROM archived_segments s JOIN archived_segment_records a ON a.segment_id=s.id
     WHERE s.device_id=? AND s.day_ms>=? AND s.day_ms<=? AND s.range_start_ms<? AND s.range_end_ms>=?
       AND NOT EXISTS (SELECT 1 FROM telemetry_records r WHERE r.device_id=a.device_id AND r.record_id=a.record_id)
     LIMIT 1`,
    )
    .bind(id, dayOf(from), dayOf(to - 1), to, from)
    .first();
  if (missing) throw Error('location_archive_restore_required');
}

async function scan(db: D1Database, id: string, from: number, to: number, precedingFrom: number) {
  await assertRawAvailable(db, id, precedingFrom, to);
  const rows = await db
    .prepare(
      `SELECT observed_at_ms,received_at_ms,payload_json FROM telemetry_records
     WHERE device_id=? AND kind='location' AND observed_at_ms>=? AND observed_at_ms<?
     ORDER BY observed_at_ms,record_id LIMIT ?`,
    )
    .bind(id, from, to, MAX_ROWS + 1)
    .all<RawLocation>();
  if (rows.results.length > MAX_ROWS) throw Error('too_many_location_records_narrow_range');
  const prior =
    precedingFrom < from && rows.results.length
      ? await db
          .prepare(
            `SELECT observed_at_ms,received_at_ms,payload_json FROM telemetry_records
         WHERE device_id=? AND kind='location' AND observed_at_ms>=? AND observed_at_ms<?
         ORDER BY observed_at_ms DESC,record_id DESC LIMIT 1`,
          )
          .bind(id, precedingFrom, from)
          .first<RawLocation>()
      : null;
  await assertRawAvailable(db, id, precedingFrom, to);
  return summarize(rows.results, prior);
}

async function rebuild(db: D1Database, row: DayRow): Promise<DaySummary> {
  let summary: DaySummary | null = null;
  let error: string | null = null;
  try {
    summary = await scan(db, row.device_id, row.day_ms, row.day_ms + DAY, row.day_ms - 120000);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : '';
    if (
      message !== 'location_archive_restore_required' &&
      message !== 'too_many_location_records_narrow_range'
    )
      throw cause;
    error = message;
  }
  const saved = await db
    .prepare(
      `UPDATE mcp_location_days SET computed_generation=generation,summary_json=?,error_code=?
     WHERE device_id=? AND day_ms=? AND generation=?`,
    )
    .bind(
      summary ? JSON.stringify(summary) : null,
      error,
      row.device_id,
      row.day_ms,
      row.generation,
    )
    .run();
  if (!saved.meta.changes) throw Error('location_rollup_pending');
  if (!summary) throw Error(error ?? 'location_rollup_unavailable');
  return summary;
}

/** Only historical dirty days are processed automatically. Current-day and
 * clipped edge intervals are evaluated directly, so ingestion need not wait. */
export async function refreshLocationDays(db: D1Database, now = Date.now()) {
  const pending = await db
    .prepare(
      `SELECT d.* FROM mcp_location_days d JOIN devices v ON v.id=d.device_id
     WHERE d.day_ms<? AND v.revoked_at_ms IS NULL
       AND (d.computed_generation IS NULL OR d.computed_generation<>d.generation)
     ORDER BY d.day_ms,d.device_id LIMIT 4`,
    )
    .bind(dayOf(now))
    .all<DayRow>();
  for (const row of pending.results) {
    try {
      await rebuild(db, row);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        ![
          'location_rollup_pending',
          'location_archive_restore_required',
          'too_many_location_records_narrow_range',
        ].includes(error.message)
      )
        throw error;
    }
  }
}

async function summaries(db: D1Database, id: string, from: number, to: number) {
  const first = dayOf(from),
    last = dayOf(to - 1);
  const rows = await db
    .prepare(
      `SELECT * FROM mcp_location_days WHERE device_id=? AND day_ms>=? AND day_ms<=? ORDER BY day_ms`,
    )
    .bind(id, first, last)
    .all<DayRow>();
  const full = rows.results.filter((row) => from <= row.day_ms && to >= row.day_ms + DAY);
  const dirty = full.filter((row) => row.computed_generation !== row.generation);
  if (dirty.length > MAX_INLINE_REBUILDS) throw Error('location_rollup_pending');
  const result: DaySummary[] = [];
  // First/last partial days scan exactly the requested half-open interval.
  for (let day = first; day <= last; day += DAY) {
    const start = Math.max(day, from),
      end = Math.min(day + DAY, to);
    if (start !== day || end !== day + DAY) {
      result.push(await scan(db, id, start, end, Math.max(from, start - 120000)));
      continue;
    }
    const row = full.find((row) => row.day_ms === day);
    if (!row) continue;
    const summary =
      row.computed_generation !== row.generation
        ? await rebuild(db, row)
        : row.summary_json
          ? (JSON.parse(row.summary_json) as DaySummary)
          : null;
    if (!summary) throw Error(row.error_code ?? 'location_rollup_unavailable');
    if (day === first && summary.incoming) {
      // The predecessor lies outside the caller's range.
      const hour = summary.hours.find((hour) => hour.time === summary.incoming!.time);
      if (hour) add(hour, summary.incoming, -1);
    }
    result.push(summary);
  }
  return result;
}

export async function locationAggregate(
  db: D1Database,
  id: string,
  from: number,
  to: number,
  name: 'get_trip_summary' | 'get_movement_statistics' | 'get_data_quality',
  bucket: 'hour' | 'day' = 'day',
) {
  if (name === 'get_movement_statistics' && bucket === 'hour' && to - from > 31 * DAY)
    throw Error('hourly_range_exceeds_31_days');
  const days = await summaries(db, id, from, to);
  const sum = (
    key:
      | 'total'
      | 'good'
      | 'missing'
      | 'accuracyCount'
      | 'accuracySum'
      | 'delaySumMs'
      | 'gnssPoints',
  ) => days.reduce((n, day) => n + day[key], 0);
  const max = (key: 'accuracyMax' | 'maxSpeed') =>
    days.reduce<number | null>((value, day) => maximum(value, day[key]), null);
  const envelope = { device_id: id, period: { from: date(from), to: date(to) } };
  if (name === 'get_data_quality') {
    const total = sum('total'),
      accuracyCount = sum('accuracyCount');
    return {
      ...envelope,
      data: {
        location_records: total,
        valid_fixes: sum('good'),
        missing_fixes: sum('missing'),
        accuracy: {
          count: accuracyCount,
          average_m: accuracyCount ? sum('accuracySum') / accuracyCount : null,
          max_m: max('accuracyMax'),
        },
        ingest_delay_seconds: {
          count: total,
          average: total ? sum('delaySumMs') / total / 1000 : null,
        },
        duplicate_records: null,
        estimated_ratio: null,
      },
      missing: [
        ...(total ? [] : [{ field: 'location_quality', reason: 'no_location_records' }]),
        {
          field: 'duplicate_records',
          reason: 'deduplicated records are not retained as telemetry',
        },
        {
          field: 'estimated_ratio',
          reason:
            'recovered route segments are stored separately; no point-level spatial estimate count',
        },
      ],
    };
  }
  const buckets = new Map<number, SegmentTotals>();
  const totals = zero();
  for (const day of days)
    for (const hour of day.hours) {
      if (hour.segments === 0) continue;
      add(totals, hour);
      const start = bucket === 'day' ? dayOf(hour.time) : hour.time;
      const value = buckets.get(start) ?? zero();
      add(value, hour);
      buckets.set(start, value);
    }
  const missingStops = {
    field: 'stopped_seconds',
    reason: 'stationary intervals cannot be reliably inferred from sparse telemetry',
  };
  const method =
    'consecutive GNSS haversine; accuracy <=30m; interval <=120s; plausible speed and distance';
  if (name === 'get_trip_summary')
    return {
      ...envelope,
      data: {
        distance_m: totals.distance,
        moving_seconds: totals.moving,
        stopped_seconds: null,
        average_speed_mps: totals.moving ? totals.movingDistance / totals.moving : null,
        max_speed_mps: max('maxSpeed'),
        valid_points: sum('gnssPoints'),
        accepted_segments: totals.segments,
        accuracy_filter_m: 30,
        method,
      },
      missing: [
        missingStops,
        ...(totals.segments
          ? []
          : [{ field: 'trip_metrics', reason: 'no_consecutive_accurate_gnss_segments' }]),
      ],
    };
  return {
    ...envelope,
    data: [...buckets]
      .sort(([a], [b]) => a - b)
      .map(([start, value]) => ({
        bucket_start: date(start)!,
        distance_m: value.distance,
        moving_seconds: value.moving,
        stopped_seconds: null,
        samples: value.segments,
      })),
    method,
    missing:
      sum('gnssPoints') < 2
        ? [{ field: 'movement', reason: 'insufficient_accurate_points' }]
        : [missingStops],
  };
}
