/** Local, deterministic route-gap evaluation. This module never calls a provider. */

export type Coordinate = [longitude: number, latitude: number];
export type MovementMode = 'road_vehicle' | 'walking' | 'rail' | 'ferry' | 'unknown';
export interface RouteAnchor {
  deviceId: string;
  bootId: string;
  recordId: string;
  observedAtMs: number | null;
  timeQuality: 'gnss' | 'network' | 'estimated' | 'unknown';
  method: 'gnss' | 'wifi' | 'cell' | 'groundfix' | 'none';
  status: string;
  accuracyM: number;
  coordinate: Coordinate;
}
export interface RouteCandidate {
  id: string;
  geometry: { type: 'LineString'; coordinates: Coordinate[] };
  /** Provider supplied route length; must agree plausibly with the geometry. */
  distanceM: number;
  /** Lower is better; fixture/provider-specific and deliberately not treated as probability. */
  score: number;
}
export interface RouteCandidateProvider {
  findCandidates(input: { before: RouteAnchor; after: RouteAnchor; mode: MovementMode }): {
    candidates: readonly RouteCandidate[];
    searchComplete: boolean;
  };
}
export type Evaluation =
  | {
      state: 'accepted';
      reasonCodes: [];
      candidate: RouteCandidate;
      elapsedMs: number;
      meanSpeedMps: number;
    }
  | { state: 'ambiguous'; reasonCodes: ['multiple_plausible_candidates']; candidateCount: number }
  | { state: 'unresolved'; reasonCodes: string[]; candidateCount: number };

export const ROUTE_LIMITS = Object.freeze({
  maxGapMs: 10 * 60_000,
  maxAnchorAccuracyM: 30,
  maxCandidates: 8,
  maxVertices: 256,
  maxGeometryBytes: 50 * 1024,
  maxEndpointDistanceM: 250,
  maxSpeedMps: 90,
  minScoreMargin: 0.15,
});

const unresolved = (reason: string, candidateCount = 0): Evaluation => ({
  state: 'unresolved',
  reasonCodes: [reason],
  candidateCount,
});

function validCoordinate(c: Coordinate): boolean {
  return (
    Array.isArray(c) &&
    c.length === 2 &&
    Number.isFinite(c[0]) &&
    Number.isFinite(c[1]) &&
    c[0] >= -180 &&
    c[0] <= 180 &&
    c[1] >= -90 &&
    c[1] <= 90
  );
}

function distanceM(a: Coordinate, b: Coordinate): number {
  const rad = Math.PI / 180;
  const lat1 = a[1] * rad,
    lat2 = b[1] * rad;
  const dLat = (b[1] - a[1]) * rad,
    dLon = (b[0] - a[0]) * rad;
  const h = Math.min(
    1,
    Math.max(
      0,
      Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2,
    ),
  );
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function usableAnchor(anchor: RouteAnchor): boolean {
  return (
    Boolean(anchor.deviceId && anchor.bootId && anchor.recordId) &&
    anchor.observedAtMs !== null &&
    Number.isSafeInteger(anchor.observedAtMs) &&
    anchor.observedAtMs >= 0 &&
    (anchor.timeQuality === 'gnss' || anchor.timeQuality === 'network') &&
    anchor.method === 'gnss' &&
    anchor.status === 'ok' &&
    Number.isFinite(anchor.accuracyM) &&
    anchor.accuracyM > 0 &&
    anchor.accuracyM <= ROUTE_LIMITS.maxAnchorAccuracyM &&
    validCoordinate(anchor.coordinate)
  );
}

function validateCandidate(
  candidate: RouteCandidate,
  before: RouteAnchor,
  after: RouteAnchor,
  elapsedMs: number,
): string | null {
  if (
    !candidate ||
    typeof candidate.id !== 'string' ||
    !candidate.id ||
    !Number.isFinite(candidate.score) ||
    candidate.score < 0 ||
    !Number.isFinite(candidate.distanceM) ||
    candidate.distanceM <= 0 ||
    candidate.geometry?.type !== 'LineString' ||
    !Array.isArray(candidate.geometry.coordinates)
  )
    return 'invalid_candidate';
  const coordinates = candidate.geometry.coordinates;
  if (
    coordinates.length < 2 ||
    coordinates.length > ROUTE_LIMITS.maxVertices ||
    !coordinates.every(validCoordinate)
  )
    return 'invalid_geometry';
  if (
    new TextEncoder().encode(JSON.stringify(candidate.geometry)).byteLength >
    ROUTE_LIMITS.maxGeometryBytes
  )
    return 'geometry_too_large';
  if (
    distanceM(coordinates[0], before.coordinate) > ROUTE_LIMITS.maxEndpointDistanceM ||
    distanceM(coordinates.at(-1)!, after.coordinate) > ROUTE_LIMITS.maxEndpointDistanceM
  )
    return 'endpoint_discontinuity';
  let geometryDistance = 0;
  for (let i = 1; i < coordinates.length; i++)
    geometryDistance += distanceM(coordinates[i - 1]!, coordinates[i]!);
  if (
    geometryDistance <= 0 ||
    candidate.distanceM < geometryDistance * 0.5 ||
    candidate.distanceM > geometryDistance * 2
  )
    return 'distance_mismatch';
  const speed = candidate.distanceM / (elapsedMs / 1000);
  if (!Number.isFinite(speed) || speed > ROUTE_LIMITS.maxSpeedMps || speed < 0.1)
    return 'implausible_speed';
  return null;
}

/** Fail-closed evaluator. Provider errors, absent providers, and unsupported modes keep the gap unresolved. */
export function evaluateRouteGap(input: {
  before: RouteAnchor;
  after: RouteAnchor;
  mode: MovementMode;
  provider?: RouteCandidateProvider;
}): Evaluation {
  const { before, after, mode, provider } = input;
  if (!usableAnchor(before) || !usableAnchor(after)) return unresolved('invalid_anchor');
  if (before.deviceId !== after.deviceId) return unresolved('different_device');
  if (before.bootId !== after.bootId) return unresolved('different_boot');
  const elapsedMs = after.observedAtMs! - before.observedAtMs!;
  if (elapsedMs <= 0) return unresolved('invalid_time_order');
  if (elapsedMs > ROUTE_LIMITS.maxGapMs) return unresolved('gap_too_long');
  if (mode !== 'road_vehicle' && mode !== 'walking')
    return unresolved(mode === 'rail' ? 'road_snap_disallowed_for_rail' : 'unsupported_mode');
  if (!provider) return unresolved('provider_unavailable');
  let result: ReturnType<RouteCandidateProvider['findCandidates']>;
  try {
    result = provider.findCandidates({ before, after, mode });
  } catch {
    return unresolved('provider_failed');
  }
  if (!result || !Array.isArray(result.candidates)) return unresolved('invalid_provider_response');
  const { candidates } = result;
  if (result.searchComplete !== true)
    return unresolved('incomplete_candidate_search', candidates.length);
  if (candidates.length === 0) return unresolved('no_candidates');
  if (candidates.length > ROUTE_LIMITS.maxCandidates)
    return unresolved('candidate_limit_exceeded', candidates.length);
  const valid: RouteCandidate[] = [];
  for (const candidate of candidates)
    if (!validateCandidate(candidate, before, after, elapsedMs)) valid.push(candidate);
  if (valid.length === 0) return unresolved('no_plausible_candidates', candidates.length);
  valid.sort((a, b) => a.score - b.score || a.id.localeCompare(b.id));
  if (valid.length > 1 && valid[1]!.score - valid[0]!.score < ROUTE_LIMITS.minScoreMargin) {
    return {
      state: 'ambiguous',
      reasonCodes: ['multiple_plausible_candidates'],
      candidateCount: valid.length,
    };
  }
  const candidate = valid[0]!;
  return {
    state: 'accepted',
    reasonCodes: [],
    candidate,
    elapsedMs,
    meanSpeedMps: candidate.distanceM / (elapsedMs / 1000),
  };
}
