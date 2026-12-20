import gzip
import hashlib
import importlib.util
import json
import pathlib
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = pathlib.Path(__file__).with_name("pack-spatial-graphs.py")
spec = importlib.util.spec_from_file_location("packer", SCRIPT)
packer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packer)


def write_graph(manifests, graphs, identifier, raw, bounds):
    digest = hashlib.sha256(raw).hexdigest()
    path = graphs / "roads/osm/v1" / identifier / f"{digest}.json"
    path.parent.mkdir(parents=True)
    path.write_bytes(raw)
    item = {
        "schema_version": 1,
        "dataset_id": identifier,
        "graph_sha256": digest,
        "graph_bytes": len(raw),
        "bounds": bounds,
        "incomplete_reasons": ["test"],
    }
    (manifests / f"{identifier}.json").write_text(json.dumps(item))
    return item


def extract(root, kind, reference):
    path = root / "roads/osm/v3" / kind / f"{reference['sha256']}.bin"
    data = path.read_bytes()
    assert len(data) == reference["bytes"]
    assert hashlib.sha256(data).hexdigest() == reference["sha256"]
    offset, length = reference["offset"], reference["length"]
    return gzip.decompress(data[offset : offset + length])


class PackTests(unittest.TestCase):
    def test_build_verifies_and_emits_v3(self):
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            manifests, graphs, out = root / "manifests", root / "source", root / "out"
            manifests.mkdir()
            raw = b'{"edges":[],"nodes":[]}'
            item = write_graph(manifests, graphs, "osm-test", raw, [-0.025, -0.025, 0, 0])
            packer.build(manifests, graphs, out)
            pointers = list((out / "roads/osm/v3/regions").glob("*.json"))
            self.assertEqual(len(pointers), 4)
            cells = set()
            for path in pointers:
                pointer = json.loads(path.read_bytes())
                self.assertEqual(pointer["schema_version"], 3)
                for cell, reference in pointer["cells"].items():
                    cells.add(cell)
                    catalog = extract(out, "catalogs", reference)
                    self.assertEqual(len(catalog), reference["raw_bytes"])
                    self.assertEqual(hashlib.sha256(catalog).hexdigest(), reference["raw_sha256"])
                    manifest = json.loads(catalog)["datasets"][0]
                    self.assertEqual(extract(out, "graphs", manifest.pop("graph_pack")), raw)
                    self.assertEqual(manifest, item)
            self.assertEqual(cells, {"-1_-1", "-1_0", "0_-1", "0_0"})

    def test_multiple_packs_do_not_reuse_wrong_offsets(self):
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            references = {}
            with patch.object(packer, "MAX_PACK", 128):
                writer = packer.PackWriter(root, "graphs", references.__setitem__)
                for index in range(3):
                    raw = hashlib.sha256(str(index).encode()).digest() * 3
                    writer.add(str(index), raw)
                writer.flush()
            for index in range(3):
                raw = hashlib.sha256(str(index).encode()).digest() * 3
                self.assertEqual(extract(root, "graphs", references[str(index)]), raw)
            self.assertGreater(len({ref["sha256"] for ref in references.values()}), 1)

    def test_rejects_graph_hash_mismatch(self):
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            manifests, graphs = root / "m", root / "g"
            manifests.mkdir()
            item = write_graph(manifests, graphs, "id", b"original", [1, 2, 2, 3])
            graph = graphs / "roads/osm/v1/id" / f"{item['graph_sha256']}.json"
            graph.write_bytes(b"tampered")
            with self.assertRaises(ValueError):
                packer.build(manifests, graphs, root / "o")


if __name__ == "__main__":
    unittest.main()
