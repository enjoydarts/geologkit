import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import app from '../src/index';
import { digest } from '../src/digest';

const device = '00000000-0000-4000-8000-000000000001';
const otherDevice = '00000000-0000-4000-8000-000000000002';
const token = 'a'.repeat(43);

async function fixture(before: [number, number] = [139, 35]) {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = resolve(import.meta.dirname, '../migrations');
  for (const file of readdirSync(migrations).sort())
    sqlite.exec(readFileSync(resolve(migrations, file), 'utf8'));
  sqlite.exec("INSERT INTO owners VALUES ('owner',0),('other',0)");
  const insertDevice = sqlite.prepare(
    'INSERT INTO devices(id,owner_id,name,token_hash,created_at_ms) VALUES (?,?,?,?,?)',
  );
  insertDevice.run(device, 'owner', 'test', await digest(token), 0);
  insertDevice.run(otherDevice, 'other', 'other', await digest('b'.repeat(43)), 0);
  const DB = {
    prepare(sql: string) {
      return {
        bind(...values: Parameters<ReturnType<typeof sqlite.prepare>['run']>) {
          const statement = sqlite.prepare(sql);
          return {
            first: async () => statement.get(...values) ?? null,
            all: async () => ({ results: statement.all(...values) }),
            run: async () => ({ meta: { changes: statement.run(...values).changes } }),
          };
        },
      };
    },
    async batch(statements: Array<{ run: () => Promise<{ meta: { changes: number } }> }>) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const objects = new Map<string, Uint8Array>();
  const EXPORTS = {
    async get(key: string, options?: { range?: { offset: number; length: number } }) {
      const bytes = objects.get(key);
      if (!bytes) return null;
      const fullSize = bytes.byteLength;
      const copy = options?.range
        ? bytes.slice(options.range.offset, options.range.offset + options.range.length)
        : bytes.slice();
      return {
        size: fullSize,
        body: new Response(copy).body,
        arrayBuffer: async () => copy.slice().buffer,
      };
    },
  };
  const env = {
    DB: DB as unknown as D1Database,
    EXPORTS: EXPORTS as unknown as R2Bucket,
    LOCAL_MODE: 'true',
    LOCAL_OWNER_ID: 'owner',
    LOCAL_OWNER_TOKEN: 'owner-token',
  };
  const request = (path: string, owner = 'owner-token', method = 'GET', body?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: { Authorization: `Bearer ${owner}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
    );
  const record = (
    id: string,
    time: number,
    boot: string,
    status: string,
    coordinate: [number, number] = [139, 35],
  ) => {
    const ok = status === 'ok';
    sqlite
      .prepare(
        'INSERT INTO telemetry_records(device_id,record_id,kind,observed_at_ms,received_at_ms,boot_id,monotonic_ms,time_quality,digest,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        device,
        id,
        'location',
        time,
        time,
        boot,
        time,
        'gnss',
        id,
        JSON.stringify({
          id,
          kind: 'location',
          observed_at_ms: time,
          boot_id: boot,
          monotonic_ms: time,
          time_quality: 'gnss',
          data: ok
            ? { method: 'gnss', status, accuracy_m: 5, lon: coordinate[0], lat: coordinate[1] }
            : { method: 'gnss', status, accuracy_m: null, lon: null, lat: null },
        }),
      );
  };
  record('before', 1000, 'boot-1', 'ok', before);
  record('fail', 150000, 'boot-1', 'timeout');
  record('after', 300000, 'boot-1', 'ok', [139.001, 35]);
  return { sqlite, request, objects };
}

function seedDataset(
  objects: Map<string, Uint8Array>,
  graph: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  const graphBytes = new TextEncoder().encode(JSON.stringify(graph));
  const graphSha = createHash('sha256').update(graphBytes).digest('hex');
  const datasetId = 'fixture-osm-v1';
  objects.set(`roads/osm/v1/${datasetId}/${graphSha}.json`, graphBytes);
  objects.set(
    'roads/osm/v1/catalog.json',
    new TextEncoder().encode(
      JSON.stringify({
        schema_version: 1,
        datasets: [
          {
            schema_version: 1,
            dataset_id: datasetId,
            mode: 'road_vehicle',
            bounds: [138, 34, 140, 36],
            graph_sha256: graphSha,
            graph_bytes: graphBytes.byteLength,
            source_sha256: 'a'.repeat(64),
            provenance: graph.provenance,
            node_count: Array.isArray(graph.nodes) ? graph.nodes.length : undefined,
            edge_count: Array.isArray(graph.edges) ? graph.edges.length : undefined,
            ...extra,
          },
        ],
      }),
    ),
  );
  return datasetId;
}

const graph = {
  complete_search: true,
  provenance: {
    dataset_id: 'local-fixture-road-graph',
    dataset_version: 'fixture-v1',
    source_uri: 'https://example.invalid/roads/fixture-v1',
    license: 'fixture-only',
    attribution: 'Owner supplied test graph',
  },
  nodes: [
    { id: 'a', coordinate: [139, 35] },
    { id: 'b', coordinate: [139.0005, 35] },
    { id: 'c', coordinate: [139.001, 35] },
  ],
  edges: [
    { id: 'ab', from: 'a', to: 'b', distance_m: 45.5, direction: 'both' },
    { id: 'bc', from: 'b', to: 'c', distance_m: 45.5, direction: 'both' },
  ],
};

describe('owner route recovery jobs', () => {
  it('runs unattended recovery only for a bounded road vehicle window and never replaces prior work', async () => {
    const { sqlite, request, objects } = await fixture();
    try {
      const path = `/api/devices/${device}/route-recovery/jobs`;
      const manual = await request(path, 'owner-token', 'POST', {
        from_ms: 0,
        to_ms: 500000,
        mode: 'road_vehicle',
      });
      expect(manual.status).toBe(200);
      const prior = sqlite.prepare('SELECT id,state FROM route_reconstruction LIMIT 1').get() as {
        id: string;
        state: string;
      };
      const jobsBefore = sqlite.prepare('SELECT count(*) AS n FROM route_recovery_job').get();
      const auto = await request(path, 'owner-token', 'POST', {
        from_ms: 0,
        to_ms: 500000,
        mode: 'road_vehicle',
        automatic: true,
        unattended: true,
      });
      expect(auto.status).toBe(200);
      expect(await auto.json()).toMatchObject({
        job: null,
        gaps: [{ reconstruction_state: 'unresolved' }],
      });
      expect(sqlite.prepare('SELECT id,state FROM route_reconstruction LIMIT 1').get()).toEqual(
        prior,
      );
      expect(sqlite.prepare('SELECT count(*) AS n FROM route_recovery_job').get()).toEqual(
        jobsBefore,
      );
      expect(objects.size).toBe(0); // Prior results are skipped before R2 catalog access.

      expect(
        (
          await request(path, 'owner-token', 'POST', {
            from_ms: 0,
            to_ms: 2 * 86400000,
            mode: 'road_vehicle',
            automatic: true,
            unattended: true,
          })
        ).status,
      ).toBe(422);
      expect(
        (
          await request(path, 'owner-token', 'POST', {
            from_ms: 0,
            to_ms: 500000,
            mode: 'walking',
            automatic: true,
            unattended: true,
          })
        ).status,
      ).toBe(422);
    } finally {
      sqlite.close();
    }
  });

  it('stores a first unattended reconstruction without a manual revision update', async () => {
    const { sqlite, request, objects } = await fixture();
    try {
      seedDataset(objects, {
        ...graph,
        provenance: { ...graph.provenance, dataset_id: 'fixture-osm-v1' },
      });
      objects.set('roads/osm/v2/cells/2780_700.json', objects.get('roads/osm/v1/catalog.json')!);
      objects.delete('roads/osm/v1/catalog.json');
      const result = await request(
        `/api/devices/${device}/route-recovery/jobs`,
        'owner-token',
        'POST',
        {
          from_ms: 0,
          to_ms: 500000,
          mode: 'road_vehicle',
          automatic: true,
          unattended: true,
        },
      );
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({
        job: { reconstruction_count: 1 },
        gaps: [{ reconstruction_state: 'accepted' }],
      });
      expect(sqlite.prepare('SELECT revision FROM route_reconstruction').get()).toMatchObject({
        revision: 1,
      });
    } finally {
      sqlite.close();
    }
  });

  it('loads a v3 packed graph with a range read and fails closed when packed bytes are corrupt', async () => {
    const { sqlite, request, objects } = await fixture();
    try {
      const packedGraph = {
        ...graph,
        provenance: { ...graph.provenance, dataset_id: 'fixture-osm-v3' },
      };
      const raw = new TextEncoder().encode(JSON.stringify(packedGraph));
      const rawSha = createHash('sha256').update(raw).digest('hex');
      const compressed = new Uint8Array(gzipSync(raw));
      const prefix = new Uint8Array([1, 2, 3]);
      const suffix = new Uint8Array([4, 5]);
      const packed = new Uint8Array(prefix.length + compressed.length + suffix.length);
      packed.set(prefix);
      packed.set(compressed, prefix.length);
      packed.set(suffix, prefix.length + compressed.length);
      const packedSha = createHash('sha256').update(packed).digest('hex');
      const packKey = `roads/osm/v3/graphs/${packedSha}.bin`;
      objects.set(packKey, packed);
      const dataset = {
        schema_version: 1,
        dataset_id: 'fixture-osm-v3',
        mode: 'road_vehicle',
        bounds: [138, 34, 140, 36],
        graph_sha256: rawSha,
        graph_pack: {
          sha256: packedSha,
          bytes: packed.length,
          offset: prefix.length,
          length: compressed.length,
        },
        graph_bytes: raw.length,
        source_sha256: 'b'.repeat(64),
        provenance: packedGraph.provenance,
      };
      const catalogRaw = new TextEncoder().encode(
        JSON.stringify({ schema_version: 1, datasets: [dataset] }),
      );
      const catalogCompressed = new Uint8Array(gzipSync(catalogRaw));
      const catalogSha = createHash('sha256').update(catalogCompressed).digest('hex');
      objects.set(`roads/osm/v3/catalogs/${catalogSha}.bin`, catalogCompressed);
      const cell = '5560_1400';
      objects.set(
        'roads/osm/v3/regions/278_70.json',
        new TextEncoder().encode(
          JSON.stringify({
            schema_version: 3,
            cells: {
              [cell]: {
                sha256: catalogSha,
                bytes: catalogCompressed.length,
                offset: 0,
                length: catalogCompressed.length,
                raw_bytes: catalogRaw.length,
                raw_sha256: createHash('sha256').update(catalogRaw).digest('hex'),
              },
            },
          }),
        ),
      );
      const input = { from_ms: 0, to_ms: 500000, mode: 'road_vehicle', automatic: true };
      const success = await (
        await request(`/api/devices/${device}/route-recovery/jobs`, 'owner-token', 'POST', input)
      ).json();
      expect(success.gaps[0].reconstruction_state).toBe('accepted');
      objects.set(
        packKey,
        new Uint8Array([
          ...packed.slice(0, prefix.length),
          ...new Uint8Array(compressed.length).fill(0),
          ...suffix,
        ]),
      );
      sqlite.exec('DELETE FROM route_reconstruction');
      sqlite.exec('DELETE FROM route_recovery_job');
      const corrupt = await (
        await request(`/api/devices/${device}/route-recovery/jobs`, 'owner-token', 'POST', input)
      ).json();
      expect(corrupt.gaps[0].reconstruction_state).toBe('unresolved');
    } finally {
      sqlite.close();
    }
  });

  it('automatically selects a bounded sharded graph across a cell boundary and keeps provenance', async () => {
    const { sqlite, request, objects } = await fixture([138.9999, 35]);
    try {
      const datasetId = seedDataset(objects, {
        ...graph,
        provenance: { ...graph.provenance, dataset_id: 'fixture-osm-v1' },
      });
      // The public 0.05-degree spatial index includes every intersecting rectangle.
      objects.set('roads/osm/v2/cells/2780_700.json', objects.get('roads/osm/v1/catalog.json')!);
      objects.delete('roads/osm/v1/catalog.json');
      const response = await request(
        `/api/devices/${device}/route-recovery/jobs`,
        'owner-token',
        'POST',
        {
          from_ms: 0,
          to_ms: 500000,
          mode: 'road_vehicle',
          automatic: true,
        },
      );
      expect(response.status).toBe(200);
      const result = (await response.json()) as any;
      expect(result.gaps[0].reconstruction_state).toBe('accepted');
      expect(JSON.parse(result.gaps[0].provenance_json)).toMatchObject({
        dataset_id: datasetId,
        source_sha256: 'a'.repeat(64),
      });
      const unavailable = await request(
        `/api/devices/${device}/route-recovery/jobs`,
        'owner-token',
        'POST',
        {
          from_ms: 0,
          to_ms: 500000,
          mode: 'walking',
          automatic: true,
        },
      );
      expect(unavailable.status).toBe(200);
      const missing = (await unavailable.json()) as any;
      expect(missing.gaps[0].reconstruction_state).toBe('unresolved');
      expect(JSON.parse(missing.gaps[0].reconstruction_reason_codes)).toContain(
        'dataset_coverage_incomplete',
      );
    } finally {
      sqlite.close();
    }
  });

  it('loads a private catalog graph by content hash and returns its provenance to the owner', async () => {
    const { sqlite, request, objects } = await fixture();
    try {
      const graph = {
        complete_search: true,
        provenance: {
          dataset_id: 'fixture-osm-v1',
          dataset_version: '2026-12-20',
          source_uri: 'https://download.example.invalid/region.osm.pbf',
          license: 'ODbL-1.0',
          attribution: '© OpenStreetMap contributors',
        },
        nodes: [
          { id: 'a', coordinate: [139, 35] },
          { id: 'b', coordinate: [139.0005, 35] },
          { id: 'c', coordinate: [139.001, 35] },
        ],
        edges: [
          { id: 'ab', from: 'a', to: 'b', distance_m: 45.5, direction: 'both' },
          { id: 'bc', from: 'b', to: 'c', distance_m: 45.5, direction: 'both' },
        ],
      };
      const datasetId = seedDataset(objects, graph);
      const catalogResponse = await request('/api/route-recovery/datasets');
      expect(await catalogResponse.json()).toMatchObject({
        datasets: [{ dataset_id: datasetId, mode: 'road_vehicle', source_sha256: 'a'.repeat(64) }],
      });
      const job = await request(
        `/api/devices/${device}/route-recovery/jobs`,
        'owner-token',
        'POST',
        {
          from_ms: 0,
          to_ms: 500000,
          mode: 'road_vehicle',
          dataset_id: datasetId,
        },
      );
      expect(job.status).toBe(200);
      expect(await job.json()).toMatchObject({
        job: { reconstruction_count: 1, state: 'complete' },
        gaps: [{ reconstruction_state: 'accepted' }],
      });
      const provenance = sqlite
        .prepare('SELECT provenance_json,graph_version FROM route_reconstruction')
        .get() as { provenance_json: string; graph_version: string };
      expect(provenance.graph_version).toMatch(/^2026-12-20:/);
      expect(JSON.parse(provenance.provenance_json)).toMatchObject({
        dataset_id: datasetId,
        graph_sha256: expect.any(String),
        source_sha256: 'a'.repeat(64),
      });
    } finally {
      sqlite.close();
    }
  });

  it('enforces stored OSM no-turn restrictions and fails closed for incomplete coverage', async () => {
    const { sqlite, request, objects } = await fixture();
    try {
      const graph = {
        complete_search: true,
        provenance: {
          dataset_id: 'fixture-osm-v1',
          dataset_version: 'fixture-v1',
          source_uri: 'https://download.example.invalid/region.osm.pbf',
          license: 'ODbL-1.0',
          attribution: '© OpenStreetMap contributors',
        },
        nodes: [
          { id: 'a', coordinate: [139, 35] },
          { id: 'b', coordinate: [139.0005, 35] },
          { id: 'c', coordinate: [139.001, 35] },
        ],
        edges: [
          { id: 'ab', from: 'a', to: 'b', distance_m: 45.5, direction: 'forward' },
          { id: 'bc', from: 'b', to: 'c', distance_m: 45.5, direction: 'forward' },
        ],
        turn_restrictions: [{ via_node: 'b', from_edges: ['ab'], to_edges: ['bc'], kind: 'no' }],
      };
      const datasetId = seedDataset(objects, graph);
      const result = await request(
        `/api/devices/${device}/route-recovery/jobs`,
        'owner-token',
        'POST',
        {
          from_ms: 0,
          to_ms: 500000,
          mode: 'road_vehicle',
          dataset_id: datasetId,
        },
      );
      expect(await result.json()).toMatchObject({
        gaps: [
          { reconstruction_state: 'unresolved', reconstruction_reason_codes: '["no_candidates"]' },
        ],
      });
      const rawCatalog = JSON.parse(
        new TextDecoder().decode(objects.get('roads/osm/v1/catalog.json')!),
      );
      rawCatalog.datasets[0].bounds = [139, 34.99, 139.02, 35.02];
      objects.set(
        'roads/osm/v1/catalog.json',
        new TextEncoder().encode(JSON.stringify(rawCatalog)),
      );
      const outside = {
        from_ms: 0,
        to_ms: 500000,
        mode: 'road_vehicle',
        dataset_id: datasetId,
      };
      const outsideResult = await request(
        `/api/devices/${device}/route-recovery/jobs`,
        'owner-token',
        'POST',
        outside,
      );
      expect(await outsideResult.json()).toMatchObject({
        gaps: [
          {
            reconstruction_state: 'unresolved',
            reconstruction_reason_codes: '["dataset_coverage_incomplete"]',
          },
        ],
      });
    } finally {
      sqlite.close();
    }
  });

  it('detects explicit same-boot GNSS failures and keeps them unresolved until an owner graph is supplied', async () => {
    const { sqlite, request } = await fixture();
    try {
      const path = `/api/devices/${device}/route-recovery/jobs`;
      const input = { from_ms: 0, to_ms: 500000, mode: 'road_vehicle' };
      const unresolved = await request(path, 'owner-token', 'POST', input);
      expect(unresolved.status).toBe(200);
      const first = await unresolved.json();
      expect(first.job).toMatchObject({
        state: 'unresolved',
        gap_count: 1,
        reconstruction_count: 1,
      });
      expect(first.gaps[0]).toMatchObject({
        state: 'closed',
        quality: 'verified_failed_gnss',
        reconstruction_state: 'unresolved',
        reconstruction_reason_codes: '["provider_unavailable"]',
        estimated_distance_m: null,
      });

      const recovered = await request(path, 'owner-token', 'POST', { ...input, graph });
      expect(recovered.status).toBe(200);
      const result = await recovered.json();
      expect(result.gaps[0]).toMatchObject({
        reconstruction_state: 'accepted',
        reconstruction_method: 'map_inferred',
        estimated_distance_m: expect.any(Number),
        geometry_json: expect.any(String),
      });
      expect(result.estimated_distance_included).toBe(false);
      expect(JSON.parse(result.gaps[0].geometry_json).coordinates).toHaveLength(3);
      const repeat = await (await request(path, 'owner-token', 'POST', { ...input, graph })).json();
      expect(repeat.job.id).toBe(result.job.id);
      expect(sqlite.prepare('SELECT count(*) AS n FROM route_reconstruction').get()).toMatchObject({
        n: 2,
      });

      const listed = await (
        await request(`/api/devices/${device}/route-recovery/gaps?from=0&to=500000`)
      ).json();
      expect(listed.gaps).toHaveLength(1);
      expect(listed.gaps[0].reconstruction_state).toBe('accepted');
      expect(sqlite.prepare('SELECT count(*) AS n FROM telemetry_records').get()).toMatchObject({
        n: 3,
      });
    } finally {
      sqlite.close();
    }
  });

  it('rejects cross-owner reads and requires graph provenance', async () => {
    const { sqlite, request } = await fixture();
    try {
      expect(
        (await request(`/api/devices/${otherDevice}/route-recovery/gaps?from=0&to=500000`)).status,
      ).toBe(404);
      const { provenance: _provenance, ...unattributedGraph } = graph;
      const response = await request(
        `/api/devices/${device}/route-recovery/jobs`,
        'owner-token',
        'POST',
        { from_ms: 0, to_ms: 500000, mode: 'walking', graph: unattributedGraph },
      );
      expect(response.status).toBe(422);
    } finally {
      sqlite.close();
    }
  });

  it('keeps near-equal local graph paths ambiguous instead of choosing one', async () => {
    const { sqlite, request } = await fixture();
    try {
      const ambiguousGraph = {
        ...graph,
        edges: [
          ...graph.edges,
          { id: 'ac', from: 'a', to: 'c', distance_m: 91, direction: 'both' },
        ],
      };
      const response = await request(
        `/api/devices/${device}/route-recovery/jobs`,
        'owner-token',
        'POST',
        { from_ms: 0, to_ms: 500000, mode: 'road_vehicle', graph: ambiguousGraph },
      );
      const result = await response.json();
      expect(result.gaps[0]).toMatchObject({
        reconstruction_state: 'ambiguous',
        reconstruction_reason_codes: '["multiple_plausible_candidates"]',
        geometry_json: null,
      });
    } finally {
      sqlite.close();
    }
  });

  it('closes an open same-boot gap when a later anchor arrives', async () => {
    const { sqlite, request } = await fixture();
    try {
      sqlite.prepare("DELETE FROM telemetry_records WHERE record_id='after'").run();
      const path = `/api/devices/${device}/route-recovery/jobs`;
      const input = { from_ms: 0, to_ms: 500000, mode: 'road_vehicle' };
      const first = await (await request(path, 'owner-token', 'POST', input)).json();
      expect(first.gaps).toHaveLength(1);
      expect(first.gaps[0]).toMatchObject({ state: 'open', anchor_after_id: null });

      const time = 300000;
      sqlite
        .prepare(
          'INSERT INTO telemetry_records(device_id,record_id,kind,observed_at_ms,received_at_ms,boot_id,monotonic_ms,time_quality,digest,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          device,
          'after',
          'location',
          time,
          time,
          'boot-1',
          time,
          'gnss',
          'after',
          JSON.stringify({
            id: 'after',
            kind: 'location',
            observed_at_ms: time,
            boot_id: 'boot-1',
            monotonic_ms: time,
            time_quality: 'gnss',
            data: { method: 'gnss', status: 'ok', accuracy_m: 5, lon: 139.001, lat: 35 },
          }),
        );
      const second = await (await request(path, 'owner-token', 'POST', { ...input, graph })).json();
      expect(second.gaps).toHaveLength(1);
      expect(second.gaps[0]).toMatchObject({ state: 'closed', anchor_after_id: 'after' });
      expect(sqlite.prepare('SELECT count(*) AS n FROM route_gap').get()).toMatchObject({ n: 1 });
    } finally {
      sqlite.close();
    }
  });

  it('does not join anchors across boots or infer a gap without failed GNSS telemetry', async () => {
    const { sqlite, request } = await fixture();
    try {
      sqlite.prepare("UPDATE telemetry_records SET boot_id='boot-2' WHERE record_id='after'").run();
      const response = await request(
        `/api/devices/${device}/route-recovery/jobs`,
        'owner-token',
        'POST',
        { from_ms: 0, to_ms: 500000, mode: 'road_vehicle', graph },
      );
      const result = await response.json();
      expect(result.gaps).toHaveLength(1);
      expect(result.gaps[0]).toMatchObject({ state: 'open', anchor_after_id: null });
      sqlite.exec('DELETE FROM route_gap');
      sqlite.exec("DELETE FROM telemetry_records WHERE record_id='fail'");
      const noFailure = await request(
        `/api/devices/${device}/route-recovery/jobs`,
        'owner-token',
        'POST',
        { from_ms: 0, to_ms: 500000, mode: 'road_vehicle' },
      );
      expect((await noFailure.json()).gaps).toHaveLength(0);
    } finally {
      sqlite.close();
    }
  });
});
