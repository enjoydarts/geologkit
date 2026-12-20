import importlib.util
import hashlib
import json
import pathlib
import sys
import tempfile
import unittest

script = pathlib.Path(__file__).with_name('build-rail-geometry.py')
spec = importlib.util.spec_from_file_location('build_rail_geometry', script)
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)


class RailGeometryTest(unittest.TestCase):
    def setUp(self):
        self.bounds = module.Bounds.parse('139,35,140,36')
        self.extractor = module.Extractor(self.bounds)

    def test_extracts_crossing_and_boundary_touching_segments(self):
        self.extractor.add_way(2, {'railway': 'rail'}, [(1, (138.9, 35.5)), (2, (139.1, 35.5))])
        self.extractor.add_way(1, {'railway': 'subway'}, [(3, (139.0, 35.1)), (4, (139.2, 35.1))])
        self.assertEqual([line['way_id'] for line in self.extractor.lines], [2, 1])
        self.assertEqual(len(self.extractor.lines[0]['segments']), 1)
        self.assertEqual(len(self.extractor.lines[1]['segments']), 1)

    def test_excludes_non_operational_and_service_lines_and_counts_missing_nodes(self):
        self.extractor.add_way(1, {'railway': 'rail', 'construction': 'yes'}, [(1, (139.1, 35.1)), (2, (139.2, 35.2))])
        self.extractor.add_way(2, {'railway': 'rail', 'service': 'yard'}, [(1, (139.1, 35.1)), (2, (139.2, 35.2))])
        self.extractor.add_way(3, {'railway': 'tram'}, [(1, (139.1, 35.1)), (2, None)])
        self.assertEqual(self.extractor.lines, [])
        self.assertEqual(self.extractor.excluded['non_operational'], 1)
        self.assertEqual(self.extractor.excluded['non_main_service'], 1)
        self.assertEqual(self.extractor.excluded['missing_node_location'], 1)

    def test_metadata_digest_is_deterministic_and_coverage_is_explicit(self):
        self.extractor.add_way(1, {'railway': 'light_rail'}, [(1, (139.1, 35.1)), (2, (139.2, 35.2))])
        with tempfile.TemporaryDirectory() as directory:
            source = pathlib.Path(directory) / 'fixture.osm'
            source.write_text('public synthetic fixture')
            first, digest_a = self.extractor.document(source, 'https://example.test/fixture.osm', 'test-v1', False)
            second, digest_b = self.extractor.document(source, 'https://example.test/fixture.osm', 'test-v1', False)
        self.assertEqual(digest_a, digest_b)
        self.assertEqual(first, second)
        self.assertFalse(first['complete'])
        self.assertIn('source_coverage_unconfirmed', first['incomplete_reasons'])
        self.assertEqual(first['provenance']['license'], 'ODbL-1.0')

    def test_lifecycle_and_outside_extent_do_not_invalidate_coverage(self):
        points = [(1, (139.1, 35.1)), (2, (139.2, 35.2))]
        self.extractor.add_way(1, {'railway': 'abandoned'}, points)
        self.extractor.add_way(2, {'railway': 'rail', 'disused': 'yes'}, points)
        self.extractor.add_way(3, {'railway': 'rail', 'area': 'yes'}, points)
        self.extractor.add_way(4, {'railway': 'disused'}, [(1, (137, 35)), (2, (138, 35))])
        self.extractor.add_way(5, {'railway': 'rail'}, points)
        self.assertEqual(self.extractor.excluded, {'non_operational': 2, 'non_line_geometry': 1})
        with tempfile.TemporaryDirectory() as directory:
            source = pathlib.Path(directory) / 'fixture.osm'
            source.write_text('fixture')
            document, digest = self.extractor.document(source, 'https://example.test/fixture.osm', 'test-v1', True)
            self.assertTrue(document['complete'])
            encoded = json.dumps(document, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()
            self.assertEqual(digest, hashlib.sha256(encoded).hexdigest())

    def test_invalid_eligible_geometry_is_not_emitted(self):
        self.extractor.add_way(1, {'railway': 'rail'}, [(1, (139.1, 35.1)), (2, (float('nan'), 35.2))])
        self.extractor.add_way(2, {'railway': 'rail'}, [(1, (139.1, 35.1)), (1, (139.2, 35.2))])
        self.assertFalse(self.extractor.lines)
        self.assertEqual(self.extractor.excluded, {'invalid_coordinate': 1, 'invalid_segment': 1})


if __name__ == '__main__':
    unittest.main()
