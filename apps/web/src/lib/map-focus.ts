import type { LocationRecord } from '$lib/track';

export function isValidLocation(point: LocationRecord | undefined): point is LocationRecord {
  return Boolean(
    point?.data.status === 'ok' &&
      Number.isFinite(point.data.lat) &&
      Number.isFinite(point.data.lon),
  );
}

export function latestValidLocation(
  points: LocationRecord[],
  focusPoint?: LocationRecord | null,
): LocationRecord | undefined {
  const candidates = focusPoint ? [...points, focusPoint] : points;
  return candidates.reduce<LocationRecord | undefined>((latest, point) => {
    if (!isValidLocation(point)) return latest;
    return !latest || (point.observed_at_ms ?? -Infinity) >= (latest.observed_at_ms ?? -Infinity)
      ? point
      : latest;
  }, undefined);
}

export function shouldApplyInitialFocus(input: {
  hasFix: boolean;
  handled: boolean;
  userInteracted: boolean;
}): boolean {
  return input.hasFix && !input.handled && !input.userInteracted;
}
