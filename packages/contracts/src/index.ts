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
  ]),
  observed_at_ms: z.number().int().nonnegative().nullable(),
  boot_id: z.string().min(1).max(64),
  monotonic_ms: z.number().int().nonnegative(),
  time_quality: z.enum(['gnss', 'network', 'estimated', 'unknown']),
  cellular_profile_id: z.enum(['soracom_air_jp', 'onomondo_trial', 'custom', 'unknown']).optional(),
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
  speed_mps: optionalNullable(nonNegative),
  heading_deg: optionalNullable(boundedNumber(0, 359.999999)),
  ttff_ms: optionalNullable(nonNegative),
  quality_flags: z.array(z.string().max(48)).max(32).optional(),
});
const locationData = z.discriminatedUnion('status', [
  locationFields.extend({
    status: z.literal('ok'),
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
  cellular_profile_id: z.enum(['soracom_air_jp', 'onomondo_trial', 'custom', 'unknown']).optional(),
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
};
export const recordSchema = z.discriminatedUnion('kind', [
  base.extend({ kind: z.literal('location'), data: locationData }),
  base.extend({ kind: z.literal('environment'), data: environmentData }),
  base.extend({ kind: z.literal('health'), data: healthData }),
  base.extend({ kind: z.literal('button_marker'), data: eventData.button_marker }),
  base.extend({ kind: z.literal('mode_change'), data: eventData.mode_change }),
  base.extend({ kind: z.literal('drop'), data: eventData.drop }),
  base.extend({ kind: z.literal('diagnostic'), data: eventData.diagnostic }),
]);
const uplinkSchema = z.strictObject({
  profile_id: z.enum(['soracom_air_jp', 'onomondo_trial', 'custom', 'unknown']),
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
