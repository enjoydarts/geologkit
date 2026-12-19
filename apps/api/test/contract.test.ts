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
});
