import { describe, expect, it, vi } from 'vitest';
import { reverseGeocode } from '../src/nrf-cloud-location';

const request = {
  organization: 'test-org',
  project: 'test-project',
  token: 'fixture-token',
  plan: 'pro' as const,
  entitlementVerified: true,
  consent: true,
  reservationId: 'fixture-ledger-reservation',
  lat: 1,
  lon: 2,
  accuracy_m: 10,
};

describe('nRF Cloud reverse geocoding provider adapter', () => {
  it('never dispatches an ineligible, unreserved, or coarse request', async () => {
    const fake = vi.fn<typeof fetch>();
    for (const blocked of [
      { ...request, plan: 'free' as const },
      { ...request, entitlementVerified: false },
      { ...request, consent: false },
      { ...request, reservationId: null },
      { ...request, organization: '../other' },
    ]) {
      expect(await reverseGeocode(blocked, fake)).toEqual({ status: 'blocked' });
    }
    expect(await reverseGeocode({ ...request, accuracy_m: 1000 }, fake)).toEqual({
      status: 'invalid_input',
    });
    expect(fake).not.toHaveBeenCalled();
  });

  it('constructs a fixed provider URL and validates a bounded address response', async () => {
    const fake = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        lat: 1,
        lon: 2,
        uncertainty: 20,
        formatted: 'Fixture region',
        address: { country: 'Fixture country', state: 'Fixture region' },
      }),
    );
    const result = await reverseGeocode(request, fake);
    expect(result.status).toBe('ok');
    expect(fake).toHaveBeenCalledTimes(1);
    const [url, init] = fake.mock.calls[0];
    expect(String(url)).toBe(
      'https://api.location.nrfcloud.com/v1/organizations/test-org/projects/test-project/location/geo?lat=1&lon=2',
    );
    expect(init?.redirect).toBe('error');
  });

  it('does not retry provider errors or malformed/oversized responses', async () => {
    for (const [response, status] of [
      [new Response(null, { status: 404 }), 'not_found'],
      [new Response(null, { status: 401 }), 'unauthorized'],
      [new Response('no-json'), 'uncertain'],
      [new Response('x'.repeat(20_000)), 'uncertain'],
      [new Response(null, { status: 429 }), 'uncertain'],
    ] as const) {
      const fake = vi.fn<typeof fetch>().mockResolvedValue(response);
      expect(await reverseGeocode(request, fake)).toMatchObject({ status });
      expect(fake).toHaveBeenCalledTimes(1);
    }
  });
});
