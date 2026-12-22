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
  --dataset-id tokyo-bay-demo \
  --source-uri https://download.bbbike.org/osm/bbbike/Tokyo/Tokyo.osm.pbf \
  --coverage-confirmed \
  --output .geologkit-osm/graphs/tokyo-bay-demo.json
```

The importer rejects graphs above 2,000 nodes, 5,000 edges or 512 KiB of JSON. Split large public areas into smaller extents where appropriate. For large PBF extracts a disk-backed pyosmium location index may be selected with `--index`, e.g. `sparse_file_array,.geologkit-osm/node-cache.data`. Each invocation emits the exact graph JSON and an accompanying `.manifest.json`. The source and graph are SHA-256 hashed. Source snapshot coverage and graph completeness are distinct from evidence that a vehicle traveled a particular route.

Build a catalog from the prepared graphs:

```sh
python3 scripts/osm/build-catalog.py .geologkit-osm/graphs .geologkit-osm/r2-stage
python3 -m unittest discover -s scripts/osm -p 'test_*.py'
```

The catalog tool verifies every graph before writing the immutable graph objects under `roads/osm/v1/<dataset_id>/<graph_sha256>.json` and the `roads/osm/v1/catalog.json` pointer. Merge previously prepared manifests before regenerating the catalog; changing the active catalog never removes stored historical graphs.

## Publish datasets to your own R2 bucket

Upload each immutable graph to the private R2 bucket configured for your deployment. Use `cf cli search "upload R2 object"`, `cf schema r2 objects put`, and `cf r2 objects put --help` for the installed CLI. For each object, first use `--dry-run`, then upload it, download it and verify the SHA-256 and byte length. Only after all graphs are verified, publish the catalog in the same order. Avoid updating the catalog with a stale or incomplete manifest. The API checks the stored graph bytes, provenance, mode and coverage on every use; it leaves the gap unresolved if the catalog is unavailable or fails validation.

The current implementation deliberately loads bounded graphs. A nationwide PBF source is not automatically nationwide route coverage; each published coverage region must fit the graph and search limits. List the actual active datasets in the route-recovery UI and preserve explicit unresolved/ambiguous outcomes.

## Spatial catalogues for wider coverage

The existing catalogue stays available for explicit dataset selection. Automatic selection supports the v2 spatial cells at `roads/osm/v2/cells/<longitude-index>_<latitude-index>.json` and the packed v3 region index. V3 uses cells of 0.025 degrees inside half-degree regions. Each manifest is indexed into every cell touched by its bounds. The API validates graph bytes and chooses a covering dataset of the requested movement mode, preferring complete search and wider boundary clearance. Each automatically selected graph retains the existing coverage and ambiguity safeguards. A request can consult up to eight v2 cells, 32 corresponding fine cells and eight loaded graphs.

The national importer indexes the source once using an on-disk node-location index and a SQLite R-tree; region graph builds no longer reopen the national PBF. Both vehicle and walking graphs share the source index. Overlapping public rectangles are recursively subdivided when their graph exceeds the existing limits. The graph builder retains the original restrictions, access checks, provenance and SHA-256 verification. An oversized minimum-size rectangle is counted as excluded. A publisher `.poly` file is checked for full rectangle coverage; regions outside it remain incomplete. The catalogue builder rejects a spatial cell exceeding 256 manifests or 256 KiB.

```sh
.geologkit-osm/venv/bin/python scripts/osm/stage-national.py \
  .geologkit-osm/japan-YYMMDD.osm.pbf \
  --database .geologkit-osm/japan-spatial.sqlite \
  --source-uri https://download.geofabrik.de/asia/japan-YYMMDD.osm.pbf \
  --index sparse_file_array,.geologkit-osm/japan-nodes.idx
.geologkit-osm/venv/bin/python scripts/osm/build-spatial-graphs.py \
  --database .geologkit-osm/japan-spatial.sqlite \
  --coverage-poly .geologkit-osm/japan.poly \
  --output .geologkit-osm/r2-national --skip-catalog
python3 scripts/osm/pack-spatial-graphs.py .geologkit-osm/r2-national/manifests \
  .geologkit-osm/r2-national .geologkit-osm/r2-packed-national
python3 scripts/osm/publish-packed-graphs.py .geologkit-osm/r2-packed-national \
  --bucket YOUR_PRIVATE_EXPORT_BUCKET --jobs 4
```

Confirm the publisher checksum and matching extract boundary before staging. The local index may be restarted with the same source bytes; region builds keep completed grid-cell progress. The packer validates raw graph checksums and compresses each graph and cell catalogue into independent gzip members within content-addressed packs of at most 32 MiB. The API retrieves the required members with R2 byte-range requests, validates their lengths and raw SHA-256 hashes, and bounds decompression. The publisher validates all referenced packs, checks every raw graph and catalogue, uses `cf` dry-run for each mutation, reads back immutable packs, and only then updates regional pointers. Run one publisher at a time per target dataset.

To update the nationwide index, download a new dated Geofabrik extract and its matching boundary, verify the source checksum, and use distinct output directories for the new snapshot. Publish only after the build and validation steps complete. Previously published immutable objects remain available.

## Local railway geometry prototype

`build-rail-geometry.py` extracts public railway centerline segments from a local PBF or OSM XML file. It is independent of the national road index, refresh and publication pipeline. Supported active tags are `railway=rail`, `light_rail`, `subway`, `tram`, `narrow_gauge` and `monorail`. Construction, proposed, disused, abandoned and razed railways are counted as non-operational. Yard, siding, spur, crossover and turntable service ways are counted separately. Ways with missing node locations are excluded and counted.

Segments are retained when they intersect the requested WGS84 rectangle, including a touch at its boundary. Geometry is emitted as OSM node IDs and coordinates, with the full retained segment rather than a clipped fragment. Source snapshot, original-file SHA-256, ODbL attribution, coverage assertion, excluded counts and a deterministic digest accompany the output. The output is limited to 20,000 ways, 100,000 segments and 4 MiB. Coverage assertion requires valid header bounds containing the requested rectangle. The digest covers canonical UTF-8 JSON with sorted keys and compact separators before adding `geometry_sha256`. The complete segment is retained so boundary-crossing geometry preserves the original endpoints. `complete` is false when the public extract coverage was not confirmed or missing or invalid eligible geometry prevents a coverage claim. Deliberately excluded non-operational and service ways are counted only where their known geometry intersects the requested extent.

Use a small, separately obtained public fixture and keep the result under the ignored `.geologkit-osm/` directory. The geometry file is not wired into route recovery and is not published by the road graph tooling.

```sh
.geologkit-osm/venv/bin/python scripts/osm/build-rail-geometry.py \
  .geologkit-osm/Tokyo.osm.pbf \
  --bbox 139.82,35.60,139.87,35.63 \
  --source-uri https://download.bbbike.org/osm/bbbike/Tokyo/Tokyo.osm.pbf \
  --coverage-confirmed \
  --output .geologkit-osm/rail/tokyo-bay-east.json
python3 -m unittest scripts/osm/test_build_rail_geometry.py
```

If the extract header lacks a replication timestamp, supply its verified snapshot version with `--version`. This prototype produces line geometry for later proximity and alignment analysis. Presence near a railway alone does not establish rail travel, and the file contains no device telemetry.

## Refresh datasets

Repeat the staged import and publication when a new verified source snapshot is available. Preserve the original public source checksums, use separate working directories and publish immutable graph objects before their pointers. A national index can require substantial disk space, download bandwidth and R2 storage. Test a small regional dataset first and estimate costs for your deployment.

The repository also contains a maintainer-oriented scheduled refresh helper. It must be adapted to your own paths, account and destination bucket before use. For portable self-hosting, prefer the explicit stage, build, pack and publish commands above with your own reviewed configuration.
