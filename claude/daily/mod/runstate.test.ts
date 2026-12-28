import { test, expect } from 'claude-code/testing'
import { externalKey, parseRunState, priorityKeys, runStateHeader } from './runstate.ts'
import { RUN_STATE } from './fixtures.ts'

test('parseRunState reads every field and lowercases the key', async () => {
  const runs = parseRunState(RUN_STATE)
  expect(runs.length).toBe(3)
  expect(runs[0]).toEqual({
    key: 'ecfx-18169',
    cls: 'auto',
    agent: 'a1b2c3',
    worktree: '/Users/dmitry/projects/worktrees/ecfx-dashboard/ECFX-18169',
    mrs: ['ecfx/ecfx-dashboard!2231'],
    retries: 1,
    needsYou: true,
    owner: 'main',
    waiting: '',
    check: '',
    round: '',
  })
})

test('a dash means empty, and missing fields default', async () => {
  const [, queued, me] = parseRunState(RUN_STATE)
  expect(queued.agent).toBe('')
  expect(queued.mrs.length).toBe(0)
  expect(queued.needsYou).toBe(false)
  expect(me.key).toBe('ecfx-9190')
  expect(me.retries).toBe(0)
})

test('header lines, blanks and junk are skipped', async () => {
  expect(parseRunState('# run-day\nmax_agents: 3\n\nrandom').length).toBe(0)
  expect(parseRunState('').length).toBe(0)
})

test('a garbled retries value reads as 0', async () => {
  expect(parseRunState('- ecfx-1 | retries=abc')[0].retries).toBe(0)
})

test('owner reads external:KEY and externalKey extracts the key', async () => {
  const [handed] = parseRunState('- ecfx-17992 | class=auto | agent=- | worktree=- | mr=- | retries=0 | needs_you=no | owner=external:ECFX-17992')
  expect(handed.owner).toBe('external:ECFX-17992')
  expect(externalKey(handed.owner)).toBe('ECFX-17992')
  expect(externalKey('main')).toBe('')
})

test('an absent, empty or dash owner reads as main', async () => {
  expect(parseRunState('- ecfx-1 | class=auto')[0].owner).toBe('main')
  expect(parseRunState('- ecfx-1 | owner=')[0].owner).toBe('main')
  expect(parseRunState('- ecfx-1 | owner=-')[0].owner).toBe('main')
})

test('waiting reads the reason an item is parked on; absent, empty or dash is none', async () => {
  const [parked] = parseRunState('- ecfx-1 | class=auto | owner=main | waiting=gitlab')
  expect(parked.waiting).toBe('gitlab')
  expect(parseRunState('- ecfx-1 | class=auto')[0].waiting).toBe('')
  expect(parseRunState('- ecfx-1 | waiting=-')[0].waiting).toBe('')
})

test('check reads the date the day may look again; absent, empty or dash is none', async () => {
  expect(parseRunState('- ecfx-1 | waiting=release | check=2026-12-18')[0].check).toBe('2026-12-18')
  expect(parseRunState('- ecfx-1 | waiting=release')[0].check).toBe('')
  expect(parseRunState('- ecfx-1 | check=-')[0].check).toBe('')
  expect(parseRunState('- ecfx-1 | check=')[0].check).toBe('')
})

test('round reads the id, and a dash or a missing field is empty', async () => {
  expect(parseRunState('- ecfx-1 | agent=- | round=abc')[0].round).toBe('abc')
  expect(parseRunState('- ecfx-1 | round=-')[0].round).toBe('')
  expect(parseRunState('- ecfx-1 | agent=a1')[0].round).toBe('')
})

test('runStateHeader reads top-level headers only, tolerates case and leading whitespace', async () => {
  const state = [
    '# run-day 2026-01-01',
    '  Max_Agents: 3',
    'Priority: ECFX-11, ECFX-12',
    '- ecfx-11 | class=auto',
    'notes:',
    '  priority: ecfx-99',
  ].join('\n')
  expect(runStateHeader(state, 'max_agents')).toBe('3')
  expect(runStateHeader(state, 'priority')).toBe('ecfx-11, ecfx-12')
  expect(runStateHeader(state, 'pause')).toBe(null)
})

test('a duplicate header reads empty, and a notes line never acts as a header', async () => {
  expect(runStateHeader('Priority: ecfx-1\npriority: ecfx-2\n- ecfx-1 | class=auto\n', 'priority')).toBe('')
  expect(runStateHeader('# run-day 2026-01-01\nnotes:\n  priority: ecfx-12\n', 'priority')).toBe(null)
})

test('priorityKeys lists the named keys, with dash, empty or duplicate as none', async () => {
  expect(priorityKeys('priority: -\n')).toEqual([])
  expect(priorityKeys('priority: ECFX-11, ecfx-12\n')).toEqual(['ecfx-11', 'ecfx-12'])
  expect(priorityKeys('priority: ecfx-1\npriority: ecfx-2\n')).toEqual([])
  expect(priorityKeys('')).toEqual([])
})
