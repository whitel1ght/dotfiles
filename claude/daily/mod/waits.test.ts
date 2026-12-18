import { test, expect } from 'claude-code/testing'
import { formatPrompt } from './events.ts'
import { parseRunState } from './runstate.ts'
import type { DayEvent, RunItem } from './types.ts'
import { eventWaitSuffix, recheckDue, recheckMarkerPath, recheckPrompt } from './waits.ts'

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

test('an old state file that says waiting=gitlab still reads and renders', async () => {
  const runs = parseRunState('# run-day 2026-10-08\n- ecfx-1 | class=wait | waiting=gitlab | check=2026-10-20\n')
  expect(eventWaitSuffix(runs, ev({ ticket: 'ECFX-1' }), '2026-10-08')).toBe(' | waiting on gitlab | not due until 2026-10-20')
  expect(recheckPrompt(recheckDue(runs, '2026-10-20'))).toBe('[daily-recheck] 1 item due for a recheck: ecfx-1 (gitlab, 10-20)')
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
  expect(recheckPrompt([{ key: 'ecfx-1', reason: '', check: '2026-10-08' }])).toBe('[daily-recheck] 1 item due for a recheck: ecfx-1 (10-08)')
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
