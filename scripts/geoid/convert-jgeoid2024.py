"""Convert GSI JGEOID2024 v1.0 netCDF to a local centimetre grid.

Source: https://research-opendata.gsi.go.jp/tech_data/2025-003-S/2025-003-S-lp.html
GSI Public Data License 1.0, processed by GeoLogKit.
Requires h5py and numpy. No personal coordinates are used.
"""
import argparse
import gzip
import hashlib
from pathlib import Path

import h5py
import numpy as np

SOURCE_SHA256 = "1f7c6ceaabb08b9af897d75976df4872a8243232a13dcedee4633408496471d8"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()

    if hashlib.sha256(args.source.read_bytes()).hexdigest() != SOURCE_SHA256:
        raise ValueError("Unexpected source file")
    with h5py.File(args.source) as source:
        x, y, z = source["x"][:], source["y"][:], source["z"][:]
    if (z.shape != (2101, 1601) or
        not np.allclose(x, np.linspace(120, 160, 1601)) or
        not np.allclose(y, np.linspace(15, 50, 2101))):
        raise ValueError("Unexpected grid coordinates")
    if np.max(np.abs(z[np.isfinite(z)])) >= 327.67:
        raise ValueError("Grid outside centimetre int16 range")
    values = np.full(z.shape, -32768, dtype="<i2")
    valid = np.isfinite(z)
    values[valid] = np.rint(z[valid] * 100).astype("<i2")
    args.output.write_bytes(gzip.compress(values.tobytes(), compresslevel=9, mtime=0))
    print(f"{values.size} samples; {np.count_nonzero(~valid)} unavailable; {args.output.stat().st_size} bytes")
    print("sha256", hashlib.sha256(args.output.read_bytes()).hexdigest())


if __name__ == "__main__":
    main()
