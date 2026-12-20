export type MotionRecord = {
  observed_at_ms?: number | null;
  data?: {
    algorithm_version?: string;
    accel_mps2?: {
      dynamic_rms?: number | null;
      variance?: number[] | null;
      mean?: number[] | null;
      norm_peak?: number | null;
    };
  };
};

export function dynamicRms(record: MotionRecord): number | null {
  const accel = record.data?.accel_mps2;
  const explicit = accel?.dynamic_rms;
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0) return explicit;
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
