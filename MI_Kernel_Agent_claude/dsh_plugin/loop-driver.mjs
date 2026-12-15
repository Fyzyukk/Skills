#!/usr/bin/env node
// Host-independent DRIVER for the fixed single loop.
//
// Runs the loop unattended with Claude Code, Codex or any CLI coding agent by calling
// loop-cli.mjs (the only writer of the loop state) and spawning one host process per
// round actor. It never edits state files itself, never initializes a loop, never
// stops/resumes it, never touches a GPU, never runs git.
//
//   node dsh_plugin/loop-driver.mjs --root R --session S --hosts hosts.json
//        [--max-steps N] [--poll-ms N] [--dry-run] [--wiki-root W] [--skills-root K] [--repair-limit N]
//
// Exit codes: 0 done (MET or BUDGET_EXHAUSTED), 2 hard error (nothing auto-stopped; a human
// decides), 3 loop stopped/paused, 4 --max-steps reached (rerun to continue), 130 SIGINT/SIGTERM.
// stdout: ONE JSON summary at exit. stderr: progress lines. Full JSONL log:
// <root>/records/single-loop/<session>/driver/driver.log.jsonl
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loopPath, DATA_SHAPE_EXAMPLES } from './round-loop.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const CLI = join(HERE, 'loop-cli.mjs');
const DRIVER = fileURLToPath(import.meta.url);
const POSIX = process.platform !== 'win32';
export const EXIT = { done: 0, error: 2, stopped: 3, max_steps: 4, interrupted: 130 };
export const PLACEHOLDERS = ['model', 'model_arg', 'provider', 'route', 'model_identity', 'actor', 'role', 'brief_file', 'prompt', 'task_root', 'session', 'host_session'];
const ENTRY_KEYS = ['command', 'repair_command', 'prompt', 'cwd', 'env', 'timeout_s', 'kill_grace_s', 'model_arg', 'optimizer', 'verifier'];
const ROLE_KEYS = ENTRY_KEYS.filter(k => !['optimizer', 'verifier'].includes(k));
const PROMPT_MODES = ['stdin', 'arg', 'file'];
const ACTOR_ALLOWED = { optimizer: ['profile', 'analyze', 'handoff'], verifier: ['evidence'] };
const ACTOR_COMMON = ['wiki', 'skill', 'status', 'brief', 'check', 'gate', 'decision'];
export const ACTOR_FORBIDDEN = ['settle', 'stop', 'resume', 'init', 'assign-optimizer', 'register-verifier', 'next', 'finish-actor'];
const VERIFIER_REFUSAL = /different confirmed model|authored this round|not confirmed in the intake verification_models|FRESH agent|non-author/;
export class DriverError extends Error {}
const routeName = r => `${r.provider}/${r.model}`;
const modelKey = x => String(x ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const safeName = s => String(s).replace(/[^a-zA-Z0-9_.-]/g, '_');
const quote = s => `"${String(s).replace(/"/g, '\\"')}"`;

// ------------------------------------------------------------------ arguments
const VALUE_FLAGS = ['root', 'session', 'hosts', 'max-steps', 'poll-ms', 'wiki-root', 'skills-root', 'repair-limit'];
export function parseDriverArgs(argv) {
  const o = { 'dry-run': false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { o.help = true; continue; }
    if (a === '--dry-run') { o['dry-run'] = true; continue; }
    if (!a.startsWith('--')) throw new DriverError(`Unexpected argument ${a}`);
    const eq = a.indexOf('='), key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (!VALUE_FLAGS.includes(key)) throw new DriverError(`Unknown flag --${key}`);
    const value = eq > 0 ? a.slice(eq + 1) : argv[++i];
    if (value === undefined) throw new DriverError(`--${key} needs a value`);
    if (o[key] !== undefined) throw new DriverError(`--${key} given twice`);
    o[key] = value;
  }
  if (o.help) return o;
  for (const k of ['root', 'session', 'hosts']) if (!o[k]) throw new DriverError(`--${k} is required`);
  const int = (k, def, min) => {
    if (o[k] === undefined) return def;
    const n = Number(o[k]);
    if (!Number.isSafeInteger(n) || n < min) throw new DriverError(`--${k} must be an integer >= ${min}`);
    return n;
  };
  return { root: resolve(o.root), session: o.session, hosts: resolve(o.hosts), dryRun: o['dry-run'], maxSteps: int('max-steps', 1000, 1),
    pollMs: int('poll-ms', 2000, 10), repairLimit: o['repair-limit'] === undefined ? undefined : int('repair-limit', 2, 0),
    wikiRoot: o['wiki-root'] ? resolve(o['wiki-root']) : undefined, skillsRoot: o['skills-root'] ? resolve(o['skills-root']) : undefined };
}

// ------------------------------------------------------------------ hosts.json
function placeholdersIn(text) { return [...String(text).matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map(m => m[1]); }
function checkFields(entry, where, keys, errors) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { errors.push(`${where} must be an object`); return; }
  for (const k of Object.keys(entry)) if (!k.startsWith('_') && !keys.includes(k)) errors.push(`${where}.${k} is not a known key (${keys.join(', ')}; "_"-prefixed keys are comments)`);
  const argvCheck = name => {
    if (entry[name] === undefined) return;
    const c = entry[name];
    if (!Array.isArray(c) || !c.length || c.some(x => typeof x !== 'string')) { errors.push(`${where}.${name} must be a non-empty argv ARRAY of strings (never a shell string)`); return; }
    if (!c[0].trim()) errors.push(`${where}.${name}[0] (the program) is empty`);
    for (const x of c) for (const p of placeholdersIn(x)) if (!PLACEHOLDERS.includes(p)) errors.push(`${where}.${name}: unknown placeholder {${p}} (known: ${PLACEHOLDERS.map(n => `{${n}}`).join(' ')})`);
  };
  argvCheck('command'); argvCheck('repair_command');
  if (entry.prompt !== undefined && !PROMPT_MODES.includes(entry.prompt)) errors.push(`${where}.prompt must be ${PROMPT_MODES.join('|')}`);
  if (entry.cwd !== undefined) {
    if (typeof entry.cwd !== 'string' || !entry.cwd.trim()) errors.push(`${where}.cwd must be a non-empty string`);
    else for (const p of placeholdersIn(entry.cwd)) if (!PLACEHOLDERS.includes(p) || ['prompt', 'brief_file'].includes(p)) errors.push(`${where}.cwd: placeholder {${p}} is not allowed here`);
  }
  if (entry.env !== undefined) {
    if (!entry.env || typeof entry.env !== 'object' || Array.isArray(entry.env)) errors.push(`${where}.env must be an object of strings`);
    else for (const [k, v] of Object.entries(entry.env)) {
      if (typeof v !== 'string') errors.push(`${where}.env.${k} must be a string`);
      else for (const p of placeholdersIn(v)) if (!PLACEHOLDERS.includes(p) || p === 'prompt') errors.push(`${where}.env.${k}: placeholder {${p}} is not allowed here`);
      if (/^MI_LOOP_/i.test(k)) errors.push(`${where}.env.${k}: MI_LOOP_* variables are set by the driver and cannot be overridden`);
    }
  }
  for (const k of ['timeout_s', 'kill_grace_s']) if (entry[k] !== undefined && !(typeof entry[k] === 'number' && Number.isFinite(entry[k]) && entry[k] > 0 && entry[k] <= 2000000)) errors.push(`${where}.${k} must be a positive number of seconds (at most 2000000)`);
  if (entry.model_arg !== undefined && (typeof entry.model_arg !== 'string' || !entry.model_arg.trim())) errors.push(`${where}.model_arg must be a non-empty string`);
}
function checkComplete(entry, where, errors) {
  if (!entry.command) { errors.push(`${where}.command is required`); return; }
  const mode = entry.prompt ?? 'stdin';
  // A deterministic host session id may be given to a process only ONCE (Claude Code refuses a second process with
  // `--session-id` of an existing session: "Session ID ... is already in use", verified on v2.1.268), so a repair
  // (always a new process for the same actor) needs its own command, e.g. `--resume {host_session}`.
  if (entry.command.some(x => placeholdersIn(x).includes('host_session')) && !entry.repair_command) {
    errors.push(`${where}.command uses {host_session} but no repair_command is given: a second process with the same session id is refused ("already in use"); add a repair_command that resumes it (e.g. --resume {host_session}) or drop {host_session} from command`);
  }
  for (const name of ['command', 'repair_command']) {
    const c = entry[name]; if (!c) continue;
    const used = new Set(c.flatMap(placeholdersIn));
    if (mode === 'arg' && !used.has('prompt')) errors.push(`${where}.${name}: prompt "arg" needs a {prompt} element`);
    if (mode === 'file' && !used.has('brief_file') && !used.has('prompt')) errors.push(`${where}.${name}: prompt "file" needs {brief_file} (or {prompt}, the kickoff line naming the file)`);
  }
}
/** Validate hosts.json; throws DriverError listing EVERY problem. */
export function validateHosts(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new DriverError('hosts.json must hold a JSON object {"models": {...}, "default"?: {...}}');
  for (const k of Object.keys(raw)) if (!k.startsWith('_') && !['models', 'default'].includes(k)) errors.push(`hosts.${k} is not a known key (models, default)`);
  if (raw.models === undefined && raw.default === undefined) errors.push('hosts.models is required (or a "default" entry)');
  if (raw.models !== undefined && (!raw.models || typeof raw.models !== 'object' || Array.isArray(raw.models))) errors.push('hosts.models must be an object keyed by "provider/model" or model_identity');
  const entries = [...Object.entries(raw.models ?? {}).filter(([k]) => !k.startsWith('_')).map(([k, v]) => [`models["${k}"]`, v]), ...(raw.default !== undefined ? [['default', raw.default]] : [])];
  if (!entries.length && !errors.length) errors.push('hosts.json defines no host entry');
  for (const [where, entry] of entries) {
    const before = errors.length;
    checkFields(entry, where, ENTRY_KEYS, errors);
    if (errors.length > before) continue;
    for (const role of ['optimizer', 'verifier']) if (entry[role] !== undefined) checkFields(entry[role], `${where}.${role}`, ROLE_KEYS, errors);
    if (errors.length > before) continue;
    for (const role of ['optimizer', 'verifier']) checkComplete(mergeRole(entry, role), `${where}${entry[role] ? `(${role})` : ''}`, errors);
  }
  if (errors.length) throw new DriverError(`Invalid hosts.json:\n- ${[...new Set(errors)].join('\n- ')}`);
  return raw;
}
function mergeRole(entry, role) {
  const over = entry[role] ?? {};
  return { ...entry, ...over, env: { ...(entry.env ?? {}), ...(over.env ?? {}) }, optimizer: undefined, verifier: undefined };
}
export function loadHosts(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) { throw new DriverError(`Cannot read hosts file ${file}: ${e.message}`); }
  let raw;
  try { raw = JSON.parse(text); } catch (e) { throw new DriverError(`hosts file ${file} is not valid JSON: ${e.message}`); }
  return validateHosts(raw);
}
/** Host entry for a route: "provider/model" key, then model_identity (exact, then normalized), then "default". */
export function hostFor(hosts, route, role) {
  const models = hosts.models ?? {};
  const keys = Object.keys(models).filter(k => !k.startsWith('_'));
  const key = keys.find(k => k === routeName(route)) ?? keys.find(k => route.model_identity && k === route.model_identity)
    ?? keys.find(k => route.model_identity && modelKey(k) === modelKey(route.model_identity));
  if (key) return { key, entry: mergeRole(models[key], role) };
  if (hosts.default) return { key: 'default', entry: mergeRole(hosts.default, role) };
  return null;
}

// ------------------------------------------------------------------ prompt
/** uuid-shaped, deterministic per (session, actor) so a repair can resume the host conversation. */
export function hostSessionId(session, actor) {
  const h = createHash('sha256').update(`${session}\0${actor}`).digest('hex').split('');
  h[12] = '4'; h[16] = '89ab'[parseInt(h[16], 16) % 4];
  const s = h.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}
/** `node` when PATH resolves it to this very binary (so a permission rule like Bash(node:*) matches), else the quoted absolute path. */
export function nodeCommand() {
  const names = process.platform === 'win32' ? ['node.exe'] : ['node'];
  const want = process.platform === 'win32' ? process.execPath.toLowerCase() : process.execPath;
  for (const dir of String(process.env.PATH ?? process.env.Path ?? '').split(process.platform === 'win32' ? ';' : ':')) {
    for (const n of names) {
      const full = join(dir.replace(/^"|"$/g, ''), n);
      if (existsSync(full) && (process.platform === 'win32' ? full.toLowerCase() : full) === want) return 'node';
    }
  }
  return quote(process.execPath);
}
export function adapterBlock(ctx, role, actor, extra = {}) {
  const base = `${nodeCommand()} ${quote(CLI)} ${ctx.actorGlobalArgs.map(a => (a.startsWith('--') ? a : quote(a))).join(' ')} --actor ${actor}`;
  const allowed = [...ACTOR_COMMON, ...ACTOR_ALLOWED[role]];
  return [
    '=== HOST ADAPTER (loop-driver) — read this first; it maps the DSH tool names used in the brief below ===',
    `You run as a headless CLI agent started by loop-driver, not inside DSH: there are NO mi_* tools in this host. You are actor "${actor}", role ${role}, task root ${ctx.rootDir}, loop session ${ctx.session}.`,
    `Environment: MI_LOOP_ACTOR=${actor} MI_LOOP_ROLE=${role} MI_LOOP_ROOT MI_LOOP_SESSION MI_LOOP_CLI are set. Identity is SELF-DECLARED and trusted as given: always pass exactly --actor ${actor} (the same value as $MI_LOOP_ACTOR); never use another id.`,
    `LOOP = ${base}`,
    'Run each LOOP command as ONE simple shell command (no `cd`, `&&`, `;`, pipes or `echo` around it; the host permission rules match the leading `node` token and refuse compound commands).',
    'Tool mapping (run these with your shell tool; each prints ONE JSON object; {"error"} with exit 1 means refused — read it, do not retry blindly):',
    '  mi_wiki purpose=P mode=M ...   -> LOOP wiki --purpose analysis|reference|implementation|measurement --mode search|get_page|bottleneck [--query q] [--page-id id] [--arch a] [--limit n]',
    '  mi_skill name=X                -> LOOP skill --name X',
    ...(role === 'optimizer' ? [
      '  mi_loop profile                -> LOOP profile --data <file.json>',
      '  mi_loop analyze                -> LOOP analyze --data <file.json>',
      '  mi_loop handoff                -> LOOP handoff --data <file.json>',
    ] : ['  mi_loop record_evidence        -> LOOP evidence --data <file.json>']),
    "  data shapes (same engine validation as DSH; LOOP status shows estimate_policy):",
    ...(role === 'optimizer' ? DATA_SHAPE_EXAMPLES.slice(0, 2) : DATA_SHAPE_EXAMPLES.slice(2)).map(s => `    ${s}`),
    '  mi_loop status                 -> LOOP status        (read-only; also: LOOP brief --role ' + role + ', LOOP check)',
    '  mi_loop decision               -> LOOP decision --topic T --chosen C [--options "a|b|c"] [--why W]',
    '  before a write/edit/profiler command -> LOOP gate --tool write|edit|bash --path <file> (or --data <args.json>); obey allow:false',
    '  mi_worker / mi_branch          -> NO CLI equivalent. Use this host\'s own subagents/worktrees for independent pieces; each still does its own wiki lookups through LOOP with YOUR actor id only if it is acting as you. Never create, edit or delete anything under records/single-loop/ (loop-owned state, receipts, driver logs).',
    `Write --data JSON files under ${extra.dataDir ?? '<root>/records/loop-cli-data/<actor>/'} (a records path, never records/single-loop/ or records/sealed/), or pass --data - with the JSON on stdin.`,
    `Commands you MAY run: ${allowed.join(', ')}. Any loop-cli command not listed is out of scope for you.`,
    `Commands you must NEVER run (root/driver only; they are refused anyway): ${ACTOR_FORBIDDEN.join(', ')}.`,
    'HUMAN POLICY in this headless run:',
    '  There is no interactive human. Asking is impossible: no question tool is available and nobody reads a question in your output. Do not ask questions.',
    '  The human is involved ONLY at checkpoints the driver/root owns: G0/G1 and re-approval of goal/spec/golden/targets/budgets/model table/measurement protocol; hard stops (permission, safety, budget, human_pause); G5, corpus admission, Stage2/Phase-2, G7, push/PR/publish; anything beyond granted authority.',
    `  Everything else is YOUR decision: ${role === 'optimizer' ? 'direction/proposals (wiki + the two profile directions: top expected effect on the worst-target bucket, clearest falsifier, lowest cost/risk; tie: cheapest falsifier), candidate count, worker split, test order, debugging, retries' : 'measurement details within the frozen protocol (case order, re-runs of a failed run, diagnostics to attach), retries'}, tool failures, ambiguous spec details (most conservative reading of the frozen spec/golden; log the assumption and a test).`,
    '  Write every such decision with LOOP decision --topic T --chosen C --options "a|b|c" --why W. A question the protocol can answer is a protocol violation: record the decision, then proceed.',
    `  If a real checkpoint is reached (it would change goal/spec/targets, or needs authority you lack), do not ask: ${role === 'optimizer' ? 'hand off the affected candidate with status "BLOCKED", block_kind "permission"|"safety"|"budget" and a concrete summary (the driver then stops the loop for the human), or ' : ''}print the concrete condition and exit non-zero.`,
    '"The parent"/"the host" in the brief is this driver: it observes your process exit and records finish-actor itself (exit 0 = finished, non-zero = failed), then verifies/settles/rotates.',
    'When your role\'s work is recorded through LOOP (optimizer: handoff; verifier: one evidence per frozen candidate) and every job you own has settled, print a short report and EXIT. If genuinely blocked (permission, safety, budget, missing hardware), print the concrete condition and exit non-zero; only the human operator stops the loop.',
    ...(extra.stdoutLog ? [`Your stdout/stderr are logged to ${extra.stdoutLog} and its .stderr sibling.`] : []),
    '=== END HOST ADAPTER ===',
  ].join('\n');
}
export function composePrompt(ctx, { role, actor, brief, cliUsage, repair, dataDir, stdoutLog }) {
  return [adapterBlock(ctx, role, actor, { dataDir, stdoutLog }), '',
    `=== LOOP BRIEF (${role}; from loop-cli) ===`, brief ?? '(no brief returned)', '',
    ...(cliUsage ? ['=== loop-cli usage (engine text; the HOST ADAPTER above takes precedence) ===', cliUsage, ''] : []),
    ...(repair ? [`=== REPAIR (driver, attempt ${repair.attempt ?? '?'}/${repair.limit ?? '?'}) ===`, repair.message ?? repair.detail ?? '', 'You are the SAME actor id and model as before, in a fresh process: re-read state with LOOP status, then complete only what is missing.', ''] : []),
  ].join('\n');
}
const kickoff = file => `Read the file ${file} completely and follow it exactly. It holds your HOST ADAPTER and loop brief; begin now and exit when your role's work is recorded.`;
function expand(template, vars) {
  return String(template).replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name) => (Object.hasOwn(vars, name) ? String(vars[name]) : m));
}
/** Pure: the exact argv/cwd/env/stdin of one host launch. Never a shell string. */
export function buildInvocation(ctx, { entry, route, role, actor, prompt, briefFile, repair }) {
  const mode = entry.prompt ?? 'stdin';
  const vars = { model: route.model, model_arg: entry.model_arg ?? route.model, provider: route.provider, route: routeName(route),
    model_identity: route.model_identity ?? route.model, actor, role, brief_file: briefFile, task_root: ctx.rootDir, session: ctx.session,
    host_session: hostSessionId(ctx.session, actor) };
  vars.prompt = mode === 'arg' ? prompt : kickoff(briefFile);
  const template = repair && entry.repair_command ? entry.repair_command : entry.command;
  const argv = template.map(t => expand(t, vars));
  const cwd = resolve(ctx.rootDir, expand(entry.cwd ?? '{task_root}', vars));
  const env = {};
  for (const [k, v] of Object.entries(entry.env ?? {})) env[k] = expand(v, vars);
  Object.assign(env, { MI_LOOP_ACTOR: actor, MI_LOOP_ROLE: role, MI_LOOP_ROOT: ctx.rootDir, MI_LOOP_SESSION: ctx.session, MI_LOOP_CLI: CLI,
    MI_LOOP_CLI_ARGS: JSON.stringify(ctx.actorGlobalArgs), MI_LOOP_BRIEF_FILE: briefFile, MI_LOOP_MODEL: routeName(route), MI_LOOP_DATA_DIR: dataDirOf(ctx, actor) });
  return { argv, cwd, env, prompt_mode: mode, stdin: mode === 'stdin' ? prompt : null, timeout_s: entry.timeout_s ?? 7200, kill_grace_s: entry.kill_grace_s ?? 10,
    template: repair && entry.repair_command ? 'repair_command' : 'command' };
}

// ------------------------------------------------------------------ files, log, lock
const driverDirOf = ctx => join(dirname(loopPath(ctx.rootDir, ctx.session)), 'driver');
const actorDirOf = (ctx, actor) => join(driverDirOf(ctx), safeName(actor));
const dataDirOf = (ctx, actor) => join(ctx.rootDir, 'records', 'loop-cli-data', safeName(actor));
function readState(ctx) { try { return JSON.parse(readFileSync(loopPath(ctx.rootDir, ctx.session), 'utf8')); } catch { return undefined; } }
function log(ctx, event, data = {}) {
  const row = { ts: new Date().toISOString(), pid: process.pid, event, ...data };
  if (!ctx.dryRun) { try { mkdirSync(driverDirOf(ctx), { recursive: true }); appendFileSync(join(driverDirOf(ctx), 'driver.log.jsonl'), `${JSON.stringify(row)}\n`); } catch { /* logging must not kill the driver */ } }
  const short = JSON.stringify(data);
  process.stderr.write(`[loop-driver] ${event}${short === '{}' ? '' : ` ${short.length > 400 ? `${short.slice(0, 400)}...` : short}`}\n`);
}
function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
export const lockPathOf = rootDir => join(rootDir, 'records', 'single-loop', 'loop-driver.lock');
function acquireLock(ctx) {
  const file = lockPathOf(ctx.rootDir);
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), session: ctx.session, started_at: new Date().toISOString(), driver: DRIVER }));
      closeSync(fd);
      ctx.lockFile = file;
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw new DriverError(`Cannot create driver lock ${file}: ${e.message}`);
      let held;
      try { held = JSON.parse(readFileSync(file, 'utf8')); } catch { held = null; }
      if (held && held.host === hostname() && !pidAlive(held.pid)) {
        log(ctx, 'stale-lock-removed', { file, previous: held });
        try { unlinkSync(file); } catch { /* raced */ }
        continue;
      }
      throw new DriverError(`Another loop-driver holds ${file} (${held ? `pid ${held.pid} on ${held.host}, session ${held.session}, since ${held.started_at}` : 'unreadable lock'}). One driver per task root. If that driver is truly gone (e.g. another host on a shared filesystem), remove the lock by hand and rerun.`);
    }
  }
  throw new DriverError(`Could not acquire ${file}`);
}
function releaseLock(ctx) {
  if (!ctx.lockFile) return;
  try { const held = JSON.parse(readFileSync(ctx.lockFile, 'utf8')); if (held.pid === process.pid) unlinkSync(ctx.lockFile); } catch { /* gone */ }
  ctx.lockFile = undefined;
}

// ------------------------------------------------------------------ loop-cli calls
function runCli(ctx, args) {
  return new Promise((res, rej) => {
    const env = { ...process.env };
    for (const k of ['MI_LOOP_ACTOR', 'MI_LOOP_ROLE']) delete env[k]; // root-only commands run as the session id
    let child;
    try {
      child = spawn(process.execPath, [CLI, ...ctx.cliGlobalArgs, ...args], { cwd: ctx.rootDir, env, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true, detached: POSIX });
    } catch (e) { rej(new DriverError(`cannot run loop-cli: ${e.message}`)); return; }
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
    child.on('error', e => rej(new DriverError(`cannot run loop-cli: ${e.message}`)));
    child.on('close', code => {
      let json;
      try { json = JSON.parse(out); } catch { rej(new DriverError(`loop-cli ${args[0]} printed no JSON object (exit ${code}): ${out.slice(0, 400)} ${err.slice(0, 400)}`)); return; }
      res({ code, out: json });
    });
  });
}
async function rootOk(ctx, args) {
  const r = await runCli(ctx, args);
  if (r.code !== 0 || r.out?.error) throw new DriverError(`loop-cli ${args.join(' ')} failed: ${r.out?.error ?? `exit ${r.code}`}`);
  return r.out;
}

// ------------------------------------------------------------------ host processes
function terminateTree(ctx, child, graceMs, exited) {
  if (!child.pid) return;
  if (!POSIX) {
    // Windows has no SIGTERM for console programs: kill the tree now, then fall back to TerminateProcess.
    try {
      const tk = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', shell: false, windowsHide: true });
      tk.on('error', () => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
    } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    const t = setTimeout(() => { if (!exited()) { try { child.kill('SIGKILL'); } catch { /* gone */ } } }, graceMs); t.unref?.();
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* gone */ } }
  const t = setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { if (!exited()) { try { child.kill('SIGKILL'); } catch { /* gone */ } } }
  }, graceMs);
  t.unref?.();
}
function nextAttempt(dir) {
  let n = 0;
  try { for (const f of readdirSync(dir)) { const m = /^run-(\d+)\.json$/.exec(f); if (m) n = Math.max(n, Number(m[1])); } } catch { /* new */ }
  return n + 1;
}
function wallRemainingMs(ctx) {
  const s = readState(ctx);
  if (!s || !Number.isFinite(s.started_at) || !Number.isFinite(s.max_wall_seconds)) return Infinity;
  return s.started_at + s.max_wall_seconds * 1000 - Date.now();
}
/** Spawn one host process for an actor and supervise it until exit. Returns {status, ...}. */
async function runActor(ctx, { role, actor, route, host, brief, cliUsage, repair }) {
  const dir = actorDirOf(ctx, actor), dataDir = dataDirOf(ctx, actor);
  mkdirSync(dir, { recursive: true }); mkdirSync(dataDir, { recursive: true });
  const k = nextAttempt(dir);
  const briefFile = join(dir, `prompt-${k}.md`), outLog = join(dir, `stdout-${k}.log`), errLog = join(dir, `stderr-${k}.log`), runFile = join(dir, `run-${k}.json`);
  const prompt = composePrompt(ctx, { role, actor, brief, cliUsage, repair, dataDir, stdoutLog: outLog });
  writeFileSync(briefFile, prompt);
  const inv = buildInvocation(ctx, { entry: host.entry, route, role, actor, prompt, briefFile, repair: Boolean(repair) });
  const run = { actor, role, attempt: k, repair: Boolean(repair), host_key: host.key, model: routeName(route), argv: inv.argv, cwd: inv.cwd,
    prompt_mode: inv.prompt_mode, brief_file: briefFile, stdout: outLog, stderr: errLog, host: hostname(), driver_pid: process.pid };
  const save = () => writeFileSync(runFile, `${JSON.stringify(run, null, 2)}\n`);
  if (ctx.signal) { Object.assign(run, { ended_at: new Date().toISOString(), reason: ctx.signal, status: 'interrupted', not_started: true }); save(); return { status: 'interrupted', reason: ctx.signal, run }; }
  if (!existsSync(inv.cwd)) { Object.assign(run, { ended_at: new Date().toISOString(), status: 'interrupted', spawn_error: `cwd ${inv.cwd} does not exist` }); save(); return { status: 'interrupted', spawnError: run.spawn_error, run }; }
  if (!POSIX && inv.argv.reduce((n, a) => n + a.length + 3, 0) > 30000) {
    Object.assign(run, { ended_at: new Date().toISOString(), status: 'interrupted', spawn_error: 'command line exceeds the Windows 32767-character limit; use prompt "stdin" or "file"' }); save();
    return { status: 'interrupted', spawnError: run.spawn_error, run };
  }
  const outFd = openSync(outLog, 'a'), errFd = openSync(errLog, 'a');
  const env = { ...process.env, ...inv.env };
  let child;
  try {
    child = spawn(inv.argv[0], inv.argv.slice(1), { cwd: inv.cwd, env, stdio: [inv.stdin === null ? 'ignore' : 'pipe', outFd, errFd], shell: false, windowsHide: true, detached: POSIX });
  } catch (e) {
    closeSync(outFd); closeSync(errFd);
    Object.assign(run, { ended_at: new Date().toISOString(), status: 'interrupted', spawn_error: e.message }); save();
    return { status: 'interrupted', spawnError: e.message, run };
  }
  run.pid = child.pid ?? null; run.started_at = new Date().toISOString(); save();
  log(ctx, 'spawn', { actor, role, attempt: k, repair: Boolean(repair), host_key: host.key, model: routeName(route), pid: child.pid ?? null, argv0: inv.argv[0], prompt_mode: inv.prompt_mode });
  if (inv.stdin !== null && child.stdin) { child.stdin.on('error', () => { /* host did not read stdin */ }); child.stdin.end(inv.stdin); }
  const timeoutMs = inv.timeout_s * 1000, graceMs = inv.kill_grace_s * 1000, wallMs = wallRemainingMs(ctx);
  const result = await new Promise(done => {
    let reason = null, settled = false, exited = false, polling = false;
    const timers = [];
    const finish = r => { if (settled) return; settled = true; for (const t of timers) { clearTimeout(t); clearInterval(t); } ctx.killCurrent = null; done(r); };
    const kill = why => {
      if (exited || reason) return;
      reason = why; log(ctx, 'kill', { actor, reason: why, pid: child.pid });
      terminateTree(ctx, child, graceMs, () => exited);
    };
    ctx.killCurrent = kill;
    if (ctx.signal) kill(ctx.signal);
    timers.push(setTimeout(() => kill('timeout'), Math.max(0, timeoutMs)));
    // Node timers overflow above 2^31-1 ms (they would fire at once); a longer wall is caught by the status poll.
    if (Number.isFinite(wallMs) && wallMs < 2 ** 31 - 1) timers.push(setTimeout(() => kill('wall'), Math.max(0, wallMs)));
    timers.push(setInterval(async () => {
      if (polling || exited || reason) return;
      polling = true;
      try {
        const r = await runCli(ctx, ['status']);
        const p = r.out?.driver?.next_preview;
        if (r.code !== 0) log(ctx, 'poll-error', { actor, error: r.out?.error });
        else if (p && ['done', 'stopped'].includes(p.action) && (p.interrupt ?? []).includes(actor)) kill('interrupt');
      } catch (e) { log(ctx, 'poll-error', { actor, error: String(e.message ?? e) }); } finally { polling = false; }
    }, ctx.pollMs));
    child.on('error', e => { exited = true; finish({ code: null, signal: null, reason, spawnError: e.message }); });
    child.on('exit', (code, signal) => { exited = true; finish({ code, signal, reason }); });
  });
  closeSync(outFd); closeSync(errFd);
  const status = result.spawnError ? 'interrupted' : ['interrupt', 'wall', 'SIGINT', 'SIGTERM'].includes(result.reason) ? 'interrupted'
    : result.reason === 'timeout' ? 'failed' : result.code === 0 ? 'finished' : 'failed';
  Object.assign(run, { ended_at: new Date().toISOString(), exit_code: result.code, signal: result.signal, reason: result.reason, status, ...(result.spawnError ? { spawn_error: result.spawnError } : {}) });
  save();
  log(ctx, 'exit', { actor, role, attempt: k, exit_code: result.code, signal: result.signal, reason: result.reason, status, ...(result.spawnError ? { spawn_error: result.spawnError } : {}) });
  return { status, reason: result.reason, spawnError: result.spawnError, run };
}
async function finishActor(ctx, actor, status) {
  const out = await rootOk(ctx, ['finish-actor', '--actor', actor, '--status', status]);
  log(ctx, 'finish-actor', { actor, status, revision: out.revision });
  ctx.actors.push({ actor, role: out.role, status });
}
async function afterRun(ctx, actor, res) {
  await finishActor(ctx, actor, res.status);
  if (res.spawnError) throw new DriverError(`Host for ${actor} could not start: ${res.spawnError}. Recorded finish-actor interrupted; fix hosts.json/installation and rerun the driver (it resumes from next).`);
}

// ------------------------------------------------------------------ reconciliation of leftovers
function liveOrphan(ctx, actor) {
  const dir = actorDirOf(ctx, actor);
  let files = [];
  try { files = readdirSync(dir).filter(f => /^run-\d+\.json$/.test(f)); } catch { return null; }
  for (const f of files) {
    let run; try { run = JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { continue; }
    if (run.ended_at || !run.pid) continue;
    if (run.host !== hostname()) return { file: join(dir, f), run, why: `was started on host ${run.host}; its liveness cannot be checked from ${hostname()}` };
    if (pidAlive(run.pid)) return { file: join(dir, f), run, why: `pid ${run.pid} is still alive` };
    run.ended_at = new Date().toISOString(); run.reason = 'driver-died'; run.status = 'interrupted';
    try { writeFileSync(join(dir, f), `${JSON.stringify(run, null, 2)}\n`); } catch { /* best effort */ }
  }
  return null;
}
async function reconcile(ctx, actor, why) {
  const orphan = liveOrphan(ctx, actor);
  if (orphan) throw new DriverError(`Actor ${actor} has a host process from a previous driver that may still run (${orphan.why}; ${orphan.file}). Two processes must never act as one actor: stop that process yourself, or if the pid was reused by an unrelated process add "ended_at" to the run file, then rerun the driver. Nothing was changed.`);
  log(ctx, 'reconcile', { actor, why, status: 'interrupted' });
  await finishActor(ctx, actor, 'interrupted');
}

// ------------------------------------------------------------------ steps
function poolRoute(state, name, pools) {
  for (const pool of pools) for (const r of pool ?? []) if (routeName(r) === name) return r;
  const i = String(name).indexOf('/');
  return { provider: name.slice(0, i), model: name.slice(i + 1), model_identity: name.slice(i + 1) };
}
function chooseOptimizer(ctx, state, n) {
  const names = [n.model, ...(n.alternatives ?? [])];
  for (const name of names) {
    const route = name === n.model && n.route ? n.route : poolRoute(state, name, [state?.optimizer_models]);
    const host = hostFor(ctx.hosts, route, 'optimizer');
    if (host) return { name, route, host, skipped: names.slice(0, names.indexOf(name)) };
  }
  throw new DriverError(`hosts.json has no host for any available optimizer model (${names.join(', ')}) and no "default" entry. Add one keyed by provider/model or model_identity, then rerun.`);
}
function verifierChoices(ctx, state, n) {
  const pool = state?.verification_models ?? state?.optimizer_models ?? [];
  const routes = [n.route ?? poolRoute(state, n.model, [pool]), ...pool.filter(r => routeName(r) !== n.model)];
  return routes.map(route => ({ route, host: hostFor(ctx.hosts, route, 'verifier') })).filter(c => c.host);
}
async function startOptimizer(ctx, n) {
  const state = readState(ctx);
  const choice = chooseOptimizer(ctx, state, n);
  if (choice.skipped.length) log(ctx, 'optimizer-model-skipped', { skipped: choice.skipped, reason: 'no host entry', chosen: choice.name });
  if (ctx.signal) return;
  const actor = `opt-${randomUUID()}`;
  const a = await rootOk(ctx, ['assign-optimizer', '--actor', actor, '--model', choice.name]);
  log(ctx, 'assign-optimizer', { actor, model: choice.name, host_key: choice.host.key, round: a.optimizer?.round });
  const route = a.optimizer ? { provider: a.optimizer.provider, model: a.optimizer.model, model_identity: a.optimizer.model_identity } : choice.route;
  const res = await runActor(ctx, { role: 'optimizer', actor, route, host: choice.host, brief: a.brief, cliUsage: a.cli_usage });
  await afterRun(ctx, actor, res);
}
async function startVerifier(ctx, n) {
  const state = readState(ctx);
  const choices = verifierChoices(ctx, state, n);
  const refusals = [];
  for (const c of choices) {
    if (ctx.signal) return;
    const actor = `ver-${randomUUID()}`;
    const r = await runCli(ctx, ['register-verifier', '--actor', actor, '--model', routeName(c.route)]);
    if (r.code !== 0 || r.out?.error) {
      const error = r.out?.error ?? `exit ${r.code}`;
      if (!VERIFIER_REFUSAL.test(error)) throw new DriverError(`loop-cli register-verifier failed: ${error}`);
      refusals.push({ model: routeName(c.route), error }); log(ctx, 'verifier-refused', { model: routeName(c.route), error });
      continue;
    }
    log(ctx, 'register-verifier', { actor, model: routeName(c.route), host_key: c.host.key, candidates: (r.out.verifier?.candidates ?? []).map(x => x.id) });
    const res = await runActor(ctx, { role: 'verifier', actor, route: c.route, host: c.host, brief: r.out.brief, cliUsage: r.out.cli_usage });
    await afterRun(ctx, actor, res);
    return;
  }
  throw new DriverError(`No independent verifier could be registered for round ${n.round}: next asked for ${n.model}; hosts.json entries tried: ${JSON.stringify(refusals)}${choices.length ? '' : ' (none matched any verification model)'}. Add a host for ${n.model} (a confirmed model different from the round optimizer), then rerun. The loop was NOT stopped.`);
}
async function repairActor(ctx, n) {
  const role = n.action === 'repair_optimizer' ? 'optimizer' : 'verifier';
  const state = readState(ctx);
  const rec = role === 'optimizer' ? state?.optimizer : state?.verifier;
  if (!rec || rec.session_id !== n.actor) throw new DriverError(`${n.action} names ${n.actor} but the state's current ${role} is ${rec?.session_id ?? 'none'}`);
  const route = { provider: rec.provider, model: rec.model, model_identity: rec.model_identity };
  const host = hostFor(ctx.hosts, route, role);
  if (!host) {
    await reconcile(ctx, n.actor, 'repair impossible: no host'); // keep the state consistent: the repair cannot start
    throw new DriverError(`hosts.json has no host for ${routeName(route)} needed to repair ${role} ${n.actor} (same actor, same model). Add it and rerun.`);
  }
  const b = await rootOk(ctx, ['brief', '--role', role]);
  log(ctx, 'repair', { actor: n.actor, role, attempt: n.attempt, limit: n.limit, model: routeName(route) });
  const res = await runActor(ctx, { role, actor: n.actor, route, host, brief: b.brief, cliUsage: b.cli_usage, repair: n });
  await afterRun(ctx, n.actor, res);
}
function summarizeNext(n) {
  const keep = ['action', 'round', 'phase', 'model', 'alternatives', 'actor', 'attempt', 'limit', 'detail', 'status', 'stop', 'interrupt', 'wall_cap', 'closed', 'evidence_candidates', 'unevaluated_candidates', 'no_implementable_route'];
  const out = {};
  for (const k of keep) if (n?.[k] !== undefined) out[k] = n[k];
  if (n?.candidates) out.candidates = n.candidates.map(c => c.id);
  if (n?.optimizer) out.optimizer = n.optimizer?.session_id ?? null;
  if (n?.verifier) out.verifier = n.verifier?.session_id ?? null;
  return out;
}

// ------------------------------------------------------------------ dry run
async function dryRun(ctx) {
  const st = await runCli(ctx, ['status']);
  if (st.code !== 0) throw new DriverError(`loop-cli status failed: ${st.out?.error}`);
  if (st.out.initialized === false) throw new DriverError('No fixed loop here; the driver never runs init (human G0/G1 approval comes first)');
  const p = st.out.driver?.next_preview ?? {};
  const plan = { dry_run: true, note: 'read-only preview: nothing was assigned, spawned or written', next_preview: summarizeNext(p), spawn: null };
  const state = readState(ctx);
  const describe = (role, actor, route, host, brief, repair) => {
    const briefFile = join(actorDirOf(ctx, actor), `prompt-${nextAttempt(actorDirOf(ctx, actor))}.md`);
    const prompt = composePrompt(ctx, { role, actor, brief, repair, dataDir: dataDirOf(ctx, actor) });
    const inv = buildInvocation(ctx, { entry: host.entry, route, role, actor, prompt, briefFile, repair: Boolean(repair) });
    return { role, actor, model: routeName(route), host_key: host.key, argv: inv.argv, cwd: inv.cwd, prompt_mode: inv.prompt_mode, template: inv.template,
      brief_file: briefFile, prompt_chars: prompt.length, timeout_s: inv.timeout_s, env: Object.fromEntries(Object.entries(inv.env)) };
  };
  if (p.action === 'start_optimizer') {
    const c = chooseOptimizer(ctx, state, p);
    plan.would = [`assign-optimizer --actor <opt-uuid> --model ${c.name}`, 'spawn host', 'finish-actor'];
    plan.spawn = describe('optimizer', `opt-${randomUUID()}`, c.route, c.host, p.brief);
  } else if (p.action === 'start_verifier') {
    const c = verifierChoices(ctx, state, p)[0];
    if (!c) throw new DriverError(`hosts.json has no host for verifier model ${p.model}`);
    const b = await rootOk(ctx, ['brief', '--role', 'verifier']);
    plan.would = [`register-verifier --actor <ver-uuid> --model ${routeName(c.route)}`, 'spawn host', 'finish-actor'];
    plan.spawn = describe('verifier', `ver-${randomUUID()}`, c.route, c.host, b.brief);
  } else if (['repair_optimizer', 'repair_verifier'].includes(p.action)) {
    const role = p.action === 'repair_optimizer' ? 'optimizer' : 'verifier';
    const rec = role === 'optimizer' ? state?.optimizer : state?.verifier;
    const route = { provider: rec.provider, model: rec.model, model_identity: rec.model_identity };
    const host = hostFor(ctx.hosts, route, role);
    if (!host) throw new DriverError(`hosts.json has no host for ${routeName(route)}`);
    const b = await rootOk(ctx, ['brief', '--role', role]);
    plan.would = ['spawn host again for the SAME actor id', 'finish-actor'];
    plan.spawn = describe(role, p.actor, route, host, b.brief, p);
  } else if (['wait_optimizer', 'wait_verifier'].includes(p.action)) plan.would = ['reconcile leftover actor (finish-actor interrupted) unless its host process is alive'];
  else if (p.action === 'settle') plan.would = ['settle (root)'];
  else plan.would = [`exit ${p.action === 'done' ? 0 : 3}`];
  return plan;
}

// ------------------------------------------------------------------ main loop
async function driveLoop(ctx) {
  const st = await runCli(ctx, ['status']);
  if (st.code !== 0) throw new DriverError(`loop-cli status failed: ${st.out?.error}`);
  if (st.out.initialized === false) throw new DriverError('No fixed loop here; the driver never runs init (human G0/G1 approval comes first: loop-cli init)');
  const state = readState(ctx);
  const known = [...(state?.optimizer_models ?? []), ...(state?.verification_models ?? [])];
  for (const key of Object.keys(ctx.hosts.models ?? {}).filter(k => !k.startsWith('_'))) {
    if (!known.some(r => key === routeName(r) || key === r.model_identity || modelKey(key) === modelKey(r.model_identity))) log(ctx, 'hosts-warning', { key, warning: 'matches no confirmed optimizer/verification model of this loop' });
  }
  log(ctx, 'start', { root: ctx.rootDir, session: ctx.session, hosts: ctx.hostsFile, max_steps: ctx.maxSteps, poll_ms: ctx.pollMs, status: st.out.status?.status, round: st.out.status?.round });
  for (;;) {
    if (ctx.signal) return { result: 'interrupted', code: EXIT.interrupted };
    if (ctx.steps >= ctx.maxSteps) return { result: 'max-steps', code: EXIT.max_steps };
    ctx.steps += 1;
    const n = await rootOk(ctx, ['next']);
    log(ctx, 'next', summarizeNext(n));
    if (n.closed) log(ctx, 'round-closed', n.closed);
    switch (n.action) {
      case 'start_optimizer': await startOptimizer(ctx, n); break;
      case 'start_verifier': await startVerifier(ctx, n); break;
      case 'repair_optimizer': case 'repair_verifier': await repairActor(ctx, n); break;
      case 'wait_optimizer': case 'wait_verifier': {
        // The driver runs actors synchronously, so a waiting actor here is a leftover of a dead driver.
        const id = n.action === 'wait_optimizer' ? n.optimizer?.session_id : n.verifier?.session_id;
        if (!id) throw new DriverError(`${n.action} without an actor id; inspect with loop-cli status/check`);
        await reconcile(ctx, id, 'running actor without a live driver child (previous driver died)');
        break;
      }
      case 'settle': {
        const s = await rootOk(ctx, ['settle']);
        log(ctx, 'settle', { round: s.round, status: s.status, champion: s.champion?.id, bootstrap: s.bootstrap ?? undefined, rejected_evidence: s.rejected_evidence?.length ? s.rejected_evidence : undefined, next: s.next?.action });
        break;
      }
      case 'done': case 'stopped':
        for (const id of n.interrupt ?? []) await reconcile(ctx, id, `loop ${n.action}`);
        return { result: n.action, code: n.action === 'done' ? EXIT.done : EXIT.stopped, final: n };
      default: throw new DriverError(`Unknown next action ${JSON.stringify(n.action)}; this driver does not guess`);
    }
  }
}
const HELP = [
  'loop-driver: run the fixed single loop unattended with any CLI coding agent (Claude Code, Codex, ...) through loop-cli.',
  'Usage: node dsh_plugin/loop-driver.mjs --root <task root> --session <loop session id> --hosts <hosts.json> [--max-steps N=1000] [--poll-ms N=2000] [--dry-run]',
  '       [--wiki-root dir] [--skills-root dir] [--repair-limit n]   (passed to every loop-cli call)',
  'hosts.json: {"models": {"<provider/model | model_identity>": {"command": [argv...], "prompt": "stdin|arg|file", "cwd", "env", "timeout_s", "kill_grace_s", "model_arg", "repair_command", "optimizer": {...}, "verifier": {...}}}, "default": {...}}',
  `Placeholders: ${PLACEHOLDERS.map(p => `{${p}}`).join(' ')}. Commands are spawned with an argv array, shell:false.`,
  'Exit: 0 done, 2 hard error (no auto-stop; a human decides), 3 stopped/paused, 4 max-steps reached, 130 interrupted. stdout: one JSON summary.',
  'See agent/loop/host-examples/README.md.',
];
export async function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseDriverArgs(argv); } catch (e) { return emit({ result: 'error', exit_code: EXIT.error, error: e.message }, EXIT.error); }
  if (opts.help) return emit({ help: HELP }, 0);
  const ctx = { rootDir: opts.root, session: opts.session, hostsFile: opts.hosts, dryRun: opts.dryRun, maxSteps: opts.maxSteps, pollMs: opts.pollMs,
    steps: 0, actors: [], signal: null, killCurrent: null };
  const pass = [...(opts.wikiRoot ? ['--wiki-root', opts.wikiRoot] : []), ...(opts.skillsRoot ? ['--skills-root', opts.skillsRoot] : [])];
  ctx.actorGlobalArgs = ['--root', ctx.rootDir, '--session', ctx.session, ...pass];
  ctx.cliGlobalArgs = [...ctx.actorGlobalArgs, ...(opts.repairLimit !== undefined ? ['--repair-limit', String(opts.repairLimit)] : [])];
  try { ctx.hosts = loadHosts(opts.hosts); } catch (e) { return emit({ result: 'error', exit_code: EXIT.error, error: e.message }, EXIT.error); }
  if (opts.dryRun) {
    try { return emit(await dryRun(ctx), 0); } catch (e) { return emit({ result: 'error', exit_code: EXIT.error, dry_run: true, error: String(e.message ?? e) }, EXIT.error); }
  }
  const onSignal = sig => {
    if (ctx.signal) { log(ctx, 'signal-again', { signal: sig }); return; }
    ctx.signal = sig; log(ctx, 'signal', { signal: sig, running_child: Boolean(ctx.killCurrent) });
    ctx.killCurrent?.(sig);
  };
  const handlers = ['SIGINT', 'SIGTERM', ...(POSIX ? [] : ['SIGBREAK'])].map(sig => { const h = () => onSignal(sig === 'SIGBREAK' ? 'SIGINT' : sig); process.on(sig, h); return [sig, h]; });
  let outcome;
  try {
    acquireLock(ctx);
    process.on('exit', () => releaseLock(ctx));
    outcome = await driveLoop(ctx);
  } catch (e) {
    const error = String(e?.message ?? e);
    log(ctx, 'error', { error });
    outcome = { result: 'error', code: EXIT.error, error: `${error}${e instanceof DriverError ? '' : `\n${e?.stack ?? ''}`}`, hint: 'The driver never stops the loop on its own error. Inspect with loop-cli status / check, fix the cause, and rerun the driver; it continues from next.' };
  } finally {
    releaseLock(ctx);
    for (const [sig, h] of handlers) process.off(sig, h);
  }
  const s = readState(ctx);
  const summary = { result: outcome.result, exit_code: outcome.code, session: ctx.session, root: ctx.rootDir, steps: ctx.steps,
    status: outcome.final?.status ?? s?.status ?? null, stage: s?.stage ?? null, round: s?.round ?? null, stop: outcome.final?.stop ?? s?.stop ?? null,
    champion: outcome.final?.champion ?? s?.champion ?? null, actors: ctx.actors, log: join(driverDirOf(ctx), 'driver.log.jsonl'),
    ...(outcome.error ? { error: outcome.error, hint: outcome.hint } : {}), ...(outcome.result === 'max-steps' ? { hint: 'Step budget of this driver run reached; rerun to continue from next.' } : {}) };
  log(ctx, 'exit-driver', { result: summary.result, exit_code: summary.exit_code, status: summary.status, round: summary.round });
  return emit(summary, outcome.code);
}
function emit(obj, code) {
  return new Promise(res => process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`, () => { process.exitCode = code; res(code); }));
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(DRIVER)) {
  main().then(code => { process.exit(code); });
}
export { pidAlive };
