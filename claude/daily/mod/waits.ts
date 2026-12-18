// What a parked run-state item waits on, and when the day may look again. Observable waits
// (approval, merge, pipeline) wake from the existing watcher; the rest carry a check date and
// are re-derived once, on the 30 s tick, when that date arrives.
// Harness-free: the Claude mod and pi's daily extension both use it.

import { mrKeyFromRef } from './diary.ts'
import { eventMrKey } from './events.ts'
import type { DayEvent, RunItem } from './types.ts'

export const WAIT_REASONS = [
  'approval',
  'merge',
  'pipeline',
  'release',
  'decision',
  'external-session',
  'human-response',
  'scheduled',
] as const

export type WaitReason = (typeof WAIT_REASONS)[number]
export type Recheck = { key: string; reason: string; check: string }

const OBSERVABLE = new Set<string>(['approval', 'merge', 'pipeline'])

export const isObservable = (reason: string): boolean => OBSERVABLE.has(reason)

const future = (run: RunItem, today: string): boolean => run.check !== '' && run.check > today

export function waitNote(run: RunItem, today: string): string {
  if (!future(run, today)) return ''
  const until = `not due until ${run.check}`
  return run.waiting !== '' ? `waiting on ${run.waiting}, ${until}` : until
}

export function recheckDue(runs: readonly RunItem[], today: string): Recheck[] {
  return runs
    .filter(r => r.check !== '' && r.check <= today)
    .map(r => ({ key: r.key, reason: r.waiting, check: r.check }))
    .sort((a, b) => a.check.localeCompare(b.check) || a.key.localeCompare(b.key))
}

export function recheckPrompt(due: readonly Recheck[]): string {
  const list = due.map(d => `${d.key} (${d.reason || '-'}, ${d.check.slice(5)})`).join(', ')
  return `[daily-recheck] ${due.length} item${due.length === 1 ? '' : 's'} due for a recheck: ${list}`
}

export function recheckMarkerPath(stateDir: string, day: string): string {
  return `${stateDir.replace(/\/+$/, '')}/${day}.runstate`
}

function runForEvent(runs: readonly RunItem[], ev: DayEvent): RunItem | null {
  const ticket = String(ev.ticket ?? '').toLowerCase()
  const mr = eventMrKey(ev)
  return (
    runs.find(
      r =>
        (ticket !== '' && r.key === ticket) ||
        (mr !== '' && r.mrs.some(ref => mrKeyFromRef(ref) === mr)),
    ) ?? null
  )
}

export function eventWaitSuffix(runs: readonly RunItem[], ev: DayEvent, today: string): string {
  const run = runForEvent(runs, ev)
  if (run === null) return ''
  const parts: string[] = []
  if (run.waiting !== '') parts.push(`waiting on ${run.waiting}`)
  if (future(run, today)) parts.push(`not due until ${run.check}`)
  return parts.length > 0 ? ` | ${parts.join(' | ')}` : ''
}
