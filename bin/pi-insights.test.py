#!/usr/bin/env python3
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / 'bin/pi-insights'
STAMP = '2024-02-01T08:00:00Z'
PROMPT = 'Check the private approval before posting'


def msg(i, role='assistant', text: str | list = 'private', at=STAMP, **fields):
    return dict(type='message', id=str(i), message=dict(role=role, timestamp=at, content=text, **fields))


def tool(i, error=True):
    return msg(i, 'toolResult', toolName='edit', toolCallId=str(i), isError=error)


class Insights(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=ROOT)
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.env = dict(os.environ, HOME=tmp.name, TZ='America/Los_Angeles', REVIEW_TODAY='2024-03-19',
                        PI_SESSIONS_DIR=tmp.name)

    def write(self, name, rows, **header):
        data = [dict(type='session', id=name, **header), *rows]
        (self.home / (name + '.jsonl')).write_text(''.join(json.dumps(r) + '\n' for r in data))

    def report(self, *args):
        output = subprocess.check_output([SCRIPT, *args], env=self.env, text=True)
        self.assertNotIn('private', output)
        return json.loads(output)

    def test_calendar_boundaries(self):
        for i, t in enumerate(['2024-02-01T07:59:59Z', STAMP, '2024-03-01T07:59:59Z', '2024-03-01T08:00:00Z']):
            self.write(str(i), [msg(0, 'user', '# /run-day', t), msg(1, at=t), msg(2, 'user', PROMPT, t)])
        report = self.report()
        self.assertEqual(report, self.report('2024-02'))
        self.assertEqual(report['calendar_days'], 29)
        self.assertEqual(list(report['by_date']), ['2024-02-01', '2024-02-29'])
        self.assertEqual(report['repeated_human_candidates_by_date'], [{'2024-02-01': 1, '2024-02-29': 1}])
        self.env['REVIEW_TODAY'] = '2025-01-01'
        self.assertEqual(self.report()['month'], '2024-12')

    def test_split_replay_and_side_sessions(self):
        start = msg(0, 'user', '# /run-day\n\nArguments:')
        segment: dict = dict(type='custom', customType='daily-segment', data=dict(
            version=1, session='second', date='2024-02-01', action='resume', mode='v2'))
        self.write('first', [msg(-1), start, msg(1), msg(1), tool(2), tool(2), tool(3), tool(4, False)])
        self.write('second', [segment, msg(1), tool(2), msg(3, 'user', PROMPT),
                              dict(segment, data=dict(segment['data'], action='end')), msg(4)])
        self.write('fork', [start, msg(1), segment, msg(2)], parentSession='first')
        self.write('side', [msg(0, 'user', 'explain /daily:run-day'), msg(1), segment, msg(2)])
        self.write('dry', [msg(0, 'user', '/run-day --dry'), msg(1)])
        report = self.report()
        self.assertEqual(report['scan_gaps']['duplicates_removed'], 2)
        self.assertEqual(report['by_date']['2024-02-01'], dict(sessions=2, assistant_calls=2,
            edit_results=4, edit_errors=3, edit_consecutive_errors=1, edit_next_result_ok=1,
            human_candidates=1, candidate_after_edit_failure=1))

    def test_injections_and_no_raw_fields(self):
        self.write('private', [msg(0, 'user', '/run-day'), msg(1, text=[dict(type='toolCall', arguments={'private': 1})]),
            msg(2, 'toolResult', toolCallId='private', toolName='private', isError=True),
            dict(type='custom_message', id='event', customType='daily-event', timestamp=STAMP, content=PROMPT),
            msg(3, 'user', PROMPT, source='extension'), msg(4, 'user', PROMPT, isInjected=True),
            msg(5, 'user', '[pi-sub] ' + PROMPT), msg(6, 'user', 'inbox: 3 new\n' + PROMPT),
            msg(7, 'user', [dict(type='text', text=PROMPT, automated=True)]), msg(8, 'user', 'yes'),
            msg(9, 'user', PROMPT), msg(10, stopReason='error'), msg(11, stopReason='stop')])
        day = self.report()['by_date']['2024-02-01']
        self.assertEqual(day['human_candidates'], 1)
        self.assertEqual(day['excluded_user_entries'], 6)
        self.assertEqual(day['injected_events'], 1)
        self.assertEqual(day['model_resumed'], 1)
        self.assertNotIn('candidate_after_other_failure', day)

    def test_no_data(self):
        self.assertEqual(self.report()['observed_days'], 0)
        self.write('empty', [msg(0, 'user', '# /run-day')])
        self.write('unknown', [dict(type='custom_message', customType='daily-event', timestamp=STAMP), msg(1)])
        (self.home / 'bad.jsonl').write_text('{private')
        report = self.report()
        self.assertEqual(report['by_date'], {})
        self.assertEqual(len(report['unobserved_dates']), 29)
        self.assertEqual(report['markers_without_assistant'], ['2024-02-01'])
        self.assertEqual(report['scan_gaps']['malformed_records'], 1)
        self.assertEqual(report['scan_gaps']['unlinked_daily_events'], 1)

    def test_review_twins(self):
        for path in ('pi/prompts/review.md', 'claude/daily/commands/review.md'):
            brief = (ROOT / path).read_text().split('**Month only**')[1].split('4. ')[0]
            for phrase in ('bin/pi-insights <id>', '### Pi daily Insights', 'two distinct dates',
                           'keep / cut / add / enforce', 'or change rules'):
                self.assertIn(phrase, brief)


if __name__ == '__main__':
    unittest.main()
