#!/usr/bin/env python3
"""Validate and publish packed OSM v3 R2 objects with cf."""

from __future__ import annotations

import argparse
import concurrent.futures
import gzip
import hashlib
import importlib.util
import io
import json
import pathlib
import re
import time

MAX_PACK = 32 * 1024 * 1024
MAX_GRAPH = 512 * 1024
MAX_CATALOG = 256 * 1024
MAX_RANGE = 768 * 1024
SHA256 = re.compile(r"[0-9a-f]{64}")
CELL_KEY = re.compile(r"(-?\d+)_(-?\d+)")
SPEC = importlib.util.spec_from_file_location(
    "geologkit_osm_publish", pathlib.Path(__file__).with_name("publish-spatial-graphs.py")
)
assert SPEC and SPEC.loader
common = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(common)
cf = common.cf
get = common.get


def sha_file(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def read_member(path, reference, raw_size, raw_hash, limit):
    if (
        type(raw_size) is not int
        or not 0 < raw_size <= limit
        or not isinstance(raw_hash, str)
        or not SHA256.fullmatch(raw_hash)
    ):
        raise ValueError("invalid raw size or checksum")
    with path.open("rb") as file:
        file.seek(reference["offset"])
        compressed = file.read(reference["length"])
    if len(compressed) != reference["length"]:
        raise ValueError("truncated compressed range")
    with gzip.GzipFile(fileobj=io.BytesIO(compressed)) as member:
        raw = member.read(raw_size + 1)
    if len(raw) != raw_size or sha(raw) != raw_hash:
        raise ValueError("compressed member hash or size mismatch")
    return raw


def resolve_range(packs, reference, kind, *, catalog=False):
    required = {"sha256", "bytes", "offset", "length"}
    if catalog:
        required |= {"raw_bytes", "raw_sha256"}
    if not isinstance(reference, dict) or set(reference) != required:
        raise ValueError("invalid pack reference fields")
    digest, size, offset, length = (
        reference["sha256"], reference["bytes"], reference["offset"], reference["length"]
    )
    if (
        not isinstance(digest, str)
        or not SHA256.fullmatch(digest)
        or any(type(value) is not int for value in (size, offset, length))
        or not 0 < size <= MAX_PACK
        or not 0 <= offset < size
        or not 0 < length <= MAX_RANGE
        or offset + length > size
    ):
        raise ValueError("invalid range bounds")
    key = f"roads/osm/v3/{kind}/{digest}.bin"
    path = packs.get(key)
    if path is None or path.stat().st_size != size:
        raise ValueError(f"missing or invalid pack: {key}")
    return key, path


def validate(root):
    base = root / "roads/osm/v3"
    regions = sorted((base / "regions").glob("*.json"))
    if not regions:
        raise ValueError("no region pointers")
    packs = {}
    for kind in ("graphs", "catalogs"):
        for path in (base / kind).glob("*.bin"):
            digest = path.stem
            if (
                not SHA256.fullmatch(digest)
                or not 0 < path.stat().st_size <= MAX_PACK
                or sha_file(path) != digest
            ):
                raise ValueError(f"invalid immutable pack: {path.name}")
            packs[f"roads/osm/v3/{kind}/{path.name}"] = path

    # A graph can appear in several adjacent cells. Validate its raw bytes
    # only once while checking repeated references for consistency.
    verified_graphs = {}
    referenced = {}
    for region in regions:
        region_match = CELL_KEY.fullmatch(region.stem)
        if not region_match or not 0 < region.stat().st_size <= MAX_CATALOG:
            raise ValueError(f"invalid region pointer: {region.name}")
        rx, ry = map(int, region_match.groups())
        value = json.loads(region.read_bytes())
        if (
            not isinstance(value, dict)
            or set(value) != {"schema_version", "cells"}
            or value["schema_version"] != 3
            or not isinstance(value["cells"], dict)
            or not 0 < len(value["cells"]) <= 400
        ):
            raise ValueError(f"invalid region pointer: {region.name}")
        for cell, reference in value["cells"].items():
            match = CELL_KEY.fullmatch(cell)
            if not match:
                raise ValueError("invalid cell key")
            x, y = map(int, match.groups())
            if (x // 20, y // 20) != (rx, ry):
                raise ValueError("cell is outside its region")
            key, path = resolve_range(packs, reference, "catalogs", catalog=True)
            referenced[key] = path
            raw = read_member(
                path, reference, reference["raw_bytes"], reference["raw_sha256"], MAX_CATALOG
            )
            for item in common.validate_catalog(raw).values():
                graph = item["graph_pack"]
                graph_key, graph_path = resolve_range(packs, graph, "graphs")
                referenced[graph_key] = graph_path
                raw_size, raw_hash = item["graph_bytes"], item["graph_sha256"]
                identity = (graph_key, graph["offset"], graph["length"])
                checksum = (raw_size, raw_hash)
                if identity in verified_graphs:
                    if verified_graphs[identity] != checksum:
                        raise ValueError("conflicting graph range checksum")
                    continue
                read_member(graph_path, graph, raw_size, raw_hash, MAX_GRAPH)
                verified_graphs[identity] = checksum
    print(f"Validated {len(verified_graphs)} graphs in {len(regions)} regions", flush=True)
    return referenced, regions


def put_verified(bucket, key, path, expected_sha, content_type):
    args = [
        "r2", "objects", "put", key, "--bucket-name", bucket,
        "--content-type", content_type, "--file", str(path),
    ]
    cf([*args, "--dry-run"])
    cf(args)
    data = get(bucket, key)
    if data is None or len(data) != path.stat().st_size or sha(data) != expected_sha:
        raise ValueError(f"R2 readback mismatch: {key}")


def retry_transfer(operation, item):
    # Re-run the idempotent read/put/readback sequence after transient CLI
    # failures. A checksum or range validation failure is never retried.
    for attempt in range(4):
        try:
            return operation(item)
        except RuntimeError:
            if attempt == 3:
                raise
            time.sleep(10 * (attempt + 1))


def publish(root, bucket, jobs):
    packs, pointers = validate(root)

    def upload(entry):
        key, path = entry
        existing = get(bucket, key)
        if existing is not None:
            if len(existing) != path.stat().st_size or sha(existing) != path.stem:
                raise ValueError(f"immutable pack collision: {key}")
            return
        put_verified(bucket, key, path, path.stem, "application/octet-stream")

    def pointer(path):
        key = path.relative_to(root).as_posix()
        expected = sha_file(path)
        existing = get(bucket, key)
        if existing is not None and sha(existing) == expected:
            return
        put_verified(bucket, key, path, expected, "application/json")

    # All immutable objects must be verified before a live pointer changes.
    with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as pool:
        for count, _ in enumerate(pool.map(lambda entry: retry_transfer(upload, entry), packs.items()), 1):
            if count % 20 == 0 or count == len(packs):
                print(f"Verified packs {count}/{len(packs)}", flush=True)
    with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as pool:
        for count, _ in enumerate(pool.map(lambda path: retry_transfer(pointer, path), pointers), 1):
            if count % 20 == 0 or count == len(pointers):
                print(f"Verified regional pointers {count}/{len(pointers)}", flush=True)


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
    except (ValueError, RuntimeError, OSError, KeyError, EOFError) as error:
        parser.exit(1, f"Publish failed: {error}\n")


if __name__ == "__main__":
    main()
