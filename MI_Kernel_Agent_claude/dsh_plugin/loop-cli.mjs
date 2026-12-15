#!/usr/bin/env node
// Host-neutral command line for the fixed single-loop engine (round-loop.mjs).
//
// Any coding-agent host (Claude Code, Codex, a shell script) can drive the loop with
// this file instead of the DSH plugin's mi_loop/mi_wiki/mi_skill tools and its host
// driver. It reads and writes the SAME records/single-loop/<session>/state.json and
// progress files, so a loop can be inspected by either. CPU-only bookkeeping: no GPU,
// no model call, no git, no network.
//
// ACTOR IDENTITY IS SELF-DECLARED. There is no host attestation: --actor (or
// MI_LOOP_ACTOR) is trusted as given, and so is --approval. The role rules (only the
// assigned optimizer profiles/analyzes/hands off; only the registered non-author
// verifier records evidence; only the root settles) hold only as far as the host
// passes honest identities. Use `check` to audit the result.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmdirSync, readdirSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initLoop, loadLoop, saveLoop, loopPath, conciseStatus, renderLoop, nextAction, participantRole, retrieveWiki, recordWiki,
  persistWikiAnswer, readSkill, recordSkill, skillNeeds, receiptNeeds, skillRequirements, validateInitExtras, handleLoopAction,
  settleLoop, stopLoop, enforceWallCap, roundDenial, referenceSourceLookup, STOP_REASONS, HUMAN_POLICY, isQuestionTool, appendDecision, countDecisions, decisionsPath,
  validateHandoff, estimatePolicy, estimatePolicyText, DATA_SHAPE_EXAMPLES } from './round-loop.mjs';
import { normalizeOptimizerModels, nextOptimizerModels, rotationEnabled, isCurrentOptimizer, isOptimizerAuthor, optimizerHandoff } from './optimizer-rotation.mjs';
import { frozenCandidates, verifierBrief } from './loop-automation.mjs';
import { syncRoundProgress, readRoundProgress, progressPaths } from './round-progress.mjs';
import { loadRegistry } from './branches.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = fileURLToPath(import.meta.url);
const ARCH_OF = { gfx940: 'mi300', gfx941: 'mi300', gfx942: 'mi300', gfx950: 'mi350', gfx1250: 'mi400' };
const ATTESTATION = 'self-declared: loop-cli has no host attestation; --actor/MI_LOOP_ACTOR and --approval are trusted as given. Role gating holds only for honest identities; audit with `check`.';
const terminal = s => ['finished', 'failed', 'interrupted'].includes(s);
const modelKey = x => String(x).toLowerCase().replace(/[^a-z0-9]+/g, '');
const sameBuild = (a, b) => a?.commit === b?.commit && a?.code_object_sha256 === b?.code_object_sha256;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
class UsageError extends Error {}

// ------------------------------------------------------------------ arguments
const VALUE_FLAGS = new Set(['sealed-segment', 'root', 'session', 'actor', 'wiki-root', 'skills-root', 'data', 'config', 'approval', 'role', 'model', 'status',
  'purpose', 'mode', 'query', 'page-id', 'arch', 'limit', 'name', 'reason', 'detail', 'resolved-stop-code', 'tool', 'path', 'cwd', 'repair-limit',
  'topic', 'chosen', 'options', 'why']);
export function parseArgs(argv) {
  const opts = {}, positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (!VALUE_FLAGS.has(key)) throw new UsageError(`Unknown flag --${key}`);
    let value;
    if (eq > 0) value = a.slice(eq + 1);
    else { value = argv[++i]; if (value === undefined) throw new UsageError(`--${key} needs a value`); }
    if (opts[key] !== undefined) throw new UsageError(`--${key} given twice`);
    opts[key] = value;
  }
  return { command: positional[0], extra: positional.slice(1), opts };
}

function environment(opts) {
  const rootDir = resolve(opts.root ?? process.cwd());
  const session = opts.session ?? 'local';
  const limit = opts['repair-limit'] === undefined ? 2 : Number(opts['repair-limit']);
  if (!Number.isSafeInteger(limit) || limit < 0) throw new UsageError('--repair-limit must be a non-negative integer');
  return { rootDir, session, opts, repairLimit: limit,
    actor: opts.actor ?? (process.env.MI_LOOP_ACTOR?.trim() || undefined),
    envActor: process.env.MI_LOOP_ACTOR?.trim() || undefined,
    wikiRootFlag: opts['wiki-root'] ? resolve(opts['wiki-root']) : undefined,
    skillsRootFlag: opts['skills-root'] ? resolve(opts['skills-root']) : undefined };
}
const wikiRootOf = (env, state) => env.wikiRootFlag ?? state?.host?.wiki_root ?? resolve(HERE, '..', 'skills', 'kernel-wiki');
const skillsRootOf = (env, state) => env.skillsRootFlag ?? state?.skills_root ?? resolve(HERE, '..', 'skills');
function readData(env, flag = 'data', required = true) {
  const src = env.opts[flag];
  if (src === undefined) { if (required) throw new UsageError(`--${flag} <json file or '-'> is required`); return undefined; }
  const text = src === '-' ? readFileSync(0, 'utf8') : readFileSync(resolve(process.cwd(), src), 'utf8');
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new Error(`--${flag} is not valid JSON: ${e.message}`); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`--${flag} must hold a JSON object`);
  return data;
}
function parseRoute(text) {
  const s = String(text ?? '');
  const i = s.indexOf('/');
  if (i <= 0 || i === s.length - 1) throw new UsageError('--model must be provider/model');
  return { provider: s.slice(0, i), model: s.slice(i + 1) };
}
const routeName = r => (r ? `${r.provider}/${r.model}` : null);

// ------------------------------------------------------------------ state + lock
function requireState(env) {
  const state = loadLoop(env.rootDir, env.session);
  if (!state) throw new Error(`No fixed loop at ${loopPath(env.rootDir, env.session)}; run init after human G0/G1 approval`);
  return state;
}
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function withLock(env, fn) {
  const file = `${loopPath(env.rootDir, env.session)}.lock`;
  const dir = dirname(file), createdDir = !existsSync(dir);
  mkdirSync(dir, { recursive: true });
  const deadline = Date.now() + 20000;
  let fd;
  for (;;) {
    try { fd = openSync(file, 'wx'); break; } catch (e) {
      if (!['EEXIST', 'EPERM', 'EBUSY'].includes(e.code)) throw e;
      try { if (Date.now() - statSync(file).mtimeMs > 120000) { unlinkSync(file); continue; } } catch { /* raced with its owner */ }
      if (Date.now() > deadline) throw new Error(`State lock ${file} is busy; another loop-cli invocation holds it (remove it only if no invocation is running)`);
      sleep(15);
    }
  }
  try { writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`); return fn(); } finally {
    closeSync(fd);
    try { unlinkSync(file); } catch { /* already gone */ }
    if (createdDir) { try { if (!readdirSync(dir).length) rmdirSync(dir); } catch { /* not empty */ } }
  }
}
function syncProgress(env, state) {
  try {
    const out = syncRoundProgress(env.rootDir, state, loadRegistry(env.rootDir), { git: false });
    return { json: out.json, markdown: out.markdown, round_file: out.round_file, changed: out.changed };
  } catch (error) { return { error: String(error.message ?? error) }; }
}
/** Read-modify-write under the lock. All checks run on the in-memory copy; nothing is saved when fn throws.
 *  fn may return audit_only:true when its only change is an audit side-record (question attempts): that is saved
 *  but does NOT advance revision, so it never looks like loop progress (the Stop hook's no-progress counter keys on revision). */
function mutate(env, fn) {
  return withLock(env, () => {
    const state = requireState(env);
    const before = JSON.stringify(state), revision = state.revision;
    const out = fn(state) ?? {};
    const auditOnly = out.audit_only === true;
    delete out.audit_only;
    if (JSON.stringify(state) !== before) {
      if (state.revision === revision && !auditOnly) state.revision += 1;
      saveLoop(env.rootDir, state);
      if (!auditOnly) out.progress = syncProgress(env, state);
    }
    out.revision = state.revision;
    return out;
  });
}

// ------------------------------------------------------------------ identities
function requireActor(env) {
  if (!env.actor) throw new UsageError('--actor <id> (or MI_LOOP_ACTOR) is required for this command; identity is self-declared');
  return String(env.actor);
}
/** Root-only commands: the caller is --actor/MI_LOOP_ACTOR, defaulting to the root (session) id. */
function requireRoot(env, state, what, caller = env.actor) {
  const id = String(caller ?? state.root_id);
  if (id === state.root_id) return id;
  const role = participantRole(state, id, state.root_id);
  throw new Error(`${what} is root-only (the session id "${state.root_id}"); caller "${id}" is ${role === 'worker' ? 'not the root' : `the ${role}`}`);
}
/** assign-optimizer / finish-actor / register-verifier: --actor names the TARGET; the caller is MI_LOOP_ACTOR or the root. */
function targetCommand(env, state, what) {
  requireRoot(env, state, what, env.envActor ?? state.root_id);
  if (!env.opts.actor) throw new UsageError(`${what} needs --actor <target id>`);
  return String(env.opts.actor);
}
const approvalOf = state => state.latest_approval ?? state.models_approval ?? state.approval;
function verifierRouteProblem(state, route) {
  const cur = state.optimizer;
  if (cur && (modelKey(route.model_identity) === modelKey(cur.model_identity) || modelKey(route.model) === modelKey(cur.model)
    || modelKey(route.resolved_name ?? route.model_identity) === modelKey(cur.resolved_name ?? cur.model_identity))) {
    return 'Independent verification must use a different confirmed model from this round optimizer, never the author or its aliases';
  }
  if ((state.author_model_routes ?? []).some(a => modelKey(a.model) === modelKey(route.model))) return 'Verifier model matches a model that authored this round\'s code';
  return undefined;
}

// ------------------------------------------------------------------ host driver (loop-automation tick semantics)
function ended(state) {
  const interrupt = [state.optimizer, state.verifier].filter(a => a && !terminal(a.status)).map(a => a.session_id);
  if (['MET', 'BUDGET_EXHAUSTED'].includes(state.status)) return { action: 'done', status: state.status, stop: state.stop ?? null, champion: state.champion, next_action: nextAction(state), interrupt };
  return { action: 'stopped', status: state.status, stop: state.stop ?? { reason: 'unknown', detail: `loop is ${state.status}/${state.stage}` }, next_action: nextAction(state), interrupt };
}
function driverStop(state, reason, code, detail) {
  state.status = 'PAUSED'; state.stage = 'STOP'; state.stop = { reason, code, detail, approval_at_stop: approvalOf(state) };
  return ended(state);
}
function modelPause(state, detail) { // createOptimizerRuntime.start pause()
  state.status = 'PAUSED'; state.stage = 'STOP'; state.stop = { reason: 'permission', code: 'optimizer_model_unavailable', detail };
  return { ...ended(state), needs_model_confirmation: true };
}
function repair(state, kind, detail, limit) {
  state.driver ??= { mode: 'cli', repairs: {} }; state.driver.repairs ??= {};
  const count = state.driver.repairs[kind] ?? 0, actor = kind === 'optimizer' ? state.optimizer : state.verifier;
  if (count >= limit || !actor?.session_id) return null;
  state.driver.repairs[kind] = count + 1; state.driver.status = `repairing-${kind}`; actor.status = 'repairing';
  return { action: `repair_${kind}`, actor: actor.session_id, model: routeName(actor), attempt: count + 1, limit, detail,
    message: `Same approved phase ${state.phase}, round ${state.round}; protocol repair ${count + 1}/${limit}. ${detail}\nDo not ask the human for routine handoff/tool work. Keep goal/golden/targets/budgets fixed. Finish after all owned jobs settle.`,
    then: `send the message to ${actor.session_id} (same agent, same model), then finish-actor --actor ${actor.session_id} --status finished|failed when it ends` };
}
function closeIncomplete(state, detail, now = Date.now()) { // loop-automation closeIncomplete / closeBootstrapAttempt
  if (state.bootstrap?.status === 'BUILD') {
    const b = state.bootstrap;
    state.history.push({ round: 0, phase: state.phase, bootstrap: true, optimizer: state.optimizer ? { ...state.optimizer } : null, profile: null, analysis: state.analysis,
      evidence: Object.values(state.evidence), champion: state.champion, met: false, outcome: 'protocol-incomplete', note: detail, settled_at: now });
    if (state.optimizer) { state.previous_round_model = state.optimizer.model_identity; state.last_optimizer_model = state.optimizer.model_identity; state.last_optimizer_index = state.optimizer.index; }
    b.attempts += 1;
    if ((now - state.started_at) / 1000 >= state.max_wall_seconds) { state.status = 'BUDGET_EXHAUSTED'; state.stage = 'STOP'; }
    else if (b.attempts >= b.max_attempts) { state.status = 'PAUSED'; state.stage = 'STOP'; state.stop = { reason: 'budget', code: 'bootstrap-baseline-failed', detail: `No functional baseline was established after ${b.attempts} bootstrap attempts (${detail}).`, approval_at_stop: approvalOf(state) }; }
    else { state.evidence = {}; state.participants = {}; state.optimizer = null; state.verifier = null; state.reference_reads = 0; state.author_model_routes = []; state.driver = { mode: 'cli', repairs: {}, status: 'bootstrap-retry' }; }
    return;
  }
  state.history.push({ phase: state.phase, round: state.round, optimizer: state.optimizer ? { ...state.optimizer } : null, profile: state.profile,
    analysis: state.analysis, evidence: Object.values(state.evidence), champion: state.champion, met: false, outcome: 'protocol-incomplete', note: detail, settled_at: now });
  if (state.optimizer) { state.previous_round_model = state.optimizer.model_identity; state.last_optimizer_model = state.optimizer.model_identity; state.last_optimizer_index = state.optimizer.index; }
  if (state.round >= state.max_rounds || (now - state.started_at) / 1000 >= state.max_wall_seconds) { state.status = 'BUDGET_EXHAUSTED'; state.stage = 'STOP'; }
  else { state.round += 1; state.stage = 'PROFILE'; state.profile = null; state.analysis = null; state.evidence = {}; state.participants = {}; state.optimizer = null; state.verifier = null; state.reference_reads = 0; state.author_model_routes = []; state.driver = { mode: 'cli', repairs: {}, status: 'next-round' }; }
}
function inadmissibleEvidence(state) {
  return Object.entries(state.evidence).filter(([id, e]) => {
    const c = state.verifier.candidates.find(candidate => candidate.id === id);
    return !c || e.actor_id !== state.verifier.session_id || e.kernel?.id !== id || !sameBuild(e.kernel, c.kernel);
  });
}
function dropInadmissible(state) {
  const bad = inadmissibleEvidence(state);
  if (!bad.length) return [];
  state.driver ??= { mode: 'cli', repairs: {} };
  state.driver.rejected_evidence = bad.map(([id, e]) => ({ id, actor_id: e.actor_id, reason: 'not current independent verifier / frozen identity mismatch' }));
  for (const [id] of bad) delete state.evidence[id];
  return state.driver.rejected_evidence;
}
function verifierRoute(state) {
  for (const r of state.verification_models ?? state.optimizer_models) if (!verifierRouteProblem(state, r)) return r;
  return undefined;
}
/** One driver step: the instruction for the host. Mutates the in-memory state exactly where the DSH tick would. */
export function drive(state, env, now = Date.now()) {
  state.driver ??= { mode: 'cli', repairs: {} };
  if (enforceWallCap(state, now)) return { ...ended(state), wall_cap: true };
  if (state.status !== 'RUNNING') return ended(state);
  if (!rotationEnabled(state)) return driverStop(state, 'permission', 'optimizer-model-confirmation-required', 'Confirm model table once before automatic optimization');
  const registry = loadRegistry(env.rootDir);
  const bootstrapping = state.bootstrap?.status === 'BUILD';
  if ((state.stage === 'PROFILE' || bootstrapping) && !state.optimizer) {
    const choices = nextOptimizerModels(state);
    if (!choices.length) return modelPause(state, 'No available, confirmed DIFFERENT optimizer model; update/restore the approved model table once');
    return { action: 'start_optimizer', round: state.round, phase: state.phase, model: routeName(choices[0].route), route: choices[0].route,
      alternatives: choices.slice(1).map(c => routeName(c.route)), brief: optimizerHandoff(state, env.rootDir),
      then: 'start a FRESH agent on that model, then assign-optimizer --actor <its id> --model <provider/model> (returns the brief to send)' };
  }
  if (!terminal(state.optimizer?.status)) return { action: 'wait_optimizer', optimizer: state.optimizer ?? null, then: 'finish-actor --actor <optimizer id> --status finished|failed|interrupted when it ends' };
  if (state.stage !== 'IMPLEMENT_VERIFY') {
    const r = repair(state, 'optimizer', 'You ended before the required PROFILE/own wiki/analyze stage. Complete those tool calls and frozen handoff in this same round.', env.repairLimit);
    if (r) return r;
    return closeThenContinue(state, env, 'Optimizer did not produce an implementation-ready round after bounded repair', now);
  }
  if (state.analysis?.no_implementable_route && !state.verifier) return { action: 'settle', round: state.round, no_implementable_route: state.analysis.no_implementable_route, evidence_candidates: [], unevaluated_candidates: [], then: 'settle (root): every proposal was dropped by its own estimate; the round settles as no-gain without a verifier' };
  const resolved = frozenCandidates(state, registry, env.rootDir);
  const hardBlock = resolved.failures.find(f => ['permission', 'safety', 'budget'].includes(f.block_kind));
  if (hardBlock) return driverStop(state, hardBlock.block_kind, 'candidate-hard-boundary', hardBlock.summary ?? hardBlock.id);
  if (!resolved.frozen.length || resolved.incomplete.length) {
    const r = repair(state, 'optimizer', `Supply mi_loop handoff with frozen candidates (id, commit, code_object_sha256, worktree/artifacts) or a public manifest/result.json. Missing: ${resolved.incomplete.join(', ') || 'no verifiable frozen candidate'}${Object.keys(resolved.reasons ?? {}).length ? ` (${Object.entries(resolved.reasons).map(([id, r]) => `${id}: ${r}`).join('; ')})` : ''}. Do not fabricate a build, a codegen record or PASS.`, env.repairLimit);
    if (r) return r;
    if (!resolved.frozen.length) return closeThenContinue(state, env, 'No frozen candidate after bounded handoff repair; not a performance/mechanism negative', now);
    state.driver.unevaluated_candidates = resolved.incomplete;
  }
  if (!state.verifier) {
    const route = verifierRoute(state);
    if (!route) return driverStop(state, 'permission', 'verification-model-unavailable', 'No approved independent verifier model is available for this round');
    return { action: 'start_verifier', round: state.round, candidates: resolved.frozen, model: routeName(route), route,
      then: 'start a FRESH non-author agent on that model, then register-verifier --actor <its id> --model <provider/model> (returns the brief to send)' };
  }
  if (!terminal(state.verifier.status)) return { action: 'wait_verifier', verifier: { session_id: state.verifier.session_id, model: routeName(state.verifier), status: state.verifier.status }, then: 'finish-actor --actor <verifier id> --status finished|failed|interrupted when it ends' };
  dropInadmissible(state);
  const missing = state.verifier.candidates.filter(c => !state.evidence[c.id] || state.evidence[c.id].actor_id !== state.verifier.session_id || !sameBuild(state.evidence[c.id].kernel, c.kernel));
  if (missing.length) {
    const r = repair(state, 'verifier', `Record EACH missing independent verdict via mi_loop record_evidence, not just chat: ${JSON.stringify(missing)}. Use actual artifacts, own measurement wiki receipts, no invented timings.`, env.repairLimit);
    if (r) return r;
    if (!Object.values(state.evidence).some(e => e.actor_id === state.verifier.session_id)) return closeThenContinue(state, env, 'Verifier ended without admissible independent evidence after bounded repair', now);
    state.driver.unevaluated_candidates = missing.map(c => c.id);
  }
  return { action: 'settle', round: state.round, evidence_candidates: Object.keys(state.evidence), unevaluated_candidates: state.driver.unevaluated_candidates ?? [], then: 'settle (root)' };
}
function closeThenContinue(state, env, detail, now) {
  closeIncomplete(state, detail, now);
  const closed = { outcome: 'protocol-incomplete', detail, round: state.round, status: state.status };
  return { ...(state.status === 'RUNNING' ? drive(state, env, now) : ended(state)), closed };
}

// ------------------------------------------------------------------ CLI usage text for briefs
function cliUsage(env, id, state) {
  const base = `node "${CLI}" --root "${env.rootDir}" --session ${env.session}`;
  return [
    `This host drives the loop with loop-cli instead of DSH tools. Identity is SELF-DECLARED: always pass --actor ${id} (or export MI_LOOP_ACTOR=${id}); never use another actor's id.`,
    `mi_skill name=X            -> ${base} --actor ${id} skill --name X`,
    `mi_wiki (search/get_page)  -> ${base} --actor ${id} wiki --purpose analysis|reference|implementation|measurement --mode search|get_page|bottleneck [--query q] [--page-id id]`,
    `mi_loop profile/analyze    -> ${base} --actor ${id} profile|analyze --data <file.json>`,
    `mi_loop handoff            -> ${base} --actor ${id} handoff --data <file.json>`,
    `mi_loop record_evidence    -> ${base} --actor ${id} evidence --data <file.json>`,
    `mi_loop status             -> ${base} --actor ${id} status`,
    `mi_loop decision           -> ${base} --actor ${id} decision --topic T --chosen C [--options 'a|b|c'] [--why W]   (log every choice you made instead of asking a human)`,
    `before a write/edit/profiler command -> ${base} --actor ${id} gate --tool write|edit|bash --path <file> (or --data <args.json>); obey allow:false`,
    `DATA SHAPES (${state ? estimatePolicyText(state) : 'see help'}):`,
    ...DATA_SHAPE_EXAMPLES.map(s => `  ${s}`),
  ].join('\n');
}

// ------------------------------------------------------------------ commands
const commands = {
  init(env) {
    const config = env.opts.config ? readData(env, 'config') : readData(env, 'data', false);
    if (!config) throw new UsageError('init needs --config <file> (or --data)');
    const approval = typeof env.opts.approval === 'string' && env.opts.approval.trim() ? env.opts.approval.trim() : undefined;
    if (!approval) throw new UsageError('init needs --approval "<human G0/G1 approval text bound to exact revisions>"');
    return withLock(env, () => {
      const file = loopPath(env.rootDir, env.session);
      if (existsSync(file)) throw new Error('Fixed goal already exists; never re-init to move targets or reset budgets');
      requireRoot(env, { root_id: env.session, verifier_ids: [] }, 'init');
      if (config.phase === 'stage2') throw new Error('Stage2 needs Stage1 evidence and separate human integration approval; loop-cli init creates only a new stage1 loop');
      const models = normalizeOptimizerModels(config.optimizer_models);
      const verification = config.verification_models ? normalizeOptimizerModels(config.verification_models, 1) : models;
      validateInitExtras(config);
      const skills = skillsRootOf(env);
      const state = initLoop({ ...config, optimizer_models: models, verification_models: verification,
        skill_requirements: skillRequirements(ARCH_OF[config.target_gfx]), skills_root: skills }, env.session, approval);
      state.host = { kind: 'loop-cli', actor_attestation: 'self-declared', approval_attestation: 'self-declared', wiki_root: wikiRootOf(env) };
      state.driver = { mode: 'cli', repairs: {} };
      state.verifier_history = [];
      saveLoop(env.rootDir, state);
      const next = drive(structuredClone(state), env); // preview only; the saved state is the init result
      return { ...conciseStatus(state), attestation: ATTESTATION, state_file: file, progress: syncProgress(env, state), next };
    });
  },
  status(env) {
    const state = loadLoop(env.rootDir, env.session);
    if (!state) return { initialized: false, next_action: 'After functional G2 + human G0/G1, initialize fixed targets AND the confirmed optimizer model table (init).', attestation: ATTESTATION };
    const actor = env.actor ?? state.root_id;
    const role = env.opts.role ?? participantRole(state, actor, state.root_id);
    if (!['root', 'optimizer', 'verifier', 'worker', 'retired-optimizer'].includes(role)) throw new UsageError('--role must be root|optimizer|verifier|worker|retired-optimizer');
    const preview = drive(structuredClone(state), env);
    return { status: conciseStatus(state), actor, role, context: renderLoop(state, actor, role), needs: receiptNeeds(state, actor, role === 'retired-optimizer' ? 'worker' : role),
      next: nextAction(state), driver: { ...(state.driver ?? {}), next_preview: preview },
      decisions_count: countDecisions(env.rootDir, state.root_id), question_attempts: state.question_attempts_total ?? (state.question_attempts ?? []).length,
      attestation: ATTESTATION };
  },
  decision(env) {
    const { topic, chosen, options, why } = env.opts;
    if (!topic?.trim() || !chosen?.trim()) throw new UsageError('decision needs --topic T --chosen C [--options "a|b|c"] [--why W]');
    return withLock(env, () => {
      const state = requireState(env);
      const id = String(env.actor ?? state.root_id);
      const role = participantRole(state, id, state.root_id);
      if (role === 'worker' && !(state.author_ids ?? []).includes(id)) throw new Error(`decision is for the root and registered actors (optimizers, verifiers, recorded authors); "${id}" is not registered in this loop`);
      const out = appendDecision(env.rootDir, state, id, role, { topic, chosen, options, why });
      return { logged: out.logged, count: out.count, file: out.file };
    });
  },
  next(env) {
    return mutate(env, state => { requireRoot(env, state, 'next (driver step)'); return drive(state, env); });
  },
  'assign-optimizer'(env) {
    return mutate(env, state => {
      const id = targetCommand(env, state, 'assign-optimizer');
      const now = Date.now();
      if ((now - state.started_at) / 1000 >= state.max_wall_seconds) throw new Error('Wall budget expired; model recovery cannot reset it');
      if (!rotationEnabled(state)) throw new Error('Intake optimizer_models confirmation is missing; do not continue under the old model');
      if (id === state.root_id || state.verifier_ids.includes(id) || isOptimizerAuthor(state, id) || (state.author_ids ?? []).includes(id)) throw new Error('Each round optimizer is a NEW agent: not the root, a verifier, a previous optimizer or a code author');
      if (state.status === 'PAUSED' && state.stop?.code === 'optimizer_model_unavailable') {
        state.status = 'RUNNING'; state.stage = state.bootstrap?.status === 'BUILD' ? 'IMPLEMENT_VERIFY' : 'PROFILE';
        if (state.bootstrap?.status !== 'BUILD') { state.profile = null; state.analysis = null; }
        state.participants = {}; state.evidence = {}; state.stop = undefined;
      }
      const bootstrapping = state.bootstrap?.status === 'BUILD' && state.stage === 'IMPLEMENT_VERIFY';
      if (state.status !== 'RUNNING' || (state.stage !== 'PROFILE' && !bootstrapping)) throw new Error('Start a round optimizer only at PROFILE (or in bootstrap round 0); settle the completed round first');
      if (state.optimizer?.round === state.round && !['failed', 'interrupted'].includes(state.optimizer.status)) throw new Error('This round already has an optimizer; do not create duplicate planners/writers');
      const choices = nextOptimizerModels(state);
      let choice = choices[0];
      if (env.opts.model) {
        const want = parseRoute(env.opts.model);
        choice = choices.find(c => c.route.provider === want.provider && c.route.model === want.model);
        if (!choice) throw new Error(`${env.opts.model} is not an available confirmed DIFFERENT optimizer model for this round (allowed: ${choices.map(c => routeName(c.route)).join(', ') || 'none'}); no same-model fallback`);
      }
      if (!choice) return modelPause(state, 'No available, confirmed DIFFERENT optimizer model; update/restore the approved model table once');
      const record = { session_id: id, phase: state.phase, round: state.round, index: choice.index, ...choice.route, status: 'running', started_at: now };
      state.last_optimizer_index = choice.index; state.last_optimizer_model = choice.route.model_identity;
      state.optimizer = record; state.optimizer_history ??= []; state.optimizer_history.push({ ...record });
      state.driver ??= { mode: 'cli', repairs: {} }; state.driver.status = 'waiting-optimizer';
      return { optimizer: record, brief: optimizerHandoff(state, env.rootDir), cli_usage: cliUsage(env, id, state), attestation: ATTESTATION };
    });
  },
  'finish-actor'(env) {
    const status = env.opts.status;
    if (!['finished', 'failed', 'interrupted'].includes(status)) throw new UsageError('--status must be finished|failed|interrupted');
    return mutate(env, state => {
      const id = targetCommand(env, state, 'finish-actor');
      const actor = state.optimizer?.session_id === id ? state.optimizer : state.verifier?.session_id === id ? state.verifier : undefined;
      if (!actor) throw new Error(`${id} is neither the current optimizer nor the current verifier`);
      if (terminal(actor.status) && actor.status !== status) throw new Error(`${id} already ended as ${actor.status}`);
      actor.status = status; actor.stop_reason = `host:${status}`;
      const kind = actor === state.optimizer ? 'optimizer' : 'verifier';
      const row = (kind === 'optimizer' ? state.optimizer_history : state.verifier_history ?? []).find(h => h.session_id === id);
      if (row) { row.status = status; row.stop_reason = actor.stop_reason; }
      return { finished: id, role: kind, status };
    });
  },
  'register-verifier'(env) {
    return mutate(env, state => {
      const id = targetCommand(env, state, 'register-verifier');
      if (!env.opts.model) throw new UsageError('register-verifier needs --model provider/model');
      const want = parseRoute(env.opts.model);
      if (state.status !== 'RUNNING' || state.stage !== 'IMPLEMENT_VERIFY') throw new Error(`Fixed loop is ${state.status}/${state.stage}; next action is ${nextAction(state)}.`);
      if (!state.optimizer?.handoff) throw new Error('No optimizer handoff in this round: the verifier verifies frozen handed-off candidates only');
      if (!terminal(state.optimizer.status)) throw new Error('Wait for the round optimizer to finish (finish-actor) before starting its verifier');
      if (state.verifier) throw new Error(`This round already has verifier ${state.verifier.session_id}; a missing verdict is repaired, not re-assigned`);
      if (id === state.root_id || isOptimizerAuthor(state, id) || (state.author_ids ?? []).includes(id)) throw new Error('Verifier must be a non-author agent, never the root, an optimizer or its writer');
      if (state.verifier_ids.includes(id)) throw new Error('Verifier must be a FRESH agent; this id already verified');
      const pool = state.verification_models ?? state.optimizer_models;
      const route = pool.find(r => r.provider === want.provider && r.model === want.model);
      if (!route) throw new Error('Verifier model was not confirmed in the intake verification_models pool');
      const problem = verifierRouteProblem(state, route);
      if (problem) throw new Error(problem);
      const resolved = frozenCandidates(state, loadRegistry(env.rootDir), env.rootDir);
      if (!resolved.frozen.length) throw new Error(`No frozen candidate to verify (missing: ${resolved.incomplete.join(', ') || 'none'}); follow next`);
      const candidates = resolved.frozen;
      state.verifier = { session_id: id, phase: state.phase, round: state.round, status: 'running', candidates, ...route };
      state.verifier_ids.push(id);
      state.verifier_history ??= [];
      state.verifier_history.push({ session_id: id, phase: state.phase, round: state.round, provider: route.provider, model: route.model, model_identity: route.model_identity,
        optimizer_session_id: state.optimizer.session_id, optimizer_model_identity: state.optimizer.model_identity, optimizer_model: state.optimizer.model, status: 'running', candidate_ids: candidates.map(c => c.id) });
      state.driver ??= { mode: 'cli', repairs: {} }; state.driver.status = 'verifying';
      return { verifier: state.verifier, brief: verifierBrief(state, candidates, env.rootDir), cli_usage: cliUsage(env, id, state), attestation: ATTESTATION };
    });
  },
  wiki(env) {
    const o = env.opts;
    if (!['analysis', 'reference', 'implementation', 'measurement'].includes(o.purpose)) throw new UsageError('--purpose must be analysis|reference|implementation|measurement');
    const args = { mode: o.mode ?? 'search', ...(o.query !== undefined ? { query: o.query } : {}), ...(o['page-id'] !== undefined ? { page_id: o['page-id'] } : {}),
      ...(o.arch !== undefined ? { arch: o.arch } : {}), ...(o.limit !== undefined ? { limit: Number(o.limit) } : {}) };
    if (!['search', 'get_page', 'bottleneck'].includes(args.mode)) throw new UsageError('--mode must be search|get_page|bottleneck');
    if (!existsSync(loopPath(env.rootDir, env.session))) {
      return { ...retrieveWiki(wikiRootOf(env), args, undefined), receipt: null, note: 'Pre-init read: not a fixed-round receipt' };
    }
    const id = requireActor(env);
    return mutate(env, state => {
      const answer = retrieveWiki(wikiRootOf(env, state), args, state.wiki_arch);
      recordWiki(state, id, o.purpose, answer);
      const receipt = persistWikiAnswer(env.rootDir, state, id, o.purpose, answer);
      return { ...answer, receipt, round: state.round, actor_id: id };
    });
  },
  skill(env) {
    if (!env.opts.name) throw new UsageError('skill needs --name <skill id>');
    if (!existsSync(loopPath(env.rootDir, env.session))) return { ...readSkill(skillsRootOf(env), env.opts.name, undefined), receipt: false, round: null };
    const id = requireActor(env);
    return mutate(env, state => {
      const loaded = readSkill(skillsRootOf(env, state), env.opts.name, state.wiki_arch);
      recordSkill(state, id, loaded);
      const role = id === state.root_id ? 'root' : state.verifier_ids.includes(id) ? 'verifier' : 'optimizer';
      return { ...loaded, receipt: true, round: state.round, actor_id: id, still_required: skillNeeds(state, id, role) };
    });
  },
  profile: env => optimizerAction(env, 'profile'),
  analyze: env => optimizerAction(env, 'analyze'),
  handoff: env => optimizerAction(env, 'handoff'),
  evidence(env) {
    const data = readData(env);
    const id = requireActor(env);
    return mutate(env, state => {
      if (id === state.root_id || isOptimizerAuthor(state, id) || (state.author_ids ?? []).includes(id)) throw new Error('Implementation does not certify itself: controllers/optimizers/workers cannot submit independent evidence');
      const v = state.verifier;
      if (!v || v.session_id !== id || v.round !== state.round || v.phase !== state.phase) throw new Error('Evidence must come from this round\'s registered independent verifier (register-verifier), never another or an older-round agent');
      if (terminal(v.status)) throw new Error(`Verifier ${id} already ended (${v.status}); a missing verdict needs a driver repair, not a late write`);
      if (env.opts.model) { const r = parseRoute(env.opts.model); if (r.provider !== v.provider || r.model !== v.model) throw new Error('Live verifier route differs from the model accepted at register-verifier'); }
      const problem = verifierRouteProblem(state, v);
      if (problem) throw new Error(problem);
      const frozen = v.candidates.find(c => c.id === data.kernel?.id);
      if (!frozen || frozen.kernel.commit !== data.kernel.commit || frozen.kernel.code_object_sha256 !== data.kernel.code_object_sha256) throw new Error('Evidence must name this verifier\'s exact frozen binary/commit');
      return handleLoopAction(state, 'record_evidence', data, id, env.rootDir);
    });
  },
  settle(env) {
    return mutate(env, state => {
      requireRoot(env, state, 'settle');
      const noRoute = Boolean(state.analysis?.no_implementable_route) && !state.verifier;
      if (noRoute && !terminal(state.optimizer?.status)) throw new Error('Wait for the round optimizer to finish (finish-actor) before settling its no-implementable-route round');
      if (!state.verifier && !noRoute) throw new Error(`No registered verifier in this round; settle follows independent verification (next: ${nextAction(state)})`);
      if (!noRoute && !terminal(state.verifier.status)) throw new Error('Wait for the verifier to finish (finish-actor) before settling');
      const rejected = noRoute ? [] : dropInadmissible(state);
      const outcome = settleLoop(state);
      state.driver ??= { mode: 'cli', repairs: {} };
      state.driver.status = state.status === 'RUNNING' ? 'next-round' : 'stopped';
      state.verifier = null; state.driver.repairs = {};
      return { ...outcome, rejected_evidence: rejected, next: drive(state, env) };
    });
  },
  stop(env) {
    return mutate(env, state => {
      requireRoot(env, state, 'stop');
      if (!STOP_REASONS.includes(env.opts.reason)) throw new UsageError(`--reason must be ${STOP_REASONS.join('|')}`);
      stopLoop(state, env.opts.reason, env.opts.detail);
      state.stop.approval_at_stop = approvalOf(state);
      return { status: state.status, stage: state.stage, stop: state.stop, next: ended(state) };
    });
  },
  resume(env) {
    return mutate(env, state => {
      requireRoot(env, state, 'resume');
      const approval = env.opts.approval?.trim() || undefined;
      if ((Date.now() - state.started_at) / 1000 >= state.max_wall_seconds || state.status === 'BUDGET_EXHAUSTED') throw new Error('Approved budget is exhausted; resume does not reset it');
      const ordinary = ['optimizer_model_unavailable', 'optimizer-model-confirmation-required', 'verification-start-failed', 'verification-model-unavailable', 'runtime-goal-conflict', 'automatic-driver-error'].includes(state.stop?.code) || state.stop?.reason === 'human_pause';
      const renewed = env.opts['resolved-stop-code'] === state.stop?.code && Boolean(approval) && approval !== (state.stop?.approval_at_stop ?? state.models_approval ?? state.approval);
      if (state.status === 'PAUSED' && !ordinary && !renewed) throw new Error('Resolve the permission/safety boundary, obtain renewed human G0/G1, and name resolved_stop_code; resume alone is not hardware authority');
      if (state.status !== 'PAUSED') return { resumed: false, status: conciseStatus(state), next: drive(state, env) };
      state.driver ??= { mode: 'cli', repairs: {} }; state.driver.status = 'resuming';
      if (renewed) state.latest_approval = approval;
      if (state.stop?.code === 'verification-start-failed' && state.verifier) {
        state.verifier_ids = state.verifier_ids.filter(v => v !== state.verifier.session_id);
        state.verifier = null;
      }
      if (renewed && state.stop?.code === 'bootstrap-baseline-failed' && state.bootstrap) {
        state.bootstrap.attempts = 0; state.optimizer = null; state.verifier = null; state.evidence = {}; state.participants = {}; state.author_model_routes = [];
      }
      const resolvedStop = state.stop;
      state.stop = undefined;
      state.status = 'RUNNING'; state.stage = state.analysis ? 'IMPLEMENT_VERIFY' : 'PROFILE';
      if (state.verifier?.status === 'starting') state.verifier.status = 'failed';
      return { resumed: true, renewed_approval: renewed, resolved_stop: resolvedStop, status: conciseStatus(state), next: drive(state, env) };
    });
  },
  progress(env) {
    return withLock(env, () => {
      const state = requireState(env);
      const out = syncRoundProgress(env.rootDir, state, loadRegistry(env.rootDir), { git: false });
      const read = readRoundProgress(env.rootDir, state.root_id);
      return { paths: progressPaths(env.rootDir, state.root_id), sync: out, round_index: read?.round_index ?? [], current: read?.current ?? null };
    });
  },
  brief(env) {
    const state = requireState(env);
    const role = env.opts.role;
    if (role === 'optimizer') return { role, round: state.round, brief: optimizerHandoff(state, env.rootDir), ...(state.optimizer ? { cli_usage: cliUsage(env, state.optimizer.session_id, state) } : {}) };
    if (role === 'verifier') {
      const candidates = state.verifier?.candidates ?? frozenCandidates(state, loadRegistry(env.rootDir), env.rootDir).frozen;
      return { role, round: state.round, candidates, brief: verifierBrief(state, candidates, env.rootDir), ...(state.verifier ? { cli_usage: cliUsage(env, state.verifier.session_id, state) } : {}) };
    }
    throw new UsageError('brief needs --role optimizer|verifier');
  },
  check(env) { return audit(env); },
  gate(env) {
    const tool = env.opts.tool;
    if (!tool) throw new UsageError('gate needs --tool <name> (write, edit, read, grep, bash, web_search, ...)');
    const args = readData(env, 'data', false) ?? { ...(env.opts.path !== undefined ? { file_path: env.opts.path } : {}) };
    const id = requireActor(env);
    const cwd = env.opts.cwd ? resolve(env.opts.cwd) : process.cwd();
    if (isQuestionTool(tool)) {
      // A human question is a checkpoint matter. Before init (intake) and outside RUNNING (MET -> G5/G7, PAUSED,
      // BUDGET_EXHAUSTED) it is allowed; while RUNNING it is refused with the policy and recorded for the audit.
      if (!existsSync(loopPath(env.rootDir, env.session))) return { allow: true, role: null, tool: 'ask_user_question', note: 'No fixed loop yet: intake (G0/G1) is a human checkpoint.' };
      return mutate(env, state => {
        const role = participantRole(state, id, state.root_id);
        if (state.status !== 'RUNNING') return { allow: true, role, tool: 'ask_user_question', note: `Loop is ${state.status}/${state.stage}: report the checkpoint (${nextAction(state)}).` };
        const reason = roundDenial(state, id, role, 'ask_user_question', args, cwd);
        state.question_attempts = [...(state.question_attempts ?? []), { actor: id, role, round: state.round, ts: new Date().toISOString(), tool }].slice(-50);
        state.question_attempts_total = (state.question_attempts_total ?? 0) + 1;
        return { allow: false, reason, role, tool: 'ask_user_question', question_attempts: state.question_attempts_total, audit_only: true };
      });
    }
    return mutate(env, state => {
      const role = participantRole(state, id, state.root_id);
      // Hidden gate set: only a registered verifier may touch it. Host-agnostic text match over every argument value
      // (file tools and shell commands alike); a heuristic like the DSH guard, not an OS sandbox.
      const sealedSeg = String(env.opts['sealed-segment'] ?? 'records/sealed').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
      if (role !== 'verifier' && sealedSeg && JSON.stringify(args ?? {}).replace(/\\\\/g, '/').replace(/\\/g, '/').toLowerCase().includes(sealedSeg)) {
        return { allow: false, reason: `Sealed: "${sealedSeg}" holds the hidden gate set and sealed evidence. Only the independent verifier may read or change it; ask for a PASS/FAIL verdict with case ids and a public reproducer instead.`, role, tool };
      }
      const registry = loadRegistry(env.rootDir);
      const worker = Object.values(registry.branches ?? {}).find(b => b.workerId !== undefined && String(b.workerId) === id);
      const reason = roundDenial(state, id, role, tool, args, cwd, worker?.round, [join(env.rootDir, 'records'), ...(worker?.records ? [worker.records] : [])]);
      if (reason) return { allow: false, reason, role, tool };
      if (role !== 'verifier' && referenceSourceLookup(state, tool, args, cwd)) state.reference_reads = (state.reference_reads ?? 0) + 1;
      let author = false;
      if (['write', 'edit'].includes(tool)) {
        const target = resolve(cwd, args?.file_path ?? '').replace(/\\/g, '/');
        if (/\/records\/single-loop\//.test(target)) return { allow: false, reason: 'Round state and receipts are loop-owned; use loop-cli, never forge or rewrite the goal ledger.', role, tool };
        if (!/(?:^|\/)records\//.test(target)) {
          if (role === 'verifier') return { allow: false, reason: 'The independent verifier cannot author candidate code; write public evidence under records only.', role, tool };
          state.author_ids = [...new Set([...(state.author_ids ?? []), id])];
          const route = env.opts.model ? parseRoute(env.opts.model) : (isCurrentOptimizer(state, id) ? { provider: state.optimizer.provider, model: state.optimizer.model } : undefined);
          if (route) state.author_model_routes = [...(state.author_model_routes ?? []), route].slice(-64);
          author = true;
        }
      }
      return { allow: true, role, tool, recorded_author: author };
    });
  },
};
function optimizerAction(env, action) {
  const data = readData(env);
  const id = requireActor(env);
  return mutate(env, state => {
    if (!isCurrentOptimizer(state, id)) {
      if (id === state.root_id && rotationEnabled(state)) throw new Error('Root is a lightweight controller; the assigned fresh optimizer does the actual optimization');
      throw new Error(`Only the assigned current-round optimizer may ${action} (assign-optimizer); ${id} is the ${participantRole(state, id, state.root_id)}`);
    }
    if (action === 'profile') {
      if (String(data.path ?? '').replace(/\\/g, '/').toLowerCase().includes('records/sealed')) throw new Error('Sealed: profile cannot read the hidden gate set on behalf of its author');
      const missing = skillNeeds(state, id, 'optimizer');
      if (missing.length) throw new Error(`Profile/analysis methods are not loaded: ${missing.join('; ')}. Load them first, then plan counters with kernel-wiki/mi355-profiling and bind a rocprof-report analysis_path.`);
    }
    if (action === 'handoff') {
      // The same engine validator as the DSH mi_loop handoff (stage, dropped ids, codegen with hashed ISA artifact).
      state.optimizer.handoff = validateHandoff(state, data, { rootDir: env.rootDir, cwd: process.cwd() });
      return { handed_off: true, next_action: 'Finish your turn after all owned jobs settle; the host reports finish-actor, then verifies and rotates the next optimizer.' };
    }
    return handleLoopAction(state, action, data, id, env.rootDir);
  });
}

// ------------------------------------------------------------------ read-only audit
function audit(env) {
  const violations = [], add = (code, detail, extra = {}) => violations.push({ code, detail, ...extra });
  const notes = [], info = {};
  const file = loopPath(env.rootDir, env.session);
  const result = () => ({ ok: violations.length === 0, state_file: file, violations, notes, ...info,
    not_checkable: ['whether code/timing claims made outside loop-cli are true', 'actor identities (self-declared, no host attestation)', 'writes not reported through gate'] });
  if (!existsSync(file)) { add('state-missing', `No state at ${file}`); return result(); }
  let state;
  try { JSON.parse(readFileSync(file, 'utf8')); } catch (e) { add('state-corrupt', `state.json is not JSON: ${e.message}`); return result(); }
  try { state = loadLoop(env.rootDir, env.session); } catch (e) { add('state-invalid', String(e.message ?? e)); return result(); }
  if (existsSync(`${file}.tmp`)) add('state-tmp-leftover', `${file}.tmp exists: an interrupted write; state.json itself is the last complete save`);
  if (existsSync(`${file}.lock`)) { try { if (Date.now() - statSync(`${file}.lock`).mtimeMs > 120000) add('stale-lock', `${file}.lock is older than 120s`); } catch { /* released */ } }
  const STAGES = { RUNNING: ['PROFILE', 'WIKI_ANALYSIS', 'IMPLEMENT_VERIFY'], MET: ['REVIEW'], PAUSED: ['STOP'], BUDGET_EXHAUSTED: ['STOP'] };
  if (!Number.isSafeInteger(state.revision) || state.revision < 1) add('revision-invalid', `revision ${state.revision}`);
  if (!STAGES[state.status]) add('status-invalid', `status ${state.status}`);
  else if (!STAGES[state.status].includes(state.stage)) add('stage-inconsistent', `${state.status} with stage ${state.stage}`);
  for (const key of ['history', 'optimizer_history', 'verifier_ids']) if (!Array.isArray(state[key])) add('field-invalid', `${key} must be an array`);
  if (!state.evidence || typeof state.evidence !== 'object') add('field-invalid', 'evidence must be an object');
  if (violations.length) return result();
  // Human-involvement audit: counts only (informational, never a violation).
  info.decisions_count = countDecisions(env.rootDir, state.root_id);
  info.question_attempts = state.question_attempts_total ?? (state.question_attempts ?? []).length;
  if (info.question_attempts) {
    const last = (state.question_attempts ?? []).slice(-5).map(q => `${q.actor}@r${q.round} ${q.tool}`).join(', ');
    notes.push({ code: 'question-attempts', detail: `${info.question_attempts} human question(s) were attempted and refused while RUNNING (last: ${last}); review whether a checkpoint was missed or the protocol answer should be logged with decision. Decisions logged: ${info.decisions_count} (${decisionsPath(env.rootDir, state.root_id)}).` });
  }
  const boot = state.bootstrap;
  if (boot?.status === 'BUILD' && state.round !== 0) add('bootstrap-round-inconsistent', `bootstrap BUILD at round ${state.round}`);
  if (!rotationEnabled(state)) add('model-table-missing', 'fewer than two confirmed optimizer_models');
  // Budgets.
  if (state.round > state.max_rounds) add('round-budget-exceeded', `round ${state.round} > max_rounds ${state.max_rounds}`);
  const ordinaryRounds = new Set(state.history.filter(h => !h.bootstrap).map(h => `${h.phase}:${h.round}`));
  if (ordinaryRounds.size > state.max_rounds) add('round-budget-exceeded', `${ordinaryRounds.size} settled rounds > max_rounds ${state.max_rounds}`);
  if (state.status === 'RUNNING' && (Date.now() - state.started_at) / 1000 >= state.max_wall_seconds) add('wall-budget-expired', `RUNNING ${Math.round((Date.now() - state.started_at) / 1000)}s after start; max_wall_seconds ${state.max_wall_seconds} (next will stop it)`);
  if (boot && boot.attempts > boot.max_attempts) add('bootstrap-attempts-exceeded', `${boot.attempts} > ${boot.max_attempts}`);
  // Bootstrap/profile requirements.
  const established = state.history.some(h => h.bootstrap && h.outcome === 'baseline-established');
  if (boot && boot.status === 'DONE' && !established) add('bootstrap-skipped', 'bootstrap is DONE without a baseline-established round 0 entry');
  if (boot && !established && (state.history.some(h => !h.bootstrap) || state.round > 0)) add('bootstrap-skipped', 'optimization rounds exist before a functional baseline was established');
  for (const h of state.history) {
    if (h.bootstrap || h.outcome === 'protocol-incomplete') continue;
    if (!h.profile) add('profile-skipped', 'settled round has no bound profile', { phase: h.phase, round: h.round });
    else if (state.skill_requirements && h.profile.status === 'observed' && !h.profile.analysis) add('profile-analysis-missing', 'observed profile without rocprof-report analysis artifact', { phase: h.phase, round: h.round });
    if (!h.analysis || (h.analysis.proposals?.length && (h.analysis.profile_directions ?? []).length !== 2)) add('analysis-skipped', 'settled round lacks a wiki analysis with two profile directions', { phase: h.phase, round: h.round });
    if (estimatePolicy(state) === 'required') {
      const unestimated = (h.analysis?.proposals ?? []).filter(p => !p.estimate && !p.estimate_unavailable).map(p => p.id);
      if (unestimated.length) add('estimate-missing', `proposals without estimate/estimate_unavailable: ${unestimated.join(', ')}`, { phase: h.phase, round: h.round });
      const unfair = (h.evidence ?? []).filter(e => e.measurement === 'VALID' && (!e.fair_comparison || !e.bound_check)).map(e => e.kernel?.id);
      if (unfair.length) add('fair-comparison-missing', `VALID evidence without fair_comparison/bound_check: ${unfair.join(', ')}`, { phase: h.phase, round: h.round });
    }
  }
  if (state.status === 'RUNNING' && boot?.status !== 'BUILD') {
    if (['WIKI_ANALYSIS', 'IMPLEMENT_VERIFY'].includes(state.stage) && !state.profile) add('profile-skipped', `stage ${state.stage} without a bound profile`, { round: state.round });
    if (state.stage === 'IMPLEMENT_VERIFY' && !state.analysis) add('analysis-skipped', 'IMPLEMENT_VERIFY without analysis', { round: state.round });
  }
  // Model identity separation.
  const ordered = state.optimizer_history;
  for (let i = 1; i < ordered.length; i++) {
    const a = ordered[i - 1], b = ordered[i];
    if (a.phase === b.phase && a.round !== b.round && modelKey(a.model_identity) === modelKey(b.model_identity)) add('optimizer-model-repeated', `consecutive rounds ${a.round} and ${b.round} used the same optimizer model ${b.model_identity}`, { phase: b.phase, round: b.round });
    if (a.phase === b.phase && a.round === 0 && b.round === 0 && boot && modelKey(a.model_identity) === modelKey(b.model_identity)) add('optimizer-model-repeated', `bootstrap retry reused model ${b.model_identity}`, { phase: b.phase, round: 0 });
  }
  const verifierRows = [...(state.verifier_history ?? [])];
  if (state.verifier && !verifierRows.some(v => v.session_id === state.verifier.session_id)) verifierRows.push({ ...state.verifier, optimizer_session_id: state.optimizer?.session_id, optimizer_model_identity: state.optimizer?.model_identity, optimizer_model: state.optimizer?.model });
  for (const v of verifierRows) {
    const opt = ordered.find(o => o.session_id === v.optimizer_session_id) ?? { model_identity: v.optimizer_model_identity, model: v.optimizer_model };
    if ((opt.model_identity && modelKey(opt.model_identity) === modelKey(v.model_identity)) || (opt.model && modelKey(opt.model) === modelKey(v.model))) add('verifier-optimizer-model-overlap', `verifier ${v.session_id} used the round optimizer's model ${v.model_identity ?? v.model}`, { phase: v.phase, round: v.round });
    if (isOptimizerAuthor(state, v.session_id) || (state.author_ids ?? []).includes(v.session_id) || v.session_id === state.root_id) add('verifier-is-author', `verifier ${v.session_id} is the root or an author`, { phase: v.phase, round: v.round });
  }
  // Evidence authorship.
  const checkEvidence = (e, where) => {
    if (e.actor_id === state.root_id || isOptimizerAuthor(state, e.actor_id) || (state.author_ids ?? []).includes(e.actor_id)) add('evidence-from-author', `${e.kernel?.id} evidence by ${e.actor_id}`, where);
    if (!state.verifier_ids.includes(e.actor_id)) add('evidence-unregistered-actor', `${e.kernel?.id} evidence by unregistered ${e.actor_id}`, where);
    const registered = verifierRows.filter(v => v.phase === where.phase && v.round === where.round);
    if (registered.length && !registered.some(v => v.session_id === e.actor_id)) add('evidence-not-registered-verifier', `${e.kernel?.id} evidence by ${e.actor_id}, not this round's registered verifier`, where);
  };
  for (const h of state.history) for (const e of h.evidence ?? []) checkEvidence(e, { phase: h.phase, round: h.round });
  for (const [id, e] of Object.entries(state.evidence)) {
    if (e.kernel?.id !== id) add('evidence-key-mismatch', `evidence key ${id} names kernel ${e.kernel?.id}`);
    if (e.round !== state.round) add('evidence-stale-round', `${id} evidence from round ${e.round} in round ${state.round}`);
    checkEvidence(e, { phase: state.phase, round: state.round });
    if (state.verifier && e.actor_id !== state.verifier.session_id) add('evidence-not-registered-verifier', `${id} evidence by ${e.actor_id}; registered verifier is ${state.verifier.session_id}`, { phase: state.phase, round: state.round });
  }
  // Receipts of the current round's actors.
  const opt = state.optimizer?.round === state.round && state.optimizer.phase === state.phase ? state.optimizer : null;
  if (opt && state.stage === 'IMPLEMENT_VERIFY' && (opt.handoff || terminal(opt.status))) {
    const needs = receiptNeeds(state, opt.session_id, 'optimizer');
    if (needs.length) add('optimizer-receipts-missing', `${opt.session_id}: ${needs.join('; ')}`, { round: state.round });
  }
  if (opt && state.stage !== 'PROFILE' && boot?.status !== 'BUILD') {
    const needs = skillNeeds(state, opt.session_id, 'optimizer');
    if (needs.length) add('optimizer-skills-missing', `${opt.session_id}: ${needs.join('; ')}`, { round: state.round });
  }
  for (const actor of new Set([...Object.values(state.evidence).map(e => e.actor_id), ...(state.verifier && terminal(state.verifier.status) ? [state.verifier.session_id] : [])])) {
    const needs = receiptNeeds(state, actor, 'verifier');
    if (needs.length) add('verifier-receipts-missing', `${actor}: ${needs.join('; ')}`, { round: state.round });
  }
  // Bound artifacts must still be the recorded bytes.
  const artifacts = [];
  const collect = (a, label) => { if (a?.path && a?.sha256) artifacts.push({ ...a, label }); };
  collect(state.profile, 'current profile'); collect(state.profile?.analysis, 'current profile analysis');
  for (const h of state.history) { collect(h.profile, `round ${h.round} profile`); for (const e of h.evidence ?? []) { collect(e.proof, `round ${h.round} ${e.kernel?.id} proof`); collect(e.measurement_log, `round ${h.round} ${e.kernel?.id} measurement_log`); collect(e.profile, `round ${h.round} ${e.kernel?.id} profile`); } }
  for (const e of Object.values(state.evidence)) { collect(e.proof, `${e.kernel?.id} proof`); collect(e.measurement_log, `${e.kernel?.id} measurement_log`); collect(e.profile, `${e.kernel?.id} profile`); }
  // Estimate basis artifacts and codegen ISA dumps are hashed like every other artifact.
  const analyses = [...state.history.map(h => [h.round, h.analysis]), [state.round, state.analysis]];
  for (const [round, a] of analyses) for (const p of [...(a?.proposals ?? []), ...(a?.profile_directions ?? [])]) for (const x of p.estimate?.bound_refs?.artifacts ?? []) collect(x, `round ${round} ${p.id} estimate bound_basis`);
  const handoffs = [...state.history.map(h => [h.round, h.optimizer?.handoff]), [state.round, state.optimizer?.handoff]];
  for (const [round, ho] of handoffs) for (const c of ho?.candidates ?? []) collect(c.codegen?.isa_artifact, `round ${round} ${c.id ?? c.kernel?.id} isa_artifact`);
  for (const a of artifacts) {
    if (!existsSync(a.path)) add('artifact-missing', `${a.label}: ${a.path}`);
    else if (sha(readFileSync(a.path)) !== a.sha256) add('artifact-changed', `${a.label}: ${a.path} no longer has the recorded sha256`);
  }
  return result();
}

// ------------------------------------------------------------------ main
const HELP = [
  'loop-cli: drive the fixed single-loop engine from any agent host (Claude Code, Codex, shell). One JSON object on stdout; errors are {"error"} with exit 1.',
  `IDENTITY: ${ATTESTATION}`,
  'Global flags: --root <task root, default cwd> --session <root id, default local> --actor <id, default $MI_LOOP_ACTOR> --wiki-root <dir> --skills-root <dir> --data <json file | - for stdin> --repair-limit <n, default 2>',
  'State: <root>/records/single-loop/<session>/state.json (same file and progress records as the DSH plugin). Mutations hold <state>.lock and save atomically.',
  'Root (driver) commands run as the session id: leave --actor/MI_LOOP_ACTOR unset or equal to --session.',
  '  init --config cfg.json --approval "<human G0/G1 text>"   create the loop (>=2 optimizer_models; bootstrap or functional_kernel)',
  '  next                                                  driver step: start_optimizer|wait_optimizer|start_verifier|wait_verifier|settle|repair_optimizer|repair_verifier|done|stopped',
  '  assign-optimizer --actor <new agent id> [--model p/m]   reserve the round optimizer; returns its brief',
  '  finish-actor --actor <id> --status finished|failed|interrupted',
  '  register-verifier --actor <new agent id> --model p/m    fresh non-author verifier on a different confirmed model; returns its brief',
  '  settle | stop --reason permission|safety|budget|human_pause --detail text | resume [--resolved-stop-code c] [--approval text]',
  'Actor commands (--actor = caller):',
  '  wiki --purpose analysis|reference|implementation|measurement --mode search|get_page|bottleneck [--query q] [--page-id id] [--arch a] [--limit n]',
  '  skill --name <skill>        profile|analyze|handoff --data f (current optimizer only)        evidence --data f (registered verifier only)',
  '  analyze/handoff/evidence validate through the same engine functions as the DSH mi_loop actions. init config estimate_policy: "required" (default for a new loop) | "optional" (legacy; a state without the field behaves as optional).',
  ...DATA_SHAPE_EXAMPLES.map(s => `    ${s}`),
  '  gate --tool write|edit|bash|read|web_search|ask_user_question|AskUserQuestion [--path p | --data args.json] [--model p/m] [--cwd dir]   pre-tool check (roundDenial); records code authorship; a question while RUNNING is refused and recorded',
  '  decision --topic T --chosen C [--options "a|b|c"] [--why W]   root or any registered actor: append an autonomous decision to <state dir>/decisions.jsonl',
  `HUMAN POLICY (all actors): ${HUMAN_POLICY}`,
  'Read-only: status [--role r] | brief --role optimizer|verifier | check | progress (writes progress projection only)',
];
export function main(argv = process.argv.slice(2)) {
  let out, code = 0;
  try {
    const { command, extra, opts } = parseArgs(argv);
    if (opts.help || !command || command === 'help') out = { help: HELP, commands: Object.keys(commands), attestation: ATTESTATION };
    else {
      if (extra.length) throw new UsageError(`Unexpected argument ${extra[0]}`);
      const fn = commands[command];
      if (!fn) throw new UsageError(`Unknown command ${command}; see --help`);
      out = fn(environment(opts));
    }
  } catch (error) { out = { error: String(error?.message ?? error) }; code = 1; }
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  process.exitCode = code;
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(CLI)) main();
