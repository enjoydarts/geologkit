export type UsageDay = {
  day_ms: number;
  state: 'complete' | 'provisional' | 'missing';
  upload_bytes: number | null;
  download_bytes: number | null;
  period_end_ms: number | null;
  valid_fixes: number | null;
};
const DAY = 86_400_000;
const dayOf = (time: number) => Math.floor(time / DAY) * DAY;

export function summarizeUsage(
  days: UsageDay[],
  from: number,
  to: number,
  now: number,
  lastSuccess: number | null,
  cap: number | null,
  basicFeeJpy: number | null = null,
  overageUnitBytes: number | null = null,
  overageUnitFeeJpy: number | null = null,
) {
  const end = Math.min(to, now);
  const selected = new Map(
    days.filter((day) => day.day_ms >= from && day.day_ms < end).map((day) => [day.day_ms, day]),
  );
  let upload = 0,
    download = 0,
    fixes = 0,
    completedBytes = 0,
    completedDays = 0;
  let actual = false,
    complete = end > from,
    fixesKnown = end > from;
  let last: UsageDay | null = null;
  for (let time = from; time < end; time += DAY) {
    const day = selected.get(time);
    if (
      !day ||
      day.state === 'missing' ||
      day.upload_bytes === null ||
      day.download_bytes === null
    ) {
      complete = false;
      fixesKnown = false;
    } else if (time + DAY <= end && day.state !== 'complete') {
      complete = false;
      fixesKnown = false;
    }
    if (
      day?.upload_bytes !== null &&
      day?.upload_bytes !== undefined &&
      day.download_bytes !== null
    ) {
      actual = true;
      upload += day.upload_bytes;
      download += day.download_bytes;
      if (day.state === 'complete' && time + DAY <= end) {
        completedDays++;
        completedBytes += day.upload_bytes + day.download_bytes;
      }
    }
    if (!day || day.valid_fixes === null || day.period_end_ms === null || day.state === 'missing')
      fixesKnown = false;
    else fixes += day.valid_fixes;
    last = day ?? null;
  }
  const safe = Number.isSafeInteger(upload + download) && Number.isSafeInteger(fixes);
  if (!safe) {
    actual = false;
    complete = false;
    fixesKnown = false;
  }
  const total = actual ? upload + download : null;
  const stale = lastSuccess === null || lastSuccess > now || now - lastSuccess > 7200000;
  const current = now >= from && now < to;
  const through = last?.state !== 'missing' ? (last?.period_end_ms ?? null) : null;
  const today = dayOf(now);
  const provisionalToday = selected.get(today);
  const provisionalBytes =
    provisionalToday &&
    provisionalToday.upload_bytes !== null &&
    provisionalToday.download_bytes !== null
      ? provisionalToday.upload_bytes + provisionalToday.download_bytes
      : 0;
  const remainingDays = Math.max(0, (to - today) / DAY - 1);
  let forecast: number | null = null,
    forecastMethod: 'remaining_time' | 'calendar_average' | null = null;
  if (current && complete && !stale && completedDays >= 1 && total !== null) {
    const avg = completedBytes / completedDays;
    if (through !== null && through >= from && through <= now) {
      forecast = total + (avg * (to - through)) / DAY;
      forecastMethod = 'remaining_time';
    } else {
      forecast = total - provisionalBytes + Math.max(provisionalBytes, avg) + avg * remainingDays;
      forecastMethod = 'calendar_average';
    }
  }
  let referenceForecast: number | null = null;
  const yesterday = selected.get(today - DAY);
  if (
    forecast === null &&
    current &&
    !stale &&
    total !== null &&
    completedDays > 0 &&
    yesterday?.state === 'complete' &&
    yesterday.upload_bytes !== null &&
    yesterday.download_bytes !== null
  ) {
    const avg = completedBytes / completedDays;
    if (through !== null && through >= today && through <= now) {
      referenceForecast = total + (avg * (to - through)) / DAY;
    } else {
      referenceForecast =
        total - provisionalBytes + Math.max(provisionalBytes, avg) + avg * remainingDays;
    }
  }
  const forecastForCost = forecast ?? referenceForecast;
  let forecastOverageFee: number | null = null;
  if (forecastForCost !== null && cap !== null) {
    if (forecastForCost <= cap) forecastOverageFee = 0;
    else if (overageUnitBytes !== null && overageUnitBytes > 0 && overageUnitFeeJpy !== null) {
      const fee = Math.ceil((forecastForCost - cap) / overageUnitBytes) * overageUnitFeeJpy;
      if (Number.isFinite(fee)) forecastOverageFee = fee;
    }
  }
  const forecastCost =
    basicFeeJpy !== null && forecastOverageFee !== null ? basicFeeJpy + forecastOverageFee : null;
  return {
    upload_bytes: actual ? upload : null,
    download_bytes: actual ? download : null,
    total_bytes: total,
    remaining_bytes: cap !== null && total !== null ? Math.max(cap - total, 0) : null,
    overage_bytes: cap !== null && total !== null ? Math.max(total - cap, 0) : null,
    usage_percent: cap !== null && cap > 0 && total !== null ? (total / cap) * 100 : null,
    forecast_bytes: forecast,
    forecast_method: forecastMethod,
    forecast_reference: forecast !== null && completedDays < 3,
    reference_forecast_bytes: referenceForecast,
    forecast_overage_fee_jpy: forecastOverageFee,
    forecast_cost_jpy: forecastCost !== null && Number.isFinite(forecastCost) ? forecastCost : null,
    valid_fixes: fixesKnown && complete ? fixes : null,
    bytes_per_fix: fixesKnown && complete && fixes > 0 && total !== null ? total / fixes : null,
    statistics_through: through,
    complete,
    stale,
  };
}
