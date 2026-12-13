#!/usr/bin/env python3
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name('day-status')
START = b'<!-- start-day:start -->'
END = b'<!-- start-day:end -->'
BLOCK = START + b'\n#### Plan\n\n- [ ] reply to A <!-- p1 -->\n  - [!] waiting\n- [X] done\nOther text\n' + END + b'\n'


class SlackContext(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        (self.root / 'diary').mkdir()
        (self.root / 'state').mkdir()
        self.env = dict(os.environ, DIARY_DIR=str(self.root / 'diary'),
                        RUN_DAY_STATE_DIR=str(self.root / 'state'), TZ='America/New_York')

    def run_context(self, now):
        return subprocess.run([str(SCRIPT), '--slack-context'], env=dict(self.env, DAY_STATUS_NOW=str(now)),
                              capture_output=True)

    def test_old_steps_equivalence_and_boundaries(self):
        for date, now, midnight in [('2023-12-31', 1704085199, 1703998800),
                                    ('2024-01-01', 1704085200, 1704085200),
                                    ('2024-01-01', 1704085201, 1704085200),
                                    ('2024-03-10', 1710118800, 1710046800),
                                    ('2024-11-03', 1730678400, 1730606400)]:
            with self.subTest(date=date):
                diary = self.root / 'diary' / (date + '.md')
                diary.write_bytes(b'outside\n' + BLOCK + b'outside after\n')
                cursor = self.root / 'state' / (date + '.slack-checked')
                for value in (None, b'1234567890\n'):
                    if value is not None:
                        cursor.write_bytes(value)
                    before = {p: p.read_bytes() for d in ('state', 'diary') for p in (self.root / d).iterdir()}
                    result = self.run_context(now)
                    expected = (f'today: {date}\nnow: {now}\nlocal midnight: {midnight}\nwindow start: '
                                f'{int(value) if value else midnight}\nplan block:\n').encode() + BLOCK
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout, expected)
                    self.assertEqual(before, {p: p.read_bytes() for d in ('state', 'diary') for p in (self.root / d).iterdir()})
                cursor.unlink()

    def test_future_cursor_fails_closed_and_equal_is_allowed(self):
        now = 1704085201
        diary = self.root / 'diary' / '2024-01-01.md'
        diary.write_bytes(BLOCK)
        cursor = self.root / 'state' / '2024-01-01.slack-checked'
        for value in (now + 1, now + 86400, 99999999999999999999):
            with self.subTest(cursor=value):
                cursor.write_text(f'{value}\n')
                before = {p: p.read_bytes() for d in ('state', 'diary') for p in (self.root / d).iterdir()}
                result = self.run_context(now)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, b'')
                self.assertEqual(before, {p: p.read_bytes() for d in ('state', 'diary') for p in (self.root / d).iterdir()})
        cursor.write_text(f'{now}\n')
        result = self.run_context(now)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f'window start: {now}\n'.encode(), result.stdout)

    def test_fresh_plan_and_exact_final_bytes(self):
        diary = self.root / 'diary' / '2024-01-01.md'
        for block in (BLOCK, BLOCK.rstrip(b'\n'), BLOCK.replace(b'\n', b'\r\n')):
            diary.write_bytes(b'outside\n' + block + b'after' if block.endswith(b'\n') else b'outside\n' + block)
            result = self.run_context(1704085201)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.split(b'plan block:\n', 1)[1], block)

    def test_missing_and_malformed_inputs(self):
        now = 1704085201
        diary = self.root / 'diary' / '2024-01-01.md'
        self.assertNotEqual(self.run_context(now).returncode, 0)
        for data in (b'no plan\n', START + b'\nincomplete\n', END + b'\n' + START + b'\n'):
            diary.write_bytes(data)
            self.assertNotEqual(self.run_context(now).returncode, 0)
        diary.write_bytes(BLOCK)
        cursor = self.root / 'state' / '2024-01-01.slack-checked'
        for value in (b'', b'abc\n', b'123\n456\n', b'-1\n'):
            cursor.write_bytes(value)
            result = self.run_context(now)
            self.assertNotEqual(result.returncode, 0, value)
            self.assertEqual(result.stdout, b'')
            self.assertEqual(cursor.read_bytes(), value)


if __name__ == '__main__':
    unittest.main()
