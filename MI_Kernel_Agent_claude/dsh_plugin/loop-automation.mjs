// Host-driven progression, not an extra planning agent. GoalService is the UI/runtime
// anchor; only independent verifier tools supply correctness and timing verdicts.
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { loopPath, settleLoop, kernelIdentity, enforceWallCap, HUMAN_POLICY, methodBrief, validateCodegen, isDropped } from './round-loop.mjs';
import { loadRegistry, readResult } from './branches.mjs';
import { rotationEnabled } from './optimizer-rotation.mjs';
import { syncRoundProgress, readRoundProgress, progressPaths } from './round-progress.mjs';

const sameBuild = (a, b) => a?.commit === b?.commit && a?.code_object_sha256 === b?.code_object_sha256;
const modelKey = x => String(x).toLowerCase().replace(/[^a-z0-9]+/g, '');
const terminal = s => ['finished', 'failed', 'interrupted'].includes(s);
export function directResumeText(text) { return /^\s*(?:MI-LOOP-RESUME\b|resume\b|continue\b|继续(?:任务|优化|执行)?(?:\s|[。！!]|$)|恢复(?:任务|优化|执行)?(?:\s|[。！!]|$))/i.test(text); }
export function frozenCandidates(state, registry, rootDir) {
  const handoff = state.optimizer?.handoff;
  const ids = handoff?.candidate_ids ?? (state.analysis?.proposals ?? []).filter(p => !isDropped(p)).map(p => p.id);
  let explicit = handoff?.candidates ?? [];
  if (handoff?.manifest_path) {
    const path = isAbsolute(handoff.manifest_path) ? handoff.manifest_path : resolve(rootDir, handoff.manifest_path);
    if (path.replace(/\\/g, '/').toLowerCase().includes('/records/sealed')) throw new Error('A handoff manifest must be public, never sealed test data');
    // A manifest that is not JSON (e.g. a markdown narrative) or lists nothing must not discard the inline candidates.
    if (existsSync(path)) { try { const m = JSON.parse(readFileSync(path, 'utf8')); const fromManifest = Array.isArray(m) ? m : (m.candidates ?? m.frozen_candidates ?? []); if (Array.isArray(fromManifest) && fromManifest.length) explicit = fromManifest; } catch { /* keep inline candidates */ } }
  }
  const frozen = [], incomplete = [], failures = [], reasons = {};
  for (const id of ids) {
    const entry = registry.branches[id], result = entry?.round === state.round ? readResult(entry.resultFile) : { missing: true };
    const descriptor = explicit.find(d => (d.id ?? d.candidate_id ?? d.kernel?.id) === id);
    const data = descriptor ?? (result.invalid ? null : result.data);
    if (!data || (data.status && data.status !== 'FROZEN')) {
      if (data && ['FAILED', 'REJECTED', 'KILLED', 'BLOCKED'].includes(data.status)) failures.push({ id, status: data.status, summary: data.summary, block_kind: data.block_kind });
      else incomplete.push(id);
      continue;
    }
    try {
      if (data.candidate_id !== undefined && data.candidate_id !== id) throw new Error('result candidate id mismatch');
      const kernel = kernelIdentity(data.kernel ?? { id, commit: data.commit, code_object_sha256: data.code_object_sha256 });
      if (kernel.id !== id) throw new Error('handoff kernel id mismatch');
      // Same codegen rule as handoff, also for manifest/result.json descriptors (required unless bootstrap or legacy policy).
      let codegen;
      try { codegen = validateCodegen({ ...data, id }, state, rootDir); } catch (error) { reasons[id] = String(error?.message ?? error); throw error; }
      frozen.push({ id, kernel, worktree: data.worktree ?? entry?.worktree ?? rootDir, branch: data.branch ?? entry?.branch ?? null,
        result_file: entry?.resultFile ?? null, artifacts: data.artifacts ?? [], summary: data.summary ?? '', ...codegen });
    } catch { incomplete.push(id); }
  }
  // reasons (only when present) name the codegen rule a descriptor failed, so the repair message can say what to add.
  return { frozen, incomplete, failures, ...(Object.keys(reasons).length ? { reasons } : {}) };
}
/** Pure text of the fresh independent verifier's prompt (no state change). `rootDir` is the task root path. */
export function verifierBrief(state, candidates, rootDir) {
  return [
    `ROUND_VERIFIER phase ${state.phase}, round ${state.round}. You are a FRESH independent verifier, never the optimizer or writer.`,
    `Root ${rootDir}; immutable objective ${state.objective}; ONLY ${state.target_gfx}/${state.wiki_arch}; spec ${state.spec_revision}; golden ${state.golden_revision}.`,
    `Frozen candidates: ${JSON.stringify(candidates)}; native baseline ${JSON.stringify(state.native_baseline)}; targets ${JSON.stringify(state.targets)}.`,
    ...(state.skill_requirements ? [`MANDATORY METHODS (own receipts, skills root ${state.skills_root ?? 'MI_Kernel_Agent/skills'}): call mi_skill for ${state.skill_requirements.verifier.join(', ')} before record_evidence, then use their scripts for timing/profile analysis; the DSH skill tool or a parent load does not count.`] : []),
    'Read your own exact-arch measurement pages with mi_wiki (purpose measurement). Load gpu-lock and the matching profiling/timing skills before shared GPU commands. Honor approved node/devices and budgets.',
    ...(state.bootstrap?.status === 'BUILD' ? [`BOOTSTRAP round 0: no champion exists. Candidate "${state.bootstrap.candidate_id}" is the functional kernel. Build or reuse the hidden golden from the pinned golden package (once per spec revision, sealed), run the hidden gate on this exact binary, and measure it with the frozen performance basis for every bucket. ${state.bootstrap.native_required ? 'ALSO measure the pinned native baseline with the same harness and report native_latency_ns per bucket in record_evidence (required). ' : 'No separate native baseline is pinned: the functional kernel is the comparison baseline. '}Call record_evidence for kernel id "${state.bootstrap.candidate_id}" with the exact frozen commit/code_object_sha256. A profile is optional here. A FAIL returns only public case ids/error class; the next fresh optimizer on a different model retries.`] : []),
    `Use the frozen hidden golden gate from the approved task root. Check actual binary/commit identity and V0-V6. ${state.measurement_protocol ? `PERFORMANCE BASIS (frozen at intake): run ${state.bootstrap?.status === 'BUILD' && !state.bootstrap.native_required ? 'the candidate' : 'the candidate and the pinned native baseline'} through ${state.measurement_protocol.harness}(testGraph=True, num_iters=${state.measurement_protocol.num_iters}, num_warmup=${state.measurement_protocol.num_warmup}, num_rotate_args=${state.measurement_protocol.num_rotate_args}) from aiter ${state.measurement_protocol.aiter_commit}; the call must be graph-capturable. Save the raw harness output and pass it as measurement_log; latency_ns is its avg us/iter x 1000 per bucket. Only PASS gets VALID timing. rocprof/PMC/ATT/SPM runs are diagnosis only and never rank. State that avg sums device-kernel time so inter-kernel idle gaps are outside it.` : 'Only PASS receives VALID unprofiled paired timing and candidate profile; profiled latency never ranks.'} Unknown/unavailable data is explicit, never zero.`,
    `For EACH candidate call mi_loop record_evidence with current round/spec/golden, EXACT frozen kernel identity, correctness, measurement, mechanism, latency_ns, actual evidence_path and ${state.bootstrap?.status === 'BUILD' ? 'optionally profile_path' : 'profile_path or a specific unavailable reason'}. Do not merely write a chat verdict or a report file without recording it.`,
    ...methodBrief(state, 'verifier'),
    'Do not alter candidate code/golden/tolerances. Public error returns only case IDs, V family, error class and public reproducer, never hidden input values. Finish only after all owned GPU/jobs settle. Parent host driver automatically settles and starts the next model, so no human should operate these tools.',
    `${HUMAN_POLICY} You are the verifier: decide measurement details within the frozen protocol (case order, retries of a failed run, which diagnostics to attach) yourself, log each with mi_loop decision (loop-cli: decision), and ask nothing.`,
  ].join('\n');
}
export function createLoopAutomation({ ctx, readState, writeState, rootDir, optimizerRuntime, provider = 'spawn', repairLimit = 2, enabled = true, approvalOf }) {
  if (!Number.isSafeInteger(repairLimit) || repairLimit < 0) throw new Error('protocolRepairLimit must be a non-negative safe integer');
  const drivers = new Map(), liveVerifiers = new Map();
  const goals = () => ctx.get?.('goals') ?? ctx.goals;
  const subagents = () => ctx.get?.('subagents');
  const stateFor = root => {
    if (!drivers.has(root)) drivers.set(root, { requested: false, run: null, closed: false, abort: new AbortController() });
    return drivers.get(root);
  };
  const save = (root, state) => { state.revision += 1; writeState(root, state); };
  const progress = root => { const s = readState(root); return s && syncRoundProgress(rootDir(root), s, loadRegistry(rootDir(root)), { live: id => Boolean(ctx.agents?.get(id)?.status !== 'idle' && ctx.agents?.get(id)) }); };
  const bindGoal = (root, state, allowResume = false) => {
    const service = goals();
    if (!service?.get || !service?.create) throw new Error('Automatic loop requires DSH GoalService; it cannot claim continuation from a file ledger alone');
    let goal = service.get(root);
    if (!goal || goal.phase === 'complete') goal = service.create(root, { objective: state.objective, ...(state.max_goal_rounds ? { maxGoalRounds: state.max_goal_rounds } : {}) });
    if (goal.objective !== state.objective) throw new Error('Existing runtime goal differs from the approved loop objective; do not silently replace it');
    if (allowResume && (goal.phase !== 'active' || goal.activation !== 'armed')) {
      if (goal.roundsStarted >= goal.maxGoalRounds) throw new Error('Runtime goal continuation budget is exhausted; resume cannot expand it');
      goal = service.resume(root, { id: goal.id, revision: goal.revision });
    }
    state.runtime_goal = { id: goal.id, revision: goal.revision, objective: goal.objective, phase: goal.phase, activation: goal.activation, max_goal_rounds: goal.maxGoalRounds };
    return goal;
  };
  const readyGoal = root => { const s = readState(root), g = goals()?.get?.(root); return s && g?.objective === s.objective && g.phase === 'active' && g.activation === 'armed'; };
  const disarmBound = (root, state) => {
    const g = goals()?.get?.(root);
    if (g?.objective === state.objective) goals()?.disarm?.(root);
    if (state.status !== 'RUNNING') for (const actor of [state.optimizer, state.verifier].filter(Boolean)) {
      if (!terminal(actor.status)) subagents()?.interrupt?.(actor.session_id, { kind: 'ancestor', agent: root });
    }
  };
  const stop = (root, state, reason, code, detail) => {
    state.status = 'PAUSED'; state.stage = 'STOP'; state.stop = { reason, code, detail, approval_at_stop: approvalOf?.(root) ?? state.models_approval ?? state.approval }; save(root, state);
    disarmBound(root, state); progress(root);
  };
  const owners = (state, registry) => new Set([state.optimizer?.session_id, state.verifier?.session_id,
    ...Object.values(registry.branches).filter(b => b.round === state.round).map(b => b.workerId)].filter(Boolean));
  const pendingJobs = (state, registry) => {
    const jobs = ctx.get?.('jobs');
    if (!jobs?.list) return [];
    return [...owners(state, registry)].flatMap(owner => jobs.list(owner).filter(j => String(j.owner) === String(owner) && ['running', 'stopping'].includes(j.status))).map(j => ({ id: j.id, owner: j.owner, status: j.status }));
  };
  const repair = async (root, state, kind, detail) => {
    state.driver ??= { mode: 'automatic', repairs: {} }; state.driver.repairs ??= {};
    const count = state.driver.repairs[kind] ?? 0, actor = kind === 'optimizer' ? state.optimizer : state.verifier;
    if (count >= repairLimit || !actor?.session_id || !subagents()?.sendMessage) return false;
    state.driver.repairs[kind] = count + 1; state.driver.status = `repairing-${kind}`; actor.status = 'repairing'; save(root, state);
    try {
      await optimizerRuntime.resolveModels(root, [{ provider: actor.provider, model: actor.model, model_identity: actor.model_identity, resolved_name: actor.resolved_name,
        ...(actor.reasoning_effort ? { reasoning_effort: actor.reasoning_effort } : {}) }], stateFor(root).abort.signal, 1);
      await subagents().sendMessage(root, actor.session_id, [{ type: 'text', text: `Same approved phase ${state.phase}, round ${state.round}; protocol repair ${count + 1}/${repairLimit}. ${detail}\nDo not ask the human for routine handoff/tool work. Keep goal/golden/targets/budgets fixed. Finish after all owned jobs settle.` }], { signal: stateFor(root).abort.signal });
      // sendMessage cold-resumes a direct child. Observe its whole owned subtree,
      // not merely a transient idle Agent, before treating that repair as finished.
      void subagents().waitForChildren(root).then(() => {
        const latest = readState(root), a = kind === 'optimizer' ? latest.optimizer : latest.verifier;
        if (a?.session_id === actor.session_id && a.status === 'repairing') { a.status = 'finished'; save(root, latest); }
        api.request(root, `${kind}-repair-finished`);
      }, () => api.request(root, `${kind}-repair-failed`));
      return true;
    } catch { actor.status = 'failed'; save(root, state); return false; }
  };
  const closeBootstrapAttempt = async (root, state, detail) => {
    const b = state.bootstrap;
    state.history.push({ round: 0, phase: state.phase, bootstrap: true, optimizer: state.optimizer ? { ...state.optimizer } : null, profile: null, analysis: state.analysis,
      evidence: Object.values(state.evidence), champion: state.champion, met: false, outcome: 'protocol-incomplete', note: detail, settled_at: Date.now() });
    if (state.optimizer) { state.previous_round_model = state.optimizer.model_identity; state.last_optimizer_model = state.optimizer.model_identity; state.last_optimizer_index = state.optimizer.index; }
    b.attempts += 1;
    if ((Date.now() - state.started_at) / 1000 >= state.max_wall_seconds) { state.status = 'BUDGET_EXHAUSTED'; state.stage = 'STOP'; }
    else if (b.attempts >= b.max_attempts) { state.status = 'PAUSED'; state.stage = 'STOP'; state.stop = { reason: 'budget', code: 'bootstrap-baseline-failed', detail: `No functional baseline was established after ${b.attempts} bootstrap attempts (${detail}).`, approval_at_stop: approvalOf?.(root) ?? state.models_approval ?? state.approval }; }
    else { state.evidence = {}; state.participants = {}; state.optimizer = null; state.verifier = null; state.reference_reads = 0; state.author_model_routes = []; state.driver = { mode: 'automatic', repairs: {}, status: 'bootstrap-retry' }; }
    save(root, state); progress(root);
    if (state.status === 'RUNNING') { await optimizerRuntime.start(root, stateFor(root).abort.signal); api.request(root, 'bootstrap-retry'); }
    else disarmBound(root, state);
  };
  const closeIncomplete = async (root, state, detail) => {
    if (state.bootstrap?.status === 'BUILD') return closeBootstrapAttempt(root, state, detail);
    state.history.push({ phase: state.phase, round: state.round, optimizer: state.optimizer ? { ...state.optimizer } : null, profile: state.profile,
      analysis: state.analysis, evidence: Object.values(state.evidence), champion: state.champion, met: false, outcome: 'protocol-incomplete', note: detail, settled_at: Date.now() });
    if (state.optimizer) { state.previous_round_model = state.optimizer.model_identity; state.last_optimizer_model = state.optimizer.model_identity; state.last_optimizer_index = state.optimizer.index; }
    if (state.round >= state.max_rounds || (Date.now() - state.started_at) / 1000 >= state.max_wall_seconds) { state.status = 'BUDGET_EXHAUSTED'; state.stage = 'STOP'; }
    else { state.round += 1; state.stage = 'PROFILE'; state.profile = null; state.analysis = null; state.evidence = {}; state.participants = {}; state.optimizer = null; state.verifier = null; state.reference_reads = 0; state.author_model_routes = []; state.driver = { mode: 'automatic', repairs: {}, status: 'next-round' }; }
    save(root, state); progress(root);
    if (state.status === 'RUNNING') { await optimizerRuntime.start(root, stateFor(root).abort.signal); api.request(root, 'next-round'); }
    else disarmBound(root, state);
  };
  const startVerifier = async (root, state, candidates) => {
    let route;
    for (const r of state.verification_models ?? state.optimizer_models) {
      if (modelKey(r.model_identity) === modelKey(state.optimizer?.model_identity) || modelKey(r.model) === modelKey(state.optimizer?.model)
        || (state.author_model_routes ?? []).some(a => modelKey(a.model) === modelKey(r.model))) continue;
      try { [route] = await optimizerRuntime.resolveModels(root, [r], stateFor(root).abort.signal, 1); break; } catch { /* only approved routes */ }
    }
    if (!route) { stop(root, state, 'permission', 'verification-model-unavailable', 'No approved independent verifier model is available for this round'); return; }
    const service = subagents(), backend = service?.getProvider?.(provider);
    if (!backend || backend.inheritsParentContext || !backend.capabilities?.agentOptions) throw new Error('Fresh independent verification backend unavailable');
    const current = readState(root);
    if (!readyGoal(root) || current.round !== state.round || current.optimizer?.session_id !== state.optimizer?.session_id) return;
    const id = `verifier-${randomUUID()}`;
    state.verifier = { session_id: id, phase: state.phase, round: state.round, status: 'starting', candidates, ...route };
    state.verifier_ids.push(id); state.driver.status = 'verifying'; save(root, state); // authority before materialization
    const prompt = verifierBrief(state, candidates, rootDir(root));
    try {
      const activation = await service.startActivation({ provider, childId: id, label: `verify-r${state.round}`, request: { parent: root, cwd: rootDir(root), prompt: [{ type: 'text', text: prompt }],
        agentOptions: { provider: route.provider, model: route.model, ...(route.reasoning_effort ? { reasoningEffort: route.reasoning_effort } : {}) } }, signal: stateFor(root).abort.signal, delivery: 'parent' });
      liveVerifiers.set(id, activation);
      const latest = readState(root); if (latest.verifier?.session_id === id) { latest.verifier.status = 'running'; save(root, latest); }
      activation.result.then(result => {
        liveVerifiers.delete(id); const latest = readState(root);
        if (latest.verifier?.session_id === id) { latest.verifier.status = result.stopReason === 'completed' ? 'finished' : 'failed'; latest.verifier.stop_reason = result.stopReason; save(root, latest); }
        api.request(root, 'verifier-finished');
      }, () => { liveVerifiers.delete(id); const latest = readState(root); if (latest.verifier?.session_id === id) { latest.verifier.status = 'failed'; save(root, latest); } api.request(root, 'verifier-failed'); }).catch(e => ctx.logger?.warn?.(`verification tracking: ${String(e)}`));
    } catch { const latest = readState(root); stop(root, latest, 'permission', 'verification-start-failed', 'Confirmed verifier could not start; restore approved route, do not substitute evidence'); }
  };
  const tick = async root => {
    let state = readState(root); if (!state || !enabled) return;
    state.driver ??= { mode: 'automatic', repairs: {} };
    progress(root);
    if (enforceWallCap(state)) { save(root, state); disarmBound(root, state); progress(root); return; }
    if (state.status !== 'RUNNING') { disarmBound(root, state); return; }
    if (state.driver.status === 'initializing') return;
    if (!readyGoal(root)) return; // human pause/restart disarming is never overridden
    if (!rotationEnabled(state)) { stop(root, state, 'permission', 'optimizer-model-confirmation-required', 'Confirm model table once before automatic optimization'); return; }
    const registry = loadRegistry(rootDir(root)), jobs = pendingJobs(state, registry);
    if (jobs.length) { state.driver.status = 'waiting-owned-jobs'; state.driver.waiting_jobs = jobs; save(root, state); return; }
    state.driver.waiting_jobs = [];
    const bootstrapping = state.bootstrap?.status === 'BUILD';
    if ((state.stage === 'PROFILE' || bootstrapping) && !state.optimizer) { await optimizerRuntime.start(root, stateFor(root).abort.signal); return; }
    if (!terminal(state.optimizer?.status)) return;
    if (state.stage !== 'IMPLEMENT_VERIFY') {
      if (await repair(root, state, 'optimizer', 'You ended before the required PROFILE/own wiki/analyze stage. Complete those tool calls and frozen handoff in this same round.')) return;
      await closeIncomplete(root, state, 'Optimizer did not produce an implementation-ready round after bounded repair'); return;
    }
    if (state.analysis?.no_implementable_route && !state.verifier) { await settleAndAdvance(root, state); return; } // every proposal dropped by its estimate: no handoff, no verifier
    const resolved = frozenCandidates(state, registry, rootDir(root));
    const hardBlock = resolved.failures.find(f => ['permission', 'safety', 'budget'].includes(f.block_kind));
    if (hardBlock) { stop(root, state, hardBlock.block_kind, 'candidate-hard-boundary', hardBlock.summary ?? hardBlock.id); return; }
    if (!resolved.frozen.length || resolved.incomplete.length) {
      if (await repair(root, state, 'optimizer', `Supply mi_loop handoff with frozen candidates (id, commit, code_object_sha256, worktree/artifacts) or a public manifest/result.json. Missing: ${resolved.incomplete.join(', ') || 'no verifiable frozen candidate'}${Object.keys(resolved.reasons ?? {}).length ? ` (${Object.entries(resolved.reasons).map(([id, r]) => `${id}: ${r}`).join('; ')})` : ''}. Do not fabricate a build, a codegen record or PASS.`)) return;
      if (!resolved.frozen.length) { await closeIncomplete(root, state, 'No frozen candidate after bounded handoff repair; not a performance/mechanism negative'); return; }
      state.driver.unevaluated_candidates = resolved.incomplete;
    }
    if (!state.verifier) { await startVerifier(root, state, resolved.frozen); return; }
    if (!terminal(state.verifier.status)) return;
    const inadmissible = Object.entries(state.evidence).filter(([id, e]) => {
      const c = state.verifier.candidates.find(candidate => candidate.id === id);
      return !c || e.actor_id !== state.verifier.session_id || e.kernel?.id !== id || !sameBuild(e.kernel, c.kernel);
    });
    if (inadmissible.length) {
      state.driver.rejected_evidence = inadmissible.map(([id, e]) => ({ id, actor_id: e.actor_id, reason: 'not current independent verifier / frozen identity mismatch' }));
      for (const [id] of inadmissible) delete state.evidence[id];
      save(root, state);
    }
    const missing = state.verifier.candidates.filter(c => !state.evidence[c.id] || state.evidence[c.id].actor_id !== state.verifier.session_id || !sameBuild(state.evidence[c.id].kernel, c.kernel));
    if (missing.length) {
      if (await repair(root, state, 'verifier', `Record EACH missing independent verdict via mi_loop record_evidence, not just chat: ${JSON.stringify(missing)}. Use actual artifacts, own measurement wiki receipts, no invented timings.`)) return;
      if (!Object.values(state.evidence).some(e => e.actor_id === state.verifier.session_id)) { await closeIncomplete(root, state, 'Verifier ended without admissible independent evidence after bounded repair'); return; }
      state.driver.unevaluated_candidates = missing.map(c => c.id);
    }
    await settleAndAdvance(root, state);
  };
  const settleAndAdvance = async (root, state) => {
    const outcome = settleLoop(state); state.driver.status = state.status === 'RUNNING' ? 'next-round' : 'stopped';
    state.verifier = null; state.driver.repairs = {}; // new round, or a bootstrap retry: a fresh verifier next time
    save(root, state); progress(root);
    if (outcome.status === 'RUNNING') { await optimizerRuntime.start(root, stateFor(root).abort.signal); api.request(root, 'next-round'); }
    else disarmBound(root, state); // MET awaits existing review/human acceptance, not automatic G5/G7
  };
  const api = {
    enabled,
    async initialize(root) {
      if (!enabled) return;
      const state = readState(root); state.driver = { mode: 'automatic', status: 'initializing', repairs: {} }; save(root, state);
      let goal;
      try { goal = bindGoal(root, state); } catch (error) { stop(root, state, 'permission', 'runtime-goal-conflict', String(error.message ?? error)); throw error; }
      save(root, state); progress(root);
      if (goal.phase !== 'active' || goal.activation !== 'armed') throw new Error('Runtime goal is paused/disarmed; a direct human resume is required before starting optimization');
      const first = await optimizerRuntime.start(root, stateFor(root).abort.signal);
      const latest = readState(root); latest.driver.status = 'waiting-optimizer'; save(root, latest); progress(root);
      api.request(root, 'initialized'); return { first_optimizer: first, runtime_goal: latest.runtime_goal };
    },
    mayRun(root) { return !enabled || readyGoal(root); },
    assertNoOwnedJobs(root) { const s = readState(root), active = pendingJobs(s, loadRegistry(rootDir(root))); if (active.length) throw new Error('Handoff must wait for owned jobs: ' + active.map(j => j.id).join(', ')); },
    onJob(event) {
      if (!['settled', 'registered', 'stopping'].includes(event.type) || !event.job?.owner) return;
      for (const root of drivers.keys()) { const s = readState(root); if (s && owners(s, loadRegistry(rootDir(root))).has(String(event.job.owner))) api.request(root, 'owned-job-event'); }
    },
    onGoal(root) {
      const g = goals()?.get?.(root), s = readState(root);
      if (s && g?.objective === s.objective && ['paused', 'blocked'].includes(g.phase)) for (const id of [s.optimizer?.session_id, s.verifier?.session_id].filter(Boolean)) subagents()?.interrupt?.(id, { kind: 'ancestor', agent: root });
      return api.request(root, 'goal-change');
    },
    beforeStart(root) { if (enabled && !readyGoal(root)) throw new Error('Automatic optimization cannot start while its runtime goal is absent, paused or disarmed'); },
    async resume(root, options = {}) {
      if (!enabled) return;
      const state = readState(root); if (!state) throw new Error('No initialized loop to resume');
      if ((Date.now() - state.started_at) / 1000 >= state.max_wall_seconds || state.status === 'BUDGET_EXHAUSTED') throw new Error('Approved budget is exhausted; resume does not reset it');
      const ordinary = ['optimizer_model_unavailable', 'optimizer-model-confirmation-required', 'verification-start-failed', 'verification-model-unavailable', 'runtime-goal-conflict', 'automatic-driver-error'].includes(state.stop?.code) || state.stop?.reason === 'human_pause';
      const renewed = options.resolved_stop_code === state.stop?.code && approvalOf?.(root) && approvalOf(root) !== (state.stop?.approval_at_stop ?? state.models_approval ?? state.approval);
      if (state.status === 'PAUSED' && !ordinary && !renewed) throw new Error('Resolve the permission/safety boundary, obtain renewed human G0/G1, and name resolved_stop_code; resume alone is not hardware authority');
      bindGoal(root, state, true);
      state.driver ??= { mode: 'automatic', repairs: {} }; state.driver.status = 'resuming';
      if (state.stop?.code === 'verification-start-failed' && state.verifier) {
        state.verifier_ids = state.verifier_ids.filter(id => id !== state.verifier.session_id);
        state.verifier = null; // a child that never materialized is retried fresh, not messaged as finished
      }
      if (state.status === 'PAUSED' && renewed && state.stop?.code === 'bootstrap-baseline-failed' && state.bootstrap) {
        // A renewed human decision grants a fresh set of bootstrap attempts; never reuse the stale failed handoff.
        state.bootstrap.attempts = 0; state.optimizer = null; state.verifier = null; state.evidence = {}; state.participants = {}; state.author_model_routes = [];
      }
      if (state.status === 'PAUSED' && (ordinary || renewed)) {
        state.stop = undefined;
        state.status = 'RUNNING'; state.stage = state.analysis ? 'IMPLEMENT_VERIFY' : 'PROFILE';
        if (state.verifier?.status === 'starting') state.verifier.status = 'failed';
      }
      save(root, state); return api.request(root, 'human-resume');
    },
    context(root) {
      if (!enabled) return '';
      const s = readState(root); if (!s) return '';
      const g = goals()?.get?.(root), paths = progressPaths(rootDir(root), root.id);
      return `Runtime goal: ${g ? `${g.id} [${g.phase}/${g.activation}]` : 'MISSING (do not claim automatic continuation)'}. Host driver: ${s.driver?.status ?? 'pending'}; round ${s.round}/${s.max_rounds}.\nPer-round code/evidence progress: ${paths.markdown}; detailed ${paths.json}. Root does not manually operate verification/settlement. Human pause/restart disarming requires direct resume.`;
    },
    describe(root) {
      const state = readState(root); if (!state) return null;
      const goal = goals()?.get?.(root);
      return { runtime_goal: goal ? { id: goal.id, revision: goal.revision, objective: goal.objective, phase: goal.phase, activation: goal.activation, rounds_started: goal.roundsStarted, max_goal_rounds: goal.maxGoalRounds } : null,
        automatic: enabled, driver: state.driver ?? null, progress: progressPaths(rootDir(root), root.id), round_progress: readRoundProgress(rootDir(root), root.id)?.round_index ?? [] };
    },
    sync(root) { return enabled ? progress(root) : null; },
    request(root, reason = 'event') {
      if (!enabled || !root) return Promise.resolve(); const d = stateFor(root); if (d.closed) return Promise.resolve();
      d.requested = true;
      if (d.run) return d.run;
      d.run = (async () => { while (d.requested && !d.closed) { d.requested = false; try { await tick(root); } catch (error) {
        const state = readState(root); if (state) stop(root, state, 'permission', 'automatic-driver-error', `Automatic driver could not safely advance: ${String(error.message ?? error)}`);
        ctx.logger?.warn?.(`single-loop automatic driver (${reason}): ${String(error)}`);
      } } })().finally(() => { d.run = null; });
      return d.run;
    },
    close(root) { const d = drivers.get(root); if (d) { d.closed = true; d.abort.abort(); } },
    async dispose() { for (const d of drivers.values()) { d.closed = true; d.abort.abort(); } await Promise.allSettled([...liveVerifiers.values()].map(a => a.dispose())); await Promise.allSettled([...drivers.values()].map(d => d.run)); liveVerifiers.clear(); drivers.clear(); },
  };
  return api;
}
