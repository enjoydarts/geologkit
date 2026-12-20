# Local OSM road data for route recovery

GeoLogKit uses locally prepared OpenStreetMap road graphs for its route-recovery jobs. Logger coordinates stay within its owner-scoped API and D1. The worker reads bounded public road graphs from a private R2 bucket. It does not call a routing or geocoding service with the gap anchors. Recovery is an estimate, and an incomplete or ambiguous match remains unresolved.

## Source and licensing

- [Geofabrik Japan extracts](https://download.geofabrik.de/asia/japan/) offer dated public PBF snapshots and regional extracts.
- [BBBike Tokyo](https://download.bbbike.org/osm/bbbike/Tokyo/) offers a smaller public extract with a published boundary and checksums. This is useful for an initial public fixture unrelated to device observations.
- Road data is from [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) under [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/). Preserve source URL, snapshot version, original file hash and attribution in each graph manifest. Keep the OSM-derived public map graph separate from owner telemetry; if an OSM-derived database is distributed, follow the ODbL share-alike requirements for that database.

The importer reads local PBF or OSM XML data via pyosmium. Run it on a public region extent chosen for routing, never on exported telemetry. It checks topology, direction, mode access and supported node turn restrictions. Conditional access, unsupported via-way restrictions, missing positions or unconfirmed source coverage prevent a graph from claiming complete search. The API further bounds the search and checks anchor coverage; the graph is not a navigation authority.

## Prepare a bounded dataset

Create a local virtual environment and install the pinned importer dependency. Keep downloaded PBF files, intermediate outputs and credentials outside Git; `.geologkit-osm/` is ignored.

```sh
python3 -m venv .geologkit-osm/venv
.geologkit-osm/venv/bin/pip install osmium==4.3.0
```

After verifying the public source checksum and boundary polygon, build a graph using the public Tokyo Bay test extent. `--coverage-confirmed` represents the operator's check of the complete source extent. The importer additionally checks the PBF header bounding box when available. Omit the flag when source coverage is uncertain. If the source header contains a snapshot timestamp, the importer uses it automatically.

```sh
.geologkit-osm/venv/bin/python scripts/osm/build-route-graph.py \
  .geologkit-osm/Tokyo.osm.pbf \
  --bbox 139.82,35.60,139.87,35.63 --mode road_vehicle \
  --dataset-id tokyo-bay-east-20261212 \
  --source-uri https://download.bbbike.org/osm/bbbike/Tokyo/Tokyo.osm.pbf \
  --coverage-confirmed \
  --output .geologkit-osm/graphs/tokyo-bay-east-20261212.json
```

The importer rejects graphs above 2,000 nodes, 5,000 edges or 512 KiB of JSON. Split large public areas into smaller extents where appropriate. For large PBF extracts a disk-backed pyosmium location index may be selected with `--index`, e.g. `sparse_file_array,.geologkit-osm/node-cache.data`. Each invocation emits the exact graph JSON and an accompanying `.manifest.json`. The source and graph are SHA-256 hashed. Source snapshot coverage and graph completeness are distinct from evidence that a vehicle traveled a particular route.

Build a catalog from the prepared graphs:

```sh
python3 scripts/osm/build-catalog.py .geologkit-osm/graphs .geologkit-osm/r2-stage
python3 -m unittest discover -s scripts/osm -p 'test_*.py'
```

The catalog tool verifies every graph before writing the immutable graph objects under `roads/osm/v1/<dataset_id>/<graph_sha256>.json` and the `roads/osm/v1/catalog.json` pointer. Merge previously prepared manifests before regenerating the catalog; changing the active catalog never removes stored historical graphs.

## Production publish

Upload each immutable graph to the existing private R2 bucket. Use `cf cli search "upload R2 object"`, `cf schema r2 objects put`, and `cf r2 objects put --help` for the installed CLI. For each object, first use `--dry-run`, then upload it, download it and verify the SHA-256 and byte length. Only after all graphs are verified, publish the catalog in the same order. Avoid updating the catalog with a stale or incomplete manifest. The API checks the stored graph bytes, provenance, mode and coverage on every use; it leaves the gap unresolved if the catalog is unavailable or fails validation.

The current implementation deliberately loads bounded graphs. A nationwide PBF source is not automatically nationwide route coverage; each published coverage region must fit the graph and search limits. List the actual active datasets in the route-recovery UI and preserve explicit unresolved/ambiguous outcomes.

The first production catalog was published on 2026-12-20 with the BBBike snapshot dated 2026-12-12. Tokyo Bay East coverage includes 1,374 nodes and 2,607 directed edges; the 358,954-byte graph and catalog were read back from R2 and matched exactly. A local API test using this real public graph and a synthetic gap passed. Full Japanese coverage is not yet published.

Two more Tokyo regional graphs, one road-vehicle graph (1,588 nodes, 3,392 directed edges) and one walking graph (1,238 nodes, 2,684 directed edges), were published on 2026-12-20. Each immutable graph and the revised three-entry catalog were downloaded again and matched byte-for-byte. The national Geofabrik download is separate from the active catalog; only verified, bounded regions are selectable.
