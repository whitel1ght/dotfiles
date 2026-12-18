import { test, expect } from 'claude-code/testing'
import { classify, eventMrKey, formatNote, formatPrompt, formatToast, isTimeout, parseEvents } from './events.ts'

const ctx = { mrKeys: new Set(['dashboard!2231']), ticketKeys: new Set(['ecfx-18169']) }
const review = { kind: 'review', ticket: 'ECFX-18169', mr: 2231, repo: 'ecfx/ecfx-dashboard', summary: 'bkeeling requested changes', url: 'https://x/2231' }

test('parseEvents keeps good lines and counts the bad ones', async () => {
  const out = parseEvents(`${JSON.stringify(review)}\n\nnot json\n{"no":"kind"}\n[1]\n`)
  expect(out.events.length).toBe(1)
  expect(out.bad).toBe(3)
})

test('parseEvents of empty output is empty', async () => {
  expect(parseEvents('').events.length).toBe(0)
})

test('a review on a today MR is a prompt, on any other MR a note', async () => {
  expect(classify(review, ctx)).toBe('prompt')
  expect(classify({ ...review, mr: 9999 }, ctx)).toBe('note')
})

test('repo spelling does not matter: full path, ecfx- prefix or short', async () => {
  for (const repo of ['ecfx/ecfx-dashboard', 'ecfx-dashboard', 'dashboard']) {
    expect(eventMrKey({ ...review, repo })).toBe('dashboard!2231')
  }
  expect(eventMrKey({ ...review, mr: '!2231' })).toBe('dashboard!2231')
})

test('without an MR the ticket decides', async () => {
  expect(classify({ ...review, mr: null, repo: null }, ctx)).toBe('prompt')
  expect(classify({ ...review, mr: null, repo: null, ticket: 'ECFX-1' }, ctx)).toBe('note')
  expect(classify({ ...review, mr: null, repo: null, ticket: null }, ctx)).toBe('note')
})

test('pipeline_failed and comment follow the same rule as review', async () => {
  expect(classify({ ...review, kind: 'pipeline_failed' }, ctx)).toBe('prompt')
  expect(classify({ ...review, kind: 'comment' }, ctx)).toBe('prompt')
})

test('assigned is a prompt unless the ticket is already in the plan', async () => {
  expect(classify({ kind: 'assigned', ticket: 'ECFX-5', summary: 's' }, ctx)).toBe('prompt')
  expect(classify({ kind: 'assigned', ticket: 'ECFX-18169', summary: 's' }, ctx)).toBe('note')
})

test('merged on a today MR is a prompt, so the session ticks the merge without being told', async () => {
  expect(classify({ ...review, kind: 'merged' }, ctx)).toBe('prompt')
  expect(classify({ ...review, kind: 'merged', mr: 9999 }, ctx)).toBe('note')
})

test('informational kinds are notes even on a today MR', async () => {
  for (const kind of ['approved', 'pipeline_fixed', 'ticket_updated', 'mention']) {
    expect(classify({ ...review, kind }, ctx)).toBe('note')
  }
})

test('formatPrompt is one compact pipe line with a fixed shape', async () => {
  const at = '2026-10-08T15:42:00+03:00'
  expect(formatPrompt({ ...review, at, project: 'ecfx' })).toBe(
    `[daily-event] review | dashboard!2231 | ECFX-18169 | ${at} | bkeeling requested changes | https://x/2231`,
  )
  expect(formatPrompt(review)).toBe('[daily-event] review | dashboard!2231 | ECFX-18169 | bkeeling requested changes | https://x/2231')
})

test('formatPrompt flattens newlines and pipes, truncates, and omits empty fields', async () => {
  const line = formatPrompt({ kind: 'comment', summary: `a | b\nc ${'x'.repeat(300)}` })
  expect(line.includes('\n')).toBe(false)
  expect(line.startsWith('[daily-event] comment | a / b c ')).toBe(true)
  expect(line.endsWith('…')).toBe(true)
  expect(line.split(' | ').length).toBe(2)
  expect(formatPrompt({ kind: 'assigned', ticket: 'ECFX-5' })).toBe('[daily-event] assigned | ECFX-5')
})

test('a long summary keeps the whole reply-only prefix changes-since puts on MRs we approved', async () => {
  const prefix = '[approved by you — reply only, never review] '
  const line = formatPrompt({ ...review, kind: 'comment', at: 't', summary: `${prefix}@bob mentioned: ${'x'.repeat(300)}` })
  expect(line.split(' | ')[4].startsWith(prefix.trim())).toBe(true)
  expect(line.includes('… | https://x/2231')).toBe(true)
})

test('formatNote uses the info tag and the same formatter; formatToast is short and readable', async () => {
  expect(formatNote({ ...review, at: 't' })).toBe(
    '[daily-event:info] review | dashboard!2231 | ECFX-18169 | t | bkeeling requested changes | https://x/2231',
  )
  expect(formatNote(review).startsWith('[daily-event:info] review')).toBe(true)
  expect(formatToast(review)).toBe('review ECFX-18169 dashboard!2231: bkeeling requested changes')
  expect(formatToast({ kind: 'pipeline_failed' })).toBe('pipeline failed')
  expect(formatToast({ ...review, summary: 'y'.repeat(500) }).length <= 140).toBe(true)
})

test('a malformed event does not throw in classify or the formatters', async () => {
  const bad = { kind: 'review', ticket: 42, mr: 2231, repo: 'ecfx/ecfx-dashboard', summary: { x: 1 }, url: 7 } as never
  expect(classify(bad, ctx)).toBe('prompt')
  expect(formatPrompt(bad)).toContain('[daily-event] review | dashboard!2231 | 42 |')
  expect(formatToast(bad)).toContain('review')
  expect(formatNote({ kind: 'assigned', ticket: 5, summary: 9 } as never)).toContain('[daily-event:info] assigned')
})

test('isTimeout matches the host\'s wrapped abort text and the script\'s own wording, not other failures', async () => {
  expect(isTimeout('daily: $.process.run(/bin/sh) aborted: still running after 60000ms')).toBe(true)
  expect(isTimeout('changes-since: timed out waiting for Jira or GitLab')).toBe(true)
  expect(isTimeout('Request Timeout')).toBe(true)
  expect(isTimeout('daily: $.process.run(/bin/sh) denied: EACCES')).toBe(false)
})
