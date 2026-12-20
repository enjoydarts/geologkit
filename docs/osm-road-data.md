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

The first production catalog was published on 2026-12-20 with the BBBike snapshot dated 2026-12-12. Tokyo Bay East coverage includes 1,374 nodes and 2,607 directed edges; the 358,954-byte graph and catalog were read back from R2 and matched exactly. A local API test using this real public graph and a synthetic gap passed. That initial publication covered a limited region.

Two more Tokyo regional graphs, one road-vehicle graph (1,588 nodes, 3,392 directed edges) and one walking graph (1,238 nodes, 2,684 directed edges), were published on 2026-12-20. Each immutable graph and the revised three-entry catalog were downloaded again and matched byte-for-byte.

## Spatial catalogues for wider coverage

The existing catalogue stays available for explicit dataset selection. Automatic selection supports the v2 spatial cells at `roads/osm/v2/cells/<longitude-index>_<latitude-index>.json` and the packed v3 region index. V3 uses cells of 0.025 degrees inside half-degree regions. Each manifest is indexed into every cell touched by its bounds. The API validates graph bytes and chooses a covering dataset of the requested movement mode, preferring complete search and wider boundary clearance. Each automatically selected graph retains the existing coverage and ambiguity safeguards. A request can consult up to eight v2 cells, 32 corresponding fine cells and eight loaded graphs.

The national importer indexes the source once using an on-disk node-location index and a SQLite R-tree; region graph builds no longer reopen the national PBF. Both vehicle and walking graphs share the source index. Overlapping public rectangles are recursively subdivided when their graph exceeds the existing limits. The graph builder retains the original restrictions, access checks, provenance and SHA-256 verification. An oversized minimum-size rectangle is counted as excluded. A publisher `.poly` file is checked for full rectangle coverage; regions outside it remain incomplete. The catalogue builder rejects a spatial cell exceeding 256 manifests or 256 KiB.

```sh
.geologkit-osm/venv/bin/python scripts/osm/stage-national.py \
  .geologkit-osm/japan-261218.osm.pbf \
  --database .geologkit-osm/japan-spatial.sqlite \
  --source-uri https://download.geofabrik.de/asia/japan-261218.osm.pbf \
  --index sparse_file_array,.geologkit-osm/japan-nodes.idx
.geologkit-osm/venv/bin/python scripts/osm/build-spatial-graphs.py \
  --database .geologkit-osm/japan-spatial.sqlite \
  --coverage-poly .geologkit-osm/japan.poly \
  --output .geologkit-osm/r2-national --skip-catalog
python3 scripts/osm/pack-spatial-graphs.py .geologkit-osm/r2-national/manifests \
  .geologkit-osm/r2-national .geologkit-osm/r2-packed-national
python3 scripts/osm/publish-packed-graphs.py .geologkit-osm/r2-packed-national \
  --bucket geologkit-prod-exports --jobs 4
```

Confirm the publisher checksum and matching extract boundary before staging. The local index may be restarted with the same source bytes; region builds keep completed grid-cell progress. The packer validates raw graph checksums and compresses each graph and cell catalogue into independent gzip members within content-addressed packs of at most 32 MiB. The API retrieves the required members with R2 byte-range requests, validates their lengths and raw SHA-256 hashes, and bounds decompression. The publisher validates all referenced packs, checks every raw graph and catalogue, uses `cf` dry-run for each mutation, reads back immutable packs, and only then updates regional pointers. Run one publisher at a time per target dataset.

To update the nationwide index, download a new dated Geofabrik extract and its matching boundary, verify the source checksum, and use distinct output directories for the new snapshot. Publish only after the build and validation steps complete. Previously published immutable objects remain available. The monthly batch below automates this process.

On 2026-12-20, the spatial pipeline indexed the public Tokyo extract (279,069 eligible ways and 1,645 restrictions). It emitted two bounded Tokyo Bay East graphs spanning two spatial cells; all four objects were added to the private production R2 and read back byte-for-byte.

The first national publication completed on 2026-12-20 using the checksum-verified Geofabrik Japan PBF dated 2026-12-18. It generated 336,688 bounded vehicle and walking graphs over 79,748 indexed cells in 354 regions. Six minimum-size oversized subregions were excluded. All 291 graph packs, 354 catalogue packs and 354 regional pointers were verified by R2 readback; the published objects total approximately 10.04 GB. The local refresh baseline records the source checksums and publication timestamp.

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

## Monthly national refresh

Run the batch on a host with about 100 GB of free disk space and the pinned `osmium==4.3.0` dependency installed in `.geologkit-osm/venv`. It selects the newest dated Japan extract with a checksum on Geofabrik's public index, resumes its download, verifies the MD5 before indexing, calculates the SHA-256 for provenance, builds and packs the snapshot, and publishes with the `cf` dry-run and read-back checks above. Regional pointers are written only after every immutable object passes validation. The batch takes a lock to prevent overlapping runs and records the source hashes after successful publication, so subsequent runs skip unchanged data. Each completed phase is checkpointed. Failed snapshots remain available for diagnosis. Successful runs retain the dated source and compressed packs locally and remove the generated raw graph and spatial-index working files from their own snapshot directory.

Schedule this command monthly on the machine that holds the source index and working disk:

```sh
python3 scripts/osm/refresh-national.py --check
python3 scripts/osm/refresh-national.py
```

The user-level macOS `launchd` job `com.geologkit.osm-refresh` runs at 03:00 on the first day of each month in the host's timezone. Register it on the build host after checking that the `cf` credentials work without an interactive prompt.

```sh
python3 scripts/osm/write-refresh-launchagent.py /tmp/com.geologkit.osm-refresh.plist
mkdir -p ~/Library/LaunchAgents
install -m 600 /tmp/com.geologkit.osm-refresh.plist ~/Library/LaunchAgents/com.geologkit.osm-refresh.plist
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.geologkit.osm-refresh.plist
launchctl print "gui/$(id -u)/com.geologkit.osm-refresh"
```

The machine must be logged in and connected for the build and upload. macOS runs a missed calendar event after waking from sleep. Logs and per-snapshot status are stored in `.geologkit-osm/refresh/`. The Worker continues serving the current R2 index while the next snapshot is being built.
