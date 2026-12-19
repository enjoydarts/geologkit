import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { makeBatch } from './generate.mjs';
const state = JSON.parse(readFileSync(new URL('./.env.local', import.meta.url), 'utf8'));
const base = 'http://127.0.0.1:8787';
const endpoint = `${base}/v1/devices/${state.deviceId}/telemetry`;
const post = (batch) =>
  fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${state.deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(batch),
  });
const batch = makeBatch({ start: Date.now() - 3600_000, count: 60 });
const first = await post(batch);
assert.equal(first.status, 200);
const ack = await first.json();
assert.equal(ack.accepted.length, batch.records.length);
const retry = await post({
  ...batch,
  batch_id: crypto.randomUUID(),
  uplink: { profile_id: 'onomondo_trial' },
});
assert.equal(retry.status, 200);
const duplicate = await retry.json();
assert.equal(duplicate.duplicates.length, batch.records.length);
const collision = structuredClone(batch);
collision.records = [
  { ...collision.records[0], id: crypto.randomUUID() },
  { ...collision.records[0], monotonic_ms: 1 },
];
assert.equal((await post(collision)).status, 409);
const invalid = structuredClone(batch);
invalid.records[0].data.lat = 91;
assert.equal((await post(invalid)).status, 422);
const ownerHeaders = { Authorization: `Bearer ${state.ownerToken}` };
const summary = await fetch(`${base}/api/devices/${state.deviceId}/summary`, {
  headers: ownerHeaders,
});
assert.equal(summary.status, 200);
const diagnostics = await summary.json();
assert.equal(diagnostics.uplink.accepted_count, 0);
assert.equal(diagnostics.uplink.duplicate_count, batch.records.length);
const locations = await fetch(`${base}/api/devices/${state.deviceId}/locations?limit=1`, {
  headers: ownerHeaders,
});
assert.equal(locations.status, 200);
assert.equal((await locations.json()).records.length, 1);
const config = await fetch(`${base}/v1/devices/${state.deviceId}/config`, {
  headers: { Authorization: `Bearer ${state.deviceToken}` },
});
assert.equal(config.status, 200);
assert.equal((await config.json()).gps_interval_s, 30);
assert.equal((await fetch(`${base}/api/devices`)).status, 401);
console.log(
  `Local integration verified: ${ack.accepted.length} accepted, ${duplicate.duplicates.length} duplicates, conflict 409, invalid 422, owner query and config.`,
);
const rollupTo = Math.ceil(Date.now() / 3600000) * 3600000;
const rollups = await fetch(
  `${base}/api/devices/${state.deviceId}/rollups?from=${rollupTo - 86400000}&to=${rollupTo}&kind=environment`,
  { headers: ownerHeaders },
);
assert.equal(rollups.status, 200);
assert.ok((await rollups.json()).records.some((r) => r.metric === 'temperature_c'));
for (const format of ['csv', 'gpx', 'geojson']) {
  const r = await fetch(`${base}/api/devices/${state.deviceId}/exports`, {
    method: 'POST',
    headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'location', format, from: Date.now() - 86400000, to: Date.now() }),
  });
  assert.equal(r.status, 201);
  const job = await r.json();
  assert.ok(job.record_count > 0);
  const path = `${base}/api/exports/${job.id}/download`;
  const download = await fetch(path, { headers: ownerHeaders });
  assert.equal(download.status, 200);
  const text = await download.text();
  assert.ok(text.length > 0);
  if (format === 'geojson') assert.equal(JSON.parse(text).type, 'FeatureCollection');
  if (format === 'gpx') assert.ok(text.includes('<trkseg>'));
  if (format === 'csv') assert.ok(text.includes('record_id'));
  assert.equal((await fetch(path)).status, 401);
}
console.log('Hourly rollup and private R2 CSV, GPX, GeoJSON exports verified.');
// Exercise the local simulator's desired/applied state without changing intervals.
const configPath = `${base}/api/devices/${state.deviceId}/config`;
const current = await fetch(configPath, { headers: ownerHeaders });
const previous = await current.json();
const {
  mode,
  gps_interval_s,
  env_interval_s,
  upload_interval_s,
  fallback_cooldown_s,
  daily_fallback_budget,
  monthly_fallback_budget,
} = previous;
const update = {
  mode,
  gps_interval_s,
  env_interval_s,
  upload_interval_s,
  fallback_cooldown_s,
  daily_fallback_budget,
  monthly_fallback_budget,
};
const put = () =>
  fetch(configPath, {
    method: 'PUT',
    headers: {
      ...ownerHeaders,
      'Content-Type': 'application/json',
      'If-Match': current.headers.get('etag'),
    },
    body: JSON.stringify(update),
  });
const changed = await put();
assert.equal(changed.status, 200);
const desired = await changed.json();
assert.equal(desired.version, previous.version + 1);
assert.equal((await put()).status, 412);
const sendAck = (status) =>
  fetch(`${base}/v1/devices/${state.deviceId}/config-ack`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${state.deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: desired.version, status, boot_id: 'simulator' }),
  });
assert.equal((await sendAck('failed')).status, 200);
const failed = await (await fetch(configPath, { headers: ownerHeaders })).json();
assert.equal(failed.ack_status, 'failed');
assert.notEqual(failed.applied_version, desired.version);
assert.equal((await sendAck('applied')).status, 200);
const applied = await (await fetch(configPath, { headers: ownerHeaders })).json();
assert.equal(applied.applied_version, desired.version);
assert.equal(applied.ack_status, 'applied');
console.log('Config ETag concurrency, failed ACK and recovery to applied verified.');
