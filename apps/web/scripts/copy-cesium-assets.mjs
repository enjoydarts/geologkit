import { cpSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const source = resolve('node_modules/cesium/Build/Cesium');
const destination = resolve('static/cesium');
mkdirSync(destination, { recursive: true });
for (const directory of ['Assets', 'ThirdParty', 'Widgets', 'Workers']) {
  cpSync(resolve(source, directory), resolve(destination, directory), { recursive: true });
}
