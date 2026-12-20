import importlib.util
import pathlib
import sys
import unittest

script = pathlib.Path(__file__).with_name('build-route-graph.py')
spec = importlib.util.spec_from_file_location('build_route_graph', script)
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)


class GraphTest(unittest.TestCase):
    def setUp(self):
        self.graph = module.GraphBuilder(module.Bounds.parse('139,35,140,36'), 'road_vehicle')

    def test_reverse_motorway_and_turn_restriction(self):
        self.graph.add_way(1, {'highway': 'motorway', 'oneway': '-1'}, [(10, (139.1, 35.1)), (11, (139.2, 35.1))])
        self.graph.add_way(2, {'highway': 'primary'}, [(10, (139.1, 35.1)), (12, (139.1, 35.2))])
        self.graph.add_restriction({'type': 'restriction', 'restriction': 'no_left_turn'}, [('w', 1, 'from'), ('n', 10, 'via'), ('w', 2, 'to')])
        result = self.graph.graph({}, True)
        self.assertTrue(result['complete_search'])
        self.assertEqual(result['edges'][0]['from'], 'n11')
        self.assertEqual(result['edges'][0]['to'], 'n10')
        self.assertEqual(result['turn_restrictions'][0], {'via_node': 'n10', 'from_edges': ['w1-0-r'], 'to_edges': ['w2-0-f'], 'kind': 'no'})

    def test_missing_location_and_unconfirmed_coverage_stop_inference(self):
        self.graph.add_way(1, {'highway': 'primary'}, [(10, (139.1,35.1)), (11, (139.2,35.1)), (12, None)])
        result = self.graph.graph({}, False)
        self.assertFalse(result['complete_search'])
        self.assertIn('missing_node_location', self.graph.incomplete_reasons)
        self.assertIn('source_coverage_unconfirmed', self.graph.incomplete_reasons)

    def test_conditional_restriction_fails_closed(self):
        self.graph.add_way(1, {'highway':'primary'}, [(10,(139.1,35.1)), (11,(139.2,35.1))])
        self.graph.add_way(2, {'highway':'secondary', 'access:conditional':'no @ (Mo-Fr)'}, [(11,(139.2,35.1)), (12,(139.2,35.2))])
        self.assertFalse(self.graph.graph({}, True)['complete_search'])
        self.assertEqual(len(self.graph.edges),2)

    def test_walking_does_not_use_motorway(self):
        walk = module.GraphBuilder(module.Bounds.parse('139,35,140,36'), 'walking')
        walk.add_way(1, {'highway':'motorway'}, [(10,(139.1,35.1)), (11,(139.2,35.1))])
        walk.add_way(2, {'highway':'footway'}, [(11,(139.2,35.1)), (12,(139.2,35.2))])
        self.assertEqual(len(walk.edges),2)
        self.assertEqual(walk.edges[0]['id'],'w2-0-f')


if __name__ == '__main__':
    unittest.main()
