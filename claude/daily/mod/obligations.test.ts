import { test, expect } from 'claude-code/testing'
import {
  dueObligations,
  dueOrOverdueObligations,
  eventMatchesObligation,
  foldObligations,
  formatObligationCheck,
  invalidObligations,
  matchingObligations,
  obligationDuePrompt,
  obligationMarkerPath,
  obligationsPath,
  openObligations,
  overdueObligations,
  parseTrigger,
  selectObligations,
  triggerError,
} from './obligations.ts'
import type { Obligation } from './obligations.ts'

const add = (o: Record<string, unknown>) =>
  JSON.stringify({ type: 'add', id: 'O-1', key: 'ECFX-1', action: 'do the thing', owner: 'main', trigger: 'date:2026-01-02', created: '2026-01-01', ...o })

test('the store path and marker follow RUN_DAY_STATE_DIR and the date', async () => {
  expect(obligationsPath(undefined, { RUN_DAY_STATE_DIR: '/tmp/run-day-x/' })).toBe('/tmp/run-day-x/obligations.jsonl')
  expect(obligationsPath(undefined, { HOME: '/home/t' })).toBe('/home/t/.local/state/run-day/obligations.jsonl')
  expect(obligationsPath('/a/b')).toBe('/a/b/obligations.jsonl')
  expect(obligationMarkerPath('/s/', '2026-01-02')).toBe('/s/2026-01-02.obligations')
})

test('triggers parse the three forms and reject blanks, unknown forms and bad dates', async () => {
  expect(parseTrigger('date:2026-01-02')).toEqual({ type: 'date', date: '2026-01-02' })
  expect(parseTrigger('date:2026-02-30')).toBe(null)
  expect(parseTrigger('event:comment:ECFX-1, dashboard!22')).toEqual({ type: 'event', kind: 'comment', subjects: ['ecfx-1', 'dashboard!22'] })
  expect(parseTrigger('event:*:ecfx/ecfx-backend!9')).toEqual({ type: 'event', kind: '*', subjects: ['backend!9'] })
  expect(parseTrigger('check: answer from Levi')).toEqual({ type: 'check', condition: 'answer from Levi' })
  for (const bad of ['', '  ', 'later', 'date:tomorrow', 'event:', 'event:comment:', 'event:nope:ECFX-1', 'event:comment:not a subject', 'check:  ']) {
    expect(parseTrigger(bad)).toBe(null)
  }
})

test('check: needs a valid check-by; other triggers reject one', async () => {
  expect(triggerError('check: Levi replies', '') ?? '').toContain('check-by')
  expect(triggerError('check: Levi replies', '2026-13-01') ?? '').toContain('check-by')
  expect(triggerError('check: Levi replies', '2026-01-05')).toBe(null)
  expect(triggerError('date:2026-01-02')).toBe(null)
  expect(triggerError('date:2026-01-02', '2026-01-05')).toBe('--check-by is only valid with a check: trigger')
  expect(triggerError('date:2026-01-02', '')).toBe('--check-by is only valid with a check: trigger')
  expect(triggerError('event:merged:ECFX-1', '2026-01-05')).toBe('--check-by is only valid with a check: trigger')
  expect(triggerError('')).toBe('trigger is required')
  expect(triggerError('what') ?? '').toContain('invalid trigger')
})

test('fold applies add, done, dismiss and checkin without rewriting the store', async () => {
  const text = [
    add({ id: 'O-1' }),
    add({ id: 'O-2', trigger: 'check: Levi replies', check_by: '2026-01-03' }),
    JSON.stringify({ type: 'done', id: 'O-1', evidence: 'merged abc' }),
    JSON.stringify({ type: 'checkin', id: 'O-2', note: 'still waiting', next: '2026-01-06' }),
    add({ id: 'O-3', action: 'side session work', owner: 'external:ECFX-3', trigger: 'event:assigned:ECFX-3' }),
  ].join('\n')
  const fold = foldObligations(text)
  expect(fold.malformed).toBe(0)
  expect(fold.nextId).toBe('O-4')
  expect(fold.obligations.length).toBe(3)
  expect(fold.obligations[0].status).toBe('done')
  expect(fold.obligations[0].evidence).toBe('merged abc')
  expect(fold.obligations[1].status).toBe('open')
  expect(fold.obligations[1].checkBy).toBe('2026-01-06')
  expect(fold.obligations[2].owner).toBe('external:ECFX-3')
  expect(dueObligations(fold.obligations, '2026-01-06').map(o => o.id).join(',')).toBe('O-2')
})

test('date checkins move the trigger date; event checkins leave it', async () => {
  const fold = foldObligations(
    [
      add({ id: 'O-1' }),
      add({ id: 'O-2', trigger: 'event:merged:backend!9' }),
      JSON.stringify({ type: 'checkin', id: 'O-1', note: 'not yet', next: '2026-01-09' }),
      JSON.stringify({ type: 'checkin', id: 'O-2', note: 'not yet' }),
    ].join('\n'),
  )
  expect(fold.malformed).toBe(0)
  expect(fold.obligations[0].trigger).toBe('date:2026-01-09')
  expect(fold.obligations[1].trigger).toBe('event:merged:backend!9')
})

test('a checkin on a date or check trigger without next, or after a close, is malformed', async () => {
  const fold = foldObligations(
    [
      add({ id: 'O-1' }),
      JSON.stringify({ type: 'checkin', id: 'O-1', note: 'not yet' }),
      JSON.stringify({ type: 'done', id: 'O-1', evidence: 'done' }),
      JSON.stringify({ type: 'dismiss', id: 'O-1', reason: 'user said no' }),
      'not json',
      JSON.stringify({ type: 'done', id: 'O-9', evidence: 'x' }),
    ].join('\n'),
  )
  expect(fold.malformed).toBe(4)
  expect(fold.obligations[0].status).toBe('done')
  expect(fold.errors.join('\n')).toContain('needs a valid next date')
  expect(fold.errors.join('\n')).toContain('already done')
})

test('open, due and overdue selections use the passed local date', async () => {
  const items: Obligation[] = [
    { id: 'O-1', key: 'A-1', action: 'past', owner: 'main', trigger: 'date:2026-01-01', created: '2025-12-30', status: 'open' },
    { id: 'O-2', key: 'A-2', action: 'today', owner: 'user', trigger: 'date:2026-01-03', created: '2026-01-01', status: 'open' },
    { id: 'O-3', key: 'A-3', action: 'check today', owner: 'main', trigger: 'check: reply', checkBy: '2026-01-03', created: '2026-01-01', status: 'open' },
    { id: 'O-4', key: 'A-4', action: 'future', owner: 'main', trigger: 'date:2026-01-05', created: '2026-01-01', status: 'open' },
    { id: 'O-5', key: 'A-5', action: 'event', owner: 'external:A-5', trigger: 'event:*:A-5', created: '2026-01-01', status: 'open' },
    { id: 'O-6', key: 'A-6', action: 'closed', owner: 'main', trigger: 'date:2026-01-01', created: '2025-12-30', status: 'done' },
  ]
  expect(openObligations(items).map(o => o.id)).toEqual(['O-1', 'O-2', 'O-3', 'O-4', 'O-5'])
  expect(overdueObligations(items, '2026-01-03').map(o => o.id)).toEqual(['O-1'])
  expect(dueObligations(items, '2026-01-03').map(o => o.id)).toEqual(['O-2', 'O-3'])
  expect(dueOrOverdueObligations(items, '2026-01-03').map(o => o.id)).toEqual(['O-1', 'O-2', 'O-3'])
  expect(selectObligations(items, '2026-01-03').overdue.map(o => o.id)).toEqual(['O-1'])
  expect(formatObligationCheck(items[0], '2026-01-03')).toContain('overdue 2026-01-01')
  expect(formatObligationCheck(items[1], '2026-01-03')).toContain('due 2026-01-03')
})

test('event matching uses the event ticket key and normalized MR key, exact kind or *', async () => {
  const ev = { kind: 'comment', ticket: 'ECFX-9', repo: 'ecfx/ecfx-dashboard', mr: 22, summary: 's', url: 'u' }
  const mk = (trigger: string, extra: Partial<Obligation> = {}): Obligation => ({
    id: 'O-1', key: 'ECFX-9', action: 'reply to Bob', owner: 'user', trigger, created: '2026-01-01', status: 'open', ...extra,
  })
  expect(eventMatchesObligation(mk('event:comment:ECFX-9'), ev)).toBe(true)
  expect(eventMatchesObligation(mk('event:comment:dashboard!22'), ev)).toBe(true)
  expect(eventMatchesObligation(mk('event:*:ECFX-9'), ev)).toBe(true)
  expect(eventMatchesObligation(mk('event:review:ECFX-9'), ev)).toBe(false)
  expect(eventMatchesObligation(mk('event:comment:ECFX-10'), ev)).toBe(false)
  expect(eventMatchesObligation(mk('event:comment:dashboard!23'), ev)).toBe(false)
  expect(eventMatchesObligation(mk('date:2026-01-01'), ev)).toBe(false)
  const done = mk('event:comment:ECFX-9', { status: 'done' })
  expect(eventMatchesObligation(done, ev)).toBe(false)
  expect(matchingObligations([mk('event:comment:ECFX-9'), mk('event:comment:ECFX-10')], ev).map(o => o.id)).toEqual(['O-1'])
  const prompt = obligationDuePrompt([mk('event:comment:ECFX-9')], '/daily:run-day')
  expect(prompt).toContain('[daily-obligation]')
  expect(prompt).toContain('O-1')
  expect(prompt).toContain('reply to Bob')
  expect(prompt).toContain('/daily:run-day')
})

test('a long verification contract is clipped in the due wake but whole in check output', async () => {
  const action = `verify: measure ${'x'.repeat(260)}; expected Index Only Scan; window hourly; after deploy`
  const contract: Obligation = {
    id: 'O-1', key: 'ECFX-20203', action, owner: 'run-day', trigger: 'check:deployed', checkBy: '2026-01-02', created: '2026-01-01', status: 'open',
  }
  const prompt = obligationDuePrompt([contract], '/run-day')
  expect(prompt.startsWith('[daily-obligation] due/overdue: O-1 (ECFX-20203, owner run-day, check:deployed): verify: measure ')).toBe(true)
  expect(prompt).toContain('…')
  expect(prompt.includes(action)).toBe(false)
  expect(formatObligationCheck(contract, '2026-01-02')).toContain(action)
  const short = 'verify: measure hourly EXPLAIN; expected Index Only Scan; window hourly; after deploy V1100'
  expect(obligationDuePrompt([{ ...contract, action: short }], '/run-day')).toContain(short)
  const at240 = 'x'.repeat(240)
  const tail = '. Check them and reconcile them in /run-day.'
  const prompt240 = obligationDuePrompt([{ ...contract, action: at240 }], '/run-day')
  expect(prompt240.endsWith(`${at240}${tail}`)).toBe(true)
  expect(prompt240.includes('…')).toBe(false)
  const at241 = 'x'.repeat(241)
  const prompt241 = obligationDuePrompt([{ ...contract, action: at241 }], '/run-day')
  expect(prompt241.endsWith(`${'x'.repeat(239)}…${tail}`)).toBe(true)
  expect(prompt241.includes(at241)).toBe(false)
})

test('strict validation rejects malformed lines and open records missing owner, trigger or check_by, but allows future items', async () => {
  const future = foldObligations([add({ id: 'O-1', trigger: 'date:2099-01-01' }), add({ id: 'O-2', trigger: 'check: reply', check_by: '2099-01-02' })].join('\n'))
  expect(invalidObligations(future)).toEqual([])

  expect(invalidObligations(foldObligations([add({ owner: '' })].join('\n'))).some(e => e.includes('lacks an owner'))).toBe(true)
  expect(invalidObligations(foldObligations([add({ trigger: '' })].join('\n'))).some(e => e.includes('lacks a trigger'))).toBe(true)
  expect(invalidObligations(foldObligations([add({ trigger: 'date:nope' })].join('\n'))).some(e => e.includes('invalid trigger'))).toBe(true)
  expect(invalidObligations(foldObligations([add({ trigger: 'check: reply' })].join('\n'))).some(e => e.includes('check_by'))).toBe(true)
  expect(invalidObligations(foldObligations([add({ trigger: 'check: reply', check_by: '2026-13-01' })].join('\n'))).some(e => e.includes('check_by'))).toBe(true)
  expect(invalidObligations(foldObligations([add({ trigger: 'date:2026-01-02', check_by: '2026-01-05' })].join('\n'))).some(e => e.includes('check_by'))).toBe(true)
  expect(invalidObligations(foldObligations([add({ trigger: 'date:2026-01-02', check_by: '' })].join('\n'))).some(e => e.includes('check_by'))).toBe(true)
  expect(invalidObligations(foldObligations([add({ trigger: 'event:merged:ECFX-1', check_by: '2026-01-05' })].join('\n'))).some(e => e.includes('check_by'))).toBe(true)
  expect(invalidObligations(foldObligations('not json\n')).some(e => e.includes('line 1'))).toBe(true)
})
