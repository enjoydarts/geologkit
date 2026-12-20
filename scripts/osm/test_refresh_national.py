import importlib.util
import json
import pathlib
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = pathlib.Path(__file__).with_name("refresh-national.py")
spec = importlib.util.spec_from_file_location("refresh", SCRIPT)
refresh = importlib.util.module_from_spec(spec)
spec.loader.exec_module(refresh)


class RefreshTests(unittest.TestCase):
    def test_selects_latest_stable_dated_snapshot(self):
        index = """
        <a href="japan-latest.osm.pbf">latest</a>
        <a href="japan-261218.osm.pbf.md5">checksum</a>
        <a href="japan-261219.osm.pbf.md5">checksum</a>
        """
        self.assertEqual(refresh.dated_snapshot(index), "japan-261219.osm.pbf")
        with self.assertRaises(ValueError):
            refresh.dated_snapshot("japan-latest.osm.pbf.md5")

    def test_verifies_checksum_filename(self):
        checksum = "a" * 32
        filename = "japan-261219.osm.pbf"
        self.assertEqual(refresh.parse_checksum(f"{checksum}  {filename}\n", filename), checksum)
        with self.assertRaises(ValueError):
            refresh.parse_checksum(f"{checksum}  japan-261218.osm.pbf", filename)

    def test_unchanged_snapshot_skips_download_and_publication(self):
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            checksum = "a" * 32
            (root / "published.json").write_text(json.dumps({"source_md5": checksum}))
            responses = [
                "japan-261219.osm.pbf.md5",
                f"{checksum}  japan-261219.osm.pbf",
            ]
            with (
                patch.object(refresh, "verify_dependencies"),
                patch.object(refresh, "read_public_text", side_effect=responses),
                patch.object(refresh, "download_pbf") as download,
                patch.object(refresh.subprocess, "run") as command,
            ):
                refresh.run(root, pathlib.Path("python"), 4)
            download.assert_not_called()
            command.assert_not_called()


if __name__ == "__main__":
    unittest.main()
