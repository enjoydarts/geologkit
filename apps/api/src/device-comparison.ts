const day = 86400000;
export type ComparisonWindow = { label: string; from_ms: number; to_ms: number; boot_id?: string };
type ComparisonReceipt = {
  test_run_id: string | null;
  profile_id: string | null;
  received_at_ms: number;
  accepted_count: number;
  duplicate_count: number;
};
async function comparisonSimDays(
  db: D1Database,
  ownerId: string,
  id: string,
  from: number | null,
  to: number | null,
) {
  if (from === null || to === null || to <= from || to - from > 30 * day) return [];
  const fromDay = Math.floor(from / day) * day;
  const toDay = Math.ceil(to / day) * day;
  // The provider measures the complete SIM's UTC day. Keep assignment and
  // period boundaries visible, and never prorate the provider's byte totals.
  const { results } = await db
    .prepare(
      `SELECT l.line_key,l.display_name,a.from_ms,a.to_ms,u.day_ms,u.upload_bytes,u.download_bytes,u.state
       FROM soracom_line_assignments a JOIN soracom_lines l ON l.line_key=a.line_key
       LEFT JOIN soracom_usage_daily u ON u.line_key=a.line_key AND u.day_ms>=? AND u.day_ms<?
       AND u.day_ms+86400000>a.from_ms AND u.day_ms<COALESCE(a.to_ms,9007199254740991)
       WHERE a.device_id=? AND l.owner_id=? AND a.from_ms<? AND COALESCE(a.to_ms,9007199254740991)>?
       ORDER BY a.from_ms,u.day_ms`,
    )
    .bind(fromDay, toDay, id, ownerId, to, from)
    .all<{
      line_key: string;
      display_name: string;
      from_ms: number;
      to_ms: number | null;
      day_ms: number | null;
      upload_bytes: number | null;
      download_bytes: number | null;
      state: 'complete' | 'provisional' | 'missing' | null;
    }>();
  const assignments = new Map<
    string,
    {
      line_key: string;
      display_name: string;
      from_ms: number;
      to_ms: number | null;
      usage: Map<number, (typeof results)[number]>;
    }
  >();
  for (const row of results) {
    const key = JSON.stringify([row.line_key, row.from_ms]);
    let assignment = assignments.get(key);
    if (!assignment) {
      assignment = {
        line_key: row.line_key,
        display_name: row.display_name,
        from_ms: row.from_ms,
        to_ms: row.to_ms,
        usage: new Map(),
      };
      assignments.set(key, assignment);
    }
    if (row.day_ms !== null) assignment.usage.set(row.day_ms, row);
  }
  const days = [];
  for (let dayMs = fromDay; dayMs < toDay; dayMs += day) {
    const matching = [...assignments.values()].filter(
      (assignment) =>
        Math.max(from, dayMs, assignment.from_ms) <
        Math.min(to, dayMs + day, assignment.to_ms ?? Infinity),
    );
    if (!matching.length) {
      days.push({
        day_ms: dayMs,
        line_key: null,
        display_name: null,
        state: 'unassigned',
        upload_bytes: null,
        download_bytes: null,
        whole_day_in_window: false,
      });
      continue;
    }
    const seenLines = new Set<string>();
    for (const assignment of matching) {
      if (seenLines.has(assignment.line_key)) continue;
      seenLines.add(assignment.line_key);
      const usage = assignment.usage.get(dayMs);
      days.push({
        day_ms: dayMs,
        line_key: assignment.line_key,
        display_name: assignment.display_name,
        state: usage?.state ?? 'missing',
        upload_bytes: usage?.upload_bytes ?? null,
        download_bytes: usage?.download_bytes ?? null,
        whole_day_in_window:
          from <= dayMs &&
          to >= dayMs + day &&
          assignment.from_ms <= dayMs &&
          (assignment.to_ms ?? Infinity) >= dayMs + day,
      });
    }
  }
  return days;
}

export async function compareDeviceRuns(
  db: D1Database,
  ownerId: string,
  id: string,
  runIds: string[],
  sampleLimit: number,
  windows: ComparisonWindow[] | null = null,
) {
  const device = await db
    .prepare('SELECT id FROM devices WHERE id=? AND owner_id=? AND revoked_at_ms IS NULL')
    .bind(id, ownerId)
    .first();
  if (!device) throw Error('device_unavailable');
  const testRun =
    "COALESCE(json_extract(payload_json,'$.test_run_id'),json_extract(payload_json,'$.data.test_run_id'))";
  const observations = (rows: { payload_json: string }[]) =>
    rows.map(({ payload_json }) => JSON.parse(payload_json));
  const matches = (
    record: { test_run_id?: string; data: { test_run_id?: string } },
    runId: string,
  ) => (record.test_run_id ?? record.data.test_run_id) === runId;
  const sums = (values: number[]) => values.reduce((sum, value) => sum + value, 0);
  const groups: {
    runId: string;
    window: ComparisonWindow | null;
    receipts: ComparisonReceipt[];
    health: any[];
    locations: any[];
  }[] = [];
  if (windows) {
    let receiptCount = 0,
      healthCount = 0,
      locationCount = 0;
    for (const window of windows) {
      const [receiptRows, healthRows, locationRows] = await Promise.all([
        db
          .prepare(
            'SELECT test_run_id,profile_id,received_at_ms,accepted_count,duplicate_count FROM upload_receipts WHERE device_id=? AND received_at_ms>=? AND received_at_ms<? ORDER BY received_at_ms LIMIT ?',
          )
          .bind(id, window.from_ms, window.to_ms, sampleLimit - receiptCount + 1)
          .all<ComparisonReceipt>(),
        db
          .prepare(
            `SELECT payload_json FROM telemetry_records WHERE device_id=? AND kind='health' AND observed_at_ms>=? AND observed_at_ms<? ${window.boot_id ? 'AND boot_id=?' : ''} ORDER BY boot_id,monotonic_ms,record_id LIMIT ?`,
          )
          .bind(
            ...(window.boot_id
              ? [id, window.from_ms, window.to_ms, window.boot_id, sampleLimit - healthCount + 1]
              : [id, window.from_ms, window.to_ms, sampleLimit - healthCount + 1]),
          )
          .all<{ payload_json: string }>(),
        db
          .prepare(
            `SELECT payload_json FROM telemetry_records WHERE device_id=? AND kind='location' AND observed_at_ms>=? AND observed_at_ms<? ${window.boot_id ? 'AND boot_id=?' : ''} LIMIT ?`,
          )
          .bind(
            ...(window.boot_id
              ? [id, window.from_ms, window.to_ms, window.boot_id, sampleLimit - locationCount + 1]
              : [id, window.from_ms, window.to_ms, sampleLimit - locationCount + 1]),
          )
          .all<{ payload_json: string }>(),
      ]);
      receiptCount += receiptRows.results.length;
      healthCount += healthRows.results.length;
      locationCount += locationRows.results.length;
      if (Math.max(receiptCount, healthCount, locationCount) > sampleLimit)
        throw Error('comparison_sample_limit_exceeded');
      groups.push({
        runId: window.label,
        window,
        receipts: receiptRows.results,
        health: observations(healthRows.results),
        locations: observations(locationRows.results),
      });
    }
  } else {
    const placeholders = runIds.map(() => '?').join(',');
    const [receiptRows, healthRows, locationRows] = await Promise.all([
      db
        .prepare(
          `SELECT test_run_id,profile_id,received_at_ms,accepted_count,duplicate_count FROM upload_receipts WHERE device_id=? AND test_run_id IN (${placeholders}) ORDER BY test_run_id,received_at_ms LIMIT ?`,
        )
        .bind(id, ...runIds, sampleLimit + 1)
        .all<ComparisonReceipt>(),
      db
        .prepare(
          `SELECT payload_json FROM telemetry_records WHERE device_id=? AND kind='health' AND ${testRun} IN (${placeholders}) ORDER BY ${testRun},boot_id,monotonic_ms,record_id LIMIT ?`,
        )
        .bind(id, ...runIds, sampleLimit + 1)
        .all<{ payload_json: string }>(),
      db
        .prepare(
          `SELECT payload_json FROM telemetry_records WHERE device_id=? AND kind='location' AND ${testRun} IN (${placeholders}) LIMIT ?`,
        )
        .bind(id, ...runIds, sampleLimit + 1)
        .all<{ payload_json: string }>(),
    ]);
    if (
      [receiptRows, healthRows, locationRows].some((result) => result.results.length > sampleLimit)
    )
      throw Error('comparison_sample_limit_exceeded');
    const healthRecords = observations(healthRows.results);
    const locationRecords = observations(locationRows.results);
    for (const runId of runIds) {
      const receipts = receiptRows.results.filter((record) => record.test_run_id === runId);
      const health = healthRecords.filter((record) => matches(record, runId));
      const locations = locationRecords.filter((record) => matches(record, runId));
      if (receipts.length || health.length || locations.length)
        groups.push({ runId, window: null, receipts, health, locations });
    }
  }
  const comparisons = [];
  for (const { runId, window, receipts, health, locations } of groups) {
    const profiles = new Set([
      ...receipts.map((record) => record.profile_id ?? 'unknown'),
      ...[...health, ...locations].map(
        (record) => record.cellular_profile_id ?? record.data.cellular_profile_id ?? 'unknown',
      ),
    ]);
    const attach = health
      .map((record) => record.attach_ms ?? record.data.attach_ms)
      .filter(Number.isFinite)
      .sort((a, b) => a - b);
    const middle = Math.floor(attach.length / 2);
    const median = !attach.length
      ? null
      : attach.length % 2
        ? attach[middle]
        : (attach[middle - 1] + attach[middle]) / 2;
    const rsrp = health.map((record) => record.data.rsrp_dbm).filter(Number.isFinite);
    const counters = new Map<string, { tx: number; rx: number }>();
    const byteDeltas: number[] = [];
    for (const record of health) {
      const data = record.data;
      const profile = record.cellular_profile_id ?? data.cellular_profile_id ?? 'unknown';
      const key = JSON.stringify([record.boot_id, profile]);
      const tx = data.uplink_tx_bytes_total;
      const rx = data.uplink_rx_bytes_total;
      if (!Number.isSafeInteger(tx) || !Number.isSafeInteger(rx)) {
        counters.delete(key);
        continue;
      }
      const previous = counters.get(key);
      if (previous && tx >= previous.tx && rx >= previous.rx)
        byteDeltas.push(tx - previous.tx + rx - previous.rx);
      counters.set(key, { tx, rx });
    }
    const gnss = locations.filter((record) => record.data.method === 'gnss');
    const fixes = gnss.filter((record) => record.data.status === 'ok').length;
    const ttff = gnss
      .filter((record) => record.data.status === 'ok')
      .map((record) => record.data.ttff_ms)
      .filter((value) => Number.isFinite(value) && value >= 0)
      .sort((a, b) => a - b);
    const byObserved = health
      .filter((record) => Number.isFinite(record.observed_at_ms))
      .sort((a, b) => a.observed_at_ms - b.observed_at_ms);
    const power = health.map((record) => record.data.power ?? {});
    const legacyPower = power.filter((record) => !record.pmic_sampling);
    const currents = legacyPower.map((record) => record.battery_current_ma).filter(Number.isFinite);
    const coverage = legacyPower
      .map((record) => record.current_coverage_ratio)
      .filter(Number.isFinite);
    const pmicWindows = power.flatMap((record) => {
      const sampling = record.pmic_sampling;
      if (
        sampling?.method !== 'battery_trapezoidal_v1' ||
        !Number.isFinite(sampling.estimated_current_ma) ||
        !Number.isFinite(sampling.covered_ms) ||
        sampling.covered_ms <= 0
      )
        return [];
      return [sampling];
    });
    const soc = byObserved.map((record) => record.data.power?.soc_pct).filter(Number.isFinite);
    let dischargeMah = 0,
      dischargeSeconds = 0,
      dischargeWindows = 0;
    const prevHealth = new Map<string, any>();
    // Only estimate consumption across complete, battery-only observation
    // windows with sufficient current and power-source sampling coverage.
    for (const record of health) {
      const previous = prevHealth.get(record.boot_id);
      prevHealth.set(record.boot_id, record);
      const p = record.data.power;
      if (
        !previous ||
        !p ||
        !Number.isFinite(record.monotonic_ms) ||
        !Number.isFinite(previous.monotonic_ms)
      )
        continue;
      const elapsed = (record.monotonic_ms - previous.monotonic_ms) / 1000;
      if (
        elapsed <= 0 ||
        p.power_source !== 'battery' ||
        previous.data.power?.power_source !== 'battery' ||
        p.charging_state !== 'not_charging' ||
        !Number.isFinite(p.battery_current_ma) ||
        p.battery_current_ma < 0 ||
        !Number.isFinite(p.current_coverage_ratio) ||
        p.current_coverage_ratio < 0.9 ||
        !Number.isFinite(p.elapsed_battery_only_s) ||
        p.elapsed_battery_only_s < elapsed * 0.95 ||
        p.elapsed_battery_only_s > elapsed + 1
      )
        continue;
      const seconds = Math.min(elapsed, p.elapsed_battery_only_s);
      dischargeMah += (p.battery_current_ma * seconds) / 3600;
      dischargeSeconds += seconds;
      dischargeWindows++;
    }
    const pgps = health.map((record) => record.data.gnss_assistance?.pgps).filter(Boolean);
    const assistance = health.map((record) => record.data.gnss_assistance).filter(Boolean);
    const agnssFlags = new Set(
      assistance.map((record) => record.agnss_enabled).filter((flag) => typeof flag === 'boolean'),
    );
    const pgpsFlags = new Set(
      assistance.map((record) => record.pgps_enabled).filter((flag) => typeof flag === 'boolean'),
    );
    const runTimes = [...health, ...locations]
      .map((record) => record.observed_at_ms)
      .filter(Number.isFinite);
    const runStart = window?.from_ms ?? (runTimes.length ? Math.min(...runTimes) : null);
    const runEnd = window?.to_ms ?? (runTimes.length ? Math.max(...runTimes) + 1 : null);
    const simDays = await comparisonSimDays(db, ownerId, id, runStart, runEnd);
    const completeDays = simDays.filter(
      (row) =>
        row.whole_day_in_window &&
        row.state === 'complete' &&
        row.upload_bytes !== null &&
        row.download_bytes !== null,
    );
    comparisons.push({
      test_run_id: runId,
      profile_id: profiles.size === 1 ? [...profiles][0] : profiles.size ? 'mixed' : 'unknown',
      profile_sample_count: profiles.size,
      upload_attempts: receipts.length,
      accepted_count: sums(receipts.map((record) => record.accepted_count)),
      duplicate_count: sums(receipts.map((record) => record.duplicate_count)),
      started_at_ms: window?.from_ms ?? receipts[0]?.received_at_ms ?? null,
      ended_at_ms: window?.to_ms ?? receipts.at(-1)?.received_at_ms ?? null,
      observation_from_ms: runStart,
      observation_to_ms: runEnd,
      health_records: health.length,
      attach_ms_median: median,
      attach_ms_p95: attach.length ? attach[Math.ceil(0.95 * attach.length) - 1] : null,
      attach_sample_count: attach.length,
      rsrp_min_dbm: rsrp.length ? Math.min(...rsrp) : null,
      rsrp_max_dbm: rsrp.length ? Math.max(...rsrp) : null,
      rsrp_sample_count: rsrp.length,
      byte_delta_sum: sums(byteDeltas),
      byte_delta_sample_count: byteDeltas.length,
      gnss_fix_rate: gnss.length ? fixes / gnss.length : null,
      gnss_fix_sample_count: gnss.length,
      ttff_ms_median: ttff.length
        ? ttff.length % 2
          ? ttff[Math.floor(ttff.length / 2)]
          : (ttff[ttff.length / 2 - 1] + ttff[ttff.length / 2]) / 2
        : null,
      ttff_ms_p95: ttff.length ? ttff[Math.ceil(0.95 * ttff.length) - 1] : null,
      ttff_sample_count: ttff.length,
      battery_current_ma_avg: currents.length ? sums(currents) / currents.length : null,
      battery_current_sample_count: currents.length,
      pmic_estimated_current_ma_avg: pmicWindows.length
        ? pmicWindows.reduce(
            (sum, window) => sum + window.estimated_current_ma * window.covered_ms,
            0,
          ) / pmicWindows.reduce((sum, window) => sum + window.covered_ms, 0)
        : null,
      pmic_sampling_windows: power.filter(
        (record) => record.pmic_sampling?.method === 'battery_trapezoidal_v1',
      ).length,
      pmic_sampling_samples: power.reduce(
        (sum, record) => sum + (record.pmic_sampling?.sample_count ?? 0),
        0,
      ),
      pmic_sampling_covered_ms: pmicWindows.reduce((sum, window) => sum + window.covered_ms, 0),
      pmic_sampling_window_ms: power.reduce(
        (sum, record) => sum + (record.pmic_sampling?.window_ms ?? 0),
        0,
      ),
      pmic_slow_sample_count: power.reduce(
        (sum, record) => sum + (record.pmic_sampling?.slow_sample_count ?? 0),
        0,
      ),
      current_coverage_avg: coverage.length ? sums(coverage) / coverage.length : null,
      soc_start_pct: soc[0] ?? null,
      soc_end_pct: soc.at(-1) ?? null,
      soc_delta_pct: soc.length > 1 ? soc.at(-1)! - soc[0] : null,
      charging_sample_count: power.filter((record) => record.charging_state === 'charging').length,
      battery_discharge_mah_estimate: dischargeWindows ? dischargeMah : null,
      battery_discharge_seconds: dischargeSeconds,
      battery_discharge_windows: dischargeWindows,
      agnss_enabled: agnssFlags.size === 1 ? [...agnssFlags][0] : null,
      pgps_enabled: pgpsFlags.size === 1 ? [...pgpsFlags][0] : null,
      agnss_mixed: agnssFlags.size > 1,
      pgps_mixed: pgpsFlags.size > 1,
      agnss_provider_started_max: assistance.length
        ? Math.max(...assistance.map((record) => record.provider_started ?? 0))
        : null,
      agnss_assistance_applied_max: assistance.length
        ? Math.max(...assistance.map((record) => record.assistance_applied ?? 0))
        : null,
      agnss_provider_uncertain_max: assistance.length
        ? Math.max(...assistance.map((record) => record.provider_uncertain ?? 0))
        : null,
      pgps_cache_ready_observed: pgps.length
        ? pgps.some((record) => record.cache_ready === true)
        : null,
      pgps_fill_started_max: pgps.length
        ? Math.max(...pgps.map((record) => record.fill_started ?? 0))
        : null,
      pgps_fill_stored_max: pgps.length
        ? Math.max(...pgps.map((record) => record.fill_stored ?? 0))
        : null,
      pgps_fill_failed_max: pgps.length
        ? Math.max(...pgps.map((record) => record.fill_failed ?? 0))
        : null,
      pgps_inject_applied_max: pgps.length
        ? Math.max(...pgps.map((record) => record.inject_applied ?? 0))
        : null,
      pgps_inject_failed_max: pgps.length
        ? Math.max(...pgps.map((record) => record.inject_failed ?? 0))
        : null,
      sim_usage_days: simDays,
      sim_usage_complete_day_count: completeDays.length,
      sim_usage_complete_day_bytes: completeDays.length
        ? sums(completeDays.map((row) => row.upload_bytes! + row.download_bytes!))
        : null,
      sim_usage_utc_days: [
        ...new Set(simDays.map((row) => new Date(row.day_ms).toISOString().slice(0, 10))),
      ],
    });
  }
  return comparisons;
}
