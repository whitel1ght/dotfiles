import { extractBlock, mrKeysOf, parseItems, ticketKey, UNPLANNED } from './diary.ts'
import { itemKey } from './agentfile.ts'
import type { AgentLite, Item, PanelGroup, Row, RunItem } from './types.ts'

const LIVE = new Set(['pending', 'running', 'waiting'])
const ORDER = ['Merge', 'First', 'Today', 'If time', UNPLANNED]
// Nerd Font (Font Awesome) glyphs, written as escapes: private-use characters are invisible in most editors.
const ICON = { running: '\u{f013}', needsYou: '\u{f256}', inbox: '\u{f01c}', withYou: '\u{f08e}' }

function byKey(agents: AgentLite[], key: string): AgentLite | null {
  const re = new RegExp(`(?<![a-z0-9-])${key.replace(/[^a-z0-9-]/g, '\\$&')}(?![a-z0-9-])`)
  const hits = agents.filter(a => re.test(a.description.toLowerCase()))
  return hits.find(a => LIVE.has(a.status)) ?? hits[0] ?? null
}

export function runForItem(item: Item, runs: RunItem[]): RunItem | null {
  const mr = mrKeysOf(item.line)[0]
  const keys = [ticketKey(item.text), itemKey(item), mr?.replaceAll('-', '').replace('!', '-')]
    .filter(Boolean).map(k => k!.toLowerCase())
  return runs.find(r => keys.includes(r.key.toLowerCase())) ?? null
}

export function waitingReason(item: Item, run: RunItem | null): string {
  if (!' /!'.includes(item.marker) || !run) return ''
  if (run.owner.startsWith('external:')) return run.owner
  if (run.agent || run.round) return ''
  return run.waiting || (run.needsYou || run.cls === 'me' ? 'user action' : run.cls === 'wait' ? 'unspecified wait' : '')
}

export function waitingTrigger(run: RunItem): string {
  if (run.check) return `check ${run.check}`
  if (['approval', 'merge', 'pipeline'].includes(run.waiting)) return `${run.waiting} event`
  if (run.owner.startsWith('external:')) return 'handoff inbox'
  if (!run.waiting && (run.needsYou || run.cls === 'me')) return 'user decision'
  return 'trigger missing — reconcile'
}

/** A display projection only: keep each parent and its children byte-for-byte, in source order. */
export function planView(md: string, runs: RunItem[]) {
  const lines = (extractBlock(md) ?? '').split('\n')
  const items = parseItems(md)
  let cursor = 0
  return items.map(item => {
    const start = lines.indexOf(item.line, cursor)
    cursor = start + 1
    let end = start + 1
    while (end < lines.length && (/^[ \t]/.test(lines[end]) || !lines[end].trim())) end++
    while (end > start + 1 && !lines[end - 1].trim()) end--
    const run = runForItem(item, runs)
    const reason = waitingReason(item, run)
    return { item, line: item.line, children: lines.slice(start + 1, end), reason,
      trigger: reason && run ? waitingTrigger(run) : '', group: reason ? 'Waiting' : item.group }
  })
}

export function planViewText(md: string, runs: RunItem[]): string {
  const block = extractBlock(md)
  if (block === null) return ''
  const lines = block.replace(/^\r?\n/, '').split('\n')
  const spans = new Map<number, ReturnType<typeof planView>[number]>()
  let cursor = 0
  for (const r of planView(md, runs)) {
    const start = lines.indexOf(r.line, cursor)
    if (start < 0) continue
    cursor = start + 1
    spans.set(start, r)
  }
  const active: string[] = []
  const waiting: string[] = []
  for (let i = 0; i < lines.length;) {
    const r = spans.get(i)
    if (!r) { active.push(lines[i]); i++; continue }
    const body = [r.line, ...r.children]
    if (r.reason) waiting.push(...body, `  Waiting: ${r.reason}; next: ${r.trigger}`)
    else active.push(...body)
    i += 1 + r.children.length
  }
  if (!waiting.length) return active.join('\n')
  const head = active.join('\n').replace(/\n+$/, '')
  return `${head}${head.trim() ? '\n\n' : ''}**Waiting**\n${waiting.join('\n')}`
}

export function joinRows(items: Item[], runs: RunItem[], agents: AgentLite[]): Row[] {
  return items.map(item => {
    const key = ticketKey(item.text)
    const run = runForItem(item, runs)
    const agent = run
      ? (agents.find(a => run.agent !== '' && a.id === run.agent) ?? byKey(agents, run.key))
      : null
    return {
      key,
      item,
      run,
      agent,
      needsYou: run !== null && run.needsYou && item.marker !== 'x',
      running: agent !== null && LIVE.has(agent.status) && !run?.owner.startsWith('external:'),
    }
  })
}

export function statusLine(rows: Row[], inbox = 0): string {
  const done = rows.filter(r => r.item.marker === 'x').length
  const running = rows.filter(r => r.running).length
  const needs = rows.filter(r => r.needsYou).length
  let line = `day ${done}/${rows.length}`
  if (running > 0) line += ` · ${ICON.running} ${running} running`
  if (needs > 0) line += ` · ${ICON.needsYou} ${needs} needs you`
  if (inbox > 0) line += ` · ${ICON.inbox} ${inbox}`
  return line
}

export function panelGroups(rows: Row[]): PanelGroup[] {
  const groupOf = (r: Row) => waitingReason(r.item, r.run) ? 'Waiting' : r.item.group
  const names = [...new Set(rows.map(groupOf))]
  names.sort((a, b) => {
    if (a === 'Waiting' || b === 'Waiting') return a === b ? 0 : a === 'Waiting' ? 1 : -1
    const ia = ORDER.indexOf(a)
    const ib = ORDER.indexOf(b)
    return (ia < 0 ? ORDER.length : ia) - (ib < 0 ? ORDER.length : ib)
  })
  return names.map(group => ({
    group: group || 'Other',
    rows: rows
      .filter(r => groupOf(r) === group)
      .map(r => {
        const waiting = waitingReason(r.item, r.run)
        return {
          marker: r.item.marker,
          text: waiting ? [r.item.line.slice(6), ...(r.item.children ?? [])].join('\n') :
            r.item.text.replace(/\s*<!-- p\d+ -->\s*$/, ''),
          needsYou: r.needsYou,
          badges: [
            ...(waiting && r.run ? [`waiting: ${waiting}; next: ${waitingTrigger(r.run)}`] : []),
            ...(r.running ? [`${ICON.running} running`] : []),
            ...(r.needsYou ? [`${ICON.needsYou} needs you`] : []),
            ...(r.run && r.run.owner.startsWith('external:') ? [`${ICON.withYou} with you`] : []),
            ...(r.run && r.run.mrs.length > 0 ? [r.run.mrs[0]] : []),
          ],
        }
      }),
  }))
}

export function newlyNeedsYou(before: Set<string>, rows: Row[]): string[] {
  return rows.filter(r => r.needsYou && r.key !== '' && !before.has(r.key)).map(r => r.key)
}
