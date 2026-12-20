#!/usr/bin/env python3
"""Prepare public GSI DEM10B tiles for GeoLogKit's private, read-only terrain cache.

Select public map extents independently of any device observation or route.
"""

from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import math
import pathlib
import urllib.error
import urllib.request

ZOOM = 14
SIZE = 65
GRID_MAX = 2**ZOOM - 1
MAX_LAT = 85.0511287798066


def tile(lon, lat):
    scale = 2**ZOOM
    x = math.floor((lon + 180) / 360 * scale)
    y = math.floor((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * scale)
    return max(0, min(GRID_MAX, x)), max(0, min(GRID_MAX, y))


def region(raw):
    coordinates = [float(value) for value in raw.split(",")]
    if len(coordinates) != 4 or not all(math.isfinite(value) for value in coordinates):
        raise argparse.ArgumentTypeError(
            "four finite longitude/latitude bounds required"
        )
    west, south, east, north = coordinates
    if not (-180 <= west < east <= 180 and -MAX_LAT <= south < north <= MAX_LAT):
        raise argparse.ArgumentTypeError("invalid public bounds")
    left, top = tile(west, north)
    right, bottom = tile(east, south)
    return left, top, right, bottom


def sample(rows):
    """Decode GSI signed centimetres, preserving nodata and negative values."""
    if len(rows) != 256 or any(len(row) != 768 for row in rows):
        raise ValueError("DEM must be a 256×256 RGB tile")
    result = []
    for y in range(SIZE):
        line = rows[y * 255 // (SIZE - 1)]
        for x in range(SIZE):
            pixel = x * 255 // (SIZE - 1) * 3
            r, g, b = line[pixel : pixel + 3]
            encoded = r * 65536 + g * 256 + b
            result.append(
                None
                if encoded == 0x800000
                else encoded
                if encoded < 0x800000
                else encoded - 0x1000000
            )
    return result


def verified_local_tile(root, x, y):
    """Return whether a staged tile and its original PNG pass digest checks."""
    key = pathlib.Path(f"terrain/gsi/v1/dem10b/{ZOOM}/{x}/{y}.json")
    output = root / key
    source = root / "source" / str(ZOOM) / str(x) / f"{y}.png"
    uri = f"https://cyberjapandata.gsi.go.jp/xyz/dem_png/{ZOOM}/{x}/{y}.png"
    try:
        old = json.loads(output.read_text())
        original = source.read_bytes()
        values = old["elevations_cm"]
        fetched_at = datetime.datetime.fromisoformat(old["fetched_at"].replace("Z", "+00:00"))
        compact = json.dumps(values, separators=(",", ":"))
        return (
            old["schema_version"] == 1
            and fetched_at.tzinfo is not None
            and old["source_uri"] == uri
            and old["z"] == ZOOM and old["x"] == x and old["y"] == y
            and old["size"] == SIZE and isinstance(values, list) and len(values) == SIZE * SIZE
            and all(value is None or isinstance(value, int) and not isinstance(value, bool) and -120000 <= value <= 1000000 for value in values)
            and old["datum"] == "orthometric"
            and old["source_sha256"] == hashlib.sha256(original).hexdigest()
            and old["data_sha256"] == hashlib.sha256(compact.encode("utf8")).hexdigest()
        )
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return False


def coverage_plan(root, bounds, max_tiles):
    left, top, right, bottom = bounds
    required = (right - left + 1) * (bottom - top + 1)
    cached = invalid = 0
    tile_root = root / f"terrain/gsi/v1/dem10b/{ZOOM}"
    source_root = root / "source" / str(ZOOM)
    for directory in tile_root.iterdir() if tile_root.is_dir() else ():
        if not directory.is_dir() or not directory.name.isdigit():
            continue
        x = int(directory.name)
        if directory.name != str(x) or not left <= x <= right:
            continue
        for manifest in directory.iterdir():
            if not manifest.name.endswith(".json") or not manifest.stem.isdigit():
                continue
            y = int(manifest.stem)
            if manifest.stem != str(y) or not top <= y <= bottom:
                continue
            if verified_local_tile(root, x, y):
                cached += 1
            else:
                invalid += 1
    # A source PNG without its manifest is an invalid/incomplete local tile.
    for directory in source_root.iterdir() if source_root.is_dir() else ():
        if not directory.is_dir() or not directory.name.isdigit():
            continue
        x = int(directory.name)
        if directory.name != str(x) or not left <= x <= right:
            continue
        for source in directory.iterdir():
            if source.suffix != ".png" or not source.stem.isdigit():
                continue
            y = int(source.stem)
            manifest = tile_root / str(x) / f"{y}.json"
            if source.stem == str(y) and top <= y <= bottom and not manifest.exists():
                invalid += 1
    missing = required - cached - invalid
    return {"required": required, "cached": cached, "missing": missing,
            "invalid": invalid, "refetch": missing + invalid, "within_limit": 1 <= required <= max_tiles <= 256}


def prepare(root, x, y):
    import png

    key = pathlib.Path(f"terrain/gsi/v1/dem10b/{ZOOM}/{x}/{y}.json")
    output = root / key
    source = root / "source" / str(ZOOM) / str(x) / f"{y}.png"
    uri = f"https://cyberjapandata.gsi.go.jp/xyz/dem_png/{ZOOM}/{x}/{y}.png"
    if verified_local_tile(root, x, y):
        return True
    try:
        request = urllib.request.Request(
            uri, headers={"User-Agent": "GeoLogKit/1.0 public terrain cache"}
        )
        with urllib.request.urlopen(request, timeout=25) as response:
            original = response.read(1024 * 1024 + 1)
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return False
        raise
    if len(original) > 1024 * 1024:
        raise ValueError("DEM source exceeds byte limit")
    width, height, rows, _ = png.Reader(bytes=original).asRGB8()
    if width != 256 or height != 256:
        raise ValueError("unexpected GSI tile dimensions")
    values = sample(list(rows))
    if all(value is None for value in values):
        return False
    if any(value is not None and not -120000 <= value <= 1000000 for value in values):
        raise ValueError("terrain source contains elevation outside supported bounds")
    compact = json.dumps(values, separators=(",", ":"))
    manifest = {
        "schema_version": 1,
        "source_uri": uri,
        "source_sha256": hashlib.sha256(original).hexdigest(),
        "fetched_at": datetime.datetime.now(datetime.timezone.utc)
        .isoformat()
        .replace("+00:00", "Z"),
        "z": ZOOM,
        "x": x,
        "y": y,
        "size": SIZE,
        "elevations_cm": values,
        "datum": "orthometric",
        "data_sha256": hashlib.sha256(compact.encode("utf8")).hexdigest(),
    }
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_bytes(original)
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_suffix(".tmp")
    temporary.write_text(json.dumps(manifest, separators=(",", ":")))
    temporary.replace(output)
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--bbox", required=True, type=region, help="public west,south,east,north bounds"
    )
    parser.add_argument("--output", type=pathlib.Path, required=True)
    parser.add_argument("--max-tiles", type=int, default=64)
    parser.add_argument("--plan", action="store_true", help="show local coverage without network or writes")
    args = parser.parse_args()
    left, top, right, bottom = args.bbox
    count = (right - left + 1) * (bottom - top + 1)
    if not 1 <= args.max_tiles <= 256:
        parser.error("--max-tiles must be between 1 and 256")
    if args.plan:
        plan = coverage_plan(args.output, (left, top, right, bottom), args.max_tiles)
        print(f"Required tiles: {plan['required']} / limit: {args.max_tiles}")
        print(f"Verified local: {plan['cached']} · Missing: {plan['missing']} · Invalid: {plan['invalid']}")
        print(f"Tiles to fetch or repair: {plan['refetch']}")
        print("Plan fits configured limits" if plan["within_limit"] else "Plan exceeds configured limits")
        return
    if not 1 <= count <= args.max_tiles:
        parser.error(f"{count} tiles exceeds the configured public download limit")
    cached = 0
    for x in range(left, right + 1):
        for y in range(top, bottom + 1):
            cached += int(prepare(args.output, x, y))
    print(
        f"Prepared {cached}/{count} public terrain tiles with source and grid SHA-256"
    )


if __name__ == "__main__":
    main()
