import { test, expect } from 'claude-code/testing'
import { parseItems } from './diary.ts'
import { parseRunState } from './runstate.ts'
import { joinRows, newlyNeedsYou, panelGroups, statusLine } from './view.ts'
import { DIARY, DIARY_UNPLANNED, RUN_STATE } from './fixtures.ts'

const items = parseItems(DIARY)
const runs = parseRunState(RUN_STATE)

test('joinRows matches an agent by id first, then by description', async () => {
  const byId = joinRows(items, runs, [{ id: 'a1b2c3', description: 'whatever', status: 'running' }])
  expect(byId.find(r => r.key === 'ecfx-18169')?.running).toBe(true)
  const byDesc = joinRows(items, [{ ...runs[0], agent: '' }], [{ id: 'zzz', description: 'ECFX-18169 fix', status: 'running' }])
  expect(byDesc.find(r => r.key === 'ecfx-18169')?.running).toBe(true)
})

test('an idle or completed agent is not running', async () => {
  const rows = joinRows(items, runs, [{ id: 'a1b2c3', description: '', status: 'completed' }])
  expect(rows.find(r => r.key === 'ecfx-18169')?.running).toBe(false)
})

test('needsYou drops once the item is ticked', async () => {
  const ticked = items.map(i => (i.text.startsWith('ecfx-18169') ? { ...i, marker: 'x' as const } : i))
  expect(joinRows(items, runs, []).find(r => r.key === 'ecfx-18169')?.needsYou).toBe(true)
  expect(joinRows(ticked, runs, []).find(r => r.key === 'ecfx-18169')?.needsYou).toBe(false)
})

test('statusLine shows day done/total and only non-zero segments', async () => {
  const rows = joinRows(items, runs, [{ id: 'a1b2c3', description: '', status: 'running' }])
  expect(statusLine(rows)).toBe('day 1/7 · \u{f013} 1 running · \u{f256} 1 needs you')
  expect(statusLine(joinRows(items, [], []))).toBe('day 1/7')
  expect(statusLine([])).toBe('day 0/0')
})

test('panelGroups orders known groups, then Waiting, and badges rows', async () => {
  const groups = panelGroups(joinRows(items, runs, [{ id: 'a1b2c3', description: '', status: 'running' }]))
  expect(groups.map(g => g.group).join(',')).toBe('First,Today,If time,Waiting')
  const today = groups[1].rows[0]
  expect(today.needsYou).toBe(true)
  expect(today.badges.join('|')).toBe('\u{f013} running|\u{f256} needs you|ecfx/ecfx-dashboard!2231')
})

test('panelGroups keeps non-waiting Merge, First, Today, If time order', async () => {
  const md = '<!-- start-day:start -->\n**Merge**\n- [ ] m\n**First**\n- [ ] f\n**Today**\n- [ ] t\n**If time**\n- [ ] i\n<!-- start-day:end -->'
  expect(panelGroups(joinRows(parseItems(md), [], [])).map(g => g.group).join(',')).toBe('Merge,First,Today,If time')
})

test('items outside the known groups sort last', async () => {
  const md = '<!-- start-day:start -->\n**Extra**\n- [ ] x\n**Merge**\n- [ ] y\n<!-- start-day:end -->'
  expect(panelGroups(joinRows(parseItems(md), [], [])).map(g => g.group).join(',')).toBe('Merge,Extra')
})

test('newlyNeedsYou reports only keys that were not already flagged', async () => {
  const rows = joinRows(items, runs, [])
  expect(newlyNeedsYou(new Set(), rows).join(',')).toBe('ecfx-18169')
  expect(newlyNeedsYou(new Set(['ecfx-18169']), rows).length).toBe(0)
})

test('statusLine appends the inbox count only when it is above zero', async () => {
  const rows = joinRows(items, runs, [])
  expect(statusLine(rows, 2)).toBe('day 1/7 · \u{f256} 1 needs you · \u{f01c} 2')
  expect(statusLine(rows, 0)).toBe('day 1/7 · \u{f256} 1 needs you')
  expect(statusLine([], 1)).toBe('day 0/0 · \u{f01c} 1')
})

test('the Unplanned group comes after the known groups and its rows count in the day total', async () => {
  const rows = joinRows(parseItems(DIARY_UNPLANNED), [], [])
  expect(panelGroups(rows).map(g => g.group).join(',')).toBe('Merge,First,Today,If time,Unplanned')
  expect(statusLine(rows)).toBe('day 2/9')
})

test('an item handed to a side session is in Waiting with external and with-you badges, not running', async () => {
  const handed = runs.map(r => (r.key === 'ecfx-18171' ? { ...r, owner: 'external:ECFX-18171' } : r))
  const rows = joinRows(items, handed, [])
  const waiting = panelGroups(rows).find(g => g.group === 'Waiting')
  expect(waiting?.rows.find(r => r.text === 'ecfx-18171 pick up: problems-only filter (utf-8 safe)')?.badges.join('|'))
    .toBe('waiting: external:ECFX-18171; next: handoff inbox|\u{f08e} with you')
  expect(rows.find(r => r.key === 'ecfx-18171')?.running).toBe(false)
})

test('Waiting keeps exact text, IDs, children and source order; clearing the wait restores the original group', async () => {
  const md = '<!-- start-day:start -->\n**First**\n- [ ] ECFX-11 exact text <!-- p1 -->\n  - [ ] Child A\n    detail stays\n- [ ] ready\n**Today**\n- [/] ECFX-12 external one <!-- p2 -->\n<!-- start-day:end -->'
  const run = [
    '- ecfx-11 | class=auto | agent=- | round=- | worktree=- | mr=- | retries=0 | needs_you=no | owner=main | waiting=merge',
    '- ecfx-12 | class=auto | agent=- | round=- | worktree=- | mr=- | retries=0 | needs_you=no | owner=external:ECFX-12',
  ].join('\n')
  const waiting = panelGroups(joinRows(parseItems(md), parseRunState(run), [])).find(g => g.group === 'Waiting')!
  expect(waiting.rows.map(r => r.text)).toEqual([
    'ECFX-11 exact text <!-- p1 -->\n  - [ ] Child A\n    detail stays',
    'ECFX-12 external one <!-- p2 -->',
  ])
  expect(waiting.rows[0].badges[0]).toBe('waiting: merge; next: merge event')
  expect(waiting.rows[1].badges[0]).toBe('waiting: external:ECFX-12; next: handoff inbox')
  const cleared = panelGroups(joinRows(parseItems(md), parseRunState(run.replace('waiting=merge', '')), []))
  expect(cleared.map(g => g.group).join(',')).toBe('First,Waiting')
})

test('an external-owned item is never running, even with a live joined agent', async () => {
  const ext = [{ ...runs[0], owner: 'external:ECFX-18169' }]
  const byId = joinRows(items, ext, [{ id: 'a1b2c3', description: '', status: 'running' }])
  const byDesc = joinRows(items, [{ ...ext[0], agent: '' }], [{ id: 'zzz', description: 'ECFX-18169 fix', status: 'running' }])
  for (const rows of [byId, byDesc]) {
    expect(rows.find(r => r.key === 'ecfx-18169')?.running).toBe(false)
    expect(statusLine(rows).includes('running')).toBe(false)
  }
})

test('description fallback matches the ticket key on a boundary only', async () => {
  const run = { ...runs[0], key: 'ecfx-1817', agent: '' }
  const it = [{ ...items[0], text: 'ECFX-1817 thing' }]
  const join = (d: string) => joinRows(it, [run], [{ id: 'x', description: d, status: 'running' }])[0].agent
  expect(join('ECFX-18171 other')).toBe(null)
  expect(join('preECFX-1817')).toBe(null)
  expect(join('ECFX-1817 fix')?.id).toBe('x')
  expect(join('fix (ECFX-1817)')?.id).toBe('x')
})

test('description fallback prefers a live agent among several with the same key', async () => {
  const run = { ...runs[0], agent: '' }
  const rows = joinRows(items, [run], [
    { id: 'old', description: 'ECFX-18169 first', status: 'completed' },
    { id: 'live', description: 'ECFX-18169 second', status: 'running' },
  ])
  expect(rows.find(r => r.key === 'ecfx-18169')?.agent?.id).toBe('live')
})

test('panelGroups drops a trailing <!-- pN --> from the row text', async () => {
  const md = '<!-- start-day:start -->\n**Today**\n- [ ] reply to Levi <!-- p3 -->\n- [ ] ecfx-1 words <!-- p4 -->  \n<!-- start-day:end -->\n'
  const texts = panelGroups(joinRows(parseItems(md), [], [])).flatMap(g => g.rows.map(r => r.text))
  expect(texts).toEqual(['reply to Levi', 'ecfx-1 words'])
})
