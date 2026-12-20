#!/usr/bin/env python3
"""Build bounded overlapping road graphs and spatial R2 catalog shards from a public index."""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import math
import pathlib
import sqlite3
import sys
from collections import defaultdict

SPEC = importlib.util.spec_from_file_location(
    "geologkit_graph_builder", pathlib.Path(__file__).with_name("build-route-graph.py")
)
assert SPEC and SPEC.loader
builder = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = builder
SPEC.loader.exec_module(builder)
Bounds = builder.Bounds
CELL_SCALE = 20
MAX_WAYS = 20000
MAX_CATALOG_BYTES = 256 * 1024


def atomic_json(path: pathlib.Path, value: object) -> bytes:
    data = json.dumps(
        value, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf8")
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_bytes(data)
    temp.replace(path)
    return data


def read_polygon(path: pathlib.Path):
    """Read the publisher's Osmosis .poly rings, including excluded rings."""
    lines = [line.strip() for line in path.read_text().splitlines() if line.strip()]
    rings = []
    i = 1
    while i < len(lines) and lines[i] != "END":
        hole = lines[i].startswith("!")
        i += 1
        ring = []
        while i < len(lines) and lines[i] != "END":
            point = tuple(map(float, lines[i].split()))
            if len(point) != 2 or not all(math.isfinite(v) for v in point):
                raise ValueError("invalid public polygon coordinate")
            ring.append(point)
            i += 1
        if len(ring) < 4 or ring[0] != ring[-1] or i == len(lines):
            raise ValueError("invalid polygon ring")
        rings.append((hole, ring))
        i += 1
    if i != len(lines) - 1 or not any(not hole for hole, _ in rings):
        raise ValueError("invalid polygon terminator")
    return rings


def inside(point, ring):
    x, y = point
    hit = False
    for (ax, ay), (bx, by) in zip(ring, ring[1:]):
        if (ay > y) != (by > y) and x < ax + (y - ay) * (bx - ax) / (by - ay):
            hit = not hit
    return hit


def segment_intersects_rectangle(a, b, bounds):
    # Clip a line segment against both rectangle axes. Touching the boundary
    # is conservatively treated as incomplete source coverage.
    lower, upper = 0.0, 1.0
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
        lower, upper = max(lower, enter), min(upper, leave)
        if lower > upper:
            return False
    return True


def polygon_covers(bounds: Bounds, rings) -> bool:
    corners = [
        (bounds.west, bounds.south),
        (bounds.west, bounds.north),
        (bounds.east, bounds.south),
        (bounds.east, bounds.north),
    ]
    for hole, ring in rings:
        if any(
            segment_intersects_rectangle(a, b, bounds) for a, b in zip(ring, ring[1:])
        ):
            return False
        if hole and any(inside(c, ring) for c in corners):
            return False
    return any(
        not hole and all(inside(c, ring) for c in corners) for hole, ring in rings
    )


def covered(bounds, outer):
    return outer is None or (
        outer[0] <= bounds.west
        and outer[1] <= bounds.south
        and bounds.east <= outer[2]
        and bounds.north <= outer[3]
    )


def spatial_ways(db, bounds):
    return db.execute(
        """SELECT w.id,w.tags_json,w.refs_json FROM way_bounds b JOIN ways w ON w.id=b.id
        WHERE b.west<=? AND b.east>=? AND b.south<=? AND b.north>=? ORDER BY w.id LIMIT ?""",
        (bounds.east, bounds.west, bounds.north, bounds.south, MAX_WAYS + 1),
    ).fetchall()


def build_graph(db, bounds, mode, metadata, confirm, output):
    ways = spatial_ways(db, bounds)
    if len(ways) > MAX_WAYS:
        raise ValueError("graph exceeds spatial way limit")
    if not ways:
        return None
    graph = builder.GraphBuilder(bounds, mode)
    for way_id, tags, refs in ways:
        graph.add_way(
            way_id,
            json.loads(tags),
            [(ref, tuple(p) if p is not None else None) for ref, p in json.loads(refs)],
        )
    if not graph.edges:
        return None
    relation_ids = set()
    way_ids = sorted(graph.included_ways)
    for offset in range(0, len(way_ids), 500):
        ids = way_ids[offset : offset + 500]
        relation_ids.update(
            row[0]
            for row in db.execute(
                f"SELECT DISTINCT restriction_id FROM restriction_ways WHERE way_id IN ({','.join('?' for _ in ids)})",
                ids,
            )
        )
    for relation_id in sorted(relation_ids):
        tags, members = db.execute(
            "SELECT tags_json,members_json FROM restrictions WHERE id=?", (relation_id,)
        ).fetchone()
        graph.add_restriction(json.loads(tags), json.loads(members))
    if int(metadata["unlocated_ways"]):
        graph.incomplete_reasons.add("source_unlocated_ways")
    fingerprint = hashlib.sha256(
        json.dumps(
            [metadata["source_sha256"], mode, bounds.as_list()], separators=(",", ":")
        ).encode()
    ).hexdigest()[:24]
    dataset_id = f"osm-{mode}-{fingerprint}"
    provenance = {
        "dataset_id": dataset_id,
        "dataset_version": metadata["dataset_version"],
        "source_uri": metadata["source_uri"],
        "license": "ODbL-1.0",
        "attribution": "© OpenStreetMap contributors (https://www.openstreetmap.org/copyright)",
    }
    data = graph.graph(provenance, confirm)
    encoded = json.dumps(
        data, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf8")
    if len(encoded) > builder.MAX_BYTES:
        raise ValueError("graph exceeds byte limit")
    sha = hashlib.sha256(encoded).hexdigest()
    manifest = {
        "schema_version": 1,
        "dataset_id": dataset_id,
        "mode": mode,
        "bounds": bounds.as_list(),
        "graph_sha256": sha,
        "graph_bytes": len(encoded),
        "source_sha256": metadata["source_sha256"],
        "provenance": provenance,
        "node_count": len(graph.nodes),
        "edge_count": len(graph.edges),
        "incomplete_reasons": sorted(graph.incomplete_reasons),
    }
    path = output / "roads" / "osm" / "v1" / dataset_id / f"{sha}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists() or path.read_bytes() != encoded:
        tmp = path.with_suffix(".tmp")
        tmp.write_bytes(encoded)
        tmp.replace(path)
    atomic_json(output / "manifests" / f"{dataset_id}.json", manifest)
    return manifest


def expanded(core, extent):
    dx = (core.east - core.west) * 0.25
    dy = (core.north - core.south) * 0.25
    return Bounds(
        max(extent.west, core.west - dx),
        max(extent.south, core.south - dy),
        min(extent.east, core.east + dx),
        min(extent.north, core.north + dy),
    )


def partition(db, core, extent, mode, metadata, confirms, min_size, output):
    bounds = expanded(core, extent)
    try:
        return (
            int(
                build_graph(db, bounds, mode, metadata, confirms(bounds), output)
                is not None
            ),
            0,
        )
    except ValueError as error:
        if "exceeds" not in str(error):
            raise
        if min(core.east - core.west, core.north - core.south) <= min_size + 1e-10:
            return 0, 1
        x = (core.west + core.east) / 2
        y = (core.south + core.north) / 2
        counts = [
            partition(
                db,
                Bounds(w, s, e, n),
                extent,
                mode,
                metadata,
                confirms,
                min_size,
                output,
            )
            for w, e in [(core.west, x), (x, core.east)]
            for s, n in [(core.south, y), (y, core.north)]
        ]
        return sum(c[0] for c in counts), sum(c[1] for c in counts)


def catalog(output):
    cells = defaultdict(list)
    for path in sorted((output / "manifests").glob("*.json")):
        manifest = json.loads(path.read_text())
        graph = (
            output
            / "roads"
            / "osm"
            / "v1"
            / manifest["dataset_id"]
            / f"{manifest['graph_sha256']}.json"
        )
        if (
            graph.stat().st_size != manifest["graph_bytes"]
            or builder.sha256_file(graph) != manifest["graph_sha256"]
        ):
            raise ValueError(f"graph does not match {path.name}")
        w, s, e, n = manifest["bounds"]
        for x in range(math.floor(w * CELL_SCALE), math.floor(e * CELL_SCALE) + 1):
            for y in range(math.floor(s * CELL_SCALE), math.floor(n * CELL_SCALE) + 1):
                cells[(x, y)].append(manifest)
    for (x, y), manifests in cells.items():
        value = {
            "schema_version": 1,
            "datasets": sorted(manifests, key=lambda m: m["dataset_id"]),
        }
        data = json.dumps(
            value, sort_keys=True, separators=(",", ":"), ensure_ascii=False
        ).encode("utf8")
        if len(manifests) > 256 or len(data) > MAX_CATALOG_BYTES:
            raise ValueError(f"cell {x}_{y} exceeds catalogue limits")
    for (x, y), manifests in cells.items():
        atomic_json(
            output / "roads" / "osm" / "v2" / "cells" / f"{x}_{y}.json",
            {
                "schema_version": 1,
                "datasets": sorted(manifests, key=lambda m: m["dataset_id"]),
            },
        )
    return len(cells)


def run(args):
    args.output.mkdir(parents=True, exist_ok=True)
    with (
        sqlite3.connect(f"file:{args.database.resolve()}?mode=ro", uri=True) as db,
        sqlite3.connect(args.output / "progress.sqlite") as progress,
    ):
        metadata = dict(db.execute("SELECT key,value FROM meta"))
        if metadata.get("complete") != "true" or metadata.get("schema_version") != "2":
            raise ValueError("spatial index is incomplete or unsupported")
        source_bounds = json.loads(metadata["source_bounds"])
        if args.bbox:
            extent = args.bbox
        else:
            extent = Bounds(
                *db.execute(
                    "SELECT min(west),min(south),max(east),max(north) FROM way_bounds"
                ).fetchone()
            )
        rings = read_polygon(args.coverage_poly) if args.coverage_poly else []

        def confirms(bounds):
            return covered(bounds, source_bounds) and (
                args.coverage_confirmed or bool(rings and polygon_covers(bounds, rings))
            )

        config = hashlib.sha256(
            json.dumps(
                [
                    metadata,
                    extent.as_list(),
                    args.grid_size,
                    args.min_size,
                    args.mode,
                    args.coverage_confirmed,
                    builder.sha256_file(args.coverage_poly)
                    if args.coverage_poly
                    else None,
                ],
                sort_keys=True,
            ).encode()
        ).hexdigest()
        progress.execute("CREATE TABLE IF NOT EXISTS settings(hash TEXT PRIMARY KEY)")
        saved = progress.execute("SELECT hash FROM settings").fetchone()
        if saved and saved[0] != config:
            raise ValueError(
                "output belongs to different build settings; choose another directory"
            )
        progress.execute("INSERT OR IGNORE INTO settings VALUES(?)", (config,))
        progress.execute(
            "CREATE TABLE IF NOT EXISTS done(x INTEGER,y INTEGER,mode TEXT,graphs INTEGER,skipped INTEGER,PRIMARY KEY(x,y,mode))"
        )
        progress.commit()
        size = args.grid_size
        processed = 0
        for x in range(math.floor(extent.west / size), math.ceil(extent.east / size)):
            for y in range(
                math.floor(extent.south / size), math.ceil(extent.north / size)
            ):
                core = Bounds(
                    max(extent.west, x * size),
                    max(extent.south, y * size),
                    min(extent.east, (x + 1) * size),
                    min(extent.north, (y + 1) * size),
                )
                if core.west >= core.east or core.south >= core.north:
                    continue
                for mode in args.mode:
                    if progress.execute(
                        "SELECT 1 FROM done WHERE x=? AND y=? AND mode=?", (x, y, mode)
                    ).fetchone():
                        continue
                    count, skipped = partition(
                        db,
                        core,
                        extent,
                        mode,
                        metadata,
                        confirms,
                        args.min_size,
                        args.output,
                    )
                    progress.execute(
                        "INSERT INTO done VALUES(?,?,?,?,?)",
                        (x, y, mode, count, skipped),
                    )
                    processed += 1
                    if processed % 100 == 0:
                        progress.commit()
                        print("Processed grid cells:", processed, flush=True)
        progress.commit()
        graphs, skipped = progress.execute(
            "SELECT coalesce(sum(graphs),0),coalesce(sum(skipped),0) FROM done"
        ).fetchone()
        if args.skip_catalog:
            print(
                f"Complete: {graphs} bounded graphs, {skipped} oversized subregions excluded",
                flush=True,
            )
            return
        shards = catalog(args.output)
        print(
            f"Complete: {graphs} bounded graphs, {shards} cells, {skipped} oversized subregions excluded",
            flush=True,
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=pathlib.Path, required=True)
    parser.add_argument("--output", type=pathlib.Path, required=True)
    parser.add_argument("--bbox", type=Bounds.parse)
    parser.add_argument(
        "--mode",
        nargs="+",
        choices=["road_vehicle", "walking"],
        default=["road_vehicle", "walking"],
    )
    parser.add_argument("--grid-size", type=float, default=0.05)
    parser.add_argument("--min-size", type=float, default=0.003125)
    parser.add_argument(
        "--skip-catalog", action="store_true",
        help="generate verified graph manifests for the packed v3 catalogue builder",
    )
    coverage = parser.add_mutually_exclusive_group()
    coverage.add_argument("--coverage-poly", type=pathlib.Path)
    coverage.add_argument(
        "--coverage-confirmed",
        action="store_true",
        help="assert selected public bbox is inside the verified extract boundary",
    )
    args = parser.parse_args()
    if not (0 < args.min_size <= args.grid_size <= 1) or (
        args.coverage_confirmed and not args.bbox
    ):
        parser.error("invalid grid sizes or coverage assertion without a public bbox")
    try:
        run(args)
    except (OSError, ValueError, sqlite3.Error) as error:
        parser.exit(1, f"Graph build failed: {error}\n")


if __name__ == "__main__":
    main()
