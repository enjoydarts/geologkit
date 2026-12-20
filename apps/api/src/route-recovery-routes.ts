import { Hono } from 'hono';
import { z } from 'zod';
import {
  evaluateRouteGap,
  ROUTE_LIMITS,
  type RouteAnchor,
  type RouteCandidate,
} from './route-recovery';
import { digest } from './digest';

type Bindings = { DB: D1Database };
type Variables = { ownerId: string };
type Context = import('hono').Context<{ Bindings: Bindings; Variables: Variables }>;
const routes = new Hono<{ Bindings: Bindings; Variables: Variables }>();
const day = 86400000;
const bad = (c: Context, status: 400 | 404 | 409 | 413 | 422, code: string) =>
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
    for (const [index, edge] of graph.edges.entries()) {
      if (edgeIds.has(edge.id) || !nodeIds.has(edge.from) || !nodeIds.has(edge.to))
        context.addIssue({ code: 'custom', path: ['edges', index], message: 'invalid graph edge' });
      edgeIds.add(edge.id);
    }
  });
const jobSchema = z.strictObject({
  from_ms: z.number().int().nonnegative(),
  to_ms: z.number().int().positive(),
  mode: z.enum(['road_vehicle', 'walking', 'rail', 'ferry', 'unknown']),
  graph: graphSchema.optional(),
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
    input.to_ms > Date.now() + day
  )
    return bad(c, 422, 'invalid_range');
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
      graph: input.graph ?? null,
      ids: rows.results.map((row) => row.record_id),
    }),
  );
  const graphFingerprint = input.graph ? await digest(JSON.stringify(input.graph)) : 'none';
  const jobId = `routejob-${fingerprint.slice(0, 40)}`;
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
  let reconstructionCount = 0;
  let acceptedCount = 0;
  for (const gapId of gapIds) {
    const gap = await c.env.DB.prepare(
      'SELECT * FROM route_gap WHERE id=? AND device_id=? AND owner_id=?',
    )
      .bind(gapId, id, c.get('ownerId'))
      .first<Record<string, any>>();
    if (!gap || !gap.anchor_after_id) continue;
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
    const provider = input.graph
      ? {
          findCandidates: () => localCandidates(input.graph!, before, after, input.mode),
        }
      : undefined;
    const evaluation = evaluateRouteGap({ before, after, mode: input.mode, provider });
    const state = evaluation.state;
    const reasons = evaluation.reasonCodes;
    const candidate = state === 'accepted' ? evaluation.candidate : null;
    const graphVersion = input.graph?.provenance.dataset_version ?? 'none';
    const provenance = input.graph?.provenance ?? { provider: 'disabled' };
    const inputFingerprint = await digest(
      JSON.stringify({
        before: before.recordId,
        after: after.recordId,
        mode: input.mode,
        provenance,
        graph: graphFingerprint,
      }),
    );
    const previous = await c.env.DB.prepare(
      'SELECT COALESCE(MAX(revision),0) AS revision FROM route_reconstruction WHERE gap_id=?',
    )
      .bind(gapId)
      .first<{ revision: number }>();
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
    const revision = (previous?.revision ?? 0) + 1;
    const reconstructionId = `reconstruction-${(await digest(`${gapId}:${revision}:${inputFingerprint}`)).slice(0, 40)}`;
    await c.env.DB.prepare(
      "UPDATE route_reconstruction SET state='superseded' WHERE gap_id=? AND state IN ('accepted','ambiguous','unresolved','failed')",
    )
      .bind(gapId)
      .run();
    await c.env.DB.prepare(
      `INSERT INTO route_reconstruction(id,owner_id,device_id,gap_id,revision,method,state,reason_codes,input_fingerprint,algorithm_version,graph_version,input_anchor_ids,input_capture_ids,geometry_json,estimated_distance_m,mean_speed_mps,uncertainty_m,quality,candidate_count,created_at_ms,provenance_json)
       VALUES(?,?,?,?,?,'map_inferred',?,?,?,?,?,?,?, ?,?,?,?,?,?,?,?)`,
    )
      .bind(
        reconstructionId,
        c.get('ownerId'),
        id,
        gapId,
        revision,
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
      )
      .run();
    reconstructionCount++;
    if (state === 'accepted') acceptedCount++;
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
      fingerprint,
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
