#!/usr/bin/env python3
"""Pack validated OSM graphs and spatial catalogues into deterministic v3 R2 objects."""

from __future__ import annotations

import argparse
from contextlib import closing
import gzip
import hashlib
import json
import math
import os
import pathlib
import re
import sqlite3
import tempfile

MAX_PACK = 32 * 1024 * 1024
MAX_GRAPH = 512 * 1024
MAX_CATALOG = 256 * 1024
MAX_ITEMS = 256
CELL_SCALE = 40
CELLS_PER_REGION = 20
IDENTIFIER = re.compile(r"[a-z0-9._-]{1,120}")
SHA256 = re.compile(r"[0-9a-f]{64}")


def canon(value):
    return json.dumps(
        value, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf8")


def sha(data):
    return hashlib.sha256(data).hexdigest()


def atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as file:
            file.write(data)
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


class PackWriter:
    """Buffer at most one pack, releasing member references after writing it."""

    def __init__(self, output, kind, store):
        self.output = output
        self.kind = kind
        self.store = store
        self.buffer = bytearray()
        self.members = []

    def add(self, identifier, raw):
        compressed = gzip.compress(raw, compresslevel=6, mtime=0)
        if len(compressed) > MAX_PACK:
            raise ValueError(f"member exceeds pack size: {identifier}")
        if self.buffer and len(self.buffer) + len(compressed) > MAX_PACK:
            self.flush()
        self.members.append(
            (identifier, len(self.buffer), len(compressed), len(raw), sha(raw))
        )
        self.buffer.extend(compressed)

    def flush(self):
        if not self.buffer:
            return
        digest = sha(self.buffer)
        size = len(self.buffer)
        path = self.output / f"roads/osm/v3/{self.kind}/{digest}.bin"
        atomic(path, self.buffer)
        for identifier, offset, length, raw_size, raw_sha in self.members:
            self.store(
                identifier,
                {
                    "sha256": digest,
                    "bytes": size,
                    "offset": offset,
                    "length": length,
                    "raw_bytes": raw_size,
                    "raw_sha256": raw_sha,
                },
            )
        self.buffer.clear()
        self.members.clear()


def validated_graph(manifest, graph_root):
    identifier = manifest["dataset_id"]
    digest = manifest["graph_sha256"]
    size = manifest["graph_bytes"]
    if (
        not isinstance(identifier, str)
        or not IDENTIFIER.fullmatch(identifier)
        or not isinstance(digest, str)
        or not SHA256.fullmatch(digest)
        or type(size) is not int
        or not 0 < size <= MAX_GRAPH
    ):
        raise ValueError("invalid graph identifier, SHA-256 or size")
    graph = graph_root / f"roads/osm/v1/{identifier}/{digest}.json"
    if not graph.is_file() or graph.stat().st_size != size:
        raise ValueError(f"graph size mismatch: {graph}")
    raw = graph.read_bytes()
    if len(raw) != size or sha(raw) != digest:
        raise ValueError(f"graph checksum mismatch: {graph}")
    return raw


def intersecting_cells(bounds):
    west, south, east, north = bounds
    if (
        not all(math.isfinite(p) for p in bounds)
        or not -180 <= west < east <= 180
        or not -90 <= south < north <= 90
    ):
        raise ValueError("invalid graph bounds")
    # Bounds are inclusive, including a cell touching a maximum edge.
    for x in range(math.floor(west * CELL_SCALE), math.floor(east * CELL_SCALE) + 1):
        for y in range(math.floor(south * CELL_SCALE), math.floor(north * CELL_SCALE) + 1):
            yield x // CELLS_PER_REGION, y // CELLS_PER_REGION, x, y


def build(manifest_dir, graph_root, out):
    out.mkdir(parents=True, exist_ok=True)
    # A disk-backed index avoids holding the nationwide manifests or graph refs in memory.
    with tempfile.TemporaryDirectory(dir=out) as temporary, closing(
        sqlite3.connect(pathlib.Path(temporary) / "index.sqlite")
    ) as db:
        db.execute("PRAGMA journal_mode=OFF")
        db.execute("PRAGMA synchronous=OFF")
        db.executescript(
            """
            CREATE TABLE datasets(id TEXT PRIMARY KEY, payload TEXT NOT NULL);
            CREATE TABLE cells(
                rx INTEGER,ry INTEGER,x INTEGER,y INTEGER,id TEXT,
                PRIMARY KEY(rx,ry,x,y,id)
            ) WITHOUT ROWID;
            """
        )

        def store_graph(identifier, reference):
            item = json.loads(
                db.execute("SELECT payload FROM datasets WHERE id=?", (identifier,)).fetchone()[0]
            )
            item["graph_pack"] = {
                key: reference[key] for key in ("sha256", "bytes", "offset", "length")
            }
            db.execute(
                "UPDATE datasets SET payload=? WHERE id=?", (canon(item), identifier)
            )

        graph_writer = PackWriter(out, "graphs", store_graph)
        count = 0
        for path in sorted(manifest_dir.glob("*.json")):
            item = json.loads(path.read_bytes())
            raw = validated_graph(item, graph_root)
            identifier = item["dataset_id"]
            db.execute("INSERT INTO datasets VALUES(?,?)", (identifier, canon(item)))
            db.executemany(
                "INSERT INTO cells VALUES(?,?,?,?,?)",
                ((*cell, identifier) for cell in intersecting_cells(item["bounds"])),
            )
            graph_writer.add(identifier, raw)
            count += 1
            if count % 10000 == 0:
                db.commit()
                print(f"Packed {count} graphs", flush=True)
        if count == 0:
            raise ValueError("no source manifests")
        graph_writer.flush()
        db.commit()

        regions = db.execute(
            "SELECT DISTINCT rx,ry FROM cells ORDER BY rx,ry"
        ).fetchall()
        for rx, ry in regions:
            references = {}
            catalog_writer = PackWriter(out, "catalogs", references.__setitem__)
            cells = db.execute(
                "SELECT DISTINCT x,y FROM cells WHERE rx=? AND ry=? ORDER BY x,y",
                (rx, ry),
            )
            for x, y in cells:
                items = [
                    json.loads(row[0])
                    for row in db.execute(
                        """SELECT payload FROM cells JOIN datasets USING(id)
                        WHERE rx=? AND ry=? AND x=? AND y=? ORDER BY id LIMIT ?""",
                        (rx, ry, x, y, MAX_ITEMS + 1),
                    )
                ]
                raw = canon({"schema_version": 1, "datasets": items})
                if len(items) > MAX_ITEMS or len(raw) > MAX_CATALOG:
                    raise ValueError(f"cell exceeds catalogue limits: {x}_{y}")
                catalog_writer.add(f"{x}_{y}", raw)
            catalog_writer.flush()
            pointer = canon({"schema_version": 3, "cells": references})
            if len(pointer) > MAX_CATALOG:
                raise ValueError(f"region pointer exceeds limit: {rx}_{ry}")
            atomic(out / f"roads/osm/v3/regions/{rx}_{ry}.json", pointer)
        print(f"Complete: {count} graphs, {len(regions)} regional pointers", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifests", type=pathlib.Path)
    parser.add_argument("graph_root", type=pathlib.Path)
    parser.add_argument("output", type=pathlib.Path)
    args = parser.parse_args()
    build(args.manifests, args.graph_root, args.output)


if __name__ == "__main__":
    main()
