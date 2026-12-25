#!/usr/bin/env python3
import hashlib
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
        self.env = dict(os.environ, HOME=str(self.home), TZ='UTC', RUN_DAY_STATE_DIR=str(self.home / 'state'))
        self.sessions = self.home / '.pi/agent/sessions/project'
        self.sessions.mkdir(parents=True)

    def write(self, name, rows):
        path = self.sessions / name
        path.write_text(''.join(json.dumps(row) + '\n' for row in rows) + '{partial')
        return path

    def run_metrics(self, *args):
        return subprocess.run(['python3', str(SCRIPT), *args], env=self.env, text=True, capture_output=True)

    def trial(self, sid, body, answer='ok', prompt='private', **changes):
        reply = dict(role='assistant', provider='p', model='m', thinkingLevel='low', durationMs=50,
                     usage=dict(input=body, cacheRead=3, cacheWrite=7, output=2), stopReason='stop',
                     content=[dict(type='text', text=answer)])
        reply.update(changes)
        messages = [dict(role='system', sections={'rules': 'private'}, toolsAdded=[]), dict(role='user', content=prompt)]
        for i in ('a', 'b'):
            call = dict(type='toolCall', id=i, name='read', arguments={'path': 'private'})
            messages.extend([dict(reply, stopReason='toolUse', content=[call]),
                             dict(role='toolResult', toolCallId=i, content='é' * body)])
        rows: list[dict] = [dict(self.session(sid), cwd='/private')]
        for i, message in enumerate(messages + [reply]):
            rows.append(dict(type='message', id=str(i), parentId=str(i - 1) if i else None, message=message))
        path = self.sessions / sid
        path.write_text(''.join(json.dumps(row) + '\n' for row in rows))
        return path

    def test_compare(self):
        a, b = self.trial('a', 2050), self.trial('b', 1020, answer='wrong', durationMs=None)
        result = self.run_metrics('--compare', a, b, '--expected', 'ok')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('private', result.stdout)
        report = json.loads(result.stdout)
        self.assertEqual(report['input_saved_pct'], 50)
        self.assertEqual(report['off']['large_results_4k'], 2)
        self.assertEqual(report['off']['repeated_reads'], 1)
        self.assertEqual(report['on_minus_off']['tool_text_bytes'], -4120)
        self.assertIsNone(report['on_minus_off']['model_ms'])
        self.assertFalse(report['same_answer'])
        self.assertEqual(report['correct'], {'off': True, 'on': False})

    def test_reject_unmatched_or_incomplete_trials(self):
        a = self.trial('a', 10)
        for change in [dict(model='other'), dict(prompt='other'), dict(thinkingLevel='high'),
                       dict(usage={}), dict(stopReason='aborted')]:
            self.assertNotEqual(self.run_metrics('--compare', a, self.trial('b', 10, **change)).returncode, 0)
        self.assertNotEqual(self.run_metrics('--compare', a, a).returncode, 0)
        b = self.trial('b', 10)
        b.write_text(b.read_text().replace('"parentId": "1"', '"parentId": null'))
        self.assertNotEqual(self.run_metrics('--compare', a, b).returncode, 0)
        self.trial('b', 10)
        with b.open('a') as f:
            f.write('{partial')
        self.assertNotEqual(self.run_metrics('--compare', a, b).returncode, 0)

    def session(self, sid):
        return {'type': 'session', 'version': 3, 'id': sid, 'timestamp': '2024-01-02T00:00:00Z'}

    def user(self, stamp, content):
        return {'type': 'message', 'message': {'role': 'user', 'timestamp': stamp, 'content': content}}

    def assistant(self, stamp, duration, tools=1, output=10, reasoning=4, error=False, args=None):
        content = [{'type': 'toolCall', 'name': 'bash', 'arguments': args if isinstance(args, dict) else {}} for _ in range(tools)]
        return {'type': 'message', 'message': {
            'role': 'assistant', 'timestamp': stamp, 'durationMs': duration,
            'stopReason': 'error' if error else ('toolUse' if tools else 'stop'),
            'usage': {'input': 10, 'cacheRead': 90, 'output': output, 'reasoning': reasoning},
            'content': content,
        }}

    def tool_result(self, stamp, duration):
        return {'type': 'message', 'message': {'role': 'toolResult', 'timestamp': stamp, 'durationMs': duration}}

    def test_v2_offline_ledger(self):
        day = '2026-12-24'
        start = 1798070400000
        model = 'opencode-go/deepseek-v4.1-flash'
        usage = dict(input=10, cacheRead=90, cacheWrite=5, output=8, reasoning=3,
                     cost=dict(input=.01, cacheRead=.09, cacheWrite=.005, output=.008))
        def marker(action, at, **extra):
            data = dict(version=1, session='SECRET', segment='s', date=day, mode='v2', profile=model, action=action, at=start+at)
            return dict(type='custom', customType='daily-segment', data={**data, **extra})
        def call(at):
            return dict(type='message', id=str(at), message=dict(role='assistant', provider='opencode-go', model=model.split('/')[1],
                        content='SECRET', timestamp=start+at, usage=usage, stopReason='stop'))
        def launch(job):
            return dict(type='message', message=dict(role='toolResult', toolName='subagent', details=dict(id=job)))
        session = [self.session('SECRET'), call(0), marker('start', 1), call(2), call(2), launch('one'), launch('lost'),
                   marker('resume', 100), call(200), marker('end', 300, reason='rollback'), marker('start', 301, mode='v1'), call(400)]
        self.write('owner.jsonl', session)
        self.write('fork.jsonl', [self.session('fork'), *session[1:], call(500)])
        self.write('other.jsonl', [self.session('side'), call(600)])
        job = hashlib.sha256(b'one').hexdigest()[:16]
        def row(at, **data):
            return dict(segment='s', at=start+at, **data)
        def sample(at, phase, monthly, rolling, reset):
            return row(at, phase=phase, samples=[dict(provider='opencode', at=start+at, windows=[
                dict(label='Monthly', reset=start+1000, used=monthly), dict(label='5-hour', reset=start+reset, used=rolling)])])
        def child(at, attempt=1, **data):
            return row(at, job=job, attempt=attempt, role='planner', **data)
        first = child(54, seq=1, assistant=True, model='qwen-token-plan-individual/qwen4-max', error=True,
                      quota=True, usage=usage, timestamp=start+54)
        rows = [sample(1, 'start', 5, 98, 80), row(2, response=True), row(3, outcome='dispatch'),
                row(4, outcome='consult', id='abc'), row(4, outcome='consult', id='abc'), child(50, state='start'), first, first,
                child(55, state='fallback', count=1), child(56, 2, state='start'),
                child(57, 2, seq=1, assistant=True, model=model, usage=usage, timestamp=start+57), child(58, 2, state='done', count=1),
                sample(70, 'pre-reset', 6, 99, 80), sample(90, 'post-reset', 7, 1, 2000), sample(100, 'resume', 7, 1, 2000),
                row(110, outcome='wake'), row(120, wait='start'), row(140, wait='end'), row(150, tool=True, human=True, ms=20),
                row(160, tool=True, ms=65), row(200, response=True), row(201, outcome='verified'),
                row(210, job='partial', attempt=1, state='start'), row(220, wait='start'), row(230, wait='end'),
                sample(300, 'end', 9, 3, 2000)]
        folder = self.home / 'state/pi-metrics'
        folder.mkdir(parents=True)
        (folder / (day+'.jsonl')).write_text(''.join(json.dumps(r)+'\n' for r in rows) + '{partial')
        result = self.run_metrics('--v2', day)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('SECRET', result.stdout)
        data = json.loads(result.stdout)
        self.assertTrue(data['mixed_v1'])
        self.assertEqual(data['parent']['calls'], 2)
        self.assertEqual(data['parent_before_first_dispatch']['calls'], 1)
        self.assertEqual(data['profiles'], [model])
        self.assertEqual(data['parent']['unpriced_records'], 0)
        self.assertEqual(data['all_observed']['tokens_observed'], dict(input=40, cacheRead=360, cacheWrite=20, output=32, reasoning=12))
        self.assertEqual(data['all_observed']['peak_calls_5h'], 4)
        self.assertEqual(data['all_observed']['quota_errors'], 1)
        self.assertEqual(data['all_observed']['list_usd_observed'], .452)
        self.assertEqual(data['pricing']['20_days_observed_list_usd'], 9.04)
        self.assertIsNone(data['actual_bill_usd'])
        self.assertEqual(data['outcomes_observed']['consult'], 1)
        self.assertEqual([a['state'] for a in data['attempts']], ['fallback', 'done', 'incomplete'])
        for k in ('missing_jobs', 'unobserved_attempts', 'incomplete_attempts', 'malformed_records'):
            self.assertEqual(data['coverage'][k], 1)
        self.assertEqual(data['coverage']['duplicates_removed'], 3)
        self.assertEqual(data['timing']['tool_ms_sum_including_parallel'], 85)
        self.assertEqual(data['timing']['wake_to_first_response_ms_excluding_observed_human_wait'], [60])
        allowance = data['allowance']
        self.assertIn('concurrent sessions', allowance['scope'])
        self.assertEqual([s['change_pp'] for s in allowance['samples'] if s['window']=='5-hour'], [None, 1, None, 0, 2])
        self.assertTrue([s['reset_changed'] for s in allowance['samples'] if s['window']=='5-hour'][2])
        self.assertEqual(allowance['20_identical_days_monthly']['opencode'], dict(used_pct=80, headroom_pp=20))
        self.assertEqual(allowance['failed_or_empty']['qwen'], 5)
        self.assertIsNone(data['outcomes_observed']['rework'])

    def test_v2_partial_prices_concurrent_allowance_and_failed_child(self):
        day = '2026-12-25'
        start = 1798156800000
        session = [self.session('owner'), dict(type='custom', customType='daily-segment', data=dict(
            version=1, date=day, session='owner', segment='s2', mode='v2', profile='opencode-go/deepseek-v4.1-flash',
            at=start+1, action='start')),
            dict(type='message', id='a1', message=dict(role='assistant', provider='opencode-go', model='deepseek-v4.1-flash',
                timestamp=start+2, usage=dict(input=10, cacheRead=0, cacheWrite=0, output=5, reasoning=0), stopReason='stop')),
            dict(type='message', message=dict(role='toolResult', toolName='subagent', details=dict(id='jobx'))),
            dict(type='custom', customType='daily-segment', data=dict(
                version=1, date=day, session='owner', segment='s2', mode='v2', profile='opencode-go/deepseek-v4.1-flash',
                at=start+100, action='end', reason='end-day'))]
        self.write('owner.jsonl', session)
        job = hashlib.sha256(b'jobx').hexdigest()[:16]
        def sample(at, phase, used, reset):
            return dict(segment='s2', at=start+at, phase=phase, samples=[dict(provider='opencode', at=start+at, windows=[
                dict(label='Monthly', reset=start+reset, used=used)])])
        rows = [sample(1, 'start', 10, 5000), dict(segment='s2', at=start+4, job=job, attempt=1, role='worker', state='start'),
                dict(segment='s2', at=start+5, job=job, attempt=1, role='worker', state='failed', count=0),
                sample(100, 'end', 25, 5000)]
        folder = self.home / 'state/pi-metrics'
        folder.mkdir(parents=True)
        (folder / (day+'.jsonl')).write_text(''.join(json.dumps(r)+'\n' for r in rows))
        result = self.run_metrics('--v2', day)
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(result.stdout)
        self.assertEqual(data['parent']['calls'], 1)
        self.assertEqual(data['parent']['unpriced_records'], 1)
        self.assertIsNone(data['parent']['list_usd_observed'])
        self.assertIsNone(data['all_observed']['list_usd_observed'])
        self.assertIsNone(data['pricing']['20_days_observed_list_usd'])
        self.assertEqual(data['parent']['tokens_observed']['input'], 10)
        self.assertEqual(data['attempts'][0]['state'], 'failed')
        self.assertEqual(data['attempts'][0]['models'], [])
        self.assertEqual(data['coverage']['unobserved_attempts'], 1)
        monthly = [s for s in data['allowance']['samples'] if s['provider']=='opencode']
        self.assertEqual([s['change_pp'] for s in monthly], [None, 15])
        self.assertIn('concurrent sessions', data['allowance']['scope'])

    def test_v2_unobserved_is_not_free(self):
        day = '2026-12-24'
        self.assertEqual(self.run_metrics('--v2', day).returncode, 1)
        self.write('lost.jsonl', [self.session('owner'), dict(type='custom', customType='daily-segment', data=dict(
            version=1, date=day, session='owner', segment='s', mode='v2', at=100, action='resume')),
            dict(type='message', message=dict(role='assistant', errorMessage='SECRET', usage=dict(input=0, output=0),
                 provider='SECRET', model='SECRET', stopReason='error'))])
        result = self.run_metrics('--v2', day)
        self.assertNotIn('SECRET', result.stdout)
        data = json.loads(result.stdout)
        self.assertEqual(data['coverage']['open_segments'], 1)
        self.assertEqual(data['coverage']['missing_snapshots'], 3)
        self.assertIsNone(data['all_observed']['tokens_observed']['input'])
        self.assertIsNone(data['all_observed']['list_usd_observed'])

    def test_main_session_batching_and_privacy(self):
        self.write('small.jsonl', [
            self.session('small-session'),
            self.user(1704153600000, '# /run-day\n\nArguments:'),
            self.assistant(1704153601000, 1000, tools=0, output=5, reasoning=1),
        ])
        self.write('main.jsonl', [
            self.session('main-session-secret'),
            self.user(1704153600000, [{'type': 'text', 'text': '# /run-day\n\nArguments:'}]),
            {'type': 'thinking_level_change', 'timestamp': '2024-01-02T00:00:00Z', 'thinkingLevel': 'private-level'},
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
            'thinking_level_changes: 1', 'thinking_level_calls: other=3', 'thinking_level_call_pct: other=100.0',
            'inbox_wake_packets: 0', 'inbox_wake_files: 0', 'inbox_wake_truncated: 0',
            'inbox_file_opens: 0', 'inbox_truncated_opens: 0', 'inbox_untruncated_opens: 0',
        ):
            self.assertIn(expected, out)
        for forbidden in ('main-session-secret', 'do-not-print', 'small-session', 'private-level'):
            self.assertNotIn(forbidden, out)

    def test_thinking_levels_and_inbox_wake_packet_opens(self):
        first = '20240102T000000-ECFX-1-abcd.md'
        second = '20240102T000001-ECFX-2-efgh.md'
        packet = (f'inbox: 2 new\n\n{first}\nsecret body\n\n{second}\n'
                  + 'x' * 1200 + f'\n[+500 chars: {second}]')
        self.write('day.jsonl', [
            self.session('day-session'),
            self.user(1704153600000, '# /run-day'),
            {'type': 'custom_message', 'customType': 'daily-event', 'content': packet,
             'display': True, 'timestamp': '2024-01-02T00:00:02Z'},
            {'type': 'thinking_level_change', 'timestamp': '2024-01-02T00:00:03Z', 'thinkingLevel': 'high'},
            self.assistant(1704153603000, 1000, tools=1, args={'path': f'/tmp/run-day/inbox/{second}'}),
            {'type': 'thinking_level_change', 'timestamp': '2024-01-02T00:00:04Z', 'thinkingLevel': 'low'},
            self.assistant(1704153605000, 1000, tools=1, args={'path': f'/tmp/run-day/inbox/{first}'}),
        ])
        result = self.run_metrics('2024-01-02')
        self.assertEqual(result.returncode, 0, result.stderr)
        out = result.stdout
        for expected in (
            'thinking_level_changes: 2', 'thinking_level_calls: high=1 low=1',
            'thinking_level_call_pct: high=50.0 low=50.0', 'inbox_wake_packets: 1',
            'inbox_wake_files: 2', 'inbox_wake_truncated: 1', 'inbox_file_opens: 2',
            'inbox_truncated_opens: 1', 'inbox_untruncated_opens: 1',
        ):
            self.assertIn(expected, out)
        self.assertNotIn('secret body', out)
        self.assertNotIn(first, out)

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
