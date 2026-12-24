import { Hono } from 'hono';
import { z } from 'zod';
import {
  evaluateRouteGap,
  ROUTE_LIMITS,
  type RouteAnchor,
  type RouteCandidate,
} from './route-recovery';
import { digest } from './digest';
import {
  getPackedCatalog,
  getPackedGraph,
  packedCellKey,
  packedGraphSchema,
  type PackedRegionCache,
} from './osm-packed';

type Bindings = { DB: D1Database; EXPORTS?: R2Bucket };
type Variables = { ownerId: string };
type Context = import('hono').Context<{ Bindings: Bindings; Variables: Variables }>;
const routes = new Hono<{ Bindings: Bindings; Variables: Variables }>();
const day = 86400000;
const DATASET_CATALOG_KEY = 'roads/osm/v1/catalog.json';
const MAX_CATALOG_BYTES = 256 * 1024;
const MAX_GRAPH_BYTES = 2 * 1024 * 1024;
const MAX_AUTO_CELLS = 8;
// V3 uses four times as many cells per degree-square as the v2 index.
const MAX_PACKED_CELLS = MAX_AUTO_CELLS * 4;
const MAX_AUTO_GRAPHS = 8;
// Twenty cells per degree. Catalogues are public geometry stored privately in R2.
const autoCellKey = ([lon, lat]: [number, number]) =>
  `roads/osm/v2/cells/${Math.floor(lon * 20)}_${Math.floor(lat * 20)}.json`;
const datasetId = /^[a-z0-9][a-z0-9._-]{0,119}$/;
const sha256Hex = /^[a-f0-9]{64}$/;
const bad = (c: Context, status: 400 | 404 | 409 | 413 | 422 | 503, code: string) =>
  c.json({ code, message: code, request_id: crypto.randomUUID() }, status);

const graphSchema = z
  .strictObject({
    complete_search: z.boolean(),
    provenance: z.strictObject({
      dataset_id: z.string().min(1).max(120),
      dataset_version: z.string().min(1).max(120),
      source_uri: z
        .string()
        .url()
        .max(2048)
        .refine((value) => new URL(value).protocol === 'https:'),
      license: z.string().min(1).max(200),
      attribution: z.string().min(1).max(500),
    }),
    nodes: z
      .array(
        z.strictObject({
          id: z.string().min(1).max(128),
          coordinate: z.tuple([
            z.number().finite().min(-180).max(180),
            z.number().finite().min(-90).max(90),
          ]),
        }),
      )
      .min(2)
      .max(2000),
    edges: z
      .array(
        z.strictObject({
          id: z.string().min(1).max(128),
          from: z.string().min(1).max(128),
          to: z.string().min(1).max(128),
          distance_m: z.number().finite().positive().max(100000),
          direction: z.enum(['forward', 'both']),
        }),
      )
      .min(1)
      .max(5000),
    turn_restrictions: z
      .array(
        z.strictObject({
          via_node: z.string().min(1).max(128),
          from_edges: z.array(z.string().min(1).max(128)).min(1).max(32),
          to_edges: z.array(z.string().min(1).max(128)).min(1).max(32),
          kind: z.enum(['no', 'only']),
        }),
      )
      .max(10000)
      .optional(),
  })
  .superRefine((graph, context) => {
    const nodeIds = new Set<string>();
    for (const [index, node] of graph.nodes.entries()) {
      if (nodeIds.has(node.id))
        context.addIssue({
          code: 'custom',
          path: ['nodes', index, 'id'],
          message: 'duplicate node',
        });
      nodeIds.add(node.id);
    }
    const edgeIds = new Set<string>();
    const edgesById = new Map<string, Edge>();
    for (const [index, edge] of graph.edges.entries()) {
      if (edgeIds.has(edge.id) || !nodeIds.has(edge.from) || !nodeIds.has(edge.to))
        context.addIssue({ code: 'custom', path: ['edges', index], message: 'invalid graph edge' });
      edgeIds.add(edge.id);
      edgesById.set(edge.id, edge);
    }
    for (const [index, restriction] of (graph.turn_restrictions ?? []).entries()) {
      if (!nodeIds.has(restriction.via_node))
        context.addIssue({
          code: 'custom',
          path: ['turn_restrictions', index, 'via_node'],
          message: 'unknown via node',
        });
      if (
        restriction.from_edges.some((id) => !edgeIds.has(id)) ||
        restriction.to_edges.some((id) => !edgeIds.has(id))
      )
        context.addIssue({
          code: 'custom',
          path: ['turn_restrictions', index],
          message: 'unknown restriction edge',
        });
      for (const id of restriction.from_edges) {
        const edge = edgesById.get(id);
        if (edge && (edge.direction !== 'forward' || edge.to !== restriction.via_node))
          context.addIssue({
            code: 'custom',
            path: ['turn_restrictions', index],
            message: 'restriction needs a directed incoming edge',
          });
      }
      for (const id of restriction.to_edges) {
        const edge = edgesById.get(id);
        if (edge && (edge.direction !== 'forward' || edge.from !== restriction.via_node))
          context.addIssue({
            code: 'custom',
            path: ['turn_restrictions', index],
            message: 'restriction needs a directed outgoing edge',
          });
      }
    }
  });

const provenanceSchema = z.strictObject({
  dataset_id: z.string().regex(datasetId),
  dataset_version: z.string().min(1).max(120),
  source_uri: z
    .string()
    .url()
    .max(2048)
    .refine((value) => new URL(value).protocol === 'https:'),
  license: z.string().min(1).max(200),
  attribution: z.string().min(1).max(500),
});
const datasetSchema = z.strictObject({
  schema_version: z.literal(1),
  dataset_id: z.string().regex(datasetId),
  mode: z.enum(['road_vehicle', 'walking']),
  bounds: z.tuple([
    z.number().finite().min(-180).max(180),
    z.number().finite().min(-90).max(90),
    z.number().finite().min(-180).max(180),
    z.number().finite().min(-90).max(90),
  ]),
  graph_sha256: z.string().regex(sha256Hex),
  graph_pack: packedGraphSchema.optional(),
  graph_bytes: z.number().int().positive().max(MAX_GRAPH_BYTES),
  source_sha256: z.string().regex(sha256Hex),
  provenance: provenanceSchema,
  incomplete_reasons: z.array(z.string().min(1).max(80)).max(64).optional(),
  node_count: z.number().int().nonnegative().max(2000).optional(),
  edge_count: z.number().int().nonnegative().max(5000).optional(),
});
type RoadDataset = z.infer<typeof datasetSchema>;
const catalogSchema = z.strictObject({
  schema_version: z.literal(1),
  datasets: z.array(datasetSchema).max(256),
});

async function readR2Bytes(
  object: R2ObjectBody | null,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (!object || object.size > maxBytes || !object.body) return null;
  const reader = object.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (length !== object.size) return null;
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function loadDatasetCatalog(c: Context, key = DATASET_CATALOG_KEY) {
  if (!c.env.EXPORTS) return null;
  try {
    const object = await c.env.EXPORTS.get(key);
    const bytes = await readR2Bytes(object, MAX_CATALOG_BYTES);
    if (!bytes) return null;
    return validateCatalog(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } catch {
    return null;
  }
}

function validateCatalog(value: unknown) {
  const parsed = catalogSchema.safeParse(value);
  if (!parsed.success) return null;
  const ids = new Set<string>();
  if (
    parsed.data.datasets.some((entry) => {
      if (ids.has(entry.dataset_id) || entry.provenance.dataset_id !== entry.dataset_id)
        return true;
      const [minLon, minLat, maxLon, maxLat] = entry.bounds;
      if (minLon >= maxLon || minLat >= maxLat) return true;
      ids.add(entry.dataset_id);
      return false;
    })
  )
    return null;
  return parsed.data.datasets;
}

const graphObjectKey = (id: string, sha: string) => `roads/osm/v1/${id}/${sha}.json`;

async function loadRoadGraph(c: Context, manifest: RoadDataset) {
  if (!c.env.EXPORTS) return null;
  try {
    const bytes = manifest.graph_pack
      ? await getPackedGraph(
          c.env.EXPORTS,
          manifest.graph_pack,
          manifest.graph_bytes,
          manifest.graph_sha256,
        )
      : await readR2Bytes(
          await c.env.EXPORTS.get(graphObjectKey(manifest.dataset_id, manifest.graph_sha256)),
          MAX_GRAPH_BYTES,
        );
    if (
      !bytes ||
      bytes.byteLength !== manifest.graph_bytes ||
      (await digestBytes(bytes)) !== manifest.graph_sha256
    )
      return null;
    const graph = graphSchema.safeParse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
    );
    if (
      !graph.success ||
      graph.data.provenance.dataset_id !== manifest.dataset_id ||
      graph.data.provenance.dataset_version !== manifest.provenance.dataset_version ||
      graph.data.provenance.source_uri !== manifest.provenance.source_uri ||
      graph.data.provenance.license !== manifest.provenance.license ||
      graph.data.provenance.attribution !== manifest.provenance.attribution ||
      (manifest.node_count !== undefined && graph.data.nodes.length !== manifest.node_count) ||
      (manifest.edge_count !== undefined && graph.data.edges.length !== manifest.edge_count) ||
      graph.data.nodes.some(
        ({ coordinate: [lon, lat] }) =>
          lon < manifest.bounds[0] ||
          lat < manifest.bounds[1] ||
          lon > manifest.bounds[2] ||
          lat > manifest.bounds[3],
      )
    )
      return null;
    return graph.data;
  } catch {
    return null;
  }
}

async function digestBytes(bytes: Uint8Array) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}
const jobSchema = z
  .strictObject({
    from_ms: z.number().int().nonnegative(),
    to_ms: z.number().int().positive(),
    mode: z.enum(['road_vehicle', 'walking', 'rail', 'ferry', 'unknown']),
    graph: graphSchema.optional(),
    dataset_id: z.string().regex(datasetId).optional(),
    automatic: z.boolean().optional(),
    unattended: z.boolean().optional(),
  })
  .superRefine((input, context) => {
    if (
      Number(Boolean(input.graph)) +
        Number(Boolean(input.dataset_id)) +
        Number(Boolean(input.automatic)) >
      1
    )
      context.addIssue({
        code: 'custom',
        path: ['dataset_id'],
        message: 'choose a single graph source',
      });
    if (
      input.unattended &&
      (!input.automatic || input.mode !== 'road_vehicle' || input.graph || input.dataset_id)
    )
      context.addIssue({
        code: 'custom',
        path: ['unattended'],
        message: 'unattended recovery requires automatic road_vehicle mode',
      });
  });

type Graph = z.infer<typeof graphSchema>;
type Node = Graph['nodes'][number];
type Edge = Graph['edges'][number];
type StoredRecord = {
  record_id: string;
  observed_at_ms: number;
  boot_id: string;
  time_quality: RouteAnchor['timeQuality'];
  payload_json: string;
};
const dist = (a: [number, number], b: [number, number]) => {
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLon = (b[0] - a[0]) * rad;
  const x =
    Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(Math.max(0, 1 - x)));
};

function nodeMap(graph: Graph) {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const adjacency = new Map<string, Array<{ edge: Edge; next: string }>>();
  for (const edge of graph.edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to) || edge.from === edge.to) continue;
    adjacency.set(edge.from, [...(adjacency.get(edge.from) ?? []), { edge, next: edge.to }]);
    if (edge.direction === 'both')
      adjacency.set(edge.to, [...(adjacency.get(edge.to) ?? []), { edge, next: edge.from }]);
  }
  for (const entries of adjacency.values())
    entries.sort((a, b) => a.edge.id.localeCompare(b.edge.id));
  return { nodes, adjacency };
}

function localCandidates(graph: Graph, before: RouteAnchor, after: RouteAnchor, mode: string) {
  const { nodes, adjacency } = nodeMap(graph);
  const nearest = (anchor: RouteAnchor) => {
    const available: { node: Node; distance: number }[] = [];
    for (const node of nodes.values()) {
      const distance = dist(anchor.coordinate, node.coordinate);
      if (distance <= ROUTE_LIMITS.maxEndpointDistanceM) available.push({ node, distance });
    }
    available.sort((a, b) => a.distance - b.distance || a.node.id.localeCompare(b.node.id));
    const [result, other] = available;
    return result && (!other || other.distance - result.distance > anchor.accuracyM)
      ? result
      : undefined;
  };
  const start = nearest(before);
  const end = nearest(after);
  if (!start || !end) return { candidates: [], searchComplete: false };

  const paths: Array<{ nodes: string[]; edges: Edge[]; distance: number }> = [];
  const visited = new Set([start.node.id]);
  const nodePath = [start.node.id];
  const edgePath: Edge[] = [];
  let explored = 0;
  let exhausted = true;
  const walk = (at: string, length: number) => {
    if (
      explored >= 100_000 ||
      paths.length > ROUTE_LIMITS.maxCandidates ||
      nodePath.length > ROUTE_LIMITS.maxVertices
    ) {
      exhausted = false;
      return;
    }
    explored++;
    if (at === end.node.id) {
      if (nodePath.length <= ROUTE_LIMITS.maxVertices) {
        paths.push({ nodes: [...nodePath], edges: [...edgePath], distance: length });
      } else exhausted = false;
      return;
    }
    for (const next of adjacency.get(at) ?? []) {
      if (visited.has(next.next)) continue;
      const incoming = edgePath.at(-1)?.id;
      if (
        incoming &&
        (graph.turn_restrictions ?? []).some((restriction) => {
          if (restriction.via_node !== at || !restriction.from_edges.includes(incoming))
            return false;
          return restriction.kind === 'no'
            ? restriction.to_edges.includes(next.edge.id)
            : !restriction.to_edges.includes(next.edge.id);
        })
      )
        continue;
      visited.add(next.next);
      nodePath.push(next.next);
      edgePath.push(next.edge);
      walk(next.next, length + next.edge.distance_m);
      edgePath.pop();
      nodePath.pop();
      visited.delete(next.next);
      if (!exhausted) return;
    }
  };
  walk(start.node.id, 0);
  const targetSpeed = mode === 'walking' ? 1.4 : 8;
  const candidates: RouteCandidate[] = paths
    .slice(0, ROUTE_LIMITS.maxCandidates + 1)
    .map((path, i) => {
      const coordinates: [number, number][] = [
        before.coordinate,
        start.node.coordinate,
        ...path.nodes.slice(1, -1).map((id) => nodes.get(id)!.coordinate),
        end.node.coordinate,
        after.coordinate,
      ];
      const compact = coordinates.filter(
        (coordinate, index) => index === 0 || dist(coordinates[index - 1]!, coordinate) > 0.25,
      );
      const distanceM = start.distance + path.distance + end.distance;
      const elapsedS = (after.observedAtMs! - before.observedAtMs!) / 1000;
      const speed = distanceM / elapsedS;
      return {
        id: `local-path-${i + 1}`,
        geometry: { type: 'LineString', coordinates: compact },
        distanceM,
        score: Number.isFinite(speed) && speed > 0 ? Math.abs(Math.log(speed / targetSpeed)) : 1000,
      };
    });
  return { candidates, searchComplete: graph.complete_search && exhausted };
}

function asAnchor(record: StoredRecord, data: any): RouteAnchor | null {
  if (
    data?.method !== 'gnss' ||
    data?.status !== 'ok' ||
    typeof data?.lat !== 'number' ||
    typeof data?.lon !== 'number' ||
    typeof data?.accuracy_m !== 'number'
  )
    return null;
  return {
    deviceId: '',
    bootId: record.boot_id,
    recordId: record.record_id,
    observedAtMs: record.observed_at_ms,
    timeQuality: record.time_quality,
    method: data.method,
    status: data.status,
    accuracyM: data.accuracy_m,
    coordinate: [data.lon, data.lat],
  };
}

function anchorCovered(anchor: RouteAnchor, bounds: RoadDataset['bounds']) {
  const [minLon, minLat, maxLon, maxLat] = bounds;
  const latMargin = anchor.accuracyM / 111_320;
  const lonMargin =
    anchor.accuracyM / Math.max(1000, 111_320 * Math.cos((anchor.coordinate[1] * Math.PI) / 180));
  const [lon, lat] = anchor.coordinate;
  return (
    lon - lonMargin >= minLon &&
    lon + lonMargin <= maxLon &&
    lat - latMargin >= minLat &&
    lat + latMargin <= maxLat
  );
}

/** If a plausible competing path could leave the imported rectangle, its
 * absence from the bounded graph is not evidence of route uniqueness. */
function boundaryCanCompete(
  before: RouteAnchor,
  after: RouteAnchor,
  bounds: RoadDataset['bounds'],
  candidate: RouteCandidate,
  mode: string,
) {
  const [west, south, east, north] = bounds;
  const lonMeters =
    110_000 * Math.cos((Math.max(Math.abs(south), Math.abs(north)) * Math.PI) / 180);
  const edgeDistance = (anchor: RouteAnchor) => {
    const [lon, lat] = anchor.coordinate;
    return Math.max(
      0,
      Math.min(
        (lon - west) * lonMeters,
        (east - lon) * lonMeters,
        (lat - south) * 110_000,
        (north - lat) * 110_000,
      ) - anchor.accuracyM,
    );
  };
  const outsideLowerBound = edgeDistance(before) + edgeDistance(after);
  const elapsedSeconds = (after.observedAtMs! - before.observedAtMs!) / 1000;
  const targetSpeed = mode === 'walking' ? 1.4 : 8;
  const comparableDistance =
    elapsedSeconds *
    Math.min(
      ROUTE_LIMITS.maxSpeedMps,
      targetSpeed * Math.exp(candidate.score + ROUTE_LIMITS.minScoreMargin),
    );
  return outsideLowerBound <= comparableDistance;
}

async function getGaps(c: Context, deviceId: string, from: number, to: number) {
  return c.env.DB.prepare(
    `SELECT g.*,r.id AS reconstruction_id,r.state AS reconstruction_state,
      r.reason_codes AS reconstruction_reason_codes,r.geometry_json,r.estimated_distance_m,
      r.mean_speed_mps,r.uncertainty_m,r.method AS reconstruction_method,
      r.algorithm_version,r.graph_version,r.provenance_json,r.created_at_ms AS reconstructed_at_ms
     FROM route_gap g LEFT JOIN route_reconstruction r ON r.id=(
       SELECT id FROM route_reconstruction WHERE gap_id=g.id ORDER BY revision DESC LIMIT 1
     ) WHERE g.device_id=? AND g.owner_id=? AND g.start_ms<? AND (g.end_ms IS NULL OR g.end_ms>=?)
     ORDER BY g.start_ms,g.id LIMIT 1000`,
  )
    .bind(deviceId, c.get('ownerId'), to, from)
    .all<Record<string, any>>();
}

routes.get('/api/route-recovery/datasets', async (c) => {
  const datasets = await loadDatasetCatalog(c);
  if (!datasets) return bad(c, 503, 'dataset_catalog_unavailable');
  return c.json({ datasets });
});

routes.get('/api/devices/:id/route-recovery/gaps', async (c) => {
  const id = c.req.param('id');
  const owned = await c.env.DB.prepare(
    'SELECT id FROM devices WHERE id=? AND owner_id=? AND revoked_at_ms IS NULL',
  )
    .bind(id, c.get('ownerId'))
    .first();
  if (!owned) return bad(c, 404, 'device_not_found');
  const from = Number(c.req.query('from'));
  const to = Number(c.req.query('to'));
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    to <= from ||
    to - from > 31 * day
  )
    return bad(c, 422, 'invalid_range');
  const result = await getGaps(c, id, from, to);
  return c.json({ gaps: result.results, truncated: result.results.length === 1000 });
});

routes.post('/api/devices/:id/route-recovery/jobs', async (c) => {
  const id = c.req.param('id');
  const owned = await c.env.DB.prepare(
    'SELECT id FROM devices WHERE id=? AND owner_id=? AND revoked_at_ms IS NULL',
  )
    .bind(id, c.get('ownerId'))
    .first();
  if (!owned) return bad(c, 404, 'device_not_found');
  const raw = await c.req.text();
  if (new TextEncoder().encode(raw).byteLength > 512 * 1024) return bad(c, 413, 'graph_too_large');
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return bad(c, 422, 'invalid_json');
  }
  const parsed = jobSchema.safeParse(body);
  if (!parsed.success) return bad(c, 422, 'invalid_route_recovery_job');
  const input = parsed.data;
  if (
    input.to_ms <= input.from_ms ||
    input.to_ms - input.from_ms > 31 * day ||
    (input.unattended && input.to_ms - input.from_ms > day) ||
    input.to_ms > Date.now() + day
  )
    return bad(c, 422, 'invalid_range');
  let jobGraph = input.graph;
  let jobDataset: RoadDataset | null = null;
  if (input.dataset_id) {
    const datasets = await loadDatasetCatalog(c);
    if (!datasets) return bad(c, 503, 'dataset_catalog_unavailable');
    jobDataset = datasets.find((item) => item.dataset_id === input.dataset_id) ?? null;
    if (!jobDataset) return bad(c, 404, 'dataset_not_found');
    if (jobDataset.mode !== input.mode) return bad(c, 422, 'dataset_mode_mismatch');
    jobGraph = (await loadRoadGraph(c, jobDataset)) ?? undefined;
    if (!jobGraph) return bad(c, 503, 'dataset_graph_unavailable');
  }
  const rows = await c.env.DB.prepare(
    "SELECT record_id,observed_at_ms,boot_id,time_quality,payload_json FROM telemetry_records WHERE device_id=? AND kind='location' AND observed_at_ms>=? AND observed_at_ms<? ORDER BY observed_at_ms,record_id LIMIT 10001",
  )
    .bind(id, input.from_ms, input.to_ms)
    .all<StoredRecord>();
  if (rows.results.length > 10000) return bad(c, 422, 'scan_limit_exceeded');
  const records = rows.results.map((record) => ({
    record,
    data: JSON.parse(record.payload_json)?.data,
  }));
  const fingerprint = await digest(
    JSON.stringify({
      id,
      from: input.from_ms,
      to: input.to_ms,
      mode: input.mode,
      ...(input.automatic ? { automatic: true } : {}),
      ...(input.unattended ? { unattended: true } : {}),
      graph: jobDataset
        ? {
            graph_sha256: jobDataset.graph_sha256,
            source_sha256: jobDataset.source_sha256,
            bounds: jobDataset.bounds,
            incomplete_reasons: jobDataset.incomplete_reasons ?? [],
          }
        : jobGraph
          ? await digest(JSON.stringify(jobGraph))
          : null,
      ids: rows.results.map((row) => row.record_id),
    }),
  );
  const jobGraphFingerprint =
    jobDataset?.graph_sha256 ?? (jobGraph ? await digest(JSON.stringify(jobGraph)) : 'none');

  const now = Date.now();
  const failed = records.filter(
    ({ data }) => data?.method === 'gnss' && ['no_fix', 'timeout', 'error'].includes(data?.status),
  );
  const anchors = records
    .map(({ record, data }) => ({ record, anchor: asAnchor(record, data) }))
    .filter((item): item is { record: StoredRecord; anchor: RouteAnchor } => item.anchor !== null);
  const groups = new Map<string, { before: RouteAnchor; after?: RouteAnchor; failed: string[] }>();
  let withoutAnchor = 0;
  for (const failure of failed) {
    const before = anchors
      .filter(
        (item) =>
          item.record.boot_id === failure.record.boot_id &&
          item.record.observed_at_ms < failure.record.observed_at_ms,
      )
      .at(-1)?.anchor;
    const after = anchors.find(
      (item) =>
        item.record.boot_id === failure.record.boot_id &&
        item.record.observed_at_ms > failure.record.observed_at_ms,
    )?.anchor;
    if (!before) {
      withoutAnchor++;
      continue;
    }
    const key = `${before.recordId}:${after?.recordId ?? 'open'}`;
    const group = groups.get(key) ?? { before, after, failed: [] };
    group.failed.push(failure.record.record_id);
    groups.set(key, group);
  }
  const gapIds: string[] = [];
  for (const group of groups.values()) {
    if (input.unattended && !group.after) continue;
    const end = group.after?.observedAtMs ?? null;
    const previousOpen = group.after
      ? await c.env.DB.prepare(
          "SELECT id FROM route_gap WHERE owner_id=? AND device_id=? AND anchor_before_id=? AND anchor_after_id IS NULL AND state='open' AND cause_hint LIKE 'explicit_gnss_failure:%' ORDER BY created_at_ms DESC LIMIT 1",
        )
          .bind(c.get('ownerId'), id, group.before.recordId)
          .first<{ id: string }>()
      : null;
    const gapId =
      previousOpen?.id ??
      `routegap-${(await digest(`${id}:${group.before.recordId}:${group.after?.recordId ?? group.failed.join(',')}`)).slice(0, 40)}`;
    if (previousOpen && group.after) {
      await c.env.DB.prepare(
        "UPDATE route_gap SET anchor_after_id=?,end_ms=?,duration_ms=?,state='closed' WHERE id=? AND owner_id=? AND device_id=? AND state='open' AND anchor_after_id IS NULL",
      )
        .bind(
          group.after.recordId,
          end,
          end! - group.before.observedAtMs!,
          gapId,
          c.get('ownerId'),
          id,
        )
        .run();
    } else {
      await c.env.DB.prepare(
        `INSERT OR IGNORE INTO route_gap(id,owner_id,device_id,anchor_before_id,anchor_after_id,start_ms,end_ms,duration_ms,cause_hint,expected_fix_interval_ms,state,quality,created_at_ms)
         VALUES(?,?,?,?,?,?,?,?,?,NULL,?,?,?)`,
      )
        .bind(
          gapId,
          c.get('ownerId'),
          id,
          group.before.recordId,
          group.after?.recordId ?? null,
          group.before.observedAtMs,
          end,
          end === null ? null : end - group.before.observedAtMs!,
          `explicit_gnss_failure:${group.failed.length}`,
          end === null ? 'open' : 'closed',
          'verified_failed_gnss',
          now,
        )
        .run();
    }
    gapIds.push(gapId);
  }
  const reasonCodes = failed.length ? [] : ['no_failed_gnss_records'];
  if (withoutAnchor) reasonCodes.push('failed_gnss_without_prior_anchor');
  const autoCells = new Map<string, RoadDataset[]>();
  const oldCells = new Map<string, RoadDataset[]>();
  const packedRegions: PackedRegionCache = new Map();
  const autoGraphs = new Map<string, Graph | null>();
  let legacyDatasets: RoadDataset[] | null =
    input.automatic && !input.unattended ? ((await loadDatasetCatalog(c)) ?? []) : null;
  const autoFingerprints: string[] = [];
  let reconstructionCount = 0;
  let acceptedCount = 0;
  let eligibleCount = 0;
  for (const gapId of gapIds) {
    const gap = await c.env.DB.prepare(
      'SELECT * FROM route_gap WHERE id=? AND device_id=? AND owner_id=?',
    )
      .bind(gapId, id, c.get('ownerId'))
      .first<Record<string, any>>();
    if (!gap || !gap.anchor_after_id) continue;
    if (input.unattended) {
      // Never replace manual or earlier automatic work in the background. Do
      // this check before any regional catalogue or graph reads.
      const prior = await c.env.DB.prepare(
        'SELECT id,state FROM route_reconstruction WHERE gap_id=? ORDER BY revision DESC LIMIT 1',
      )
        .bind(gapId)
        .first<{ id: string; state: string }>();
      if (prior) {
        reconstructionCount++;
        if (prior.state === 'accepted') acceptedCount++;
        continue;
      }
    }
    eligibleCount++;
    const [beforeRow, afterRow] = await Promise.all([
      c.env.DB.prepare('SELECT * FROM telemetry_records WHERE device_id=? AND record_id=?')
        .bind(id, gap.anchor_before_id)
        .first<StoredRecord>(),
      c.env.DB.prepare('SELECT * FROM telemetry_records WHERE device_id=? AND record_id=?')
        .bind(id, gap.anchor_after_id)
        .first<StoredRecord>(),
    ]);
    if (!beforeRow || !afterRow) continue;
    const before = asAnchor(beforeRow, JSON.parse(beforeRow.payload_json)?.data);
    const after = asAnchor(afterRow, JSON.parse(afterRow.payload_json)?.data);
    if (!before || !after) continue;
    before.deviceId = id;
    after.deviceId = id;
    let graph = jobGraph;
    let selectedDataset = jobDataset;
    let graphFingerprint = jobGraphFingerprint;
    let autoReason: string | null = null;
    if (input.automatic && (input.mode === 'road_vehicle' || input.mode === 'walking')) {
      // For unattended work, defer the global v1 catalog read until after the
      // prior-reconstruction check above. This retains legacy self-hosted data.
      if (legacyDatasets === null) legacyDatasets = (await loadDatasetCatalog(c)) ?? [];
      const cells: RoadDataset[] = [];
      let cellLimitReached = false;
      for (const coordinate of [before.coordinate, after.coordinate]) {
        const key = packedCellKey(coordinate);
        const oldKey = autoCellKey(coordinate);
        let cell = autoCells.get(key);
        if (
          !cell &&
          autoCells.size < MAX_PACKED_CELLS &&
          (oldCells.has(oldKey) || oldCells.size < MAX_AUTO_CELLS)
        ) {
          const packed = c.env.EXPORTS
            ? (validateCatalog(await getPackedCatalog(c.env.EXPORTS, coordinate, packedRegions)) ??
              [])
            : [];
          let old = oldCells.get(oldKey);
          if (!old) {
            old = (await loadDatasetCatalog(c, oldKey)) ?? [];
            oldCells.set(oldKey, old);
          }
          cell = [...packed, ...old];
          autoCells.set(key, cell);
        }
        if (cell) cells.push(...cell);
        else cellLimitReached = true;
      }
      const candidates = [...legacyDatasets, ...cells].filter(
        (item) =>
          item.mode === input.mode &&
          anchorCovered(before, item.bounds) &&
          anchorCovered(after, item.bounds),
      );
      // Prefer complete coverage, then the widest margin to the rectangle edge.
      const margin = (item: RoadDataset) =>
        Math.min(
          ...[before, after].map(({ coordinate: [lon, lat] }) =>
            Math.min(
              lon - item.bounds[0],
              lat - item.bounds[1],
              item.bounds[2] - lon,
              item.bounds[3] - lat,
            ),
          ),
        );
      candidates.sort(
        (a, b) =>
          Number(Boolean(a.incomplete_reasons?.length)) -
            Number(Boolean(b.incomplete_reasons?.length)) ||
          margin(b) - margin(a) ||
          Number(Boolean(b.graph_pack)) - Number(Boolean(a.graph_pack)) ||
          a.dataset_id.localeCompare(b.dataset_id),
      );
      selectedDataset = candidates[0] ?? null;
      if (selectedDataset) {
        graphFingerprint = selectedDataset.graph_sha256;
        const graphKey = graphObjectKey(selectedDataset.dataset_id, selectedDataset.graph_sha256);
        if (!autoGraphs.has(graphKey) && autoGraphs.size < MAX_AUTO_GRAPHS) {
          autoGraphs.set(graphKey, await loadRoadGraph(c, selectedDataset));
        }
        graph = autoGraphs.get(graphKey) ?? undefined;
        if (!graph)
          autoReason = autoGraphs.has(graphKey)
            ? 'dataset_graph_unavailable'
            : 'automatic_search_limit';
      } else {
        autoReason = cellLimitReached ? 'automatic_search_limit' : 'dataset_coverage_incomplete';
      }
      // A selected graph, its coverage, and the unavailability reason all form
      // part of the revision, so a newly published cell can resolve an old gap.
      autoFingerprints.push(
        JSON.stringify([gapId, graphFingerprint, selectedDataset ?? null, autoReason]),
      );
    }
    if (autoReason === 'automatic_search_limit') {
      if (!reasonCodes.includes(autoReason)) reasonCodes.push(autoReason);
      continue;
    }
    const provider = graph
      ? {
          findCandidates: () =>
            selectedDataset?.incomplete_reasons?.length
              ? { candidates: [], searchComplete: false }
              : localCandidates(graph!, before, after, input.mode),
        }
      : undefined;
    const datasetCoverageOkay =
      !selectedDataset ||
      (anchorCovered(before, selectedDataset.bounds) &&
        anchorCovered(after, selectedDataset.bounds));
    let evaluation = autoReason
      ? { state: 'unresolved' as const, reasonCodes: [autoReason], candidateCount: 0 }
      : !datasetCoverageOkay
        ? {
            state: 'unresolved' as const,
            reasonCodes: ['dataset_coverage_incomplete'],
            candidateCount: 0,
          }
        : evaluateRouteGap({ before, after, mode: input.mode, provider });
    if (
      selectedDataset &&
      evaluation.state === 'accepted' &&
      boundaryCanCompete(before, after, selectedDataset.bounds, evaluation.candidate, input.mode)
    ) {
      evaluation = {
        state: 'unresolved',
        reasonCodes: ['dataset_boundary_alternative'],
        candidateCount: 1,
      };
    }
    const state = evaluation.state;
    const reasons = evaluation.reasonCodes;
    const candidate = state === 'accepted' ? evaluation.candidate : null;
    const graphVersion = graph
      ? `${graph.provenance.dataset_version}${selectedDataset ? `:${selectedDataset.graph_sha256.slice(0, 12)}` : ''}`
      : 'none';
    const provenance = graph
      ? {
          ...graph.provenance,
          ...(selectedDataset
            ? {
                graph_sha256: selectedDataset.graph_sha256,
                source_sha256: selectedDataset.source_sha256,
                bounds: selectedDataset.bounds,
                incomplete_reasons: selectedDataset.incomplete_reasons ?? [],
              }
            : {}),
        }
      : {
          provider: input.automatic ? 'automatic' : 'disabled',
          ...(autoReason ? { reason: autoReason } : {}),
        };
    const inputFingerprint = await digest(
      JSON.stringify({
        before: before.recordId,
        after: after.recordId,
        mode: input.mode,
        provenance,
        graph: graphFingerprint,
      }),
    );
    const existing = await c.env.DB.prepare(
      "SELECT id,state FROM route_reconstruction WHERE gap_id=? AND method='map_inferred' AND algorithm_version='local-graph-dijkstra-v1' AND graph_version=? AND input_fingerprint=?",
    )
      .bind(gapId, graphVersion, inputFingerprint)
      .first<{ id: string; state: string }>();
    if (existing) {
      reconstructionCount++;
      if (existing.state === 'accepted') acceptedCount++;
      continue;
    }
    const reconstructionId = `reconstruction-${(
      await digest(
        `${gapId}:${inputFingerprint}:${input.unattended ? 'auto' : crypto.randomUUID()}`,
      )
    ).slice(0, 40)}`;
    const values = [
      reconstructionId,
      c.get('ownerId'),
      id,
      gapId,
      state,
      JSON.stringify(reasons),
      inputFingerprint,
      'local-graph-dijkstra-v1',
      graphVersion,
      JSON.stringify([before.recordId, after.recordId]),
      JSON.stringify([]),
      candidate ? JSON.stringify(candidate.geometry) : null,
      candidate?.distanceM ?? null,
      state === 'accepted' ? evaluation.meanSpeedMps : null,
      candidate ? Math.max(before.accuracyM, after.accuracyM) + 5 : null,
      state === 'accepted' ? 'estimated' : 'unresolved',
      Math.min(ROUTE_LIMITS.maxCandidates, state === 'accepted' ? 1 : evaluation.candidateCount),
      now,
      JSON.stringify(provenance),
    ];
    const manualInsert = c.env.DB.prepare(
      `INSERT INTO route_reconstruction(id,owner_id,device_id,gap_id,revision,method,state,reason_codes,input_fingerprint,algorithm_version,graph_version,input_anchor_ids,input_capture_ids,geometry_json,estimated_distance_m,mean_speed_mps,uncertainty_m,quality,candidate_count,created_at_ms,provenance_json)
       SELECT ?,?,?,?,COALESCE((SELECT MAX(revision) FROM route_reconstruction WHERE gap_id=?),0)+1,'map_inferred',?,?,?,?,?,?,?, ?,?,?,?,?,?,?,?
       WHERE NOT EXISTS (SELECT 1 FROM route_reconstruction WHERE gap_id=? AND method='map_inferred' AND algorithm_version='local-graph-dijkstra-v1' AND graph_version=? AND input_fingerprint=?)`,
    ).bind(...values.slice(0, 4), gapId, ...values.slice(4), gapId, graphVersion, inputFingerprint);
    const inserted = input.unattended
      ? await c.env.DB.prepare(
          `INSERT INTO route_reconstruction(id,owner_id,device_id,gap_id,revision,method,state,reason_codes,input_fingerprint,algorithm_version,graph_version,input_anchor_ids,input_capture_ids,geometry_json,estimated_distance_m,mean_speed_mps,uncertainty_m,quality,candidate_count,created_at_ms,provenance_json)
           SELECT ?,?,?,?,1,'map_inferred',?,?,?,?,?,?,?, ?,?,?,?,?,?,?,?
           WHERE NOT EXISTS (SELECT 1 FROM route_reconstruction WHERE gap_id=?)`,
        )
          .bind(...values, gapId)
          .run()
      : (
          await c.env.DB.batch([
            c.env.DB.prepare(
              "UPDATE route_reconstruction SET state='superseded' WHERE gap_id=? AND state IN ('accepted','ambiguous','unresolved','failed') AND NOT EXISTS (SELECT 1 FROM route_reconstruction WHERE gap_id=? AND method='map_inferred' AND algorithm_version='local-graph-dijkstra-v1' AND graph_version=? AND input_fingerprint=?)",
            ).bind(gapId, gapId, graphVersion, inputFingerprint),
            manualInsert,
          ])
        )[1];
    if (!inserted.meta?.changes) {
      // A concurrent request won the insert or produced the same fingerprint.
      reconstructionCount++;
      const winner = await c.env.DB.prepare(
        'SELECT state FROM route_reconstruction WHERE gap_id=? ORDER BY revision DESC LIMIT 1',
      )
        .bind(gapId)
        .first<{ state: string }>();
      if (winner?.state === 'accepted') acceptedCount++;
      continue;
    }
    reconstructionCount++;
    if (state === 'accepted') acceptedCount++;
  }
  const finalFingerprint = input.automatic
    ? await digest(JSON.stringify([fingerprint, autoFingerprints]))
    : fingerprint;
  const jobId = `routejob-${finalFingerprint.slice(0, 40)}`;
  if (input.unattended && eligibleCount === 0) {
    const gaps = await getGaps(c, id, input.from_ms, input.to_ms);
    return c.json({ job: null, gaps: gaps.results, estimated_distance_included: false });
  }
  await c.env.DB.prepare(
    `INSERT OR IGNORE INTO route_recovery_job(id,owner_id,device_id,from_ms,to_ms,mode,input_fingerprint,state,reason_codes,gap_count,reconstruction_count,created_at_ms)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
    .bind(
      jobId,
      c.get('ownerId'),
      id,
      input.from_ms,
      input.to_ms,
      input.mode,
      finalFingerprint,
      acceptedCount === gapIds.length && gapIds.length
        ? 'complete'
        : acceptedCount
          ? 'partial'
          : 'unresolved',
      JSON.stringify(reasonCodes),
      gapIds.length,
      reconstructionCount,
      now,
    )
    .run();
  const job = await c.env.DB.prepare('SELECT * FROM route_recovery_job WHERE id=? AND owner_id=?')
    .bind(jobId, c.get('ownerId'))
    .first();
  const gaps = await getGaps(c, id, input.from_ms, input.to_ms);
  return c.json({ job, gaps: gaps.results, estimated_distance_included: false });
});

export { routes as routeRecoveryRoutes };
