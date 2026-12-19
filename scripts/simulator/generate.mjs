import { randomUUID } from 'node:crypto';
export function makeBatch({
  start = Date.now() - 60_000,
  sequence = 0,
  bootId = randomUUID(),
  count = 10,
} = {}) {
  const records = [];
  for (let i = 0; i < count; i++) {
    const n = sequence + i,
      observed = start + i * 30_000;
    const base = {
      observed_at_ms: observed,
      boot_id: bootId,
      monotonic_ms: n * 30_000,
      time_quality: 'estimated',
    };
    records.push({
      ...base,
      id: `${bootId}-${n}-loc`,
      kind: 'location',
      data:
        n % 7 === 0
          ? { method: 'none', status: 'no_fix', lat: null, lon: null }
          : {
              method: 'gnss',
              status: 'ok',
              lat: 0.1 + (n % 1000) * 0.0001,
              lon: 0.1 + (n % 1000) * 0.0002,
              accuracy_m: 8,
              speed_mps: 1.2,
            },
    });
    if (n % 2 === 0)
      records.push({
        ...base,
        id: `${bootId}-${n}-env`,
        kind: 'environment',
        data: {
          status: 'ok',
          temperature_c: 22 + Math.sin(n / 10) * 2,
          humidity_pct: 48 + (n % 5),
          pressure_hpa: 1018.2,
          gas_resistance_ohm: null,
        },
      });
    if (n % 10 === 0)
      records.push({
        ...base,
        id: `${bootId}-${n}-health`,
        kind: 'health',
        data: {
          battery_pct: 87,
          battery_mv: 3960,
          charging: false,
          motion: 'moving',
          rsrp_dbm: -89,
          queue_pending: 0,
          queue_dropped_total: 0,
          cellular_profile_id: 'soracom_air_jp',
          serving_plmn: '44010',
          rat: 'lte-m',
          uplink_tx_bytes_total: n * 100,
          uplink_rx_bytes_total: n * 200,
        },
      });
  }
  return {
    schema_version: 1,
    batch_id: randomUUID(),
    firmware_version: 'simulator',
    records,
    uplink: { profile_id: 'soracom_air_jp', serving_plmn: '44010', rat: 'lte-m' },
  };
}
if (process.argv[1]?.endsWith('generate.mjs'))
  console.log(JSON.stringify(makeBatch({ start: Date.now() - 300_000 }), null, 2));
