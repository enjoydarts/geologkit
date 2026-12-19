import assert from 'node:assert/strict';
import test from 'node:test';
import { latestValidLocation, shouldApplyInitialFocus } from './map-focus.ts';

const point = (id, time, status = 'ok', lat = 35, lon = 139) => ({
  id,
  observed_at_ms: time,
  data: { status, method: 'gnss', lat, lon },
});

test('chooses the newest valid coordinate even when the history ends with no-fix records', () => {
  const latest = latestValidLocation([point('old', 100), point('missing', 300, 'no_fix')]);
  assert.equal(latest?.id, 'old');
});

test('uses the summary fix when the fetched history page contains only no-fix records', () => {
  const latest = latestValidLocation([point('missing', 300, 'no_fix')], point('summary', 200));
  assert.equal(latest?.id, 'summary');
});

test('waits for the first valid fix, but never overrides a user map interaction', () => {
  assert.equal(
    shouldApplyInitialFocus({ hasFix: false, handled: false, userInteracted: false }),
    false,
  );
  assert.equal(
    shouldApplyInitialFocus({ hasFix: true, handled: false, userInteracted: false }),
    true,
  );
  assert.equal(
    shouldApplyInitialFocus({ hasFix: true, handled: false, userInteracted: true }),
    false,
  );
  assert.equal(
    shouldApplyInitialFocus({ hasFix: true, handled: true, userInteracted: false }),
    false,
  );
});
