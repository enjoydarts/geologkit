import { describe, expect, it } from 'vitest';
import {
  evaluateRouteGap,
  type RouteAnchor,
  type RouteCandidate,
  type RouteCandidateProvider,
} from '../src/route-recovery.js';

const before: RouteAnchor = {
  deviceId: 'device-1',
  bootId: 'boot-1',
  recordId: 'fix-before',
  observedAtMs: 1_000_000,
  timeQuality: 'gnss',
  method: 'gnss',
  status: 'ok',
  accuracyM: 5,
  coordinate: [139, 35],
};
const after: RouteAnchor = {
  deviceId: 'device-1',
  bootId: 'boot-1',
  recordId: 'fix-after',
  observedAtMs: 1_120_000,
  timeQuality: 'network',
  method: 'gnss',
  status: 'ok',
  accuracyM: 7,
  coordinate: [139.001, 35],
};
const candidate = (
  id: string,
  score: number,
  middle: [number, number] = [139.0005, 35],
): RouteCandidate => ({
  id,
  geometry: { type: 'LineString', coordinates: [before.coordinate, middle, after.coordinate] },
  distanceM: 100,
  score,
});
const provider = (...items: RouteCandidate[]): RouteCandidateProvider => ({
  findCandidates: () => ({ candidates: items, searchComplete: true }),
});

describe('deterministic route gap evaluation', () => {
  it('accepts a single plausible fixture candidate without modifying anchors', () => {
    const result = evaluateRouteGap({
      before,
      after,
      mode: 'road_vehicle',
      provider: provider(candidate('road-a', 0.1)),
    });
    expect(result.state).toBe('accepted');
    if (result.state === 'accepted') {
      expect(result.candidate.id).toBe('road-a');
      expect(result.elapsedMs).toBe(120_000);
      expect(result.meanSpeedMps).toBeCloseTo(100 / 120);
    }
    expect(before.coordinate).toEqual([139, 35]);
    expect(after.coordinate).toEqual([139.001, 35]);
  });

  it('leaves close alternatives ambiguous', () => {
    const result = evaluateRouteGap({
      before,
      after,
      mode: 'road_vehicle',
      provider: provider(candidate('road-a', 0.1), candidate('road-b', 0.2, [139.0005, 35.0001])),
    });
    expect(result).toMatchObject({
      state: 'ambiguous',
      reasonCodes: ['multiple_plausible_candidates'],
      candidateCount: 2,
    });
  });

  it('keeps gaps unresolved without a provider or candidates', () => {
    expect(evaluateRouteGap({ before, after, mode: 'road_vehicle' })).toMatchObject({
      state: 'unresolved',
      reasonCodes: ['provider_unavailable'],
    });
    expect(
      evaluateRouteGap({ before, after, mode: 'road_vehicle', provider: provider() }),
    ).toMatchObject({ state: 'unresolved', reasonCodes: ['no_candidates'] });
    expect(
      evaluateRouteGap({
        before,
        after,
        mode: 'road_vehicle',
        provider: {
          findCandidates: () => ({ candidates: [candidate('road-a', 0.1)], searchComplete: false }),
        },
      }),
    ).toMatchObject({ state: 'unresolved', reasonCodes: ['incomplete_candidate_search'] });
  });

  it('rejects invalid geometry and implausible candidates', () => {
    const invalid = candidate('bad', 0.1);
    invalid.geometry.coordinates[1] = [200, 95];
    expect(
      evaluateRouteGap({ before, after, mode: 'road_vehicle', provider: provider(invalid) }),
    ).toMatchObject({ state: 'unresolved', reasonCodes: ['no_plausible_candidates'] });
    const long = { ...after, observedAtMs: 1_000_000 + 10 * 60_000 + 1 };
    expect(
      evaluateRouteGap({
        before,
        after: long,
        mode: 'road_vehicle',
        provider: provider(candidate('road-a', 0.1)),
      }),
    ).toMatchObject({ state: 'unresolved', reasonCodes: ['gap_too_long'] });
    const inaccurate = { ...before, accuracyM: 30.01 };
    expect(
      evaluateRouteGap({
        before: inaccurate,
        after,
        mode: 'road_vehicle',
        provider: provider(candidate('road-a', 0.1)),
      }),
    ).toMatchObject({ state: 'unresolved', reasonCodes: ['invalid_anchor'] });
    expect(
      evaluateRouteGap({
        before: { ...before, method: 'wifi' },
        after,
        mode: 'road_vehicle',
        provider: provider(candidate('road-a', 0.1)),
      }),
    ).toMatchObject({ state: 'unresolved', reasonCodes: ['invalid_anchor'] });
  });

  it('never bridges a reboot or snaps rail/unknown modes to roads', () => {
    expect(
      evaluateRouteGap({
        before,
        after: { ...after, bootId: 'boot-2' },
        mode: 'road_vehicle',
        provider: provider(candidate('road-a', 0.1)),
      }),
    ).toMatchObject({ state: 'unresolved', reasonCodes: ['different_boot'] });
    expect(
      evaluateRouteGap({
        before,
        after,
        mode: 'rail',
        provider: provider(candidate('road-a', 0.1)),
      }),
    ).toMatchObject({ state: 'unresolved', reasonCodes: ['road_snap_disallowed_for_rail'] });
    expect(
      evaluateRouteGap({
        before,
        after,
        mode: 'unknown',
        provider: provider(candidate('road-a', 0.1)),
      }),
    ).toMatchObject({ state: 'unresolved', reasonCodes: ['unsupported_mode'] });
  });
});
