import { describe, expect, it } from 'vitest';
import { summarizeUsage, type UsageDay } from '../src/soracom-math';
const DAY = 86400000;
const start = Date.UTC(2026, 0, 1),
  end = Date.UTC(2026, 1, 1),
  noon = start + 10.5 * DAY;
const day = (
  index: number,
  total: number,
  fixes: number | null = 1,
  state: UsageDay['state'] = 'complete',
  periodEnd: number | null = start + (index + 1) * DAY,
): UsageDay => ({
  day_ms: start + index * DAY,
  state,
  upload_bytes: total,
  download_bytes: 0,
  period_end_ms: periodEnd,
  valid_fixes: fixes,
});
const sample = () => [
  ...Array.from({ length: 10 }, (_, i) => day(i, 3000000)),
  day(10, 1500000, 1, 'provisional', noon),
];
describe('SORACOM usage calculations', () => {
  it('forecasts 93MB using ten complete days and the last partial day cutoff', () => {
    const result = summarizeUsage(sample(), start, end, noon, noon, 500000000);
    expect(result).toMatchObject({
      total_bytes: 31500000,
      remaining_bytes: 468500000,
      usage_percent: 6.3,
      forecast_bytes: 93000000,
      forecast_method: 'remaining_time',
      forecast_reference: false,
      complete: true,
    });
  });
  it('uses the calendar average for an unknown partial-day period end', () => {
    const input = sample();
    input[10]!.period_end_ms = null;
    input[10]!.valid_fixes = null;
    expect(summarizeUsage(input, start, end, noon, noon, 500000000)).toMatchObject({
      forecast_bytes: 93000000,
      forecast_method: 'calendar_average',
      statistics_through: null,
      bytes_per_fix: null,
    });
  });
  it('estimates the observed portion plus remaining days when earlier days are missing', () => {
    const input = [day(9, 3000000), day(10, 1500000, null, 'provisional', null)];
    const result = summarizeUsage(input, start, end, noon, noon, 500000000, 385);
    expect(result).toMatchObject({
      total_bytes: 4500000,
      forecast_bytes: null,
      reference_forecast_bytes: 66000000,
      forecast_cost_jpy: 385,
      forecast_overage_fee_jpy: 0,
    });
    expect(
      summarizeUsage([day(8, 3000000)], start, end, noon, noon, 500000000).reference_forecast_bytes,
    ).toBeNull();
    expect(
      summarizeUsage(input, start, end, noon, noon - 7200001, 500000000).reference_forecast_bytes,
    ).toBeNull();
    expect(
      summarizeUsage([input[1]!], start, end, noon, noon, 500000000).reference_forecast_bytes,
    ).toBeNull();
  });
  it('charges whole overage units only beyond the allowance and requires verified pricing', () => {
    const estimate = (cap: number, base: number | null, unit: number | null, fee: number | null) =>
      summarizeUsage(sample(), start, end, noon, noon, cap, base, unit, fee);
    expect(estimate(93000000, 385, 500000000, 110)).toMatchObject({
      forecast_cost_jpy: 385,
      forecast_overage_fee_jpy: 0,
    });
    expect(estimate(92999999, 385, 500000000, 110)).toMatchObject({
      forecast_cost_jpy: 495,
      forecast_overage_fee_jpy: 110,
    });
    expect(estimate(90000000, 385, 2000000, 110)).toMatchObject({
      forecast_cost_jpy: 605,
      forecast_overage_fee_jpy: 220,
    });
    expect(estimate(90000000, 385, null, null).forecast_cost_jpy).toBeNull();
    expect(estimate(93000000, null, 500000000, 110).forecast_cost_jpy).toBeNull();
  });
  it('allows 102 percent and separates overage from remaining', () => {
    expect(summarizeUsage([day(0, 510)], start, end, start + DAY, start + DAY, 500)).toMatchObject({
      remaining_bytes: 0,
      overage_bytes: 10,
      usage_percent: 102,
    });
  });
  it('withholds forecast for missing days, stale sync, or a historical month', () => {
    expect(
      summarizeUsage(
        sample().filter((_, i) => i !== 4),
        start,
        end,
        noon,
        noon,
        null,
      ).forecast_bytes,
    ).toBeNull();
    expect(
      summarizeUsage(sample(), start, end, noon, noon - 7200001, null).forecast_bytes,
    ).toBeNull();
    expect(
      summarizeUsage(sample(), start, end, end + DAY, end + DAY, null).forecast_bytes,
    ).toBeNull();
  });
  it('marks no valid fixes or incompatible periods without treating missing as zero', () => {
    expect(
      summarizeUsage([day(0, 300000, 100)], start, end, start + DAY, start + DAY, null)
        .bytes_per_fix,
    ).toBe(3000);
    expect(
      summarizeUsage([day(0, 300000, 0)], start, end, start + DAY, start + DAY, null).bytes_per_fix,
    ).toBeNull();
    expect(summarizeUsage([], start, end, start + DAY, start + DAY, null).total_bytes).toBeNull();
  });
});
