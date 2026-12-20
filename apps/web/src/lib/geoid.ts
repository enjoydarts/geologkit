// Research gravimetric model, GRS80. The Japanese survey vertical datum and
// special island corrections use the separate official JPGEO2024 model.
export const geoidModelName = 'JGEOID2024 v1.0 (国土地理院、2025-07-01、近似変換)';
export const geoidModelSource =
  'https://research-opendata.gsi.go.jp/tech_data/2025-003-S/2025-003-S-lp.html';
const width = 1601;
const height = 2101;
const missing = -32768;
const gridBytes = width * height * 2;

export type GeoidModel = {
  height(lat: number, lon: number): number | null;
};

export function createGeoidModel(buffer: ArrayBuffer): GeoidModel {
  if (buffer.byteLength !== gridBytes) throw new Error('Invalid geoid grid');
  const view = new DataView(buffer);
  return {
    height(lat, lon) {
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lon) ||
        lat < 15 ||
        lat > 50 ||
        lon < 120 ||
        lon > 160
      )
        return null;
      const x = (lon - 120) * 40;
      const y = (lat - 15) * 60;
      const x0 = Math.min(width - 2, Math.floor(x));
      const y0 = Math.min(height - 2, Math.floor(y));
      const dx = x - x0;
      const dy = y - y0;
      const values = [
        view.getInt16(2 * (y0 * width + x0), true),
        view.getInt16(2 * (y0 * width + x0 + 1), true),
        view.getInt16(2 * ((y0 + 1) * width + x0), true),
        view.getInt16(2 * ((y0 + 1) * width + x0 + 1), true),
      ];
      if (values.some((value) => value === missing)) return null;
      return (
        ((values[0] * (1 - dx) + values[1] * dx) * (1 - dy) +
          (values[2] * (1 - dx) + values[3] * dx) * dy) /
        100
      );
    },
  };
}

let pending: Promise<GeoidModel | null> | undefined;
export function loadGeoidModel(): Promise<GeoidModel | null> {
  pending ??= (async () => {
    try {
      const response = await fetch('/geoid/jgeoid2024-v1.bin.gz');
      if (!response.ok) return null;
      let buffer = await response.arrayBuffer();
      if (buffer.byteLength !== gridBytes) {
        const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
        buffer = await new Response(stream).arrayBuffer();
      }
      return createGeoidModel(buffer);
    } catch {
      return null;
    }
  })();
  return pending;
}
