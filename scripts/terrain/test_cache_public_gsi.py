import importlib.util
import pathlib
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


if __name__ == "__main__":
    unittest.main()
