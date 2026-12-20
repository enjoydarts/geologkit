import { z } from 'zod';

const Z = 14;
const TILE_SIZE = 65;
const MAX_LATITUDE = 85.0511287798066;
const MAX_BYTES = 128 * 1024;
const MAX_TILES = 16;
const sha256Hex = /^[a-f0-9]{64}$/;
const terrainSchema = z.strictObject({
  schema_version: z.literal(1),
  source_uri: z.string(),
  source_sha256: z.string().regex(sha256Hex),
  fetched_at: z.string().datetime({ offset: true }),
  z: z.literal(Z),
  x: z
    .number()
    .int()
    .min(0)
    .max(2 ** Z - 1),
  y: z
    .number()
    .int()
    .min(0)
    .max(2 ** Z - 1),
  size: z.literal(TILE_SIZE),
  elevations_cm: z.array(z.number().int().min(-120000).max(1000000).nullable()).length(4225),
  datum: z.literal('orthometric'),
  data_sha256: z.string().regex(sha256Hex),
});

type Point = { lat: number; lon: number };
type Tile = z.infer<typeof terrainSchema>;

function tileFor({ lat, lon }: Point) {
  const n = 2 ** Z;
  const rad = (lat * Math.PI) / 180;
  return {
    x: Math.max(0, Math.min(n - 1, Math.floor(((lon + 180) / 360) * n))),
    y: Math.max(
      0,
      Math.min(n - 1, Math.floor(((1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2) * n)),
    ),
  };
}

async function sha256(value: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function readBytes(object: R2ObjectBody | null): Promise<Uint8Array | null> {
  if (!object || object.size >= MAX_BYTES || !object.body) return null;
  const reader = object.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length >= MAX_BYTES) {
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
    offset += chunk.length;
  }
  return bytes;
}

async function loadTile(bucket: R2Bucket, x: number, y: number): Promise<Tile | null> {
  try {
    const key = `terrain/gsi/v1/dem10b/${Z}/${x}/${y}.json`;
    const bytes = await readBytes(await bucket.get(key));
    if (!bytes) return null;
    const tile = terrainSchema.safeParse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
    );
    if (
      !tile.success ||
      tile.data.x !== x ||
      tile.data.y !== y ||
      tile.data.source_uri !== `https://cyberjapandata.gsi.go.jp/xyz/dem_png/${Z}/${x}/${y}.png` ||
      (await sha256(JSON.stringify(tile.data.elevations_cm))) !== tile.data.data_sha256
    )
      return null;
    return tile.data;
  } catch {
    return null;
  }
}

/** Samples the nearest cached DEM10B grid cell. Missing or invalid samples remain null. */
export async function readTerrain(bucket: R2Bucket | undefined, points: Point[]) {
  const valid = points
    .map((point, index) => ({ point, index }))
    .filter(
      ({ point }) =>
        Number.isFinite(point.lat) &&
        Number.isFinite(point.lon) &&
        point.lat >= -MAX_LATITUDE &&
        point.lat <= MAX_LATITUDE &&
        point.lon >= -180 &&
        point.lon < 180,
    );
  const tiles = new Map<string, { x: number; y: number }>();
  for (const { point } of valid) {
    const tile = tileFor(point);
    tiles.set(`${tile.x}/${tile.y}`, tile);
  }
  const selected = [...tiles.values()].slice(0, MAX_TILES);
  const loaded = new Map<string, Tile | null>();
  if (bucket) {
    for (let offset = 0; offset < selected.length; offset += 4) {
      await Promise.all(
        selected
          .slice(offset, offset + 4)
          .map(async ({ x, y }) => loaded.set(`${x}/${y}`, await loadTile(bucket, x, y))),
      );
    }
  }
  const elevations: (number | null)[] = points.map(() => null);
  for (const { point, index } of valid) {
    const { x, y } = tileFor(point);
    const tile = loaded.get(`${x}/${y}`);
    if (!tile) continue;
    const col = Math.min(
      64,
      Math.max(0, Math.round((((point.lon + 180) / 360) * 2 ** Z - x) * 64)),
    );
    const latRad = (point.lat * Math.PI) / 180;
    const row = Math.min(
      64,
      Math.max(
        0,
        Math.round((((1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2) * 2 ** Z - y) * 64),
      ),
    );
    const cm = tile.elevations_cm[row * 65 + col];
    elevations[index] = cm === null ? null : cm / 100;
  }
  const missingCount = elevations.filter((v) => v === null).length;
  return {
    elevations_m: elevations,
    terrain_source:
      missingCount === elevations.length
        ? null
        : '国土地理院 標高タイル DEM10B（https://maps.gsi.go.jp/development/demtile.html）をGeoLogKitで65×65点に間引き、最近傍参照。標高（orthometric）',
    missing_count: missingCount,
    tile_limit_reached: tiles.size > MAX_TILES,
  };
}
