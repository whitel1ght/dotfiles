#!/usr/bin/env python3
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name('review-metrics')
ROOT = SCRIPT.parent.parent


def row(lens, raw, kept, unique, dupes, sev, day='2024-01-02'):
    return {'ts': day + 'T10:00:00', 'run': 'r1', 'mrs': ['repo!1'], 'head': 'a' * 40,
            'lens': lens, 'model': 'p/m', 'raw': raw, 'kept': kept, 'unique': unique,
            'dupes': dupes, 'sev': dict(zip(('B', 'M', 'N', 'Q', 'K'), sev))}


class ReviewMetricsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=ROOT)
        self.addCleanup(self.tmp.cleanup)
        self.state = Path(self.tmp.name)
        self.env = dict(os.environ, REVIEW_METRICS_DIR=str(self.state))

    def lines(self, name, records):
        path = self.state / name
        path.write_text(''.join(json.dumps(r) + '\n' for r in records))

    def run_report(self, *args):
        return subprocess.run(['python3', str(SCRIPT), *args], env=self.env, text=True, capture_output=True)

    def test_aggregates_across_days_sorted_by_unique(self):
        self.lines('2024-01-02.jsonl', [
            row('security', 5, 3, 2, 2, (0, 1, 1, 1, 1)),
            row('regression', 4, 4, 4, 0, (1, 1, 1, 1, 0)),
        ])
        self.lines('2024-01-03.jsonl', [
            row('security', 2, 1, 0, 1, (0, 1, 0, 0, 0), '2024-01-03'),
            row('regression', 1, 1, 1, 0, (0, 0, 1, 0, 0), '2024-01-03'),
        ])
        result = self.run_report()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, '')
        self.assertLess(result.stdout.index('regression'), result.stdout.index('security'))
        flat = ' '.join(result.stdout.split())
        self.assertIn('regression 2 5 5 5 0 1 1 2 1 0 2.5', flat)
        self.assertIn('security 2 7 4 2 3 0 2 1 1 1 2.0', flat)
        self.assertIn('TOTAL 4 12 9 7 3 1 3 3 2 1 2.2', flat)

    def test_date_filter_selects_only_that_day(self):
        self.lines('2024-01-02.jsonl', [row('security', 5, 3, 2, 2, (0, 1, 1, 1, 1))])
        self.lines('2024-01-03.jsonl', [row('regression', 1, 1, 1, 0, (0, 0, 1, 0, 0), '2024-01-03')])
        result = self.run_report('2024-01-02')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('security', result.stdout)
        self.assertNotIn('regression', result.stdout)
        missing = self.run_report('2024-01-04')
        self.assertEqual(missing.returncode, 0, missing.stderr)
        self.assertEqual(missing.stdout.strip(), 'no review metrics yet')

    def test_malformed_rows_are_skipped_and_counted(self):
        bad = [
            'not json',
            '[1, 2]',
            json.dumps({'lens': 'x'}),
            json.dumps({**row('x', 1, 1, 1, 0, (0, 0, 0, 0, 0)), 'raw': True}),
            json.dumps({**row('x', 1, 1, 1, 0, (0, 0, 0, 0, 0)), 'kept': -1}),
            json.dumps({**row('x', 1, 1, 1, 0, (0, 0, 0, 0, 0)), 'sev': {'B': 0}}),
        ]
        lines = [json.dumps(row('good', 2, 1, 1, 1, (0, 1, 0, 0, 0))), *bad, '{truncated']
        (self.state / '2024-01-02.jsonl').write_text('\n'.join(lines))
        result = self.run_report()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('good', result.stdout)
        self.assertIn('warning: skipped 7 malformed row(s)', result.stderr)
        self.assertEqual(result.stdout.count('\n'), 3)

    def test_empty_and_missing_dir_message(self):
        for setup in (lambda: None,
                      lambda: self.state.mkdir(),
                      lambda: (self.state.mkdir(), (self.state / 'notes.txt').write_text('x'))):
            setup()
            result = self.run_report()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), 'no review metrics yet')
            if self.state.exists():
                for path in self.state.iterdir():
                    path.unlink()
                self.state.rmdir()

    def test_all_malformed_returns_empty_message_with_warning(self):
        (self.state / '2024-01-02.jsonl').write_text('{broken\n')
        result = self.run_report()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), 'no review metrics yet')
        self.assertIn('warning: skipped 1 malformed row(s)', result.stderr)

    def test_invalid_day_rejected(self):
        self.assertNotEqual(self.run_report('../x').returncode, 0)
        self.assertNotEqual(self.run_report('2024-02-30').returncode, 0)


if __name__ == '__main__':
    unittest.main()
