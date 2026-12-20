import { z } from 'zod';

const MAX_PACK = 32 * 1024 * 1024;
const MAX_CATALOG = 256 * 1024;
const MAX_GRAPH = 512 * 1024;
const MAX_COMPRESSED = 768 * 1024;
const CELL_SCALE = 40;
// Each region is 0.5 degrees, at most 20 × 20 fine cells.
const CELLS_PER_REGION = 20;
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const rangeFields = {
  sha256: hex,
  bytes: z.number().int().positive().max(MAX_PACK),
  offset: z.number().int().nonnegative().max(MAX_PACK),
  length: z.number().int().positive().max(MAX_COMPRESSED),
};
export const packedGraphSchema = z
  .strictObject(rangeFields)
  .refine((p) => p.offset + p.length <= p.bytes);
export type PackedGraph = z.infer<typeof packedGraphSchema>;
const packedCatalogSchema = z
  .strictObject({
    ...rangeFields,
    raw_bytes: z.number().int().positive().max(MAX_CATALOG),
    raw_sha256: hex,
  })
  .refine((p) => p.offset + p.length <= p.bytes);
const pointerSchema = z
  .strictObject({
    schema_version: z.literal(3),
    cells: z.record(z.string().regex(/^-?\d+_-?\d+$/), packedCatalogSchema),
  })
  .refine((p) => Object.keys(p.cells).length <= CELLS_PER_REGION ** 2);
type Pointer = z.infer<typeof pointerSchema>;
export type PackedRegionCache = Map<string, Pointer | null>;
type PackedBucket = Pick<R2Bucket, 'get'>;
const digest = async (data: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data.slice().buffer)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');

async function readRange(bucket: PackedBucket, key: string, pack: PackedGraph) {
  try {
    const obj = await bucket.get(key, { range: { offset: pack.offset, length: pack.length } });
    if (!obj || obj.size !== pack.bytes) return null;
    const data = new Uint8Array(await obj.arrayBuffer());
    return data.length === pack.length ? data : null;
  } catch {
    return null;
  }
}
async function unpack(compressed: Uint8Array, expected: number) {
  const stream = new Blob([compressed.slice().buffer])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const result = new Uint8Array(expected);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > expected) {
        await reader.cancel();
        return null;
      }
      result.set(value, offset);
      offset += value.length;
    }
    return offset === expected ? result : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}
export async function getPackedGraph(
  bucket: PackedBucket,
  pack: PackedGraph,
  rawBytes: number,
  rawSha: string,
): Promise<Uint8Array | null> {
  const parsed = packedGraphSchema.safeParse(pack);
  if (
    !parsed.success ||
    !Number.isSafeInteger(rawBytes) ||
    rawBytes < 1 ||
    rawBytes > MAX_GRAPH ||
    !hex.safeParse(rawSha).success
  )
    return null;
  try {
    const compressed = await readRange(
      bucket,
      `roads/osm/v3/graphs/${parsed.data.sha256}.bin`,
      parsed.data,
    );
    if (!compressed) return null;
    const raw = await unpack(compressed, rawBytes);
    return raw && (await digest(raw)) === rawSha ? raw : null;
  } catch {
    return null;
  }
}
export function packedCellKey([lon, lat]: [number, number]) {
  return `${Math.floor(lon * CELL_SCALE)}_${Math.floor(lat * CELL_SCALE)}`;
}
async function getPointer(bucket: PackedBucket, key: string, cache: PackedRegionCache) {
  if (cache.has(key)) return cache.get(key) ?? null;
  let pointer: Pointer | null = null;
  try {
    const obj = await bucket.get(key);
    if (obj && obj.size <= MAX_CATALOG) {
      const data = new Uint8Array(await obj.arrayBuffer());
      if (data.length === obj.size) {
        const parsed = pointerSchema.safeParse(
          JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)),
        );
        if (parsed.success) pointer = parsed.data;
      }
    }
  } catch {
    /* Unavailable or invalid public region. */
  }
  cache.set(key, pointer);
  return pointer;
}
export async function getPackedCatalog(
  bucket: PackedBucket,
  coordinate: [number, number],
  cache: PackedRegionCache = new Map(),
): Promise<unknown | null> {
  const [lon, lat] = coordinate;
  if (
    !Number.isFinite(lon) ||
    !Number.isFinite(lat) ||
    lon < -180 ||
    lon >= 180 ||
    lat < -90 ||
    lat >= 90
  )
    return null;
  const x = Math.floor(lon * CELL_SCALE),
    y = Math.floor(lat * CELL_SCALE);
  const region = `roads/osm/v3/regions/${Math.floor(x / CELLS_PER_REGION)}_${Math.floor(y / CELLS_PER_REGION)}.json`;
  try {
    const pointer = await getPointer(bucket, region, cache);
    const pack = pointer?.cells[packedCellKey(coordinate)];
    if (!pack) return null;
    const compressed = await readRange(bucket, `roads/osm/v3/catalogs/${pack.sha256}.bin`, pack);
    if (!compressed) return null;
    const raw = await unpack(compressed, pack.raw_bytes);
    if (!raw || (await digest(raw)) !== pack.raw_sha256) return null;
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    return null;
  }
}
