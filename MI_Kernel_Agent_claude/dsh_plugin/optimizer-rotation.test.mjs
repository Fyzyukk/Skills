// CPU-only tests for fresh round-optimizer model rotation. Every model, LLM and
// subagent service here is an in-memory mock: no real model/API/GPU call happens.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeOptimizerModels, resolveOptimizerModels, nextOptimizerModels, isCurrentOptimizer, isOptimizerAuthor,
  optimizerHandoff, createOptimizerRuntime, rotationEnabled,
} from './optimizer-rotation.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const ROW_A = { provider: 'p1', model: 'model-a', model_identity: 'Model A', resolved_name: 'Model A' };
const ROW_B = { provider: 'p2', model: 'model-b', model_identity: 'Model B', resolved_name: 'Model B', reasoning_effort: 'high' };
const ROW_C = { provider: 'p3', model: 'model-c', model_identity: 'Model C', resolved_name: 'Model C' };

// ---------------------------------------------------------------- normalize
test('normalizeOptimizerModels requires at least two confirmed models', () => {
  for (const bad of [undefined, null, {}, 'p1/model-a', [], [{ provider: 'p1', model: 'model-a' }]]) {
    assert.throws(() => normalizeOptimizerModels(bad), /at least TWO different optimizer_models/);
  }
});

test('normalizeOptimizerModels keeps only route fields, trims, and defaults identity', () => {
  const out = normalizeOptimizerModels([
    { provider: ' p1 ', model: ' model-a ', api_key: 'never-copied', endpoint: 'https://x.invalid' },
    { provider: 'p2', model: 'model-b', resolved_name: 'Model B v2', reasoning_effort: 'high' },
    { provider: 'p3', model: 'model-c', model_identity: 'Model C' },
  ]);
  assert.deepEqual(out, [
    { provider: 'p1', model: 'model-a', model_identity: 'model-a' },
    { provider: 'p2', model: 'model-b', model_identity: 'Model B v2', resolved_name: 'Model B v2', reasoning_effort: 'high' },
    { provider: 'p3', model: 'model-c', model_identity: 'Model C' },
  ]);
});

test('normalizeOptimizerModels counts distinct MODELS, not endpoints, aliases or efforts', () => {
  const same = /SAME model do not count/;
  // Same model behind two endpoints/providers.
  assert.throws(() => normalizeOptimizerModels([{ provider: 'p1', model: 'model-a' }, { provider: 'p2', model: 'model-a' }]), same);
  // Exact duplicate route.
  assert.throws(() => normalizeOptimizerModels([{ provider: 'p1', model: 'model-a' }, { provider: 'p1', model: 'model-a' }]), same);
  // Same route differing only in reasoning effort.
  assert.throws(() => normalizeOptimizerModels([
    { provider: 'p1', model: 'model-a', reasoning_effort: 'low' }, { provider: 'p1', model: 'model-a', reasoning_effort: 'high' }]), same);
  // Model ids that are case/punctuation aliases of each other.
  assert.throws(() => normalizeOptimizerModels([{ provider: 'p1', model: 'Model_A' }, { provider: 'p2', model: 'model-a' }]), same);
  // Different ids, same declared identity (normalized).
  assert.throws(() => normalizeOptimizerModels([
    { provider: 'p1', model: 'gpt5-east', model_identity: 'GPT-5' }, { provider: 'p2', model: 'gpt5-west', model_identity: 'gpt 5' }]), same);
  // Different ids, same resolved_name.
  assert.throws(() => normalizeOptimizerModels([
    { provider: 'p1', model: 'alias-1', resolved_name: 'base-model' }, { provider: 'p2', model: 'alias-2', resolved_name: 'Base Model' }]), same);
  // One row's identity is another row's model id.
  assert.throws(() => normalizeOptimizerModels([
    { provider: 'p1', model: 'x-latest', model_identity: 'model-y' }, { provider: 'p2', model: 'model-y' }]), same);
  // A third duplicate invalidates an otherwise valid table.
  assert.throws(() => normalizeOptimizerModels([ROW_A, ROW_B, { provider: 'p9', model: 'mirror', model_identity: 'model a' }]), same);
});

test('normalizeOptimizerModels rejects malformed fields', () => {
  const ok = { provider: 'p2', model: 'model-b' };
  const cases = [
    [{ model: 'model-a' }, /optimizer\.provider is required/],
    [{ provider: '', model: 'model-a' }, /optimizer\.provider is required/],
    [{ provider: 7, model: 'model-a' }, /optimizer\.provider is required/],
    [{ provider: 'p1' }, /optimizer\.model is required/],
    [{ provider: 'p1', model: '   ' }, /optimizer\.model is required/],
    [{ provider: 'p1', model: ['model-a'] }, /optimizer\.model is required/],
    [{ provider: 'p1', model: 'model-a', model_identity: '' }, /optimizer\.model_identity is required/],
    [{ provider: 'p1', model: 'model-a', model_identity: 42 }, /optimizer\.model_identity is required/],
    [{ provider: 'p1', model: 'model-a', reasoning_effort: '' }, /optimizer\.reasoning_effort is required/],
    [{ provider: 'p1', model: 'model-a', reasoning_effort: 3 }, /optimizer\.reasoning_effort is required/],
    [{ provider: 'p1', model: 'model-a', reasoning_effort: null }, /optimizer\.reasoning_effort is required/],
  ];
  for (const [row, error] of cases) assert.throws(() => normalizeOptimizerModels([row, ok]), error, JSON.stringify(row));
  assert.throws(() => normalizeOptimizerModels([null, ok]));
});

test('rotationEnabled needs a confirmed table of at least two', () => {
  assert.equal(rotationEnabled(undefined), false);
  assert.equal(rotationEnabled({}), false);
  assert.equal(rotationEnabled({ optimizer_models: [ROW_A] }), false);
  assert.equal(rotationEnabled({ optimizer_models: [ROW_A, ROW_B] }), true);
});

// ---------------------------------------------------------------- resolve
function resolveCtx({ allowed = [{ provider: 'p1', model: 'model-a' }, { provider: 'p2', model: 'model-b' }],
  names = { 'p1/model-a': 'Model A v1', 'p2/model-b': 'Model B v2' }, unavailable = [], badConfig = [], selection = true, llm = true, llmOnCtx = false } = {}) {
  const calls = { allowedFor: [], info: [], config: [] };
  const llmService = {
    async resolveModelInfo(provider, model, signal) {
      calls.info.push({ provider, model, signal });
      const route = `${provider}/${model}`;
      if (unavailable.includes(route) || !(route in names)) throw new Error(`unknown model ${route}`);
      return { name: names[route], contextWindow: 1000 };
    },
    async resolveCallConfig(config, signal) {
      calls.config.push({ config, signal });
      if (badConfig.includes(`${config.provider}/${config.model}`)) throw new Error('unsupported reasoning effort');
      return { ...config };
    },
  };
  const selectionService = { allowedModelsFor: session => { calls.allowedFor.push(session); return allowed; } };
  const ctx = {
    get: name => name === 'subagentModelSelection' ? (selection ? selectionService : undefined)
      : name === 'llm' ? (llm && !llmOnCtx ? llmService : undefined) : undefined,
    ...(llm && llmOnCtx ? { llm: llmService } : {}),
  };
  return { ctx, calls };
}
const ROOT = { id: 'main', session: { id: 'root-session' } };

test('resolveOptimizerModels uses the root session allowlist and live identity/effort resolution', async () => {
  const { ctx, calls } = resolveCtx();
  const signal = new AbortController().signal;
  const rows = [{ provider: 'p1', model: 'model-a' }, { provider: 'p2', model: 'model-b', reasoning_effort: 'high' }];
  const snapshot = structuredClone(rows);
  const out = await resolveOptimizerModels(ctx, ROOT, rows, signal);
  assert.deepEqual(out, [
    { provider: 'p1', model: 'model-a', model_identity: 'Model A v1', resolved_name: 'Model A v1' },
    { provider: 'p2', model: 'model-b', model_identity: 'Model B v2', resolved_name: 'Model B v2', reasoning_effort: 'high' },
  ]);
  assert.deepEqual(rows, snapshot, 'caller rows are not mutated');
  assert.equal(calls.allowedFor.length, 1);
  assert.equal(calls.allowedFor[0], ROOT.session, 'allowlist is queried for the ROOT session object');
  assert.deepEqual(calls.info.map(c => `${c.provider}/${c.model}`), ['p1/model-a', 'p2/model-b']);
  assert.ok(calls.info.every(c => c.signal === signal));
  assert.deepEqual(calls.config.map(c => c.config), [
    { provider: 'p1', model: 'model-a' }, { provider: 'p2', model: 'model-b', reasoningEffort: 'high' }]);
  assert.ok(calls.config.every(c => c.signal === signal));
});

test('resolveOptimizerModels keeps an explicit identity and accepts ctx.llm', async () => {
  const { ctx } = resolveCtx({ llmOnCtx: true });
  const out = await resolveOptimizerModels(ctx, ROOT, [
    { provider: 'p1', model: 'model-a', model_identity: 'Family A' }, { provider: 'p2', model: 'model-b' }]);
  assert.equal(out[0].model_identity, 'Family A');
  assert.equal(out[0].resolved_name, 'Model A v1');
  assert.equal(out[1].model_identity, 'Model B v2');
});

test('resolveOptimizerModels rejects aliases that resolve to the same model', async () => {
  const { ctx } = resolveCtx({ names: { 'p1/model-a': 'Base-Model', 'p2/model-b': 'base model' } });
  await assert.rejects(resolveOptimizerModels(ctx, ROOT, [{ provider: 'p1', model: 'model-a' }, { provider: 'p2', model: 'model-b' }]),
    /duplicate optimizer models/);
});

test('resolveOptimizerModels fails on disallowed or unavailable routes', async () => {
  const rows = [{ provider: 'p1', model: 'model-a' }, { provider: 'p2', model: 'model-b', reasoning_effort: 'high' }];
  {
    // Same model id allowed under a different provider is NOT this route.
    const { ctx, calls } = resolveCtx({ allowed: [{ provider: 'p1', model: 'model-a' }, { provider: 'p9', model: 'model-b' }] });
    await assert.rejects(resolveOptimizerModels(ctx, ROOT, rows), /p2\/model-b is not allowed for this Session/);
    assert.deepEqual(calls.info.map(c => c.model), ['model-a'], 'a disallowed route is never resolved');
  }
  {
    const { ctx } = resolveCtx({ allowed: [] });
    await assert.rejects(resolveOptimizerModels(ctx, ROOT, rows), /not allowed for this Session/);
  }
  {
    const { ctx } = resolveCtx({ unavailable: ['p2/model-b'] });
    await assert.rejects(resolveOptimizerModels(ctx, ROOT, rows), /unknown model p2\/model-b/);
  }
  {
    const { ctx } = resolveCtx({ badConfig: ['p2/model-b'] });
    await assert.rejects(resolveOptimizerModels(ctx, ROOT, rows), /unsupported reasoning effort/);
  }
});

test('resolveOptimizerModels fails closed without selection or live resolution', async () => {
  const rows = [{ provider: 'p1', model: 'model-a' }, { provider: 'p2', model: 'model-b' }];
  await assert.rejects(resolveOptimizerModels(resolveCtx({ selection: false }).ctx, ROOT, rows), /Model selection is not enabled/);
  await assert.rejects(resolveOptimizerModels(resolveCtx({ allowed: null }).ctx, ROOT, rows), /Model selection is not enabled/);
  await assert.rejects(resolveOptimizerModels({}, ROOT, rows), /Model selection is not enabled/);
  await assert.rejects(resolveOptimizerModels(resolveCtx({ llm: false }).ctx, ROOT, rows), /Live model identity\/effort resolution is unavailable/);
  await assert.rejects(resolveOptimizerModels(resolveCtx().ctx, ROOT, [rows[0]]), /at least TWO/);
});

// ---------------------------------------------------------------- next / authority
test('nextOptimizerModels orders A -> B -> A and excludes the previous identity', () => {
  const models = [ROW_A, ROW_B];
  const ids = s => nextOptimizerModels(s).map(x => `${x.index}:${x.route.model_identity}`);
  assert.deepEqual(ids({ optimizer_models: models }), ['0:Model A', '1:Model B']);
  assert.deepEqual(ids({ optimizer_models: models, last_optimizer_index: 0, last_optimizer_model: 'Model A' }), ['1:Model B']);
  assert.deepEqual(ids({ optimizer_models: models, last_optimizer_index: 1, last_optimizer_model: 'Model B' }), ['0:Model A']);
  // Three models: rotation order with the previous identity filtered (normalized match).
  const three = [ROW_A, ROW_B, ROW_C];
  assert.deepEqual(ids({ optimizer_models: three, last_optimizer_index: 1, last_optimizer_model: 'MODEL_B' }), ['2:Model C', '0:Model A']);
  assert.deepEqual(ids({ optimizer_models: three, last_optimizer_index: 2, last_optimizer_model: 'Model C' }), ['0:Model A', '1:Model B']);
  // Identity exclusion wins even if the stored index disagrees.
  assert.deepEqual(ids({ optimizer_models: models, last_optimizer_index: 1, last_optimizer_model: 'model a' }), ['1:Model B']);
  assert.throws(() => nextOptimizerModels({}), /No confirmed model table/);
  assert.throws(() => nextOptimizerModels({ optimizer_models: [] }), /No confirmed model table/);
});

test('isCurrentOptimizer and isOptimizerAuthor', () => {
  const state = { optimizer_models: [ROW_A, ROW_B], round: 3, phase: 'optimize',
    optimizer: { session_id: 'opt-3', round: 3, phase: 'optimize', status: 'running' },
    optimizer_history: [{ session_id: 'opt-1', round: 1 }, { session_id: 'opt-2', round: 2 }, { session_id: 'opt-3', round: 3 }] };
  assert.equal(isCurrentOptimizer(state, 'opt-3'), true);
  assert.equal(isCurrentOptimizer(state, 'opt-2'), false, 'an earlier round optimizer is not current');
  assert.equal(isCurrentOptimizer(state, 'main'), false);
  assert.equal(isCurrentOptimizer({ ...state, round: 4 }, 'opt-3'), false, 'stale after the round advances');
  assert.equal(isCurrentOptimizer({ ...state, phase: 'bringup' }, 'opt-3'), false, 'stale after phase change');
  assert.equal(isCurrentOptimizer({ ...state, optimizer_models: [ROW_A] }, 'opt-3'), false, 'no rotation table, no optimizer authority');
  assert.equal(isCurrentOptimizer({ ...state, optimizer: undefined }, 'opt-3'), false);
  for (const id of ['opt-1', 'opt-2', 'opt-3']) assert.equal(isOptimizerAuthor(state, id), true, id);
  assert.equal(isOptimizerAuthor(state, 'verifier-1'), false);
  assert.equal(isOptimizerAuthor({ optimizer: { session_id: 'opt-x' } }, 'opt-x'), true);
  assert.equal(isOptimizerAuthor(undefined, 'opt-x'), false);
  assert.equal(isOptimizerAuthor({}, 'opt-x'), false);
});

// ---------------------------------------------------------------- handoff
function baseState(over = {}) {
  return {
    objective: 'Reduce fused-MoE gate latency on gfx950', phase: 'optimize', target_gfx: 'gfx950', wiki_arch: 'mi350',
    spec_revision: 'spec@r17', golden_revision: 'golden@r9', native_baseline: { kernel: 'native-moe', ns: 1234 },
    targets: [{ bucket: 'small', baseline_ns: 1000, max_ns: 600 }, { bucket: 'large', baseline_ns: 9000, max_ns: 5000 }],
    champion: { id: 'cand-7', commit: 'c0ffee1', code_object_sha256: 'beef' },
    max_rounds: 6, max_wall_seconds: 3600, started_at: Date.now() - 60_000,
    round: 1, stage: 'PROFILE', status: 'RUNNING', revision: 10,
    history: [], profile: null, analysis: null, participants: {}, evidence: {},
    optimizer_models: [ROW_A, ROW_B],
    ...over,
  };
}
const ev = (round, kernel) => ({ kernel, correctness: 'pass', measurement: { median_ns: 900 + round }, mechanism: `mech-${round}`,
  note: `note-${round}`, proof: `records/r${round}.json`, conclusion: `OLD_CONCLUSION_${round}`, plan: `OLD_PLAN_${round}`, transcript: `OLD_TRANSCRIPT_${round}` });

test('optimizerHandoff carries the immutable task and fresh-analysis contract only', () => {
  const state = baseState({ round: 5, history: [1, 2, 3, 4].map(r => ({ round: r, phase: 'optimize', champion: { id: `c${r}` },
    evidence: [ev(r, `k${r}`)], decision: `OLD_DECISION_${r}`, optimizer_summary: `OLD_SUMMARY_${r}` })) });
  const text = optimizerHandoff(state, 'C:/tasks/moe');
  for (const needle of ['phase optimize, round 5', 'Task root: C:/tasks/moe', state.objective, 'ONLY gfx950/mi350',
    'Frozen spec spec@r17', 'golden golden@r9', JSON.stringify(state.native_baseline), JSON.stringify(state.targets),
    JSON.stringify(state.champion), '6 rounds / 3600s', `since ${state.started_at}`, 'Never re-init or expand the goal/budget']) {
    assert.ok(text.includes(needle), `missing ${needle}`);
  }
  // Own same-arch wiki work plus exactly two extra profile directions.
  assert.match(text, /your own same-arch mi_wiki analysis/);
  assert.match(text, /exactly two extra profile_directions/);
  assert.match(text, /YOUR current-round kernel-wiki receipts/);
  assert.match(text, /it must do its own wiki queries/);
  // Fresh context, no inherited plan.
  assert.match(text, /Fresh context: do NOT inherit the previous optimizer's plan/);
  assert.match(text, /observations, not architectural instructions/);
  // Settlement and non-self-certification.
  assert.match(text, /Collect every owned worker\/job result/);
  assert.match(text, /never certify your own code/);
  assert.match(text, /independent verifier/);
  assert.match(text, /Do not keep doing the next round yourself/);
  assert.match(text, /gpu-lock skill/);
  // Only the last three rounds of raw evidence; no conclusions/plans/decisions copied.
  const evidenceLine = text.split('\n').find(l => l.startsWith('{"recent_evidence"'));
  assert.deepEqual(JSON.parse(evidenceLine).recent_evidence, [2, 3, 4].map(r => ({ round: r, phase: 'optimize', champion: { id: `c${r}` },
    evidence: [{ kernel: `k${r}`, correctness: 'pass', measurement: { median_ns: 900 + r }, mechanism: `mech-${r}`, note: `note-${r}`, proof: `records/r${r}.json` }] })));
  assert.doesNotMatch(text, /OLD_(CONCLUSION|PLAN|TRANSCRIPT|DECISION|SUMMARY)/);
  assert.doesNotMatch(text, /k1|c1"/, 'round 1 evidence is outside the recent window');
});

// ---------------------------------------------------------------- runtime harness
function harness({ state = {}, models, allowed, names, unavailable = [], backend = {}, subagents = true, selection = true, llm = true,
  deferStart = false, startFails = false } = {}) {
  const root = { id: 'main', session: { id: 'root-session' } };
  let stored = baseState({ ...(models ? { optimizer_models: models } : {}), ...state });
  const writes = [];
  const allowedList = allowed ?? (stored.optimizer_models ?? []).map(m => ({ provider: m.provider, model: m.model }));
  const nameMap = names ?? Object.fromEntries((stored.optimizer_models ?? []).map(m => [`${m.provider}/${m.model}`, m.resolved_name ?? m.model_identity]));
  const calls = { allowedFor: [], info: [], config: [], getProvider: [], starts: [], disposed: [] };
  const activations = [];
  const llmService = {
    async resolveModelInfo(provider, model, signal) {
      calls.info.push({ provider, model, signal });
      const route = `${provider}/${model}`;
      if (unavailable.includes(route) || !(route in nameMap)) throw new Error(`model ${route} unavailable`);
      return { name: nameMap[route] };
    },
    async resolveCallConfig(config, signal) { calls.config.push({ config, signal }); return config; },
  };
  const backendInfo = { id: 'spawn', inheritsParentContext: false, capabilities: { agentOptions: true }, ...backend };
  const service = {
    getProvider: name => { calls.getProvider.push(name); return name === 'spawn' ? backendInfo : undefined; },
    startActivation(options) {
      const reservedAtCall = structuredClone(stored);
      const result = deferred();
      const activation = { id: options.childId, result: result.promise, dispose: async () => { calls.disposed.push(options.childId); } };
      const entry = { options, reservedAtCall, result, activation, materialize: deferred() };
      calls.starts.push(entry); activations.push(entry);
      if (startFails) return Promise.reject(new Error('backend refused to materialize child'));
      if (deferStart) return entry.materialize.promise.then(() => activation);
      return Promise.resolve(activation);
    },
  };
  if (subagents === 'noStart') delete service.startActivation;
  const ctx = {
    logger: { warn: () => {} },
    get: name => {
      if (name === 'subagents') return subagents ? service : undefined;
      if (name === 'subagentModelSelection') return selection ? { allowedModelsFor: s => { calls.allowedFor.push(s); return allowedList; } } : undefined;
      if (name === 'llm') return llm ? llmService : undefined;
      return undefined;
    },
  };
  const rootDir = r => { assert.equal(r, root); return 'C:/tasks/moe'; };
  const readState = r => { assert.equal(r, root); return structuredClone(stored); };
  const writeState = (r, s) => { assert.equal(r, root); stored = structuredClone(s); writes.push(structuredClone(s)); };
  const runtime = createOptimizerRuntime({ ctx, readState, writeState, rootDir });
  // What the round loop's settle does: advance the round and return to PROFILE. It does not touch the optimizer fields.
  const settle = () => { stored.round += 1; stored.stage = 'PROFILE'; stored.revision += 1;
    stored.history.push({ round: stored.round - 1, phase: stored.phase, champion: stored.champion, evidence: [] }); };
  return { root, runtime, calls, activations, writes, settle, allowedList, nameMap,
    get state() { return stored; }, set state(v) { stored = v; } };
}
const IMMUTABLE = ['objective', 'phase', 'target_gfx', 'wiki_arch', 'spec_revision', 'golden_revision', 'native_baseline', 'targets',
  'max_rounds', 'max_wall_seconds', 'started_at', 'optimizer_models'];
const immutable = s => Object.fromEntries(IMMUTABLE.map(k => [k, structuredClone(s[k])]));
const assertPaused = (h, out, rev) => {
  assert.equal(out.needs_model_confirmation, true);
  assert.equal(out.status, 'PAUSED');
  assert.equal(h.state.status, 'PAUSED');
  assert.equal(h.state.stage, 'STOP');
  assert.equal(h.state.stop.code, 'optimizer_model_unavailable');
  assert.equal(h.state.stop.reason, 'permission');
  if (rev !== undefined) assert.ok(h.state.revision > rev);
};

test('start reserves the optimizer identity before materializing a fresh, explicitly-routed child', async () => {
  const h = harness({ deferStart: true });
  const before = immutable(h.state), rev0 = h.state.revision;
  const signal = new AbortController().signal;
  const pending = h.runtime.start(h.root, signal);
  await flush();
  assert.equal(h.calls.starts.length, 1);
  const [{ options, reservedAtCall }] = h.calls.starts;
  // Reservation is persisted before startActivation is invoked.
  assert.match(options.childId, /^optimizer-/);
  assert.equal(reservedAtCall.optimizer.session_id, options.childId);
  assert.equal(reservedAtCall.optimizer.status, 'starting');
  assert.equal(reservedAtCall.optimizer.round, 1);
  assert.equal(reservedAtCall.optimizer.phase, 'optimize');
  assert.equal(reservedAtCall.optimizer.model_identity, 'Model A');
  assert.ok(reservedAtCall.revision > rev0);
  assert.equal(isCurrentOptimizer(reservedAtCall, options.childId), true, 'the child already has authority when it boots');
  assert.deepEqual(reservedAtCall.optimizer_history.map(r => r.session_id), [options.childId]);
  // Fresh backend, explicit model options, parent delivery.
  assert.deepEqual(h.calls.getProvider, ['spawn']);
  assert.equal(options.provider, 'spawn');
  assert.equal(options.delivery, 'parent');
  assert.equal(options.signal, signal);
  assert.equal(options.request.parent, h.root);
  assert.equal(options.request.cwd, 'C:/tasks/moe');
  assert.deepEqual(options.request.agentOptions, { provider: 'p1', model: 'model-a' });
  assert.match(options.label, /round-1-Model A/);
  assert.equal(options.request.prompt.length, 1);
  assert.equal(options.request.prompt[0].type, 'text');
  assert.equal(options.request.prompt[0].text, optimizerHandoff(reservedAtCall, 'C:/tasks/moe'));
  const keys = [...Object.keys(options), ...Object.keys(options.request)];
  assert.ok(!keys.some(k => /fork|inherit|history|transcript|messages/i.test(k)), `no context inheritance: ${keys}`);
  // Live identity and effort re-resolved against the root allowlist before launch.
  assert.ok(h.calls.allowedFor.every(s => s === h.root.session));
  assert.deepEqual(h.calls.info.map(c => `${c.provider}/${c.model}`), ['p1/model-a']);
  assert.deepEqual(h.calls.config.map(c => c.config), [{ provider: 'p1', model: 'model-a' }]);
  // Duplicate start while still materializing is denied.
  await assert.rejects(h.runtime.start(h.root), /already has an optimizer/);
  assert.equal(h.calls.starts.length, 1);
  h.activations[0].materialize.resolve();
  const out = await pending;
  assert.equal(out.status, 'started');
  assert.equal(out.round, 1);
  assert.equal(out.optimizer.session_id, options.childId);
  assert.equal(h.state.optimizer.status, 'running');
  await assert.rejects(h.runtime.start(h.root), /already has an optimizer/);
  assert.equal(h.calls.starts.length, 1);
  assert.deepEqual(immutable(h.state), before);
  await h.runtime.dispose();
});

test('result completion updates status and history; a finished round cannot start again', async () => {
  const h = harness();
  const out = await h.runtime.start(h.root);
  const id = out.optimizer.session_id;
  assert.equal(h.state.optimizer.status, 'running');
  h.activations[0].result.resolve({ stopReason: 'completed' });
  await flush();
  assert.equal(h.state.optimizer.status, 'finished');
  assert.equal(h.state.optimizer.stop_reason, 'completed');
  const hist = h.state.optimizer_history.find(r => r.session_id === id);
  assert.equal(hist.status, 'finished');
  assert.equal(hist.stop_reason, 'completed');
  await assert.rejects(h.runtime.start(h.root), /already has an optimizer/);
  await h.runtime.dispose();
  assert.deepEqual(h.calls.disposed, [], 'settled activations are not disposed again');
});

test('non-completed stop marks the optimizer failed and allows a replacement in the same round', async () => {
  const h = harness();
  const first = await h.runtime.start(h.root);
  h.activations[0].result.resolve({ stopReason: 'interrupted' });
  await flush();
  assert.equal(h.state.optimizer.status, 'failed');
  assert.equal(h.state.optimizer_history[0].status, 'failed');
  assert.equal(h.state.optimizer_history[0].stop_reason, 'interrupted');
  const second = await h.runtime.start(h.root);
  assert.equal(second.status, 'started');
  assert.notEqual(second.optimizer.session_id, first.optimizer.session_id);
  assert.equal(h.state.optimizer_history.length, 2);
  assert.equal(isOptimizerAuthor(h.state, first.optimizer.session_id), true, 'the failed child stays an author for self-certification checks');
  await h.runtime.dispose();
});

test('successive rounds get NEW children on DIFFERENT models (A -> B -> A) without changing the task', async () => {
  const h = harness();
  const before = immutable(h.state);
  const seen = [];
  for (let round = 1; round <= 3; round += 1) {
    const out = await h.runtime.start(h.root);
    assert.equal(out.status, 'started', `round ${round}: ${JSON.stringify(h.state.stop)}`);
    assert.equal(out.round, round);
    const { options } = h.calls.starts.at(-1);
    seen.push({ id: options.childId, identity: out.optimizer.model_identity, agentOptions: options.request.agentOptions });
    h.activations.at(-1).result.resolve({ stopReason: 'completed' });
    await flush();
    assert.deepEqual(immutable(h.state), before, `round ${round} must not change goal/budgets/golden`);
    h.settle();
  }
  assert.deepEqual(seen.map(s => s.identity), ['Model A', 'Model B', 'Model A']);
  assert.deepEqual(seen.map(s => s.agentOptions), [
    { provider: 'p1', model: 'model-a' }, { provider: 'p2', model: 'model-b', reasoningEffort: 'high' }, { provider: 'p1', model: 'model-a' }]);
  assert.equal(new Set(seen.map(s => s.id)).size, 3, 'every round is a new child session');
  assert.deepEqual(h.state.optimizer_history.map(r => [r.round, r.model_identity, r.status]),
    [[1, 'Model A', 'finished'], [2, 'Model B', 'finished'], [3, 'Model A', 'finished']]);
  assert.deepEqual(h.calls.config.map(c => c.config.reasoningEffort), [undefined, 'high', undefined]);
});

test('fallback only to another approved DIFFERENT model', async () => {
  // Three approved models: previous was A, B is down -> C (never A, never an unapproved route).
  const h = harness({ models: [ROW_A, ROW_B, ROW_C], unavailable: ['p2/model-b'],
    state: { last_optimizer_index: 0, last_optimizer_model: 'Model A' } });
  const out = await h.runtime.start(h.root);
  assert.equal(out.status, 'started');
  assert.equal(out.optimizer.model_identity, 'Model C');
  assert.deepEqual(h.calls.starts[0].options.request.agentOptions, { provider: 'p3', model: 'model-c' });
  assert.ok(!h.calls.info.some(c => c.model === 'model-a'), 'the previous model is never attempted');
  await h.runtime.dispose();
});

test('unavailable different model pauses with optimizer_model_unavailable instead of reusing the previous one', async () => {
  for (const variant of [
    { unavailable: ['p2/model-b'] },
    { allowed: [{ provider: 'p1', model: 'model-a' }] },
    { names: { 'p1/model-a': 'Model A', 'p2/model-b': 'Model B-renamed' } },
  ]) {
    const h = harness({ ...variant, state: { round: 2, last_optimizer_index: 0, last_optimizer_model: 'Model A',
      optimizer: { session_id: 'optimizer-old', round: 1, phase: 'optimize', status: 'finished', model_identity: 'Model A' },
      optimizer_history: [{ session_id: 'optimizer-old', round: 1, phase: 'optimize', status: 'finished', model_identity: 'Model A' }] } });
    const before = immutable(h.state), rev = h.state.revision;
    const out = await h.runtime.start(h.root);
    assertPaused(h, out, rev);
    assert.equal(out.round, 2);
    assert.equal(h.calls.starts.length, 0, JSON.stringify(variant));
    assert.equal(h.state.optimizer.session_id, 'optimizer-old', 'no new optimizer reserved');
    assert.equal(h.state.optimizer_history.length, 1);
    assert.deepEqual(immutable(h.state), before);
  }
});

test('missing fresh backend or model selection fails closed', async () => {
  const variants = [
    { subagents: false }, { subagents: 'noStart' },
    { backend: { inheritsParentContext: true } }, { backend: { capabilities: { agentOptions: false } } }, { backend: { capabilities: undefined } },
    { selection: false }, { llm: false },
  ];
  for (const variant of variants) {
    const h = harness(variant);
    const before = immutable(h.state), rev = h.state.revision;
    const out = await h.runtime.start(h.root);
    assertPaused(h, out, rev);
    assert.equal(h.calls.starts.length, 0, JSON.stringify(variant));
    assert.equal(h.state.optimizer, undefined, `no reservation for ${JSON.stringify(variant)}`);
    assert.deepEqual(immutable(h.state), before);
  }
  // Unknown provider name for the backend is equally closed.
  const h = harness();
  const rt = createOptimizerRuntime({ ctx: { get: n => n === 'subagents' ? { getProvider: () => undefined, startActivation: () => assert.fail('must not start') } : undefined },
    readState: () => structuredClone(h.state), writeState: (_r, s) => { h.state = structuredClone(s); }, rootDir: () => 'C:/tasks/moe', provider: 'fork' });
  assertPaused(h, await rt.start(h.root));
});

test('start refuses without a rotation table or outside PROFILE', async () => {
  for (const [state, error] of [
    [{ optimizer_models: [ROW_A] }, /optimizer_models confirmation is missing/],
    [{ optimizer_models: undefined }, /optimizer_models confirmation is missing/],
    [{ stage: 'IMPLEMENT' }, /only at PROFILE/],
    [{ status: 'BUDGET_EXHAUSTED', stage: 'STOP' }, /only at PROFILE/],
    [{ status: 'PAUSED', stage: 'STOP', stop: { code: 'human_stop' } }, /only at PROFILE/],
  ]) {
    const h = harness({ state });
    const snapshot = structuredClone(h.state);
    await assert.rejects(h.runtime.start(h.root), error);
    assert.equal(h.calls.starts.length, 0);
    assert.deepEqual(h.state, snapshot, 'refusal writes nothing');
  }
});

test('recovery from optimizer_model_unavailable restarts the same round with the same goal and budgets', async () => {
  const h = harness({ unavailable: ['p1/model-a', 'p2/model-b'] });
  assertPaused(h, await h.runtime.start(h.root));
  const before = immutable(h.state), round = h.state.round;
  h.state.profile = { stale: true }; h.state.analysis = { stale: true }; h.state.participants = { x: 1 }; h.state.evidence = { y: 2 };
  // The approved models become available again (no substitute model): same persisted state, healthy services.
  const h2 = harness({ state: structuredClone(h.state) });
  const out = await h2.runtime.start(h2.root);
  assert.equal(out.status, 'started');
  assert.equal(h2.state.status, 'RUNNING');
  assert.equal(h2.state.round, round);
  assert.equal(h2.state.profile, null);
  assert.equal(h2.state.analysis, null);
  assert.deepEqual(h2.state.participants, {});
  assert.deepEqual(h2.state.evidence, {});
  assert.deepEqual(immutable(h2.state), before);
  await h2.runtime.dispose();
});

test('no restart once the global wall budget is spent', async () => {
  const expired = Date.now() - 7_200_000;
  {
    const h = harness({ state: { started_at: expired, status: 'PAUSED', stage: 'STOP', stop: { reason: 'permission', code: 'optimizer_model_unavailable' } } });
    const snapshot = structuredClone(h.state);
    await assert.rejects(h.runtime.start(h.root), /Wall budget expired/);
    assert.equal(h.calls.starts.length, 0);
    assert.deepEqual(h.state, snapshot, 'recovery cannot reset the wall budget');
  }
  {
    // A RUNNING/PROFILE state whose wall budget elapsed must not get a fresh optimizer either.
    const h = harness({ state: { started_at: expired } });
    const outcome = await h.runtime.start(h.root).then(v => v, e => e);
    assert.equal(h.calls.starts.length, 0, `launched an optimizer after the wall cap: ${JSON.stringify(outcome)}`);
    assert.equal(h.state.started_at, expired);
    assert.equal(h.state.max_wall_seconds, 3600);
  }
});

test('activation failure pauses without substitution and settles the reservation everywhere', async () => {
  const h = harness({ startFails: true });
  const before = immutable(h.state);
  const out = await h.runtime.start(h.root);
  assertPaused(h, out);
  assert.equal(h.calls.starts.length, 1, 'no second model is tried after a materialization failure');
  assert.equal(h.state.optimizer.status, 'failed');
  assert.deepEqual(immutable(h.state), before);
  assert.equal(h.state.optimizer_history.at(-1).status, 'failed', 'history must not keep a phantom "starting" optimizer');
});

test('rejected activation result marks the optimizer failed', async () => {
  const h = harness();
  const out = await h.runtime.start(h.root);
  h.activations[0].result.reject(new Error('child crashed'));
  await flush();
  assert.equal(h.state.optimizer.session_id, out.optimizer.session_id);
  assert.equal(h.state.optimizer.status, 'failed');
  assert.equal(h.state.optimizer_history.at(-1).status, 'failed', 'history must record the crashed optimizer');
  await h.runtime.dispose();
  assert.deepEqual(h.calls.disposed, []);
});

test('dispose stops only live optimizer activations, once', async () => {
  const h = harness();
  const first = await h.runtime.start(h.root);
  h.activations[0].result.resolve({ stopReason: 'completed' });
  await flush();
  h.settle();
  const second = await h.runtime.start(h.root);
  await h.runtime.dispose();
  assert.deepEqual(h.calls.disposed, [second.optimizer.session_id]);
  assert.notEqual(first.optimizer.session_id, second.optimizer.session_id);
  await h.runtime.dispose();
  assert.deepEqual(h.calls.disposed, [second.optimizer.session_id], 'second dispose is a no-op');
});
