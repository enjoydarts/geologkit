import assert from 'node:assert/strict';
import test from 'node:test';
import { simulateBatteryRuntime } from './power-simulation.ts';

test('uses a time-weighted current and stops at the configured reserve SOC', () => {
  const result = simulateBatteryRuntime({
    movingHours: 8,
    stationaryHours: 16,
    movingCurrentMa: 20,
    stationaryCurrentMa: 2,
    availableCapacityPct: 90,
  });
  assert.equal(result?.averageCurrentMa, 8);
  assert.equal(result?.usableCapacityMah, 1154.25);
  assert.equal(result?.runtimeHours, 1154.25 / 8);
});

test('does not produce a scenario for invalid time, current, or capacity inputs', () => {
  assert.equal(
    simulateBatteryRuntime({
      movingHours: 8,
      stationaryHours: 15,
      movingCurrentMa: 20,
      stationaryCurrentMa: 2,
      availableCapacityPct: 90,
    }),
    null,
  );
  assert.equal(
    simulateBatteryRuntime({
      movingHours: 8,
      stationaryHours: 16,
      movingCurrentMa: 0,
      stationaryCurrentMa: 2,
      availableCapacityPct: 90,
    }),
    null,
  );
});
