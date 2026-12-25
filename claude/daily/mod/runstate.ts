import type { RunItem } from './types.ts'

const blank = (v: string | undefined): string => (v === undefined || v === '-' ? '' : v)

// Top-level run-state headers sit before the first item or notes block; case and leading
// whitespace are tolerated. Null when absent, empty when duplicated (callers fail closed).
export function runStateHeader(text: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`^[ \\t]*${escaped}:[ \\t]*(.*)$`, 'i')
  const values: string[] = []
  for (const line of text.split('\n')) {
    if (line.startsWith('- ') || /^\s*notes:/.test(line)) break
    const m = re.exec(line)
    if (m) values.push(m[1].trim().toLowerCase())
  }
  if (values.length === 0) return null
  return values.length === 1 ? values[0] : ''
}

export function priorityKeys(text: string): string[] {
  const raw = runStateHeader(text, 'priority')
  if (raw === null || raw === '' || raw === '-') return []
  return raw.split(',').map(k => k.trim()).filter(Boolean)
}

export function parseRunState(text: string): RunItem[] {
  const out: RunItem[] = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('- ')) continue
    const [head, ...rest] = line.slice(2).split(' | ')
    const key = head.trim().toLowerCase()
    if (!key) continue
    const f: Record<string, string> = {}
    for (const part of rest) {
      const i = part.indexOf('=')
      if (i > 0) f[part.slice(0, i).trim()] = part.slice(i + 1).trim()
    }
    const mr = blank(f.mr)
    out.push({
      key,
      cls: blank(f.class),
      agent: blank(f.agent),
      worktree: blank(f.worktree),
      mrs: mr ? mr.split(',').map(s => s.trim()).filter(Boolean) : [],
      retries: Number(f.retries ?? 0) || 0,
      needsYou: f.needs_you === 'yes',
      owner: blank(f.owner) || 'main',
      waiting: blank(f.waiting),
      check: blank(f.check),
      round: blank(f.round),
    })
  }
  return out
}

export function externalKey(owner: string): string {
  return owner.startsWith('external:') ? owner.slice('external:'.length) : ''
}
