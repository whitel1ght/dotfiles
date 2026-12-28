#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { agentPath } from '../mod/agentfile.ts'
import { activeRunHeader, fitSections, formatDirections, formatRunContext, formatSystemMap,
  inboxLine, MAP_MAX_BYTES, withoutTrailingLF } from '../mod/context.ts'
import { parseRunState } from '../mod/runstate.ts'
import { planViewText } from '../mod/view.ts'

const [today, playbook, state, diary, inbox, pending, map] = process.argv.slice(2)
const isFile = path => {
  try { return statSync(path).isFile() } catch { return false }
}
const shellText = text => withoutTrailingLF(text.replaceAll('\0', ''))
// Defer to Bash's locale for borderline non-ASCII whitespace.
const shellBlank = text => /^[\t-\r ]*$/.test(text) || (!/[!-~]/.test(text) && spawnSync('bash', [
  '-c', 'IFS= read -r -d "" body; [ -z "${body//[[:space:]]/}" ]',
], { input: text }).status === 0)
const prefixed = text => text && `\n\n${text}`
const directions = prefixed(formatDirections(readFileSync(0, 'utf8')))
let systemMap = null
if (isFile(map)) {
  // iconv preserves the valid prefix when the byte cap splits a UTF-8 character.
  const { stdout } = spawnSync('head', ['-c', String(MAP_MAX_BYTES), map])
  const decoded = spawnSync('iconv', ['-f', 'UTF-8', '-t', 'UTF-8', '-c'], { input: stdout, encoding: 'utf8' })
  systemMap = prefixed(formatSystemMap(shellText(decoded.stdout ?? ''), shellBlank))
}

let run = null
if (state) {
  const raw = readFileSync(state, 'utf8')
  let plan = ''
  if (isFile(diary)) {
    plan = shellText(planViewText(readFileSync(diary, 'utf8'), parseRunState(raw)))
    // Buffered fallback: an unterminated start marker yields no block.
    if (!plan) plan = shellText(execFileSync('awk', [
      '/^<!-- start-day:start -->/{f=1;buf="";next} /^<!-- start-day:end -->/{if(f){printf "%s", buf; f=0};next} f{buf=buf $0 "\\n"}', diary,
    ], { encoding: 'utf8' }))
  }
  const agent = agentPath(diary)
  const notes = isFile(agent) ? shellText(readFileSync(agent, 'utf8')) : ''
  const head = activeRunHeader(today, playbook) + inboxLine(Number(pending), inbox)
  run = formatRunContext(head, { path: state, text: shellText(raw) }, { path: diary, text: plan },
    { path: agent, text: notes }, 'claude', shellBlank)
}

const fitted = fitSections(run, directions, systemMap, { format: 'claude' })
const tail = (fitted.directions ?? '') + (fitted.systemMap ?? '')
const additionalContext = run ? run + tail : tail.replace(/^\n/, '')
process.stdout.write(additionalContext)
