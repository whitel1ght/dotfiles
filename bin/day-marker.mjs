// day-agent holds the notes lock for mark. Drift never takes a lock or opens a writer.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, writeSync } from 'node:fs'
import { basename } from 'node:path'
import { agentPath, itemKey, parseAgent } from '../claude/daily/mod/agentfile.ts'
import { extractBlock, parseItems } from '../claude/daily/mod/diary.ts'
import { checkTicks } from '../claude/daily/mod/guard.ts'
import { externalKey, parseRunState } from '../claude/daily/mod/runstate.ts'

const [cmd, diary, ...args] = process.argv.slice(2)
const start = '<!-- start-day:start -->'
const end = '<!-- start-day:end -->'

function plan(text) {
  const block = extractBlock(text)
  const lines = text.split('\n')
  if (block === null || [start, end].some(tag => !lines.includes(tag) || text.split(tag).length !== 2))
    throw Error('missing, malformed or ambiguous start-day block')
  return parseItems(text)
}

function mark(key, marker, expected) {
  if (!/^\[[ xX/!>-]\]$/.test(marker)) throw Error('invalid marker')
  const agent = readFileSync(agentPath(diary), 'utf8')
  const fd = openSync(diary, constants.O_RDWR | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || !(stat.mode & 0o222)) throw Error('unsafe or read-only diary')
    const bytes = readFileSync(fd)
    const before = bytes.toString('utf8')
    if (!Buffer.from(before).equals(bytes)) throw Error('invalid UTF-8')
    const matches = plan(before).filter(item => itemKey(item) === key)
    if (matches.length !== 1 || matches[0].line !== expected) throw Error(`${key}: stale, missing or ambiguous line; re-read the plan`)
    if (matches[0].marker === marker[1].toLowerCase()) return
    if (['x', '-'].includes(matches[0].marker)) throw Error(`${key}: refusing to overwrite a closed marker`)
    const pos = before.indexOf(`\n${expected}\n`, before.indexOf(start)) + '\n- ['.length
    const after = before.slice(0, pos) + marker[1] + before.slice(pos + 1)
    const verdict = checkTicks(before, after, agent)
    if (!verdict.ok) throw Error(verdict.reasons.join(', '))

    // Keep permissions, ACLs and unrelated user edits: never replace the whole file.
    const current = lstatSync(diary)
    if (current.ino !== stat.ino || current.dev !== stat.dev || !readFileSync(diary).equals(bytes))
      throw Error('diary changed; re-read the plan')
    if (writeSync(fd, Buffer.from(marker[1]), 0, 1, Buffer.byteLength(before.slice(0, pos))) !== 1)
      throw Error('marker not written')
  } finally {
    closeSync(fd)
  }
}

const markers = new Map([['progress', '/'], ['with-you', '/'], ['blocked', '!'], ['done', 'x'], ['dismissed', '-'], ['deferred', '>']])

function report(message) {
  console.log(message)
  process.exitCode = 1
}

function checkTracking(key, item, row, note) {
  const compare = (target, source) => {
    if (item?.marker === target) return
    report(`${key}: visible ${item ? item.line.slice(2, 5) : 'missing'}, ${source} suggests [${target.toUpperCase()}]`)
  }
  if (row?.agent || row?.round || externalKey(row?.owner ?? '')) compare('/', 'active work')
  else if (row?.needsYou || row?.waiting === 'decision') {
    // Waiting for approval can legitimately stay in progress.
    if (item?.marker !== '/') compare('!', 'decision pending')
  } else if (item?.marker === '/' && !row?.waiting && !markers.has(note?.kind)) {
    report(`${key}: visible [/], no active tracking; verify before changing`)
  }
  if (note && markers.has(note.kind)) compare(markers.get(note.kind), note.kind)
}

function drift(statePath) {
  const state = readFileSync(statePath, 'utf8')
  if (state.split('\n', 1)[0] !== `# run-day ${basename(diary, '.md')}`) throw Error('wrong run-state date or header')
  const runs = parseRunState(state.split(/^notes:/m, 1)[0])
  const items = plan(readFileSync(diary, 'utf8'))
  let notes = new Map()
  try {
    notes = parseAgent(readFileSync(agentPath(diary), 'utf8'))
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  const planByKey = Map.groupBy(items, itemKey)
  const runsByKey = Map.groupBy(runs, row => row.key)
  const keys = new Set([...planByKey.keys(), ...runsByKey.keys()])
  for (const key of keys) {
    if (!key) continue
    const visible = planByKey.get(key) ?? []
    const rows = runsByKey.get(key) ?? []
    if (visible.length > 1 || rows.length > 1) {
      report(`${key}: ambiguous plan or run state`)
      continue
    }
    const note = notes.get(key)?.findLast(e => markers.has(e.kind) || e.kind === 'handed-back')
    checkTracking(key, visible[0], rows[0], note)
  }
}

try {
  if (cmd === 'mark' && args.length === 3) mark(...args)
  else if (cmd === 'drift' && args.length === 1) drift(...args)
  else throw Error('use day-agent mark or drift')
} catch (e) {
  console.error(`day-agent: ${e.message}`)
  process.exitCode = 2
}
