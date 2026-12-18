// Durable work obligations: a JSONL append-only store shared by the CLI, the start/end-day
// scripts and both watchers. An obligation is something owed after the plan line is ticked, or
// work owned by a side session that the day session must keep visible without taking it over.
// Harness-free: plain node with type stripping.

import { mrKeyFromRef } from './diary.ts'
import { eventMrKey } from './events.ts'
import type { DayEvent } from './types.ts'

export const OBLIGATIONS_FILE = 'obligations.jsonl'
export const OBLIGATION_PREFIX = '[daily-obligation]'

export const EVENT_KINDS = [
  'review',
  'comment',
  'pipeline_failed',
  'pipeline_fixed',
  'assigned',
  'ticket_updated',
  'mention',
  'approved',
  'merged',
] as const

export type ParsedTrigger =
  | { type: 'date'; date: string }
  | { type: 'event'; kind: string; subjects: string[] }
  | { type: 'check'; condition: string }

export type ObligationStatus = 'open' | 'done' | 'dismissed'

export type AddRecord = {
  type: 'add'
  id: string
  key: string
  action: string
  owner: string
  trigger: string
  created: string
  check_by?: string
}

export type DoneRecord = { type: 'done'; id: string; evidence: string; date?: string }
export type DismissRecord = { type: 'dismiss'; id: string; reason: string; date?: string }
export type CheckinRecord = { type: 'checkin'; id: string; note: string; next?: string; date?: string }
export type ObligationRecord = AddRecord | DoneRecord | DismissRecord | CheckinRecord

export type Obligation = {
  id: string
  key: string
  action: string
  owner: string
  trigger: string
  created: string
  checkBy?: string
  status: ObligationStatus
  evidence?: string
  reason?: string
}

export type Fold = {
  obligations: Obligation[]
  malformed: number
  errors: string[]
  nextId: string
}

export function runDayStateDir(env?: Record<string, string | undefined>): string {
  const e = env ?? (typeof process !== 'undefined' ? process.env : {})
  return e.RUN_DAY_STATE_DIR ?? `${e.HOME ?? '~'}/.local/state/run-day`
}

export function obligationsPath(stateDir?: string, env?: Record<string, string | undefined>): string {
  const dir = stateDir ?? runDayStateDir(env)
  return `${dir.replace(/\/+$/, '')}/${OBLIGATIONS_FILE}`
}

export function obligationMarkerPath(stateDir: string, day: string): string {
  return `${stateDir.replace(/\/+$/, '')}/${day}.obligations`
}

export function localDate(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
}

export function isValidDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const [y, m, d] = s.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

const TICKET = /^[A-Za-z][A-Za-z0-9]*-[0-9]+$/
const MR_REF = /^[A-Za-z0-9][A-Za-z0-9/_-]*![0-9]+$/

function parseSubject(token: string): string | null {
  const s = token.trim()
  if (s === '') return null
  if (s.includes('!')) {
    if (!MR_REF.test(s)) return null
    const key = mrKeyFromRef(s)
    return key === '' ? null : key.toLowerCase()
  }
  if (!TICKET.test(s)) return null
  return s.toLowerCase()
}

export function parseTrigger(trigger: string): ParsedTrigger | null {
  const t = String(trigger ?? '').trim()
  if (t === '') return null
  if (t.startsWith('date:')) {
    const date = t.slice('date:'.length)
    return isValidDate(date) ? { type: 'date', date } : null
  }
  if (t.startsWith('event:')) {
    const rest = t.slice('event:'.length)
    const i = rest.indexOf(':')
    if (i <= 0) return null
    const kind = rest.slice(0, i)
    if (kind !== '*' && !(EVENT_KINDS as readonly string[]).includes(kind)) return null
    const raw = rest.slice(i + 1)
    if (raw.trim() === '') return null
    const subjects: string[] = []
    for (const part of raw.split(',')) {
      const subject = parseSubject(part)
      if (subject === null) return null
      subjects.push(subject)
    }
    return { type: 'event', kind, subjects }
  }
  if (t.startsWith('check:')) {
    const condition = t.slice('check:'.length).trim()
    return condition === '' ? null : { type: 'check', condition }
  }
  return null
}

export function triggerError(trigger: string, checkBy?: string): string | null {
  if (String(trigger ?? '').trim() === '') return 'trigger is required'
  const parsed = parseTrigger(trigger)
  if (parsed === null) return `invalid trigger: ${trigger}`
  if (parsed.type === 'check') {
    if (!isValidDate(checkBy)) return 'check: trigger requires --check-by YYYY-MM-DD'
    return null
  }
  if (checkBy !== undefined) return '--check-by is only valid with a check: trigger'
  return null
}

export function parseObligationRecord(line: string): ObligationRecord | null {
  const parsed = parseObligationLine(line)
  return parsed.record
}

export function parseObligationLine(line: string): { record: ObligationRecord | null; error: string } {
  let v: unknown
  try {
    v = JSON.parse(line)
  } catch {
    return { record: null, error: 'invalid JSON' }
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return { record: null, error: 'record is not an object' }
  const o = v as Record<string, unknown>
  const type = o.type ?? o.op
  const str = (k: string): string | null => (typeof o[k] === 'string' ? (o[k] as string) : null)
  const id = str('id')
  if (type === 'add') {
    const key = str('key')
    const action = str('action')
    const owner = str('owner')
    const trigger = str('trigger')
    const created = str('created')
    const checkBy = o.check_by === undefined ? undefined : str('check_by')
    if (!id || !/^O-\d+$/.test(id)) return { record: null, error: 'add needs id O-N' }
    if (key === null || action === null || owner === null || trigger === null || created === null)
      return { record: null, error: `add ${id} is missing a required field` }
    if (o.check_by !== undefined && checkBy === null) return { record: null, error: `add ${id} has a non-string check_by` }
    return { record: { type: 'add', id, key, action, owner, trigger, created, ...(checkBy !== undefined ? { check_by: checkBy } : {}) }, error: '' }
  }
  if (!id) return { record: null, error: `${String(type ?? 'record')} needs an id` }
  if (type === 'done') {
    const evidence = str('evidence')
    if (!evidence || evidence.trim() === '') return { record: null, error: `done ${id} needs evidence` }
    return { record: { type: 'done', id, evidence, ...(typeof o.date === 'string' ? { date: o.date } : {}) }, error: '' }
  }
  if (type === 'dismiss') {
    const reason = str('reason')
    if (!reason || reason.trim() === '') return { record: null, error: `dismiss ${id} needs a reason` }
    return { record: { type: 'dismiss', id, reason, ...(typeof o.date === 'string' ? { date: o.date } : {}) }, error: '' }
  }
  if (type === 'checkin') {
    const note = str('note')
    if (!note || note.trim() === '') return { record: null, error: `checkin ${id} needs a note` }
    if (o.next !== undefined && !isValidDate(o.next)) return { record: null, error: `checkin ${id} has an invalid next date` }
    return {
      record: { type: 'checkin', id, note, ...(typeof o.next === 'string' ? { next: o.next } : {}), ...(typeof o.date === 'string' ? { date: o.date } : {}) },
      error: '',
    }
  }
  return { record: null, error: `unknown record type: ${String(type ?? '')}` }
}

export function foldObligations(text: string): Fold {
  const items: Obligation[] = []
  const byId = new Map<string, Obligation>()
  const errors: string[] = []
  let max = 0
  let lineNo = 0
  for (const line of String(text ?? '').split('\n')) {
    lineNo += 1
    if (line.trim() === '') continue
    const parsed = parseObligationLine(line)
    if (parsed.record === null) {
      errors.push(`line ${lineNo}: ${parsed.error}`)
      continue
    }
    const rec = parsed.record
    if (rec.type === 'add') {
      if (byId.has(rec.id)) {
        errors.push(`line ${lineNo}: duplicate obligation id ${rec.id}`)
        continue
      }
      const n = Number(rec.id.slice(2))
      if (n > max) max = n
      const item: Obligation = {
        id: rec.id,
        key: rec.key,
        action: rec.action,
        owner: rec.owner,
        trigger: rec.trigger,
        created: rec.created,
        ...(rec.check_by !== undefined ? { checkBy: rec.check_by } : {}),
        status: 'open',
      }
      items.push(item)
      byId.set(item.id, item)
      continue
    }
    const item = byId.get(rec.id)
    if (!item) {
      errors.push(`line ${lineNo}: unknown obligation ${rec.id}`)
      continue
    }
    if (item.status !== 'open') {
      errors.push(`line ${lineNo}: obligation ${rec.id} is already ${item.status}`)
      continue
    }
    if (rec.type === 'done') {
      item.status = 'done'
      item.evidence = rec.evidence
      continue
    }
    if (rec.type === 'dismiss') {
      item.status = 'dismissed'
      item.reason = rec.reason
      continue
    }
    const trigger = parseTrigger(item.trigger)
    if (trigger?.type === 'date' || trigger?.type === 'check') {
      if (!isValidDate(rec.next)) {
        errors.push(`line ${lineNo}: checkin ${rec.id} on a ${trigger.type}: trigger needs a valid next date`)
        continue
      }
      if (trigger.type === 'date') item.trigger = `date:${rec.next}`
      else item.checkBy = rec.next
    } else if (rec.next !== undefined && !isValidDate(rec.next)) {
      errors.push(`line ${lineNo}: checkin ${rec.id} has an invalid next date`)
    }
  }
  return { obligations: items, malformed: errors.length, errors, nextId: `O-${max + 1}` }
}

export function openObligations(items: readonly Obligation[]): Obligation[] {
  return items.filter(o => o.status === 'open')
}

export function obligationDueDate(o: Obligation): string {
  const t = parseTrigger(o.trigger)
  if (t?.type === 'date') return t.date
  if (t?.type === 'check') return o.checkBy ?? ''
  return ''
}

export function isDueOn(o: Obligation, date: string): boolean {
  return o.status === 'open' && obligationDueDate(o) === date
}

export function isOverdueOn(o: Obligation, date: string): boolean {
  const due = obligationDueDate(o)
  return o.status === 'open' && due !== '' && due < date
}

export function dueObligations(items: readonly Obligation[], date: string): Obligation[] {
  return items.filter(o => isDueOn(o, date))
}

export function overdueObligations(items: readonly Obligation[], date: string): Obligation[] {
  return items.filter(o => isOverdueOn(o, date))
}

export function dueOrOverdueObligations(items: readonly Obligation[], date: string): Obligation[] {
  const open = openObligations(items)
  return open
    .filter(o => {
      const due = obligationDueDate(o)
      return due !== '' && due <= date
    })
    .sort((a, b) => obligationDueDate(a).localeCompare(obligationDueDate(b)) || a.id.localeCompare(b.id))
}

export function selectObligations(items: readonly Obligation[], date: string): { open: Obligation[]; due: Obligation[]; overdue: Obligation[] } {
  const open = openObligations(items)
  return { open, due: dueObligations(open, date), overdue: overdueObligations(open, date) }
}

export function eventMatchesObligation(o: Obligation, ev: DayEvent): boolean {
  if (o.status !== 'open') return false
  const trigger = parseTrigger(o.trigger)
  if (trigger?.type !== 'event') return false
  const kind = String(ev.kind ?? '')
  if (trigger.kind !== '*' && trigger.kind !== kind) return false
  const ticket = String(ev.ticket ?? '').toLowerCase()
  const mr = eventMrKey(ev)
  for (const subject of trigger.subjects) {
    if (subject.includes('!')) {
      if (mr !== '' && subject === mr.toLowerCase()) return true
    } else if (ticket !== '' && subject === ticket) {
      return true
    }
  }
  return false
}

export function matchingObligations(items: readonly Obligation[], ev: DayEvent): Obligation[] {
  return openObligations(items).filter(o => eventMatchesObligation(o, ev))
}

export function invalidObligations(fold: Fold): string[] {
  const errors = [...fold.errors]
  for (const o of openObligations(fold.obligations)) {
    if (o.owner.trim() === '') errors.push(`open ${o.id} lacks an owner`)
    if (o.key.trim() === '') errors.push(`open ${o.id} lacks a key`)
    if (o.action.trim() === '') errors.push(`open ${o.id} lacks an action`)
    if (o.created.trim() === '' || !isValidDate(o.created)) errors.push(`open ${o.id} lacks a valid created date`)
    if (o.trigger.trim() === '') errors.push(`open ${o.id} lacks a trigger`)
    else {
      const err = triggerError(o.trigger, o.checkBy)
      if (err !== null) {
        const t = parseTrigger(o.trigger)
        if (t === null) errors.push(`open ${o.id} has an invalid trigger: ${o.trigger}`)
        else if (t.type === 'check') errors.push(`open ${o.id} lacks a valid check_by`)
        else if (o.checkBy !== undefined) errors.push(`open ${o.id} forbids check_by on a ${t.type}: trigger`)
        else errors.push(`open ${o.id}: ${err}`)
      }
    }
  }
  return errors
}

export function formatObligation(o: Obligation): string {
  return `${o.id} | key=${o.key || '-'} | owner=${o.owner || '-'} | trigger=${o.trigger || '-'} | ${o.action || '-'}`
}

export function formatObligationCheck(o: Obligation, date: string): string {
  const t = parseTrigger(o.trigger)
  const due = obligationDueDate(o)
  let state: string
  if (t?.type === 'event') state = 'due on event'
  else if (due !== '' && due < date) state = `overdue ${due}`
  else state = `due ${due || '-'}`
  return `${o.id} | key=${o.key || '-'} | owner=${o.owner || '-'} | trigger=${o.trigger || '-'} | ${state} | ${o.action || '-'}`
}

export function obligationEventPrompt(o: Obligation): string {
  return `${OBLIGATION_PREFIX} ${formatObligation(o)}`
}

const PROMPT_ACTION_MAX = 240

function promptAction(action: string): string {
  const one = String(action ?? '').replace(/\s+/g, ' ').trim() || '-'
  const chars = [...one]
  return chars.length > PROMPT_ACTION_MAX ? `${chars.slice(0, PROMPT_ACTION_MAX - 1).join('')}…` : one
}

export function obligationDuePrompt(items: readonly Obligation[], cmd = '/run-day'): string {
  const list = items.map(o => `${o.id} (${o.key || '-'}, owner ${o.owner || '-'}, ${o.trigger || '-'}): ${promptAction(o.action)}`).join('; ')
  return `${OBLIGATION_PREFIX} due/overdue: ${list}. Check them and reconcile them in ${cmd}.`
}
