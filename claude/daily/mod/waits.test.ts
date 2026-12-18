import { test, expect } from 'claude-code/testing'
import { formatPrompt } from './events.ts'
import type { DayEvent, RunItem } from './types.ts'
import {
  eventWaitSuffix,
  isObservable,
  recheckDue,
  recheckMarkerPath,
  recheckPrompt,
  WAIT_REASONS,
  waitNote,
} from './waits.ts'

const run = (o: Partial<RunItem> = {}): RunItem => ({
  key: 'ecfx-1',
  cls: 'auto',
  agent: '',
  worktree: '',
  mrs: [],
  retries: 0,
  needsYou: false,
  owner: 'main',
  waiting: '',
  check: '',
  round: '',
  ...o,
})

const ev = (o: Partial<DayEvent> = {}): DayEvent => ({ kind: 'review', ...o })

test('the eight wait reasons are the only ones a playbook writes; unknown values still read', async () => {
  expect([...WAIT_REASONS]).toEqual(['approval', 'merge', 'pipeline', 'release', 'decision', 'external-session', 'human-response', 'scheduled'])
  expect(run({ waiting: 'reviewers' }).waiting).toBe('reviewers')
})

test('isObservable is true only for approval, merge and pipeline', async () => {
  for (const reason of ['approval', 'merge', 'pipeline']) expect(isObservable(reason)).toBe(true)
  for (const reason of ['release', 'decision', 'external-session', 'human-response', 'scheduled', '', 'reviewers']) {
    expect(isObservable(reason)).toBe(false)
  }
})

test('waitNote names the reason only when the check is still in the future', async () => {
  expect(waitNote(run({ check: '2026-12-18' }), '2026-12-17')).toBe('not due until 2026-12-18')
  expect(waitNote(run({ waiting: 'release', check: '2026-12-18' }), '2026-12-17')).toBe('waiting on release, not due until 2026-12-18')
  expect(waitNote(run({ waiting: 'release', check: '2026-12-17' }), '2026-12-17')).toBe('')
  expect(waitNote(run({ waiting: 'release', check: '2026-12-16' }), '2026-12-17')).toBe('')
  expect(waitNote(run({ waiting: 'release' }), '2026-12-17')).toBe('')
  expect(waitNote(run({ check: '2026-12-18' }), '2026-12-17').includes('\n')).toBe(false)
})

test('recheckDue returns empty, due and overdue checks sorted by check then key', async () => {
  const runs = [
    run({ key: 'ecfx-2', waiting: 'human-response', check: '2026-12-17' }),
    run({ key: 'ecfx-1', waiting: 'release', check: '2026-12-18' }),
    run({ key: 'ecfx-3', waiting: 'decision', check: '2026-12-18' }),
    run({ key: 'ecfx-4', waiting: 'approval', check: '2026-12-19' }),
    run({ key: 'ecfx-5', waiting: 'approval' }),
  ]
  expect(recheckDue(runs, '2026-12-18')).toEqual([
    { key: 'ecfx-2', reason: 'human-response', check: '2026-12-17' },
    { key: 'ecfx-1', reason: 'release', check: '2026-12-18' },
    { key: 'ecfx-3', reason: 'decision', check: '2026-12-18' },
  ])
  expect(recheckDue(runs, '2026-12-16')).toEqual([])
})

test('recheckPrompt is one line with the count and MM-DD dates', async () => {
  const due = [
    { key: 'ecfx-20129', reason: 'release', check: '2026-12-18' },
    { key: 'ecfx-19460', reason: 'human-response', check: '2026-12-17' },
  ]
  expect(recheckPrompt(due)).toBe('[daily-recheck] 2 items due for a recheck: ecfx-20129 (release, 12-18), ecfx-19460 (human-response, 12-17)')
  expect(recheckPrompt([due[0]])).toBe('[daily-recheck] 1 item due for a recheck: ecfx-20129 (release, 12-18)')
  expect(recheckPrompt([])).toBe('[daily-recheck] 0 items due for a recheck: ')
  expect(recheckPrompt(due).includes('\n')).toBe(false)
})

test('the recheck marker sits beside the run state', async () => {
  expect(recheckMarkerPath('/state/', '2026-12-18')).toBe('/state/2026-12-18.runstate')
  expect(recheckMarkerPath('/state', '2026-12-18')).toBe('/state/2026-12-18.runstate')
})

test('eventWaitSuffix matches the run-state item by ticket or mr= and appends the wait', async () => {
  const runs = [
    run({ key: 'ecfx-1', waiting: 'approval', check: '2026-12-18', mrs: ['ecfx/ecfx-backend!7418'] }),
    run({ key: 'ecfx-2', waiting: 'merge' }),
    run({ key: 'ecfx-3' }),
  ]
  expect(eventWaitSuffix(runs, ev({ ticket: 'ECFX-1' }), '2026-12-17')).toBe(' | waiting on approval | not due until 2026-12-18')
  expect(eventWaitSuffix(runs, ev({ repo: 'ecfx/ecfx-backend', mr: 7418 }), '2026-12-17')).toBe(' | waiting on approval | not due until 2026-12-18')
  expect(eventWaitSuffix(runs, ev({ ticket: 'ECFX-2' }), '2026-12-17')).toBe(' | waiting on merge')
  expect(eventWaitSuffix(runs, ev({ ticket: 'ECFX-3' }), '2026-12-17')).toBe('')
  expect(eventWaitSuffix(runs, ev({ ticket: 'ECFX-9' }), '2026-12-17')).toBe('')
  expect(eventWaitSuffix(runs, ev({ repo: 'ecfx/ecfx-admin', mr: 1 }), '2026-12-17')).toBe('')
})

test('an event line names the wait after the unchanged five fields', async () => {
  const event = ev({ ticket: 'ECFX-1', repo: 'ecfx/ecfx-backend', mr: 7418, summary: 'please fix', url: 'u' })
  const runs = [run({ key: 'ecfx-1', waiting: 'approval', check: '2026-12-18', mrs: ['ecfx/ecfx-backend!7418'] })]
  expect(formatPrompt(event) + eventWaitSuffix(runs, event, '2026-12-17')).toBe(
    '[daily-event] review | backend!7418 | ECFX-1 | please fix | u | waiting on approval | not due until 2026-12-18',
  )
  expect(formatPrompt(event) + eventWaitSuffix([run({ key: 'ecfx-1' })], event, '2026-12-17')).toBe(
    '[daily-event] review | backend!7418 | ECFX-1 | please fix | u',
  )
})
