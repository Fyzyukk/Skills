// Fixed-round, wiki-grounded optimization loop. CPU-only bookkeeping and retrieval;
// no GPU execution, no self-certification, no new task DAG. Opt in via mi_loop init.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { normalizeOptimizerModels, rotationEnabled, isCurrentOptimizer, isOptimizerAuthor } from './optimizer-rotation.mjs';

export const LOOP_ACTIONS = ['init', 'configure_models', 'start_optimizer', 'profile', 'analyze', 'handoff', 'register_verifier', 'record_evidence', 'settle', 'status', 'progress', 'resume', 'stop', 'decision'];
export const STOP_REASONS = ['permission', 'safety', 'budget', 'human_pause'];
/** When the human is involved, and what every agent decides (and logs) itself. One text for every host. */
export const HUMAN_POLICY = 'HUMAN POLICY. Ask the human ONLY at: (a) G0/G1 intake or re-approval of a material change to goal/spec/golden/targets/budgets/model table/measurement protocol; '
  + '(b) hard stops `stop --reason permission|safety|budget|human_pause` (incl. bootstrap-baseline-failed, approved model unavailable); '
  + '(c) G5, corpus admission, Stage2/Phase-2 entry, G7, any push/PR/publish; '
  + "(d) beyond granted authority (other tenants' jobs, hardware/global state, credentials, installs, reboots, new machines). "
  + 'Decide ALL else and LOG it with `decision`: direction/proposal (wiki + two profile directions: top effect on worst-target bucket, clearest falsifier, lowest cost/risk; tie: cheapest falsifier), '
  + 'candidate count, worker split, test order, continuing after no-gain/architecture review, debugging in budget, retries, tool failures, model fallback within the confirmed table, '
  + 'ambiguous spec (most conservative reading of frozen spec/golden; log assumption + test; ask only if goal/spec/targets change). '
  + 'A question the protocol answers is a violation: log, proceed. While RUNNING never end a turn with a question; end only when `next` says done/stopped; the only way to ask is `stop` with concrete detail. '
  + 'Optimizer decides direction; root decides process (retry, next model) from `next`; neither asks.';
const QUESTION_TOOLS = new Set(['ask_user_question', 'askuserquestion']);
/** DSH ask_user_question and Claude Code AskUserQuestion are the same thing to the loop. */
export const isQuestionTool = tool => QUESTION_TOOLS.has(String(tool ?? '').toLowerCase());
export function decisionsPath(rootDir, rootId) { return join(dirname(loopPath(rootDir, rootId)), 'decisions.jsonl'); }
export function countDecisions(rootDir, rootId) {
  const file = decisionsPath(rootDir, rootId);
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(l => l.trim()).length : 0;
}
/** Append one autonomous decision (JSON line) beside state.json; the loop state itself is not changed. */
export function appendDecision(rootDir, state, actorId, role, data, now = Date.now()) {
  const topic = required(data?.topic, 'decision.topic'), chosen = required(data?.chosen, 'decision.chosen');
  const options = data.options === undefined || data.options === null ? []
    : (Array.isArray(data.options) ? data.options : String(data.options).split('|')).map(o => String(o).trim()).filter(Boolean);
  const row = { actor: String(actorId), role, round: state.round, phase: state.phase, ts: new Date(now).toISOString(), topic, options, chosen,
    why: typeof data.why === 'string' ? data.why.trim() : '' };
  const file = decisionsPath(rootDir, state.root_id);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
  return { logged: row, count: countDecisions(rootDir, state.root_id), file };
}
const ARCH = { gfx940: 'mi300', gfx941: 'mi300', gfx942: 'mi300', gfx950: 'mi350', gfx1250: 'mi400' };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const required = (v, name) => { if (typeof v !== 'string' || !v.trim()) throw new Error(`${name} is required`); return v.trim(); };

// ---------------------------------------------------------------- performance method (estimate / codegen / fair comparison)
// Method only, distilled from a review of a public CUDA performance guide; no vendor or architecture numbers are imported.
// Reference numbers for the pinned architecture come only from the actor's own current-round kernel-wiki receipts or
// its own measurement artifacts; unknown stays unknown.
export const ESTIMATE_POLICIES = ['required', 'optional'];
/** States saved before the field existed behave as 'optional' so old runs keep working; initLoop defaults NEW loops to 'required'. */
export const estimatePolicy = state => (state?.estimate_policy === 'required' ? 'required' : 'optional');
const estimatesRequired = state => estimatePolicy(state) === 'required';
export const ESTIMATE_METHOD = 'ESTIMATE BEFORE IMPLEMENTING (method; import no reference numbers): for each proposal BEFORE writing code (1) classify the bucket: latency (small/few waves: the dependent critical path decides) | throughput (large: the most loaded resource decides) | mixed | unknown; '
  + '(2) critical path = dependent memory round trips + dependent compute + sync hops + launch; resource bound = work on the most loaded resource / its rate; the bound is the larger that applies; '
  + '(3) compare the bound with the current champion: a design whose bound is already worse is DROPPED before it is written (decision "drop" + drop_reason; a ruled-out route is evidence); '
  + '(4) after measurement compare measured with the bound: a large gap means the kernel does not do what the design says or the estimate misses an effect; find which before tuning. '
  + 'More concurrency hides waiting but worsens contention: say which side the design trades. '
  + 'Reference numbers for THIS architecture come only from your own current-round kernel-wiki receipts (cite same-arch page ids in bound_basis; retrieve the method pages with mi_wiki get_page: common-method-estimate-before-implementing, common-method-fair-variant-comparison, common-method-fix-ladder, and for the pinned arch <arch>-method-estimate-worksheet, <arch>-reference-rates, <arch>-method-wait-vs-contention, <arch>-method-isa-codegen-checklist with <arch> = mi350 or mi400) or your own measurement artifacts; unknown stays unknown (bound_ns null, bound_basis "unknown" + unknown_reason), never another architecture\'s number.';
export const CODEGEN_CHECK = 'CODEGEN CHECK (read the ISA; a claim about codegen needs ISA proof): no spills/scratch; global access widths as designed; loads hoisted ahead of use and none hoisted above dynamic branches; branch-free selects for short conditionals; '
  + 'single-thread operations not wrapped in lane loops; waits placed where intended; VGPR/AGPR/SGPR, LDS and occupancy as expected. Record it per frozen candidate as handoff codegen with the ISA dump under records/ as isa_artifact.';
export const FIX_LADDER = 'FIX LADDER when the ISA is wrong: restructure the source -> library helper / DSL primitive / intrinsic -> single-instruction inline asm only after checking the ISA manual for that instruction; never rely on undefined behaviour.';
export const FAIR_COMPARISON = 'FAIR COMPARISON for VALID timing: interleaved A/B of candidate vs champion in one process/session; resolved runtime path (module/binary actually executed, its code-object hash = the frozen identity); which variant a dispatcher picked; '
  + 'cold-cache rotation of inputs, outputs and workspaces; clock/throttle checked; profilers off in timing runs; whole chain (baseline includes every op the candidate replaces); chained drift for kernels feeding state back. '
  + 'Then bound_check: measured vs the proposal\'s estimated bound; a large gap is a finding, not noise.';
export const MEASUREMENT_CLAIM = 'A claim of "faster" or "no gain" needs a measurement; an estimate or a code reading is not one.';
export function estimatePolicyText(state) {
  return estimatesRequired(state)
    ? 'estimate_policy=required: analyze refuses a proposal without estimate (or estimate_unavailable:<reason>); handoff refuses a frozen candidate without codegen (or codegen_unavailable:<reason>; optional only in bootstrap round 0); VALID evidence needs fair_comparison + bound_check.'
    : 'estimate_policy=optional (legacy/escape hatch): estimate, codegen, fair_comparison and bound_check are validated when present but not required; supply them anyway.';
}
/** Compact method lines for a brief (role: optimizer | bootstrap | verifier). */
export function methodBrief(state, role) {
  if (role === 'verifier') return [`${FAIR_COMPARISON} Record each item as fair_comparison.<item> {status:"done"|"not_applicable"|"unavailable",note} (resolved_runtime_path also {path,code_object_sha256}); bound_check {bound_ns (the proposal estimate's bound_ns, else null), measured_ns per bucket, gap_note}. Claims about codegen need ISA proof.`, `${MEASUREMENT_CLAIM} ${estimatePolicyText(state)}`];
  return [ESTIMATE_METHOD, CODEGEN_CHECK, FIX_LADDER, `${MEASUREMENT_CLAIM} ${estimatePolicyText(state)}`];
}
/** One compact JSON example per new data shape, shared by loop-cli usage/help and the loop-driver host adapter. */
export const DATA_SHAPE_EXAMPLES = [
  'analyze proposal (estimate BEFORE implementing; or "estimate_unavailable":"<reason>"; all "drop" => add "no_implementable_route":"<reason>"): {"id":"p1","mechanism":"...","expected_effect":"...","falsifier":"...","wiki_ids":["<own same-arch page id>"],"estimate":{"bucket_class":"latency","critical_path":"2 dependent global round trips + 1 barrier + launch","resource_bound":{"resource":"global memory traffic","basis":"<page id>"},"bound_ns":null,"bound_basis":"unknown","unknown_reason":"no same-arch latency figure in my receipts","vs_baseline":"unknown","decision":"implement"}}',
  'handoff candidate codegen (or "codegen_unavailable":"<reason>"; optional only in bootstrap round 0): {"id":"p1","kernel":{"id":"p1","commit":"<sha>","code_object_sha256":"<sha256>"},"worktree":"<dir>","codegen":{"registers":{"vgpr":96,"agpr":0,"sgpr":40},"scratch_or_spill_bytes":0,"lds_bytes":16384,"occupancy_waves":4,"global_access_widths":"128-bit loads/stores","wait_placement_notes":"one wait before the first dependent use","isa_artifact":"records/isa/p1.s","checked_by":"<your actor id>"}}',
  'evidence (VALID only; FAIL/INVALID/NOT_RUN need neither): "fair_comparison":{"interleaved_ab":{"status":"done","note":"..."},"resolved_runtime_path":{"status":"done","note":"...","path":"<module or binary executed>","code_object_sha256":"<frozen hash>"},"dispatcher_choice":{...},"cold_cache_rotation":{...},"clock_throttle_checked":{...},"profilers_off_in_timing":{...},"whole_chain":{...},"chained_drift":{"status":"not_applicable","note":"no state fed back"}},"bound_check":{"bound_ns":null,"measured_ns":{"<bucket>":1234},"gap_note":"..."}',
];
const FAIR_ITEMS = ['interleaved_ab', 'resolved_runtime_path', 'dispatcher_choice', 'cold_cache_rotation', 'clock_throttle_checked', 'profilers_off_in_timing', 'whole_chain', 'chained_drift'];
export const FAIR_COMPARISON_ITEMS = FAIR_ITEMS;
const isObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const sealedPath = p => String(p).replace(/\\/g, '/').toLowerCase().includes('records/sealed');
const countOrUnknown = (v, name) => { if (v === 'unknown' || (Number.isFinite(v) && v >= 0)) return v; throw new Error(`${name} must be a non-negative number or "unknown"`); };
function oneOf(v, values, name) { if (!values.includes(v)) throw new Error(`${name} must be ${values.join('|')}`); return v; }
/**
 * Validate one design estimate. ctx: { state, hardwareIds (this actor's current-round same-arch page/map ids), rootDir? }.
 * bound_basis must name at least one same-arch wiki id this actor read or an existing (non-sealed) measurement artifact; 'unknown' needs unknown_reason and bound_ns null.
 */
export function validateEstimate(raw, where, ctx) {
  if (!isObject(raw)) throw new Error(`${where}.estimate must be an object`);
  const out = {
    bucket_class: oneOf(raw.bucket_class, ['latency', 'throughput', 'mixed', 'unknown'], `${where}.estimate.bucket_class`),
    critical_path: required(raw.critical_path, `${where}.estimate.critical_path (dependent round trips/compute/sync hops/launch, or "unknown")`),
  };
  if (raw.resource_bound === 'unknown') out.resource_bound = 'unknown';
  else if (isObject(raw.resource_bound)) out.resource_bound = { resource: required(raw.resource_bound.resource, `${where}.estimate.resource_bound.resource`), basis: required(raw.resource_bound.basis, `${where}.estimate.resource_bound.basis`) };
  else throw new Error(`${where}.estimate.resource_bound must be {resource,basis} or "unknown"`);
  if (raw.bound_ns !== null && !(Number.isFinite(raw.bound_ns) && raw.bound_ns > 0)) throw new Error(`${where}.estimate.bound_ns must be a positive number or null`);
  out.bound_ns = raw.bound_ns;
  out.bound_basis = required(raw.bound_basis, `${where}.estimate.bound_basis (same-arch wiki page ids or a measurement artifact path; "unknown" with unknown_reason)`);
  if (out.bound_basis.toLowerCase() === 'unknown') {
    out.bound_basis = 'unknown';
    out.unknown_reason = required(raw.unknown_reason, `${where}.estimate.unknown_reason (bound_basis is "unknown")`);
    if (out.bound_ns !== null) throw new Error(`${where}.estimate: a bound_ns with bound_basis "unknown" has no source; set bound_ns null or cite its basis`);
  } else {
    const tokens = out.bound_basis.split(/[\s,;]+/).map(t => t.replace(/^[("'`[]+|[)"'`\].:]+$/g, '')).filter(Boolean);
    const wikiIds = [...new Set(tokens.filter(t => ctx.hardwareIds?.has(t)))], artifacts = [];
    for (const t of tokens) {
      if (wikiIds.includes(t) || !/[\\/]|\.[A-Za-z0-9]+$/.test(t)) continue;
      if (sealedPath(t)) throw new Error(`${where}.estimate.bound_basis cites the sealed hidden-test directory; the optimizer never reads it`);
      if (!ctx.rootDir) continue;
      const file = isAbsolute(t) ? t : resolve(ctx.rootDir, t);
      try { if (existsSync(file) && statSync(file).isFile()) artifacts.push({ path: file, sha256: sha(readFileSync(file)) }); } catch { /* not an artifact */ }
    }
    if (!wikiIds.length && !artifacts.length) throw new Error(`${where}.estimate.bound_basis must cite your own current-round ${ctx.state.wiki_arch} wiki page/map id (get_page/bottleneck) or an existing measurement artifact path; otherwise use "unknown" with unknown_reason. Reference numbers for this architecture come only from your own receipts.`);
    out.bound_refs = { wiki_ids: wikiIds, artifacts };
    if (raw.unknown_reason !== undefined) out.unknown_reason = String(raw.unknown_reason);
  }
  out.vs_baseline = oneOf(raw.vs_baseline, ['worse', 'comparable', 'better', 'unknown'], `${where}.estimate.vs_baseline`);
  out.decision = oneOf(raw.decision, ['implement', 'drop'], `${where}.estimate.decision`);
  if (out.decision === 'drop') out.drop_reason = required(raw.drop_reason, `${where}.estimate.drop_reason (decision is drop)`);
  if (raw.bucket !== undefined) {
    out.bucket = required(raw.bucket, `${where}.estimate.bucket`);
    if (!ctx.state.targets.some(t => t.bucket === out.bucket)) throw new Error(`${where}.estimate.bucket ${out.bucket} is not an approved bucket`);
    const champion = ctx.state.champion_ns?.[out.bucket];
    if (out.bound_ns !== null && Number.isFinite(champion) && out.bound_ns > champion && out.vs_baseline !== 'worse') throw new Error(`${where}.estimate: your own bound ${out.bound_ns}ns already exceeds the champion's ${champion}ns on ${out.bucket}; vs_baseline must be "worse" (and the design dropped)`);
  }
  if (out.vs_baseline === 'worse' && out.decision !== 'drop') throw new Error(`${where}.estimate: a design whose bound is already worse than the baseline is dropped before it is written (decision "drop" + drop_reason)`);
  return out;
}
function validateCrossover(c, where) {
  if (!isObject(c)) throw new Error(`${where}.crossover must be {dimension,models:[{impl,time_model}],crossover}`);
  if (!Array.isArray(c.models) || c.models.length < 2) throw new Error(`${where}.crossover.models needs at least two {impl,time_model} entries (shape-range dispatch between implementations)`);
  return { dimension: required(c.dimension, `${where}.crossover.dimension`),
    models: c.models.map((m, i) => ({ impl: required(m?.impl, `${where}.crossover.models[${i}].impl`), time_model: required(m?.time_model, `${where}.crossover.models[${i}].time_model`) })),
    crossover: required(c.crossover, `${where}.crossover.crossover`) };
}
/** estimate | estimate_unavailable for one proposal/direction. Returns the normalized fields to merge. */
function estimateFields(p, where, ctx, needed) {
  const has = p.estimate !== undefined && p.estimate !== null, unavailable = p.estimate_unavailable !== undefined && p.estimate_unavailable !== null;
  if (has && unavailable) throw new Error(`${where}: give estimate OR estimate_unavailable, not both`);
  if (unavailable) return { estimate_unavailable: required(p.estimate_unavailable, `${where}.estimate_unavailable`) };
  if (has) return { estimate: validateEstimate(p.estimate, where, ctx) };
  if (needed) throw new Error(`${where}: estimate is required before implementing (estimate_policy=required): {bucket_class,critical_path,resource_bound,bound_ns,bound_basis,vs_baseline,decision} or estimate_unavailable:<reason>`);
  return {};
}
/** A proposal dropped by its own estimate is evidence of a ruled-out route; it is never handed off or verified. */
export const isDropped = p => p?.estimate?.decision === 'drop';
/**
 * Codegen record of one frozen candidate descriptor: codegen {...} or codegen_unavailable:<reason>.
 * The ISA dump must be a public records/ path under rootDir; it is hashed like every other artifact.
 */
export function validateCodegen(descriptor, state, rootDir, { needed } = {}) {
  const id = descriptor?.id ?? descriptor?.candidate_id ?? descriptor?.kernel?.id ?? '?';
  const where = `candidate ${id}`;
  const has = descriptor?.codegen !== undefined && descriptor?.codegen !== null, unavailable = descriptor?.codegen_unavailable !== undefined && descriptor?.codegen_unavailable !== null;
  if (has && unavailable) throw new Error(`${where}: give codegen OR codegen_unavailable, not both`);
  if (unavailable) return { codegen_unavailable: required(descriptor.codegen_unavailable, `${where}.codegen_unavailable`) };
  if (!has) {
    if (needed ?? (estimatesRequired(state) && state.bootstrap?.status !== 'BUILD')) throw new Error(`${where}: codegen is required (estimate_policy=required): read the ISA and record {registers:{vgpr,agpr,sgpr},scratch_or_spill_bytes,lds_bytes,occupancy_waves,global_access_widths,wait_placement_notes,isa_artifact,checked_by} or codegen_unavailable:<reason>`);
    return {};
  }
  const c = descriptor.codegen;
  if (!isObject(c)) throw new Error(`${where}.codegen must be an object`);
  if (!isObject(c.registers)) throw new Error(`${where}.codegen.registers must be {vgpr,agpr,sgpr}`);
  const registers = Object.fromEntries(['vgpr', 'agpr', 'sgpr'].map(k => [k, countOrUnknown(c.registers[k], `${where}.codegen.registers.${k}`)]));
  const isa = typeof c.isa_artifact === 'string' ? c.isa_artifact : c.isa_artifact?.path;
  required(isa, `${where}.codegen.isa_artifact (public records path of the ISA dump)`);
  if (sealedPath(isa)) throw new Error(`${where}.codegen.isa_artifact must be public, never under records/sealed`);
  const file = isAbsolute(isa) ? isa : resolve(rootDir, isa);
  if (!inside(resolve(rootDir, 'records'), resolve(file))) throw new Error(`${where}.codegen.isa_artifact must be under ${join(rootDir, 'records')} (a public records path)`);
  if (!existsSync(file)) throw new Error(`${where}.codegen.isa_artifact ${file} does not exist`);
  const digest = sha(readFileSync(file));
  if (isObject(c.isa_artifact) && c.isa_artifact.sha256 && c.isa_artifact.sha256 !== digest) throw new Error(`${where}.codegen.isa_artifact changed since handoff (sha256 mismatch)`);
  return { codegen: { registers, scratch_or_spill_bytes: countOrUnknown(c.scratch_or_spill_bytes, `${where}.codegen.scratch_or_spill_bytes`),
    lds_bytes: countOrUnknown(c.lds_bytes, `${where}.codegen.lds_bytes`), occupancy_waves: countOrUnknown(c.occupancy_waves, `${where}.codegen.occupancy_waves`),
    global_access_widths: required(c.global_access_widths, `${where}.codegen.global_access_widths`), wait_placement_notes: required(c.wait_placement_notes, `${where}.codegen.wait_placement_notes`),
    isa_artifact: { path: file, sha256: digest }, checked_by: required(c.checked_by, `${where}.codegen.checked_by`) } };
}
/**
 * The one handoff validator for every host (DSH mi_loop handoff, loop-cli handoff). Returns the handoff record to store.
 * cwd resolves a relative manifest_path; rootDir anchors ISA artifacts.
 */
export function validateHandoff(state, data, { rootDir, cwd = rootDir } = {}) {
  if (state.stage !== 'IMPLEMENT_VERIFY') throw new Error('Handoff follows profile, wiki analysis and implementation');
  if (state.analysis?.no_implementable_route) throw new Error('This round recorded no implementable route (every proposal dropped by its estimate); there is nothing to hand off. Finish; the round settles as no-gain.');
  if (!Array.isArray(data.candidate_ids) || !data.candidate_ids.length || data.candidate_ids.some(k => !state.analysis.proposals.some(p => p.id === k))) throw new Error('Handoff names only this round\'s proposed frozen/failed candidates');
  const dropped = data.candidate_ids.filter(k => isDropped(state.analysis.proposals.find(p => p.id === k)));
  if (dropped.length) throw new Error(`Dropped by its own estimate, never handed off or verified: ${dropped.join(', ')}`);
  if (typeof data.summary !== 'string' || !data.summary.trim()) throw new Error('Handoff summary is required');
  let candidates;
  if (data.candidates !== undefined) {
    if (!Array.isArray(data.candidates)) throw new Error('handoff.candidates must be an array');
    candidates = data.candidates.map(d => {
      const id = d?.id ?? d?.candidate_id ?? d?.kernel?.id;
      if (!data.candidate_ids.includes(id) || (d.status && d.status !== 'FROZEN')) return d;
      const { codegen, codegen_unavailable, ...rest } = d;
      return { ...rest, ...validateCodegen(d, state, rootDir) };
    });
  }
  return { candidate_ids: data.candidate_ids, summary: data.summary, ...(candidates ? { candidates } : {}), ...(data.manifest_path ? { manifest_path: resolve(cwd, data.manifest_path) } : {}) };
}
function validateFairComparison(fc, kernel, valid) {
  if (!isObject(fc)) throw new Error(`fair_comparison must be an object with ${FAIR_ITEMS.join(', ')}`);
  const out = {};
  for (const item of FAIR_ITEMS) {
    const v = fc[item];
    if (!isObject(v)) throw new Error(`fair_comparison.${item} must be {status:"done"|"not_applicable"|"unavailable",note}`);
    out[item] = { status: oneOf(v.status, ['done', 'not_applicable', 'unavailable'], `fair_comparison.${item}.status`), note: required(v.note, `fair_comparison.${item}.note`) };
  }
  const rp = fc.resolved_runtime_path;
  if (valid && rp.status !== 'done') throw new Error('fair_comparison.resolved_runtime_path must be "done" for VALID timing: a timing of an unidentified binary is INVALID');
  if (rp.status === 'done') {
    out.resolved_runtime_path.path = required(rp.path, 'fair_comparison.resolved_runtime_path.path (module/binary actually executed)');
    if (rp.code_object_sha256 !== kernel.code_object_sha256) throw new Error('fair_comparison.resolved_runtime_path.code_object_sha256 must equal the frozen code_object_sha256: the executed code is not the frozen candidate');
    out.resolved_runtime_path.code_object_sha256 = rp.code_object_sha256;
  }
  return out;
}
function validateBoundCheck(bc, proposal, state, measured, valid) {
  if (!isObject(bc)) throw new Error('bound_check must be {bound_ns,measured_ns,gap_note}');
  const expected = proposal?.estimate?.bound_ns ?? null;
  if ((bc.bound_ns ?? null) !== expected) throw new Error(`bound_check.bound_ns must be the proposal's estimated bound (${expected === null ? 'null: no numeric estimate' : `${expected}ns`})`);
  const out = { bound_ns: expected, gap_note: required(bc.gap_note, 'bound_check.gap_note') };
  if (valid) {
    if (!isObject(bc.measured_ns)) throw new Error('bound_check.measured_ns must hold every bucket');
    for (const t of state.targets) if (bc.measured_ns[t.bucket] !== measured[t.bucket]) throw new Error(`bound_check.measured_ns.${t.bucket} must equal latency_ns.${t.bucket}`);
    out.measured_ns = Object.fromEntries(state.targets.map(t => [t.bucket, measured[t.bucket]]));
    if (expected !== null) {
      const buckets = proposal.estimate.bucket ? [proposal.estimate.bucket] : state.targets.map(t => t.bucket);
      out.gap_ratio = Object.fromEntries(buckets.map(b => [b, Math.round((measured[b] / expected) * 1000) / 1000]));
      out.below_bound = buckets.some(b => measured[b] < expected); // the estimate missed an effect
    }
  }
  return out;
}
const positive = (v, name) => { if (!Number.isFinite(v) || v <= 0) throw new Error(`${name} must be positive`); return v; };
const sameKernel = (a, b) => a?.commit === b?.commit && a?.code_object_sha256 === b?.code_object_sha256;
export function kernelIdentity(k) {
  return { id: required(k?.id, 'kernel.id'), commit: required(k?.commit, 'kernel.commit'),
    code_object_sha256: required(k?.code_object_sha256, 'kernel.code_object_sha256') };
}
export function loopPath(rootDir, rootId) {
  const id = String(rootId).replace(/[^a-zA-Z0-9_-]/g, '_');
  return join(rootDir, 'records', 'single-loop', id, 'state.json');
}
export function loadLoop(rootDir, rootId) {
  const file = loopPath(rootDir, rootId);
  if (!existsSync(file)) return undefined;
  const state = JSON.parse(readFileSync(file, 'utf8')); // fail closed on corrupt state
  if (state.version !== 1 || state.root_id !== String(rootId) || !Array.isArray(state.targets)) throw new Error('Invalid fixed-loop state; reconcile it, never silently reset the goal.');
  return state;
}
export function saveLoop(rootDir, state) {
  const file = loopPath(rootDir, state.root_id);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(`${file}.tmp`, file);
}
export function initLoop(config, rootId, approval, now = Date.now()) {
  validateInitExtras(config ?? {});
  const gfx = required(config?.target_gfx, 'target_gfx');
  if (!ARCH[gfx]) throw new Error(`Unsupported target_gfx ${gfx}; do not substitute another architecture.`);
  const boot = validateBootstrap(config.bootstrap);
  const targets = config.targets;
  if (!Array.isArray(targets) || !targets.length) throw new Error('targets must contain every approved workload bucket');
  const seen = new Set();
  const pinned = targets.map(t => {
    const bucket = required(t.bucket, 'target.bucket');
    if (seen.has(bucket)) throw new Error(`Duplicate bucket ${bucket}`);
    seen.add(bucket);
    return { bucket, baseline_ns: boot && (t.baseline_ns === undefined || t.baseline_ns === null) ? null : positive(t.baseline_ns, 'baseline_ns'), max_ns: positive(t.max_ns, 'max_ns'), weight: t.weight === undefined ? 1 : positive(t.weight, 'weight') };
  });
  const max = positive(config.max_rounds, 'max_rounds');
  if (!Number.isSafeInteger(max)) throw new Error('max_rounds must be an integer');
  const kernel = boot ? { id: 'unbuilt', commit: 'unbuilt', code_object_sha256: 'unbuilt' } : kernelIdentity(config.functional_kernel);
  if (config.phase !== undefined && !['stage1', 'stage2'].includes(config.phase)) throw new Error('phase must be stage1 or stage2');
  return { version: 1, revision: 1, root_id: String(rootId), phase: config.phase ?? 'stage1', approval,
    objective: required(config.objective, 'objective'), target_gfx: gfx, wiki_arch: ARCH[gfx],
    spec_revision: required(config.spec_revision, 'spec_revision'), golden_revision: required(config.golden_revision, 'golden_revision'),
    native_baseline: config.native_baseline ? kernelIdentity(config.native_baseline) : (boot ? null : kernel),
    champion: kernel, champion_ns: boot ? {} : Object.fromEntries(pinned.map(t => [t.bucket, config.functional_latency_ns ? positive(config.functional_latency_ns[t.bucket], `functional_latency_ns.${t.bucket}`) : t.baseline_ns])), targets: pinned,
    bootstrap: boot ? { status: 'BUILD', attempts: 0, max_attempts: boot.max_attempts, candidate_id: BOOTSTRAP_CANDIDATE, native_required: Boolean(config.native_baseline) } : null,
    max_rounds: max, max_wall_seconds: positive(config.max_wall_seconds, 'max_wall_seconds'), estimate_policy: config.estimate_policy ?? 'required',
    architecture_review_after: config.architecture_review_after ?? 3,
    min_improvement_fraction: config.min_improvement_fraction ?? 0,
    started_at: now, round: boot ? 0 : 1, stage: boot ? 'IMPLEMENT_VERIFY' : 'PROFILE', status: 'RUNNING', no_gain_rounds: 0,
    reference_source_roots: (config.reference_source_roots ?? []).map(p => resolve(required(p, 'reference source root'))),
    reference_read_limit: config.reference_read_limit ?? 4, reference_reads: 0,
    measurement_protocol: validateMeasurementProtocol(config.measurement_protocol), skill_requirements: config.skill_requirements ?? null, skills_root: config.skills_root ?? null,
    max_goal_rounds: config.max_goal_rounds, optimizer_models: config.optimizer_models ? normalizeOptimizerModels(config.optimizer_models) : undefined, verification_models: config.verification_models ?? null, optimizer: null, optimizer_history: [],
    participants: {}, verifier_ids: [], evidence: {}, history: [], profile: null,
    analysis: boot ? { summary: 'Bootstrap round 0: build and freeze the functional kernel', bootstrap: true, profile_directions: [], proposals: [{ id: BOOTSTRAP_CANDIDATE, origin: 'wiki', mechanism: 'functional baseline kernel from the approved spec', expected_effect: 'correct and measurable baseline', falsifier: 'public golden or hidden gate fails', wiki_ids: [] }] } : null };
}
function artifact(path, rootDir) {
  const file = isAbsolute(path ?? '') ? path : resolve(rootDir, required(path, 'artifact path'));
  const bytes = readFileSync(file);
  return { path: file, sha256: sha(bytes) };
}
export function requireStage(state, stage) {
  if (state.status !== 'RUNNING' || state.stage !== stage) throw new Error(`Fixed loop is ${state.status}/${state.stage}; next action is ${nextAction(state)}.`);
}
export function nextAction(s) {
  if (s.status !== 'RUNNING') return s.status === 'MET' ? (s.phase === 'stage2' ? 'G6 review of ATOM call-path golden alignment, then human G7; MET is not release authorization' : 'checkpoint review then human G5; MET is not acceptance') : 'report the exact stop condition';
  if (s.bootstrap?.status === 'BUILD') return 'BOOTSTRAP round 0: the assigned fresh optimizer builds and freezes the functional kernel (public golden only), then an independent verifier establishes hidden-golden correctness and the perftest baseline; no profile/analyze yet';
  if (s.stage === 'IMPLEMENT_VERIFY' && s.analysis?.no_implementable_route) return 'no implementable route this round (every proposal dropped by its estimate): the optimizer finishes without handoff, then settle records the round as no-gain';
  return { PROFILE: 'profile the current champion (or bind its already captured profile)', WIKI_ANALYSIS: 'mi_wiki analysis + reference retrieval, then mi_loop analyze (each proposal with an estimate) with two extra profile-derived directions', IMPLEMENT_VERIFY: 'implement distinct proposals, independent verification/profile, then mi_loop settle; no routine human question' }[s.stage];
}
export function recordProfile(state, data, rootDir) {
  requireStage(state, 'PROFILE');
  if (!sameKernel(state.champion, data.kernel)) throw new Error('Profile identity does not match the current champion');
  if (!['observed', 'unavailable'].includes(data.status)) throw new Error('profile.status must be observed or unavailable');
  if (data.status === 'unavailable') required(data.fallback, 'profile.fallback (bounded controlled experiment, not guessed hardware)');
  state.profile = { ...artifact(data.path, rootDir), status: data.status, fallback: data.fallback, kernel: state.champion };
  if (state.skill_requirements && data.status === 'observed') {
    if (!data.analysis_path) throw new Error('profile.analysis_path is required: run the loaded rocprof-report helpers (analyze_run.py / capture_check.py) on the capture and bind their output; raw counters alone are not an analysis');
    state.profile.analysis = artifact(data.analysis_path, rootDir);
  }
  // Analysis must read wiki AFTER the current profile; loaded skill methods are not data and stay valid for the round.
  state.participants = Object.fromEntries(Object.entries(state.participants).map(([id, p]) => [id, { round: p.round, receipts: [], skills: p.skills ?? [] }]));
  state.stage = 'WIKI_ANALYSIS'; state.revision += 1;
}

function inside(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && !rel.split(/[\\/]/).includes('..'));
}
function pagesAt(wikiRoot, arch) {
  const root = realpathSync(wikiRoot);
  const dir = join(root, 'wiki', arch);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(n => n.endsWith('.md')).map(name => {
    const file = realpathSync(join(dir, name));
    if (!inside(root, file)) throw new Error('Wiki symlink escaped the configured knowledge root');
    const bytes = readFileSync(file);
    const text = bytes.toString('utf8');
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
    if (!match) return undefined;
    const meta = JSON.parse(match[1]);
    if (meta.arch !== arch) throw new Error(`Wiki metadata/partition mismatch: ${file}`);
    return { ...meta, file_path: file, sha256: sha(bytes), body: text.slice(match[0].length) };
  }).filter(Boolean);
}
function metadata(p) {
  return { id: p.id, title: p.title, arch: p.arch, confidence: p.confidence, type: p.type, file_path: p.file_path, sha256: p.sha256 };
}
/** Bounded native retrieval of the canonical wiki corpus. No internet, execution or cross-arch substitution. */
export function retrieveWiki(wikiRoot, args, pinnedArch) {
  const arch = pinnedArch ?? args.arch;
  if (!['mi300', 'mi350', 'mi400'].includes(arch)) throw new Error('Choose an exact wiki arch (mi300, mi350 or mi400)');
  if (args.arch && args.arch !== arch) throw new Error(`Cross-architecture retrieval refused: pinned ${arch}, requested ${args.arch}`);
  const mode = args.mode ?? 'search';
  const pages = pagesAt(wikiRoot, arch);
  const common = pagesAt(wikiRoot, 'common');
  const limit = Math.max(1, Math.min(8, Number.isSafeInteger(args.limit) ? args.limit : 5));
  if (mode === 'search') {
    const query = required(args.query, 'wiki.query');
    const words = query.toLowerCase().split(/[\s,;]+/).filter(Boolean);
    const ranked = [...pages, ...common].map(p => {
      const title = `${p.id} ${p.title} ${(p.tags ?? []).join(' ')}`.toLowerCase();
      const body = p.body.toLowerCase();
      const score = words.reduce((n, w) => n + (title.includes(w) ? 4 : body.includes(w) ? 1 : 0), 0);
      return { p, score };
    }).filter(r => r.score > 0).sort((a, b) => b.score - a.score || a.p.id.localeCompare(b.p.id));
    return { mode, arch, query, results: ranked.slice(0, limit).map(r => metadata(r.p)),
      scope: `searched wiki/${arch} and wiki/common only; no hits is not a global absence claim` };
  }
  if (mode === 'get_page') {
    const id = required(args.page_id, 'page_id');
    const page = [...pages, ...common].find(p => p.id === id);
    if (!page) throw new Error(`Page ${id} is not in pinned ${arch}/common; no receipt granted`);
    return { mode, arch, ...metadata(page), body: page.body }; // retain qualifiers; do not truncate evidence
  }
  if (mode === 'bottleneck') {
    const map = arch === 'mi350' ? 'mi350' : arch === 'mi400' ? 'mi450' : undefined;
    if (!map) throw new Error('No bottleneck map for this arch; use same-arch pages, not another arch map');
    const file = join(wikiRoot, 'data', `${map}_bottleneck_pmc.json`);
    const bytes = readFileSync(file); const data = JSON.parse(bytes);
    const id = required(args.query, 'bottleneck query');
    const rows = (data.bottlenecks ?? []).filter(b => [b.id, ...(b.aliases ?? [])].some(x => String(x).toLowerCase() === id.toLowerCase()));
    if (!rows.length) throw new Error(`No matching ${arch} bottleneck ${id}; search exact-arch wiki pages`);
    return { mode, arch, query: id, sha256: sha(bytes), file_path: file, results: rows, evidence_status: data.evidence_status };
  }
  throw new Error('wiki.mode must be search, get_page or bottleneck');
}
export function recordWiki(state, actorId, purpose, answer, now = Date.now()) {
  if (!['analysis', 'reference', 'implementation', 'measurement'].includes(purpose)) throw new Error('purpose must be analysis/reference/implementation/measurement');
  if (![state.wiki_arch, 'common'].includes(answer.arch)) throw new Error('Cross-architecture receipt refused');
  if ((answer.results ?? []).some(r => r.arch && ![state.wiki_arch, 'common'].includes(r.arch))) throw new Error('Cross-architecture search result refused');
  const p = state.participants[actorId] ??= { round: state.round, receipts: [], skills: [] };
  if (p.round !== state.round) { p.round = state.round; p.receipts = []; p.skills = []; }
  const ids = answer.mode === 'get_page' ? [answer.id] : (answer.results ?? []).map(r => r.id ?? r.page);
  const sameArchPage = ['get_page', 'bottleneck'].includes(answer.mode) && answer.arch === state.wiki_arch;
  // `answer.arch` is the page's metadata for get_page, so common pages cannot qualify as hardware basis.
  p.receipts.push({ purpose, mode: answer.mode, arch: answer.arch, ids, same_arch_page: sameArchPage,
    query: answer.query, sha256: answer.sha256, at: now });
  p.receipts = p.receipts.slice(-32); state.revision += 1;
}
const SKILL_ARCH = { mi300: ['kernel-wiki'], mi350: ['kernel-wiki', 'rocprof-report', 'mi355-profiling'],
  mi400: ['kernel-wiki', 'rocprof-report', 'mi450-pmc-collect', 'mi450-att-collect', 'mi450-spm-capture', 'mi450-pm-capture', 'mi450-clock-control'] };
export const skillsAllowedFor = arch => SKILL_ARCH[arch] ?? [];
/** Minimum methods each actor must load itself, pinned from the exact arch at init. */
export function skillRequirements(arch) {
  const profiling = arch === 'mi350' ? ['mi355-profiling'] : arch === 'mi400' ? ['mi450-pmc-collect'] : [];
  const analysis = arch === 'mi300' ? [] : ['rocprof-report'];
  return { optimizer: ['kernel-wiki', ...analysis, ...profiling], verifier: [...analysis, ...profiling] };
}
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Read a repository-owned skill without executing it. Returns the whole SKILL.md and absolute paths for its scripts. */
export function readSkill(skillsRoot, name, arch) {
  if (!SKILL_NAME.test(String(name))) throw new Error('skill name must be a kebab-case repository skill');
  const allowed = arch ? skillsAllowedFor(arch) : [...new Set(Object.values(SKILL_ARCH).flat())];
  if (!allowed.includes(name)) throw new Error(`Skill ${name} is not part of the pinned ${arch ?? 'unpinned'} method set (${allowed.join(', ') || 'none'}); do not substitute another architecture's profiling method`);
  const root = realpathSync(skillsRoot), dir = join(root, name), file = join(dir, 'SKILL.md');
  if (!existsSync(file)) throw new Error(`Skill ${name} is missing under ${root}`);
  const real = realpathSync(file);
  if (!inside(root, real)) throw new Error('Skill path escaped the configured skills root');
  const bytes = readFileSync(real);
  const scripts = ['scripts', 'helpers', 'bin'].map(d => join(dirname(real), d)).filter(d => existsSync(d))
    .flatMap(d => readdirSync(d).filter(n => /\.(py|sh|json|txt)$/.test(n)).map(n => join(d, n)));
  return { name, arch: arch ?? null, base_dir: dirname(real), skill_file: real, sha256: sha(bytes), content: bytes.toString('utf8'), scripts: scripts.slice(0, 40),
    note: 'Methods are instructions. Loading is not execution and not hardware evidence; run the named scripts through approved shell/gpu-lock paths and record their outputs.' };
}
export function recordSkill(state, actorId, loaded, now = Date.now()) {
  const p = state.participants[actorId] ??= { round: state.round, receipts: [], skills: [] };
  if (p.round !== state.round) { p.round = state.round; p.receipts = []; p.skills = []; }
  p.skills ??= [];
  p.skills = [...p.skills.filter(s => s.name !== loaded.name), { name: loaded.name, sha256: loaded.sha256, arch: state.wiki_arch, at: now }];
  state.revision += 1;
}
export function skillNeeds(state, actorId, role) {
  if (!state.skill_requirements) return [];
  const group = role === 'verifier' ? 'verifier' : ['root', 'optimizer'].includes(role) ? 'optimizer' : undefined;
  if (!group) return [];
  const p = state.participants[actorId], have = new Set((p?.round === state.round ? p.skills ?? [] : []).map(s => s.name));
  return state.skill_requirements[group].filter(name => !have.has(name)).map(name => `skill: mi_skill name=${name} (your own load; the DSH skill tool or parent load does not count)`);
}
export function receiptNeeds(state, actorId, role = 'worker') {
  const p = state.participants[actorId];
  const receipts = p?.round === state.round ? p.receipts : [];
  const purpose = ['root', 'optimizer'].includes(role) ? 'analysis' : role === 'verifier' ? 'measurement' : 'implementation';
  const needs = [...skillNeeds(state, actorId, role)];
  if (!receipts.some(r => r.purpose === purpose && r.same_arch_page)) needs.push(`${purpose}: get_page of ${state.wiki_arch} hardware/measurement page (or its bottleneck map)`);
  if (role !== 'verifier' && !receipts.some(r => r.purpose === 'reference' && ['search', 'bottleneck'].includes(r.mode))) needs.push('reference: search existing exact-arch optimization recipes (no hits is recorded)');
  return needs;
}
function normalizeMechanism(value) { return String(value).toLowerCase().replace(/[\s_-]+/g, ' ').trim(); }
export function validateProfileDirections(state, data, knownIds, hardwareIds) {
  const directions = data.profile_directions;
  if (!Array.isArray(directions) || directions.length !== 2) throw new Error('Every implementation round needs exactly two EXTRA profile-derived directions in profile_directions, in addition to the wiki method review. They are considered directions, not two mandatory GPU runs.');
  const ids = new Set(), families = new Set(), mechanisms = new Set();
  for (const d of directions) {
    for (const key of ['id', 'mechanism_family', 'mechanism', 'profile_observation', 'expected_effect', 'falsifier', 'resource_tradeoff', 'difference_from_wiki']) required(d[key], `profile_direction.${key}`);
    const family = normalizeMechanism(d.mechanism_family), mechanism = normalizeMechanism(d.mechanism);
    if (ids.has(d.id) || families.has(family) || mechanisms.has(mechanism)) throw new Error('The two extra directions must be distinct mechanism families, not duplicated labels or parameter variants');
    ids.add(d.id); families.add(family); mechanisms.add(mechanism);
    if (!['proposed', 'needs-diagnosis'].includes(d.status)) throw new Error('profile_direction.status must be proposed or needs-diagnosis');
    if (d.status === 'needs-diagnosis') required(d.diagnostic_next, 'profile_direction.diagnostic_next');
    if (state.profile.status !== 'observed' && d.status !== 'needs-diagnosis') throw new Error('Profile is unavailable: extra directions need a labelled diagnostic_next, not invented profile evidence');
    if (!Array.isArray(d.wiki_ids) || !d.wiki_ids.length || d.wiki_ids.some(id => !knownIds.has(id))) throw new Error('Extra profile directions still need this actor\'s current-round same-arch wiki hardware basis');
    if (!d.wiki_ids.some(id => hardwareIds.has(id))) throw new Error('Each extra direction needs a same-arch page/map actually read by this actor, not common-only or search-only citations');
    const wikiProposals = (data.proposals ?? []).filter(p => p.origin !== 'profile' && !directions.some(x => x.id === p.id));
    if (wikiProposals.some(p => normalizeMechanism(p.mechanism) === mechanism)) throw new Error('An extra direction duplicates a wiki proposal; state a genuinely different profile-driven intervention');
  }
  for (const p of data.proposals ?? []) {
    const d = directions.find(x => x.id === p.id);
    if (p.origin !== undefined && !['wiki', 'profile'].includes(p.origin)) throw new Error('proposal.origin must be wiki or profile');
    if (d?.status === 'proposed' && normalizeMechanism(p.mechanism) !== normalizeMechanism(d.mechanism)) throw new Error('The selected profile proposal must implement its declared profile direction, not reuse a wiki mechanism under that id');
    if (p.origin === 'profile' && !d) throw new Error('A selected profile proposal must identify one of the two profile_directions');
    if (d && d.status !== 'proposed') throw new Error('A needs-diagnosis direction cannot be dispatched as an implementation; obtain the missing evidence first or select a supported wiki direction');
    if (d && p.origin === 'wiki') throw new Error('Do not label the same direction both wiki-imported and extra profile-derived');
  }
  return directions.map(d => ({ ...d, profile_anchor: { path: state.profile.path, sha256: state.profile.sha256,
    status: state.profile.status, kernel: state.champion } }));
}
export function recordAnalysis(state, actorId, data, rootDir) {
  requireStage(state, 'WIKI_ANALYSIS');
  const needs = receiptNeeds(state, actorId, 'root');
  if (needs.length) throw new Error(`Round ${state.round} wiki gate: ${needs.join('; ')}`);
  required(data.summary, 'analysis.summary');
  if ((!data.proposals || !data.proposals.length) && data.external_gap) {
    state.analysis = { ...(state.analysis ?? {}), summary: data.summary, proposals: state.analysis?.proposals ?? [], external_gap: required(data.external_gap, 'external_gap'), reference_question: data.reference_question ?? null };
    state.revision += 1; // a documented gap permits bounded research; it does not permit implementation
    return;
  }
  if (!Array.isArray(data.proposals) || !data.proposals.length) throw new Error('analysis.proposals must contain implementable directions; exhaustion triggers structure review, not another human vote');
  const ids = new Set();
  const known = new Set(state.participants[actorId].receipts.flatMap(r => r.ids));
  for (const p of data.proposals) {
    required(p.id, 'proposal.id'); required(p.mechanism, 'proposal.mechanism'); required(p.expected_effect, 'proposal.expected_effect'); required(p.falsifier, 'proposal.falsifier');
    if (ids.has(p.id)) throw new Error('Duplicate proposal id'); ids.add(p.id);
    if (!Array.isArray(p.wiki_ids) || !p.wiki_ids.length || p.wiki_ids.some(id => !known.has(id))) throw new Error('Every proposal must cite actual current-round wiki retrieval ids');
  }
  const hardwareKnown = new Set(state.participants[actorId].receipts.filter(r => r.same_arch_page).flatMap(r => r.ids));
  const estimateCtx = { state, hardwareIds: hardwareKnown, rootDir };
  const estimated = data.proposals.map(p => {
    const { estimate, estimate_unavailable, crossover, ...rest } = p;
    return { ...rest, ...estimateFields(p, `proposal ${p.id}`, estimateCtx, estimatesRequired(state)),
      ...(crossover !== undefined && crossover !== null ? { crossover: validateCrossover(crossover, `proposal ${p.id}`) } : {}) };
  });
  const implementable = estimated.filter(p => !isDropped(p));
  const noRoute = data.no_implementable_route === undefined || data.no_implementable_route === null ? null : required(data.no_implementable_route, 'no_implementable_route');
  if (!implementable.length && !noRoute) throw new Error('Every proposal is dropped by its own estimate: keep at least one decision "implement", or state no_implementable_route:<reason> (the round then settles as no-gain without handoff)');
  if (implementable.length && noRoute) throw new Error(`no_implementable_route contradicts the implementable proposal(s) ${implementable.map(p => p.id).join(', ')}`);
  if (state.no_gain_rounds >= state.architecture_review_after && !data.structure_review) throw new Error('Plateau: include a structure_review (work decomposition, kernel boundary, live buffers, recompute/store); do not stop or ask a routine question');
  const profileDirections = validateProfileDirections(state, data, known, hardwareKnown).map(d => {
    const { estimate, estimate_unavailable, ...rest } = d;
    return { ...rest, ...estimateFields(d, `profile_direction ${d.id}`, estimateCtx, false) };
  });
  for (const p of implementable) {
    const d = profileDirections.find(x => x.id === p.id);
    if (d && isDropped(d)) throw new Error(`proposal ${p.id} implements profile direction ${d.id}, which its own estimate dropped; drop the proposal too or revise the direction's estimate`);
  }
  state.analysis = { summary: data.summary,
    proposals: estimated.map(p => ({ ...p, origin: profileDirections.some(d => d.id === p.id) ? 'profile' : (p.origin ?? 'wiki') })),
    profile_directions: profileDirections, structure_review: data.structure_review,
    ...(noRoute ? { no_implementable_route: noRoute } : {}),
    external_gap: data.external_gap ? required(data.external_gap, 'external_gap') : null,
    reference_question: data.reference_question ? required(data.reference_question, 'reference_question') : null };
  state.stage = 'IMPLEMENT_VERIFY'; state.revision += 1;
}
export function registerVerifier(state, actorId) {
  if (actorId === state.root_id || state.author_ids?.includes(actorId)) throw new Error('Root or author cannot register as an independent verifier');
  if (!state.verifier_ids.includes(actorId)) state.verifier_ids.push(actorId);
  state.revision += 1;
}
export function recordEvidence(state, actorId, data, rootDir) {
  requireStage(state, 'IMPLEMENT_VERIFY');
  if (actorId === state.root_id || state.author_ids?.includes(actorId) || !state.verifier_ids.includes(actorId)) throw new Error('Evidence must come from a registered independent verifier, never the main loop or an implementation worker');
  const needs = receiptNeeds(state, actorId, 'verifier');
  if (needs.length) throw new Error(`Verifier wiki gate: ${needs.join('; ')}`);
  if (data.round !== state.round || data.spec_revision !== state.spec_revision || data.golden_revision !== state.golden_revision) throw new Error('Stale evidence round/spec/golden');
  const kernel = kernelIdentity(data.kernel);
  const proposal = state.analysis.proposals.find(p => p.id === kernel.id);
  if (!proposal) throw new Error('Evidence candidate was not proposed in this round');
  if (isDropped(proposal)) throw new Error(`Candidate ${kernel.id} was dropped by its own estimate; a dropped proposal is never verified`);
  if (!['PASS', 'FAIL', 'INCONCLUSIVE'].includes(data.correctness)) throw new Error('correctness must be PASS/FAIL/INCONCLUSIVE');
  if (!['VALID', 'INVALID', 'NOT_RUN'].includes(data.measurement)) throw new Error('measurement must be VALID/INVALID/NOT_RUN');
  if (!['confirmed', 'refuted', 'inconclusive'].includes(data.mechanism)) throw new Error('mechanism must be confirmed/refuted/inconclusive');
  if (data.correctness !== 'PASS' && data.measurement === 'VALID') throw new Error('No ranking timings from failed correctness');
  const measured = {};
  if (data.measurement === 'VALID') {
    for (const t of state.targets) measured[t.bucket] = positive(data.latency_ns?.[t.bucket], `latency_ns.${t.bucket}`);
    if (state.bootstrap?.status !== 'BUILD' && !data.profile_path && (typeof data.profile_unavailable !== 'string' || !data.profile_unavailable.trim())) throw new Error('Verified candidate needs a profile artifact or a concrete unavailable reason bound to evidence_path');
  }
  let nativeMeasured = null;
  if (state.bootstrap?.status === 'BUILD' && state.bootstrap.native_required && data.measurement === 'VALID') {
    nativeMeasured = {};
    for (const t of state.targets) nativeMeasured[t.bucket] = positive(data.native_latency_ns?.[t.bucket], `native_latency_ns.${t.bucket} (the pinned native baseline measured with the same harness)`);
  }
  const valid = data.measurement === 'VALID';
  const present = v => v !== undefined && v !== null;
  if (valid && estimatesRequired(state) && (!present(data.fair_comparison) || !present(data.bound_check))) throw new Error(`VALID timing needs fair_comparison {${FAIR_ITEMS.join(',')}} (each {status:done|not_applicable|unavailable,note}) and bound_check {bound_ns,measured_ns,gap_note} (estimate_policy=required); otherwise record INVALID`);
  const fairComparison = present(data.fair_comparison) ? validateFairComparison(data.fair_comparison, kernel, valid) : null;
  const boundCheck = present(data.bound_check) ? validateBoundCheck(data.bound_check, proposal, state, measured, valid) : null;
  const proof = artifact(data.evidence_path, rootDir);
  let measurementLog = null;
  if (state.measurement_protocol && data.measurement === 'VALID') {
    if (!data.measurement_log) throw new Error(`VALID timing needs measurement_log: the raw ${PERFTEST_HARNESS}(testGraph=True) output/avg us-per-iter for this exact binary, not a re-typed number`);
    measurementLog = artifact(data.measurement_log, rootDir);
  }
  const profile = data.profile_path ? artifact(data.profile_path, rootDir) : null;
  state.evidence[kernel.id] = { actor_id: actorId, round: state.round, kernel, correctness: data.correctness,
    measurement: data.measurement, mechanism: data.mechanism, latency_ns: measured, native_latency_ns: nativeMeasured, proof, profile, measurement_log: measurementLog,
    profile_unavailable: data.profile_unavailable, note: data.note ?? '', ...(fairComparison ? { fair_comparison: fairComparison } : {}), ...(boundCheck ? { bound_check: boundCheck } : {}) };
  state.revision += 1;
}
function settleBootstrap(state, now) {
  const b = state.bootstrap, evidence = Object.values(state.evidence);
  if (!evidence.length) throw new Error('No independent evidence: run the verifier; a built binary or worker signal is not a verdict');
  const e = state.evidence[b.candidate_id];
  const ok = Boolean(e && e.correctness === 'PASS' && e.measurement === 'VALID' && (!b.native_required || e.native_latency_ns));
  const optimizerCopy = state.optimizer ? { ...state.optimizer } : undefined, analysisCopy = state.analysis;
  if (state.optimizer) { state.last_optimizer_model = state.optimizer.model_identity; state.last_optimizer_index = state.optimizer.index; state.previous_round_model = state.optimizer.model_identity; }
  const expired = (now - state.started_at) / 1000 >= state.max_wall_seconds;
  const reset = () => { state.evidence = {}; state.participants = {}; state.optimizer = null; state.reference_reads = 0; state.author_model_routes = []; };
  let met = false;
  if (ok) {
    state.champion = e.kernel; state.champion_ns = e.latency_ns;
    if (!state.native_baseline) state.native_baseline = e.kernel; // native comparison equals the functional kernel unless a separate native baseline was pinned
    for (const t of state.targets) t.baseline_ns = b.native_required ? e.native_latency_ns[t.bucket] : e.latency_ns[t.bucket];
    b.status = 'DONE'; b.established_at = now; b.kernel = e.kernel;
    met = state.targets.every(t => e.latency_ns[t.bucket] <= t.max_ns);
  } else b.attempts += 1;
  // The entry records the state AFTER the decision, like an ordinary round.
  state.history.push({ round: 0, phase: state.phase, bootstrap: true, optimizer: optimizerCopy, profile: null, analysis: analysisCopy, evidence,
    champion: state.champion, met, outcome: ok ? 'baseline-established' : 'baseline-failed', settled_at: now });
  if (ok) {
    if (met) { state.status = 'MET'; state.stage = 'REVIEW'; }
    else if (state.max_rounds < 1 || expired) { state.status = 'BUDGET_EXHAUSTED'; state.stage = 'STOP'; }
    else { state.round = 1; state.stage = 'PROFILE'; state.profile = null; state.analysis = null; reset(); }
  } else if (expired) { state.status = 'BUDGET_EXHAUSTED'; state.stage = 'STOP'; }
  else if (b.attempts >= b.max_attempts) {
    state.status = 'PAUSED'; state.stage = 'STOP';
    state.stop = { reason: 'budget', code: 'bootstrap-baseline-failed', detail: `The functional baseline was not established after ${b.attempts} bootstrap attempts on different models. Review the evidence; resolving this needs a renewed human decision, not a silent retry.` };
  } else reset(); // another fresh optimizer on a different model retries round 0
  state.revision += 1;
  return { status: state.status, round: state.round, next_action: nextAction(state), champion: state.champion, bootstrap: { status: b.status, attempts: b.attempts, outcome: ok ? 'baseline-established' : 'baseline-failed' } };
}
export function settleLoop(state, now = Date.now()) {
  requireStage(state, 'IMPLEMENT_VERIFY');
  if (state.bootstrap?.status === 'BUILD') {
    if (rotationEnabled(state) && !['finished', 'failed'].includes(state.optimizer?.status)) throw new Error('Wait for the bootstrap optimizer to finish and collect its owned jobs before settling; no human vote');
    return settleBootstrap(state, now);
  }
  if (rotationEnabled(state) && !['finished', 'failed'].includes(state.optimizer?.status)) throw new Error('Wait for the round optimizer to finish and collect its owned jobs before settling/rotating; no human vote');
  const evidence = Object.values(state.evidence);
  // A round whose every proposal was dropped by its own estimate has nothing to verify: it settles as no-gain and consumes the round.
  const noRoute = Boolean(state.analysis?.no_implementable_route) && !evidence.length;
  if (!evidence.length && !noRoute) throw new Error('No independent evidence: run the verifier; FROZEN or a worker signal is not a verdict');
  const valid = evidence.filter(e => e.correctness === 'PASS' && e.measurement === 'VALID');
  const score = values => state.targets.reduce((sum, t) => sum + t.weight * values[t.bucket] / t.baseline_ns, 0);
  const meets = e => state.targets.every(t => e.latency_ns[t.bucket] <= t.max_ns);
  const eligible = valid.some(meets) ? valid.filter(meets) : valid;
  const winner = eligible.sort((a, b) => score(a.latency_ns) - score(b.latency_ns))[0];
  const allMet = winner && state.targets.every(t => winner.latency_ns[t.bucket] <= t.max_ns);
  const improves = winner && state.targets.every(t => winner.latency_ns[t.bucket] <= state.champion_ns[t.bucket])
    && score(winner.latency_ns) < score(state.champion_ns) * (1 - state.min_improvement_fraction);
  if (allMet || improves) { state.champion = winner.kernel; state.champion_ns = winner.latency_ns; }
  // Invalid observations do not establish a plateau or a permanent negative.
  if (improves) state.no_gain_rounds = 0;
  else if (valid.length || noRoute) state.no_gain_rounds += 1;
  state.history.push({ round: state.round, phase: state.phase, optimizer: state.optimizer ? { ...state.optimizer } : undefined, profile: state.profile, analysis: state.analysis, evidence,
    champion: state.champion, met: Boolean(allMet), ...(noRoute ? { outcome: 'no-implementable-route', note: state.analysis.no_implementable_route } : {}), settled_at: now });
  if (state.optimizer) { state.last_optimizer_model = state.optimizer.model_identity; state.last_optimizer_index = state.optimizer.index; state.previous_round_model = state.optimizer.model_identity; }
  if (allMet) { state.status = 'MET'; state.stage = 'REVIEW'; }
  else if (state.round >= state.max_rounds || (now - state.started_at) / 1000 >= state.max_wall_seconds) {
    state.status = 'BUDGET_EXHAUSTED'; state.stage = 'STOP';
  } else {
    // Automatic round transition: never ask which approved direction to pursue next.
    state.round += 1; state.stage = 'PROFILE'; state.profile = null; state.analysis = null; state.evidence = {}; state.participants = {}; state.reference_reads = 0; state.optimizer = null; state.author_model_routes = [];
  }
  state.revision += 1;
  return { status: state.status, round: state.round, next_action: nextAction(state), champion: state.champion, ...(noRoute ? { outcome: 'no-implementable-route' } : {}),
    architecture_review_due: state.no_gain_rounds >= state.architecture_review_after };
}
const SEARCH_TOOLS = /^(?:web_search|web_fetch|mcp__.*__(?:web_search|fetch|conduct_research))$/;
const SHELL = /^(?:pwsh|powershell|bash|sh|shell|exec_command|run_command)$/;
/** Guard explicit file tools and advertised search tools; shell access is heuristic, not an OS sandbox. */
export function roundDenial(state, actorId, role, tool, args, cwd, staleRound, adminRoots = [join(cwd, 'records')]) {
  if (!state) return undefined;
  const active = state.status === 'RUNNING';
  const needs = receiptNeeds(state, actorId, role);
  const gate = `Round ${state.round} ${state.target_gfx}/${state.wiki_arch} wiki gate: ${needs.join('; ')}. Use mi_wiki yourself; old-round, another agent's lookups and skill loading do not count.`;
  if (active && ['spawn_teammate', 'replace_teammate', 'team_task_create', 'mi_design_round', 'mi_candidate_pipeline', 'mi_correctness_debug_round'].includes(tool)) return 'Fixed single loop: do not rebuild a role/task DAG. Use current-round proposals and mi_worker + fresh subagent for independent directions.';
  if (active && tool === 'subagent_fork') return 'Use a fresh subagent with the compact approved goal/profile/wiki packet; do not duplicate the main context or fork the author as a verifier.';
  if (active && isQuestionTool(tool)) return 'Fixed loop: no routine human questions while approved work remains. Continue ' + nextAction(state) + '. Only a genuine permission/safety/budget/human_pause condition permits mi_loop stop, then ask. '
    + HUMAN_POLICY + ' Log the choice you would have asked about with mi_loop decision {topic,chosen,options?,why} (loop-cli: decision --topic T --chosen C [--options a|b] [--why W]), then proceed.';
  if (state.status !== 'MET' && tool === 'update_goal' && args?.action === 'complete') return 'Numeric loop targets are not MET; continue the fixed round instead of completing the runtime goal.';
  if (tool === 'update_goal' && args?.action === 'edit' && args?.objective !== state.objective) return 'The accepted goal is pinned; scope/target changes need human reapproval, not a reference-code side quest.';
  if (active && tool === 'create_goal' && args?.objective !== state.objective) return 'Runtime goal must equal the pinned loop objective; do not replace it with a short-term reference-code investigation.';
  const text = String(args?.command ?? args?.cmd ?? '').replace(/\\/g, '/');
  const path = String(args?.file_path ?? args?.path ?? '').replace(/\\/g, '/');
  const knownOther = Object.entries(ARCH).filter(([, arch]) => arch !== state.wiki_arch).map(([gfx]) => gfx);
  const queryText = JSON.stringify(args ?? {}).replace(/\\/g, '/');
  if (active && (/kernel-wiki/i.test(path + text) || SEARCH_TOOLS.test(tool))) {
    const wrongPartition = /(?:wiki\/|--arch\s+)(mi300|mi350|mi400|mi450)/gi;
    for (const m of (path + ' ' + text + ' ' + queryText).matchAll(wrongPartition)) {
      const a = m[1].toLowerCase() === 'mi450' ? 'mi400' : m[1].toLowerCase();
      if (a !== state.wiki_arch) return `Cross-architecture lookup refused: run is pinned to ${state.target_gfx}/${state.wiki_arch}; requested ${m[1]}. Unknown stays unknown.`;
    }
  }
  if (active && SEARCH_TOOLS.test(tool)) {
    const q = JSON.stringify(args ?? {}).toLowerCase();
    const families = state.wiki_arch === 'mi350' ? /\bmi(?:300|400|430|450)[a-z]*/i : state.wiki_arch === 'mi400' ? /\bmi(?:300|350|355)[a-z]*/i : /\bmi(?:350|355|400|430|450)[a-z]*/i;
    if (families.test(q)) return 'Cross-architecture hardware substitution refused. Query the pinned AMD kernel-wiki and preserve unknowns.';
    if (knownOther.some(gfx => q.includes(gfx)) || /Hopper|Blackwell|\bsm_?(?:90|100)\b/i.test(q)) return 'Cross-architecture hardware substitution refused. Query the pinned AMD kernel-wiki and preserve unknowns.';
    if (needs.length) return gate;
    if (!state.analysis?.external_gap) return 'External search is not the default optimization path. Record the exact same-arch wiki gap with mi_loop analyze first; do not restart reference-code research.';
  }
  if (active && role !== 'verifier' && referenceSourceLookup(state, tool, args, cwd)) {
    if (needs.length) return gate;
    if (!state.analysis?.reference_question) return 'Reference-source research is not the goal. Record the concrete profile-linked reference_question in mi_loop analyze before reading that source.';
    if ((state.reference_reads ?? 0) >= state.reference_read_limit) return 'Reference-source read budget for this round is spent. Implement the bounded recommendation or test the hypothesis; do not keep reading or ask a routine human question.';
  }
  if (active && ['mi_worker'].includes(tool) && state.stage !== 'IMPLEMENT_VERIFY') return `Fixed round: finish ${nextAction(state)} before dispatching implementations`;
  const writing = tool === 'write' || tool === 'edit';
  if (!active && writing) {
    const target = resolve(cwd, args?.file_path ?? '');
    const key = p => process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p);
    if (!adminRoots.some(r => inside(key(r), key(target)))) return 'Fixed loop is stopped or awaiting acceptance: no further kernel edits. Stage2 must start its separately authorized round first; records/reporting remain writable.';
  }
  if (!active && SHELL.test(tool) && /\b(?:hipcc|nvcc|rocprofv3)\b|git\s+(?:apply|commit)/i.test(text)) return 'The fixed loop is stopped or awaiting acceptance; do not keep running kernel experiments beyond its budget/scope.';
  // Administrative records remain writable so failures/unknowns can be recorded without a deadlock.
  if (active && writing) {
    const full = resolve(cwd, args?.file_path ?? '').replace(/\\/g, '/');
    if (/(?:^|\/)records\/(?:goal|spec)\.md$/i.test(full)) return 'The long-term goal/spec is pinned. A changed acceptance contract needs explicit human reapproval, not another in-loop edit.';
    const pathKey = p => process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p);
    const admin = adminRoots.some(r => inside(pathKey(r), pathKey(full)));
    if (!admin && rotationEnabled(state) && role === 'root') return 'The root is a lightweight controller. Only the assigned fresh round optimizer and its workers author optimization code.';
    if (!admin && role === 'retired-optimizer') return 'This optimizer round is over. Report to the controller; do not optimize the next round yourself.';
    if (!admin && role === 'verifier') return 'Independent verifier cannot edit candidate code';
    if (!admin && staleRound !== undefined && staleRound !== state.round) return 'Worker belongs to an older round; record BLOCKED and ask the main loop to rescope, never continue old code edits.';
    if (!admin && role !== 'verifier') {
      if (state.stage !== 'IMPLEMENT_VERIFY') return `Fixed round: code edits wait for ${nextAction(state)}`;
      if (needs.length) return gate;
    }
  }
  const profiler = /\brocprof(?:v3|-compute|-sys)\b/i.test(text);
  if (active && SHELL.test(tool) && profiler) {
    if (rotationEnabled(state) && ['root', 'retired-optimizer'].includes(role)) return 'Profiling belongs to the current round optimizer/independent verifier, not the old optimization context.';
    if (role === 'worker') return 'Implementation workers do bring-up only; ask the independent verifier/main loop for authorized profiling, not a human vote.';
    if (['root', 'optimizer'].includes(role) && state.stage === 'PROFILE') {
      const receipts = state.participants[actorId]?.round === state.round ? state.participants[actorId].receipts : [];
      if (!receipts.some(r => r.purpose === 'measurement' && r.same_arch_page)) return `Profile setup: mi_wiki get_page purpose=measurement for ${state.wiki_arch} collection rules first; no diagnostic guess before capture.`;
    } else if (needs.length) return gate;
  }
  if (active && SHELL.test(tool) && needs.length && /(?:hipcc|nvcc|git\s+(?:apply|commit)|Set-Content|Add-Content|write_text|writeFile|curl\s|wget\s)/i.test(text)) return gate;
  return undefined;
}
export function renderLoop(state, actorId, role = 'root') {
  if (!state) return '';
  const needs = receiptNeeds(state, actorId, role);
  return [
    `Fixed kernel loop: goal="${state.objective}"; target=${state.target_gfx}/${state.wiki_arch}; round ${state.round}/${state.max_rounds}; ${state.status}/${state.stage}.`,
    `Pinned spec=${state.spec_revision}, golden=${state.golden_revision}; champion=${state.champion.id}@${state.champion.commit}; native baseline=${state.native_baseline?.id ?? 'the functional kernel (measured in round 0)'} (never replace the oracle or native comparison).`,
    state.measurement_protocol ? `Performance basis (frozen): ${PERFTEST_HARNESS}(testGraph=True), aiter ${String(state.measurement_protocol.aiter_commit).slice(0, 12)}, num_iters=${state.measurement_protocol.num_iters}, num_warmup=${state.measurement_protocol.num_warmup}, num_rotate_args=${state.measurement_protocol.num_rotate_args}. Rank only on its avg us/iter; rocprof/PMC/ATT/SPM runs diagnose and never rank.` : '',
    state.bootstrap?.status === 'BUILD' ? `BOOTSTRAP round 0 (attempt ${state.bootstrap.attempts + 1}/${state.bootstrap.max_attempts}): the functional kernel does not exist yet. Build and freeze candidate "${state.bootstrap.candidate_id}" (public golden bring-up only); the independent verifier then establishes hidden-golden correctness and the baseline timings. No profile/analyze in round 0.` : '',
    `Bucket targets: ${state.targets.map(t => `${t.bucket} <= ${t.max_ns}ns (native ${t.baseline_ns ?? 'to be measured in round 0'}${t.baseline_ns == null ? '' : 'ns'})`).join('; ')}. Next: ${nextAction(state)}.`,
    rotationEnabled(state) ? `Round optimizer: ${state.optimizer ? `${state.optimizer.model_identity} / ${state.optimizer.session_id} [${state.optimizer.status}]` : 'not assigned; controller must start_optimizer'}. Each round is a NEW agent, next model differs; root only controls immutable state/evidence.` : '',
    `Your current-round wiki requirements (${role}): ${needs.length ? needs.join('; ') : 'satisfied'}. Every new participant retrieves for itself; no cross-arch guessing or routine human interruption.`,
    state.analysis?.profile_directions ? `Extra profile directions: ${state.analysis.profile_directions.map(d => `${d.id}/${d.mechanism_family} [${d.status}]`).join('; ')}. They remain separate from the wiki review; implement the ranked shortlist, not every direction automatically.` : '',
    `Performance method: ${estimatePolicyText(state)}${state.analysis?.proposals?.some(p => p.estimate || p.estimate_unavailable) ? ` Estimates: ${state.analysis.proposals.map(p => `${p.id}=${p.estimate ? `${p.estimate.decision}/bound ${p.estimate.bound_ns ?? 'unknown'}/${p.estimate.vs_baseline}` : p.estimate_unavailable ? 'unavailable' : 'none'}`).join('; ')}.` : ''}${state.analysis?.no_implementable_route ? ` NO IMPLEMENTABLE ROUTE: ${state.analysis.no_implementable_route}` : ''}`,
    state.no_gain_rounds >= state.architecture_review_after ? 'STRUCTURE REVIEW DUE inside this round: re-open decomposition/kernel boundaries/live buffers/recompute-store. This is not a stop or a human vote.' : '',
    role === 'root' ? HUMAN_POLICY : '',
  ].filter(Boolean).join('\n');
}
export function stopLoop(state, reason, detail) {
  if (!STOP_REASONS.includes(reason)) throw new Error(`stop.reason must be ${STOP_REASONS.join('/')}; no-gain or a difficult reference is not a reason`);
  required(detail, 'concrete stop detail');
  state.status = reason === 'budget' ? 'BUDGET_EXHAUSTED' : 'PAUSED'; state.stage = 'STOP';
  state.stop = { reason, detail }; state.revision += 1;
}
export function handleLoopAction(state, action, data, actorId, rootDir) {
  if (action === 'status') return state;
  if (action === 'profile') recordProfile(state, data, rootDir);
  else if (action === 'analyze') recordAnalysis(state, actorId, data, rootDir);
  else if (action === 'register_verifier') registerVerifier(state, required(data.session_id, 'session_id'));
  else if (action === 'record_evidence') recordEvidence(state, actorId, data, rootDir);
  else if (action === 'settle') return settleLoop(state);
  else if (action === 'stop') stopLoop(state, data.reason, data.detail);
  else throw new Error('Unsupported mi_loop action');
  return { status: state.status, stage: state.stage, round: state.round, revision: state.revision, next_action: nextAction(state) };
}
export function conciseStatus(state) {
  return { objective: state.objective, phase: state.phase, target_gfx: state.target_gfx, wiki_arch: state.wiki_arch,
    revision: state.revision, round: state.round, status: state.status, stage: state.stage, targets: state.targets,
    measurement_protocol: state.measurement_protocol ?? null, estimate_policy: estimatePolicy(state),
    bootstrap: state.bootstrap ?? null,
    champion: state.champion, optimizer: state.optimizer ?? null, optimizer_models: state.optimizer_models ?? null, evidence_candidates: Object.keys(state.evidence),
    profile_directions: (state.analysis?.profile_directions ?? []).map(d => ({ id: d.id, mechanism_family: d.mechanism_family, status: d.status })),
    proposal_estimates: (state.analysis?.proposals ?? []).map(p => ({ id: p.id, decision: p.estimate?.decision ?? (p.estimate_unavailable ? 'implement (estimate unavailable)' : null), bound_ns: p.estimate?.bound_ns ?? null, vs_baseline: p.estimate?.vs_baseline ?? null })),
    ...(state.analysis?.no_implementable_route ? { no_implementable_route: state.analysis.no_implementable_route } : {}),
    architecture_review_due: state.no_gain_rounds >= state.architecture_review_after, next_action: nextAction(state) };
}
export function participantRole(state, actorId, rootId) {
  if (actorId === rootId) return 'root';
  if (isCurrentOptimizer(state, actorId)) return 'optimizer';
  if (isOptimizerAuthor(state, actorId)) return 'retired-optimizer';
  return state?.verifier_ids.includes(actorId) ? 'verifier' : 'worker';
}
export function enforceWallCap(state, now = Date.now()) {
  if (state?.status === 'RUNNING' && (now - state.started_at) / 1000 >= state.max_wall_seconds) {
    state.status = 'BUDGET_EXHAUSTED'; state.stage = 'STOP'; state.revision += 1; return true;
  }
  return false;
}
export function referenceSourceLookup(state, tool, args, cwd) {
  if (!['read', 'grep', 'glob'].includes(tool)) return false;
  const key = p => process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p);
  const target = key(resolve(cwd, args?.file_path ?? args?.path ?? '.'));
  return (state.reference_source_roots ?? []).some(root => inside(key(root), target));
}
export const PERFTEST_HARNESS = 'aiter.test_common.perftest';
/** The approved performance-ranking basis: aiter perftest in hipgraph replay mode, pinned to an aiter revision. */
export function validateMeasurementProtocol(m) {
  if (m === undefined || m === null) return null;
  if (m.harness !== PERFTEST_HARNESS) throw new Error(`measurement_protocol.harness must be ${PERFTEST_HARNESS}; no private timing loop substitutes for the approved basis`);
  if (m.testGraph !== true) throw new Error('measurement_protocol.testGraph must be true (perftest with CUDA/HIP graph replay)');
  const int = (v, name) => { if (!Number.isSafeInteger(v) || v < 1) throw new Error(`measurement_protocol.${name} must be a positive integer`); return v; };
  return { harness: PERFTEST_HARNESS, testGraph: true, aiter_commit: required(m.aiter_commit, 'measurement_protocol.aiter_commit'),
    num_iters: int(m.num_iters ?? 101, 'num_iters'), num_warmup: int(m.num_warmup ?? 2, 'num_warmup'),
    num_rotate_args: m.num_rotate_args === undefined ? 0 : (Number.isSafeInteger(m.num_rotate_args) && m.num_rotate_args >= 0 ? m.num_rotate_args : (() => { throw new Error('measurement_protocol.num_rotate_args must be a non-negative integer (0 = harness-chosen cache rotation)'); })()),
    profile_warm_iters: int(m.profile_warm_iters ?? 1, 'profile_warm_iters') };
}
export const BOOTSTRAP_CANDIDATE = 'functional-v0';
export function validateBootstrap(b) {
  if (b === undefined || b === null || b === false) return null;
  const cfg = b === true ? {} : b;
  if (typeof cfg !== 'object') throw new Error('bootstrap must be true or {max_attempts?}');
  const max = cfg.max_attempts ?? 3;
  if (!Number.isSafeInteger(max) || max < 1) throw new Error('bootstrap.max_attempts must be a positive integer');
  return { max_attempts: max };
}
export function validateInitExtras(c) {
  validateBootstrap(c.bootstrap);
  if (c.bootstrap && (c.functional_kernel || c.functional_latency_ns)) throw new Error('bootstrap builds the functional kernel in round 0; do not also supply functional_kernel or functional_latency_ns');
  validateMeasurementProtocol(c.measurement_protocol);
  if (c.estimate_policy !== undefined && !ESTIMATE_POLICIES.includes(c.estimate_policy)) throw new Error(`estimate_policy must be ${ESTIMATE_POLICIES.join('|')} (default required for a new loop)`);
  if (c.max_goal_rounds !== undefined && (!Number.isSafeInteger(c.max_goal_rounds) || c.max_goal_rounds < 1)) throw new Error('max_goal_rounds must be a positive safe integer');
  if (c.reference_source_roots !== undefined && !Array.isArray(c.reference_source_roots)) throw new Error('reference_source_roots must be an array');
  if (c.reference_read_limit !== undefined && (!Number.isSafeInteger(c.reference_read_limit) || c.reference_read_limit < 1)) throw new Error('reference_read_limit must be a positive integer');
  if (c.architecture_review_after !== undefined && (!Number.isSafeInteger(c.architecture_review_after) || c.architecture_review_after < 1)) throw new Error('architecture_review_after must be a positive integer');
  if (c.min_improvement_fraction !== undefined && (!Number.isFinite(c.min_improvement_fraction) || c.min_improvement_fraction < 0 || c.min_improvement_fraction >= 1)) throw new Error('min_improvement_fraction must be in [0,1), determined from the approved measurement protocol');
}
export function persistWikiAnswer(rootDir, state, actorId, purpose, answer) {
  const dir = join(dirname(loopPath(rootDir, state.root_id)), 'wiki', `r${state.round}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${String(actorId).replace(/[^a-zA-Z0-9_-]/g, '_')}-${purpose}-${state.revision}.json`);
  writeFileSync(file, JSON.stringify(answer, null, 2) + '\n', 'utf8');
  return file;
}