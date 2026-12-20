#!/usr/bin/env python3
"""Extract bounded, public OSM railway line geometry from a local PBF or XML."""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import math
import pathlib
import sys

SPEC = importlib.util.spec_from_file_location(
    "geologkit_graph_builder", pathlib.Path(__file__).with_name("build-route-graph.py")
)
assert SPEC and SPEC.loader
builder = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = builder
SPEC.loader.exec_module(builder)
Bounds = builder.Bounds
RAILWAY_TYPES = {"rail", "light_rail", "subway", "tram", "narrow_gauge", "monorail"}
INACTIVE_TYPES = {"construction", "proposed", "disused", "abandoned", "razed"}
MAX_WAYS = 20_000
MAX_SEGMENTS = 100_000
MAX_BYTES = 4 * 1024 * 1024


def intersects(a: tuple[float, float], b: tuple[float, float], bounds: Bounds) -> bool:
    """Inclusive segment/rectangle intersection using Liang-Barsky clipping."""
    low, high = 0.0, 1.0
    for start, end, minimum, maximum in (
        (a[0], b[0], bounds.west, bounds.east),
        (a[1], b[1], bounds.south, bounds.north),
    ):
        delta = end - start
        if delta == 0:
            if not minimum <= start <= maximum:
                return False
            continue
        enter, leave = sorted(((minimum - start) / delta, (maximum - start) / delta))
        low, high = max(low, enter), min(high, leave)
        if low > high:
            return False
    return True


class Extractor:
    def __init__(self, bounds: Bounds) -> None:
        self.bounds = bounds
        self.lines: list[dict[str, object]] = []
        self.excluded: dict[str, int] = {}
        self.segment_count = 0
        self.source_bounds = None

    def count_excluded(self, reason: str) -> None:
        self.excluded[reason] = self.excluded.get(reason, 0) + 1

    def add_way(self, way_id: int, tags: dict[str, str], refs: list[tuple[int, tuple[float, float] | None]]) -> None:
        railway = tags.get("railway", "")
        if railway not in RAILWAY_TYPES | INACTIVE_TYPES:
            return
        points = [point for _, point in refs]
        valid = [point if point is not None and all(math.isfinite(v) for v in point)
                 and -180 <= point[0] <= 180 and -90 <= point[1] <= 90 else None for point in points]
        touches = any(self.bounds.contains(point) for point in valid if point is not None) or any(
            a is not None and b is not None and intersects(a, b, self.bounds) for a, b in zip(valid, valid[1:])
        )
        inactive = railway in INACTIVE_TYPES or bool(tags.get("construction")) or any(
            tags.get(key) == "yes" for key in ("disused", "abandoned", "razed", "proposed")
        )
        service = tags.get("service") in {"yard", "siding", "spur", "crossover", "turntable"}
        area = tags.get("area") == "yes"
        if inactive or service or area:
            if touches:
                self.count_excluded("non_operational" if inactive else "non_main_service" if service else "non_line_geometry")
            return
        if len(points) < 2 or any(point is None for point in points):
            self.count_excluded("missing_node_location")
            return
        if any(point is None for point in valid):
            self.count_excluded("invalid_coordinate")
            return
        segments = []
        for i, (a, b) in enumerate(zip(points, points[1:])):
            if not intersects(a, b, self.bounds):
                continue
            if a == b or refs[i][0] == refs[i + 1][0]:
                self.count_excluded("invalid_segment")
                continue
            segments.append({"from": [refs[i][0], *a], "to": [refs[i + 1][0], *b]})
            self.segment_count += 1
            if self.segment_count > MAX_SEGMENTS:
                raise ValueError("rail geometry exceeds configured segment limit")
        if not segments:
            return
        self.lines.append({"way_id": way_id, "railway": railway, "segments": segments})
        if len(self.lines) > MAX_WAYS:
            raise ValueError("rail geometry exceeds configured way or segment limit")

    def document(self, source: pathlib.Path, source_uri: str, version: str, coverage_confirmed: bool) -> tuple[dict[str, object], str]:
        source_sha = builder.sha256_file(source)
        lines = sorted(self.lines, key=lambda line: int(line["way_id"]))
        value: dict[str, object] = {
            "schema_version": 1,
            "bounds": self.bounds.as_list(),
            "source_bounds": self.source_bounds,
            "coverage_confirmed": coverage_confirmed,
            "complete": coverage_confirmed and not any(reason in self.excluded for reason in {"missing_node_location", "invalid_segment", "invalid_coordinate"}),
            "incomplete_reasons": sorted(reason for reason in self.excluded if reason in {"missing_node_location", "invalid_segment", "invalid_coordinate"}) + ([] if coverage_confirmed else ["source_coverage_unconfirmed"]),
            "excluded_counts": dict(sorted(self.excluded.items())),
            "lines": lines,
            "provenance": {"source_uri": source_uri, "dataset_version": version,
                           "source_sha256": source_sha, "license": "ODbL-1.0",
                           "attribution": "© OpenStreetMap contributors (https://www.openstreetmap.org/copyright)"},
        }
        encoded = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
        if len(encoded) > MAX_BYTES:
            raise ValueError("rail geometry exceeds 4 MiB limit")
        return value, hashlib.sha256(encoded).hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=pathlib.Path, help="local OSM PBF or XML")
    parser.add_argument("--bbox", required=True, type=Bounds.parse, help="west,south,east,north")
    parser.add_argument("--source-uri", required=True)
    parser.add_argument("--version", help="required when source header lacks a replication timestamp")
    parser.add_argument("--coverage-confirmed", action="store_true")
    parser.add_argument("--output", type=pathlib.Path, required=True)
    args = parser.parse_args()
    if not args.source_uri.startswith("https://"):
        parser.error("HTTPS public source URI required")
    if args.source.resolve() == args.output.resolve():
        parser.error("output must differ from the input extract")
    try:
        import osmium
    except ImportError:
        parser.error("Install osmium==4.3.0 in the local OSM virtualenv")
    with osmium.io.Reader(str(args.source)) as reader:
        header = reader.header()
        timestamp = header.get("osmosis_replication_timestamp")
        source_box = header.box()
    version = timestamp or args.version
    if not version or len(version) > 120 or (timestamp and args.version and timestamp != args.version):
        parser.error("source snapshot version missing or inconsistent with PBF header")
    if args.coverage_confirmed and not source_box.valid():
        parser.error("coverage confirmation requires valid source header bounds")
    if args.coverage_confirmed and not (
        source_box.bottom_left.lon <= args.bbox.west < args.bbox.east <= source_box.top_right.lon
        and source_box.bottom_left.lat <= args.bbox.south < args.bbox.north <= source_box.top_right.lat
    ):
        parser.error("requested bounds exceed source extract header bounds")
    extractor = Extractor(args.bbox)
    extractor.source_bounds = ([source_box.bottom_left.lon, source_box.bottom_left.lat,
                                source_box.top_right.lon, source_box.top_right.lat]
                               if source_box.valid() else None)

    class Handler(osmium.SimpleHandler):
        def way(self, way):
            railway = way.tags.get("railway", "")
            if railway not in RAILWAY_TYPES | INACTIVE_TYPES:
                return
            extractor.add_way(way.id, dict(way.tags), [
                (node.ref, (node.lon, node.lat) if node.location.valid() else None) for node in way.nodes
            ])

    Handler().apply_file(str(args.source), locations=True)
    document, digest = extractor.document(args.source, args.source_uri, version, args.coverage_confirmed)
    document["geometry_sha256"] = digest
    output = json.dumps(document, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n"
    if len(output.encode()) > MAX_BYTES:
        parser.error("rail geometry including digest exceeds 4 MiB limit")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(output)
    print(json.dumps({"ways": len(document["lines"]), "segments": sum(len(line["segments"]) for line in document["lines"]), "sha256": digest, "complete": document["complete"]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
