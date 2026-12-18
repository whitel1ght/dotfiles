import type { InboxState } from './types.ts'

const MESSAGE = /^\d{8}T\d{6}-[A-Za-z0-9-]+-[A-Za-z0-9]{4}\.md$/

export const EMPTY_INBOX: InboxState = { pending: 0, seen: [] }

export function parseListing(stdout: string): string[] {
  return stdout
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
}

export function messageFiles(names: string[]): string[] {
  return names.filter(name => MESSAGE.test(name)).sort()
}

export function nextInbox(listing: string[], seen: string[]): { fresh: string[]; state: InboxState } {
  const files = messageFiles(listing)
  const known = new Set(seen)
  return { fresh: files.filter(f => !known.has(f)), state: { pending: files.length, seen: files } }
}

export type InboxMessage = { name: string; content: string }

const MAX_MESSAGE_CHARS = 1000
const MAX_PACKET_CHARS = 4000

/** A message's body without its leading YAML frontmatter block. */
export function stripFrontmatter(text: string): string {
  return text.replace(/^---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/, '')
}

export function inboxPrompt(input: number | readonly InboxMessage[]): string {
  if (typeof input === 'number') return `inbox: ${input} new`
  return inboxPacket(input)
}

/** The wake packet: the count line, then each fresh message's name and capped body. */
export function inboxPacket(messages: readonly InboxMessage[]): string {
  const head = `inbox: ${messages.length} new`
  if (messages.length === 0) return head
  let budget = MAX_PACKET_CHARS
  const blocks = [head]
  for (const { name, content } of messages) {
    const chars = stripFrontmatter(content).split('')
    const take = Math.min(chars.length, MAX_MESSAGE_CHARS, budget)
    budget -= take
    const shown = chars.slice(0, take).join('')
    const remaining = chars.length - take
    const marker = remaining > 0 ? `[+${remaining} chars: ${name}]` : ''
    const body = [shown, marker].filter(s => s !== '').join('\n')
    blocks.push(body ? `${name}\n${body}` : name)
  }
  return blocks.join('\n\n')
}
