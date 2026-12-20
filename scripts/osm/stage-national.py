#!/usr/bin/env python3
"""Index a public OSM extract once for repeatable, bounded spatial graph builds."""

from __future__ import annotations

import argparse
import importlib.util
import json
import pathlib
import sqlite3
import sys

SPEC = importlib.util.spec_from_file_location(
    "geologkit_graph_builder", pathlib.Path(__file__).with_name("build-route-graph.py")
)
assert SPEC and SPEC.loader
builder = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = builder
SPEC.loader.exec_module(builder)


def create_schema(db: sqlite3.Connection) -> None:
    db.executescript("""
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ways(id INTEGER PRIMARY KEY,tags_json TEXT NOT NULL,refs_json TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS way_bounds USING rtree(id,west,east,south,north);
      CREATE TABLE IF NOT EXISTS restrictions(id INTEGER PRIMARY KEY,tags_json TEXT NOT NULL,members_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS restriction_ways(way_id INTEGER NOT NULL,restriction_id INTEGER NOT NULL,PRIMARY KEY(way_id,restriction_id));
    """)


def stage(
    source: pathlib.Path,
    database: pathlib.Path,
    source_uri: str,
    version: str | None,
    index: str,
    batch_size: int = 10000,
) -> None:
    import osmium

    database.parent.mkdir(parents=True, exist_ok=True)
    sha = builder.sha256_file(source)
    with osmium.io.Reader(str(source)) as reader:
        header = reader.header()
        timestamp = header.get("osmosis_replication_timestamp")
        box = header.box()
    snapshot = timestamp or version
    if not snapshot or (timestamp and version and timestamp != version):
        raise ValueError("source snapshot version must match the PBF header")
    source_box = (
        [box.bottom_left.lon, box.bottom_left.lat, box.top_right.lon, box.top_right.lat]
        if box.valid()
        else None
    )
    metadata = {
        "schema_version": "2",
        "source_sha256": sha,
        "source_uri": source_uri,
        "dataset_version": snapshot,
        "source_bounds": json.dumps(source_box),
    }
    with sqlite3.connect(database) as db:
        create_schema(db)
        previous = dict(db.execute("SELECT key,value FROM meta"))
        if previous and any(
            previous.get(key) != value for key, value in metadata.items()
        ):
            raise ValueError("staging database belongs to a different source or schema")
        if previous.get("complete") == "true":
            print("Verified existing complete spatial index", flush=True)
            return
        # A retry scans the same verified source and idempotently replaces rows;
        # the database remains unreadable to the renderer until complete.
        db.executemany("INSERT OR REPLACE INTO meta VALUES(?,?)", metadata.items())
        db.commit()

        class Handler(osmium.SimpleHandler):
            def __init__(self):
                super().__init__()
                self.ways = 0
                self.relations = 0
                self.unlocated = 0
                self.pending = 0

            def flush(self):
                db.commit()
                self.pending = 0
                print(
                    f"Indexed {self.ways:,} eligible ways, {self.relations:,} restrictions",
                    flush=True,
                )

            def way(self, way):
                if "highway" not in way.tags:
                    return
                tags = dict(way.tags)
                if not any(
                    any(builder.mode_access(tags, mode))
                    for mode in ("road_vehicle", "walking")
                ):
                    return
                refs = [
                    (node.ref, (node.lon, node.lat) if node.location.valid() else None)
                    for node in way.nodes
                ]
                known = [coordinate for _, coordinate in refs if coordinate is not None]
                if not known:
                    self.unlocated += 1
                    return
                west, east = min(p[0] for p in known), max(p[0] for p in known)
                south, north = min(p[1] for p in known), max(p[1] for p in known)
                db.execute(
                    "INSERT OR REPLACE INTO ways VALUES(?,?,?)",
                    (
                        way.id,
                        json.dumps(tags, separators=(",", ":")),
                        json.dumps(refs, separators=(",", ":")),
                    ),
                )
                db.execute(
                    "INSERT OR REPLACE INTO way_bounds VALUES(?,?,?,?,?)",
                    (way.id, west, east, south, north),
                )
                self.ways += 1
                self.pending += 1
                if self.pending >= batch_size:
                    self.flush()

            def relation(self, relation):
                if relation.tags.get("type") != "restriction":
                    return
                tags = dict(relation.tags)
                members = [
                    (member.type, member.ref, member.role)
                    for member in relation.members
                ]
                db.execute(
                    "INSERT OR REPLACE INTO restrictions VALUES(?,?,?)",
                    (
                        relation.id,
                        json.dumps(tags, separators=(",", ":")),
                        json.dumps(members, separators=(",", ":")),
                    ),
                )
                db.executemany(
                    "INSERT OR IGNORE INTO restriction_ways VALUES(?,?)",
                    (
                        (ref, relation.id)
                        for kind, ref, role in members
                        if kind == "w" and role in ("from", "to", "via")
                    ),
                )
                self.relations += 1
                self.pending += 1
                if self.pending >= batch_size:
                    self.flush()

        handler = Handler()
        handler.apply_file(str(source), locations=True, idx=index)
        db.executemany(
            "INSERT OR REPLACE INTO meta VALUES(?,?)",
            [("unlocated_ways", str(handler.unlocated)), ("complete", "true")],
        )
        handler.flush()
        db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        print(f"Complete spatial index, source SHA-256 {sha}", flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=pathlib.Path)
    parser.add_argument("--database", type=pathlib.Path, required=True)
    parser.add_argument("--source-uri", required=True)
    parser.add_argument("--version")
    parser.add_argument("--index", default="flex_mem")
    parser.add_argument("--batch-size", type=int, default=10000)
    args = parser.parse_args()
    if (
        not args.source.is_file()
        or args.batch_size < 100
        or not args.source_uri.startswith("https://")
    ):
        parser.error("source file, HTTPS provenance and batch size >=100 required")
    try:
        stage(
            args.source,
            args.database,
            args.source_uri,
            args.version,
            args.index,
            args.batch_size,
        )
    except (ValueError, OSError, sqlite3.Error, RuntimeError, ImportError) as error:
        parser.exit(1, f"Staging failed: {error}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
