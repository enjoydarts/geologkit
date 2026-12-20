# GNSS gap recovery

GNSS gap recovery creates an owner-requested derived track from failed GNSS records and valid anchors from the same device boot. Original telemetry remains unchanged. Reconstructed geometry is labeled estimated and stays out of measured distance unless the owner enables its display. The evaluator never draws a straight chord to fill a gap.

## Local OSM road datasets

The API loads only datasets already stored in the private `EXPORTS` R2 bucket. It does not download routing data or send device coordinates to an external provider. A bounded catalog lives at `roads/osm/v1/catalog.json`; each immutable graph object is stored at `roads/osm/v1/<dataset_id>/<graph_sha256>.json`. The API verifies object size, SHA-256, graph schema and provenance before use.

Catalog entries identify a mode (`road_vehicle` or `walking`), coverage bounds, source hash, graph hash, byte and optional node/edge counts, and provenance including source URI, dataset version, license and attribution. Graphs include nodes, directed or bidirectional edges, a `complete_search` declaration and optional via-node `no`/`only` turn restrictions. Importers must mark search incomplete when unsupported restrictions or omitted graph data can affect a result. Both anchors and their accuracy margins must fit inside the catalog coverage bounds. Out-of-coverage, incomplete, corrupt or ambiguous inputs remain unresolved.

The owner selects a compatible local dataset and explicitly starts an evaluation from the tracks page. Dataset selection is advisory to a deterministic, bounded local graph search; it is not a claim that the resulting path was traveled. Dataset attribution and license remain visible with the selection. Dataset imports should preserve the source's required attribution and license terms.

## Evidence and limits

The evaluator requires same-device, same-boot GNSS anchors, known observation times, bounded gap length, eligible travel mode, plausible geometry and speed, complete candidate search, and a clear margin over alternatives. It does not infer a route from two coordinates alone when evidence is insufficient. The current implementation does not use inertial dead reckoning, continuous activity data, public routing APIs or external route queries.

## Validation

Synthetic API fixtures cover accepted paths, ambiguity, turn restrictions, incomplete coverage and unresolved inputs. These tests do not establish real-world route accuracy. Before relying on estimates, compare repeated clear-sky, urban-obstruction and known-tunnel routes against a reference, including outage length, lateral error, uncertainty, false tunnel classifications and reacquisition. No tunnel route or recovery accuracy has been measured with this device. Keep all inferred paths visibly separate from recorded locations.
