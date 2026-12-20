#!/usr/bin/env python3
"""Build a small, bounded GeoLogKit road graph from a locally obtained OSM extract.

No requests are made to OSM or routing services. The caller selects the public
map extent; the input contains map data only, never logger telemetry.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import pathlib
import re
import sys
from dataclasses import dataclass
from typing import Iterable

MAX_NODES = 2000
MAX_EDGES = 5000
MAX_BYTES = 512 * 1024
ROAD_TYPES = {
    "motorway", "motorway_link", "trunk", "trunk_link", "primary", "primary_link",
    "secondary", "secondary_link", "tertiary", "tertiary_link", "unclassified",
    "residential", "living_street", "service",
}
WALK_TYPES = {
    "pedestrian", "footway", "path", "steps", "living_street", "residential",
    "service", "unclassified", "tertiary", "tertiary_link", "secondary",
    "secondary_link", "primary", "primary_link", "trunk", "trunk_link", "track",
}
ALLOWED_ACCESS = {"yes", "designated", "permissive", "official"}
DENIED_ACCESS = {"no", "private", "destination", "customers", "delivery", "agricultural", "forestry", "permit"}


@dataclass(frozen=True)
class Bounds:
    west: float
    south: float
    east: float
    north: float

    @classmethod
    def parse(cls, raw: str) -> Bounds:
        values = [float(value) for value in raw.split(",")]
        if len(values) != 4 or not all(math.isfinite(value) for value in values):
            raise ValueError("bounds must contain four finite coordinates")
        west, south, east, north = values
        if not (-180 <= west < east <= 180 and -90 <= south < north <= 90):
            raise ValueError("invalid WGS84 bounds")
        return cls(west, south, east, north)

    def contains(self, point: tuple[float, float]) -> bool:
        return self.west <= point[0] <= self.east and self.south <= point[1] <= self.north

    def as_list(self) -> list[float]:
        return [self.west, self.south, self.east, self.north]


def distance_m(a: tuple[float, float], b: tuple[float, float]) -> float:
    lat1, lat2 = math.radians(a[1]), math.radians(b[1])
    dlat, dlon = lat2 - lat1, math.radians(b[0] - a[0])
    h = math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2
    return 6371000 * 2 * math.atan2(math.sqrt(min(1, h)), math.sqrt(max(0, 1 - h)))


def mode_access(tags: dict[str, str], mode: str) -> tuple[bool, bool]:
    """Return (eligible, unresolved restriction). Unknown tags stay conservative."""
    highway = tags.get("highway", "")
    if tags.get("area") == "yes" or highway in {"construction", "proposed", "raceway"}:
        return False, False
    if mode == "road_vehicle":
        if highway not in ROAD_TYPES:
            return False, highway == "road"
        keys = ("motorcar", "motor_vehicle", "vehicle", "access")
    else:
        if highway not in WALK_TYPES or tags.get("motorroad") == "yes":
            return False, highway == "road"
        keys = ("foot", "access")
    if any(tags.get(f"{key}:conditional") for key in keys):
        return False, True
    access = next((tags[key] for key in keys if key in tags), None)
    if access in DENIED_ACCESS:
        return False, access != "no" and access != "private"
    if access is not None and access not in ALLOWED_ACCESS:
        return False, True
    return True, False


def direction(tags: dict[str, str], mode: str) -> str | None:
    if mode == "walking":
        value = tags.get("oneway:foot", "no")
        if tags.get("oneway:foot:conditional"):
            return None
    else:
        if tags.get("oneway:conditional") or tags.get("oneway:motor_vehicle:conditional"):
            return None
        value = tags.get("oneway:motor_vehicle", tags.get("oneway", ""))
        if not value and (tags.get("junction") == "roundabout" or tags.get("highway") == "motorway"):
            value = "yes"
    if value in {"", "no", "false", "0"}:
        return "both"
    if value in {"yes", "true", "1"}:
        return "forward"
    if value == "-1":
        return "reverse"
    return None


def intersects(a: tuple[float, float], b: tuple[float, float], bounds: Bounds) -> bool:
    return (
        max(a[0], b[0]) >= bounds.west and min(a[0], b[0]) <= bounds.east
        and max(a[1], b[1]) >= bounds.south and min(a[1], b[1]) <= bounds.north
    )


class GraphBuilder:
    def __init__(self, bounds: Bounds, mode: str) -> None:
        self.bounds = bounds
        self.mode = mode
        self.nodes: dict[str, tuple[float, float]] = {}
        self.edges: list[dict[str, object]] = []
        self.included_ways: dict[int, list[dict[str, object]]] = {}
        self.incomplete_reasons: set[str] = set()
        self.restrictions: list[dict[str, object]] = []

    def add_way(self, way_id: int, tags: dict[str, str], references: Iterable[tuple[int, tuple[float, float] | None]]) -> None:
        eligible, unresolved = mode_access(tags, self.mode)
        if not eligible and not unresolved:
            return
        refs = list(references)
        known = [coord for _, coord in refs if coord is not None]
        if not known or not any(self.bounds.contains(p) for p in known):
            # A long edge can cross the requested rectangle without an in-bounds node.
            if not any(intersects(a, b, self.bounds) for a, b in zip(known, known[1:])):
                return
        if unresolved:
            self.incomplete_reasons.add("unsupported_access_or_conditional_road")
            return
        road_direction = direction(tags, self.mode)
        if road_direction is None:
            self.incomplete_reasons.add("unsupported_direction")
            return
        if any(coord is None for _, coord in refs):
            self.incomplete_reasons.add("missing_node_location")
        edges_for_way = []
        for index, ((start_id, a), (end_id, b)) in enumerate(zip(refs, refs[1:])):
            if a is None or b is None or start_id == end_id:
                continue
            # Do not invent an intersection with the clipping rectangle. Routes
            # reaching its edge remain subject to the coverage guard in the API.
            if not (self.bounds.contains(a) and self.bounds.contains(b)):
                continue
            length = distance_m(a, b)
            if length <= 0 or length > 100000:
                self.incomplete_reasons.add("invalid_road_segment")
                continue
            start, end = f"n{start_id}", f"n{end_id}"
            self.nodes[start], self.nodes[end] = a, b
            # Distinct directed arcs keep the incoming edge of an OSM turn
            # restriction unambiguous, even on bidirectional ways.
            arcs = []
            if road_direction in {"forward", "both"}:
                arcs.append(("f", start, end))
            if road_direction in {"reverse", "both"}:
                arcs.append(("r", end, start))
            for suffix, source, target in arcs:
                edge = {"id": f"w{way_id}-{index}-{suffix}", "from": source, "to": target,
                        "distance_m": round(length, 3), "direction": "forward"}
                self.edges.append(edge)
                edges_for_way.append(edge)
            if len(self.nodes) > MAX_NODES or len(self.edges) > MAX_EDGES:
                raise ValueError("graph exceeds GeoLogKit bounds; use a smaller public map extent")
        if edges_for_way:
            self.included_ways[way_id] = edges_for_way

    def add_restriction(self, tags: dict[str, str], members: list[tuple[str, int, str]]) -> None:
        if tags.get("type") != "restriction":
            return
        if self.mode == "walking" and not tags.get("restriction:foot"):
            return
        exceptions = set(tags.get("except", "").split(";"))
        if ({"motorcar", "motor_vehicle", "vehicle"} & exceptions and self.mode == "road_vehicle") or ("foot" in exceptions and self.mode == "walking"):
            return
        from_ids = [ref for kind, ref, role in members if kind == "w" and role == "from"]
        to_ids = [ref for kind, ref, role in members if kind == "w" and role == "to"]
        if not any(ref in self.included_ways for ref in from_ids + to_ids):
            return
        # The graph wire format explicitly carries node-based restrictions.
        # Via-way, conditional and multi-via rules remain unresolved.
        via = [ref for kind, ref, role in members if kind == "n" and role == "via"]
        restriction = tags.get("restriction:foot" if self.mode == "walking" else "restriction:motorcar", tags.get("restriction", ""))
        if (len(from_ids) != 1 or len(to_ids) != 1 or len(via) != 1
                or any(role == "via" and kind != "n" for kind, _, role in members)
                or any("conditional" in key for key in tags)
                or not restriction.startswith(("no_", "only_"))):
            self.incomplete_reasons.add("unsupported_turn_restriction")
            return
        node = f"n{via[0]}"
        if node not in self.nodes:
            return
        def incoming(edge: dict[str, object]) -> bool:
            return edge["to"] == node
        def outgoing(edge: dict[str, object]) -> bool:
            return edge["from"] == node
        from_edges = [str(edge["id"]) for edge in self.included_ways.get(from_ids[0], []) if incoming(edge)]
        to_edges = [str(edge["id"]) for edge in self.included_ways.get(to_ids[0], []) if outgoing(edge)]
        if not from_edges:
            return
        if not to_edges:
            # An only-turn leading outside coverage cannot safely imply a route.
            if restriction.startswith("only_"):
                self.incomplete_reasons.add("turn_restriction_leaves_coverage")
            return
        if from_ids == to_ids or len(from_edges) != 1 or len(to_edges) != 1:
            self.incomplete_reasons.add("ambiguous_turn_restriction")
            return
        self.restrictions.append({"via_node": node, "from_edges": sorted(from_edges),
                                  "to_edges": sorted(to_edges), "kind": "no" if restriction.startswith("no_") else "only"})

    def graph(self, provenance: dict[str, str], coverage_confirmed: bool) -> dict[str, object]:
        if not coverage_confirmed:
            self.incomplete_reasons.add("source_coverage_unconfirmed")
        if len(self.nodes) < 2 or not self.edges:
            raise ValueError("no eligible OSM roads in bounds")
        return {
            "complete_search": not self.incomplete_reasons,
            "provenance": provenance,
            "nodes": [{"id": key, "coordinate": list(value)} for key, value in sorted(self.nodes.items())],
            "edges": sorted(self.edges, key=lambda edge: str(edge["id"])),
            **({"turn_restrictions": self.restrictions} if self.restrictions else {}),
        }


def sha256_file(path: pathlib.Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=pathlib.Path, help="local OSM PBF or XML")
    parser.add_argument("--bbox", required=True, type=Bounds.parse, help="west,south,east,north public map bounds")
    parser.add_argument("--mode", required=True, choices=["road_vehicle", "walking"])
    parser.add_argument("--dataset-id", required=True)
    parser.add_argument("--version", help="source snapshot date/version when the extract header has no timestamp")
    parser.add_argument("--source-uri", required=True, help="HTTPS public map extract URL")
    parser.add_argument("--coverage-confirmed", action="store_true", help="assert public extract coverage of entire bbox, after inspecting source polygon")
    parser.add_argument("--index", default="flex_mem", help="pyosmium location index (disk index for larger extracts)")
    parser.add_argument("--output", type=pathlib.Path, required=True, help="graph JSON output (manifest next to it)")
    args = parser.parse_args()
    if not args.source_uri.startswith("https://") or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,119}", args.dataset_id):
        parser.error("valid dataset ID and HTTPS source URI required")
    try:
        import osmium
    except ImportError:
        parser.error("Install osmium (see docs/osm-road-data.md)")
    with osmium.io.Reader(str(args.source)) as reader:
        header = reader.header()
        timestamp = header.get("osmosis_replication_timestamp")
        source_box = header.box()
    version = timestamp or args.version
    if not version or len(version) > 120:
        parser.error("source snapshot version missing; supply --version")
    if timestamp and args.version and args.version != timestamp:
        parser.error(f"source header timestamp is {timestamp}; supply that exact version or omit --version")
    if args.coverage_confirmed and source_box.valid():
        if not (source_box.bottom_left.lon <= args.bbox.west < args.bbox.east <= source_box.top_right.lon and
                source_box.bottom_left.lat <= args.bbox.south < args.bbox.north <= source_box.top_right.lat):
            parser.error("requested bounds exceed the source extract header bounding box")
    builder = GraphBuilder(args.bbox, args.mode)

    class Handler(osmium.SimpleHandler):
        def way(self, way):
            if "highway" not in way.tags:
                return
            tags = dict(way.tags)
            eligible, unresolved = mode_access(tags, args.mode)
            if not eligible and not unresolved:
                return
            builder.add_way(way.id, tags, (
                (node.ref, (node.lon, node.lat) if node.location.valid() else None) for node in way.nodes
            ))

        def relation(self, relation):
            if relation.tags.get("type") == "restriction":
                builder.add_restriction(dict(relation.tags), [(m.type, m.ref, m.role) for m in relation.members])

    try:
        handler = Handler()
        handler.apply_file(str(args.source), locations=True, idx=args.index)
        source_hash = sha256_file(args.source)
        provenance = {"dataset_id": args.dataset_id, "dataset_version": version,
                      "source_uri": args.source_uri, "license": "ODbL-1.0",
                      "attribution": "© OpenStreetMap contributors (https://www.openstreetmap.org/copyright)"}
        data = builder.graph(provenance, args.coverage_confirmed)
        graph_bytes = json.dumps(data, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
        if len(graph_bytes) > MAX_BYTES:
            raise ValueError("graph JSON exceeds GeoLogKit 512 KiB limit")
        graph_hash = hashlib.sha256(graph_bytes).hexdigest()
        manifest = {"schema_version": 1, "dataset_id": args.dataset_id, "mode": args.mode,
                    "bounds": args.bbox.as_list(), "graph_sha256": graph_hash, "graph_bytes": len(graph_bytes),
                    "source_sha256": source_hash, "provenance": provenance,
                    "incomplete_reasons": sorted(builder.incomplete_reasons),
                    "node_count": len(builder.nodes), "edge_count": len(builder.edges)}
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_bytes(graph_bytes)
        args.output.with_suffix(".manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
        print(f"{args.dataset_id}: {len(builder.nodes)} nodes, {len(builder.edges)} edges, {len(graph_bytes)} bytes; complete={data['complete_search']}")
        if builder.incomplete_reasons:
            print("Incomplete: " + ", ".join(sorted(builder.incomplete_reasons)))
        return 0
    except (ValueError, RuntimeError, OSError) as error:
        print(f"OSM graph build failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
