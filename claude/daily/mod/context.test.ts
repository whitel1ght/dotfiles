import { test, expect } from 'claude-code/testing'
import { fitSections, formatDirections, formatRunContext, formatSystemMap } from './context.ts'

const run = (state: string, plan = '', notes = '', format: 'claude' | 'pi' = 'pi', head = 'head') =>
  formatRunContext(head, { path: 'state', text: state }, { path: 'diary', text: plan },
    { path: 'agent', text: notes }, format)
const PLAN = '\n\n## Diary plan block (diary)\n'
const STATE = '\n\n## Run state (state)\n'
const AGENT = '\n\n## Agent notes (agent)\n'
const AGENT_MARK = '\n[agent notes truncated: run day-agent show]'
const PLAN_MARK = '\n[plan block truncated]'

test('empty sections and standing directions alone', async () => {
  expect(fitSections(null, formatDirections(''), formatSystemMap('# only the title\n')))
    .toEqual({ runState: null, directions: null, systemMap: null })
  expect(fitSections(null, formatDirections('- rule'), null)).toEqual({
    runState: null, directions: '## Standing directions\nRules the user gave in earlier sessions. Follow them.\n- rule', systemMap: null,
  })
})

test('oversized state keeps its leading 6000 characters, ahead of plan and notes', async () => {
  const prefix = 'head' + PLAN + STATE
  const expected = prefix + '🙂'.repeat(6000 - prefix.length)
  for (const format of ['claude', 'pi'] as const) {
    expect(run('🙂'.repeat(7000), 'discarded plan', 'discarded notes', format)).toBe(expected)
  }
})

test('Claude strips a newline at the plan cut while Pi retains it', async () => {
  const chars = 'p'.repeat(2999)
  const plan = chars + '\nremainder'
  expect(run('state', plan, '', 'claude')).toBe('head' + PLAN + chars + PLAN_MARK + STATE + 'state')
  expect(run('state', plan)).toBe('head' + PLAN + chars + '\n' + PLAN_MARK + STATE + 'state')
})

test('Claude reserves room for a plan that Pi drops with UTF-16-heavy state', async () => {
  const state = '🙂'.repeat(2800)
  const head = 'h'.repeat(450)
  const plan = 'p'.repeat(3800)
  const kept = 6000 - head.length - PLAN.length - STATE.length - 2800 - 40
  expect(run(state, plan, '', 'claude', head)).toBe(head + PLAN + 'p'.repeat(kept) + PLAN_MARK + STATE + state)
  expect(run(state, plan, '', 'pi', head)).toBe(head + PLAN + STATE + state)
})

test('notes cut on full lines, or to the marker alone when space is tight', async () => {
  const entry = '🙂'.repeat(499)
  expect(run('state', 'plan', (entry + '\n').repeat(5)))
    .toBe('head' + PLAN + 'plan' + AGENT + [entry, entry, entry].join('\n') + AGENT_MARK + STATE + 'state')
  const state = 's'.repeat(5850)
  expect(run(state, 'plan', 'x'.repeat(3000))).toBe('head' + PLAN + 'plan' + AGENT_MARK + STATE + state)
})

test('map wins the shared budget by default; stable prefix can reserve room for directions first', async () => {
  const runState = 'r'.repeat(6000)
  const directions = 'd'.repeat(7000)
  const map = 'm'.repeat(3100)
  expect(fitSections(runState, directions, map)).toEqual({
    runState, directions: null, systemMap: 'm'.repeat(2994) + '\n(cut)',
  })
  expect(fitSections('pointer', directions, map, { room: 20, directionsFirst: true })).toEqual({
    runState: 'pointer', directions: 'd'.repeat(14) + '\n(cut)', systemMap: null,
  })
})

test('a Claude cut strips trailing LFs before the marker and reclaims that room', async () => {
  const map = 'map\n\nrest of map'
  expect(fitSections(null, 'r', map, { room: 11, format: 'claude' }))
    .toEqual({ runState: null, directions: 'r', systemMap: 'map\n(cut)' })
  expect(fitSections(null, 'r', map, { room: 11 }))
    .toEqual({ runState: null, directions: null, systemMap: 'map\n\n\n(cut)' })
})
