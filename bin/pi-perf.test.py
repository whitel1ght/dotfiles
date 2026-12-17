#!/usr/bin/env python3
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name('pi-perf')
ROOT = SCRIPT.parent.parent


class ReportTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=ROOT)
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        self.env = dict(os.environ, HOME=str(self.home), TZ='UTC')
        self.samples = self.home / '.local/state/pi-perf/2024-01-02.jsonl'
        self.sessions = self.home / '.pi/agent/sessions/project'
        self.samples.parent.mkdir(parents=True)
        self.sessions.mkdir(parents=True)

    def lines(self, path, records):
        path.write_text(''.join(json.dumps(r) + '\n' for r in records) + '{partial')

    def run_report(self, *args):
        return subprocess.run(['python3', str(SCRIPT), *args], env=self.env, text=True, capture_output=True)

    def write_catalog(self, models):
        agent = self.home / '.pi/agent'
        agent.mkdir(parents=True, exist_ok=True)
        (agent / 'models.json').write_text(json.dumps({'providers': models}))

    def test_child_outcomes_local_day_reasons_and_privacy(self):
        state = self.home / 'custom-sub-state'
        self.env['PI_SUB_STATE_DIR'] = str(state)
        self.write_catalog({'provider': {'models': [{'id': 'model-v2'}]}})
        def child(name, meta, exit_record):
            folder = state / name
            folder.mkdir(parents=True)
            (folder / 'meta.json').write_text(json.dumps(meta))
            if exit_record is not None:
                (folder / 'exit.json').write_text(json.dumps(exit_record))
        meta = {'owner_session': 'owner-secret', 'model': 'provider/model-v2'}
        def ended(how, timestamp='2024-01-02T12:00:00Z', **extra):
            return {'how': how, 'ended_at': timestamp, **extra}
        child('a', meta, ended('failed', reason='empty', error='private error text'))
        child('b', meta, ended('failed', reason='error'))
        child('c', meta, ended('failed', reason='interrupted'))
        child('d', meta, ended('failed'))  # legacy: counts by how only
        child('e', meta, ended('done'))
        child('f', {**meta, 'model': 'x' * 101}, ended('stopped'))
        child('g', meta, ended('done', '2024-01-03T00:00:00Z'))
        child('h', meta, None)  # pending
        credential = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'
        child('j', {**meta, 'model': credential}, ended('done'))
        child('k', {**meta, 'model': credential}, ended('done'))
        (state / 'bad').mkdir()
        (state / 'bad/meta.json').write_text('{malformed')
        child('i', meta, {'how': 'unknown', 'ended_at': '2024-01-02T12:00:00Z'})
        result = self.run_report('2024-01-02')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('owner session 1, model provider/model-v2: done 1; failed 4; stopped 0; failed reasons empty 1, error 1, interrupted 1', result.stdout)
        self.assertIn('model other: done 0; failed 0; stopped 1', result.stdout)
        self.assertRegex(result.stdout, r'model other-[0-9a-f]{12}: done 2;')
        for forbidden in ('owner-secret', 'private error text', 'error text', '/custom-sub-state', credential):
            self.assertNotIn(forbidden, result.stdout)

    def test_child_owner_numbers_follow_report_sessions(self):
        state = self.home / 'custom-sub-state'
        self.env['PI_SUB_STATE_DIR'] = str(state)
        self.write_catalog({'p': {'models': [{'id': 'm'}]}})
        state.mkdir()
        for name, owner in [('a', 'owner-z'), ('b', 'owner-a'), ('c', 'owner-only')]:
            folder = state / name
            folder.mkdir()
            (folder / 'meta.json').write_text(json.dumps({'owner_session': owner, 'model': 'm'}))
            (folder / 'exit.json').write_text(json.dumps({'how': 'done', 'ended_at': '2024-01-02T12:00:00Z'}))
        for name, session in [('a', 'owner-a'), ('z', 'owner-z')]:
            self.lines(self.sessions / (name + '.jsonl'), [
                {'type': 'session', 'id': session},
                {'type': 'message', 'timestamp': '2024-01-02T00:00:00Z', 'message': {'role': 'assistant', 'usage': {}}},
            ])
        result = self.run_report('2024-01-02')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('owner session 1, model m', result.stdout)
        self.assertIn('owner session 2, model m', result.stdout)
        self.assertIn('owner session 3, model m', result.stdout)
        self.assertNotIn('No data', result.stdout)

    def test_child_owner_is_frozen_at_completion_not_adoption(self):
        state = self.home / 'custom-sub-state'
        self.env['PI_SUB_STATE_DIR'] = str(state)
        self.write_catalog({'p': {'models': [{'id': 'm'}]}})
        state.mkdir()
        def child(name, meta, exit_record):
            folder = state / name
            folder.mkdir()
            (folder / 'meta.json').write_text(json.dumps(meta))
            (folder / 'exit.json').write_text(json.dumps(exit_record))
        ended = {'how': 'done', 'ended_at': '2024-01-02T12:00:00Z'}
        # Completed under owner-old, then meta.owner_session was rewritten by adoption.
        child('a', {'owner_session': 'owner-new', 'model': 'p/m'}, {**ended, 'owner_session': 'owner-old'})
        # Legacy exit without a completion owner falls back to meta.owner_session.
        child('b', {'owner_session': 'owner-new', 'model': 'p/m'}, ended)
        # Malformed completion owner is ignored in favour of the legacy field.
        child('c', {'owner_session': 'owner-old', 'model': 'p/m'}, {**ended, 'owner_session': 123})
        result = self.run_report('2024-01-02')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('owner session 1, model p/m: done 1;', result.stdout)
        self.assertIn('owner session 2, model p/m: done 2;', result.stdout)
        self.assertNotIn('owner-new', result.stdout)
        self.assertNotIn('owner-old', result.stdout)

    def test_usage_telemetry_forks_and_privacy(self):
        sample = lambda ts, rss, heap, lag, children: dict(v=1, ts=ts, session='owner', rss=rss, heapUsed=heap, lagMs=lag, activeChildren=children)
        self.lines(self.samples, [sample(1704153600000, 100, 50, None, 2), sample(1704153630000, 150, 70, 5, 3)])
        msg = {'type': 'message', 'id': 'entry', 'timestamp': '2024-01-02T00:00:10Z', 'message': {'role': 'assistant', 'timestamp': 1704153605000, 'durationMs': 1234, 'usage': {'input': 10, 'output': 4, 'cacheRead': 3, 'cacheWrite': 2}, 'content': 'private-marker'}}
        self.lines(self.sessions / 'a.jsonl', [{'type': 'session', 'id': 'owner'}, msg])
        self.lines(self.sessions / 'b.jsonl', [{'type': 'session', 'id': 'fork', 'parentSession': '/private/path'}, msg, {'type': 'message', 'id': 'new', 'timestamp': '2024-01-02T01:00:00Z', 'message': {'role': 'assistant', 'usage': {'input': 7}}}])
        result = self.run_report('2024-01-02')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('rss bytes: 100 -> 150; peak 150', result.stdout)
        self.assertIn('heap bytes: 50 -> 70; peak 70', result.stdout)
        self.assertIn('lag ms: avg 5.0; peak 5', result.stdout)
        self.assertIn('children: avg 2.5; peak 3', result.stdout)
        self.assertIn('input 10; output 4; cache read 3; cache write 2', result.stdout)
        self.assertIn('input 7; output 0; cache read 0; cache write 0', result.stdout)
        self.assertIn('duration ms: avg 1234; max 1234 (n=1)', result.stdout)
        for forbidden in ('private-marker', '/private/path', 'owner', 'fork', 'entry'):
            self.assertNotIn(forbidden, result.stdout)

    def test_reverse_order_nested_forks(self):
        def msg(entry, tokens):
            return {'type': 'message', 'id': entry, 'timestamp': '2024-01-02T00:00:10Z',
                    'message': {'role': 'assistant', 'usage': {'input': tokens}}}
        root, parent, child = (self.sessions / name for name in ('z.jsonl', 'y.jsonl', 'a.jsonl'))
        root_msg, parent_msg, child_msg = msg('root', 1), msg('parent', 10), msg('child', 100)
        self.lines(root, [{'type': 'session', 'id': '1-root'}, root_msg])
        self.lines(parent, [{'type': 'session', 'id': '2-parent', 'parentSession': str(root)}, root_msg, parent_msg])
        self.lines(child, [{'type': 'session', 'id': '3-child', 'parentSession': str(parent)}, root_msg, parent_msg, child_msg])
        result = self.run_report('2024-01-02')
        self.assertEqual(result.returncode, 0, result.stderr)
        for index, tokens in enumerate((1, 10, 100), 1):
            self.assertIn(f'Session {index}\n  telemetry: unavailable\n  assistant messages: 1; input {tokens};', result.stdout)

    def test_missing_and_cyclic_parents(self):
        for name, parent in (('a', 'b'), ('b', 'a'), ('c', 'missing'), ('d', 'd')):
            self.lines(self.sessions / (name + '.jsonl'), [
                {'type': 'session', 'id': name, 'parentSession': str(self.sessions / (parent + '.jsonl'))},
                {'type': 'message', 'id': name, 'timestamp': '2024-01-02T00:00:10Z',
                 'message': {'role': 'assistant', 'usage': {'input': 1}}},
            ])
        result = self.run_report('2024-01-02')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.count('assistant messages: 1; input 1;'), 4)

    def test_partial_samples_and_missing_values(self):
        self.lines(self.samples, [
            {'v': 1, 'ts': 1704153600000, 'session': 's', 'rss': 20, 'heapUsed': 10, 'lagMs': None, 'activeChildren': None},
            {'v': 2, 'ts': 1704153600000, 'session': 's', 'rss': 999, 'heapUsed': 10},
            {'v': 1, 'ts': 1704240000000, 'session': 's', 'rss': 999, 'heapUsed': 10},
        ])
        result = self.run_report('2024-01-02')
        self.assertIn('samples: 1', result.stdout)
        self.assertIn('lag ms: unavailable', result.stdout)
        self.assertIn('children: unavailable', result.stdout)
        self.assertIn('usage: unavailable', result.stdout)

    def test_durations_only_explicit_finite_nonnegative_and_partial_messages(self):
        rows: list[dict] = [{'type': 'session', 'id': 's'}]
        for duration in (0, 100, -1, float('nan'), float('inf'), True, '50', None):
            rows.append({'type': 'message', 'timestamp': '2024-01-02T00:00:10Z',
                         'message': {'role': 'assistant', 'timestamp': 1704153600000,
                                     'durationMs': duration, 'usage': {'input': 1}}})
        rows.append({'type': 'message', 'timestamp': '2024-01-02T00:00:10Z',
                     'message': {'role': 'assistant', 'timestamp': 1704153600000, 'usage': {}}})
        rows.append({'type': 'message', 'timestamp': '2024-01-02T00:00:10Z',
                     'message': {'role': 'assistant', 'durationMs': 50}})
        self.lines(self.sessions / 'a.jsonl', rows)
        result = self.run_report('2024-01-02')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('assistant messages: 10; input 8', result.stdout)
        self.assertIn('duration ms: avg 50; max 100 (n=3)', result.stdout)

    def test_missing_duration_is_unavailable_despite_timestamps(self):
        self.lines(self.sessions / 'a.jsonl', [
            {'type': 'session', 'id': 's'},
            {'type': 'message', 'timestamp': '2024-01-02T00:00:10Z',
             'message': {'role': 'assistant', 'timestamp': 1704153600000, 'usage': {}}},
        ])
        self.assertIn('duration ms: unavailable', self.run_report('2024-01-02').stdout)

    def test_sample_timestamps_must_be_numeric(self):
        self.lines(self.samples, [
            {'v': 1, 'ts': ts, 'session': 's', 'rss': rss, 'heapUsed': 10}
            for ts, rss in [(1704153630000, 30), ('2024-01-02T00:00:00Z', 999),
                            (None, 999), (True, 999), (1704153600000, 20)]
        ])
        result = self.run_report('2024-01-02')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('samples: 2', result.stdout)
        self.assertIn('rss bytes: 20 -> 30; peak 30', result.stdout)

    def test_empty_invalid_day_and_timezone_boundary(self):
        self.assertIn('No data', self.run_report('2024-01-02').stdout)
        self.assertNotEqual(self.run_report('2024-02-30').returncode, 0)
        self.assertNotEqual(self.run_report('../x').returncode, 0)
        self.env['TZ'] = 'America/New_York'
        self.lines(self.sessions / 'a.jsonl', [{'type': 'session', 'id': 'x'}, {'type': 'message', 'timestamp': '2024-01-03T04:30:00Z', 'message': {'role': 'assistant', 'usage': {'output': 8}}}])
        self.assertIn('output 8', self.run_report('2024-01-02').stdout)
        self.assertIn('No data', self.run_report('2024-01-03').stdout)


if __name__ == '__main__':
    unittest.main()
