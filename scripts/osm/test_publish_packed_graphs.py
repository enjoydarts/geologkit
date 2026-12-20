import gzip
import hashlib
import importlib.util
import json
import pathlib
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = pathlib.Path(__file__).with_name("publish-packed-graphs.py")
spec = importlib.util.spec_from_file_location("publisher", SCRIPT)
publisher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publisher)


def write_pack(root, kind, data):
    compressed = gzip.compress(data, mtime=0)
    digest = hashlib.sha256(compressed).hexdigest()
    path = root / f"roads/osm/v3/{kind}/{digest}.bin"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(compressed)
    return {"sha256": digest, "bytes": len(compressed), "offset": 0, "length": len(compressed)}


def fixture(root):
    raw = b'{"edges":[],"nodes":[]}'
    dataset = {
        "dataset_id": "x",
        "bounds": [1, 2, 1.1, 2.1],
        "graph_sha256": hashlib.sha256(raw).hexdigest(),
        "graph_bytes": len(raw),
        "graph_pack": write_pack(root, "graphs", raw),
    }
    catalog = json.dumps({"schema_version": 1, "datasets": [dataset]}, separators=(",", ":")).encode()
    reference = {
        **write_pack(root, "catalogs", catalog),
        "raw_bytes": len(catalog),
        "raw_sha256": hashlib.sha256(catalog).hexdigest(),
    }
    pointer = {"schema_version": 3, "cells": {"40_80": reference}}
    path = root / "roads/osm/v3/regions/2_4.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(pointer))
    return path, pointer


class PublisherTests(unittest.TestCase):
    def test_retries_transient_transfer_failure_without_retrying_validation_errors(self):
        attempts = []

        def transient(item):
            attempts.append(item)
            if len(attempts) == 1:
                raise RuntimeError("temporary network error")
            return item

        with patch.object(publisher.time, "sleep"):
            self.assertEqual(publisher.retry_transfer(transient, "pack"), "pack")
        self.assertEqual(attempts, ["pack", "pack"])

        def invalid(item):
            raise ValueError("bad checksum")

        with self.assertRaises(ValueError):
            publisher.retry_transfer(invalid, "pack")

    def test_validates_packed_catalog_and_graph(self):
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            fixture(root)
            packs, regions = publisher.validate(root)
            self.assertEqual(len(packs), 2)
            self.assertEqual(len(regions), 1)

    def test_rejects_bad_catalog_hash_or_size(self):
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            path, pointer = fixture(root)
            ref = pointer["cells"]["40_80"]
            original = ref["raw_sha256"]
            ref["raw_sha256"] = "0" * 64
            path.write_text(json.dumps(pointer))
            with self.assertRaises(ValueError):
                publisher.validate(root)
            ref["raw_sha256"] = original
            ref["bytes"] += 1
            path.write_text(json.dumps(pointer))
            with self.assertRaises(ValueError):
                publisher.validate(root)

    def test_uploads_and_verifies_immutable_packs_before_pointer(self):
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            fixture(root)
            objects = {}
            events = []

            def get(bucket, key):
                events.append(("get", key))
                return objects.get(key)

            def cf(args):
                key = args[3]
                if "--dry-run" in args:
                    events.append(("dry-run", key))
                    return b""
                events.append(("put", key))
                objects[key] = pathlib.Path(args[args.index("--file") + 1]).read_bytes()
                return b""

            with patch.object(publisher, "cf", cf), patch.object(publisher, "get", get):
                publisher.publish(root, "test-bucket", 1)
            puts = [key for event, key in events if event == "put"]
            self.assertEqual(len(puts), 3)
            self.assertIn("/regions/", puts[-1])
            pointer_start = events.index(("put", puts[-1]))
            for key in puts[:-1]:
                self.assertLess(events.index(("dry-run", key)), events.index(("put", key)))
                self.assertIn(("get", key), events[events.index(("put", key)) + 1 : pointer_start])


if __name__ == "__main__":
    unittest.main()
