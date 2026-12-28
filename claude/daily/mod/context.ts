// Sizes count Unicode code points unless noted. Claude's shell historically stripped
// trailing LFs at each cut; Pi keeps them and budgets the run header/state in UTF-16.
type Format = 'claude' | 'pi'
export const MAX_CHARS = 6000
export const TOTAL_MAX = 9000
export const MAP_MAX_BYTES = 3072
const BLOCK_MAX = 3000
const AGENT_MAX = 2000
const AGENT_MARK = '[agent notes truncated: run day-agent show]'
const CUT_MARK = '\n(cut)'

export const withoutTrailingLF = (text: string) => text.replace(/\n+$/, '')
const length = (text: string | null) => [...(text ?? '')].length
const trimCut = (text: string, format: Format) => format === 'claude' ? withoutTrailingLF(text) : text
const cut = (text: string, room: number, format: Format) => trimCut([...text].slice(0, room).join(''), format)
const blank = (text: string) => !text.trim()

export const WRITE_RULES = 'Write rules: subagents never write ~/wiki, except ~/wiki/work/system/ and ~/wiki/tools/ when they change a system repo (dotfiles, decisions, articles), committed with wiki-commit; only this session writes diary markers, ~/wiki/work/projects/<p>/log entries and decisions; /end-day consolidates state.md.'

export function activeRunHeader(today: string, playbook: string): string {
  return `A /run-day session is active for ${today}. Playbook: ${playbook} (re-read it before acting on events).\n${WRITE_RULES}\n` +
    'owner=external:KEY in the run state means that item is in a side session: never dispatch it or start a review round for it.'
}

export function inboxLine(pending: number, inbox: string): string {
  return pending ? `\n${pending} pending inbox message(s) in ${inbox}: process them first (run-day.md, section 7).` : ''
}

function agentSection(file: string, notes: string, avail: number, format: Format): string {
  const head = `\n\n## Agent notes (${file})\n`
  let room = Math.min(AGENT_MAX, avail - length(head))
  if (length(notes) <= room) return head + notes
  room -= AGENT_MARK.length + 1
  if (room >= 100) {
    const prefix = [...notes].slice(0, room + 1).join('')
    const newline = prefix.lastIndexOf('\n')
    const kept = newline < 0 ? '' : trimCut(prefix.slice(0, newline), format)
    if (kept) return `${head}${kept}\n${AGENT_MARK}`
  }
  return avail >= AGENT_MARK.length + 1 ? `\n${AGENT_MARK}` : ''
}

type Source = { path: string, text: string }

export function formatRunContext(head: string, state: Source, plan: Source, agent: Source,
  format: Format = 'pi', isBlank = blank): string {
  const size = format === 'claude' ? length : (text: string) => text.length
  const blockHead = `\n\n## Diary plan block (${plan.path})\n`
  let stateText = `\n\n## Run state (${state.path})\n${state.text}`
  let block = plan.text
  // Keep the state despite a large plan or large notes; cut the state only as a last resort.
  const room = Math.min(BLOCK_MAX, MAX_CHARS - size(head) - size(stateText) - size(blockHead) - 40)
  if (room <= 0) {
    block = ''
    stateText = cut(stateText, MAX_CHARS - size(head), format)
  } else if (length(block) > room) {
    block = `${cut(block, room, format)}\n[plan block truncated]`
  }
  const avail = MAX_CHARS - size(head + blockHead) - length(block) - size(stateText)
  const notes = withoutTrailingLF(agent.text)
  const agentText = isBlank(notes) ? '' : agentSection(agent.path, notes, avail, format)
  return cut(`${head}${blockHead}${block}${agentText}${stateText}`, MAX_CHARS, format)
}

export function formatDirections(text: string): string | null {
  return text ? `## Standing directions\nRules the user gave in earlier sessions. Follow them.\n${text}` : null
}

export function formatSystemMap(text: string, isBlank = blank): string | null {
  // The map's own title would repeat the section heading.
  const body = text.replace(/^# [^\n]*(\n|$)/, '')
  return isBlank(body) ? null : `## System map\n${body}`
}

function fit(text: string | null, room: number, format: Format): string | null {
  if (!text) return null
  if (length(text) <= room) return text
  return room > CUT_MARK.length ? cut(text, room - CUT_MARK.length, format) + CUT_MARK : null
}

/** Keep the run state whole; by default the map has priority over the rules. */
export function fitSections(runState: string | null, directions: string | null, systemMap: string | null,
  { room = TOTAL_MAX - length(runState), directionsFirst = false, format = 'pi' }: {
    room?: number, directionsFirst?: boolean, format?: Format,
  } = {}) {
  const first = fit(directionsFirst ? directions : systemMap, room, format)
  const second = fit(directionsFirst ? systemMap : directions, room - length(first), format)
  return { runState, directions: directionsFirst ? first : second, systemMap: directionsFirst ? second : first }
}
