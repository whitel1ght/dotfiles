import datetime as dt
import json
import tempfile
import unittest
from pathlib import Path

from aggregate import aggregate, label

NOW = dt.datetime(2026, 1, 8, tzinfo=dt.timezone.utc)


def entry(seconds, model, usage):
    return {'type': 'message', 'message': {'role': 'assistant', 'provider': 'p', 'model': model,
            'timestamp': (NOW + dt.timedelta(seconds=seconds)).timestamp() * 1000, 'usage': usage,
            'content': 'private transcript'}}


class AggregateTests(unittest.TestCase):
    def test_weighting_gaps_and_privacy(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'session.jsonl'
            rows = [entry(-1000, 'a', {'input': 90, 'cacheRead': 10, 'cacheWrite': 0}),
                    entry(-900, 'a', {'input': 0, 'cacheRead': 900, 'cacheWrite': 0}),
                    entry(-500, 'b', {'input': 0, 'cacheRead': 0, 'cacheWrite': 0}),
                    entry(-400, 'a', {'input': 0, 'cacheRead': 0, 'cacheWrite': 100}),
                    entry(-300, 'b', {'input': 10, 'cacheRead': 0, 'cacheWrite': 0}),
                    entry(-8 * 86400, 'a', {'input': 999, 'cacheRead': 0, 'cacheWrite': 0})]
            path.write_text('\n'.join(map(json.dumps, rows)))
            result = aggregate(Path(temp), NOW)
            self.assertEqual(result['cache_read_fraction'], 910 / 1110)
            self.assertEqual(result['uncached_input'], 100)
            self.assertEqual(result['within_file_gaps'], {'new': 1, 'switch': 1, 'same_at_most_5m': 1, 'same_over_5m': 1})
            group = next(x for x in result['provider_model'] if x['model'] == label('a'))
            self.assertEqual(group['count'], 3)
            self.assertEqual(group['cache_read_fraction'], 910 / 1100)
            self.assertEqual(group['same_model_gaps']['same_at_most_5m']['cache_read_fraction'], 1)
            self.assertEqual(group['same_model_gaps']['same_over_5m']['cache_read_fraction'], 0)
            self.assertEqual(group['same_model_gaps']['same_over_5m']['cacheWrite'], 100)
            known = aggregate(Path(temp), NOW, ['p'], ['a'])
            self.assertTrue(any(x['provider'] == 'p' and x['model'] == 'a' for x in known['provider_model']))
            self.assertTrue(any(x['model'] == label('b') for x in known['provider_model']))
            self.assertNotIn('private transcript', json.dumps(known))

    def test_empty_malformed_and_missing_usage(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            self.assertIsNone(aggregate(root, NOW)['cache_read_fraction'])
            (root / 'x.jsonl').write_text('not json\n' + json.dumps(entry(-1, 'a', {})) + '\n' + json.dumps(entry(-1, 'a', {'input': True, 'cacheRead': 0, 'cacheWrite': 0})))
            result = aggregate(root, NOW)
            self.assertEqual(result['malformed_or_missing_usage'], 3)
            self.assertEqual(result['provider_model'], [])
            self.assertIsNone(result['cache_read_fraction'])


if __name__ == '__main__':
    unittest.main()
