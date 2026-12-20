import importlib.util
import json
import pathlib
import sqlite3
import sys
import tempfile
import unittest


def load(name, filename):
    spec = importlib.util.spec_from_file_location(
        name, pathlib.Path(__file__).with_name(filename)
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


stage = load("osm_stage_test", "stage-national.py")
spatial = load("osm_spatial_test", "build-spatial-graphs.py")


class SpatialGraphTest(unittest.TestCase):
    def test_polygon_excludes_holes_and_boundary_but_allows_interior(self):
        with tempfile.TemporaryDirectory() as directory:
            polygon = pathlib.Path(directory) / "source.poly"
            polygon.write_text(
                "test\n1\n0 0\n3 0\n3 3\n0 3\n0 0\nEND\n!2\n1 1\n2 1\n2 2\n1 2\n1 1\nEND\nEND\n"
            )
            rings = spatial.read_polygon(polygon)
            self.assertTrue(
                spatial.polygon_covers(spatial.Bounds(0.2, 0.2, 0.8, 0.8), rings)
            )
            self.assertFalse(
                spatial.polygon_covers(spatial.Bounds(0.5, 0.5, 1.5, 1.5), rings)
            )
            self.assertFalse(
                spatial.polygon_covers(spatial.Bounds(1.2, 1.2, 1.8, 1.8), rings)
            )
            self.assertFalse(
                spatial.polygon_covers(spatial.Bounds(-0.1, 0.1, 0.5, 0.5), rings)
            )

    def test_indexed_way_is_emitted_into_every_intersecting_shard(self):
        with (
            tempfile.TemporaryDirectory() as directory,
            sqlite3.connect(":memory:") as db,
        ):
            root = pathlib.Path(directory)
            stage.create_schema(db)
            refs = [[1, [139.049, 35.01]], [2, [139.051, 35.01]], [3, [139.052, 35.01]]]
            db.execute(
                "INSERT INTO ways VALUES(?,?,?)",
                (42, json.dumps({"highway": "residential"}), json.dumps(refs)),
            )
            db.execute(
                "INSERT INTO way_bounds VALUES(?,?,?,?,?)",
                (42, 139.049, 139.052, 35.01, 35.01),
            )
            metadata = {
                "source_sha256": "a" * 64,
                "dataset_version": "fixture",
                "source_uri": "https://example.invalid/osm.pbf",
                "unlocated_ways": "0",
            }
            manifest = spatial.build_graph(
                db,
                spatial.Bounds(139.04, 35.0, 139.06, 35.02),
                "road_vehicle",
                metadata,
                True,
                root,
            )
            self.assertEqual(manifest["node_count"], 3)
            self.assertEqual(manifest["edge_count"], 4)
            self.assertEqual(spatial.catalog(root), 2)
            cells = root / "roads/osm/v2/cells"
            for key in ("2780_700.json", "2781_700.json"):
                data = json.loads((cells / key).read_text())
                self.assertEqual(data["datasets"], [manifest])
            graph = (
                root
                / "roads/osm/v1"
                / manifest["dataset_id"]
                / f"{manifest['graph_sha256']}.json"
            )
            self.assertTrue(json.loads(graph.read_text())["complete_search"])
            graph.write_text("{}")
            with self.assertRaisesRegex(ValueError, "graph does not match"):
                spatial.catalog(root)


if __name__ == "__main__":
    unittest.main()
