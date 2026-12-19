import { readFile, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { telemetrySchema } from './src/index.ts';

const schema = z.toJSONSchema(telemetrySchema, { io: 'input' });
schema.title = 'GeoLogKit Telemetry v1';
schema.$comment =
  'Each record ID must be unique within a batch. Validate this separately; JSON Schema cannot enforce uniqueness by an object property.';
const output = `${JSON.stringify(schema, null, 2)}\n`;
const destination = new URL('./telemetry-v1.schema.json', import.meta.url);

if (process.argv.includes('--check')) {
  if ((await readFile(destination, 'utf8')) !== output) {
    throw new Error('Telemetry JSON Schema is stale. Run pnpm generate:schema.');
  }
} else {
  await writeFile(destination, output);
}
