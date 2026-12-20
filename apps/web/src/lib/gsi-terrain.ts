import type { CustomHeightmapTerrainProvider } from '@cesium/engine';
import { loadGeoidModel } from './geoid.ts';

export const GSI_DEM_SOURCES = [
  { id: 'DEM1A', url: 'dem1a_png', maxLevel: 17 },
  { id: 'DEM5A', url: 'dem5a_png', maxLevel: 15 },
  { id: 'DEM5B', url: 'dem5b_png', maxLevel: 15 },
  { id: 'DEM5C', url: 'dem5c_png', maxLevel: 15 },
  { id: 'DEM10B', url: 'dem_png', maxLevel: 14 },
] as const;
export const GSI_HEIGHTMAP_SIZE = 65;
const globalDem = { id: 'DEMGM', url: 'demgm_png', maxLevel: 8 };

export function decodeGsiRgb(red: number, green: number, blue: number): number | undefined {
  const encoded = red * 65536 + green * 256 + blue;
  if (encoded === 0x800000) return undefined;
  return encoded < 0x800000 ? encoded * 0.01 : (encoded - 0x1000000) * 0.01;
}

export function mercatorPoint(x: number, y: number, level: number) {
  const scale = 2 ** level;
  return {
    lon: (x / scale) * 360 - 180,
    lat: (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / scale))) * 180) / Math.PI,
  };
}

const cache = new Map<string, Promise<ImageData | null>>();
let active = 0;
const waiters: (() => void)[] = [];

async function readDemTile(url: string): Promise<ImageData | null> {
  if (active >= 6) await new Promise<void>((resolve) => waiters.push(resolve));
  active++;
  try {
    const response = await fetch(url, {
      mode: 'cors',
      credentials: 'omit',
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) return null;
    const bitmap = await createImageBitmap(await response.blob());
    try {
      if (bitmap.width !== 256 || bitmap.height !== 256) return null;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 256;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) return null;
      context.drawImage(bitmap, 0, 0);
      return context.getImageData(0, 0, 256, 256);
    } finally {
      bitmap.close();
    }
  } catch {
    return null;
  } finally {
    active--;
    waiters.shift()?.();
  }
}

function tile(source: string, z: number, x: number, y: number) {
  const url = `https://cyberjapandata.gsi.go.jp/xyz/${source}/${z}/${x}/${y}.png`;
  let pending = cache.get(url);
  if (pending) {
    cache.delete(url);
  } else {
    pending = readDemTile(url);
  }
  cache.set(url, pending);
  while (cache.size > 64) cache.delete(cache.keys().next().value!);
  return pending;
}

function sourcesAt(level: number) {
  if (level <= 8) return [globalDem];
  if (level <= 13) return [GSI_DEM_SOURCES[4], globalDem];
  return level <= 15 ? [...GSI_DEM_SOURCES.slice(1), globalDem] : [...GSI_DEM_SOURCES, globalDem];
}

// Shared mesh boundary nodes map to the same global pixel regardless of which
// Cesium tile requests them. Never shift the last column onto the previous tile.
export function sourcePixel(x: number, y: number, level: number, z: number) {
  const size = 2 ** z * 256;
  const scale = 2 ** (z - level) * 256;
  const px = ((Math.floor(x * scale) % size) + size) % size;
  const py = Math.max(0, Math.min(size - 1, Math.floor(y * scale)));
  return {
    tileX: Math.floor(px / 256),
    tileY: Math.floor(py / 256),
    pixel: ((py % 256) * 256 + (px % 256)) * 4,
  };
}

export async function loadGsiTileHeightmap(
  x: number,
  y: number,
  level: number,
  size = GSI_HEIGHTMAP_SIZE,
): Promise<{ heights: Float32Array; source: string; missing: number }> {
  const heights = new Float32Array(size * size).fill(Number.NaN);
  const sources = new Set<string>();
  let remaining = heights.length;
  for (const source of sourcesAt(level)) {
    const z = Math.min(level, source.maxLevel);
    const groups = new Map<
      string,
      { tileX: number; tileY: number; samples: { index: number; pixel: number }[] }
    >();
    for (let index = 0; index < heights.length; index++) {
      if (Number.isFinite(heights[index])) continue;
      const col = index % size;
      const row = Math.floor(index / size);
      const point = sourcePixel(x + col / (size - 1), y + row / (size - 1), level, z);
      const key = `${point.tileX}/${point.tileY}`;
      let group = groups.get(key);
      if (!group) {
        group = { tileX: point.tileX, tileY: point.tileY, samples: [] };
        groups.set(key, group);
      }
      group.samples.push({ index, pixel: point.pixel });
    }
    await Promise.all(
      [...groups.values()].map(async (group) => {
        const image = await tile(source.url, z, group.tileX, group.tileY);
        if (!image) return;
        for (const { index, pixel } of group.samples) {
          const value = decodeGsiRgb(
            image.data[pixel],
            image.data[pixel + 1],
            image.data[pixel + 2],
          );
          if (value !== undefined) {
            heights[index] = value;
            remaining--;
            sources.add(source.id);
          }
        }
      }),
    );
    if (!remaining) break;
  }
  return { heights, source: [...sources].join('/') || 'unavailable', missing: remaining };
}

export async function sampleGsiElevation(lat: number, lon: number) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180)
    return null;
  const level = 17;
  const scale = 2 ** level;
  const radians = (lat * Math.PI) / 180;
  const x = ((lon + 180) / 360) * scale;
  const y = ((1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2) * scale;
  for (const source of sourcesAt(level)) {
    const z = Math.min(level, source.maxLevel);
    const { tileX, tileY, pixel } = sourcePixel(x, y, level, z);
    const image = await tile(source.url, z, tileX, tileY);
    if (!image) continue;
    const value = decodeGsiRgb(image.data[pixel], image.data[pixel + 1], image.data[pixel + 2]);
    if (value !== undefined)
      return { altitude_m: value, altitude_datum: 'orthometric' as const, source: source.id };
  }
  return null;
}

export function createGsiTerrainProvider(
  Cesium: typeof import('@cesium/engine'),
  report: (source: string, missing: number) => void,
): CustomHeightmapTerrainProvider {
  const tilingScheme = new Cesium.WebMercatorTilingScheme();
  const geoid = loadGeoidModel();
  return new Cesium.CustomHeightmapTerrainProvider({
    width: GSI_HEIGHTMAP_SIZE,
    height: GSI_HEIGHTMAP_SIZE,
    tilingScheme,
    credit: new Cesium.Credit('標高タイル: 国土地理院（GeoLogKit加工）'),
    callback: async (x, y, level) => {
      const [tileData, model] = await Promise.all([loadGsiTileHeightmap(x, y, level), geoid]);
      const { heights } = tileData;
      let uncorrected = 0;
      for (let i = 0; i < heights.length; i++) {
        const point = mercatorPoint(
          x + (i % GSI_HEIGHTMAP_SIZE) / (GSI_HEIGHTMAP_SIZE - 1),
          y + Math.floor(i / GSI_HEIGHTMAP_SIZE) / (GSI_HEIGHTMAP_SIZE - 1),
          level,
        );
        const n = model?.height(point.lat, point.lon) ?? null;
        if (!Number.isFinite(heights[i])) {
          heights[i] = 0;
        } else if (n !== null) {
          heights[i] += n;
        } else {
          uncorrected++;
        }
      }
      report(
        tileData.source + (uncorrected ? '（未補正含む）' : '（JGEOID2024近似変換）'),
        tileData.missing,
      );
      return heights;
    },
  });
}
