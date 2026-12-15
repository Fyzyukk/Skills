// Performance-method gates: estimate before implementing (analyze), codegen check (handoff),
// fair comparison + bound check (VALID evidence), estimate_policy, progress carrying, briefs,
// and the same validation through loop-cli (spawnSync end to end). CPU-only: temp dirs and
// synthetic wiki/skills/artifacts; no GPU, no model, no git, no network.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  initLoop, recordProfile, recordWiki, retrieveWiki, recordAnalysis, registerVerifier, recordEvidence, settleLoop, validateHandoff, validateEstimate,
  estimatePolicy, conciseStatus, renderLoop, nextAction, loopPath, HUMAN_POLICY, ESTIMATE_POLICIES, DATA_SHAPE_EXAMPLES, isDropped,
} from './round-loop.mjs';
import { optimizerHandoff } from './optimizer-rotation.mjs';
import { verifierBrief, frozenCandidates } from './loop-automation.mjs';
import { syncRoundProgress, readRoundProgress, progressPaths } from './round-progress.mjs';
import { roundTools } from './round-tools.mjs';
import { adapterBlock } from './loop-driver.mjs';
import { validEstimate, validCodegen, fairComparison, boundCheck, withFair, FAIR_ITEMS, CODEGEN_UNAVAILABLE } from './estimate-fixtures.mjs';

const ROOT = 'root-est';
const V = 'verifier-est';
const T0 = 1_700_000_000_000;
const APPROVAL = { approved_by: 'human', revisions: 'spec@r1,golden@r1' };
const sha = s => createHash('sha256').update(s).digest('hex');
const FIX = mkdtempSync(join(tmpdir(), 'mi-estimate-gates-'));
after(() => rmSync(FIX, { recursive: true, force: true }));
function put(path, text) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text, 'utf8'); return path; }
const WIKI = join(FIX, 'kernel-wiki');
const page = (arch, id, meta, body) => put(join(WIKI, 'wiki', arch, `${id}.md`), `---\n${JSON.stringify({ id, arch, ...meta })}\n---\n${body}\n`);
page('mi350', 'mi350-lds', { title: 'LDS bank conflicts', type: 'hardware', confidence: 'measured', tags: ['lds', 'mfma', 'recipe'] }, 'synthetic same-arch hardware page');
page('mi350', 'mi350-timing', { title: 'Timing protocol', type: 'measurement', confidence: 'documented', tags: ['timing'] }, 'synthetic measurement page');
page('mi350', 'mi350-unread', { title: 'Unread page', type: 'hardware', confidence: 'measured', tags: ['other'] }, 'never fetched by the actor');
page('common', 'common-method', { title: 'Estimate method', type: 'concept', confidence: 'documented', tags: ['lds', 'mfma', 'recipe'] }, 'generic method page');
const DIR = join(FIX, 'task');
put(join(DIR, 'records', 'profile.json'), '{"kind":"profile"}');
put(join(DIR, 'records', 'measure', 'bound.json'), '{"kind":"own measurement"}');
put(join(DIR, 'records', 'sealed', 'hidden.json'), '{"hidden":true}');
const ISA = put(join(DIR, 'records', 'isa', 'a.s'), '; synthetic ISA for a\n');
put(join(DIR, 'outside', 'isa.s'), '; not a records path\n');
const BASE = { id: 'base', commit: 'base-c', code_object_sha256: sha('base') };
const cand = id => ({ id, commit: `commit-${id}`, code_object_sha256: sha(`co-${id}`) });
const MEETS = { m128: 500, m4096: 11000 };
const BETTER = { m128: 900, m4096: 18000 };

function config(over = {}) {
  return { objective: 'gemm meets targets on gfx950', target_gfx: 'gfx950', spec_revision: 'spec@r1', golden_revision: 'golden@r1', functional_kernel: BASE,
    targets: [{ bucket: 'm128', baseline_ns: 1000, max_ns: 400 }, { bucket: 'm4096', baseline_ns: 20000, max_ns: 8000 }], max_rounds: 5, max_wall_seconds: 3600, ...over };
}
function lookup(s, actor, purpose, args) { const a = retrieveWiki(WIKI, args, s.wiki_arch); recordWiki(s, actor, purpose, a, T0); return a; }
function atAnalysis(over = {}) {
  const s = initLoop(config(over), ROOT, APPROVAL, T0);
  recordProfile(s, { kernel: s.champion, status: 'observed', path: 'records/profile.json' }, DIR);
  lookup(s, ROOT, 'analysis', { mode: 'get_page', page_id: 'mi350-lds' });
  lookup(s, ROOT, 'reference', { mode: 'search', query: 'lds mfma recipe' });
  return s;
}
const dirs = (extra = [{}, {}]) => ['cross-item-overlap', 'operand-reuse'].map((family, i) => ({ id: `extra-${i}`, mechanism_family: family, mechanism: `profile-derived ${family}`,
  profile_observation: 'synthetic observation', expected_effect: 'lower latency', falsifier: 'signal unchanged', resource_tradeoff: 'more live registers',
  difference_from_wiki: 'not LDS padding', wiki_ids: ['mi350-lds'], status: 'proposed', ...extra[i] }));
const prop = (id, est = {}, extra = {}) => ({ id, mechanism: `wiki mechanism ${id}`, expected_effect: 'lower stall', falsifier: 'stall unchanged', wiki_ids: ['mi350-lds'],
  ...(est === null ? {} : { estimate: validEstimate(est) }), ...extra });
const analyze = (s, proposals, extra = {}) => recordAnalysis(s, ROOT, { summary: 'synthetic analysis', proposals, profile_directions: dirs(), ...extra }, DIR);
function verifierReady(s) { registerVerifier(s, V); lookup(s, V, 'measurement', { mode: 'get_page', page_id: 'mi350-timing' }); }
let evN = 0;
const evidence = (s, id, over = {}) => ({ round: s.round, spec_revision: s.spec_revision, golden_revision: s.golden_revision, kernel: cand(id), correctness: 'PASS', measurement: 'VALID',
  mechanism: 'confirmed', latency_ns: MEETS, profile_unavailable: 'synthetic: no profiler', evidence_path: put(join(DIR, 'records', 'ev', `${id}-${evN++}.json`), '{}'), ...over });

// ---------------------------------------------------------------- policy
test('estimate_policy: required by default for a new loop, optional on request, legacy states behave as optional; shown in status/render', () => {
  assert.deepEqual(ESTIMATE_POLICIES, ['required', 'optional']);
  const s = initLoop(config(), ROOT, APPROVAL, T0);
  assert.equal(s.estimate_policy, 'required'); assert.equal(estimatePolicy(s), 'required');
  assert.equal(initLoop(config({ estimate_policy: 'optional' }), ROOT, APPROVAL, T0).estimate_policy, 'optional');
  assert.throws(() => initLoop(config({ estimate_policy: 'strict' }), ROOT, APPROVAL, T0), /estimate_policy must be required\|optional/);
  const legacy = structuredClone(s); delete legacy.estimate_policy;
  assert.equal(estimatePolicy(legacy), 'optional');
  assert.equal(conciseStatus(s).estimate_policy, 'required'); assert.equal(conciseStatus(legacy).estimate_policy, 'optional');
  assert.match(renderLoop(s, ROOT, 'root'), /estimate_policy=required: analyze refuses a proposal without estimate/);
  assert.match(renderLoop(legacy, ROOT, 'root'), /estimate_policy=optional \(legacy\/escape hatch\)/);
  assert.ok(renderLoop(s, ROOT, 'root').includes(HUMAN_POLICY), 'HUMAN_POLICY kept');
});

// ---------------------------------------------------------------- estimate matrix
test('analyze (required): every proposal needs a valid estimate or estimate_unavailable; refusal matrix', () => {
  const s = atAnalysis();
  const refuse = (p, re, extra) => assert.throws(() => analyze(s, [p], extra), re);
  refuse(prop('a', null), /proposal a: estimate is required before implementing/);
  refuse(prop('a', null, { estimate_unavailable: '  ' }), /estimate_unavailable is required/);
  refuse(prop('a', {}, { estimate_unavailable: 'x' }), /estimate OR estimate_unavailable, not both/);
  refuse(prop('a', null, { estimate: 'fast' }), /estimate must be an object/);
  refuse(prop('a', { bucket_class: 'compute' }), /bucket_class must be latency\|throughput\|mixed\|unknown/);
  refuse(prop('a', { critical_path: '' }), /critical_path/);
  refuse(prop('a', { resource_bound: 'hbm' }), /resource_bound must be \{resource,basis\} or "unknown"/);
  refuse(prop('a', { resource_bound: { resource: 'LDS', basis: '' } }), /resource_bound\.basis is required/);
  for (const bad of [0, -5, '300', undefined, Number.NaN]) refuse(prop('a', { bound_ns: bad }), /bound_ns must be a positive number or null/);
  refuse(prop('a', { bound_ns: 300 }), /bound_ns with bound_basis "unknown" has no source/);
  refuse(prop('a', { unknown_reason: undefined }), /unknown_reason \(bound_basis is "unknown"\)/);
  refuse(prop('a', { bound_basis: 'mi350-unread' }), /must cite your own current-round mi350 wiki page\/map id/);
  refuse(prop('a', { bound_basis: 'common-method' }), /must cite your own current-round mi350/, 'a common page is not a same-arch number source');
  refuse(prop('a', { bound_basis: 'records/measure/missing.json' }), /must cite your own current-round/);
  refuse(prop('a', { bound_basis: 'records/sealed/hidden.json' }), /sealed hidden-test directory/);
  refuse(prop('a', { vs_baseline: 'faster' }), /vs_baseline must be worse\|comparable\|better\|unknown/);
  refuse(prop('a', { decision: 'maybe' }), /decision must be implement\|drop/);
  refuse(prop('a', { decision: 'drop' }), /drop_reason \(decision is drop\)/);
  refuse(prop('a', { vs_baseline: 'worse' }), /dropped before it is written/);
  refuse(prop('a', { bucket: 'm999' }), /not an approved bucket/);
  refuse(prop('a', { bound_ns: 1200, bound_basis: 'mi350-lds', bucket: 'm128', vs_baseline: 'comparable' }), /already exceeds the champion's 1000ns on m128/);
  refuse(prop('a', {}, { crossover: { dimension: 'M', models: [{ impl: 'a', time_model: 't' }], crossover: 'M=256' } }), /at least two/);
  refuse(prop('a', {}, { crossover: { dimension: 'M', models: [{ impl: 'a', time_model: 't' }, { impl: '', time_model: 't' }], crossover: 'M=256' } }), /models\[1\]\.impl/);
  refuse(prop('a', {}, { crossover: { dimension: '', models: [] } }), /at least two|dimension/);
  assert.equal(s.stage, 'WIKI_ANALYSIS', 'refusals change nothing');
  assert.equal(s.analysis, null);
});

test('analyze (required): accepted shapes store normalized estimates, own-receipt wiki basis and hashed artifact basis', () => {
  const s = atAnalysis();
  analyze(s, [
    prop('wiki-basis', { bucket_class: 'latency', critical_path: '2 dependent global round trips + barrier', resource_bound: { resource: 'LDS', basis: 'mi350-lds' }, bound_ns: 400, bound_basis: 'mi350-lds', vs_baseline: 'better', bucket: 'm128' }),
    prop('artifact-basis', { bucket_class: 'throughput', bound_ns: 15000, bound_basis: 'records/measure/bound.json', vs_baseline: 'comparable' }),
    prop('unavail', null, { estimate_unavailable: 'no same-arch page covers this resource yet' }),
    prop('xover', {}, { crossover: { dimension: 'M', models: [{ impl: 'small-tile', time_model: 'launch + 2 round trips' }, { impl: 'large-tile', time_model: 'bytes / rate' }], crossover: 'M near 512' } }),
  ]);
  assert.equal(s.stage, 'IMPLEMENT_VERIFY');
  const [w, a, u, x] = s.analysis.proposals;
  assert.deepEqual(w.estimate.bound_refs, { wiki_ids: ['mi350-lds'], artifacts: [] }); assert.equal(w.estimate.bucket, 'm128');
  assert.equal(a.estimate.bound_refs.artifacts[0].sha256, sha('{"kind":"own measurement"}'));
  assert.equal(u.estimate_unavailable, 'no same-arch page covers this resource yet'); assert.equal(u.estimate, undefined);
  assert.equal(x.crossover.models.length, 2);
  assert.deepEqual(conciseStatus(s).proposal_estimates.map(p => p.decision), ['implement', 'implement', 'implement (estimate unavailable)', 'implement']);
  assert.match(renderLoop(s, ROOT, 'root'), /Estimates: wiki-basis=implement\/bound 400\/better/);
  // validateEstimate is exported for hosts: same rules.
  assert.throws(() => validateEstimate(validEstimate({ bound_ns: 5 }), 'x', { state: s, hardwareIds: new Set() }), /no source/);
});

test('profile_directions may carry an optional estimate (validated when present); a proposal cannot implement a dropped direction', () => {
  const s = atAnalysis();
  assert.throws(() => recordAnalysis(s, ROOT, { summary: 'x', proposals: [prop('a')], profile_directions: dirs([{ estimate: { bucket_class: 'x' } }, {}]) }, DIR), /profile_direction extra-0\.estimate\.bucket_class/);
  const dropped = dirs([{ estimate: validEstimate({ decision: 'drop', drop_reason: 'bound worse', vs_baseline: 'worse' }) }, {}]);
  assert.throws(() => recordAnalysis(s, ROOT, { summary: 'x', proposals: [prop('extra-0', {}, { mechanism: dropped[0].mechanism })], profile_directions: dropped }, DIR), /which its own estimate dropped/);
  recordAnalysis(s, ROOT, { summary: 'x', proposals: [prop('a')], profile_directions: dirs([{ estimate: validEstimate() }, { estimate_unavailable: 'needs a trace' }]) }, DIR);
  assert.equal(s.analysis.profile_directions[0].estimate.decision, 'implement');
  assert.equal(s.analysis.profile_directions[1].estimate_unavailable, 'needs a trace');
  assert.ok(s.analysis.profile_directions[0].profile_anchor, 'profile anchor kept');
});

test('drop semantics: dropped proposals are recorded but never handed off or verified; zero implementable needs no_implementable_route', () => {
  const s = atAnalysis();
  const drop = id => prop(id, { decision: 'drop', drop_reason: 'bound already worse than champion', vs_baseline: 'worse' });
  assert.throws(() => analyze(s, [drop('d1')]), /keep at least one decision "implement", or state no_implementable_route/);
  assert.throws(() => analyze(s, [drop('d1'), prop('a')], { no_implementable_route: 'all worse' }), /contradicts the implementable proposal\(s\) a/);
  analyze(s, [drop('d1'), prop('a')]);
  assert.equal(isDropped(s.analysis.proposals[0]), true);
  assert.throws(() => validateHandoff(s, { candidate_ids: ['d1'], summary: 'x', candidates: [{ id: 'd1', kernel: cand('d1'), codegen_unavailable: 'x' }] }, { rootDir: DIR }), /Dropped by its own estimate.*d1/);
  verifierReady(s);
  assert.throws(() => recordEvidence(s, V, withFair(evidence(s, 'd1')), DIR), /dropped by its own estimate; a dropped proposal is never verified/);
  const fc = frozenCandidates({ ...s, optimizer: { handoff: { manifest_path: join(DIR, 'records', 'm-drop.json') } } }, { branches: {} }, DIR);
  assert.deepEqual(fc.incomplete, ['a'], 'default candidate ids exclude dropped proposals');
});

test('no implementable route: handoff refused, settle records a no-gain round and consumes it; structure review counts it', () => {
  const s = atAnalysis({ architecture_review_after: 1 });
  const drop = id => prop(id, { decision: 'drop', drop_reason: 'bound worse', vs_baseline: 'worse' });
  analyze(s, [drop('d1'), drop('d2')], { no_implementable_route: 'every route is bound-limited above the champion' });
  assert.equal(s.stage, 'IMPLEMENT_VERIFY'); assert.equal(s.analysis.no_implementable_route, 'every route is bound-limited above the champion');
  assert.match(nextAction(s), /no implementable route this round/);
  assert.equal(conciseStatus(s).no_implementable_route, 'every route is bound-limited above the champion');
  assert.throws(() => validateHandoff(s, { candidate_ids: ['d1'], summary: 'x' }, { rootDir: DIR }), /no implementable route.*nothing to hand off/);
  const out = settleLoop(s, T0 + 10);
  assert.equal(out.outcome, 'no-implementable-route'); assert.equal(out.round, 2); assert.equal(s.no_gain_rounds, 1); assert.equal(out.architecture_review_due, true);
  assert.equal(s.history[0].outcome, 'no-implementable-route'); assert.deepEqual(s.history[0].evidence, []);
  assert.deepEqual(s.champion, BASE, 'champion unchanged');
  // An ordinary round without evidence still refuses to settle.
  const t = atAnalysis(); analyze(t, [prop('a')]);
  assert.throws(() => settleLoop(t, T0 + 1), /No independent evidence/);
});

test('optional policy and legacy states: new fields are not required but validated when present', () => {
  for (const make of [() => atAnalysis({ estimate_policy: 'optional' }), () => { const s = atAnalysis(); delete s.estimate_policy; return s; }]) {
    const s = make();
    assert.throws(() => analyze(s, [prop('a', { bucket_class: 'nope' })]), /bucket_class/);
    analyze(s, [prop('a', null), prop('b', { decision: 'drop', drop_reason: 'r', vs_baseline: 'worse' })]);
    assert.equal(s.analysis.proposals[0].estimate, undefined);
    const ho = validateHandoff(s, { candidate_ids: ['a'], summary: 'x', candidates: [{ id: 'a', kernel: cand('a') }] }, { rootDir: DIR });
    assert.equal(ho.candidates[0].codegen, undefined);
    assert.throws(() => validateHandoff(s, { candidate_ids: ['a'], summary: 'x', candidates: [{ id: 'a', kernel: cand('a'), codegen: { registers: {} } }] }, { rootDir: DIR }), /registers\.vgpr/);
    assert.throws(() => validateHandoff(s, { candidate_ids: ['b'], summary: 'x' }, { rootDir: DIR }), /Dropped by its own estimate/, 'drop semantics hold under optional too');
    verifierReady(s);
    assert.throws(() => recordEvidence(s, V, evidence(s, 'a', { fair_comparison: { interleaved_ab: { status: 'done', note: 'x' } } }), DIR), /fair_comparison\.resolved_runtime_path/);
    recordEvidence(s, V, evidence(s, 'a'), DIR);
    assert.equal(s.evidence.a.fair_comparison, undefined);
  }
});

// ---------------------------------------------------------------- codegen
test('handoff codegen (required): refusal matrix, codegen_unavailable, hashed ISA artifact under records', () => {
  const s = atAnalysis(); analyze(s, [prop('a'), prop('b')]);
  const h = cands => validateHandoff(s, { candidate_ids: cands.map(c => c.id), summary: 'frozen', candidates: cands }, { rootDir: DIR });
  const k = { id: 'a', kernel: cand('a'), worktree: DIR };
  const refuse = (over, re) => assert.throws(() => h([{ ...k, ...over }]), re);
  refuse({}, /candidate a: codegen is required \(estimate_policy=required\): read the ISA/);
  refuse({ codegen_unavailable: '' }, /codegen_unavailable is required/);
  refuse({ codegen: validCodegen(ISA), codegen_unavailable: 'x' }, /codegen OR codegen_unavailable, not both/);
  refuse({ codegen: 'fine' }, /codegen must be an object/);
  refuse({ codegen: validCodegen(ISA, 'opt', { registers: { vgpr: 1, agpr: 0 } }) }, /registers\.sgpr must be a non-negative number or "unknown"/);
  refuse({ codegen: validCodegen(ISA, 'opt', { scratch_or_spill_bytes: 'none' }) }, /scratch_or_spill_bytes/);
  refuse({ codegen: validCodegen(ISA, 'opt', { lds_bytes: -1 }) }, /lds_bytes/);
  refuse({ codegen: validCodegen(ISA, 'opt', { occupancy_waves: null }) }, /occupancy_waves/);
  refuse({ codegen: validCodegen(ISA, 'opt', { global_access_widths: '' }) }, /global_access_widths/);
  refuse({ codegen: validCodegen(ISA, 'opt', { wait_placement_notes: undefined }) }, /wait_placement_notes/);
  refuse({ codegen: validCodegen(ISA, '') }, /checked_by/);
  refuse({ codegen: validCodegen(undefined) }, /isa_artifact \(public records path/);
  refuse({ codegen: validCodegen('records/sealed/hidden.json') }, /never under records\/sealed/);
  refuse({ codegen: validCodegen(join(DIR, 'outside', 'isa.s')) }, /must be under .*records/);
  refuse({ codegen: validCodegen('records/isa/missing.s') }, /does not exist/);
  const ok = h([{ ...k, codegen: validCodegen('records/isa/a.s', 'opt-1', { occupancy_waves: 'unknown' }) }, { id: 'b', kernel: cand('b'), codegen_unavailable: 'no disassembler on this host' }]);
  assert.deepEqual(ok.candidates[0].codegen.isa_artifact, { path: ISA, sha256: sha('; synthetic ISA for a\n') });
  assert.equal(ok.candidates[0].codegen.occupancy_waves, 'unknown');
  assert.equal(ok.candidates[1].codegen_unavailable, 'no disassembler on this host');
  // Non-frozen descriptors (FAILED/BLOCKED) need no codegen.
  assert.equal(h([{ ...k, status: 'FAILED', summary: 'did not compile' }]).candidates[0].status, 'FAILED');
});

test('codegen: bootstrap round 0 is exempt (validated if present); manifest/result descriptors follow the same rule; ISA changed after handoff is incomplete', () => {
  const b = initLoop(config({ functional_kernel: undefined, bootstrap: true, targets: [{ bucket: 'm128', max_ns: 400 }, { bucket: 'm4096', max_ns: 8000 }] }), ROOT, APPROVAL, T0);
  assert.equal(b.estimate_policy, 'required');
  const F = cand('functional-v0');
  assert.ok(validateHandoff(b, { candidate_ids: ['functional-v0'], summary: 'x', candidates: [{ id: 'functional-v0', kernel: F }] }, { rootDir: DIR }));
  assert.throws(() => validateHandoff(b, { candidate_ids: ['functional-v0'], summary: 'x', candidates: [{ id: 'functional-v0', kernel: F, codegen: { registers: 'x' } }] }, { rootDir: DIR }), /registers must be/);
  assert.equal(frozenCandidates({ ...b, optimizer: { handoff: { candidate_ids: ['functional-v0'], candidates: [{ id: 'functional-v0', kernel: F }] } } }, { branches: {} }, DIR).frozen.length, 1);

  const s = atAnalysis(); analyze(s, [prop('a'), prop('m')]);
  put(join(DIR, 'records', 'handoff', 'm.json'), JSON.stringify({ candidates: [{ id: 'm', kernel: cand('m') }] }));
  const viaManifest = frozenCandidates({ ...s, optimizer: { handoff: { candidate_ids: ['m'], manifest_path: 'records/handoff/m.json' } } }, { branches: {} }, DIR);
  assert.deepEqual(viaManifest.incomplete, ['m']); assert.match(viaManifest.reasons.m, /codegen is required/);
  const isa2 = put(join(DIR, 'records', 'isa', 'a2.s'), '; v1\n');
  const handoff = validateHandoff(s, { candidate_ids: ['a'], summary: 'x', candidates: [{ id: 'a', kernel: cand('a'), codegen: validCodegen(isa2) }] }, { rootDir: DIR });
  const st = { ...s, optimizer: { handoff } };
  const good = frozenCandidates(st, { branches: {} }, DIR);
  assert.equal(good.frozen[0].codegen.isa_artifact.sha256, sha('; v1\n')); assert.equal(good.reasons, undefined);
  writeFileSync(isa2, '; v2 edited after handoff\n');
  const changed = frozenCandidates(st, { branches: {} }, DIR);
  assert.deepEqual(changed.incomplete, ['a']); assert.match(changed.reasons.a, /changed since handoff/);
});

// ---------------------------------------------------------------- fair comparison + bound check
test('VALID evidence (required) needs fair_comparison + bound_check; INVALID/FAIL/NOT_RUN do not; refusal matrix', () => {
  const s = atAnalysis(); analyze(s, [prop('a'), prop('b'), prop('c'), prop('d')]); verifierReady(s);
  const k = cand('a');
  const refuse = (over, re) => assert.throws(() => recordEvidence(s, V, evidence(s, 'a', over), DIR), re);
  refuse({}, /VALID timing needs fair_comparison \{interleaved_ab,resolved_runtime_path,dispatcher_choice,cold_cache_rotation,clock_throttle_checked,profilers_off_in_timing,whole_chain,chained_drift\}/);
  refuse({ fair_comparison: fairComparison(k) }, /and bound_check/);
  refuse({ bound_check: boundCheck(MEETS) }, /needs fair_comparison/);
  for (const item of FAIR_ITEMS) {
    const fc = fairComparison(k); delete fc[item];
    refuse({ fair_comparison: fc, bound_check: boundCheck(MEETS) }, new RegExp(`fair_comparison\\.${item} must be`));
  }
  refuse({ fair_comparison: fairComparison(k, { whole_chain: { status: 'skipped', note: 'x' } }), bound_check: boundCheck(MEETS) }, /whole_chain\.status must be done\|not_applicable\|unavailable/);
  refuse({ fair_comparison: fairComparison(k, { chained_drift: { status: 'not_applicable', note: '' } }), bound_check: boundCheck(MEETS) }, /chained_drift\.note is required/);
  refuse({ fair_comparison: fairComparison(k, { resolved_runtime_path: { status: 'unavailable', note: 'not checked' } }), bound_check: boundCheck(MEETS) }, /resolved_runtime_path must be "done" for VALID/);
  refuse({ fair_comparison: fairComparison(k, { resolved_runtime_path: { status: 'done', note: 'x', path: 'm.co', code_object_sha256: sha('other') } }), bound_check: boundCheck(MEETS) }, /must equal the frozen code_object_sha256/);
  refuse({ fair_comparison: fairComparison(k, { resolved_runtime_path: { status: 'done', note: 'x', code_object_sha256: k.code_object_sha256 } }), bound_check: boundCheck(MEETS) }, /resolved_runtime_path\.path/);
  refuse({ fair_comparison: fairComparison(k), bound_check: boundCheck(MEETS, 450) }, /bound_check\.bound_ns must be the proposal's estimated bound \(null/);
  refuse({ fair_comparison: fairComparison(k), bound_check: boundCheck({ m128: 500 }) }, /measured_ns\.m4096 must equal latency_ns\.m4096/);
  refuse({ fair_comparison: fairComparison(k), bound_check: boundCheck(MEETS, null, { gap_note: ' ' }) }, /gap_note is required/);
  refuse({ fair_comparison: fairComparison(k), bound_check: 'none' }, /bound_check must be/);
  assert.deepEqual(s.evidence, {}, 'refusals change nothing');
  // Non-VALID verdicts need neither; a present fair_comparison is still validated, without the VALID-only runtime-path rule.
  recordEvidence(s, V, evidence(s, 'b', { measurement: 'INVALID', mechanism: 'inconclusive', latency_ns: undefined }), DIR);
  recordEvidence(s, V, evidence(s, 'c', { correctness: 'FAIL', measurement: 'NOT_RUN', mechanism: 'refuted', latency_ns: undefined }), DIR);
  recordEvidence(s, V, evidence(s, 'd', { measurement: 'INVALID', mechanism: 'inconclusive', latency_ns: undefined, fair_comparison: fairComparison(cand('d'), { resolved_runtime_path: { status: 'unavailable', note: 'wrong module loaded: that is why INVALID' } }) }), DIR);
  assert.equal(s.evidence.d.fair_comparison.resolved_runtime_path.status, 'unavailable');
  recordEvidence(s, V, withFair(evidence(s, 'a')), DIR);
  assert.equal(s.evidence.a.fair_comparison.resolved_runtime_path.code_object_sha256, k.code_object_sha256);
  assert.deepEqual(s.evidence.a.bound_check, { bound_ns: null, gap_note: 'fixture: no numeric bound to compare', measured_ns: MEETS });
});

test('bound_check with a numeric estimate records the measured/bound gap per bucket and flags a measurement below the bound', () => {
  const s = atAnalysis();
  analyze(s, [prop('a', { bound_ns: 400, bound_basis: 'mi350-lds', vs_baseline: 'better', bucket: 'm128' }), prop('b', { bound_ns: 600, bound_basis: 'records/measure/bound.json', vs_baseline: 'better' })]);
  verifierReady(s);
  recordEvidence(s, V, withFair(evidence(s, 'a'), 400), DIR);
  assert.deepEqual(s.evidence.a.bound_check.gap_ratio, { m128: 1.25 }); assert.equal(s.evidence.a.bound_check.below_bound, false);
  recordEvidence(s, V, withFair(evidence(s, 'b', { latency_ns: { m128: 300, m4096: 11000 } }), 600), DIR);
  assert.deepEqual(s.evidence.b.bound_check.gap_ratio, { m128: 0.5, m4096: 18.333 }); assert.equal(s.evidence.b.bound_check.below_bound, true);
});

// ---------------------------------------------------------------- progress
test('progress carries per-proposal estimate summaries and the evidence bound gap; re-sync is idempotent; no-route outcome is projected', () => {
  const dir = mkdtempSync(join(FIX, 'progress-'));
  const s = atAnalysis();
  analyze(s, [prop('a', { bound_ns: 400, bound_basis: 'mi350-lds', vs_baseline: 'better', bucket: 'm128' }), prop('d', { decision: 'drop', drop_reason: 'r', vs_baseline: 'worse' }), prop('u', null, { estimate_unavailable: 'no page' })]);
  verifierReady(s);
  recordEvidence(s, V, withFair(evidence(s, 'a'), 400), DIR);
  syncRoundProgress(dir, s, null, { git: false, now: T0 + 1 });
  const rec = readRoundProgress(dir, ROOT).rounds.find(r => r.round === 1);
  assert.deepEqual(rec.analysis.proposals.map(p => p.estimate), [
    { decision: 'implement', bound_ns: 400, vs_baseline: 'better' }, { decision: 'drop', bound_ns: null, vs_baseline: 'worse' }, { decision: 'implement', bound_ns: null, vs_baseline: 'unknown', unavailable: 'no page' }]);
  assert.deepEqual(rec.evidence.a.bound_check, { bound_ns: 400, gap_ratio: { m128: 1.25 }, below_bound: false, gap_note: 'fixture: no numeric bound to compare' });
  const md = readFileSync(progressPaths(dir, ROOT).markdown, 'utf8');
  assert.match(md, /## Estimates and bound gaps — stage1 round 1/); assert.match(md, /\| a \| implement \| 400 \| better \|/); assert.match(md, /\| a \| 400 \| m128=1\.25 \| false \|/);
  assert.match(md, /\| 3 \(1 dropped\) \|/);
  const again = syncRoundProgress(dir, s, null, { git: false, now: T0 + 2 });
  assert.equal(again.changed, false); assert.equal(again.events_added, 0);
  // A settled no-route round.
  const n = atAnalysis();
  analyze(n, [prop('d', { decision: 'drop', drop_reason: 'r', vs_baseline: 'worse' })], { no_implementable_route: 'all bounds worse' });
  settleLoop(n, T0 + 3);
  const dir2 = mkdtempSync(join(FIX, 'progress-'));
  syncRoundProgress(dir2, n, null, { git: false, now: T0 + 4 });
  const r1 = readRoundProgress(dir2, ROOT).rounds.find(r => r.round === 1);
  assert.match(r1.settlement.outcome, /^no-implementable-route/); assert.equal(r1.analysis.no_implementable_route, 'all bounds worse');
  assert.equal(syncRoundProgress(dir2, n, null, { git: false, now: T0 + 5 }).changed, false);
});

// ---------------------------------------------------------------- briefs
test('optimizer, bootstrap and verifier briefs carry the method checklists, the fix ladder and the measurement rule; HUMAN_POLICY kept', () => {
  const s = initLoop(config(), ROOT, APPROVAL, T0);
  const b = initLoop(config({ functional_kernel: undefined, bootstrap: true, targets: [{ bucket: 'm128', max_ns: 400 }] }), ROOT, APPROVAL, T0);
  const opt = optimizerHandoff(s, DIR), boot = optimizerHandoff(b, DIR), ver = verifierBrief(s, [], DIR);
  for (const brief of [opt, boot]) {
    for (const needle of ['ESTIMATE BEFORE IMPLEMENTING', 'classify the bucket', 'critical path', 'most loaded resource', 'DROPPED before it is written', 'a large gap means the kernel does not do what the design says or the estimate misses an effect',
      'More concurrency hides waiting but worsens contention', 'Reference numbers for THIS architecture come only from your own current-round kernel-wiki receipts', 'unknown stays unknown',
      'CODEGEN CHECK (read the ISA; a claim about codegen needs ISA proof)', 'no spills/scratch', 'global access widths', 'none hoisted above dynamic branches', 'branch-free selects for short conditionals',
      'single-thread operations not wrapped in lane loops', 'waits placed where intended', 'occupancy',
      'FIX LADDER', 'restructure the source -> library helper / DSL primitive / intrinsic -> single-instruction inline asm only after checking the ISA manual', 'never rely on undefined behaviour',
      'A claim of "faster" or "no gain" needs a measurement', 'estimate_policy=required', HUMAN_POLICY]) assert.ok(brief.includes(needle), `brief lacks: ${needle}`);
  }
  assert.match(boot, /BOOTSTRAP round 0/); assert.match(boot, /codegen is optional in round 0/);
  for (const needle of ['FAIR COMPARISON', 'interleaved A/B', 'resolved runtime path', 'dispatcher picked', 'cold-cache rotation of inputs, outputs and workspaces', 'clock/throttle checked', 'profilers off in timing runs',
    'whole chain', 'chained drift', 'bound_check', 'Claims about codegen need ISA proof', 'A claim of "faster" or "no gain" needs a measurement', HUMAN_POLICY]) assert.ok(ver.includes(needle), `verifier brief lacks: ${needle}`);
  const legacy = structuredClone(s); delete legacy.estimate_policy;
  assert.match(optimizerHandoff(legacy, DIR), /estimate_policy=optional/);
});

test('mi_loop description and loop-driver adapter block carry the new data shapes', () => {
  const tools = roundTools({ root: {}, owner: {}, ctx: {}, rootDir: () => DIR, wikiRoot: WIKI, stateOf: () => undefined, approved: () => undefined, authorOf: () => false });
  const d = tools.find(t => t.name === 'mi_loop').description;
  for (const needle of ['estimate:{bucket_class', 'estimate_unavailable', 'no_implementable_route', 'codegen:{registers:{vgpr,agpr,sgpr}', 'codegen_unavailable', 'fair_comparison', 'bound_check', 'estimate_policy?']) assert.ok(d.includes(needle), needle);
  const ctx = { actorGlobalArgs: ['--root', DIR, '--session', 's'], rootDir: DIR, session: 's' };
  const opt = adapterBlock(ctx, 'optimizer', 'opt-x'), ver = adapterBlock(ctx, 'verifier', 'ver-x');
  assert.ok(opt.includes('"estimate":{"bucket_class"') && opt.includes('"codegen":{"registers"')); assert.ok(!opt.includes('"fair_comparison"'));
  assert.ok(ver.includes('"fair_comparison":{"interleaved_ab"') && ver.includes('"bound_check"')); assert.ok(!ver.includes('"codegen":{"registers"'));
  // The JSON examples are real JSON fragments the engine accepts.
  const exProposal = JSON.parse(DATA_SHAPE_EXAMPLES[0].slice(DATA_SHAPE_EXAMPLES[0].indexOf('{"id"')));
  const s = atAnalysis(); exProposal.wiki_ids = ['mi350-lds'];
  analyze(s, [exProposal]); assert.equal(s.analysis.proposals[0].estimate.decision, 'implement');
});

// ---------------------------------------------------------------- loop-cli end to end (spawnSync)
const CLI = join(dirname(fileURLToPath(import.meta.url)), 'loop-cli.mjs');
const SESSION = 'est-root';
const ROUTES = [{ provider: 'prov-a', model: 'model-a', model_identity: 'Model A' }, { provider: 'prov-b', model: 'model-b', model_identity: 'Model B' }];
function cliFixture() {
  const dir = mkdtempSync(join(FIX, 'cli-'));
  const wiki = join(dir, 'knowledge');
  for (const arch of ['mi350', 'common']) put(join(wiki, 'wiki', arch, `${arch}-page.md`), `---\n${JSON.stringify({ id: `${arch}-page`, title: 'LDS MFMA recipe', arch, confidence: 'experimental', tags: ['LDS'], type: 'technique' })}\n---\nsynthetic\n`);
  const skills = join(dir, 'skills');
  for (const name of ['kernel-wiki', 'rocprof-report', 'mi355-profiling']) { put(join(skills, name, 'SKILL.md'), `# ${name}\n`); put(join(skills, name, 'scripts', 'run.py'), '# fixture'); }
  let n = 0;
  const run = (args, actor) => {
    const env = { ...process.env }; delete env.MI_LOOP_ACTOR;
    const r = spawnSync(process.execPath, [CLI, '--root', dir, '--session', SESSION, '--wiki-root', wiki, '--skills-root', skills, ...(actor ? ['--actor', actor] : []), ...args], { cwd: dir, env, encoding: 'utf8' });
    return { code: r.status, out: JSON.parse(r.stdout) };
  };
  const json = v => put(join(dir, 'inputs', `${n++}.json`), JSON.stringify(v));
  const ok = (args, actor) => { const r = run(args, actor); assert.equal(r.code, 0, JSON.stringify(r.out)); return r.out; };
  const no = (args, actor, re) => { const r = run(args, actor); assert.equal(r.code, 1, JSON.stringify(r.out)); assert.match(r.out.error, re); return r.out; };
  const state = () => JSON.parse(readFileSync(loopPath(dir, SESSION), 'utf8'));
  return { dir, run, ok, no, json, state, file: (name, text = '{}') => put(join(dir, 'artifacts', name), text) };
}
const cliConfig = over => ({ objective: 'gemm meets targets on gfx950', target_gfx: 'gfx950', spec_revision: 'spec@r1', golden_revision: 'golden@r1', functional_kernel: BASE,
  targets: [{ bucket: 'm128', baseline_ns: 1000, max_ns: 400 }, { bucket: 'm4096', baseline_ns: 20000, max_ns: 8000 }], max_rounds: 3, max_wall_seconds: 3600, optimizer_models: ROUTES, ...over });
function cliOptimizerAtAnalysis(f, id) {
  f.ok(['assign-optimizer', '--actor', id]);
  for (const s of ['kernel-wiki', 'rocprof-report', 'mi355-profiling']) f.ok(['skill', '--name', s], id);
  f.ok(['profile', '--data', f.json({ kernel: f.state().champion, status: 'observed', path: f.file(`p-${id}.json`), analysis_path: f.file(`a-${id}.json`) })], id);
  f.ok(['wiki', '--purpose', 'analysis', '--mode', 'get_page', '--page-id', 'mi350-page'], id);
  f.ok(['wiki', '--purpose', 'reference', '--mode', 'search', '--query', 'LDS MFMA recipe'], id);
}
const cliDirs = () => ['reuse-placement', 'writeback-overlap'].map((family, i) => ({ id: `extra-${i}`, mechanism_family: family, mechanism: `profile-derived ${family}`, profile_observation: 'synthetic',
  expected_effect: 'lower latency', falsifier: 'no change', resource_tradeoff: 'registers', difference_from_wiki: 'distinct', wiki_ids: ['mi350-page'], status: 'proposed' }));
const cliProp = (id, est) => ({ id, mechanism: `LDS padding ${id}`, expected_effect: 'less conflict', falsifier: 'no change', wiki_ids: ['mi350-page'], ...(est ? { estimate: est } : {}) });

test('loop-cli end to end (spawnSync): analyze/handoff/evidence refuse and accept through the engine; check hashes the ISA artifact', () => {
  const f = cliFixture();
  const help = f.ok(['--help']);
  assert.ok(help.help.some(l => l.includes('estimate_policy')) && help.help.some(l => l.includes('"fair_comparison"')) && help.help.some(l => l.includes('"codegen"')));
  f.no(['init', '--config', f.json(cliConfig({ estimate_policy: 'sometimes' })), '--approval', 'MI-G0G1-APPROVED: r1'], undefined, /estimate_policy must be required\|optional/);
  const init = f.ok(['init', '--config', f.json(cliConfig()), '--approval', 'MI-G0G1-APPROVED: r1']);
  assert.equal(init.estimate_policy, 'required');
  cliOptimizerAtAnalysis(f, 'opt-0');
  f.no(['analyze', '--data', f.json({ summary: 'x', profile_directions: cliDirs(), proposals: [cliProp('c1')] })], 'opt-0', /proposal c1: estimate is required before implementing/);
  f.no(['analyze', '--data', f.json({ summary: 'x', profile_directions: cliDirs(), proposals: [cliProp('c1', validEstimate({ bound_basis: 'mi350-unread' }))] })], 'opt-0', /must cite your own current-round mi350/);
  const est = validEstimate({ bound_ns: 300, bound_basis: 'mi350-page', vs_baseline: 'better', bucket: 'm128' });
  const dropped = validEstimate({ decision: 'drop', drop_reason: 'bound worse than champion', vs_baseline: 'worse' });
  assert.equal(f.ok(['analyze', '--data', f.json({ summary: 'x', profile_directions: cliDirs(), proposals: [cliProp('c1', est), cliProp('c2', dropped)] })], 'opt-0').stage, 'IMPLEMENT_VERIFY');
  const status = f.ok(['status']);
  assert.equal(status.status.estimate_policy, 'required'); assert.deepEqual(status.status.proposal_estimates.map(p => p.decision), ['implement', 'drop']);
  const C1 = cand('c1');
  f.no(['handoff', '--data', f.json({ candidate_ids: ['c2'], summary: 'x' })], 'opt-0', /Dropped by its own estimate/);
  f.no(['handoff', '--data', f.json({ candidate_ids: ['c1'], summary: 'x', candidates: [{ id: 'c1', kernel: C1 }] })], 'opt-0', /candidate c1: codegen is required/);
  const isa = put(join(f.dir, 'records', 'isa', 'c1.s'), '; c1 ISA\n');
  f.ok(['handoff', '--data', f.json({ candidate_ids: ['c1'], summary: 'frozen', candidates: [{ id: 'c1', kernel: C1, worktree: f.dir, codegen: validCodegen('records/isa/c1.s', 'opt-0') }] })], 'opt-0');
  assert.equal(f.state().optimizer.handoff.candidates[0].codegen.isa_artifact.sha256, sha('; c1 ISA\n'));
  f.ok(['finish-actor', '--actor', 'opt-0', '--status', 'finished']);
  const next = f.ok(['next']); assert.equal(next.action, 'start_verifier'); assert.equal(next.candidates[0].codegen.checked_by, 'opt-0');
  const reg = f.ok(['register-verifier', '--actor', 'ver-0', '--model', next.model]);
  assert.match(reg.brief, /FAIR COMPARISON/); assert.match(reg.cli_usage, /DATA SHAPES \(estimate_policy=required/);
  for (const s of ['rocprof-report', 'mi355-profiling']) f.ok(['skill', '--name', s], 'ver-0');
  f.ok(['wiki', '--purpose', 'measurement', '--mode', 'get_page', '--page-id', 'mi350-page'], 'ver-0');
  const ev = { round: 1, spec_revision: 'spec@r1', golden_revision: 'golden@r1', kernel: C1, correctness: 'PASS', measurement: 'VALID', mechanism: 'confirmed', latency_ns: BETTER,
    evidence_path: f.file('ev.json'), profile_unavailable: 'synthetic' };
  f.no(['evidence', '--data', f.json(ev)], 'ver-0', /VALID timing needs fair_comparison/);
  f.no(['evidence', '--data', f.json(withFair(ev))], 'ver-0', /bound_check\.bound_ns must be the proposal's estimated bound \(300ns\)/);
  f.ok(['evidence', '--data', f.json(withFair(ev, 300))], 'ver-0');
  assert.deepEqual(f.state().evidence.c1.bound_check.gap_ratio, { m128: 3 });
  f.ok(['finish-actor', '--actor', 'ver-0', '--status', 'finished']);
  assert.equal(f.ok(['settle']).round, 2);
  const md = readFileSync(progressPaths(f.dir, SESSION).markdown, 'utf8');
  assert.match(md, /\| 2 \(1 dropped\) \|/);
  assert.equal(f.ok(['check']).ok, true);
  writeFileSync(isa, '; tampered\n');
  const audit = f.ok(['check']);
  assert.ok(audit.violations.some(v => v.code === 'artifact-changed' && /isa_artifact/.test(v.detail)), JSON.stringify(audit.violations));
});

test('loop-cli end to end (spawnSync): a no-implementable-route round settles without a verifier as no-gain; optional policy accepts legacy data', () => {
  const f = cliFixture();
  f.ok(['init', '--config', f.json(cliConfig()), '--approval', 'MI-G0G1-APPROVED: r1']);
  cliOptimizerAtAnalysis(f, 'opt-0');
  const drop = validEstimate({ decision: 'drop', drop_reason: 'bound worse', vs_baseline: 'worse' });
  f.no(['analyze', '--data', f.json({ summary: 'x', profile_directions: cliDirs(), proposals: [cliProp('d1', drop)] })], 'opt-0', /no_implementable_route/);
  f.ok(['analyze', '--data', f.json({ summary: 'x', profile_directions: cliDirs(), proposals: [cliProp('d1', drop)], no_implementable_route: 'every bound is above the champion' })], 'opt-0');
  f.no(['handoff', '--data', f.json({ candidate_ids: ['d1'], summary: 'x' })], 'opt-0', /nothing to hand off/);
  f.no(['settle'], undefined, /Wait for the round optimizer to finish/);
  f.ok(['finish-actor', '--actor', 'opt-0', '--status', 'finished']);
  const next = f.ok(['next']); assert.equal(next.action, 'settle'); assert.equal(next.no_implementable_route, 'every bound is above the champion');
  const settled = f.ok(['settle']);
  assert.equal(settled.outcome, 'no-implementable-route'); assert.equal(settled.round, 2); assert.equal(f.state().no_gain_rounds, 1);
  assert.equal(f.ok(['next']).action, 'start_optimizer');
  assert.equal(f.ok(['check']).ok, true);

  const g = cliFixture();
  g.ok(['init', '--config', g.json(cliConfig({ estimate_policy: 'optional' })), '--approval', 'MI-G0G1-APPROVED: r1']);
  cliOptimizerAtAnalysis(g, 'opt-0');
  g.ok(['analyze', '--data', g.json({ summary: 'x', profile_directions: cliDirs(), proposals: [cliProp('c1')] })], 'opt-0');
  g.ok(['handoff', '--data', g.json({ candidate_ids: ['c1'], summary: 'x', candidates: [{ id: 'c1', kernel: cand('c1'), worktree: g.dir }] })], 'opt-0');
  assert.equal(existsSync(loopPath(g.dir, SESSION)), true);
  assert.equal(g.state().estimate_policy, 'optional');
});
