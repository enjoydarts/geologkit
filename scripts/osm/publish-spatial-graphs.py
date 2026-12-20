#!/usr/bin/env python3
"""Publish verified public OSM graph objects, then their spatial catalogues using cf."""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import pathlib
import subprocess
import tempfile
import time

MAX_CATALOG_BYTES = 256 * 1024


def cf(args, *, absent_ok=False):
    for attempt in range(3):
        try:
            result = subprocess.run(
                ["cf", *args], capture_output=True, timeout=90, check=False
            )
        except subprocess.TimeoutExpired:
            if attempt == 2:
                raise RuntimeError("Cloudflare request timed out")
        else:
            if result.returncode == 0:
                return result.stdout
            if absent_ok and b"[10007]" in result.stderr and b"404" in result.stderr:
                return None
            if attempt == 2:
                raise RuntimeError(f"Cloudflare operation failed: {' '.join(args[:4])}")
        time.sleep(2**attempt)
    raise RuntimeError("Cloudflare request failed")


def get(bucket, key):
    return cf(["r2", "objects", "get", key, "--bucket-name", bucket], absent_ok=True)


def put_verified(bucket, key, path, data):
    args = [
        "r2",
        "objects",
        "put",
        key,
        "--bucket-name",
        bucket,
        "--content-type",
        "application/json",
        "--file",
        str(path),
    ]
    cf([*args, "--dry-run"])
    cf(args)
    if get(bucket, key) != data:
        raise ValueError(f"R2 readback mismatch: {key}")


def validate_catalog(data):
    value = json.loads(data)
    if (
        value.get("schema_version") != 1
        or not isinstance(value.get("datasets"), list)
        or len(value["datasets"]) > 256
        or len(data) > MAX_CATALOG_BYTES
    ):
        raise ValueError("invalid or oversized cell catalogue")
    entries = {}
    for item in value["datasets"]:
        identifier = item["dataset_id"]
        if identifier in entries:
            raise ValueError("duplicate dataset ID")
        entries[identifier] = item
    return entries


def graph_key(item):
    identifier = item["dataset_id"]
    sha = item["graph_sha256"]
    if (
        not identifier
        or any(c not in "abcdefghijklmnopqrstuvwxyz0123456789._-" for c in identifier)
        or len(sha) != 64
        or any(c not in "0123456789abcdef" for c in sha)
    ):
        raise ValueError("invalid graph identifier")
    return f"roads/osm/v1/{identifier}/{sha}.json"


def publish(root, bucket, jobs):
    cells = sorted((root / "roads/osm/v2/cells").glob("*.json"))
    if not cells:
        raise ValueError("no spatial catalogue cells")
    graphs = {}
    for cell in cells:
        for item in validate_catalog(cell.read_bytes()).values():
            key = graph_key(item)
            previous = graphs.get(key)
            if previous and previous != item:
                raise ValueError(f"manifest conflict: {key}")
            graphs[key] = item

    def graph_entry(entry):
        key, item = entry
        path = root / key
        data = path.read_bytes()
        if (
            len(data) != item["graph_bytes"]
            or len(data) > 512 * 1024
            or hashlib.sha256(data).hexdigest() != item["graph_sha256"]
        ):
            raise ValueError(f"local graph validation failed: {key}")
        existing = get(bucket, key)
        if existing is not None:
            if existing != data:
                raise ValueError(f"immutable graph collision: {key}")
            return
        put_verified(bucket, key, path, data)

    def cell_entry(path):
        key = path.relative_to(root).as_posix()
        staged = validate_catalog(path.read_bytes())
        existing = get(bucket, key)
        merged = validate_catalog(existing) if existing is not None else {}
        for identifier, item in staged.items():
            if identifier in merged and merged[identifier] != item:
                raise ValueError(f"dataset manifest conflict: {identifier}")
            merged[identifier] = item
        data = json.dumps(
            {
                "schema_version": 1,
                "datasets": sorted(
                    merged.values(), key=lambda item: item["dataset_id"]
                ),
            },
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf8")
        validate_catalog(data)
        if existing == data:
            return
        with tempfile.NamedTemporaryFile() as temporary:
            temporary.write(data)
            temporary.flush()
            put_verified(bucket, key, pathlib.Path(temporary.name), data)

    # Immutable graphs must all be verified before any pointer is advanced.
    with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as pool:
        for count, _ in enumerate(pool.map(graph_entry, graphs.items()), 1):
            if count % 100 == 0 or count == len(graphs):
                print(f"Verified graphs {count}/{len(graphs)}", flush=True)
    with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as pool:
        for count, _ in enumerate(pool.map(cell_entry, cells), 1):
            if count % 100 == 0 or count == len(cells):
                print(f"Verified catalogues {count}/{len(cells)}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=pathlib.Path)
    parser.add_argument("--bucket", required=True)
    parser.add_argument("--jobs", type=int, default=4)
    args = parser.parse_args()
    if not 1 <= args.jobs <= 8:
        parser.error("jobs must be between 1 and 8")
    try:
        publish(args.root, args.bucket, args.jobs)
    except (RuntimeError, ValueError, OSError) as error:
        parser.exit(1, f"Publish failed: {error}\n")


if __name__ == "__main__":
    main()
