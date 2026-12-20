export type MotionRecord = {
  id?: string;
  boot_id?: string | null;
  monotonic_ms?: number | null;
  time_quality?: string | null;
  observed_at_ms?: number | null;
  data?: {
    algorithm_version?: string;
    status?: string;
    motion_state?: 'moving' | 'stationary' | 'unknown';
    sample_counts?: { accel?: number };
    drop_count?: number;
    window_start_monotonic_ms?: number;
    window_end_monotonic_ms?: number;
    accel_mps2?: {
      dynamic_rms?: number | null;
      variance?: number[] | null;
      mean?: number[] | null;
      norm_peak?: number | null;
    };
  };
};

export type LocationRecord = {
  boot_id?: string | null;
  time_quality?: string | null;
  observed_at_ms?: number | null;
  data?: {
    status?: string;
    method?: string;
    accuracy_m?: number | null;
    speed_mps?: number | null;
  };
};

export type MovementModeEstimate = {
  mode: 'stationary' | 'walking' | 'road_vehicle' | 'rail' | 'other' | 'unknown';
  reason: string;
  as_of_ms: number | null;
  evidence: string[];
};

const THREE_MINUTES_MS = 3 * 60_000;
const TEN_MINUTES_MS = 10 * 60_000;
const MAX_LATEST_FIX_AGE_MS = 90_000;
const MAX_FIX_GAP_MS = 90_000;

function knownUtc(record: { observed_at_ms?: number | null; time_quality?: string | null }) {
  return (
    typeof record.observed_at_ms === 'number' &&
    Number.isFinite(record.observed_at_ms) &&
    (record.time_quality === 'network' || record.time_quality === 'gnss')
  );
}

/** Conservative, read-only transport hint. All thresholds are provisional heuristics. */
export function estimateMovementMode(
  motionRecords: MotionRecord[],
  locationRecords: LocationRecord[],
  nowMs = Date.now(),
  locationsComplete = true,
  ambiguousNewerMotion = false,
  motionHistoryComplete = true,
): MovementModeEstimate {
  // The first record is the server's current latest summary. If its clock is
  // unknown, older synchronized rows must not silently stand in for it.
  const latest = motionRecords[0];
  const unknown = (
    reason: string,
    asOf: number | null = latest?.observed_at_ms ?? null,
  ): MovementModeEstimate => ({
    mode: 'unknown',
    reason,
    as_of_ms: asOf,
    evidence: [],
  });
  if (!latest || !knownUtc(latest) || !latest.boot_id)
    return unknown('最新のモーション記録にUTC時刻または端末起動情報がありません');
  const asOf = latest.observed_at_ms!;
  if (asOf > nowMs + 60_000 || nowMs - asOf > TEN_MINUTES_MS)
    return unknown('最新のモーション記録が古いため更新待ちです', asOf);
  if (!motionHistoryComplete)
    return unknown('モーション履歴を取得できないため判定できません', asOf);
  if (ambiguousNewerMotion)
    return unknown('時刻未同期の新しいモーション記録があり判定を保留しています', asOf);
  if (!locationsComplete) return unknown('GNSS履歴が途中で切れているため判定できません', asOf);

  const newestHistory = motionRecords.slice(1).find(knownUtc);
  if (newestHistory && newestHistory.observed_at_ms! > asOf)
    return unknown('最新モーションの読み込み中です', newestHistory.observed_at_ms!);
  const recentMotions = motionRecords
    .slice(0, 100)
    .filter(
      (record) =>
        !knownUtc(record) ||
        (record.observed_at_ms! <= asOf && asOf - record.observed_at_ms! <= THREE_MINUTES_MS),
    );
  if (recentMotions.some((record) => !knownUtc(record)))
    return unknown('UTC時刻不明のモーション窓を跨ぐため判定できません', asOf);
  const uniqueMotions = [
    ...new Map(
      recentMotions.map((record) => [`${record.boot_id}:${record.observed_at_ms}`, record]),
    ).values(),
  ];
  const motions = uniqueMotions.sort((a, b) => a.observed_at_ms! - b.observed_at_ms!);
  if (motions.length < 2) return unknown('同一起動内のモーション窓が不足しています', asOf);
  if (motions.some((record) => record.boot_id !== latest.boot_id))
    return unknown('直近のモーション窓で端末が再起動しています', asOf);
  if (
    motions.some(
      (record, i) =>
        i > 0 && record.observed_at_ms! - motions[i - 1].observed_at_ms! > MAX_FIX_GAP_MS,
    )
  )
    return unknown('モーション窓の欠測間隔が大きいため判定できません', asOf);
  if (
    motions.some(
      (record) =>
        !['ok', 'partial'].includes(record.data?.status ?? '') ||
        !['moving', 'stationary'].includes(record.data?.motion_state ?? '') ||
        typeof record.data?.sample_counts?.accel !== 'number' ||
        !Number.isFinite(record.data.sample_counts.accel) ||
        record.data.sample_counts.accel < 8 ||
        (record.data.drop_count !== undefined &&
          (!Number.isFinite(record.data.drop_count) ||
            record.data.drop_count < 0 ||
            record.data.drop_count > record.data.sample_counts.accel / 2)) ||
        record.data.sample_counts.accel < 1 ||
        typeof record.monotonic_ms !== 'number' ||
        !Number.isFinite(record.monotonic_ms) ||
        typeof record.data.window_start_monotonic_ms !== 'number' ||
        !Number.isFinite(record.data.window_start_monotonic_ms) ||
        typeof record.data.window_end_monotonic_ms !== 'number' ||
        !Number.isFinite(record.data.window_end_monotonic_ms) ||
        record.data.window_start_monotonic_ms >= record.data.window_end_monotonic_ms ||
        record.data.window_end_monotonic_ms - record.data.window_start_monotonic_ms > 10_000 ||
        record.data.window_end_monotonic_ms !== record.monotonic_ms ||
        dynamicRms(record) === null,
    )
  ) {
    return unknown('モーション窓に欠測または未判定があります', asOf);
  }
  const motionStartMs =
    motions[0].observed_at_ms! -
    (motions[0].monotonic_ms! - motions[0].data!.window_start_monotonic_ms!);
  const motionEndMs = motions.at(-1)!.observed_at_ms!;
  if (motionEndMs - motionStartMs < 30_000)
    return unknown('モーション観測の時間幅が30秒に届きません', asOf);

  const inWindowLocations = locationRecords.filter(
    (record) =>
      typeof record.observed_at_ms === 'number' &&
      Number.isFinite(record.observed_at_ms) &&
      record.observed_at_ms <= asOf &&
      asOf - record.observed_at_ms <= THREE_MINUTES_MS,
  );
  if (inWindowLocations.some((record) => !knownUtc(record)))
    return unknown('UTC時刻が未確定の位置履歴を跨ぐため判定できません', asOf);
  const fixes = inWindowLocations.sort((a, b) => a.observed_at_ms! - b.observed_at_ms!);
  if (fixes.length < 2) return unknown('直近3分のGNSS測定が不足しています', asOf);
  if (fixes.some((record) => record.boot_id !== latest.boot_id))
    return unknown('GNSS測定とモーション記録の端末起動が異なります', asOf);
  if (
    fixes.some(
      (record) =>
        record.data?.status !== 'ok' ||
        record.data.method !== 'gnss' ||
        typeof record.data.accuracy_m !== 'number' ||
        !Number.isFinite(record.data.accuracy_m) ||
        record.data.accuracy_m < 0 ||
        record.data.accuracy_m > 30 ||
        typeof record.data.speed_mps !== 'number' ||
        !Number.isFinite(record.data.speed_mps) ||
        record.data.speed_mps < 0,
    )
  )
    return unknown('GNSS測定の精度または速度が条件を満たしません', asOf);
  if (asOf - fixes.at(-1)!.observed_at_ms! > MAX_LATEST_FIX_AGE_MS)
    return unknown('最新GNSS測定が90秒より古いため判定できません', asOf);
  const span = fixes.at(-1)!.observed_at_ms! - fixes[0].observed_at_ms!;
  if (
    span < 30_000 ||
    fixes.some(
      (record, i) =>
        i > 0 && record.observed_at_ms! - fixes[i - 1].observed_at_ms! > MAX_FIX_GAP_MS,
    )
  )
    return unknown('連続したGNSS測定の時間幅が不足しています', asOf);
  if (
    Math.min(motionEndMs, fixes.at(-1)!.observed_at_ms!) <=
    Math.max(motionStartMs, fixes[0].observed_at_ms!)
  )
    return unknown('GNSSとモーションの観測期間が重なりません', asOf);

  const speeds = fixes.map((record) => record.data!.speed_mps!);
  const allStationary = motions.every((record) => {
    const rms = dynamicRms(record);
    return record.data!.motion_state === 'stationary' && rms !== null && rms <= 0.15;
  });
  if (allStationary && speeds.every((speed) => speed <= 0.3)) {
    return {
      mode: 'stationary',
      reason: '複数の静止窓と低速GNSSが一致',
      as_of_ms: asOf,
      evidence: [
        `モーション窓 ${motions.length}件`,
        `GNSS ${fixes.length}点・${Math.round(span / 1000)}秒`,
        '速度 ≤0.3 m/s',
      ],
    };
  }
  const allWalking = motions.every((record) => {
    const rms = dynamicRms(record);
    return record.data!.motion_state === 'moving' && rms !== null && rms >= 0.7;
  });
  if (allWalking && speeds.every((speed) => speed >= 0.7 && speed <= 2.2)) {
    return {
      mode: 'walking',
      reason: '移動中の動的RMSと歩行速度帯が一致',
      as_of_ms: asOf,
      evidence: [
        `モーション窓 ${motions.length}件`,
        `GNSS ${fixes.length}点・${Math.round(span / 1000)}秒`,
        '速度 0.7–2.2 m/s',
        '動的RMS ≥0.7 m/s²',
      ],
    };
  }
  if (speeds.some((speed) => speed > 2.2))
    return {
      ...unknown('高速移動／手段未判定', asOf),
      evidence: [`GNSS ${fixes.length}点`, '道路車両と鉄道を区別できません'],
    };
  return unknown('複数の測定条件が一致しません', asOf);
}

export function dynamicRms(record: MotionRecord): number | null {
  const accel = record.data?.accel_mps2;
  const explicit = accel?.dynamic_rms;
  if (explicit !== undefined && explicit !== null)
    return typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0
      ? explicit
      : null;
  if (record.data?.algorithm_version !== 'welford-v1') return null;
  const variance = accel?.variance;
  if (!Array.isArray(variance) || variance.length !== 3) return null;
  if (!variance.every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0))
    return null;
  const result = Math.sqrt(variance.reduce((sum, value) => sum + value, 0));
  return Number.isFinite(result) ? result : null;
}

export function motionChartRows(records: MotionRecord[]) {
  return records
    .filter(
      (record) =>
        typeof record.observed_at_ms === 'number' && Number.isFinite(record.observed_at_ms),
    )
    .map((record) => ({
      observed_at_ms: record.observed_at_ms!,
      data: {
        dynamic_rms: dynamicRms(record),
        norm_peak: record.data?.accel_mps2?.norm_peak ?? null,
        accel_x: record.data?.accel_mps2?.mean?.[0] ?? null,
        accel_y: record.data?.accel_mps2?.mean?.[1] ?? null,
        accel_z: record.data?.accel_mps2?.mean?.[2] ?? null,
      },
    }))
    .sort((a, b) => a.observed_at_ms - b.observed_at_ms);
}
