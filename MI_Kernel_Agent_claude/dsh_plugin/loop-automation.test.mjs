// CPU-only tests for the host-driven single-loop automation (loop-automation.mjs).
//
// Everything that would touch a model, an API, a GPU or git is an in-memory fake:
//   - GoalService: a fake that follows the DSH goal domain shape (get/create/resume/
//     pause/disarm/complete; GoalView fields id/revision/objective/phase/maxGoalRounds/
//     roundsStarted/activation; resume bumps revision, refuses an armed-active or
//     round-exhausted goal; create refuses a non-complete current goal).
//   - optimizerRuntime: a mock that follows createOptimizerRuntime's contract
//     (reserve state.optimizer 'starting' BEFORE materialization, then 'running';
//     finish -> 'finished'/'failed'; refuses a duplicate optimizer per round).
//   - subagents: getProvider/startActivation/sendMessage/waitForChildren fakes whose
//     activation results are deferred promises the test settles explicitly.
//   - jobs: a fake list(owner) service.
// Control state, branch registry, synthetic evidence files and progress projection
// are REAL files in a per-test temp directory. Every latency below is an explicit
// synthetic fixture value, never a measurement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createLoopAutomation, directResumeText, frozenCandidates } from './loop-automation.mjs';
import { initLoop, loadLoop, saveLoop, enforceWallCap, recordWiki, recordEvidence } from './round-loop.mjs';
import { withCodegen, withFair } from './estimate-fixtures.mjs';
import { saveRegistry } from './branches.mjs';
import { normalizeOptimizerModels, nextOptimizerModels, rotationEnabled } from './optimizer-rotation.mjs';
import { progressPaths } from './round-progress.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const ROUTE_A = { provider: 'prov-a', model: 'model-a', model_identity: 'Model A', resolved_name: 'Model A' };
const ROUTE_B = { provider: 'prov-b', model: 'model-b', model_identity: 'Model B', resolved_name: 'Model B', reasoning_effort: 'high' };
const C1 = { id: 'cand1', kernel: { id: 'cand1', commit: 'c1', code_object_sha256: 'h1' } };
const C2 = { id: 'cand2', kernel: { id: 'cand2', commit: 'c2', code_object_sha256: 'h2' } };
const OBJECTIVE = 'Reduce synthetic kernel latency to <= 50 ns on bucket b1 (test fixture)';

function baseConfig(over = {}) {
  return {
    objective: OBJECTIVE, target_gfx: 'gfx950', spec_revision: 'spec-r1', golden_revision: 'golden-r1',
    targets: [{ bucket: 'b1', baseline_ns: 100, max_ns: 50 }], max_rounds: 3, max_wall_seconds: 3600,
    functional_kernel: { id: 'base', commit: 'c0', code_object_sha256: 'h0' },
    optimizer_models: [ROUTE_A, ROUTE_B], max_goal_rounds: 6, ...over,
  };
}
const budgetsOf = s => ({ objective: s.objective, max_rounds: s.max_rounds, max_wall_seconds: s.max_wall_seconds, started_at: s.started_at,
  targets: s.targets, spec_revision: s.spec_revision, golden_revision: s.golden_revision, max_goal_rounds: s.max_goal_rounds,
  native_baseline: s.native_baseline, optimizer_models: s.optimizer_models });

// ------------------------------------------------------------------ fake GoalService
function fakeGoals() {
  const store = new Map(); const calls = []; let seq = 0;
  const view = g => (g ? { ...g } : undefined);
  const err = (msg, code) => Object.assign(new Error(msg), { code });
  const expect = (agent, ref) => {
    const g = store.get(agent);
    if (!g) throw err('no current goal', 'GOAL_NOT_FOUND');
    if (ref?.id !== g.id || ref?.revision !== g.revision) throw err(`stale goal ref ${ref?.id}@${ref?.revision}`, 'GOAL_STALE_REVISION');
    return g;
  };
  const touch = g => { g.revision += 1; g.updatedAt = Date.now(); };
  return {
    calls, store,
    /** Test helper: seed an existing goal exactly as the DSH domain would hold it. */
    seed(agent, fields) {
      const now = Date.now();
      const g = { id: `goal-seeded-${++seq}`, revision: 1, objective: OBJECTIVE, phase: 'active', maxGoalRounds: 6, roundsStarted: 0, createdAt: now, updatedAt: now, activation: 'armed', ...fields };
      store.set(agent, g); return g;
    },
    get(agent) { calls.push({ op: 'get' }); return view(store.get(agent)); },
    create(agent, request) {
      calls.push({ op: 'create', request: { ...request } });
      const cur = store.get(agent);
      if (cur && cur.phase !== 'complete') throw err(`goal "${cur.id}" already exists with phase "${cur.phase}"`, 'GOAL_ALREADY_EXISTS');
      const now = Date.now();
      const g = { id: `goal-${++seq}`, revision: 1, objective: request.objective, phase: 'active', maxGoalRounds: request.maxGoalRounds ?? 10,
        roundsStarted: 0, createdAt: now, updatedAt: now, activation: 'armed' };
      store.set(agent, g); return view(g);
    },
    resume(agent, ref) {
      calls.push({ op: 'resume', ref: { ...ref } });
      const g = expect(agent, ref);
      if (!['active', 'paused', 'blocked'].includes(g.phase)) throw err(`cannot resume ${g.phase}`, 'GOAL_INVALID_TRANSITION');
      if (g.phase === 'active' && g.activation === 'armed') throw err('already active and armed', 'GOAL_INVALID_TRANSITION');
      if (g.roundsStarted >= g.maxGoalRounds) throw err('exhausted goal rounds', 'GOAL_INVALID_TRANSITION');
      g.phase = 'active'; g.activation = 'armed'; touch(g); return view(g);
    },
    pause(agent, ref) {
      calls.push({ op: 'pause', ref: { ...ref } });
      const g = expect(agent, ref);
      if (g.phase !== 'active') throw err('only active goals pause', 'GOAL_INVALID_TRANSITION');
      g.phase = 'paused'; g.activation = 'disarmed'; touch(g); return view(g);
    },
    complete(agent, ref) {
      calls.push({ op: 'complete', ref: { ...ref } });
      const g = expect(agent, ref); g.phase = 'complete'; g.activation = 'disarmed'; touch(g); return view(g);
    },
    disarm(agent) {
      calls.push({ op: 'disarm' });
      const g = store.get(agent); if (!g) return undefined;
      g.activation = 'disarmed'; return view(g); // process-local: no revision/phase change
    },
  };
}

// ------------------------------------------------------------------ fake subagents
function fakeSubagents(env) {
  const calls = { provider: [], start: [], send: [], wait: [], interrupt: [] };
  const activations = new Map(); const known = new Set();
  const svc = {
    calls, activations, known,
    backend: { inheritsParentContext: false, capabilities: { agentOptions: true } },
    failStart: 0,
    getProvider(name) { calls.provider.push(name); return svc.backend; },
    async startActivation(spec) {
      const snapshot = env.readState(env.root);
      calls.start.push({ spec, reservedVerifier: snapshot?.verifier ? structuredClone(snapshot.verifier) : null,
        verifierIdsAtStart: [...(snapshot?.verifier_ids ?? [])] });
      await Promise.resolve();
      if (svc.failStart > 0) { svc.failStart -= 1; throw new Error('synthetic startActivation failure'); }
      known.add(spec.childId);
      const d = deferred();
      const act = { childId: spec.childId, result: d.promise, settle: d.resolve, fail: d.reject, disposed: false, spec };
      act.dispose = async () => { act.disposed = true; };
      activations.set(spec.childId, act);
      return act;
    },
    async sendMessage(sender, targetId, content, options) {
      calls.send.push({ sender, targetId, content, options });
      if (!known.has(targetId)) throw new Error(`synthetic: target ${targetId} is not a materialized child`);
      return `msg-${calls.send.length}`;
    },
    waitForChildren(parent) { const d = deferred(); calls.wait.push({ parent, ...d }); return d.promise; },
    interrupt(targetSessionId, authority) { calls.interrupt.push({ targetSessionId, authority }); },
  };
  return svc;
}

// ------------------------------------------------------------------ fake jobs
function fakeJobs() {
  const calls = [];
  return { calls, jobs: [], list(owner) { calls.push(owner); return this.jobs.map(j => ({ ...j })); } }; // superset on purpose: driver must filter
}

// ------------------------------------------------------------------ mock optimizer runtime (createOptimizerRuntime contract)
function mockOptimizerRuntime(env) {
  const calls = { start: [], resolve: [] };
  const rt = {
    calls, sessions: [], unavailable: new Set(), gate: null,
    async resolveModels(root, rows, signal, minimum = 2) {
      calls.resolve.push({ root, rows: structuredClone(rows), minimum, signalAborted: signal?.aborted ?? null });
      if (rt.gate) await rt.gate.promise;
      for (const r of rows) if (rt.unavailable.has(r.model)) throw new Error(`synthetic: route ${r.provider}/${r.model} unavailable`);
      return normalizeOptimizerModels(rows, minimum);
    },
    async start(root, signal) {
      const state = env.readState(root);
      calls.start.push({ round: state.round, stage: state.stage, status: state.status, signalAborted: signal?.aborted ?? null });
      if ((Date.now() - state.started_at) / 1000 >= state.max_wall_seconds) throw new Error('Wall budget expired; model recovery cannot reset it');
      if (!rotationEnabled(state)) throw new Error('Intake optimizer_models confirmation is missing');
      if (state.status === 'PAUSED' && state.stop?.code === 'optimizer_model_unavailable') {
        state.status = 'RUNNING'; state.stage = 'PROFILE'; state.profile = null; state.analysis = null; state.participants = {}; state.evidence = {};
      }
      if (state.status !== 'RUNNING' || state.stage !== 'PROFILE') throw new Error('Start a round optimizer only at PROFILE; settle the completed round first');
      if (state.optimizer?.round === state.round && !['failed', 'interrupted'].includes(state.optimizer.status)) throw new Error('This round already has an optimizer; do not create duplicate planners/writers');
      const choice = nextOptimizerModels(state).find(c => !rt.unavailable.has(c.route.model));
      if (!choice) {
        state.status = 'PAUSED'; state.stage = 'STOP'; state.stop = { reason: 'permission', code: 'optimizer_model_unavailable', detail: 'synthetic' };
        state.revision += 1; env.writeOptimizerState(root, state); return { status: 'PAUSED' };
      }
      const sessionId = `optimizer-${randomUUID()}`;
      const record = { session_id: sessionId, phase: state.phase, round: state.round, index: choice.index, ...choice.route, status: 'starting', started_at: Date.now() };
      state.last_optimizer_index = choice.index; state.last_optimizer_model = choice.route.model_identity;
      state.optimizer = record; state.optimizer_history ??= []; state.optimizer_history.push({ ...record });
      state.revision += 1; env.writeOptimizerState(root, state); // reserve BEFORE materialization
      await Promise.resolve();
      env.subagents.known.add(sessionId); rt.sessions.push(sessionId);
      const fresh = env.readState(root);
      if (fresh.optimizer?.session_id === sessionId) { fresh.optimizer.status = 'running'; fresh.revision += 1; env.writeOptimizerState(root, fresh); }
      return { status: 'started', round: state.round, optimizer: record };
    },
    /** Mirrors activation.result of a real optimizer child. */
    finish(root, sessionId, stopReason = 'completed') {
      const latest = env.readState(root);
      const status = stopReason === 'completed' ? 'finished' : 'failed';
      const row = latest.optimizer_history.find(h => h.session_id === sessionId); if (row) { row.status = status; row.stop_reason = stopReason; }
      if (latest.optimizer?.session_id === sessionId) { latest.optimizer.status = status; latest.optimizer.stop_reason = stopReason; }
      latest.revision += 1; env.writeOptimizerState(root, latest);
    },
    async dispose() {},
  };
  return rt;
}

// ------------------------------------------------------------------ fixture
function setup(t, { config = {}, repairLimit = 2, enabled = true, withGoals = true, withJobs = true, mutateState } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mi-loop-auto-'));
  const root = { id: 'root-lead-1', session: { id: 'root-lead-1' } };
  const state = initLoop(baseConfig(config), root.id, 'MI-G0G1-APPROVED: synthetic-rev');
  mutateState?.(state);
  saveLoop(dir, state);
  const env = { dir, root, warnings: [], llmCalls: [] };
  env.readState = r => { const s = loadLoop(dir, String(r.id)); if (enforceWallCap(s)) saveLoop(dir, s); return s; }; // mirrors index.mjs loopOf
  env.writeRaw = s => saveLoop(dir, s);
  env.writeOptimizerState = (r, s) => { saveLoop(dir, s); env.auto?.request(r, 'optimizer-state'); }; // mirrors index.mjs wiring
  env.goals = fakeGoals();
  env.subagents = fakeSubagents(env);
  env.jobs = fakeJobs();
  const llmTrap = new Proxy({}, { get: (_, k) => (...a) => { env.llmCalls.push({ k, a }); throw new Error('no real model call in CPU-only test'); } });
  env.ctx = {
    get: name => ({ goals: withGoals ? env.goals : undefined, subagents: env.subagents, jobs: withJobs ? env.jobs : undefined, llm: llmTrap })[name],
    agents: { get: () => undefined },
    logger: { warn: m => env.warnings.push(m) },
  };
  env.runtime = mockOptimizerRuntime(env);
  env.auto = createLoopAutomation({ ctx: env.ctx, readState: env.readState, writeState: (r, s) => saveLoop(dir, s), rootDir: () => dir,
    optimizerRuntime: env.runtime, repairLimit, enabled });
  env.state = () => env.readState(root);
  env.goal = () => env.goals.store.get(root);
  env.drain = async (n = 6) => { for (let i = 0; i < n; i++) { await flush(); await env.auto.request(root, 'test-drain'); } await flush(); };
  t.after(async () => { await env.auto.dispose(); rmSync(dir, { recursive: true, force: true }); });
  return env;
}

/** Synthetic optimizer outcome: the round reached IMPLEMENT_VERIFY with an explicit handoff. */
function handOff(env, cands, handoffExtra = {}) {
  const s = env.state();
  s.stage = 'IMPLEMENT_VERIFY';
  s.profile = { path: '<synthetic-profile>', sha256: 'synthetic', status: 'observed', kernel: s.champion };
  s.analysis = { summary: 'synthetic analysis fixture', profile_directions: [],
    proposals: cands.map(c => ({ id: c.id, mechanism: `synthetic mechanism ${c.id}`, expected_effect: 'x', falsifier: 'y', wiki_ids: ['synthetic'] })) };
  s.optimizer.handoff = { candidate_ids: cands.map(c => c.id), summary: 'synthetic handoff',
    candidates: cands.map(c => { const d = { id: c.id, status: c.status ?? 'FROZEN', ...(c.kernel ? { kernel: c.kernel } : {}), ...(c.block_kind ? { block_kind: c.block_kind, summary: c.summary } : {}) }; return d.status === 'FROZEN' ? withCodegen(d) : d; }), ...handoffExtra };
  s.revision += 1; env.writeRaw(s);
}

/** Synthetic independent verdict recorded through the REAL round-loop recordEvidence path. */
function recordVerdict(env, verifierId, cand, latencyNs, { correctness = 'PASS', measurement = 'VALID' } = {}) {
  const s = env.state();
  recordWiki(s, verifierId, 'measurement', { mode: 'get_page', arch: 'mi350', id: 'synthetic-mi350-measurement', sha256: 'synthetic' });
  const file = join(env.dir, 'records', 'synthetic-evidence', `${cand.id}-${randomUUID()}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ synthetic: true, note: 'CPU-only test fixture; NOT a GPU measurement', candidate: cand.kernel }));
  recordEvidence(s, verifierId, withFair({ round: s.round, spec_revision: s.spec_revision, golden_revision: s.golden_revision, kernel: cand.kernel,
    correctness, measurement, mechanism: 'confirmed', ...(measurement === 'VALID' ? { latency_ns: { b1: latencyNs } } : {}),
    evidence_path: file, profile_unavailable: 'synthetic fixture: no profiler in a CPU-only test', note: 'synthetic' }), env.dir);
  env.writeRaw(s);
}

async function initialized(env) {
  const out = await env.auto.initialize(env.root);
  await env.drain();
  return out;
}
async function toVerifier(env, cands = [C1]) {
  await initialized(env);
  const opt = env.state().optimizer;
  handOff(env, cands);
  env.runtime.finish(env.root, opt.session_id);
  await env.drain();
  return { opt, verifier: env.state().verifier };
}

// ================================================================== tests

test('directResumeText accepts only a direct human continue/resume opener', () => {
  for (const ok of ['MI-LOOP-RESUME', '  resume', 'continue please', 'Continue', '继续', '继续优化', '恢复任务。']) assert.equal(directResumeText(ok), true, ok);
  for (const no of ['please continue', 'do not resume', 'resumed earlier', 'MI-LOOP-RESUMED', '', 'status?']) assert.equal(directResumeText(no), false, no);
});

test('initialize creates the runtime goal with the frozen objective/round cap and starts exactly one optimizer', async t => {
  const env = setup(t);
  const before = budgetsOf(env.state());
  const out = await initialized(env);
  const creates = env.goals.calls.filter(c => c.op === 'create');
  assert.deepEqual(creates, [{ op: 'create', request: { objective: OBJECTIVE, maxGoalRounds: 6 } }]);
  const goal = env.goal();
  assert.deepEqual(out.runtime_goal, { id: goal.id, revision: 1, objective: OBJECTIVE, phase: 'active', activation: 'armed', max_goal_rounds: 6 });
  assert.equal(out.first_optimizer.status, 'started');
  assert.equal(env.runtime.calls.start.length, 1);
  const s = env.state();
  assert.equal(s.optimizer.status, 'running');
  assert.equal(s.optimizer.model_identity, 'Model A');
  assert.equal(s.optimizer.round, 1);
  assert.equal(s.driver.status, 'waiting-optimizer');
  assert.deepEqual(s.runtime_goal, out.runtime_goal);
  assert.deepEqual(budgetsOf(s), before, 'objective/budgets are frozen by initialize');
  assert.equal(goal.maxGoalRounds, 6); assert.equal(goal.revision, 1);
  assert.equal(env.subagents.calls.start.length, 0, 'no verifier before a frozen handoff');
  assert.ok(existsSync(progressPaths(env.dir, env.root.id).json), 'progress projection written');
  assert.deepEqual(env.llmCalls, []);
});

test('initialize reuses a matching armed goal and replaces only a completed one', async t => {
  {
    const env = setup(t);
    const seeded = env.goals.seed(env.root, { maxGoalRounds: 9, revision: 3 });
    const out = await initialized(env);
    assert.equal(env.goals.calls.filter(c => c.op === 'create').length, 0, 'matching goal is reused');
    assert.equal(out.runtime_goal.id, seeded.id);
    assert.equal(out.runtime_goal.revision, 3);
    assert.equal(env.goal().maxGoalRounds, 9, 'existing round cap is not rewritten');
    assert.equal(env.runtime.calls.start.length, 1);
  }
  {
    const env = setup(t);
    const old = env.goals.seed(env.root, { phase: 'complete', activation: 'disarmed', objective: 'an older completed objective' });
    const out = await initialized(env);
    assert.equal(env.goals.calls.filter(c => c.op === 'create').length, 1);
    assert.notEqual(out.runtime_goal.id, old.id);
    assert.equal(env.goal().objective, OBJECTIVE);
  }
});

test('initialize refuses a conflicting runtime goal without replacing or disarming it', async t => {
  const env = setup(t);
  env.goals.seed(env.root, { objective: 'a different human goal' });
  await assert.rejects(env.auto.initialize(env.root), /differs from the approved loop objective/);
  await env.drain();
  const s = env.state();
  assert.equal(s.status, 'PAUSED');
  assert.equal(s.stop.code, 'runtime-goal-conflict');
  assert.equal(env.goal().objective, 'a different human goal');
  assert.equal(env.goal().activation, 'armed', 'a goal that is not ours is never disarmed by us');
  assert.equal(env.goals.calls.filter(c => ['create', 'resume', 'disarm'].includes(c.op)).length, 0);
  assert.equal(env.runtime.calls.start.length, 0);
});

test('initialize without a GoalService fails closed (no file-ledger continuation)', async t => {
  const env = setup(t, { withGoals: false });
  await assert.rejects(env.auto.initialize(env.root), /requires DSH GoalService/);
  assert.equal(env.state().status, 'PAUSED');
  assert.equal(env.runtime.calls.start.length, 0);
});

test('initialize does not override a paused goal; a later direct human resume starts the loop', async t => {
  const env = setup(t);
  env.goals.seed(env.root, { phase: 'paused', activation: 'disarmed' });
  await assert.rejects(env.auto.initialize(env.root), /paused\/disarmed; a direct human resume is required/);
  await env.drain();
  assert.equal(env.goals.calls.filter(c => c.op === 'resume').length, 0, 'automation never resumes on its own');
  assert.equal(env.goal().phase, 'paused');
  assert.equal(env.runtime.calls.start.length, 0);
  // Human: "continue" -> automation.resume
  await env.auto.resume(env.root);
  await env.drain();
  assert.equal(env.goal().phase, 'active'); assert.equal(env.goal().activation, 'armed');
  assert.equal(env.runtime.calls.start.length, 1,
    `after the human resume the first optimizer must start (driver.status=${env.state().driver?.status})`);
});

test('beforeStart refuses an absent/paused goal and allows an armed one', async t => {
  const env = setup(t);
  assert.throws(() => env.auto.beforeStart(env.root), /absent, paused or disarmed/);
  await initialized(env);
  assert.doesNotThrow(() => env.auto.beforeStart(env.root));
  const g = env.goal(); env.goals.pause(env.root, { id: g.id, revision: g.revision });
  assert.throws(() => env.auto.beforeStart(env.root), /absent, paused or disarmed/);
});

test('happy path: FROZEN handoff -> fresh different-model verifier reserved before start -> settle -> next optimizer, no root model calls', async t => {
  const env = setup(t);
  const before = budgetsOf(env.state());
  const { opt, verifier } = await toVerifier(env, [C1]);
  assert.equal(opt.model, 'model-a');
  // verifier route
  assert.equal(env.subagents.calls.start.length, 1, 'exactly one verifier child');
  const call = env.subagents.calls.start[0];
  const resolveCall = env.runtime.calls.resolve.at(-1);
  assert.equal(resolveCall.minimum, 1); assert.equal(resolveCall.rows[0].model, 'model-b');
  assert.equal(call.spec.request.agentOptions.model, 'model-b');
  assert.equal(call.spec.request.agentOptions.provider, 'prov-b');
  assert.equal(call.spec.request.agentOptions.reasoningEffort, 'high');
  assert.notEqual(call.spec.request.agentOptions.model, opt.model, 'verifier model differs from the optimizer model');
  assert.notEqual(call.spec.childId, opt.session_id); assert.notEqual(call.spec.childId, env.root.id);
  assert.equal(call.spec.request.parent, env.root); assert.equal(call.spec.delivery, 'parent'); assert.equal(call.spec.provider, 'spawn');
  assert.deepEqual(env.subagents.calls.provider, ['spawn']);
  // reservation before materialization
  assert.ok(call.reservedVerifier, 'state.verifier was persisted before startActivation');
  assert.equal(call.reservedVerifier.session_id, call.spec.childId);
  assert.equal(call.reservedVerifier.status, 'starting');
  assert.ok(call.verifierIdsAtStart.includes(call.spec.childId));
  assert.deepEqual(call.reservedVerifier.candidates.map(c => c.kernel), [C1.kernel]);
  const prompt = call.spec.request.prompt[0].text;
  assert.match(prompt, /FRESH independent verifier/); assert.match(prompt, /"commit":"c1"/); assert.match(prompt, /record_evidence/);
  assert.equal(verifier.status, 'running');
  assert.equal(env.state().history.length, 0, 'no settlement while the verifier runs');
  // verdict + finish
  recordVerdict(env, verifier.session_id, C1, 80);
  env.subagents.activations.get(verifier.session_id).settle({ stopReason: 'completed' });
  await env.drain();
  const s = env.state();
  assert.equal(s.history.length, 1);
  assert.equal(s.history[0].round, 1); assert.equal(s.history[0].met, false);
  assert.deepEqual(s.champion, C1.kernel, 'improving independent verdict becomes champion');
  assert.equal(s.round, 2); assert.equal(s.stage, 'PROFILE'); assert.equal(s.status, 'RUNNING');
  assert.equal(s.verifier, null);
  assert.equal(env.runtime.calls.start.length, 2, 'driver started the next optimizer itself');
  assert.equal(s.optimizer.round, 2); assert.equal(s.optimizer.model_identity, 'Model B', 'next round rotates to a different model');
  assert.notEqual(s.optimizer.session_id, opt.session_id);
  // no root model work, no human/goal manipulation, budgets frozen
  assert.deepEqual(env.subagents.calls.send, [], 'no repair/root messages on the happy path');
  assert.equal(env.subagents.calls.start.length, 1);
  assert.deepEqual(env.llmCalls, []);
  assert.equal(env.goals.calls.filter(c => ['create', 'resume', 'complete', 'pause'].includes(c.op)).length, 1, 'only the initial create');
  assert.equal(env.goal().activation, 'armed'); assert.equal(env.goal().revision, 1); assert.equal(env.goal().maxGoalRounds, 6);
  assert.deepEqual(budgetsOf(s), before, 'objective/targets/budgets unchanged across the round');
  // progress projection
  const d = env.auto.describe(env.root);
  const r1 = d.round_progress.find(r => r.round === 1);
  assert.ok(r1, 'round 1 projected'); assert.equal(r1.status, 'SETTLED'); assert.equal(r1.decision, 'champion-updated');
  assert.equal(r1.evidence.pass, 1); assert.equal(r1.evidence.valid_timing, 1);
  assert.ok(d.round_progress.some(r => r.round === 2 && r.is_current));
});

test('MET disarms the runtime goal and stops; no automatic G5/G7, completion or next optimizer', async t => {
  const env = setup(t);
  const { verifier } = await toVerifier(env, [C1]);
  recordVerdict(env, verifier.session_id, C1, 40); // synthetic: meets max_ns 50
  env.subagents.activations.get(verifier.session_id).settle({ stopReason: 'completed' });
  await env.drain(8);
  const s = env.state();
  assert.equal(s.status, 'MET'); assert.equal(s.stage, 'REVIEW');
  assert.equal(s.driver.status, 'stopped');
  assert.equal(env.goal().activation, 'disarmed');
  assert.equal(env.goal().phase, 'active', 'MET is not goal completion');
  assert.equal(env.goals.calls.filter(c => c.op === 'complete').length, 0);
  assert.equal(env.runtime.calls.start.length, 1, 'no next optimizer after MET');
  assert.equal(env.subagents.calls.start.length, 1);
  assert.deepEqual(env.subagents.calls.send, []);
  assert.equal(s.history.length, 1); assert.equal(s.history[0].met, true);
});

test('optimizer that ends before handoff gets bounded repair via sendMessage/waitForChildren, then a protocol-incomplete round (not a negative)', async t => {
  const env = setup(t);
  await initialized(env);
  const opt = env.state().optimizer;
  env.runtime.finish(env.root, opt.session_id); // still at PROFILE
  await env.drain();
  assert.equal(env.subagents.calls.send.length, 1);
  const m1 = env.subagents.calls.send[0];
  assert.equal(m1.sender, env.root); assert.equal(m1.targetId, opt.session_id);
  assert.match(m1.content[0].text, /protocol repair 1\/2/); assert.match(m1.content[0].text, /Do not ask the human/);
  assert.doesNotMatch(m1.content[0].text, /\d+\s*ns\b/, 'repair text carries no invented timing');
  assert.equal(env.runtime.calls.resolve.at(-1).rows[0].model, 'model-a', 'repair re-validates the SAME optimizer route');
  assert.equal(env.subagents.calls.wait.length, 1); assert.equal(env.subagents.calls.wait[0].parent, env.root);
  assert.equal(env.state().optimizer.status, 'repairing'); assert.equal(env.state().driver.status, 'repairing-optimizer');
  await env.drain(); // repeated events while repairing: no extra repair
  assert.equal(env.subagents.calls.send.length, 1);
  env.subagents.calls.wait[0].resolve(false);
  await env.drain();
  assert.equal(env.subagents.calls.send.length, 2);
  assert.match(env.subagents.calls.send[1].content[0].text, /protocol repair 2\/2/);
  env.subagents.calls.wait[1].resolve(false);
  await env.drain();
  assert.equal(env.subagents.calls.send.length, 2, 'repair is bounded by repairLimit');
  const s = env.state();
  assert.equal(s.history.length, 1);
  const h = s.history[0];
  assert.equal(h.outcome, 'protocol-incomplete'); assert.equal(h.met, false); assert.deepEqual(h.evidence, []);
  assert.match(h.note, /did not produce an implementation-ready round/);
  assert.equal(s.no_gain_rounds, 0, 'a protocol failure is not a no-gain/negative result');
  assert.deepEqual(s.champion, { id: 'base', commit: 'c0', code_object_sha256: 'h0' });
  assert.equal(s.round, 2); assert.equal(s.optimizer.model_identity, 'Model B');
  assert.deepEqual(s.driver.repairs, {}, 'repair budget is per round');
  assert.equal(env.subagents.calls.start.length, 0, 'no verifier without a frozen candidate');
});

test('verifier that ends without recorded evidence gets bounded repair, then the round closes without a fabricated verdict', async t => {
  const env = setup(t);
  const { verifier } = await toVerifier(env, [C1]);
  env.subagents.activations.get(verifier.session_id).settle({ stopReason: 'completed' });
  await env.drain();
  assert.equal(env.subagents.calls.send.length, 1);
  assert.equal(env.subagents.calls.send[0].targetId, verifier.session_id);
  assert.match(env.subagents.calls.send[0].content[0].text, /Record EACH missing independent verdict/);
  assert.match(env.subagents.calls.send[0].content[0].text, /no invented timings/);
  env.subagents.calls.wait[0].resolve(false); await env.drain();
  env.subagents.calls.wait[1].resolve(false); await env.drain();
  assert.equal(env.subagents.calls.send.length, 2);
  const s = env.state();
  assert.equal(s.history.length, 1);
  assert.equal(s.history[0].outcome, 'protocol-incomplete');
  assert.match(s.history[0].note, /without admissible independent evidence/);
  assert.deepEqual(s.history[0].evidence, []);
  assert.equal(s.no_gain_rounds, 0);
  assert.equal(s.round, 2); assert.equal(env.runtime.calls.start.length, 2);
});

test('round cap: an incomplete last round exhausts the budget and disarms instead of starting another optimizer', async t => {
  const env = setup(t, { config: { max_rounds: 1 }, repairLimit: 0 });
  await initialized(env);
  env.runtime.finish(env.root, env.state().optimizer.session_id);
  await env.drain();
  const s = env.state();
  assert.equal(s.status, 'BUDGET_EXHAUSTED'); assert.equal(s.round, 1);
  assert.equal(env.runtime.calls.start.length, 1);
  assert.equal(env.goal().activation, 'disarmed');
  assert.equal(env.subagents.calls.send.length, 0, 'repairLimit 0 sends no repair');
});

test('owned optimizer/worker jobs block advancing; unrelated jobs do not', async t => {
  const env = setup(t);
  await initialized(env);
  const opt = env.state().optimizer;
  saveRegistry(env.dir, { version: 1, branches: {
    cand1: { round: 1, workerId: 'worker-cand1', worktree: join(env.dir, 'no-such-worktree'), branch: 'mi/cand1' },
    stale: { round: 0, workerId: 'worker-stale', worktree: join(env.dir, 'no-such-worktree-2') } } });
  env.jobs.jobs = [
    { id: 'j-opt', owner: opt.session_id, status: 'running' },
    { id: 'j-worker', owner: 'worker-cand1', status: 'stopping' },
    { id: 'j-other', owner: 'someone-else', status: 'running' },
    { id: 'j-stale', owner: 'worker-stale', status: 'running' },
    { id: 'j-done', owner: opt.session_id, status: 'settled' },
  ];
  handOff(env, [C1]);
  env.runtime.finish(env.root, opt.session_id);
  await env.drain();
  let s = env.state();
  assert.equal(env.subagents.calls.start.length, 0, 'verifier waits for owned jobs');
  assert.equal(s.driver.status, 'waiting-owned-jobs');
  assert.deepEqual(s.driver.waiting_jobs.map(j => j.id).sort(), ['j-opt', 'j-worker']);
  env.jobs.jobs = env.jobs.jobs.filter(j => !['j-opt', 'j-worker'].includes(j.id));
  await env.drain();
  s = env.state();
  assert.equal(env.subagents.calls.start.length, 1, 'unrelated/stale-round jobs do not block');
  assert.deepEqual(s.driver.waiting_jobs, []);
});

test('repeated concurrent requests start one verifier and settle once', async t => {
  const env = setup(t);
  await initialized(env);
  const opt = env.state().optimizer;
  handOff(env, [C1]);
  env.runtime.gate = deferred(); // hold verifier route resolution open
  env.runtime.finish(env.root, opt.session_id);
  const burst = Array.from({ length: 25 }, (_, i) => env.auto.request(env.root, `burst-${i}`));
  await flush();
  env.runtime.gate.resolve(); env.runtime.gate = null;
  await Promise.all(burst); await env.drain();
  assert.equal(env.subagents.calls.start.length, 1);
  const s1 = env.state();
  assert.equal(s1.verifier_ids.length, 1);
  recordVerdict(env, s1.verifier.session_id, C1, 80);
  env.subagents.activations.get(s1.verifier.session_id).settle({ stopReason: 'completed' });
  await Promise.all(Array.from({ length: 25 }, (_, i) => env.auto.request(env.root, `settle-burst-${i}`)));
  await env.drain();
  const s = env.state();
  assert.equal(s.history.length, 1, 'settled exactly once');
  assert.equal(s.round, 2);
  assert.equal(env.runtime.calls.start.length, 2, 'exactly one next optimizer');
  assert.equal(s.optimizer_history.filter(o => o.round === 2).length, 1);
});

test('human pause disarms progress; only a direct human resume rearms it, within the same goal budget', async t => {
  const env = setup(t);
  await initialized(env);
  const g = env.goal(); env.goals.pause(env.root, { id: g.id, revision: g.revision });
  const opt = env.state().optimizer;
  handOff(env, [C1]);
  env.runtime.finish(env.root, opt.session_id);
  await env.drain();
  assert.equal(env.subagents.calls.start.length, 0, 'paused goal: no verifier');
  assert.equal(env.goals.calls.filter(c => c.op === 'resume').length, 0, 'automation never self-resumes');
  await env.auto.resume(env.root);
  await env.drain();
  const resumes = env.goals.calls.filter(c => c.op === 'resume');
  assert.deepEqual(resumes.map(c => c.ref), [{ id: g.id, revision: 2 }], 'CAS resume on the exact current revision');
  assert.equal(env.goal().maxGoalRounds, 6, 'resume never expands the goal budget');
  assert.equal(env.state().runtime_goal.revision, 3);
  assert.equal(env.subagents.calls.start.length, 1, 'verifier started after the human resume');
});

test('resume refuses an exhausted goal-round budget or wall cap and never resets them', async t => {
  {
    const env = setup(t);
    await initialized(env);
    const g = env.goal(); env.goals.pause(env.root, { id: g.id, revision: g.revision });
    g.roundsStarted = g.maxGoalRounds;
    await assert.rejects(env.auto.resume(env.root), /continuation budget is exhausted/);
    assert.equal(env.goals.calls.filter(c => c.op === 'resume').length, 0);
    assert.equal(env.goal().maxGoalRounds, 6);
  }
  {
    const env = setup(t);
    await initialized(env);
    const s = env.state(); const startedAt = Date.now() - 7_200_000; s.started_at = startedAt; env.writeRaw(s);
    await env.drain();
    const after = env.state();
    assert.equal(after.status, 'BUDGET_EXHAUSTED');
    assert.equal(env.goal().activation, 'disarmed');
    await assert.rejects(env.auto.resume(env.root), /budget is exhausted; resume does not reset it/);
    assert.equal(env.state().started_at, startedAt); assert.equal(env.state().max_wall_seconds, 3600);
    assert.equal(env.runtime.calls.start.length, 1);
  }
});

test('no independent verifier model available: pause with a permission stop, disarm, no substitution', async t => {
  const env = setup(t);
  await initialized(env);
  env.runtime.unavailable.add('model-b');
  const opt = env.state().optimizer;
  handOff(env, [C1]);
  env.runtime.finish(env.root, opt.session_id);
  await env.drain();
  const s = env.state();
  assert.equal(s.status, 'PAUSED'); assert.equal(s.stop.code, 'verification-model-unavailable');
  assert.equal(env.subagents.calls.start.length, 0, 'never falls back to the optimizer model');
  assert.ok(!env.runtime.calls.resolve.some(c => c.minimum === 1 && c.rows[0].model === 'model-a'), 'optimizer model is never tried as verifier');
  assert.equal(env.goal().activation, 'disarmed');
});

test('a context-inheriting backend is refused as a verifier backend', async t => {
  const env = setup(t);
  await initialized(env);
  env.subagents.backend = { inheritsParentContext: true, capabilities: { agentOptions: true } };
  const opt = env.state().optimizer;
  handOff(env, [C1]);
  env.runtime.finish(env.root, opt.session_id);
  await env.drain();
  const s = env.state();
  assert.equal(s.status, 'PAUSED'); assert.equal(s.stop.code, 'automatic-driver-error');
  assert.match(s.stop.detail, /Fresh independent verification backend unavailable/);
  assert.equal(env.subagents.calls.start.length, 0);
});

test('after a verifier start failure, a human resume starts a FRESH verifier instead of discarding the round', async t => {
  const env = setup(t);
  await initialized(env);
  env.subagents.failStart = 1;
  const opt = env.state().optimizer;
  handOff(env, [C1]);
  env.runtime.finish(env.root, opt.session_id);
  await env.drain();
  let s = env.state();
  assert.equal(s.status, 'PAUSED'); assert.equal(s.stop.code, 'verification-start-failed');
  assert.equal(env.goal().activation, 'disarmed');
  await env.auto.resume(env.root);
  await env.drain();
  s = env.state();
  assert.equal(s.history.length, 0, `round 1 must not be closed as protocol-incomplete (history: ${JSON.stringify(s.history.map(h => h.note))})`);
  assert.equal(env.subagents.calls.start.length, 2, 'a second, fresh verifier activation is attempted');
  assert.ok(!env.subagents.calls.send.some(c => c.targetId === env.subagents.calls.start[0].spec.childId), 'no repair message to a never-materialized verifier');
});

test('candidate hard boundary (permission/safety/budget) stops and disarms without verification', async t => {
  const env = setup(t);
  await initialized(env);
  const opt = env.state().optimizer;
  handOff(env, [{ id: 'cand1', status: 'BLOCKED', block_kind: 'permission', summary: 'synthetic: needs a device reservation' }]);
  env.runtime.finish(env.root, opt.session_id);
  await env.drain();
  const s = env.state();
  assert.equal(s.status, 'PAUSED'); assert.equal(s.stop.reason, 'permission'); assert.equal(s.stop.code, 'candidate-hard-boundary');
  assert.match(s.stop.detail, /device reservation/);
  assert.equal(env.subagents.calls.start.length, 0);
  assert.equal(env.goal().activation, 'disarmed');
});

test('settlement consumes only the current verifier\'s exact-build evidence', async t => {
  const env = setup(t, { repairLimit: 0 });
  const { opt, verifier } = await toVerifier(env, [C1, C2]);
  recordVerdict(env, verifier.session_id, C1, 80);
  // Synthetic non-independent entry, explicitly NOT from the verifier (e.g. a stale/forged ledger row).
  const s0 = env.state();
  s0.evidence.cand2 = { actor_id: opt.session_id, round: 1, kernel: C2.kernel, correctness: 'PASS', measurement: 'VALID', mechanism: 'confirmed',
    latency_ns: { b1: 10 }, proof: null, profile: null, note: 'SYNTHETIC non-independent row' };
  env.writeRaw(s0);
  env.subagents.activations.get(verifier.session_id).settle({ stopReason: 'completed' });
  await env.drain();
  const s = env.state();
  assert.equal(s.history.length, 1);
  assert.deepEqual(s.champion, C1.kernel, `champion must come from independent evidence (got ${JSON.stringify(s.champion)}, status ${s.status})`);
  assert.notEqual(s.status, 'MET');
  assert.ok(!s.history[0].evidence.some(e => e.actor_id !== verifier.session_id), 'history records only independent evidence');
});

test('settlement ignores verifier evidence whose build differs from the frozen candidate', async t => {
  const env = setup(t, { repairLimit: 0 });
  const { verifier } = await toVerifier(env, [C1, C2]);
  recordVerdict(env, verifier.session_id, C1, 80);
  recordVerdict(env, verifier.session_id, { id: 'cand2', kernel: { id: 'cand2', commit: 'c2-REBUILT', code_object_sha256: 'h2-other' } }, 10);
  env.subagents.activations.get(verifier.session_id).settle({ stopReason: 'completed' });
  await env.drain();
  const s = env.state();
  assert.equal(s.history.length, 1);
  assert.notEqual(s.champion.commit, 'c2-REBUILT', 'a non-frozen build never becomes champion');
  assert.notEqual(s.status, 'MET');
});

test('frozenCandidates: manifest resolution, registry results and exact identity', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mi-frozen-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = { round: 2, analysis: { proposals: [{ id: 'cand1' }, { id: 'cand2' }] } };
  const empty = { branches: {} };
  // manifest relative to the root, object form
  mkdirSync(join(dir, 'records', 'handoff'), { recursive: true });
  writeFileSync(join(dir, 'records', 'handoff', 'm.json'), JSON.stringify({ frozen_candidates: [
    { id: 'cand1', kernel: C1.kernel, worktree: '/wt/c1', branch: 'mi/cand1', artifacts: ['a.log'], summary: 's1' }] }));
  let r = frozenCandidates({ ...base, optimizer: { handoff: { candidate_ids: ['cand1'], manifest_path: 'records/handoff/m.json' } } }, empty, dir);
  assert.deepEqual(r.frozen, [{ id: 'cand1', kernel: C1.kernel, worktree: '/wt/c1', branch: 'mi/cand1', result_file: null, artifacts: ['a.log'], summary: 's1' }]);
  assert.deepEqual(r.incomplete, []);
  // array manifest + candidate_id key; ids default to analysis proposals
  writeFileSync(join(dir, 'records', 'handoff', 'arr.json'), JSON.stringify([{ candidate_id: 'cand2', commit: 'c2', code_object_sha256: 'h2' }]));
  r = frozenCandidates({ ...base, optimizer: { handoff: { manifest_path: join(dir, 'records', 'handoff', 'arr.json') } } }, empty, dir);
  assert.deepEqual(r.frozen.map(f => f.kernel), [C2.kernel]);
  assert.deepEqual(r.incomplete, ['cand1']);
  // sealed manifests are refused
  mkdirSync(join(dir, 'records', 'sealed'), { recursive: true });
  writeFileSync(join(dir, 'records', 'sealed', 'm.json'), '[]');
  assert.throws(() => frozenCandidates({ ...base, optimizer: { handoff: { manifest_path: 'records/sealed/m.json' } } }, empty, dir), /never sealed/);
  // registry result.json for this round; stale-round and invalid results are incomplete; FAILED is a failure
  const res = name => join(dir, 'records', 'experiments', name, 'result.json');
  const put = (name, data) => { mkdirSync(dirname(res(name)), { recursive: true }); writeFileSync(res(name), JSON.stringify(data)); };
  put('cand1', { candidate_id: 'cand1', status: 'FROZEN', summary: 'ok', commit: 'c1', code_object_sha256: 'h1' });
  put('cand2', { candidate_id: 'cand2', status: 'FROZEN', summary: 'no sha' });
  put('cand3', { candidate_id: 'cand3', status: 'FAILED', summary: 'did not compile' });
  put('cand4', { candidate_id: 'cand4', status: 'FROZEN', summary: 'old round', commit: 'c4', code_object_sha256: 'h4' });
  const registry = { branches: {
    cand1: { round: 2, resultFile: res('cand1'), worktree: '/wt/reg1', branch: 'mi/cand1' },
    cand2: { round: 2, resultFile: res('cand2') }, cand3: { round: 2, resultFile: res('cand3') }, cand4: { round: 1, resultFile: res('cand4') } } };
  r = frozenCandidates({ round: 2, optimizer: { handoff: { candidate_ids: ['cand1', 'cand2', 'cand3', 'cand4'] } } }, registry, dir);
  assert.deepEqual(r.frozen, [{ id: 'cand1', kernel: C1.kernel, worktree: '/wt/reg1', branch: 'mi/cand1', result_file: res('cand1'), artifacts: [], summary: 'ok' }]);
  assert.deepEqual(r.incomplete.sort(), ['cand2', 'cand4']);
  assert.deepEqual(r.failures, [{ id: 'cand3', status: 'FAILED', summary: 'did not compile', block_kind: undefined }]);
  // explicit descriptor overrides the registry result
  r = frozenCandidates({ round: 2, optimizer: { handoff: { candidate_ids: ['cand1'], candidates: [{ id: 'cand1', kernel: { id: 'cand1', commit: 'c1b', code_object_sha256: 'h1b' } }] } } }, registry, dir);
  assert.equal(r.frozen[0].kernel.commit, 'c1b');
  // missing manifest with no other source stays incomplete (never invented)
  r = frozenCandidates({ round: 2, optimizer: { handoff: { candidate_ids: ['cand9'], manifest_path: 'records/handoff/missing.json' } } }, empty, dir);
  assert.deepEqual(r, { frozen: [], incomplete: ['cand9'], failures: [] });
});

test('frozenCandidates exact identity: a descriptor whose kernel names ANOTHER candidate is incomplete', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mi-frozen-id-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = frozenCandidates({ round: 1, optimizer: { handoff: { candidate_ids: ['cand1'], candidates: [{ id: 'cand1', kernel: C2.kernel }] } } }, { branches: {} }, dir);
  assert.deepEqual(r, { frozen: [], incomplete: ['cand1'], failures: [] }, `kernel.id must equal the candidate id (got ${JSON.stringify(r)})`);
});

test('frozenCandidates exact identity: a registry result.json for ANOTHER candidate_id is incomplete', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mi-frozen-id-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'records', 'experiments', 'cand1', 'result.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ candidate_id: 'cand2', status: 'FROZEN', summary: 'wrong file', commit: 'c2', code_object_sha256: 'h2' }));
  const r = frozenCandidates({ round: 1, optimizer: { handoff: { candidate_ids: ['cand1'] } } }, { branches: { cand1: { round: 1, resultFile: file } } }, dir);
  assert.deepEqual(r.frozen, [], `result.json candidate_id must match (got ${JSON.stringify(r.frozen)})`);
  assert.deepEqual(r.incomplete, ['cand1']);
});

test('describe/sync project goal, driver and progress status', async t => {
  const env = setup(t);
  assert.equal(env.auto.describe(env.root).runtime_goal, null);
  await initialized(env);
  const d = env.auto.describe(env.root);
  const g = env.goal();
  assert.deepEqual(d.runtime_goal, { id: g.id, revision: 1, objective: OBJECTIVE, phase: 'active', activation: 'armed', rounds_started: 0, max_goal_rounds: 6 });
  assert.equal(d.automatic, true);
  assert.equal(d.driver.status, 'waiting-optimizer');
  assert.deepEqual(d.progress, progressPaths(env.dir, env.root.id));
  assert.ok(d.round_progress.some(r => r.round === 1 && r.is_current));
  const out = env.auto.sync(env.root);
  assert.equal(out.current.round, 1); assert.equal(out.current.status, 'RUNNING');
  const index = JSON.parse(readFileSync(out.json, 'utf8'));
  assert.equal(index.current.optimizer_handoff.current.model_identity, 'Model A');
  assert.equal(index.current.control_revision, env.state().revision);
});

test('disabled automation is inert', async t => {
  const env = setup(t, { enabled: false });
  assert.equal(await env.auto.initialize(env.root), undefined);
  await env.auto.request(env.root, 'x');
  assert.equal(env.auto.sync(env.root), null);
  assert.doesNotThrow(() => env.auto.beforeStart(env.root));
  assert.equal(env.runtime.calls.start.length, 0);
  assert.equal(env.goals.calls.length, 0);
});

test('dispose aborts the driver signal, disposes live verifiers, and stops further ticks', async t => {
  const env = setup(t);
  const { verifier } = await toVerifier(env, [C1]);
  const act = env.subagents.activations.get(verifier.session_id);
  await env.auto.dispose();
  assert.equal(act.disposed, true);
  assert.equal(act.spec.signal.aborted, true);
  const rev = env.state().revision;
  await env.auto.request(env.root, 'after-dispose');
  assert.equal(env.state().revision, rev);
});

test('assertNoOwnedJobs (mi_loop handoff guard) throws only for owned running jobs', async t => {
  const env = setup(t);
  assert.equal(typeof env.auto.assertNoOwnedJobs, 'function', 'round-tools.mjs handoff calls automation.assertNoOwnedJobs(root)');
  await initialized(env);
  const opt = env.state().optimizer;
  env.jobs.jobs = [{ id: 'j-other', owner: 'someone-else', status: 'running' }, { id: 'j-done', owner: opt.session_id, status: 'settled' }];
  assert.doesNotThrow(() => env.auto.assertNoOwnedJobs(env.root));
  env.jobs.jobs.push({ id: 'j-opt', owner: opt.session_id, status: 'running' });
  assert.throws(() => env.auto.assertNoOwnedJobs(env.root), /Handoff must wait for owned jobs: j-opt$/);
});

test('mayRun mirrors goal readiness; disabled automation always may run', async t => {
  const env = setup(t);
  assert.equal(Boolean(env.auto.mayRun(env.root)), false, 'no goal yet');
  await initialized(env);
  assert.equal(Boolean(env.auto.mayRun(env.root)), true);
  env.goals.disarm(env.root);
  assert.equal(Boolean(env.auto.mayRun(env.root)), false);
  const off = setup(t, { enabled: false });
  assert.equal(off.auto.mayRun(off.root), true);
});

test('onJob wakes the driver only for owners of the current round', async t => {
  const env = setup(t);
  await initialized(env);
  const opt = env.state().optimizer;
  handOff(env, [C1]);
  env.jobs.jobs = [{ id: 'j-opt', owner: opt.session_id, status: 'running' }];
  env.runtime.finish(env.root, opt.session_id);
  await env.drain();
  assert.equal(env.state().driver.status, 'waiting-owned-jobs');
  env.jobs.jobs = [];
  const rev = env.state().revision;
  env.auto.onJob({ type: 'settled', job: { id: 'j-x', owner: 'someone-else' } });
  env.auto.onJob({ type: 'output', job: { id: 'j-opt', owner: opt.session_id } });
  await flush(); await flush();
  assert.equal(env.state().revision, rev, 'unrelated owner / irrelevant event type does not tick');
  assert.equal(env.subagents.calls.start.length, 0);
  env.auto.onJob({ type: 'settled', job: { id: 'j-opt', owner: opt.session_id } });
  for (let i = 0; i < 6; i++) await flush();
  assert.equal(env.subagents.calls.start.length, 1, 'owned job settlement advances to verification');
});

test('onGoal pause interrupts the live optimizer/verifier and does not advance', async t => {
  const env = setup(t);
  const { opt, verifier } = await toVerifier(env, [C1]);
  const g = env.goal(); env.goals.pause(env.root, { id: g.id, revision: g.revision });
  await env.auto.onGoal(env.root);
  assert.deepEqual(env.subagents.calls.interrupt.map(c => c.targetSessionId).sort(), [opt.session_id, verifier.session_id].sort());
  assert.ok(env.subagents.calls.interrupt.every(c => c.authority?.agent === env.root));
  recordVerdict(env, verifier.session_id, C1, 80);
  env.subagents.activations.get(verifier.session_id).settle({ stopReason: 'completed' });
  await env.drain();
  assert.equal(env.state().history.length, 0, 'no settlement while the human pause holds');
  assert.equal(env.runtime.calls.start.length, 1);
});

test('a goal paused while the verifier route resolves reserves no verifier; human resume then starts one', async t => {
  const env = setup(t);
  await initialized(env);
  const opt = env.state().optimizer;
  handOff(env, [C1]);
  env.runtime.gate = deferred();
  env.runtime.finish(env.root, opt.session_id);
  await flush();
  const g = env.goal(); env.goals.pause(env.root, { id: g.id, revision: g.revision });
  env.runtime.gate.resolve(); env.runtime.gate = null;
  await env.drain();
  assert.ok(!env.state().verifier, 'no verifier reserved after the pause');
  assert.deepEqual(env.state().verifier_ids, []);
  assert.equal(env.subagents.calls.start.length, 0);
  await env.auto.resume(env.root);
  await env.drain();
  assert.equal(env.subagents.calls.start.length, 1);
});
