#!/usr/bin/env python3
"""Assemble immutable R2 objects and a bounded catalog from checked OSM graphs."""
from __future__ import annotations
import argparse
import hashlib
import json
import pathlib
import re
import shutil

SAFE_ID = re.compile(r'^[a-z0-9][a-z0-9._-]{0,119}$')


def assemble(input_dir: pathlib.Path, output_dir: pathlib.Path) -> int:
    manifests = sorted(input_dir.glob('*.manifest.json'))
    if not manifests:
        raise ValueError('no graph manifests found')
    catalog = []
    seen = set()
    for manifest_path in manifests:
        manifest = json.loads(manifest_path.read_text())
        dataset_id = manifest['dataset_id']
        if not SAFE_ID.fullmatch(dataset_id) or dataset_id in seen:
            raise ValueError(f'invalid or duplicate dataset ID: {dataset_id}')
        seen.add(dataset_id)
        graph = manifest_path.with_name(manifest_path.name.replace('.manifest.json', '.json'))
        data = graph.read_bytes()
        sha = hashlib.sha256(data).hexdigest()
        if sha != manifest['graph_sha256'] or len(data) != manifest['graph_bytes'] or len(data) > 512 * 1024:
            raise ValueError(f'graph bytes do not match manifest {dataset_id}')
        key = output_dir / 'roads' / 'osm' / 'v1' / dataset_id / f'{sha}.json'
        key.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(graph, key)
        catalog.append(manifest)
    catalog_path = output_dir / 'roads' / 'osm' / 'v1' / 'catalog.json'
    catalog_path.write_text(json.dumps({'schema_version': 1, 'datasets': catalog}, ensure_ascii=False, indent=2) + '\n')
    return len(catalog)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('input_dir', type=pathlib.Path)
    parser.add_argument('output_dir', type=pathlib.Path)
    args = parser.parse_args()
    try:
        count = assemble(args.input_dir, args.output_dir)
        print(f'Prepared {count} immutable road graphs and catalog. Upload catalog only after graphs.')
    except (ValueError, OSError, KeyError, TypeError) as error:
        parser.exit(1, f'Catalog build failed: {error}\n')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
