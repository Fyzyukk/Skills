// Scoped DSH adapters: root controls immutable state; a fresh confirmed optimizer authors each round.
import { LOOP_ACTIONS, initLoop, saveLoop, retrieveWiki, recordWiki, handleLoopAction,
  conciseStatus, validateInitExtras, persistWikiAnswer, readSkill, recordSkill, skillRequirements, skillNeeds, appendDecision, participantRole, validateHandoff } from './round-loop.mjs';
import { rotationEnabled, isCurrentOptimizer, isOptimizerAuthor } from './optimizer-rotation.mjs';
import { resolve } from 'node:path';

const output = { schema: { type: 'object', properties: {}, additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] };
const ARCH_OF = { gfx940: 'mi300', gfx941: 'mi300', gfx942: 'mi300', gfx950: 'mi350', gfx1250: 'mi400' };
const modelKey = value => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '');
export function roundTools({ root, owner, ctx, rootDir, wikiRoot, stateOf, approved, authorOf, pinRoot, phase2Approval,
  sealedPath = 'records/sealed', skillsRoot, requireSkillReceipts = true, optimizerRuntime, requireOptimizerRotation = true, automation, humanResumeAuthorized }) {
  const actor = exec => { if (exec.agent !== owner) throw new Error('Round tool must be called from its registered agent scope'); return String(owner.id); };
  const isRoot = () => owner === root;
  const checkVerifierModel = async (state, verifier, signal) => {
    if (!rotationEnabled(state)) return;
    const options = verifier.options ?? {};
    const llm = ctx.get?.('llm') ?? ctx.llm;
    const info = await llm.resolveModelInfo(options.provider, options.model, signal);
    const pool = state.verification_models ?? state.optimizer_models;
    const current = state.optimizer;
    if (current && (modelKey(info.name) === modelKey(current.resolved_name ?? current.model_identity) || modelKey(info.id) === modelKey(current.model))) {
      throw new Error('Independent verification must use a different confirmed model from this round optimizer, never the author or its aliases');
    }
    if (!pool.some(r => r.provider === options.provider && r.model === options.model)) throw new Error('Verifier model was not confirmed in the intake verification_models pool');
    if ((state.author_model_routes ?? []).some(r => modelKey(r.model) === modelKey(info.id))) throw new Error('Verifier model matches a model that authored this round\'s code');
  };
  return [{
    name: 'mi_loop',
    description: 'Fixed rounds with intake-confirmed model rotation. init (root, after human G0/G1; with a verified functional kernel, or with bootstrap) data: objective,target_gfx,spec_revision,golden_revision,bootstrap? (true or {max_attempts}: NO functional kernel yet; omit functional_kernel/functional_latency_ns and round 0 builds it with a fresh optimizer plus an independent verifier; targets[].baseline_ns may then be omitted and is measured; a pinned native_baseline must be measured and reported as native_latency_ns),'
      + 'functional_kernel:{id,commit,code_object_sha256},targets:[{bucket,baseline_ns,max_ns,weight?}],max_rounds,max_wall_seconds,'
      + 'optimizer_models:[at least TWO {provider,model,model_identity?,reasoning_effort?}],verification_models?:[{provider,model,model_identity?,reasoning_effort?}],native_baseline?,functional_latency_ns?,architecture_review_after?,min_improvement_fraction?,reference_source_roots?,reference_read_limit?,measurement_protocol?:{harness:"aiter.test_common.perftest",testGraph:true,aiter_commit,num_iters?,num_warmup?,num_rotate_args?,profile_warm_iters?} (the frozen performance-ranking basis),estimate_policy?:"required"(default for new loops)|"optional"(legacy escape hatch; states without the field behave as optional). '
      + 'init automatically creates/binds the actual runtime goal and starts a FRESH optimizer. The automatic driver tracks edits, verifies/settles/rotates without root model tool calls. progress shows durable per-round state; resume requires a direct human request. Root controls goal/permissions only. Assigned optimizer alone calls profile/analyze/handoff. '
      + 'profile data:{kernel,status:"observed"|"unavailable",path,analysis_path? (required for observed when skill methods are enforced: output of rocprof-report/capture_check on the capture),fallback?}. analyze data:{summary,proposals:[{id,origin?:"wiki"|"profile",mechanism,expected_effect,falsifier,wiki_ids,'
      + 'estimate:{bucket_class:"latency"|"throughput"|"mixed"|"unknown",critical_path,resource_bound:{resource,basis}|"unknown",bound_ns:number|null,bound_basis:"<own same-arch wiki ids or measurement artifact path>"|"unknown",unknown_reason?,vs_baseline:"worse"|"comparable"|"better"|"unknown",decision:"implement"|"drop",drop_reason?,bucket?} OR estimate_unavailable:"<reason>" (required under estimate_policy=required; estimate BEFORE implementing; worse => drop),crossover?:{dimension,models:[{impl,time_model}],crossover}}],'
      + 'profile_directions:[exactly TWO {id,mechanism_family,mechanism,profile_observation,expected_effect,falsifier,resource_tradeoff,difference_from_wiki,wiki_ids,status:"proposed"|"needs-diagnosis",diagnostic_next?,estimate?}],structure_review?,external_gap?,reference_question?,no_implementable_route? (only when every proposal is "drop": no handoff, the round settles as no-gain)}. Dropped proposals are recorded as ruled-out routes and can never be handed off or verified. '
      + 'handoff data:{candidate_ids (never dropped ids),summary,candidates?:[{id,kernel:{id,commit,code_object_sha256},worktree,artifacts?,codegen:{registers:{vgpr,agpr,sgpr},scratch_or_spill_bytes,lds_bytes,occupancy_waves,global_access_widths,wait_placement_notes,isa_artifact:"records/... ISA dump",checked_by} OR codegen_unavailable:"<reason>" (required except bootstrap round 0; read the ISA)}],manifest_path? (manifest/result.json descriptors need the same codegen)}: collect owned workers/jobs and freeze before finishing. '
      + 'Root register_verifier data:{session_id}: fresh nonauthor direct child on a model different from the current optimizer. '
      + 'record_evidence only verifier data:{round,spec_revision,golden_revision,kernel,correctness,measurement,mechanism,latency_ns,native_latency_ns? (bootstrap with a pinned native_baseline: per-bucket timing from the same harness),evidence_path,measurement_log? (required for VALID when measurement_protocol is pinned: raw perftest(testGraph=True) output),profile_path?,profile_unavailable?,note?,'
      + 'fair_comparison (required for VALID under estimate_policy=required):{interleaved_ab,resolved_runtime_path (+path,code_object_sha256 = frozen hash; must be done for VALID),dispatcher_choice,cold_cache_rotation,clock_throttle_checked,profilers_off_in_timing,whole_chain,chained_drift: each {status:"done"|"not_applicable"|"unavailable",note}},'
      + 'bound_check (required for VALID):{bound_ns (the proposal estimate bound_ns or null),measured_ns:{bucket:ns equal to latency_ns},gap_note}}; INVALID/FAIL/NOT_RUN do not need them. '
      + 'Root settle waits for optimizer completion and independent evidence, then AUTOMATICALLY spawns a NEW DIFFERENT confirmed model if unmet. '
      + 'configure_models (root) data:{optimizer_models,verification_models?}, requires renewed human G0/G1 for old-run migration and never resets goal/round/budgets. start_optimizer is boundary/recovery only. '
      + 'decision (root, round optimizer, registered verifier) data:{topic,chosen,options?,why?}: log a choice you decided yourself (direction, retry, test order, conservative spec reading) to records/single-loop/<root>/decisions.jsonl instead of asking the human. '
      + 'status read-only; stop (root) data:{reason:"permission"|"safety"|"budget"|"human_pause",detail}. Keep the root runtime goal active with the same pinned objective. MET is not G5/G7.',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: LOOP_ACTIONS }, data: { type: 'object', properties: {}, additionalProperties: true },
      expected_revision: { type: 'integer', minimum: 1, description: 'Optional optimistic guard; read current status before mutation.' },
    } }, output,
    async execute(args, exec) {
      const id = actor(exec);
      let state = stateOf(root);
      const optimizerAction = isCurrentOptimizer(state, id) && ['profile', 'analyze', 'handoff'].includes(args.action);
      if (!isRoot() && !optimizerAction && !['status', 'record_evidence', 'decision'].includes(args.action)) throw new Error('Only the main loop root controls goal/round/models; only the assigned optimizer profiles/analyzes');
      if (isRoot() && rotationEnabled(state) && ['profile', 'analyze', 'handoff'].includes(args.action)) throw new Error('Root is a lightweight controller; the assigned fresh optimizer does the actual optimization');
      if (optimizerAction && owner.options && (owner.options.provider !== state.optimizer.provider || owner.options.model !== state.optimizer.model)) throw new Error('Live optimizer route changed from the intake-confirmed assignment');
      const data = args.data ?? {};
      if ((isRoot() || optimizerAction) && args.action === 'profile' && String(data.path ?? '').replace(/\\/g, '/').toLowerCase().includes(sealedPath.replace(/\\/g, '/').toLowerCase())) throw new Error('Sealed: profile cannot read the hidden gate set on behalf of its author');
      if ((isRoot() || optimizerAction) && args.action === 'profile' && state) {
        const missing = skillNeeds(state, id, optimizerAction ? 'optimizer' : 'root');
        if (missing.length) throw new Error(`Profile/analysis methods are not loaded: ${missing.join('; ')}. Load them first, then plan counters with kernel-wiki/mi355-profiling and bind a rocprof-report analysis_path.`);
      }
      if (args.action === 'init') {
        const previous = state, integrationApproval = phase2Approval?.(root);
        if (!state && ctx.agentTeams?.listTasks(root).some(t => t.status === 'in_progress')) throw new Error('Settle/pause old Team work before initializing a new optimization controller');
        if (state && !(state.status === 'MET' && state.phase !== 'stage2' && data.phase === 'stage2' && integrationApproval)) throw new Error('Fixed goal already exists; never re-init to move targets or reset budgets');
        if (data.phase === 'stage2' && (!previous || !integrationApproval)) throw new Error('Stage2 needs Stage1 evidence and separate human integration approval');
        if (previous && data.objective !== previous.objective) throw new Error('Keep the approved long-term goal across stages');
        const approval = data.phase === 'stage2' ? integrationApproval : approved(root);
        if (!approval) throw new Error('Human G0/G1 approval is required; confirm the exact model table in intake once');
        let models = data.optimizer_models ?? previous?.optimizer_models;
        if (requireOptimizerRotation || models) {
          if (!optimizerRuntime) throw new Error('Fresh optimizer runtime unavailable');
          models = await optimizerRuntime.resolveModels(root, models, exec.signal);
        }
        let verificationModels = data.verification_models ?? previous?.verification_models;
        if (models) verificationModels = verificationModels ? await optimizerRuntime.resolveModels(root, verificationModels, exec.signal, 1) : models;
        validateInitExtras(data);
        const pinnedSkills = models && requireSkillReceipts ? skillRequirements(ARCH_OF[data.target_gfx]) : null;
        state = initLoop({ ...data, ...(models ? { optimizer_models: models, verification_models: verificationModels } : {}), ...(pinnedSkills ? { skill_requirements: pinnedSkills, skills_root: skillsRoot } : {}) }, String(root.id), approval);
        if (previous) {
          state.previous_phase = previous; state.author_ids = previous.author_ids ?? [];
          state.last_optimizer_model = previous.last_optimizer_model; state.last_optimizer_index = previous.last_optimizer_index;
          state.previous_round_model = previous.previous_round_model ?? previous.last_optimizer_model;
        }
        const directory = rootDir(root); saveLoop(directory, state); pinRoot?.(root, directory);
        if (automation?.enabled) { const initialized = await automation.initialize(root); return { ...conciseStatus(stateOf(root)), ...initialized, ...automation.describe(root) }; }
        if (rotationEnabled(state)) return { ...conciseStatus(state), first_optimizer: await optimizerRuntime.start(root, exec.signal) };
        return conciseStatus(state);
      }
      if (!state) {
        if (args.action === 'status') return { initialized: false, next_action: 'After functional G2 + human G0/G1, initialize fixed targets AND the confirmed optimizer model table.' };
        throw new Error('No fixed goal: initialize after the functional baseline');
      }
      if (args.action === 'decision') {
        const role = participantRole(state, id, String(root.id));
        if (role === 'worker') throw new Error('Only the root, a round optimizer or a registered verifier logs loop decisions; a worker reports its choice to its optimizer');
        const out = appendDecision(rootDir(root), state, id, role, data);
        return { logged: out.logged, count: out.count };
      }
      if (args.expected_revision !== undefined && args.expected_revision !== state.revision) throw new Error('Stale loop revision; read status and reconcile feedback');
      if (args.action === 'resume') {
        if (!humanResumeAuthorized?.(root)) throw new Error('Only a direct human continue/resume request can rearm this runtime goal');
        await automation.resume(root, data); return { ...conciseStatus(stateOf(root)), ...automation.describe(root) };
      }
      if (args.action === 'progress') return automation?.describe(root) ?? conciseStatus(state);
      if (automation?.enabled && args.action === 'settle') { await automation.request(root, 'root-request'); return { ...conciseStatus(stateOf(root)), ...automation.describe(root) }; }
      if (automation?.enabled && args.action === 'register_verifier') throw new Error('The automatic driver starts/registers the independent verifier; do not manually take over');
      if (args.action === 'configure_models') {
        if (state.stage !== 'PROFILE' && !(state.status === 'PAUSED' && state.stop?.code === 'optimizer_model_unavailable')) throw new Error('Update models only at a round boundary');
        const approval = approved(root);
        if (!approval || approval === (state.models_approval ?? state.approval)) throw new Error('Renew human G0/G1 approval for the updated intake model table');
        state.optimizer_models = await optimizerRuntime.resolveModels(root, data.optimizer_models, exec.signal);
        state.verification_models = data.verification_models ? await optimizerRuntime.resolveModels(root, data.verification_models, exec.signal, 1) : state.optimizer_models; state.models_approval = approval;
        if (state.history.length && !state.last_optimizer_model && root.options?.provider && root.options?.model) {
          const info = await (ctx.get?.('llm') ?? ctx.llm).resolveModelInfo(root.options.provider, root.options.model, exec.signal);
          state.last_optimizer_model = info.name; state.previous_round_model = info.name;
        }
        if (requireSkillReceipts && !state.skill_requirements) { state.skill_requirements = skillRequirements(state.wiki_arch); state.skills_root = skillsRoot; }
        state.revision += 1; saveLoop(rootDir(root), state);
        if (automation?.enabled) { await automation.resume(root); return { ...conciseStatus(stateOf(root)), ...automation.describe(root) }; }
        return optimizerRuntime.start(root, exec.signal);
      }
      if (args.action === 'start_optimizer') {
        if (automation?.enabled) { automation.beforeStart(root); await automation.request(root, 'root-start-request'); return { ...conciseStatus(stateOf(root)), ...automation.describe(root) }; }
        return optimizerRuntime.start(root, exec.signal);
      }
      if (args.action === 'handoff') {
        const cwd = ctx.get?.('workingDirectory')?.get?.(owner.session) ?? owner.session?.header?.cwd ?? rootDir(root);
        validateHandoff(state, data, { rootDir: rootDir(root), cwd }); // refuse before waiting on children
        if (automation?.enabled) await ctx.get?.('subagents')?.waitForChildren?.(owner);
        if (automation?.enabled) automation.assertNoOwnedJobs(root);
        state = stateOf(root);
        state.optimizer.handoff = validateHandoff(state, data, { rootDir: rootDir(root), cwd }); // same engine validator as loop-cli; ISA artifacts hashed now
        state.revision += 1; saveLoop(rootDir(root), state);
        automation?.sync(root); if (automation?.enabled) exec.concludeTurn?.();
        automation?.request(root, 'handoff');
        return { handed_off: true, next_action: 'Finish your turn after all owned jobs settle; root verifies and rotates the next optimizer.' };
      }
      if (args.action === 'register_verifier') {
        const child = ctx.agents.get(data.session_id);
        if (!child || String(child.session?.header?.parentSession) !== String(root.id) || authorOf(child) || isOptimizerAuthor(state, child.id)) throw new Error('Verifier must be a live non-author DIRECT child, never an optimizer or its writer');
        await checkVerifierModel(state, child, exec.signal);
      }
      if (args.action === 'record_evidence') {
        if (isRoot() || authorOf(owner) || isOptimizerAuthor(state, owner.id)) throw new Error('Implementation does not certify itself: controllers/optimizers/workers cannot submit independent evidence');
        await checkVerifierModel(state, owner, exec.signal);
        state = stateOf(root); // another evidence call may have committed while model metadata resolved
        if (state.verifier) {
          const frozen = state.verifier.candidates.find(c => c.id === data.kernel?.id);
          if (state.verifier.session_id !== id || !frozen || frozen.kernel.commit !== data.kernel.commit || frozen.kernel.code_object_sha256 !== data.kernel.code_object_sha256) throw new Error("Evidence must name this automatic verifier's exact frozen binary/commit");
        }
      }
      const answer = handleLoopAction(state, args.action, data, id, rootDir(root));
      if (args.action === 'stop' && state.stop) state.stop.approval_at_stop = approved(root);
      if (args.action !== 'status') saveLoop(rootDir(root), state);
      automation?.sync(root); if (args.action !== 'status') automation?.request(root, args.action);
      if (args.action === 'settle' && state.status === 'RUNNING') {
        if (rotationEnabled(state)) return { ...answer, next_optimizer: await optimizerRuntime.start(root, exec.signal) };
        if (requireOptimizerRotation) {
          state.status = 'PAUSED'; state.stage = 'STOP';
          state.stop = { reason: 'permission', code: 'optimizer_model_unavailable', detail: 'Old run lacks the newly required intake-confirmed optimizer model table' };
          state.revision += 1; saveLoop(rootDir(root), state);
          return { ...answer, status: 'PAUSED', needs_model_confirmation: true, next_action: 'Renew intake model confirmation once, then configure_models before the next optimization.' };
        }
      }
      return args.action === 'status' ? { ...conciseStatus(state), ...(automation?.enabled ? automation.describe(root) : {}) } : answer;
    },
  }, {
    name: 'mi_skill',
    description: 'Load a repository-owned optimization/profiling METHOD (kernel-wiki, rocprof-report, mi355-profiling for gfx950, mi450-* for gfx1250) from MI_Kernel_Agent/skills. '
      + 'Returns the full SKILL.md, its hash, base directory and absolute script paths. Your own mi_skill receipt per round is required before profiling/analysis (optimizer) or evidence (verifier); the DSH skill tool and a parent load do not count. '
      + 'Loading does not execute anything and is not hardware evidence: then USE the scripts (kernel-wiki query/bottleneck_pmc/pmc_plan, rocprof-report analyze_run) through approved shell paths and gpu-lock.',
    parameters: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string', description: 'Exact skill id, e.g. rocprof-report.' } } }, output,
    async execute(args, exec) {
      const id = actor(exec), state = stateOf(root);
      const loaded = readSkill(skillsRoot, args.name, state?.wiki_arch);
      if (state) { recordSkill(state, id, loaded); saveLoop(rootDir(root), state); }
      return { ...loaded, receipt: Boolean(state), round: state?.round ?? null, actor_id: id, still_required: state ? skillNeeds(state, id, isRoot() ? 'root' : (state.verifier_ids.includes(id) ? 'verifier' : 'optimizer')) : [] };
    },
  }, {
    name: 'mi_wiki',
    description: 'Actual LOCAL canonical wiki retrieval. Fixed arch injected. search/get_page/bottleneck grant durable PER-ACTOR, PER-ROUND receipts for analysis/reference/implementation/measurement. '
      + 'The current optimizer needs its own analysis page + reference search; each writer its own implementation page + reference search; verifier its own measurement page. '
      + 'New model/context never inherits another actor\'s receipts. No program/GPU/network execution; a no-hit result has local scope only.',
    parameters: { type: 'object', additionalProperties: false, required: ['mode', 'purpose'], properties: {
      mode: { type: 'string', enum: ['search', 'get_page', 'bottleneck'] }, purpose: { type: 'string', enum: ['analysis', 'reference', 'implementation', 'measurement'] },
      query: { type: 'string' }, page_id: { type: 'string' }, arch: { type: 'string', enum: ['mi300', 'mi350', 'mi400'] }, limit: { type: 'integer', minimum: 1, maximum: 8 },
    } }, output,
    async execute(args, exec) {
      const id = actor(exec), state = stateOf(root), answer = retrieveWiki(wikiRoot, args, state?.wiki_arch);
      if (state) {
        recordWiki(state, id, args.purpose, answer);
        const receipt = persistWikiAnswer(rootDir(root), state, id, args.purpose, answer);
        saveLoop(rootDir(root), state); return { ...answer, receipt, round: state.round, actor_id: id };
      }
      return { ...answer, receipt: null, note: 'Pre-init read: not a fixed-round receipt' };
    },
  }];
}
