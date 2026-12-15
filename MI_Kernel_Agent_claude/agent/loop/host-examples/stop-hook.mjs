#!/usr/bin/env node
// EXAMPLE Claude Code Stop hook: keep a ROOT session that drives the loop by hand
// (loop-cli next/assign-optimizer/...) from ending its turn while the loop still has work.
// VERIFY against the Claude Code hooks documentation for your installed version: the input
// fields (session_id, stop_hook_active) and "exit code 2 + stderr blocks stopping and is
// shown to Claude" were written from the documented contract, not run here.
//
// Scope: ROOT session only. Actor sessions (MI_LOOP_ACTOR set and different from
// MI_LOOP_SESSION, or MI_LOOP_ROLE optimizer/verifier) are ALWAYS allowed to stop: loop-driver
// needs their process to exit to record finish-actor. Sessions without MI_LOOP_ROOT /
// MI_LOOP_SESSION are not loop sessions and are allowed.
//
// Decision: read-only `loop-cli status` (never `next`, which mutates); block while its
// driver.next_preview action is not done/stopped. The block reason restates HUMAN_POLICY: continue per
// `next`, never ask, log choices with `decision`, `stop` only for the four human checkpoints. LIMIT: this hook only
// blocks ENDING the turn while RUNNING; it cannot stop a model from writing a question in its text.
// Loop protection: if Claude keeps stopping without the loop revision changing, allow the stop
// after MI_LOOP_STOP_MAX_BLOCKS (default 3) consecutive blocks with stop_hook_active=true, with a
// loud stderr message. The counter lives in the OS temp dir and resets when the revision moves.
// FAIL OPEN (allow, loud stderr) when loop-cli crashes or returns an error.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = process.env.MI_LOOP_CLI || join(HERE, '..', '..', '..', 'dsh_plugin', 'loop-cli.mjs');
const allow = note => { if (note) process.stderr.write(`${note}\n`); process.exit(0); };

function main() {
  let input = {};
  try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch (e) { allow(`!!! MI loop stop hook FAIL-OPEN: hook input is not JSON (${e.message})`); }
  const root = process.env.MI_LOOP_ROOT, session = process.env.MI_LOOP_SESSION;
  if (!root || !session) allow();
  const actor = process.env.MI_LOOP_ACTOR, role = process.env.MI_LOOP_ROLE;
  if ((actor && actor !== session) || (role && role !== 'root')) allow();
  const env = { ...process.env }; delete env.MI_LOOP_ACTOR; delete env.MI_LOOP_ROLE;
  const r = spawnSync(process.execPath, [CLI, '--root', root, '--session', session, 'status'], { encoding: 'utf8', env, timeout: 30000, shell: false, windowsHide: true });
  let out;
  try { out = JSON.parse(r.stdout); } catch { allow(`!!! MI loop stop hook FAIL-OPEN: loop-cli status printed no JSON (exit ${r.status}${r.error ? `, ${r.error.message}` : ''})`); }
  if (out.error) allow(`!!! MI loop stop hook FAIL-OPEN: loop-cli status error: ${out.error}`);
  if (out.initialized === false) allow();
  const preview = out.driver?.next_preview ?? {};
  const counter = join(tmpdir(), `mi-loop-stop-hook-${createHash('sha256').update(`${resolve(root)}\0${session}\0${input.session_id ?? ''}`).digest('hex').slice(0, 16)}.json`);
  if (['done', 'stopped'].includes(preview.action)) { try { unlinkSync(counter); } catch { /* none */ } allow(); }
  const revision = out.status?.revision ?? null;
  let prev = {};
  try { prev = JSON.parse(readFileSync(counter, 'utf8')); } catch { /* first block */ }
  const blocks = prev.revision === revision ? (prev.blocks ?? 0) + 1 : 1;
  const max = Number(process.env.MI_LOOP_STOP_MAX_BLOCKS) > 0 ? Number(process.env.MI_LOOP_STOP_MAX_BLOCKS) : 3;
  if (input.stop_hook_active && blocks > max) {
    try { unlinkSync(counter); } catch { /* none */ }
    allow(`!!! MI loop stop hook: allowing the stop after ${max} consecutive blocks without loop progress (revision ${revision}, next ${preview.action}). The loop is NOT finished; a human should look.`);
  }
  try { writeFileSync(counter, JSON.stringify({ revision, blocks, at: new Date().toISOString() })); } catch { /* best effort */ }
  process.stderr.write(`The MI fixed loop is not finished (${out.status?.status}/${out.status?.stage}, round ${out.status?.round}); next action: ${preview.action}${preview.model ? ` on ${preview.model}` : ''}${preview.detail ? ` — ${preview.detail}` : ''}. `
    + 'Continue per `next`: run loop-cli next, then the instructed command (or run dsh_plugin/loop-driver.mjs). Do not ask the human and do not end your turn with a question: '
    + 'decide it yourself and log it with loop-cli decision --topic T --chosen C [--options "a|b"] [--why W]. '
    + 'Use loop-cli stop --reason permission|safety|budget|human_pause --detail <concrete condition> ONLY for the four human checkpoints: '
    + 're-approval of goal/spec/golden/targets/budgets/model table/measurement protocol, a hard stop, an acceptance gate (G5/corpus/Stage2/G7/publish), or authority you do not have.\n');
  process.exit(2);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
