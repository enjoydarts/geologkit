import { z } from 'zod';

const optionalNullable = (schema: z.ZodType) => schema.nullable().optional();
const boundedNumber = (min: number, max: number) => z.number().finite().min(min).max(max);
const nonNegative = z.number().finite().nonnegative();
const base = z.strictObject({
  id: z.string().min(1).max(128),
  kind: z.enum([
    'location',
    'environment',
    'health',
    'button_marker',
    'mode_change',
    'drop',
    'diagnostic',
    'motion_summary',
    'motion_event',
    'location_gap_event',
  ]),
  observed_at_ms: z.number().int().nonnegative().nullable(),
  boot_id: z.string().min(1).max(64),
  monotonic_ms: z.number().int().nonnegative(),
  time_quality: z.enum(['gnss', 'network', 'estimated', 'unknown']),
  cellular_profile_id: z
    .enum(['soracom_air_jp', 'onomondo_trial', 'onomondo_production', 'custom', 'unknown'])
    .optional(),
  serving_plmn: z
    .string()
    .regex(/^\d{5,6}$/)
    .nullable()
    .optional(),
  rat: z.enum(['lte-m', 'nb-iot', 'unknown']).optional(),
  roaming: z.boolean().optional(),
  test_run_id: z.string().min(1).max(128).nullable().optional(),
  attach_ms: z.number().int().nonnegative().nullable().optional(),
  session_failures_total: z.number().int().nonnegative().optional(),
});
const locationFields = z.strictObject({
  method: z.enum(['gnss', 'wifi', 'cell', 'groundfix', 'none']),
  accuracy_m: optionalNullable(nonNegative),
  altitude_m: optionalNullable(z.number().finite()),
  altitude_datum: z.enum(['ellipsoid', 'orthometric', 'unknown']).optional(),
  altitude_accuracy_m: optionalNullable(nonNegative),
  speed_mps: optionalNullable(nonNegative),
  heading_deg: optionalNullable(boundedNumber(0, 359.999999)),
  ttff_ms: optionalNullable(nonNegative),
  quality_flags: z.array(z.string().max(48)).max(32).optional(),
});
const locationData = z.discriminatedUnion('status', [
  locationFields.extend({
    status: z.literal('ok'),
    fulfilled_with: z.enum(['wifi', 'scell', 'mcell']).optional(),
    lat: boundedNumber(-90, 90),
    lon: boundedNumber(-180, 180),
  }),
  locationFields.extend({
    status: z.enum(['no_fix', 'timeout', 'error']),
    lat: z.null().optional(),
    lon: z.null().optional(),
  }),
]);
const environmentData = z.strictObject({
  status: z.enum(['ok', 'error', 'partial']),
  temperature_c: optionalNullable(boundedNumber(-80, 100)),
  humidity_pct: optionalNullable(boundedNumber(0, 100)),
  pressure_hpa: optionalNullable(boundedNumber(100, 1200)),
  gas_resistance_ohm: optionalNullable(nonNegative),
  quality_flags: z.array(z.string().max(48)).max(32).optional(),
});
const counter = z.number().int().nonnegative();
const powerMode = z.enum([
  'normal_moving',
  'stationary',
  'high_accuracy',
  'eco_moving',
  'low_power',
  'usb_power',
  'critical_reserve',
  'unknown',
]);
const effectivePowerMode = z.enum([
  ...powerMode.options,
  'walking',
  'cycling',
  'vehicle',
  'long_stationary',
]);
const powerQualityFlags = z.array(z.string().min(1).max(64)).max(32);
const timerState = <const T extends string>(keys: readonly T[]) =>
  z.strictObject({
    requested: z.boolean().optional(),
    granted: z.boolean().nullable().optional(),
    ...Object.fromEntries(keys.map((key) => [key, optionalNullable(nonNegative)])),
  });
const pmicSampling = z
  .strictObject({
    method: z.literal('battery_trapezoidal_v1'),
    window_ms: counter.max(0xffffffff),
    covered_ms: counter.max(0xffffffff),
    sample_count: counter.max(100000),
    slow_sample_count: counter.max(100000),
    estimated_current_ma: boundedNumber(0, 10000).nullable(),
  })
  .superRefine((sampling, ctx) => {
    if (sampling.covered_ms > sampling.window_ms) {
      ctx.addIssue({
        code: 'custom',
        path: ['covered_ms'],
        message: 'covered time exceeds window',
      });
    }
    if (sampling.slow_sample_count > sampling.sample_count) {
      ctx.addIssue({
        code: 'custom',
        path: ['slow_sample_count'],
        message: 'slow count exceeds sample count',
      });
    }
    if (
      (sampling.covered_ms === 0 && sampling.estimated_current_ma !== null) ||
      (sampling.covered_ms > 0 &&
        (sampling.estimated_current_ma === null || sampling.sample_count < 2))
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['estimated_current_ma'],
        message: 'current requires covered interval and at least two samples',
      });
    }
  });
const powerData = z
  .strictObject({
    battery_current_ma: optionalNullable(z.number().finite()),
    battery_temp_c: optionalNullable(boundedNumber(-50, 100)),
    soc_pct: optionalNullable(boundedNumber(0, 100)),
    soc_quality: z
      .enum(['measured', 'estimated', 'initializing', 'unavailable', 'stale', 'error'])
      .optional(),
    model_id: z.string().max(64).nullable().optional(),
    power_source: z.enum(['battery', 'usb', 'unknown']).optional(),
    charging_state: z.enum(['charging', 'not_charging', 'charged', 'unknown']).optional(),
    elapsed_battery_only_s: counter.max(Number.MAX_SAFE_INTEGER).nullable().optional(),
    battery_full_capacity_mah: optionalNullable(boundedNumber(0.001, 100000)),
    charge_delta_estimated_mah: optionalNullable(z.number().finite()),
    current_sample_count: counter.max(100000).optional(),
    current_coverage_ratio: optionalNullable(boundedNumber(0, 1)),
    pmic_sampling: pmicSampling.optional(),
    requested_mode: powerMode.optional(),
    effective_mode: effectivePowerMode.optional(),
    mode_reason: z.string().max(64).optional(),
    policy_version: z.number().int().positive().max(65535).optional(),
    config_version: counter.max(Number.MAX_SAFE_INTEGER).optional(),
    gps_interval_s: counter.max(Number.MAX_SAFE_INTEGER).optional(),
    env_interval_s: counter.max(Number.MAX_SAFE_INTEGER).optional(),
    upload_interval_s: counter.max(Number.MAX_SAFE_INTEGER).optional(),
    motion_fresh: z.boolean().optional(),
    stationary_quiet_confirmed: z.boolean().optional(),
    stationary_quiet_duration_s: counter.max(4294967295).optional(),
    motion_irq_available: z.boolean().optional(),
    psm: timerState(['tau_s', 'active_time_s'] as const).optional(),
    edrx: timerState(['cycle_s', 'ptw_s'] as const).optional(),
    gnss_active_ms: counter.max(Number.MAX_SAFE_INTEGER).nullable().optional(),
    gnss_blocked_ms: counter.max(Number.MAX_SAFE_INTEGER).nullable().optional(),
    quality_flags: powerQualityFlags.optional(),
  })
  .superRefine((v, ctx) => {
    const cadence = [v.gps_interval_s, v.env_interval_s, v.upload_interval_s];
    const present = cadence.filter((value) => value !== undefined).length;
    if (present !== 0 && present !== cadence.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['gps_interval_s'],
        message: 'schedule intervals must be supplied together',
      });
    }
    if (v.config_version !== undefined && present !== cadence.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['config_version'],
        message: 'config version requires an effective schedule',
      });
    }
    if (
      v.pmic_sampling &&
      (v.battery_current_ma != null ||
        v.current_sample_count !== undefined ||
        v.current_coverage_ratio != null ||
        v.elapsed_battery_only_s != null)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['pmic_sampling'],
        message: 'adaptive PMIC sampling cannot mix legacy current fields',
      });
    }
  });
const qualityFlags = z
  .array(
    z.enum([
      'stale',
      'uncalibrated',
      'saturated',
      'overflow',
      'partial',
      'unsupported',
      'low_quality',
    ]),
  )
  .max(32);
const axisVector = (limit: number) =>
  z.tuple([
    optionalNullable(boundedNumber(-limit, limit)),
    optionalNullable(boundedNumber(-limit, limit)),
    optionalNullable(boundedNumber(-limit, limit)),
  ]);
const sensorCounts = z.record(z.string().max(16), counter.max(100000));
const odrCounts = z.record(z.string().max(16), optionalNullable(boundedNumber(0, 1000)));
const sensorCountMap = sensorCounts.refine(
  (counts) => Object.keys(counts).every((sensor) => ['accel', 'gyro', 'mag'].includes(sensor)),
  'sensor count keys must be accel, gyro, or mag',
);
const odrCountMap = odrCounts.refine(
  (counts) => Object.keys(counts).every((sensor) => ['accel', 'gyro', 'mag'].includes(sensor)),
  'ODR keys must be accel, gyro, or mag',
);
const monotonic = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const sensorStats = (vectorLimit: number, normLimit: number) =>
  z.strictObject({
    mean: axisVector(vectorLimit).optional(),
    min: axisVector(vectorLimit).optional(),
    max: axisVector(vectorLimit).optional(),
    variance: z
      .tuple([
        optionalNullable(boundedNumber(0, vectorLimit * vectorLimit)),
        optionalNullable(boundedNumber(0, vectorLimit * vectorLimit)),
        optionalNullable(boundedNumber(0, vectorLimit * vectorLimit)),
      ])
      .optional(),
    norm_peak: optionalNullable(boundedNumber(0, normLimit)),
  });
const healthData = z.strictObject({
  battery_pct: optionalNullable(boundedNumber(0, 100)),
  battery_mv: optionalNullable(boundedNumber(0, 10000)),
  charging: z.boolean().optional(),
  motion: z.enum(['moving', 'stationary', 'unknown']).optional(),
  rsrp_dbm: optionalNullable(boundedNumber(-200, 100)),
  rsrq_db: optionalNullable(boundedNumber(-50, 50)),
  snr_db: optionalNullable(boundedNumber(-50, 100)),
  operator_plmn: z
    .string()
    .regex(/^\d{5,6}$/)
    .nullable()
    .optional(),
  queue_pending: counter.optional(),
  queue_dropped_total: counter.optional(),
  uplink_tx_bytes_total: counter.optional(),
  uplink_rx_bytes_total: counter.optional(),
  cloud_fallback_requests_month: counter.optional(),
  cellular_profile_id: z
    .enum(['soracom_air_jp', 'onomondo_trial', 'onomondo_production', 'custom', 'unknown'])
    .optional(),
  serving_plmn: z
    .string()
    .regex(/^\d{5,6}$/)
    .nullable()
    .optional(),
  rat: z.enum(['lte-m', 'nb-iot', 'unknown']).optional(),
  roaming: z.boolean().optional(),
  test_run_id: z.string().max(128).nullable().optional(),
  attach_ms: counter.nullable().optional(),
  session_failures_total: counter.optional(),
  power: powerData.optional(),
  gnss_assistance: z
    .strictObject({
      agnss_enabled: z.boolean(),
      pgps_enabled: z.boolean(),
      events: counter,
      read_errors: counter,
      queued: counter,
      queue_drops: counter,
      expiry_checks: counter,
      expiry_errors: counter,
      expiry_requests: counter,
      provider_started: counter,
      assistance_applied: counter,
      provider_uncertain: counter,
      pgps: z
        .strictObject({
          stage: z.enum([
            'idle',
            'init',
            'request',
            'jwt',
            'rest',
            'process',
            'ready',
            'stored',
            'inject',
            'grant',
            'ledger',
            'ledger_reserve',
            'ledger_report',
            'ledger_reconcile',
            'ledger_ack',
          ]),
          code: z.number().int().min(-2147483648).max(2147483647),
          cache_ready: z.boolean(),
          fill_started: counter,
          fill_stored: counter,
          fill_failed: counter,
          inject_applied: counter,
          inject_failed: counter,
          http_status: z.number().int().min(0).max(599).nullable(),
          ledger_http_status: z.number().int().min(0).max(599).nullable().optional(),
          response_bytes: counter.nullable(),
        })
        .optional(),
    })
    .optional(),
});
const eventData = {
  button_marker: z.strictObject({
    marker: z.string().min(1).max(64),
    note: z.string().max(256).optional(),
  }),
  mode_change: z.strictObject({
    from: z.string().max(32).optional(),
    to: z.string().min(1).max(32),
    reason: z.string().max(64).optional(),
  }),
  drop: z.strictObject({ count: counter, reason: z.enum(['queue_full', 'corrupt', 'operator']) }),
  diagnostic: z.strictObject({
    code: z.string().min(1).max(64),
    detail: z.string().max(256).optional(),
  }),
  motion_summary: z
    .strictObject({
      status: z.enum(['ok', 'partial', 'unsupported', 'error']),
      window_start_monotonic_ms: monotonic,
      window_end_monotonic_ms: monotonic,
      frame_id: z.string().min(1).max(64),
      calibration_id: z.string().max(64).nullable().optional(),
      sample_counts: sensorCountMap,
      expected_counts: sensorCountMap.optional(),
      actual_odr_hz: odrCountMap.optional(),
      drop_count: counter.max(100000).optional(),
      saturation_counts: sensorCountMap.optional(),
      sensor_ids: z.record(z.enum(['accel', 'gyro', 'mag']), z.string().min(1).max(64)).optional(),
      driver_ids: z.record(z.enum(['accel', 'gyro', 'mag']), z.string().min(1).max(64)).optional(),
      accel_mps2: sensorStats(200, 400)
        .extend({ dynamic_rms: optionalNullable(boundedNumber(0, 200)) })
        .optional(),
      gyro_rad_s: sensorStats(100, 200).optional(),
      mag_ut: sensorStats(2000, 4000)
        .extend({ norm_mean: optionalNullable(boundedNumber(0, 4000)) })
        .optional(),
      pose: z
        .strictObject({
          roll_deg: optionalNullable(boundedNumber(-180, 180)),
          pitch_deg: optionalNullable(boundedNumber(-90, 90)),
          magnetic_heading_deg: optionalNullable(boundedNumber(0, 359.999999)),
          true_heading_deg: optionalNullable(boundedNumber(0, 359.999999)),
          quality: z.enum(['good', 'degraded', 'unavailable']),
          calibration_id: z.string().max(64).nullable().optional(),
        })
        .optional(),
      motion_state: z.enum(['moving', 'stationary', 'unknown']).optional(),
      movement_mode: z
        .enum(['stationary', 'walking', 'road_vehicle', 'rail', 'other', 'unknown'])
        .optional(),
      quality_flags: qualityFlags,
      algorithm_version: z.string().min(1).max(64),
    })
    .superRefine((v, ctx) => {
      if (v.window_end_monotonic_ms < v.window_start_monotonic_ms)
        ctx.addIssue({
          code: 'custom',
          path: ['window_end_monotonic_ms'],
          message: 'window end precedes start',
        });
      for (const sensor of Object.keys(v.sample_counts)) {
        const expected = v.expected_counts?.[sensor];
        if (expected !== undefined && v.sample_counts[sensor] > expected)
          ctx.addIssue({
            code: 'custom',
            path: ['sample_counts', sensor],
            message: 'sample count exceeds expected count',
          });
      }
    }),
  motion_event: z
    .strictObject({
      event_type: z.enum([
        'motion_started',
        'stationary_candidate',
        'high_accel',
        'high_rotation',
        'vibration',
        'magnetic_anomaly',
        'gnss_gap_started',
        'gnss_gap_ended',
        'capture_truncated',
      ]),
      start_monotonic_ms: monotonic,
      end_monotonic_ms: monotonic,
      peak_accel_mps2: optionalNullable(boundedNumber(0, 400)),
      threshold_mps2: optionalNullable(boundedNumber(0, 400)),
      capture_id: z.string().min(1).max(64).nullable(),
      quality_flags: qualityFlags,
      algorithm_version: z.string().min(1).max(64),
    })
    .superRefine((v, ctx) => {
      if (v.end_monotonic_ms < v.start_monotonic_ms)
        ctx.addIssue({
          code: 'custom',
          path: ['end_monotonic_ms'],
          message: 'event end precedes start',
        });
    }),
  location_gap_event: z
    .strictObject({
      gap_id: z.string().min(1).max(128),
      start_monotonic_ms: monotonic,
      end_monotonic_ms: monotonic.nullable(),
      last_good_fix_id: z.string().max(128).nullable(),
      first_recovered_fix_id: z.string().max(128).nullable(),
      mode: z.string().min(1).max(32),
      trigger_reason: z.enum([
        'fix_failed',
        'stale_fix',
        'gnss_disabled',
        'power',
        'radio_conflict',
        'manual',
        'unknown',
      ]),
      duration_ms: counter.max(Number.MAX_SAFE_INTEGER).nullable(),
      capture_id: z.string().max(64).nullable(),
      quality_flags: qualityFlags,
    })
    .superRefine((v, ctx) => {
      if (v.end_monotonic_ms !== null && v.end_monotonic_ms < v.start_monotonic_ms)
        ctx.addIssue({
          code: 'custom',
          path: ['end_monotonic_ms'],
          message: 'gap end precedes start',
        });
      if ((v.end_monotonic_ms === null) !== (v.first_recovered_fix_id === null))
        ctx.addIssue({
          code: 'custom',
          path: ['first_recovered_fix_id'],
          message: 'recovery fix must match closed gap state',
        });
    }),
  power_event: z
    .strictObject({
      event_type: z.enum([
        'source_changed',
        'charging_changed',
        'low_battery',
        'critical_battery',
        'power_mode_changed',
        'capture_power_limited',
        'psm_grant_changed',
        'battery_gauge_error',
      ]),
      start_monotonic_ms: monotonic,
      end_monotonic_ms: monotonic,
      before: z.string().max(64).nullable().optional(),
      after: z.string().max(64).nullable().optional(),
      reason: z.string().max(128).optional(),
      threshold_pct: optionalNullable(boundedNumber(0, 100)),
      quality: z.enum(['low', 'medium', 'unavailable']).optional(),
      quality_flags: powerQualityFlags.optional(),
      policy_version: z.number().int().positive().max(65535).optional(),
    })
    .superRefine((v, ctx) => {
      if (v.end_monotonic_ms < v.start_monotonic_ms)
        ctx.addIssue({
          code: 'custom',
          path: ['end_monotonic_ms'],
          message: 'event end precedes start',
        });
    }),
};
const recordUnion = z.discriminatedUnion('kind', [
  base.extend({ kind: z.literal('location'), data: locationData }),
  base.extend({ kind: z.literal('environment'), data: environmentData }),
  base.extend({ kind: z.literal('health'), data: healthData }),
  base.extend({ kind: z.literal('button_marker'), data: eventData.button_marker }),
  base.extend({ kind: z.literal('mode_change'), data: eventData.mode_change }),
  base.extend({ kind: z.literal('drop'), data: eventData.drop }),
  base.extend({ kind: z.literal('diagnostic'), data: eventData.diagnostic }),
  base.extend({ kind: z.literal('motion_summary'), data: eventData.motion_summary }),
  base.extend({ kind: z.literal('motion_event'), data: eventData.motion_event }),
  base.extend({ kind: z.literal('location_gap_event'), data: eventData.location_gap_event }),
  base.extend({ kind: z.literal('power_event'), data: eventData.power_event }),
]);
export const recordSchema = recordUnion.superRefine((record, ctx) => {
  if (
    record.kind === 'motion_summary' &&
    record.data.window_end_monotonic_ms > record.monotonic_ms
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['data', 'window_end_monotonic_ms'],
      message: 'window end exceeds record monotonic time',
    });
  }
  if (record.kind === 'motion_event' && record.data.end_monotonic_ms > record.monotonic_ms) {
    ctx.addIssue({
      code: 'custom',
      path: ['data', 'end_monotonic_ms'],
      message: 'event end exceeds record monotonic time',
    });
  }
  if (record.kind === 'location_gap_event') {
    const gap = record.data;
    if (
      gap.start_monotonic_ms > record.monotonic_ms ||
      (gap.end_monotonic_ms !== null && gap.end_monotonic_ms > record.monotonic_ms)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['data', 'end_monotonic_ms'],
        message: 'gap window exceeds record monotonic time',
      });
    }
    if ((gap.end_monotonic_ms === null) !== (gap.duration_ms === null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['data', 'duration_ms'],
        message: 'duration must match open or closed gap state',
      });
    } else if (
      gap.end_monotonic_ms !== null &&
      gap.duration_ms !== null &&
      gap.duration_ms !== gap.end_monotonic_ms - gap.start_monotonic_ms
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['data', 'duration_ms'],
        message: 'duration must equal gap window length',
      });
    }
  }
});
const uplinkSchema = z.strictObject({
  profile_id: z.enum([
    'soracom_air_jp',
    'onomondo_trial',
    'onomondo_production',
    'custom',
    'unknown',
  ]),
  serving_plmn: z
    .string()
    .regex(/^\d{5,6}$/)
    .optional(),
  rat: z.enum(['lte-m', 'nb-iot', 'unknown']).optional(),
  test_run_id: z.string().min(1).max(128).optional(),
});
export const telemetrySchema = z
  .strictObject({
    schema_version: z.literal(1),
    batch_id: z.string().min(1).max(128),
    firmware_version: z.string().max(64),
    uplink: uplinkSchema.optional(),
    records: z.array(recordSchema).min(1).max(100),
  })
  .superRefine((batch, ctx) => {
    const ids = new Set<string>();
    batch.records.forEach((record, index) => {
      if (ids.has(record.id))
        ctx.addIssue({
          code: 'custom',
          path: ['records', index, 'id'],
          message: 'Record IDs must be unique within a batch',
        });
      ids.add(record.id);
    });
  });
export type Telemetry = z.infer<typeof telemetrySchema>;
