#!/usr/bin/env python3
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name('pi-day-metrics')
ROOT = SCRIPT.parent.parent


class DayMetricsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=ROOT)
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        self.env = dict(os.environ, HOME=str(self.home), TZ='UTC')
        self.sessions = self.home / '.pi/agent/sessions/project'
        self.sessions.mkdir(parents=True)

    def write(self, name, rows):
        path = self.sessions / name
        path.write_text(''.join(json.dumps(row) + '\n' for row in rows) + '{partial')
        return path

    def run_metrics(self, *args):
        return subprocess.run(['python3', str(SCRIPT), *args], env=self.env, text=True, capture_output=True)

    def session(self, sid):
        return {'type': 'session', 'version': 3, 'id': sid, 'timestamp': '2024-01-02T00:00:00Z'}

    def user(self, stamp, content):
        return {'type': 'message', 'message': {'role': 'user', 'timestamp': stamp, 'content': content}}

    def assistant(self, stamp, duration, tools=1, output=10, reasoning=4, error=False):
        content = [{'type': 'toolCall', 'name': 'bash', 'arguments': {}} for _ in range(tools)]
        return {'type': 'message', 'message': {
            'role': 'assistant', 'timestamp': stamp, 'durationMs': duration,
            'stopReason': 'error' if error else ('toolUse' if tools else 'stop'),
            'usage': {'input': 10, 'cacheRead': 90, 'output': output, 'reasoning': reasoning},
            'content': content,
        }}

    def tool_result(self, stamp, duration):
        return {'type': 'message', 'message': {'role': 'toolResult', 'timestamp': stamp, 'durationMs': duration}}

    def test_main_session_batching_and_privacy(self):
        self.write('small.jsonl', [
            self.session('small-session'),
            self.user(1704153600000, '# /run-day\n\nArguments:'),
            self.assistant(1704153601000, 1000, tools=0, output=5, reasoning=1),
        ])
        self.write('main.jsonl', [
            self.session('main-session-secret'),
            self.user(1704153600000, [{'type': 'text', 'text': '# /run-day\n\nArguments:'}]),
            self.assistant(1704153601000, 2000, tools=1, output=100, reasoning=40),
            self.tool_result(1704153604000, 500),
            self.assistant(1704153605000, 3000, tools=2, output=300, reasoning=60),
            self.tool_result(1704153609000, 700),
            self.assistant(1704153610000, 1000, tools=0, output=50, reasoning=10),
        ])
        # Private conversation text must never be printed.
        rows = [self.session('other-day'), self.user(1704240000000, '# /run-day'),
                self.assistant(1704240001000, 9000, output=10, reasoning=0)]
        path = self.write('other.jsonl', rows)
        path.write_text(path.read_text().replace('"timestamp": 1704240000000', '"timestamp": 1704240000000, "private": "do-not-print"'))
        result = self.run_metrics('2024-01-02')
        self.assertEqual(result.returncode, 0, result.stderr)
        out = result.stdout
        for expected in (
            'Pi day-session metrics: 2024-01-02', 'session: main-ses', 'assistant_calls: 3',
            'tool_calls: 3', 'tool_use_turns: 2', 'single_tool_turns: 1', 'multi_tool_turns: 1',
            'single_tool_turn_pct: 50.0', 'multi_tool_turn_pct: 50.0',
            'tool_calls_per_tool_use_turn: 1.50', 'assistant_calls_per_tool_call: 1.00',
            'model_time_s: 6', 'model_seconds_per_tool_call: 2.0', 'avg_duration_s: 2.0',
            'median_duration_s: 2.0', 'p90_duration_s: 3.0', 'max_duration_s: 3.0',
            'output_tokens: 450', 'reasoning_tokens: 110', 'reasoning_share_pct: 24.4',
            'avg_output_tokens: 150.0', 'cache_hit_pct: 90.0', 'tool_time_s: 1', 'errors: 0',
        ):
            self.assertIn(expected, out)
        for forbidden in ('main-session-secret', 'do-not-print', 'small-session'):
            self.assertNotIn(forbidden, out)

    def test_no_session_and_invalid_day(self):
        self.write('plain.jsonl', [
            self.session('plain'), self.user(1704153600000, 'hello'),
            self.assistant(1704153601000, 1000, output=1, reasoning=0),
        ])
        result = self.run_metrics('2024-01-02')
        self.assertEqual(result.returncode, 1)
        self.assertIn('No /run-day session', result.stdout)
        bad = self.run_metrics('2024-1-2')
        self.assertEqual(bad.returncode, 2)

    def test_marker_after_plan_prompt_and_explicit_session(self):
        self.write('day.jsonl', [
            self.session('day-session'),
            self.user(1704153600000, 'Build my plan for today.'),
            self.user(1704153660000, '# /run-day\n\nArguments:'),
            self.assistant(1704153661000, 1000, tools=2),
        ])
        self.write('pickup.jsonl', [
            self.session('pickup-session'),
            self.user(1704153600000, 'pickup daily session from state'),
            self.assistant(1704153601000, 1000, tools=1),
        ])
        result = self.run_metrics('2024-01-02')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('session: day-sess', result.stdout)
        result = self.run_metrics('2024-01-02', 'pickup')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('session: pickup-s', result.stdout)
        missing = self.run_metrics('2024-01-02', 'nope')
        self.assertEqual(missing.returncode, 1)
        self.assertIn('No session nope', missing.stdout)

    def test_errors_and_missing_durations(self):
        self.write('day.jsonl', [
            self.session('day'), self.user(1704153600000, '# /run-day'),
            self.assistant(1704153601000, 1000, tools=0, output=10, reasoning=0, error=True),
            {'type': 'message', 'message': {'role': 'assistant', 'timestamp': 1704153602000,
                                             'stopReason': 'stop', 'usage': {'output': 20, 'reasoning': 5},
                                             'content': []}},
        ])
        result = self.run_metrics('2024-01-02')
        self.assertEqual(result.returncode, 0, result.stderr)
        out = result.stdout
        self.assertIn('errors: 1', out)
        self.assertIn('avg_duration_s: 1.0', out)
        self.assertIn('reasoning_share_pct: 16.7', out)
        self.assertIn('fit_fixed_s: n/a', out)


if __name__ == '__main__':
    unittest.main()
