import importlib.util
import hashlib
import json
import pathlib
import tempfile
import subprocess
import sys
import unittest

spec = importlib.util.spec_from_file_location(
    "gsi_cache", pathlib.Path(__file__).with_name("cache-public-gsi.py")
)
cache = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cache)


class GsiCacheTest(unittest.TestCase):
    def test_signed_rgb_and_missing_values(self):
        line = bytearray([0, 0, 100] * 256)
        line[0:3] = [128, 0, 0]
        line[-3:] = [255, 255, 156]  # -100 cm
        rows = [line] * 256
        values = cache.sample(rows)
        self.assertEqual(len(values), 65 * 65)
        self.assertIsNone(values[0])
        self.assertEqual(values[1], 100)
        self.assertEqual(values[64], -100)
        self.assertEqual(values[-1], -100)

    def test_rejects_invalid_tile_shape(self):
        with self.assertRaises(ValueError):
            cache.sample([[0, 0, 0]])

    def test_tile_range_and_coordinate_validation(self):
        left, top, right, bottom = cache.region("138.71,35.35,138.74,35.38")
        self.assertEqual((right - left + 1) * (bottom - top + 1), 9)
        with self.assertRaises(Exception):
            cache.region("0,89,1,90")

    def test_plan_checks_local_manifest_and_digests_without_network(self):
        bounds = cache.region("138.71,35.35,138.72,35.36")
        x, y = bounds[0], bounds[1]
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            report = cache.coverage_plan(root, bounds, 64)
            self.assertEqual(report["missing"], report["required"])
            source = root / "source" / str(cache.ZOOM) / str(x) / f"{y}.png"
            source.parent.mkdir(parents=True)
            source.write_bytes(b"source")
            values = [100] * (cache.SIZE * cache.SIZE)
            manifest = {
                "schema_version": 1,
                "source_uri": f"https://cyberjapandata.gsi.go.jp/xyz/dem_png/{cache.ZOOM}/{x}/{y}.png",
                "source_sha256": hashlib.sha256(b"source").hexdigest(),
                "fetched_at": "2026-12-20T00:00:00Z",
                "z": cache.ZOOM, "x": x, "y": y, "size": cache.SIZE,
                "elevations_cm": values,
                "datum": "orthometric",
                "data_sha256": hashlib.sha256(json.dumps(values, separators=(",", ":")).encode()).hexdigest(),
            }
            output = root / "terrain" / "gsi" / "v1" / "dem10b" / str(cache.ZOOM) / str(x) / f"{y}.json"
            output.parent.mkdir(parents=True)
            output.write_text(json.dumps(manifest))
            self.assertTrue(cache.verified_local_tile(root, x, y))
            report = cache.coverage_plan(root, bounds, 64)
            self.assertEqual(report["cached"], 1)
            manifest["data_sha256"] = "invalid"
            output.write_text(json.dumps(manifest))
            self.assertEqual(cache.coverage_plan(root, bounds, 64)["invalid"], 1)

    def test_plan_large_bbox_is_count_only_and_read_only(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary) / "cache"
            result = subprocess.run(
                [sys.executable, str(pathlib.Path(cache.__file__)), "--bbox", "-180,-85,180,85",
                 "--output", str(root), "--plan", "--max-tiles", "256"],
                check=True, capture_output=True, text=True,
            )
            self.assertIn("Required tiles: 267583488", result.stdout)
            self.assertIn("Missing: 267583488", result.stdout)
            self.assertFalse(root.exists())


if __name__ == "__main__":
    unittest.main()
