import { test, expect } from 'claude-code/testing'
import { inboxPacket, inboxPrompt, messageFiles, nextInbox, parseListing, stripFrontmatter } from './inbox.ts'

const A = '20261008T154200-ECFX-18169-ab12.md'
const B = '20261008T154300-offplan-cd34.md'
const C = '20261008T160000-ECFX-17992-ef56.md'

test('parseListing trims, drops blank lines and carriage returns', async () => {
  expect(parseListing(`${A}\r\n\n  ${B} \n`)).toEqual([A, B])
  expect(parseListing('')).toEqual([])
})

test('messageFiles keeps only message names, oldest first; tmp files, done/ and bad/ never count', async () => {
  expect(messageFiles([C, 'done', 'bad', `${A}.tmp`, 'README.md', B, A, '.DS_Store'])).toEqual([A, B, C])
})

test('the first listing reports every waiting message as new, oldest first', async () => {
  const { fresh, state } = nextInbox([C, A, B], [])
  expect(fresh).toEqual([A, B, C])
  expect(state).toEqual({ pending: 3, seen: [A, B, C] })
})

test('a message already seen is not reported again but still counts as pending', async () => {
  const first = nextInbox([A, B], [])
  const second = nextInbox([A, B], first.state.seen)
  expect(second.fresh).toEqual([])
  expect(second.state.pending).toBe(2)
})

test('only the new file is reported when the others were seen', async () => {
  expect(nextInbox([A, B, C], [A, B]).fresh).toEqual([C])
})

test('files that left the inbox are forgotten, and an empty inbox is zero pending', async () => {
  const { fresh, state } = nextInbox([C], [A, B, C])
  expect(fresh).toEqual([])
  expect(state).toEqual({ pending: 1, seen: [C] })
  expect(nextInbox([], [A]).state).toEqual({ pending: 0, seen: [] })
})

test('inboxPrompt is the count line the main session recognises', async () => {
  expect(inboxPrompt(2)).toBe('inbox: 2 new')
  expect(inboxPrompt([])).toBe('inbox: 0 new')
})

test('stripFrontmatter removes the leading YAML block, including an empty one', async () => {
  expect(stripFrontmatter('---\nkey: ECFX-1\nkind: done\n---\nbody text')).toBe('body text')
  expect(stripFrontmatter('---\n---\nbody text')).toBe('body text')
  expect(stripFrontmatter('no frontmatter')).toBe('no frontmatter')
  expect(stripFrontmatter('---\nunclosed')).toBe('---\nunclosed')
})

test('inboxPacket lists fresh names and bodies without frontmatter', async () => {
  const packet = inboxPacket([
    { name: A, content: '---\nkey: ECFX-18169\nkind: done\n---\nRetry button fixed.' },
    { name: B, content: 'Second note' },
  ])
  expect(packet).toBe(`inbox: 2 new\n\n${A}\nRetry button fixed.\n\n${B}\nSecond note`)
})

test('inboxPacket caps each message at 1000 chars and marks the remainder for that file', async () => {
  const packet = inboxPacket([{ name: A, content: 'x'.repeat(1500) }])
  expect(packet).toBe(`inbox: 1 new\n\n${A}\n${'x'.repeat(1000)}\n[+500 chars: ${A}]`)
})

test('inboxPacket caps the total at 4000 chars and marks omitted files', async () => {
  const last = '20261008T160200-ECFX-1-cccc.md'
  const packet = inboxPacket([
    { name: A, content: 'a'.repeat(900) },
    { name: B, content: 'b'.repeat(900) },
    { name: C, content: 'c'.repeat(1000) },
    { name: '20261008T160100-ECFX-1-bbbb.md', content: 'd'.repeat(900) },
    { name: last, content: 'e'.repeat(1000) },
  ])
  // 900 + 900 + 1000 + 900 = 3700: the last message gets 300 chars and a marker for the other 700.
  expect(packet).toContain('e'.repeat(300))
  expect(packet).not.toContain('e'.repeat(301))
  expect(packet).toContain(`[+700 chars: ${last}]`)
})

test('inboxPacket omits the content of a message once the total budget is gone', async () => {
  const packet = inboxPacket([
    { name: A, content: 'a'.repeat(1000) },
    { name: B, content: 'b'.repeat(1000) },
    { name: C, content: 'c'.repeat(1000) },
    { name: '20261008T160000-ECFX-1-dddd.md', content: 'd'.repeat(1000) },
    { name: '20261008T160200-ECFX-1-eeee.md', content: 'e'.repeat(1000) },
  ])
  expect(packet).toContain('d'.repeat(1000))
  expect(packet).not.toContain('e'.repeat(100))
  expect(packet).toContain('[+1000 chars: 20261008T160200-ECFX-1-eeee.md]')
})

test('a service note, keyed or not, is an ordinary message: listed, counted, never routed to bad/', async () => {
  const keyed = '20261015T091200-ECFX-18169-ab12.md'
  const unkeyed = '20261015T091300-offplan-cd34.md'
  expect(messageFiles([unkeyed, keyed])).toEqual([keyed, unkeyed])
  expect(nextInbox([keyed, unkeyed], []).state.pending).toBe(2)
})
