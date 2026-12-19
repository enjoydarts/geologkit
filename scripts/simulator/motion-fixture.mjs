import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

// Synthetic observations only. This fixture never reads device data or sends requests.
export function makeMotionBatch(now = Date.now()) {
  const bootId = randomUUID();
  return {
    schema_version: 1,
    batch_id: randomUUID(),
    firmware_version: 'synthetic-motion-fixture',
    records: [
      {
        id: `${bootId}-1`,
        kind: 'motion_summary',
        observed_at_ms: now,
        boot_id: bootId,
        monotonic_ms: 5000,
        time_quality: 'estimated',
        data: {
          status: 'partial',
          window_start_monotonic_ms: 0,
          window_end_monotonic_ms: 5000,
          frame_id: 'synthetic-sensor-frame',
          calibration_id: null,
          sample_counts: { accel: 120, gyro: 120, mag: 0 },
          expected_counts: { accel: 125, gyro: 125, mag: 25 },
          actual_odr_hz: { accel: 24, gyro: 24, mag: null },
          accel_mps2: { mean: [0.1, -0.2, 9.78], norm_peak: 10.3, dynamic_rms: null },
          gyro_rad_s: { mean: [0.01, 0, -0.02], norm_peak: 0.07 },
          mag_ut: { mean: [null, null, null], norm_mean: null },
          motion_state: 'unknown',
          movement_mode: 'unknown',
          quality_flags: ['uncalibrated', 'partial'],
          algorithm_version: 'synthetic-motion-1',
        },
      },
    ],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(makeMotionBatch(), null, 2));
}
