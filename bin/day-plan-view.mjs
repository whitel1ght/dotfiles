#!/usr/bin/env node
// Shared read-only Waiting projection; never writes the diary or run state.
import { readFileSync } from 'node:fs';
import { planView, planViewText } from '../claude/daily/mod/view.ts';
import { parseRunState } from '../claude/daily/mod/runstate.ts';

const [diary, state, mode] = process.argv.slice(2);
if (!diary || !state || mode && mode !== '--status') {
  console.error('usage: day-plan-view.mjs <diary> <run-state> [--status]');
  process.exit(2);
}
const md = readFileSync(diary, 'utf8');
let text = '';
try { text = readFileSync(state, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
const runs = parseRunState(text);
if (mode === '--status') {
  const view = planView(md, runs);
  const status = JSON.parse(readFileSync(0, 'utf8'));
  if (status.length !== view.length) throw new Error('Plan changed during status read; rerun day-status');
  console.log(JSON.stringify(status.map((r, i) => ({ ...r, source_line: view[i].line,
    children: view[i].children, waiting: view[i].reason, trigger: view[i].trigger, view_group: view[i].group }))));
} else console.log(planViewText(md, runs));
