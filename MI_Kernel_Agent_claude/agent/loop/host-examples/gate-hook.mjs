#!/usr/bin/env node
// EXAMPLE Claude Code PreToolUse hook -> `loop-cli gate`.
// VERIFY against the Claude Code hooks documentation for your installed version: the
// input fields (tool_name, tool_input, cwd), the tool names (Write, Edit, MultiEdit,
// NotebookEdit, Bash, Read, Grep, Glob, WebSearch, WebFetch, AskUserQuestion) and "exit code 2 + stderr
// blocks the tool call" were written from the documented contract, not run here.
//
// Policy:
//   FAIL CLOSED (exit 2, no CLI needed): any write/edit into records/single-loop/ (loop-owned
//     state, receipts, driver logs) or records/sealed/; reading records/sealed/ by anyone but
//     the verifier; a shell command that writes into those paths; a shell command that runs a
//     root-only loop-cli command (settle/stop/resume/init/assign-optimizer/register-verifier/
//     next/finish-actor) from an actor session.
//   Otherwise ask `loop-cli gate`; allow:false -> exit 2 with the reason on stderr. AskUserQuestion maps to
//     ask_user_question: refused (and recorded in state.question_attempts) while the loop is RUNNING,
//     allowed before init and when the loop is stopped/awaiting acceptance (human checkpoints).
//   FAIL OPEN (exit 0, loud stderr) when loop-cli crashes, times out, prints no JSON or
//     returns {"error"}: a broken bookkeeping CLI must not wedge the agent, and the audit
//     (`loop-cli check`) still sees the state.
// Environment: MI_LOOP_ROOT, MI_LOOP_SESSION, MI_LOOP_ACTOR, MI_LOOP_ROLE (set by loop-driver),
// MI_LOOP_CLI (path to loop-cli.mjs; default: ../../../dsh_plugin/loop-cli.mjs from this file).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = process.env.MI_LOOP_CLI || join(HERE, '..', '..', '..', 'dsh_plugin', 'loop-cli.mjs');
const ROOT_ONLY = ['settle', 'stop', 'resume', 'init', 'assign-optimizer', 'register-verifier', 'next', 'finish-actor'];
const VALUE_FLAGS = new Set(['--root', '--session', '--actor', '--wiki-root', '--skills-root', '--data', '--config', '--approval', '--role', '--model', '--status',
  '--purpose', '--mode', '--query', '--page-id', '--arch', '--limit', '--name', '--reason', '--detail', '--resolved-stop-code', '--tool', '--path', '--cwd', '--repair-limit',
  '--topic', '--chosen', '--options', '--why']);
const WRITEISH = /(?:^|[^<0-9&])>{1,2}|\btee\b|\brm\b|\bdel\b|\berase\b|\bmv\b|\bcp\b|\bmove\b|\bcopy\b|\bln\b|\btouch\b|\btruncate\b|\bdd\b|\bsed\s+-i|\bchmod\b|Remove-Item|Set-Content|Add-Content|Out-File|New-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content|writeFile|write_text|open\([^)]*['"][wa]/i;

const block = reason => { process.stderr.write(`MI loop gate refused this tool call: ${reason}\n`); process.exit(2); };
const failOpen = reason => { process.stderr.write(`!!! MI loop gate FAIL-OPEN (tool call allowed without a loop check): ${reason}\n`); process.exit(0); };
const norm = p => String(p ?? '').replace(/\\/g, '/');

function tokens(command) {
  const out = []; let cur = '', q = null, any = false;
  for (const ch of command) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; any = true; continue; }
    if (/\s/.test(ch) || ch === ';' || ch === '|' || ch === '&') { if (cur || any) out.push(cur); cur = ''; any = false; if (!/\s/.test(ch)) out.push(ch); continue; }
    cur += ch;
  }
  if (cur || any) out.push(cur);
  return out;
}
/** Every loop-cli subcommand the shell command would run. */
export function loopCliCommands(command) {
  const t = tokens(String(command ?? ''));
  const found = [];
  for (let i = 0; i < t.length; i++) {
    if (!/loop-cli(?:\.mjs)?$/.test(norm(t[i]))) continue;
    for (let j = i + 1; j < t.length; j++) {
      if ([';', '|', '&'].includes(t[j])) break;
      if (t[j].startsWith('--')) { if (VALUE_FLAGS.has(t[j].split('=')[0]) && !t[j].includes('=')) j++; continue; }
      found.push(t[j]); break;
    }
  }
  return found;
}
export function mapTool(name, input = {}) {
  switch (name) {
    case 'Write': return { tool: 'write', args: { file_path: input.file_path } };
    case 'Edit': case 'MultiEdit': return { tool: 'edit', args: { file_path: input.file_path } };
    case 'NotebookEdit': return { tool: 'edit', args: { file_path: input.notebook_path ?? input.file_path } };
    case 'Bash': return { tool: 'bash', args: { command: input.command } };
    case 'Read': return { tool: 'read', args: { file_path: input.file_path } };
    case 'Grep': return { tool: 'grep', args: { path: input.path ?? '.', pattern: input.pattern } };
    case 'Glob': return { tool: 'glob', args: { path: input.path ?? '.', pattern: input.pattern } };
    case 'WebSearch': return { tool: 'web_search', args: input };
    case 'WebFetch': return { tool: 'web_fetch', args: input };
    // The question tool: loop-cli refuses it while the loop is RUNNING (HUMAN_POLICY) and records the attempt.
    case 'AskUserQuestion': return { tool: 'ask_user_question', args: input };
    default: return { tool: String(name ?? '').toLowerCase(), args: input };
  }
}
/** Closed checks that need no CLI. Returns a reason to block, or undefined. */
export function closedCheck({ tool, args }, cwd, env = process.env) {
  const role = env.MI_LOOP_ROLE || '';
  const actor = env.MI_LOOP_ACTOR || '';
  const isActor = Boolean(actor) && actor !== env.MI_LOOP_SESSION;
  const full = p => norm(resolve(cwd || process.cwd(), String(p ?? '')));
  if (['write', 'edit'].includes(tool)) {
    const target = full(args.file_path);
    if (/\/records\/single-loop\//i.test(`${target}/`)) return 'records/single-loop/ is loop-owned (state, receipts, driver logs); change it only through loop-cli.';
    if (/\/records\/sealed(\/|$)/i.test(target)) return 'records/sealed/ is the sealed hidden gate set; nobody edits it inside the loop.';
  }
  if (['read', 'grep', 'glob'].includes(tool) && role !== 'verifier') {
    const target = full(args.file_path ?? args.path ?? '.');
    if (/\/records\/sealed(\/|$)/i.test(target)) return 'records/sealed/ is readable only by the independent verifier.';
  }
  if (tool === 'bash') {
    const text = norm(args.command);
    const stripped = text.replace(/\d?>&\d/g, ' ').replace(/>\s*(?:\/dev\/null|\$null|NUL)\b/gi, ' ');
    if (/records\/(?:single-loop|sealed)\b/i.test(text) && WRITEISH.test(stripped)) return 'shell writes into records/single-loop/ or records/sealed/ are refused; use loop-cli.';
    if (/records\/sealed\b/i.test(text) && role !== 'verifier') return 'records/sealed/ is readable only by the independent verifier.';
    if (isActor) {
      const bad = loopCliCommands(args.command).filter(c => ROOT_ONLY.includes(c));
      if (bad.length) return `loop-cli ${bad.join(', ')} is root/driver-only; an actor never runs it.`;
    }
  }
  return undefined;
}
function main() {
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch (e) { failOpen(`hook input is not JSON (${e.message})`); }
  const mapped = mapTool(input.tool_name, input.tool_input ?? {});
  const cwd = input.cwd || process.cwd();
  const closed = closedCheck(mapped, cwd);
  if (closed) block(closed);
  const root = process.env.MI_LOOP_ROOT, session = process.env.MI_LOOP_SESSION;
  if (!root || !session) process.exit(0); // not a loop session: nothing more to check
  const actor = process.env.MI_LOOP_ACTOR || session;
  const env = { ...process.env, MI_LOOP_ACTOR: actor };
  const r = spawnSync(process.execPath, [CLI, '--root', root, '--session', session, '--actor', actor, 'gate', '--tool', mapped.tool, '--data', '-', '--cwd', cwd],
    { input: JSON.stringify(mapped.args ?? {}), encoding: 'utf8', env, timeout: 30000, shell: false, windowsHide: true });
  if (r.error) failOpen(`loop-cli did not run: ${r.error.message}`);
  let out;
  try { out = JSON.parse(r.stdout); } catch { failOpen(`loop-cli printed no JSON (exit ${r.status}): ${String(r.stdout).slice(0, 300)} ${String(r.stderr).slice(0, 300)}`); }
  if (out.error) failOpen(`loop-cli gate error: ${out.error}`);
  if (out.allow === false) block(out.reason ?? 'denied');
  process.exit(0);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
