#!/usr/bin/env python3
"""Write a user-level monthly launchd job for the local national OSM build host."""

from __future__ import annotations

import argparse
import os
import pathlib
import plistlib
import shutil

REPO = pathlib.Path(__file__).resolve().parents[2]
LABEL = "com.geologkit.osm-refresh"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=pathlib.Path)
    args = parser.parse_args()
    work = REPO / ".geologkit-osm/refresh"
    work.mkdir(parents=True, exist_ok=True)
    python = REPO / ".geologkit-osm/venv/bin/python"
    if not python.is_file():
        parser.error("Create the OSM Python virtual environment first")
    cf = shutil.which("cf")
    node = shutil.which("node")
    if not cf or not node:
        parser.error("The cf CLI and Node.js must be available")
    paths = [
        str(pathlib.Path(cf).parent), str(pathlib.Path(node).parent),
        "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin",
    ]
    job = {
        "Label": LABEL,
        "ProgramArguments": [str(python), str(REPO / "scripts/osm/refresh-national.py"), "--jobs", "4"],
        "WorkingDirectory": str(REPO),
        "EnvironmentVariables": {"PATH": os.pathsep.join(dict.fromkeys(paths))},
        "StartCalendarInterval": {"Day": 1, "Hour": 3, "Minute": 0},
        "ProcessType": "Background",
        "StandardOutPath": str(work / "launchd.log"),
        "StandardErrorPath": str(work / "launchd-error.log"),
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("wb") as file:
        plistlib.dump(job, file, fmt=plistlib.FMT_XML)
    print(f"{LABEL}: monthly on the first day at 03:00 local time")


if __name__ == "__main__":
    main()
