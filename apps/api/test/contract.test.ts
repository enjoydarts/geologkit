import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { telemetrySchema } from '@geologkit/contracts';
import { makeBatch } from '../../../scripts/simulator/generate.mjs';

const schema = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/telemetry-v1.schema.json', import.meta.url),
    'utf8',
  ),
);
const jsonSchemaValidator = z.fromJSONSchema(schema);

describe('generated Telemetry v1 JSON Schema', () => {
  it('accepts fulfilled_with only on successful location records and keeps it optional', () => {
    const batch = makeBatch({ count: 2 });
    const successful = batch.records.find(
      (record) => record.kind === 'location' && record.data.status === 'ok',
    );
    expect(successful).toBeDefined();
    successful.data.fulfilled_with = 'scell';
    expect(telemetrySchema.safeParse(batch).success).toBe(true);
    successful.data.fulfilled_with = 'gps';
    expect(telemetrySchema.safeParse(batch).success).toBe(false);
    const failed = batch.records.find(
      (record) => record.kind === 'location' && record.data.status !== 'ok',
    );
    if (failed) {
      failed.data.fulfilled_with = 'wifi';
      expect(telemetrySchema.safeParse(batch).success).toBe(false);
    }
  });
  it('accepts simulator data and rejects inconsistent location coordinates', () => {
    const batch = makeBatch();
    for (const validator of [telemetrySchema, jsonSchemaValidator]) {
      expect(validator.safeParse(batch).success).toBe(true);
      const invalidFailure = structuredClone(batch);
      invalidFailure.records[0].data.lat = 1;
      expect(validator.safeParse(invalidFailure).success).toBe(false);
      const invalidSuccess = structuredClone(batch);
      const success = invalidSuccess.records.find(
        (record) => record.data.status === 'ok' && record.kind === 'location',
      );
      delete success.data.lon;
      expect(validator.safeParse(invalidSuccess).success).toBe(false);
    }
  });
  it('retains the server-side unique record ID validation', () => {
    const batch = makeBatch();
    batch.records.push({ ...batch.records[0] });
    expect(telemetrySchema.safeParse(batch).success).toBe(false);
  });
  it('accepts the separate Onomondo production label in uplink and observation metadata', () => {
    const batch = makeBatch({ count: 1 });
    batch.uplink.profile_id = 'onomondo_production';
    for (const record of batch.records) {
      record.cellular_profile_id = 'onomondo_production';
      record.test_run_id = null;
      if (record.kind === 'health') record.data.cellular_profile_id = 'onomondo_production';
    }
    for (const validator of [telemetrySchema, jsonSchemaValidator])
      expect(validator.safeParse(batch).success).toBe(true);
  });
  it('accepts bounded power data and rejects invalid signed/range values and unknown fields', () => {
    const batch = makeBatch({ count: 1 });
    const health = batch.records.find((record) => record.kind === 'health');
    health.data.power = {
      battery_current_ma: 12.7,
      battery_temp_c: 23.1,
      soc_pct: 76.4,
      soc_quality: 'estimated',
      model_id: 'battery-model-v1',
      power_source: 'battery',
      charging_state: 'not_charging',
      elapsed_battery_only_s: 300,
      battery_full_capacity_mah: null,
      charge_delta_estimated_mah: null,
      current_sample_count: 12,
      current_coverage_ratio: null,
      requested_mode: 'normal_moving',
      effective_mode: 'normal_moving',
      mode_reason: 'manual_normal',
      policy_version: 1,
      psm: { requested: true, granted: null, tau_s: null, active_time_s: null },
      edrx: { requested: true, granted: null, cycle_s: null, ptw_s: null },
      gnss_active_ms: 22000,
      gnss_blocked_ms: 8000,
      quality_flags: [],
    };
    for (const validator of [telemetrySchema, jsonSchemaValidator])
      expect(validator.safeParse(batch).success).toBe(true);
    const adaptive = structuredClone(batch);
    const adaptivePower = adaptive.records.find((record) => record.kind === 'health').data.power;
    for (const mode of ['walking', 'cycling', 'vehicle', 'long_stationary']) {
      adaptivePower.effective_mode = mode;
      adaptivePower.gps_interval_s = mode === 'long_stationary' ? 0 : 5;
      adaptivePower.env_interval_s = 300;
      adaptivePower.upload_interval_s = 1800;
      adaptivePower.motion_fresh = true;
      adaptivePower.stationary_quiet_confirmed = mode === 'long_stationary';
      adaptivePower.stationary_quiet_duration_s = mode === 'long_stationary' ? 1830 : 0;
      adaptivePower.motion_irq_available = true;
      for (const validator of [telemetrySchema, jsonSchemaValidator])
        expect(validator.safeParse(adaptive).success).toBe(true);
    }
    adaptivePower.requested_mode = 'long_stationary';
    for (const validator of [telemetrySchema, jsonSchemaValidator])
      expect(validator.safeParse(adaptive).success).toBe(false);
    const badSoc = structuredClone(batch);
    badSoc.records.find((record) => record.kind === 'health').data.power.soc_pct = 101;
    expect(telemetrySchema.safeParse(badSoc).success).toBe(false);
    const unknown = structuredClone(batch);
    unknown.records.find((record) => record.kind === 'health').data.power.battery_voltage = 3.7;
    expect(telemetrySchema.safeParse(unknown).success).toBe(false);
  });
  it('accepts opt-in PMIC trapezoidal sampling and keeps it separate from legacy current fields', () => {
    const batch = makeBatch({ count: 1 });
    const health = batch.records.find((record) => record.kind === 'health');
    health.data.power = {
      power_source: 'battery',
      charging_state: 'not_charging',
      pmic_sampling: {
        method: 'battery_trapezoidal_v1',
        window_ms: 300000,
        covered_ms: 295000,
        sample_count: 60,
        slow_sample_count: 20,
        estimated_current_ma: 8.4,
      },
    };
    for (const validator of [telemetrySchema, jsonSchemaValidator])
      expect(validator.safeParse(batch).success).toBe(true);
    const badCoverage = structuredClone(batch);
    badCoverage.records.find(
      (record) => record.kind === 'health',
    ).data.power.pmic_sampling.covered_ms = 300001;
    expect(telemetrySchema.safeParse(badCoverage).success).toBe(false);
    const legacyMix = structuredClone(batch);
    legacyMix.records.find((record) => record.kind === 'health').data.power.battery_current_ma =
      8.4;
    expect(telemetrySchema.safeParse(legacyMix).success).toBe(false);
    const invalidEmpty = structuredClone(batch);
    Object.assign(
      invalidEmpty.records.find((record) => record.kind === 'health').data.power.pmic_sampling,
      { covered_ms: 0, sample_count: 1, slow_sample_count: 0, estimated_current_ma: null },
    );
    expect(telemetrySchema.safeParse(invalidEmpty).success).toBe(true);
    const currentWithoutCoverage = structuredClone(batch);
    Object.assign(
      currentWithoutCoverage.records.find((record) => record.kind === 'health').data.power
        .pmic_sampling,
      { sample_count: 1, slow_sample_count: 1, estimated_current_ma: 1 },
    );
    expect(telemetrySchema.safeParse(currentWithoutCoverage).success).toBe(false);
    const invalidCurrent = structuredClone(batch);
    invalidCurrent.records.find(
      (record) => record.kind === 'health',
    ).data.power.pmic_sampling.estimated_current_ma = null;
    expect(telemetrySchema.safeParse(invalidCurrent).success).toBe(false);
  });
  it('accepts optional strict GNSS assistance diagnostics and rejects unknown fields', () => {
    const batch = makeBatch({ count: 1 });
    const health = batch.records.find((record) => record.kind === 'health');
    health.data.gnss_assistance = {
      agnss_enabled: true,
      pgps_enabled: true,
      events: 2,
      read_errors: 0,
      queued: 2,
      queue_drops: 0,
      expiry_checks: 1,
      expiry_errors: 0,
      expiry_requests: 1,
      provider_started: 1,
      assistance_applied: 1,
      provider_uncertain: 0,
      pgps: {
        stage: 'stored',
        code: 0,
        cache_ready: true,
        fill_started: 1,
        fill_stored: 1,
        fill_failed: 0,
        inject_applied: 1,
        inject_failed: 0,
        http_status: 200,
        response_bytes: 4096,
      },
    };
    for (const validator of [telemetrySchema, jsonSchemaValidator])
      expect(validator.safeParse(batch).success).toBe(true);
    const ledgerError = structuredClone(batch);
    const ledgerPgps = ledgerError.records.find((record) => record.kind === 'health').data
      .gnss_assistance.pgps;
    ledgerPgps.stage = 'ledger_report';
    ledgerPgps.code = -13;
    ledgerPgps.ledger_http_status = 409;
    for (const validator of [telemetrySchema, jsonSchemaValidator])
      expect(validator.safeParse(ledgerError).success).toBe(true);
    ledgerPgps.ledger_http_status = 600;
    for (const validator of [telemetrySchema, jsonSchemaValidator])
      expect(validator.safeParse(ledgerError).success).toBe(false);
    const bad = structuredClone(batch);
    bad.records.find((record) => record.kind === 'health').data.gnss_assistance.secret = 'x';
    expect(telemetrySchema.safeParse(bad).success).toBe(false);
    const badPgps = structuredClone(batch);
    badPgps.records.find((record) => record.kind === 'health').data.gnss_assistance.pgps.token =
      'x';
    expect(telemetrySchema.safeParse(badPgps).success).toBe(false);
    const badCode = structuredClone(batch);
    badCode.records.find((record) => record.kind === 'health').data.gnss_assistance.pgps.code =
      2147483648;
    expect(telemetrySchema.safeParse(badCode).success).toBe(false);
    const oldRecord = structuredClone(batch);
    delete oldRecord.records.find((record) => record.kind === 'health').data.gnss_assistance.pgps;
    for (const validator of [telemetrySchema, jsonSchemaValidator])
      expect(validator.safeParse(oldRecord).success).toBe(true);
  });
});
