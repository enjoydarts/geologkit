#!/usr/bin/env python3
"""Refresh the national OSM routing index using a verified dated Geofabrik extract."""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import pathlib
import re
import shutil
import subprocess
import sys
import urllib.request
from datetime import datetime, timezone

REPO = pathlib.Path(__file__).resolve().parents[2]
BASE = "https://download.geofabrik.de/asia/"
INDEX = BASE + "japan.html"
BUCKET = "geologkit-prod-exports"
SNAPSHOT = re.compile(r"japan-(\d{6})\.osm\.pbf\.md5")
GIB = 1024**3


def read_public_text(url, limit=1024 * 1024):
    request = urllib.request.Request(url, headers={"User-Agent": "GeoLogKit OSM refresh"})
    with urllib.request.urlopen(request, timeout=30) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError("public metadata exceeds size limit")
    return data.decode("utf-8")


def dated_snapshot(index):
    dates = sorted(set(SNAPSHOT.findall(index)))
    if not dates:
        raise ValueError("no dated Japan snapshots with checksums found")
    # The dated file keeps its identity stable while a download is resumed.
    date = dates[-1]
    datetime.strptime(date, "%y%m%d")
    return f"japan-{date}.osm.pbf"


def parse_checksum(text, filename):
    match = re.fullmatch(r"([0-9a-fA-F]{32})\s+\*?" + re.escape(filename) + r"\s*", text.strip())
    if not match:
        raise ValueError("unexpected Geofabrik checksum format")
    return match.group(1).lower()


def digest_file(path, algorithm):
    with path.open("rb") as file:
        return hashlib.file_digest(file, algorithm).hexdigest()


def atomic_json(path, value):
    temp = path.with_suffix(".json.tmp")
    temp.write_text(json.dumps(value, sort_keys=True, indent=2) + "\n")
    temp.replace(path)


def download_pbf(url, path, checksum):
    if path.is_file():
        if digest_file(path, "md5") == checksum:
            return
        raise ValueError("existing dated PBF checksum mismatch")
    partial = path.with_suffix(path.suffix + ".part")
    if partial.is_file() and digest_file(partial, "md5") == checksum:
        partial.replace(path)
        return
    subprocess.run(
        [
            "curl", "--fail", "--location", "--retry", "3", "--retry-all-errors",
            "--connect-timeout", "30", "--continue-at", "-", "--output", str(partial), url,
        ],
        check=True,
    )
    if digest_file(partial, "md5") != checksum:
        # Preserve the mismatched file for diagnosis. A subsequent run downloads anew.
        partial.replace(partial.with_suffix(".invalid"))
        raise ValueError("Japan PBF checksum mismatch")
    partial.replace(path)


def verify_dependencies(python, root):
    for command in ("curl", "cf"):
        if not shutil.which(command):
            raise RuntimeError(f"required command missing: {command}")
    subprocess.run([str(python), "-c", "import osmium"], check=True)
    # A new run needs approximately 80 GiB for the 2026-12 nationwide snapshot.
    free_gib = shutil.disk_usage(root).free // GIB
    print(f"Available build disk: {free_gib} GiB", flush=True)


def verify_r2_access():
    result = subprocess.run(
        ["cf", "r2", "objects", "list", "--bucket-name", BUCKET,
         "--prefix", "roads/osm/v3/regions/", "--per-page", "1"],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=False,
    )
    if result.returncode:
        raise RuntimeError("noninteractive R2 authentication failed")


def run(root, python, jobs, *, check_only=False):
    root = root.resolve()
    # A venv's Python is often a symlink. Preserve its entry point so that the
    # interpreter uses the venv instead of the system site-packages.
    python = python.absolute()
    root.mkdir(parents=True, exist_ok=True)
    verify_dependencies(python, root)
    with (root / ".refresh.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("another national refresh is running") from None

        name = dated_snapshot(read_public_text(INDEX))
        url = BASE + name
        checksum = parse_checksum(read_public_text(url + ".md5"), name)
        print(f"Geofabrik dated source: {name}", flush=True)
        if check_only:
            verify_r2_access()
            print("Batch prerequisites verified. No data downloaded or published.", flush=True)
            return

        marker = root / "published.json"
        if marker.is_file() and json.loads(marker.read_text()).get("source_md5") == checksum:
            print("National OSM source unchanged; no publication needed", flush=True)
            return
        # Detect revoked or unavailable saved credentials before downloading
        # and spending hours on the nationwide graph build.
        verify_r2_access()
        snapshot = root / f"{name.removesuffix('.osm.pbf')}-{checksum[:12]}"
        snapshot.mkdir(exist_ok=True)
        source = snapshot / name
        boundary = snapshot / "japan.poly"
        if shutil.disk_usage(root).free < 10 * GIB or (
            not (snapshot / "spatial.sqlite").exists() and shutil.disk_usage(root).free < 90 * GIB
        ):
            raise RuntimeError("insufficient free disk for national OSM generation")

        download_pbf(url, source, checksum)
        source_sha = digest_file(source, "sha256")
        if not boundary.is_file():
            temp = boundary.with_suffix(".poly.tmp")
            temp.write_text(read_public_text(BASE + "japan.poly"))
            temp.replace(boundary)

        db = snapshot / "spatial.sqlite"
        nodes = snapshot / "nodes.idx"
        graphs = snapshot / "graphs"
        packed = snapshot / "packed"
        commands = [
            [str(python), "scripts/osm/stage-national.py", str(source),
             "--database", str(db), "--source-uri", url, "--index", f"sparse_file_array,{nodes}"],
            [str(python), "scripts/osm/build-spatial-graphs.py", "--database", str(db),
             "--coverage-poly", str(boundary), "--output", str(graphs), "--skip-catalog"],
            [str(python), "scripts/osm/pack-spatial-graphs.py", str(graphs / "manifests"),
             str(graphs), str(packed)],
            [str(python), "scripts/osm/publish-packed-graphs.py", str(packed),
             "--bucket", BUCKET, "--jobs", str(jobs)],
        ]
        phases = ["stage", "graphs", "pack", "publish"]
        for phase, command in zip(phases, commands):
            phase_marker = snapshot / f"{phase}.done"
            if phase_marker.exists():
                print(f"Continuing after completed {phase}", flush=True)
                continue
            if phase == "graphs" and not (graphs / "progress.sqlite").exists() and shutil.disk_usage(root).free < 65 * GIB:
                raise RuntimeError("insufficient free disk for nationwide graph output")
            if phase == "pack" and not packed.exists() and shutil.disk_usage(root).free < 15 * GIB:
                raise RuntimeError("insufficient free disk for packed graph output")
            print(f"Starting {phase}", flush=True)
            subprocess.run(command, cwd=REPO, stdin=subprocess.DEVNULL, check=True)
            phase_marker.touch()

        record = {
            "source_sha256": source_sha, "source_md5": checksum, "source_uri": url,
            "published_at": datetime.now(timezone.utc).isoformat(), "snapshot": snapshot.name,
        }
        atomic_json(snapshot / "published.json", record)
        atomic_json(marker, record)
        print("National OSM refresh published successfully", flush=True)

        # Only generated working files inside this completed snapshot are removed.
        # Keep the dated source, packed R2 data, provenance and status locally.
        shutil.rmtree(graphs)
        db.unlink(missing_ok=True)
        for suffix in ("-wal", "-shm"):
            pathlib.Path(str(db) + suffix).unlink(missing_ok=True)
        nodes.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=pathlib.Path, default=REPO / ".geologkit-osm/refresh")
    parser.add_argument("--python", type=pathlib.Path, default=REPO / ".geologkit-osm/venv/bin/python")
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("--check", action="store_true", help="verify prerequisites without publishing")
    args = parser.parse_args()
    if not 1 <= args.jobs <= 8:
        parser.error("jobs must be between 1 and 8")
    try:
        run(args.root, args.python, args.jobs, check_only=args.check)
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Refresh failed: {error}\n")


if __name__ == "__main__":
    main()
