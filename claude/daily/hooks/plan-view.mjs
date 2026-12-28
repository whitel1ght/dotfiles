#!/usr/bin/env node
// Display-only plan view for the SessionStart hook: preserves plan prose and adds Waiting.
import { readFileSync } from 'node:fs'
import { planViewText } from '../mod/view.ts'
import { parseRunState } from '../mod/runstate.ts'

const [diary, state] = process.argv.slice(2)
if (!diary || !state) process.exit(2)
let md = ''
let text = ''
try { md = readFileSync(diary, 'utf8') } catch { /* missing diary: no block */ }
try { text = readFileSync(state, 'utf8') } catch { /* missing state: no waits */ }
process.stdout.write(planViewText(md, parseRunState(text)))
