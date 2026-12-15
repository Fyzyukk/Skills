// CPU-only tests for the bootstrap ROUND 0 (mi_loop init bootstrap:true|{max_attempts}).
// Round 0 has no functional kernel: a fresh optimizer builds candidate "functional-v0",
// an independent verifier establishes correctness + baseline timings, then settle pins
// the champion and moves to round 1 (or retries on a different model, or stops).
//
// Everything that would touch a model, an API, a GPU or git is an in-memory fake;
// control state, wiki corpus, evidence files and the progress projection are REAL
// files in temp directories. Every latency below is an explicit synthetic fixture
// value, never a measurement.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  BOOTSTRAP_CANDIDATE, conciseStatus, enforceWallCap, initLoop, loadLoop, nextAction, participantRole, receiptNeeds,
  recordAnalysis, recordEvidence, recordProfile, recordSkill, recordWiki, registerVerifier, renderLoop, retrieveWiki,
  roundDenial, saveLoop, settleLoop, skillRequirements, validateBootstrap, validateInitExtras,
} from './round-loop.mjs';
import { createOptimizerRuntime, optimizerHandoff } from './optimizer-rotation.mjs';
import { createLoopAutomation } from './loop-automation.mjs';
import { progressPaths, readRoundProgress, syncRoundProgress } from './round-progress.mjs';
import { validEstimate, withFair } from './estimate-fixtures.mjs';

const ROOT = 'root-session';
const VERIFIER = 'verifier-1';
const T0 = 1_700_000_000_000;
const APPROVAL = { approved_by: 'human', revisions: 'spec@r1,golden@r1' };
const sha = s => createHash('sha256').update(s).digest('hex');
const flush = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------- fixtures
const FIX = mkdtempSync(join(tmpdir(), 'mi-bootstrap-round-'));
after(() => rmSync(FIX, { recursive: true, force: true }));
const WIKI = join(FIX, 'kernel-wiki');
function writeFile(path, text) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text, 'utf8'); return path; }
function page(arch, id, meta, body) { return writeFile(join(WIKI, 'wiki', arch, `${id}.md`), `---\n${JSON.stringify({ id, arch, ...meta })}\n---\n${body}\n`); }
page('mi350', 'mi350-lds-bank-conflicts', { title: 'LDS bank conflicts on gfx950', type: 'hardware', confidence: 'measured', tags: ['lds', 'bank'] }, 'Synthetic gfx950 hardware fact.');
page('mi350', 'mi350-mfma-tiling-recipe', { title: 'MFMA tiling recipe', type: 'optimization', confidence: 'documented', tags: ['mfma', 'tiling', 'recipe'] }, 'Synthetic recipe.');
page('mi350', 'mi350-timing-protocol', { title: 'Kernel timing protocol', type: 'measurement', confidence: 'documented', tags: ['timing'] }, 'Synthetic timing protocol.');
const ART = join(FIX, 'work');
writeFile(join(ART, 'artifacts', 'profile.json'), '{"kind":"profile"}');
writeFile(join(ART, 'artifacts', 'cand-profile.json'), '{"kind":"candidate-profile"}');
writeFile(join(ART, 'artifacts', 'perftest.log'), 'avg 1.5 us/iter (synthetic fixture)');
const evidenceFile = id => writeFile(join(ART, 'artifacts', `evidence-${id}-${randomUUID()}.json`), JSON.stringify({ candidate: id, synthetic: true }));

const NATIVE = { id: 'native', commit: 'c0ffee0', code_object_sha256: sha('native-co') };
const FUNC = { id: BOOTSTRAP_CANDIDATE, commit: 'f00d001', code_object_sha256: sha('functional-co-1') };
const FUNC2 = { id: BOOTSTRAP_CANDIDATE, commit: 'f00d002', code_object_sha256: sha('functional-co-2') };
const ROUTE_A = { provider: 'prov-a', model: 'model-a', model_identity: 'Model A', resolved_name: 'Model A' };
const ROUTE_B = { provider: 'prov-b', model: 'model-b', model_identity: 'Model B', resolved_name: 'Model B' };
const OBJECTIVE = 'gemm bf16 meets per-bucket latency targets on gfx950';
const SLOW = { m128: 1500, m4096: 30000 };      // functional kernel, unmet
const NATIVE_NS = { m128: 1200, m4096: 25000 }; // pinned native, measured in round 0
const FAST = { m128: 500, m4096: 11000 };       // already meets every max_ns

function bootConfig(over = {}) {
  return { objective: OBJECTIVE, target_gfx: 'gfx950', spec_revision: 'spec@r1', golden_revision: 'golden@r1', bootstrap: true,
    targets: [{ bucket: 'm128', max_ns: 600 }, { bucket: 'm4096', baseline_ns: null, max_ns: 12000 }], max_rounds: 5, max_wall_seconds: 3600, ...over };
}
const boot = (over, now = T0) => initLoop(bootConfig(over), ROOT, APPROVAL, now);
const ordinary = (over = {}) => initLoop({ ...bootConfig({ bootstrap: undefined, functional_kernel: NATIVE,
  targets: [{ bucket: 'm128', baseline_ns: 1000, max_ns: 600 }, { bucket: 'm4096', baseline_ns: 20000, max_ns: 12000 }] }), ...over }, ROOT, APPROVAL, T0);

function lookup(state, actor, purpose, args) { const a = retrieveWiki(WIKI, args, state.wiki_arch); recordWiki(state, actor, purpose, a, T0); return a; }
const getPage = (s, actor, purpose, id) => lookup(s, actor, purpose, { mode: 'get_page', page_id: id });
const searchRef = (s, actor) => lookup(s, actor, 'reference', { mode: 'search', query: 'mfma tiling recipe' });
function optimizerReceipts(s, actor) { getPage(s, actor, 'analysis', 'mi350-lds-bank-conflicts'); searchRef(s, actor); }
function verifierReady(s, actor = VERIFIER) { registerVerifier(s, actor); getPage(s, actor, 'measurement', 'mi350-timing-protocol'); }
function bootEvidence(s, over = {}) {
  return withFair({ round: s.round, spec_revision: s.spec_revision, golden_revision: s.golden_revision, kernel: FUNC,
    correctness: 'PASS', measurement: 'VALID', mechanism: 'confirmed', latency_ns: SLOW, evidence_path: evidenceFile('functional'), ...over });
}
const FAILED = { correctness: 'FAIL', measurement: 'NOT_RUN', mechanism: 'inconclusive', latency_ns: undefined };
function assignOptimizer(s, sessionId, route, index, status = 'running') {
  const row = { session_id: sessionId, phase: s.phase, round: s.round, index, ...route, status, started_at: T0 + s.round };
  s.optimizer = row; s.optimizer_history.push({ ...row }); s.last_optimizer_index = index; s.last_optimizer_model = route.model_identity;
}
function finishOptimizer(s) {
  s.optimizer.status = 'finished';
  s.optimizer_history.find(h => h.session_id === s.optimizer.session_id).status = 'finished';
}
const proposal = id => ({ id, mechanism: 'pad LDS rows to remove bank conflicts', expected_effect: 'lower LDS stall', falsifier: 'conflicts unchanged', wiki_ids: ['mi350-lds-bank-conflicts'], estimate: validEstimate() });
const directions = () => ['cross-item-overlap', 'operand-reuse'].map((family, i) => ({
  id: `extra-${i}`, mechanism_family: family, mechanism: i ? 'reuse operands across the inner loop' : 'overlap writeback with next load',
  profile_observation: 'synthetic profile observation', expected_effect: 'lower latency', falsifier: 'signal does not move',
  resource_tradeoff: 'more live registers', difference_from_wiki: 'not LDS padding', wiki_ids: ['mi350-lds-bank-conflicts'], status: 'proposed' }));

// ================================================================== init validation
test('init: bootstrap rejects functional_kernel/functional_latency_ns and validates max_attempts', () => {
  assert.throws(() => boot({ functional_kernel: NATIVE }), /bootstrap builds the functional kernel in round 0; do not also supply functional_kernel/);
  assert.throws(() => boot({ functional_latency_ns: { m128: 1, m4096: 1 } }), /do not also supply functional_kernel or functional_latency_ns/);
  assert.throws(() => validateInitExtras(bootConfig({ functional_kernel: NATIVE })), /do not also supply/);
  for (const bad of [0, -1, 1.5, '2', Number.NaN]) {
    assert.throws(() => boot({ bootstrap: { max_attempts: bad } }), /bootstrap\.max_attempts must be a positive integer/, `max_attempts=${bad}`);
  }
  assert.throws(() => boot({ bootstrap: 'yes' }), /bootstrap must be true or \{max_attempts\?\}/);
  assert.throws(() => boot({ bootstrap: 3 }), /bootstrap must be true or \{max_attempts\?\}/);
  assert.deepEqual(validateBootstrap(true), { max_attempts: 3 });
  assert.deepEqual(validateBootstrap({}), { max_attempts: 3 });
  assert.deepEqual(validateBootstrap({ max_attempts: 5 }), { max_attempts: 5 });
  for (const off of [undefined, null, false]) assert.equal(validateBootstrap(off), null);
  assert.equal(boot({ bootstrap: { max_attempts: 1 } }).bootstrap.max_attempts, 1);
  // A supplied baseline must still be valid; max_ns stays mandatory in bootstrap.
  assert.throws(() => boot({ targets: [{ bucket: 'm128', baseline_ns: 0, max_ns: 600 }] }), /baseline_ns must be positive/);
  assert.throws(() => boot({ targets: [{ bucket: 'm128' }] }), /max_ns must be positive/);
  assert.throws(() => boot({ targets: [{ bucket: 'a', max_ns: 1 }, { bucket: 'a', max_ns: 2 }] }), /Duplicate bucket a/);
});

test('init: bootstrap starts ROUND 0 at IMPLEMENT_VERIFY with an unbuilt placeholder champion', () => {
  const s = boot({ targets: [{ bucket: 'm128', max_ns: 600 }, { bucket: 'm4096', baseline_ns: null, max_ns: 12000 }, { bucket: 'm8k', baseline_ns: 40000, max_ns: 30000, weight: 2 }] });
  assert.equal(s.round, 0); assert.equal(s.stage, 'IMPLEMENT_VERIFY'); assert.equal(s.status, 'RUNNING');
  assert.deepEqual(s.champion, { id: 'unbuilt', commit: 'unbuilt', code_object_sha256: 'unbuilt' });
  assert.deepEqual(s.champion_ns, {});
  assert.equal(s.native_baseline, null, 'no native pinned: the functional kernel becomes the comparison later');
  assert.deepEqual(s.targets, [{ bucket: 'm128', baseline_ns: null, max_ns: 600, weight: 1 }, { bucket: 'm4096', baseline_ns: null, max_ns: 12000, weight: 1 },
    { bucket: 'm8k', baseline_ns: 40000, max_ns: 30000, weight: 2 }]);
  assert.deepEqual(s.bootstrap, { status: 'BUILD', attempts: 0, max_attempts: 3, candidate_id: 'functional-v0', native_required: false });
  assert.equal(s.analysis.bootstrap, true);
  assert.deepEqual(s.analysis.proposals.map(p => p.id), ['functional-v0']);
  assert.deepEqual(s.analysis.profile_directions, []);
  assert.equal(s.profile, null);
  assert.deepEqual(s.evidence, {}); assert.deepEqual(s.history, []);
  const pinned = boot({ native_baseline: NATIVE });
  assert.deepEqual(pinned.native_baseline, NATIVE);
  assert.equal(pinned.bootstrap.native_required, true);
  // Persisted state round-trips through the fail-closed loader.
  const dir = mkdtempSync(join(FIX, 'persist-'));
  saveLoop(dir, s);
  assert.deepEqual(loadLoop(dir, ROOT), JSON.parse(JSON.stringify(s)));
});

test('init: non-bootstrap behaviour is unchanged (round 1 PROFILE, baseline required, no bootstrap block)', () => {
  const s = ordinary();
  assert.equal(s.round, 1); assert.equal(s.stage, 'PROFILE'); assert.equal(s.bootstrap, null); assert.equal(s.analysis, null);
  assert.deepEqual(s.champion, NATIVE); assert.deepEqual(s.native_baseline, NATIVE);
  assert.deepEqual(s.champion_ns, { m128: 1000, m4096: 20000 });
  const lat = ordinary({ functional_latency_ns: { m128: 900, m4096: 19000 } });
  assert.deepEqual(lat.champion_ns, { m128: 900, m4096: 19000 });
  for (const off of [false, null]) {
    assert.equal(ordinary({ bootstrap: off }).round, 1);
    assert.throws(() => initLoop(bootConfig({ bootstrap: off, functional_kernel: NATIVE }), ROOT, APPROVAL, T0), /baseline_ns must be positive/, 'omitted baseline is only allowed in bootstrap');
    assert.throws(() => initLoop(bootConfig({ bootstrap: off, targets: [{ bucket: 'm128', baseline_ns: 1000, max_ns: 600 }] }), ROOT, APPROVAL, T0), /kernel\.id is required/);
  }
  assert.doesNotMatch(nextAction(s), /BOOTSTRAP/);
});

// ================================================================== round 0 stage gates
test('round 0 gates: profile/analyze are refused; evidence needs a registered independent verifier with its own receipt', () => {
  const s = boot();
  assert.match(nextAction(s), /^BOOTSTRAP round 0: the assigned fresh optimizer builds and freezes the functional kernel/);
  assert.throws(() => recordProfile(s, { kernel: s.champion, status: 'observed', path: 'artifacts/profile.json' }, ART), /Fixed loop is RUNNING\/IMPLEMENT_VERIFY; next action is BOOTSTRAP round 0/);
  optimizerReceipts(s, ROOT);
  assert.throws(() => recordAnalysis(s, ROOT, { summary: 'x', proposals: [proposal('a')], profile_directions: directions() }), /RUNNING\/IMPLEMENT_VERIFY; next action is BOOTSTRAP/);
  assert.equal(s.stage, 'IMPLEMENT_VERIFY'); assert.deepEqual(s.analysis.proposals.map(p => p.id), ['functional-v0']);
  // Evidence authority.
  assert.throws(() => recordEvidence(s, ROOT, bootEvidence(s), ART), /registered independent verifier/);
  assert.throws(() => recordEvidence(s, VERIFIER, bootEvidence(s), ART), /registered independent verifier/, 'unregistered verifier');
  assert.throws(() => registerVerifier({ ...s, author_ids: ['author-x'], verifier_ids: [] }, 'author-x'), /Root or author cannot register/);
  assert.throws(() => registerVerifier(s, ROOT), /Root or author cannot register/);
  registerVerifier(s, VERIFIER);
  assert.throws(() => recordEvidence(s, VERIFIER, bootEvidence(s), ART), /Verifier wiki gate: measurement: get_page of mi350/);
  getPage(s, VERIFIER, 'measurement', 'mi350-timing-protocol');
  // Round / identity / timing validation still applies.
  assert.throws(() => recordEvidence(s, VERIFIER, bootEvidence(s, { round: 1 }), ART), /Stale evidence round/);
  assert.throws(() => recordEvidence(s, VERIFIER, bootEvidence(s, { kernel: { ...FUNC, id: 'not-the-candidate' } }), ART), /not proposed in this round/);
  assert.throws(() => recordEvidence(s, VERIFIER, bootEvidence(s, { latency_ns: { m128: 1500 } }), ART), /latency_ns\.m4096 must be positive/);
  assert.throws(() => recordEvidence(s, VERIFIER, bootEvidence(s, { correctness: 'FAIL' }), ART), /No ranking timings from failed correctness/);
  assert.deepEqual(s.evidence, {});
  // Profile is NOT required in bootstrap.
  recordEvidence(s, VERIFIER, bootEvidence(s), ART);
  const e = s.evidence['functional-v0'];
  assert.equal(e.round, 0); assert.deepEqual(e.latency_ns, SLOW); assert.equal(e.profile, null); assert.equal(e.native_latency_ns, null);
  assert.deepEqual(e.kernel, FUNC); assert.equal(e.actor_id, VERIFIER);
});

test('round 0 evidence: native_latency_ns is required per bucket only when init pinned a native baseline', () => {
  const s = boot({ native_baseline: NATIVE });
  verifierReady(s);
  assert.throws(() => recordEvidence(s, VERIFIER, bootEvidence(s), ART), /native_latency_ns\.m128 \(the pinned native baseline measured with the same harness\)/);
  assert.throws(() => recordEvidence(s, VERIFIER, bootEvidence(s, { native_latency_ns: { m128: 1200 } }), ART), /native_latency_ns\.m4096/);
  assert.throws(() => recordEvidence(s, VERIFIER, bootEvidence(s, { native_latency_ns: { m128: 0, m4096: 1 } }), ART), /native_latency_ns\.m128/);
  // A failed gate has no timings at all; native is not demanded.
  recordEvidence(s, VERIFIER, bootEvidence(s, FAILED), ART);
  assert.equal(s.evidence['functional-v0'].native_latency_ns, null);
  recordEvidence(s, VERIFIER, bootEvidence(s, { native_latency_ns: NATIVE_NS }), ART);
  assert.deepEqual(s.evidence['functional-v0'].native_latency_ns, NATIVE_NS);
  // Without a pinned native baseline, a supplied native_latency_ns is not recorded as authoritative.
  const u = boot(); verifierReady(u);
  recordEvidence(u, VERIFIER, bootEvidence(u, { native_latency_ns: NATIVE_NS }), ART);
  assert.equal(u.evidence['functional-v0'].native_latency_ns, null);
  // A pinned measurement protocol still requires the raw harness log in round 0.
  const m = boot({ measurement_protocol: { harness: 'aiter.test_common.perftest', testGraph: true, aiter_commit: 'a1b2c3d4e5f6' } }); verifierReady(m);
  assert.throws(() => recordEvidence(m, VERIFIER, bootEvidence(m), ART), /VALID timing needs measurement_log/);
  recordEvidence(m, VERIFIER, bootEvidence(m, { measurement_log: 'artifacts/perftest.log' }), ART);
  assert.ok(m.evidence['functional-v0'].measurement_log.sha256);
});

test('round 0: receiptNeeds are identical to an ordinary implementation round; the optimizer\'s code edits stay wiki+skill gated', () => {
  const s = boot({ optimizer_models: [ROUTE_A, ROUTE_B] });
  const o = ordinary({ optimizer_models: [ROUTE_A, ROUTE_B] });
  for (const role of ['root', 'optimizer', 'verifier', 'worker']) assert.deepEqual(receiptNeeds(s, 'actor-x', role), receiptNeeds(o, 'actor-x', role), role);
  assignOptimizer(s, 'opt-a', ROUTE_A, 0);
  assert.equal(participantRole(s, 'opt-a', ROOT), 'optimizer');
  assert.equal(participantRole(s, ROOT, ROOT), 'root');
  const write = (actor, role, file = 'kernel.hip', stale) => roundDenial(s, actor, role, 'write', { file_path: file }, ART, stale);
  // Wiki gate for the optimizer's code edits.
  assert.match(write('opt-a', 'optimizer'), /^Round 0 gfx950\/mi350 wiki gate: analysis: get_page of mi350 .*reference: search existing/);
  assert.match(roundDenial(s, 'opt-a', 'optimizer', 'pwsh', { command: 'hipcc -O3 kernel.hip' }, ART), /Round 0 gfx950\/mi350 wiki gate/);
  assert.match(roundDenial(s, 'opt-a', 'optimizer', 'pwsh', { command: 'rocprofv3 --kernel-trace ./a.out' }, ART), /wiki gate/);
  getPage(s, 'opt-a', 'analysis', 'mi350-lds-bank-conflicts');
  assert.match(write('opt-a', 'optimizer'), /reference: search existing/);
  searchRef(s, 'opt-a');
  assert.equal(write('opt-a', 'optimizer'), undefined, 'satisfied optimizer may author the functional kernel');
  assert.equal(roundDenial(s, 'opt-a', 'optimizer', 'mi_worker', { candidate_id: 'functional-v0' }, ART), undefined, 'workers are allowed in round 0');
  // Others: root is only a controller, verifier never edits, workers need their own receipts, stale workers refused.
  assert.match(write(ROOT, 'root'), /lightweight controller/);
  assert.equal(write(ROOT, 'root', join(ART, 'records', 'note.md')), undefined, 'records stay writable');
  registerVerifier(s, VERIFIER);
  assert.match(write(VERIFIER, 'verifier'), /Independent verifier cannot edit candidate code/);
  assert.match(write('worker-1', 'worker'), /Round 0 .*wiki gate: implementation: get_page/);
  getPage(s, 'worker-1', 'implementation', 'mi350-lds-bank-conflicts'); searchRef(s, 'worker-1');
  assert.equal(write('worker-1', 'worker', 'kernel.hip', 0), undefined, 'round-0 worker in round 0 is current');
  assert.match(write('worker-1', 'worker', 'kernel.hip', 3), /older round/);
  assert.match(roundDenial(s, ROOT, 'root', 'ask_user_question', {}, ART), /no routine human questions.*BOOTSTRAP round 0/);
  assert.match(roundDenial(s, ROOT, 'root', 'update_goal', { action: 'complete' }, ART), /not MET/);
  // Skill gate: with pinned skill requirements, wiki receipts alone do not unlock code edits.
  s.skill_requirements = skillRequirements('mi350');
  assert.match(write('opt-a', 'optimizer'), /skill: mi_skill name=kernel-wiki.*skill: mi_skill name=rocprof-report.*skill: mi_skill name=mi355-profiling/);
  for (const name of ['kernel-wiki', 'rocprof-report']) recordSkill(s, 'opt-a', { name, sha256: sha(name) }, T0);
  assert.match(write('opt-a', 'optimizer'), /mi_skill name=mi355-profiling/);
  assert.doesNotMatch(write('opt-a', 'optimizer'), /name=kernel-wiki/);
  recordSkill(s, 'opt-a', { name: 'mi355-profiling', sha256: sha('p') }, T0);
  assert.equal(write('opt-a', 'optimizer'), undefined);
  assert.deepEqual(receiptNeeds(s, VERIFIER, 'verifier'), ['skill: mi_skill name=rocprof-report (your own load; the DSH skill tool or parent load does not count)',
    'skill: mi_skill name=mi355-profiling (your own load; the DSH skill tool or parent load does not count)', 'measurement: get_page of mi350 hardware/measurement page (or its bottleneck map)']);
});

// ================================================================== settle paths
test('settle success: pins champion, champion_ns, baseline_ns and native baseline, then round 1 PROFILE with a clean slate', () => {
  const s = boot();
  verifierReady(s);
  recordEvidence(s, VERIFIER, bootEvidence(s), ART);
  const out = settleLoop(s, T0 + 1000);
  assert.deepEqual(out.bootstrap, { status: 'DONE', attempts: 0, outcome: 'baseline-established' });
  assert.equal(out.status, 'RUNNING'); assert.equal(out.round, 1); assert.deepEqual(out.champion, FUNC);
  assert.match(out.next_action, /^profile the current champion/);
  assert.deepEqual(s.champion, FUNC); assert.deepEqual(s.champion_ns, SLOW);
  assert.deepEqual(s.targets.map(t => t.baseline_ns), [1500, 30000]);
  assert.deepEqual(s.native_baseline, FUNC, 'no pinned native: the functional kernel is the comparison baseline');
  assert.equal(s.bootstrap.status, 'DONE'); assert.equal(s.bootstrap.established_at, T0 + 1000); assert.deepEqual(s.bootstrap.kernel, FUNC);
  assert.equal(s.round, 1); assert.equal(s.stage, 'PROFILE'); assert.equal(s.status, 'RUNNING');
  assert.equal(s.profile, null); assert.equal(s.analysis, null); assert.deepEqual(s.evidence, {}); assert.deepEqual(s.participants, {}); assert.equal(s.optimizer, null);
  assert.equal(s.history.length, 1);
  const h = s.history[0];
  assert.equal(h.round, 0); assert.equal(h.bootstrap, true); assert.equal(h.outcome, 'baseline-established'); assert.equal(h.profile, null);
  assert.equal(h.evidence.length, 1); assert.deepEqual(h.evidence[0].latency_ns, SLOW); assert.equal(h.settled_at, T0 + 1000);
  assert.deepEqual(h.evidence[0].kernel, FUNC);
  assert.deepEqual(h.analysis.proposals.map(p => p.id), ['functional-v0']);
  assert.equal(s.no_gain_rounds, 0);
});

test('settle success: the round-0 history entry records the champion AFTER settlement, like ordinary rounds', () => {
  const s = boot();
  verifierReady(s);
  recordEvidence(s, VERIFIER, bootEvidence(s), ART);
  settleLoop(s, T0 + 1000);
  assert.deepEqual(s.champion, FUNC);
  assert.deepEqual(s.history[0].champion, FUNC, 'history[0].champion is the pre-settlement "unbuilt" placeholder (settleLoop records the post-decision champion)');
});

test('regression: the bootstrap profile relaxation does not leak into ordinary rounds after DONE', () => {
  const s = boot();
  verifierReady(s);
  recordEvidence(s, VERIFIER, bootEvidence(s), ART);
  settleLoop(s, T0 + 1000);
  // Round 1 is an ordinary round: profile -> analyze -> verify, profile_path required again.
  assert.throws(() => recordProfile(s, { kernel: NATIVE, status: 'observed', path: 'artifacts/profile.json' }, ART), /does not match the current champion/);
  recordProfile(s, { kernel: FUNC, status: 'observed', path: 'artifacts/profile.json' }, ART);
  optimizerReceipts(s, ROOT);
  recordAnalysis(s, ROOT, { summary: 'LDS-bound', proposals: [proposal('cand-1')], profile_directions: directions() });
  verifierReady(s);
  const ev = withFair({ round: 1, spec_revision: s.spec_revision, golden_revision: s.golden_revision, kernel: { id: 'cand-1', commit: 'c1', code_object_sha256: sha('c1') },
    correctness: 'PASS', measurement: 'VALID', mechanism: 'confirmed', latency_ns: { m128: 1400, m4096: 29000 }, evidence_path: evidenceFile('cand-1') });
  assert.throws(() => recordEvidence(s, VERIFIER, ev, ART), /Verified candidate needs a profile artifact or a concrete unavailable reason/);
  assert.throws(() => recordEvidence(s, VERIFIER, { ...ev, kernel: FUNC, latency_ns: SLOW }, ART), /not proposed in this round/, 'functional-v0 is no longer a proposal');
  recordEvidence(s, VERIFIER, { ...ev, profile_path: 'artifacts/cand-profile.json' }, ART);
  const out = settleLoop(s, T0 + 2000);
  assert.equal(out.round, 2); assert.equal(out.champion.id, 'cand-1', 'improvement measured against the bootstrap baseline');
  assert.deepEqual(s.targets.map(t => t.baseline_ns), [1500, 30000], 'baseline stays pinned after round 0');
  assert.equal(s.history[1].round, 1); assert.equal(s.history[1].bootstrap, undefined); assert.equal(s.history[1].outcome, undefined);
  assert.doesNotMatch(renderLoop(s, ROOT, 'root'), /BOOTSTRAP/);
});

test('settle success with a pinned native baseline: baseline_ns are the native timings, native baseline is kept', () => {
  const s = boot({ native_baseline: NATIVE });
  verifierReady(s);
  recordEvidence(s, VERIFIER, bootEvidence(s, { native_latency_ns: NATIVE_NS }), ART);
  settleLoop(s, T0 + 1000);
  assert.deepEqual(s.targets.map(t => t.baseline_ns), [1200, 25000]);
  assert.deepEqual(s.champion_ns, SLOW, 'the champion carries its own timings');
  assert.deepEqual(s.native_baseline, NATIVE, 'a pinned native baseline is never replaced by the functional kernel');
  assert.deepEqual(s.champion, FUNC); assert.equal(s.round, 1); assert.equal(s.bootstrap.status, 'DONE');
});

test('settle MET: a functional kernel that already meets every max_ns stops at MET/REVIEW', () => {
  const s = boot();
  verifierReady(s);
  recordEvidence(s, VERIFIER, bootEvidence(s, { latency_ns: FAST }), ART);
  const out = settleLoop(s, T0 + 1000);
  assert.equal(out.status, 'MET'); assert.equal(s.stage, 'REVIEW'); assert.equal(s.round, 0);
  assert.equal(s.bootstrap.status, 'DONE'); assert.deepEqual(s.champion, FUNC); assert.deepEqual(s.champion_ns, FAST);
  assert.deepEqual(s.targets.map(t => t.baseline_ns), [500, 11000]);
  assert.match(nextAction(s), /checkpoint review then human G5/);
  // Partial meet is not MET.
  const p = boot(); verifierReady(p);
  recordEvidence(p, VERIFIER, bootEvidence(p, { latency_ns: { m128: 500, m4096: 13000 } }), ART);
  assert.equal(settleLoop(p, T0 + 1000).status, 'RUNNING'); assert.equal(p.round, 1);
});

test('settle MET: the round-0 history entry records met:true like ordinary settlement does', () => {
  const s = boot();
  verifierReady(s);
  recordEvidence(s, VERIFIER, bootEvidence(s, { latency_ns: FAST }), ART);
  settleLoop(s, T0 + 1000);
  assert.equal(s.status, 'MET');
  assert.equal(s.history[0].met, true, 'state is MET but history[0].met says otherwise (progress then shows SETTLED, not SETTLED-MET)');
});

test('settle failure: FAIL / INVALID / INCONCLUSIVE retry round 0 with a reset optimizer, evidence and participants', () => {
  for (const verdict of [FAILED, { correctness: 'PASS', measurement: 'INVALID', latency_ns: undefined }, { correctness: 'INCONCLUSIVE', measurement: 'NOT_RUN', latency_ns: undefined }]) {
    const s = boot({ optimizer_models: [ROUTE_A, ROUTE_B] });
    assignOptimizer(s, 'opt-a', ROUTE_A, 0);
    optimizerReceipts(s, 'opt-a');
    verifierReady(s);
    recordEvidence(s, VERIFIER, bootEvidence(s, verdict), ART);
    assert.throws(() => settleLoop(s, T0 + 1000), /Wait for the bootstrap optimizer to finish/, 'rotation: optimizer must finish first');
    finishOptimizer(s);
    const out = settleLoop(s, T0 + 1000);
    assert.deepEqual(out.bootstrap, { status: 'BUILD', attempts: 1, outcome: 'baseline-failed' }, JSON.stringify(verdict));
    assert.equal(s.round, 0); assert.equal(s.stage, 'IMPLEMENT_VERIFY'); assert.equal(s.status, 'RUNNING');
    assert.deepEqual(s.evidence, {}); assert.deepEqual(s.participants, {}); assert.equal(s.optimizer, null); assert.deepEqual(s.author_model_routes, []);
    assert.deepEqual(s.champion, { id: 'unbuilt', commit: 'unbuilt', code_object_sha256: 'unbuilt' });
    assert.deepEqual(s.champion_ns, {}); assert.deepEqual(s.targets.map(t => t.baseline_ns), [null, null]); assert.equal(s.native_baseline, null);
    assert.deepEqual(s.analysis.proposals.map(p => p.id), ['functional-v0'], 'round-0 proposal survives for the retry');
    assert.equal(s.previous_round_model, 'Model A'); assert.equal(s.last_optimizer_index, 0);
    const h = s.history.at(-1);
    assert.equal(h.round, 0); assert.equal(h.bootstrap, true); assert.equal(h.outcome, 'baseline-failed'); assert.equal(h.met, false);
    assert.equal(h.optimizer.session_id, 'opt-a'); assert.equal(h.evidence[0].correctness, verdict.correctness);
    // A retry needs fresh verifier receipts: the old participant receipts were cleared.
    assert.match(receiptNeeds(s, VERIFIER, 'verifier').join(';'), /measurement: get_page/);
    assert.match(nextAction(s), /^BOOTSTRAP round 0/);
  }
});

test('settle without evidence is refused and does not consume an attempt', () => {
  const s = boot();
  assert.throws(() => settleLoop(s, T0 + 1), /No independent evidence/);
  assert.equal(s.bootstrap.attempts, 0); assert.equal(s.history.length, 0); assert.equal(s.round, 0);
});

test('settle failure at max_attempts pauses with bootstrap-baseline-failed (reason budget); retries keep separate round-0 history entries', () => {
  const s = boot({ bootstrap: { max_attempts: 2 } });
  for (let attempt = 1; attempt <= 2; attempt++) {
    verifierReady(s);
    recordEvidence(s, VERIFIER, bootEvidence(s, FAILED), ART);
    settleLoop(s, T0 + attempt * 1000);
    assert.equal(s.bootstrap.attempts, attempt);
  }
  assert.equal(s.status, 'PAUSED'); assert.equal(s.stage, 'STOP');
  assert.equal(s.stop.reason, 'budget'); assert.equal(s.stop.code, 'bootstrap-baseline-failed');
  assert.match(s.stop.detail, /after 2 bootstrap attempts/); assert.match(s.stop.detail, /renewed human decision/);
  assert.equal(s.bootstrap.status, 'BUILD');
  assert.deepEqual(s.history.map(h => [h.round, h.bootstrap, h.outcome]), [[0, true, 'baseline-failed'], [0, true, 'baseline-failed']]);
  assert.equal(nextAction(s), 'report the exact stop condition');
  assert.throws(() => settleLoop(s, T0 + 5000), /PAUSED\/STOP/);
  // A retry that succeeds on the second attempt instead moves on.
  const r = boot({ bootstrap: { max_attempts: 2 } });
  verifierReady(r); recordEvidence(r, VERIFIER, bootEvidence(r, FAILED), ART); settleLoop(r, T0 + 1000);
  verifierReady(r); recordEvidence(r, VERIFIER, bootEvidence(r, { kernel: FUNC2 }), ART); settleLoop(r, T0 + 2000);
  assert.equal(r.status, 'RUNNING'); assert.equal(r.round, 1); assert.deepEqual(r.champion, FUNC2); assert.equal(r.bootstrap.attempts, 1);
  assert.deepEqual(r.history.map(h => h.outcome), ['baseline-failed', 'baseline-established']);
});

test('wall cap: an expired round 0 is BUDGET_EXHAUSTED on failure, on success, and via enforceWallCap', () => {
  const late = T0 + 3600 * 1000;
  const f = boot(); verifierReady(f); recordEvidence(f, VERIFIER, bootEvidence(f, FAILED), ART);
  settleLoop(f, late);
  assert.equal(f.status, 'BUDGET_EXHAUSTED'); assert.equal(f.stage, 'STOP'); assert.equal(f.bootstrap.attempts, 1); assert.equal(f.round, 0);
  const ok = boot(); verifierReady(ok); recordEvidence(ok, VERIFIER, bootEvidence(ok), ART);
  settleLoop(ok, late);
  assert.equal(ok.status, 'BUDGET_EXHAUSTED'); assert.equal(ok.bootstrap.status, 'DONE', 'the established baseline is still recorded');
  assert.deepEqual(ok.champion, FUNC); assert.deepEqual(ok.targets.map(t => t.baseline_ns), [1500, 30000]);
  const met = boot(); verifierReady(met); recordEvidence(met, VERIFIER, bootEvidence(met, { latency_ns: FAST }), ART);
  assert.equal(settleLoop(met, late).status, 'MET', 'meeting every target takes precedence over the wall clock');
  const idle = boot();
  assert.equal(enforceWallCap(idle, T0 + 10), false);
  assert.equal(enforceWallCap(idle, late), true);
  assert.equal(idle.status, 'BUDGET_EXHAUSTED'); assert.equal(idle.round, 0);
});

// ================================================================== status/render text
test('conciseStatus reports the bootstrap block, round 0 and unmeasured baselines', () => {
  const s = boot({ native_baseline: NATIVE });
  const c = conciseStatus(s);
  assert.equal(c.round, 0); assert.equal(c.stage, 'IMPLEMENT_VERIFY'); assert.equal(c.status, 'RUNNING');
  assert.deepEqual(c.bootstrap, { status: 'BUILD', attempts: 0, max_attempts: 3, candidate_id: 'functional-v0', native_required: true });
  assert.equal(c.champion.id, 'unbuilt'); assert.deepEqual(c.evidence_candidates, []); assert.deepEqual(c.profile_directions, []);
  assert.deepEqual(c.targets.map(t => t.baseline_ns), [null, null]);
  assert.match(c.next_action, /^BOOTSTRAP round 0/);
  assert.equal(JSON.parse(JSON.stringify(c)).bootstrap.status, 'BUILD');
  assert.equal(conciseStatus(ordinary()).bootstrap, null);
});

test('renderLoop with a pinned native baseline shows the bootstrap attempt and "to be measured" baselines', () => {
  const s = boot({ native_baseline: NATIVE, optimizer_models: [ROUTE_A, ROUTE_B] });
  const text = renderLoop(s, ROOT, 'root');
  assert.match(text, /round 0\/5; RUNNING\/IMPLEMENT_VERIFY/);
  assert.match(text, /champion=unbuilt@unbuilt; native baseline=native/);
  assert.match(text, /BOOTSTRAP round 0 \(attempt 1\/3\): the functional kernel does not exist yet\. Build and freeze candidate "functional-v0"/);
  assert.match(text, /m128 <= 600ns \(native to be measured in round 0\); m4096 <= 12000ns \(native to be measured in round 0\)/);
  assert.doesNotMatch(text, /nullns|undefinedns/);
  assert.match(text, /Round optimizer: not assigned/);
  assignOptimizer(s, 'opt-a', ROUTE_A, 0);
  assert.match(renderLoop(s, 'opt-a', 'optimizer'), /Round optimizer: Model A \/ opt-a \[running\]/);
  assert.match(renderLoop(s, 'opt-a', 'optimizer'), /Your current-round wiki requirements \(optimizer\): analysis: get_page/);
  verifierReady(s); recordEvidence(s, VERIFIER, bootEvidence(s, FAILED), ART); finishOptimizer(s); settleLoop(s, T0 + 1);
  const retry = renderLoop(s, ROOT, 'root');
  assert.match(retry, /BOOTSTRAP round 0 \(attempt 2\/3\)/); assert.match(retry, /round 0\/5; RUNNING\/IMPLEMENT_VERIFY/);
  assert.match(retry, /Round optimizer: not assigned/);
  assignOptimizer(s, 'opt-b', ROUTE_B, 1);
  verifierReady(s); recordEvidence(s, VERIFIER, bootEvidence(s, { native_latency_ns: NATIVE_NS }), ART); finishOptimizer(s); settleLoop(s, T0 + 2);
  const after = renderLoop(s, ROOT, 'root');
  assert.match(after, /m128 <= 600ns \(native 1200ns\)/); assert.doesNotMatch(after, /BOOTSTRAP|to be measured/);
});

test('renderLoop does not crash in round 0 when no native baseline is pinned (native_baseline is null)', () => {
  const s = boot();
  let text;
  assert.doesNotThrow(() => { text = renderLoop(s, ROOT, 'root'); }, 'renderLoop dereferences state.native_baseline.id while it is still null');
  assert.match(text, /BOOTSTRAP round 0 \(attempt 1\/3\)/);
  assert.match(text, /native to be measured in round 0/);
});

// ================================================================== optimizer rotation (real runtime)
function runtimeHarness(state) {
  const root = { id: ROOT, session: { id: ROOT } };
  let stored = structuredClone(state);
  const starts = [], info = [];
  const names = { 'prov-a/model-a': 'Model A', 'prov-b/model-b': 'Model B' };
  const llm = {
    async resolveModelInfo(provider, model) { info.push(`${provider}/${model}`); const name = names[`${provider}/${model}`]; if (!name) throw new Error('unknown'); return { id: model, name }; },
    async resolveCallConfig(config) { return config; },
  };
  const service = {
    getProvider: () => ({ inheritsParentContext: false, capabilities: { agentOptions: true } }),
    startActivation(spec) { const d = deferred(); starts.push({ spec, d, reserved: structuredClone(stored.optimizer) }); return Promise.resolve({ childId: spec.childId, result: d.promise, dispose: async () => {} }); },
  };
  const ctx = { logger: { warn() {} }, get: n => (n === 'subagents' ? service : n === 'llm' ? llm : n === 'subagentModelSelection' ? { allowedModelsFor: () => [ROUTE_A, ROUTE_B].map(r => ({ provider: r.provider, model: r.model })) } : undefined) };
  const runtime = createOptimizerRuntime({ ctx, readState: () => structuredClone(stored), writeState: (_r, s) => { stored = structuredClone(s); }, rootDir: () => 'C:/tasks/boot' });
  return { root, runtime, starts, info, get state() { return stored; }, set state(v) { stored = structuredClone(v); } };
}
async function finishLatest(h) { h.starts.at(-1).d.resolve({ stopReason: 'completed' }); await flush(); await flush(); }
function verifyAndSettle(h, verdict) {
  const s = structuredClone(h.state);
  const v = `verifier-${s.round}-${s.bootstrap?.attempts ?? 'x'}-${randomUUID()}`;
  verifierReady(s, v);
  if (s.bootstrap?.status === 'BUILD') recordEvidence(s, v, bootEvidence(s, verdict), ART);
  else {
    s.stage = 'IMPLEMENT_VERIFY';
    s.analysis = { summary: 'x', proposals: [proposal('cand-r1')], profile_directions: [] };
    recordEvidence(s, v, withFair({ round: s.round, spec_revision: s.spec_revision, golden_revision: s.golden_revision, kernel: { id: 'cand-r1', commit: 'r1', code_object_sha256: sha('r1') },
      correctness: 'PASS', measurement: 'VALID', mechanism: 'confirmed', latency_ns: { m128: 1400, m4096: 29000 }, evidence_path: evidenceFile('r1'), profile_unavailable: 'synthetic fixture' }), ART);
  }
  const out = settleLoop(s, Date.now());
  h.state = s;
  return out;
}

test('rotation: real optimizer runtime starts A in round 0, retries on B after a failed attempt, and round 1 goes back to A', async () => {
  const h = runtimeHarness(boot({ optimizer_models: [ROUTE_A, ROUTE_B] }, Date.now()));
  const signal = new AbortController().signal;
  const first = await h.runtime.start(h.root, signal);
  assert.equal(first.status, 'started'); assert.equal(first.round, 0);
  assert.equal(h.state.optimizer.model_identity, 'Model A'); assert.equal(h.state.optimizer.round, 0); assert.equal(h.state.optimizer.status, 'running');
  assert.equal(h.starts[0].reserved.status, 'starting', 'identity reserved before materialization');
  assert.equal(h.starts[0].spec.request.agentOptions.model, 'model-a');
  assert.match(h.starts[0].spec.label, /^round-0-Model A$/);
  const p1 = h.starts[0].spec.request.prompt[0].text;
  assert.match(p1, /^ROUND_OPTIMIZER \(BOOTSTRAP round 0, attempt 1\/3\)/);
  assert.match(p1, /frozen as candidate "functional-v0"/);
  assert.match(p1, /Do NOT call mi_loop profile or analyze in round 0/);
  assert.match(p1, /candidate_ids \["functional-v0"\]/);
  assert.match(p1, /native baseline null/);
  assert.doesNotMatch(p1, /exactly two extra profile_directions/);
  await assert.rejects(h.runtime.start(h.root, signal), /already has an optimizer/, 'no duplicate round-0 optimizer');
  await finishLatest(h);
  assert.equal(h.state.optimizer.status, 'finished');
  const fail = verifyAndSettle(h, FAILED);
  assert.equal(fail.round, 0); assert.equal(fail.bootstrap.attempts, 1);
  assert.equal(h.state.previous_round_model, 'Model A');
  await h.runtime.start(h.root, signal);
  assert.equal(h.state.optimizer.model_identity, 'Model B', 'the retry runs on a DIFFERENT confirmed model');
  assert.equal(h.state.optimizer.round, 0);
  assert.match(h.starts[1].spec.request.prompt[0].text, /BOOTSTRAP round 0, attempt 2\/3/);
  assert.equal(h.starts[1].spec.request.agentOptions.model, 'model-b');
  await finishLatest(h);
  const ok = verifyAndSettle(h, {});
  assert.equal(ok.round, 1); assert.equal(ok.bootstrap.status, 'DONE');
  assert.equal(h.state.previous_round_model, 'Model B');
  await h.runtime.start(h.root, signal);
  assert.equal(h.state.optimizer.model_identity, 'Model A'); assert.equal(h.state.optimizer.round, 1);
  const p3 = h.starts[2].spec.request.prompt[0].text;
  assert.match(p3, /^ROUND_OPTIMIZER: phase stage1, round 1\./); assert.doesNotMatch(p3, /BOOTSTRAP/);
  assert.ok(p3.includes(JSON.stringify(FUNC)), 'round-1 optimizer receives the bootstrap champion');
  assert.match(p3, /"baseline_ns":1500/);
  assert.deepEqual(h.state.optimizer_history.map(o => [o.round, o.model_identity]), [[0, 'Model A'], [0, 'Model B'], [1, 'Model A']]);
  assert.deepEqual(h.state.history.map(x => [x.round, x.bootstrap, x.outcome, x.optimizer.model_identity]),
    [[0, true, 'baseline-failed', 'Model A'], [0, true, 'baseline-established', 'Model B']]);
});

test('rotation: start refuses a stopped bootstrap and recovers a model-unavailable pause back into round 0', async () => {
  const signal = new AbortController().signal;
  const stopped = runtimeHarness(boot({ optimizer_models: [ROUTE_A, ROUTE_B] }, Date.now()));
  const s = stopped.state; s.status = 'PAUSED'; s.stage = 'STOP'; s.stop = { reason: 'budget', code: 'bootstrap-baseline-failed', detail: 'x' }; stopped.state = s;
  await assert.rejects(stopped.runtime.start(stopped.root, signal), /Start a round optimizer only at PROFILE \(or in bootstrap round 0\)/);
  const paused = runtimeHarness(boot({ optimizer_models: [ROUTE_A, ROUTE_B] }, Date.now()));
  const p = paused.state; p.status = 'PAUSED'; p.stage = 'STOP'; p.stop = { reason: 'permission', code: 'optimizer_model_unavailable', detail: 'x' };
  p.participants = { stale: { round: 0, receipts: [], skills: [] } }; paused.state = p;
  const out = await paused.runtime.start(paused.root, signal);
  assert.equal(out.status, 'started');
  assert.equal(paused.state.status, 'RUNNING'); assert.equal(paused.state.stage, 'IMPLEMENT_VERIFY', 'bootstrap recovery stays in round 0, not PROFILE');
  assert.equal(paused.state.round, 0); assert.deepEqual(paused.state.analysis.proposals.map(x => x.id), ['functional-v0']);
  assert.deepEqual(paused.state.participants, {});
  assert.match(paused.starts[0].spec.request.prompt[0].text, /BOOTSTRAP round 0/);
  assert.equal(optimizerHandoff(boot(), 'C:/x').split('\n')[0], 'ROUND_OPTIMIZER (BOOTSTRAP round 0, attempt 1/3): phase stage1. No functional kernel exists yet. You build it; the parent is only its control plane.');
});

// ================================================================== automation end to end
function fakeGoals() {
  const store = new Map(), calls = []; let seq = 0;
  const view = g => (g ? { ...g } : undefined);
  const expect = (agent, ref) => { const g = store.get(agent); if (!g || ref?.id !== g.id || ref?.revision !== g.revision) throw new Error('stale goal ref'); return g; };
  return { calls, store,
    get(agent) { calls.push({ op: 'get' }); return view(store.get(agent)); },
    create(agent, request) {
      calls.push({ op: 'create', request: { ...request } });
      const cur = store.get(agent); if (cur && cur.phase !== 'complete') throw new Error('goal exists');
      const g = { id: `goal-${++seq}`, revision: 1, objective: request.objective, phase: 'active', maxGoalRounds: request.maxGoalRounds ?? 10, roundsStarted: 0, activation: 'armed' };
      store.set(agent, g); return view(g);
    },
    resume(agent, ref) {
      calls.push({ op: 'resume', ref: { ...ref } });
      const g = expect(agent, ref);
      if (g.phase === 'active' && g.activation === 'armed') throw new Error('already armed');
      g.phase = 'active'; g.activation = 'armed'; g.revision += 1; return view(g);
    },
    pause(agent, ref) { calls.push({ op: 'pause' }); const g = expect(agent, ref); g.phase = 'paused'; g.activation = 'disarmed'; g.revision += 1; return view(g); },
    disarm(agent) { calls.push({ op: 'disarm' }); const g = store.get(agent); if (g) g.activation = 'disarmed'; return view(g); },
  };
}
function autoEnv(t, { config = {}, repairLimit = 2 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mi-boot-auto-'));
  const root = { id: 'root-boot-1', session: { id: 'root-boot-1' } };
  const state = initLoop(bootConfig({ optimizer_models: [ROUTE_A, ROUTE_B], max_goal_rounds: 8, ...config }), root.id, 'MI-G0G1-APPROVED: synthetic-rev', Date.now());
  saveLoop(dir, state);
  const env = { dir, root, approval: 'MI-G0G1-APPROVED: synthetic-rev', generation: [], resolved: [] };
  env.readState = r => { const s = loadLoop(dir, String(r.id)); if (s && enforceWallCap(s)) saveLoop(dir, s); return s; };
  env.writeRaw = s => saveLoop(dir, s);
  env.goals = fakeGoals();
  const calls = { start: [], send: [], wait: [], interrupt: [] }, activations = new Map(), known = new Set();
  env.subagents = { calls, activations, known,
    getProvider: () => ({ inheritsParentContext: false, capabilities: { agentOptions: true } }),
    async startActivation(spec) {
      calls.start.push({ spec, snapshot: structuredClone(env.readState(root)) });
      known.add(spec.childId); const d = deferred();
      const act = { childId: spec.childId, result: d.promise, settle: d.resolve, dispose: async () => {} };
      activations.set(spec.childId, act); return act;
    },
    async sendMessage(sender, targetId, content) { calls.send.push({ sender, targetId, content }); if (!known.has(targetId)) throw new Error('not materialized'); return 'msg'; },
    waitForChildren(parent) { const d = deferred(); calls.wait.push({ parent, ...d }); return d.promise; },
    interrupt(targetSessionId, authority) { calls.interrupt.push({ targetSessionId, authority }); },
  };
  const names = { 'prov-a/model-a': 'Model A', 'prov-b/model-b': 'Model B' };
  // Model metadata resolution is allowed; ANY other llm member access is a root model call and is recorded.
  const llm = new Proxy({
    async resolveModelInfo(provider, model) { env.resolved.push(`${provider}/${model}`); const name = names[`${provider}/${model}`]; if (!name) throw new Error('unknown route'); return { id: model, name }; },
    async resolveCallConfig(config) { return config; },
  }, { get: (target, k) => (k in target ? target[k] : (...a) => { env.generation.push({ k, a }); throw new Error('no model call in CPU-only test'); }) });
  env.ctx = {
    get: n => ({ goals: env.goals, subagents: env.subagents, llm, jobs: { list: () => [] },
      subagentModelSelection: { allowedModelsFor: () => [ROUTE_A, ROUTE_B].map(r => ({ provider: r.provider, model: r.model })) } })[n],
    agents: { get: id => (known.has(id) ? { id, status: 'running' } : undefined) },
    logger: { warn: m => (env.warnings ??= []).push(m) },
  };
  env.runtime = createOptimizerRuntime({ ctx: env.ctx, readState: env.readState, rootDir: () => dir, canStart: r => env.auto.mayRun(r),
    writeState: (r, s) => { saveLoop(dir, s); env.auto?.request(r, 'optimizer-state'); } });
  env.auto = createLoopAutomation({ ctx: env.ctx, readState: env.readState, writeState: (r, s) => saveLoop(dir, s), rootDir: () => dir,
    optimizerRuntime: env.runtime, repairLimit, approvalOf: () => env.approval });
  env.state = () => env.readState(root);
  env.goal = () => env.goals.store.get(root);
  env.optimizerStarts = () => calls.start.filter(c => c.spec.childId.startsWith('optimizer-'));
  env.verifierStarts = () => calls.start.filter(c => c.spec.childId.startsWith('verifier-'));
  env.drain = async (n = 8) => { for (let i = 0; i < n; i++) { await flush(); await env.auto.request(root, 'test-drain'); } await flush(); };
  t.after(async () => { await env.auto.dispose(); await env.runtime.dispose(); rmSync(dir, { recursive: true, force: true }); });
  return env;
}
function handOffFunctional(env, kernel = FUNC) {
  const s = env.state();
  s.optimizer.handoff = { candidate_ids: ['functional-v0'], summary: 'functional kernel frozen (synthetic)', candidates: [{ id: 'functional-v0', kernel }] };
  s.revision += 1; env.writeRaw(s);
}
async function finishOptimizer$(env) { const id = env.state().optimizer.session_id; env.subagents.activations.get(id).settle({ stopReason: 'completed' }); await env.drain(); return id; }
function verdict(env, verifierId, kernel, over = {}) {
  const s = env.state();
  recordWiki(s, verifierId, 'measurement', { mode: 'get_page', arch: 'mi350', id: 'synthetic-mi350-measurement', sha256: 'synthetic' });
  recordEvidence(s, verifierId, withFair({ round: s.round, spec_revision: s.spec_revision, golden_revision: s.golden_revision, kernel, correctness: 'PASS', measurement: 'VALID',
    mechanism: 'confirmed', latency_ns: SLOW, evidence_path: evidenceFile('auto'), note: 'synthetic', ...over }), env.dir);
  env.writeRaw(s);
}
async function finishVerifier(env) { const v = env.state().verifier; env.subagents.activations.get(v.session_id).settle({ stopReason: 'completed' }); await env.drain(); return v; }

test('automation: initialize starts round 0, handoff gets a fresh different-model BOOTSTRAP verifier, settle starts round 1; no root model calls', async t => {
  const env = autoEnv(t);
  const out = await env.auto.initialize(env.root); await env.drain();
  assert.equal(out.first_optimizer.status, 'started'); assert.equal(out.first_optimizer.round, 0);
  let s = env.state();
  assert.equal(s.round, 0); assert.equal(s.stage, 'IMPLEMENT_VERIFY'); assert.equal(s.optimizer.round, 0); assert.equal(s.optimizer.model_identity, 'Model A');
  assert.equal(s.optimizer.status, 'running'); assert.equal(s.driver.status, 'waiting-optimizer');
  assert.equal(env.optimizerStarts().length, 1); assert.equal(env.verifierStarts().length, 0, 'no verifier before a frozen handoff');
  assert.match(env.optimizerStarts()[0].spec.request.prompt[0].text, /BOOTSTRAP round 0, attempt 1\/3/);
  const optA = s.optimizer.session_id;
  handOffFunctional(env);
  await finishOptimizer$(env);
  assert.equal(env.verifierStarts().length, 1);
  const vcall = env.verifierStarts()[0];
  assert.equal(vcall.spec.request.agentOptions.model, 'model-b', 'verifier model differs from the round-0 optimizer');
  assert.equal(vcall.spec.label, 'verify-r0');
  assert.equal(vcall.snapshot.verifier.session_id, vcall.spec.childId, 'verifier reserved before materialization');
  assert.ok(vcall.snapshot.verifier_ids.includes(vcall.spec.childId));
  const prompt = vcall.spec.request.prompt[0].text;
  assert.match(prompt, /^ROUND_VERIFIER phase stage1, round 0\./);
  assert.match(prompt, /BOOTSTRAP round 0: no champion exists\. Candidate "functional-v0" is the functional kernel/);
  assert.match(prompt, /No separate native baseline is pinned: the functional kernel is the comparison baseline/);
  assert.doesNotMatch(prompt, /native_latency_ns/, 'native timings are not requested when no native baseline is pinned');
  assert.match(prompt, /A profile is optional here/);
  assert.ok(prompt.includes(JSON.stringify(FUNC.commit)));
  s = env.state();
  assert.equal(s.verifier.status, 'running'); assert.deepEqual(s.verifier.candidates.map(c => c.kernel), [FUNC]);
  verdict(env, s.verifier.session_id, FUNC);
  await finishVerifier(env);
  s = env.state();
  assert.equal(s.history.length, 1);
  assert.deepEqual([s.history[0].round, s.history[0].bootstrap, s.history[0].outcome], [0, true, 'baseline-established']);
  assert.equal(s.bootstrap.status, 'DONE'); assert.deepEqual(s.champion, FUNC); assert.deepEqual(s.champion_ns, SLOW);
  assert.deepEqual(s.targets.map(x => x.baseline_ns), [1500, 30000]); assert.deepEqual(s.native_baseline, FUNC);
  assert.equal(s.round, 1); assert.equal(s.stage, 'PROFILE'); assert.equal(s.status, 'RUNNING');
  assert.equal(s.verifier, null, 'verifier reset for the next round'); assert.deepEqual(s.driver.repairs, {});
  assert.equal(env.optimizerStarts().length, 2, 'driver started the round-1 optimizer itself');
  assert.equal(s.optimizer.round, 1); assert.equal(s.optimizer.model_identity, 'Model B'); assert.notEqual(s.optimizer.session_id, optA);
  const p2 = env.optimizerStarts()[1].spec.request.prompt[0].text;
  assert.match(p2, /^ROUND_OPTIMIZER: phase stage1, round 1\./); assert.doesNotMatch(p2, /BOOTSTRAP/);
  // No root model work, no repair messages, goal untouched.
  assert.deepEqual(env.generation, []); assert.deepEqual(env.subagents.calls.send, []);
  assert.deepEqual(env.goals.calls.filter(c => ['create', 'resume', 'pause'].includes(c.op)).map(c => c.op), ['create']);
  assert.equal(env.goal().activation, 'armed');
  const d = env.auto.describe(env.root);
  assert.ok(d.round_progress.some(r => r.phase === 'stage1-bootstrap' && !r.is_current));
  assert.ok(d.round_progress.some(r => r.round === 1 && r.is_current));
});

test('automation: a FAIL verdict retries round 0 on model B with a fresh verifier on model A, then round 1 is model A', async t => {
  const env = autoEnv(t);
  await env.auto.initialize(env.root); await env.drain();
  handOffFunctional(env);
  await finishOptimizer$(env);
  const v1 = env.state().verifier;
  assert.equal(v1.model, 'model-b');
  verdict(env, v1.session_id, FUNC, { correctness: 'FAIL', measurement: 'NOT_RUN', mechanism: 'inconclusive', latency_ns: undefined });
  await finishVerifier(env);
  let s = env.state();
  assert.equal(s.round, 0); assert.equal(s.stage, 'IMPLEMENT_VERIFY'); assert.equal(s.status, 'RUNNING');
  assert.equal(s.bootstrap.attempts, 1); assert.equal(s.history.at(-1).outcome, 'baseline-failed');
  assert.deepEqual(s.evidence, {}); assert.equal(s.verifier, null);
  assert.equal(s.optimizer.round, 0); assert.equal(s.optimizer.model_identity, 'Model B', 'retry on a different model');
  assert.equal(s.optimizer.handoff, undefined, 'the new optimizer has no inherited handoff');
  assert.match(env.optimizerStarts()[1].spec.request.prompt[0].text, /attempt 2\/3/);
  assert.equal(env.verifierStarts().length, 1, 'no verifier for the retry before its own handoff');
  handOffFunctional(env, FUNC2);
  await finishOptimizer$(env);
  const v2 = env.state().verifier;
  assert.notEqual(v2.session_id, v1.session_id);
  assert.equal(v2.model, 'model-a', 'verifier differs from the retry optimizer (B)');
  assert.deepEqual(v2.candidates.map(c => c.kernel), [FUNC2]);
  assert.match(env.verifierStarts()[1].spec.request.prompt[0].text, /BOOTSTRAP round 0/);
  verdict(env, v2.session_id, FUNC2);
  await finishVerifier(env);
  s = env.state();
  assert.equal(s.round, 1); assert.deepEqual(s.champion, FUNC2); assert.equal(s.bootstrap.attempts, 1); assert.equal(s.bootstrap.status, 'DONE');
  assert.deepEqual(s.optimizer_history.map(o => [o.round, o.model_identity]), [[0, 'Model A'], [0, 'Model B'], [1, 'Model A']]);
  assert.deepEqual(s.history.map(h => [h.round, h.outcome]), [[0, 'baseline-failed'], [0, 'baseline-established']]);
  assert.deepEqual(env.generation, []); assert.deepEqual(env.subagents.calls.send, []);
});

test('automation: a pinned native baseline makes the BOOTSTRAP verifier prompt demand native_latency_ns', async t => {
  const env = autoEnv(t, { config: { native_baseline: NATIVE } });
  await env.auto.initialize(env.root); await env.drain();
  assert.match(env.optimizerStarts()[0].spec.request.prompt[0].text, new RegExp(`native baseline ${JSON.stringify(NATIVE).replace(/[{}[\]]/g, '\\$&')}`));
  handOffFunctional(env);
  await finishOptimizer$(env);
  const prompt = env.verifierStarts()[0].spec.request.prompt[0].text;
  assert.match(prompt, /ALSO measure the pinned native baseline with the same harness and report native_latency_ns per bucket in record_evidence \(required\)/);
  assert.doesNotMatch(prompt, /No separate native baseline is pinned/);
  const v = env.state().verifier;
  assert.throws(() => verdict(env, v.session_id, FUNC), /native_latency_ns\.m128/);
  verdict(env, v.session_id, FUNC, { native_latency_ns: NATIVE_NS });
  await finishVerifier(env);
  const s = env.state();
  assert.equal(s.round, 1); assert.deepEqual(s.targets.map(x => x.baseline_ns), [1200, 25000]); assert.deepEqual(s.native_baseline, NATIVE);
});

test('automation: MET in round 0 stops and disarms; no round-1 optimizer', async t => {
  const env = autoEnv(t);
  await env.auto.initialize(env.root); await env.drain();
  handOffFunctional(env); await finishOptimizer$(env);
  verdict(env, env.state().verifier.session_id, FUNC, { latency_ns: FAST });
  await finishVerifier(env);
  const s = env.state();
  assert.equal(s.status, 'MET'); assert.equal(s.round, 0); assert.equal(s.bootstrap.status, 'DONE'); assert.equal(s.driver.status, 'stopped');
  assert.equal(env.optimizerStarts().length, 1); assert.equal(env.goal().activation, 'disarmed'); assert.equal(env.goal().phase, 'active');
});

test('automation: optimizer that never hands off gets bounded repair, then closeBootstrapAttempt retries on another model', async t => {
  const env = autoEnv(t);
  await env.auto.initialize(env.root); await env.drain();
  const optA = env.state().optimizer.session_id;
  await finishOptimizer$(env); // no handoff
  assert.equal(env.subagents.calls.send.length, 1);
  assert.equal(env.subagents.calls.send[0].targetId, optA);
  assert.match(env.subagents.calls.send[0].content[0].text, /round 0; protocol repair 1\/2.*Supply mi_loop handoff/s);
  assert.match(env.subagents.calls.send[0].content[0].text, /Missing: functional-v0/);
  assert.equal(env.state().optimizer.status, 'repairing');
  env.subagents.calls.wait[0].resolve(); await env.drain();
  assert.equal(env.subagents.calls.send.length, 2);
  env.subagents.calls.wait[1].resolve(); await env.drain();
  assert.equal(env.subagents.calls.send.length, 2, 'repair is bounded');
  const s = env.state();
  assert.equal(s.history.length, 1);
  const h = s.history[0];
  assert.deepEqual([h.round, h.bootstrap, h.outcome, h.met], [0, true, 'protocol-incomplete', false]);
  assert.match(h.note, /No frozen candidate after bounded handoff repair/); assert.equal(h.optimizer.session_id, optA);
  assert.equal(s.bootstrap.attempts, 1); assert.equal(s.round, 0); assert.equal(s.stage, 'IMPLEMENT_VERIFY'); assert.equal(s.status, 'RUNNING');
  assert.equal(s.previous_round_model, 'Model A');
  assert.equal(s.optimizer.model_identity, 'Model B'); assert.equal(s.optimizer.round, 0); assert.notEqual(s.optimizer.session_id, optA);
  assert.deepEqual(s.driver.repairs, {}, 'repair budget resets for the new attempt');
  assert.equal(env.verifierStarts().length, 0);
  assert.equal(s.champion.id, 'unbuilt');
});

test('automation: closeBootstrapAttempt at the attempt limit pauses with bootstrap-baseline-failed and disarms', async t => {
  const env = autoEnv(t, { config: { bootstrap: { max_attempts: 1 } }, repairLimit: 0 });
  await env.auto.initialize(env.root); await env.drain();
  await finishOptimizer$(env);
  const s = env.state();
  assert.equal(s.status, 'PAUSED'); assert.equal(s.stage, 'STOP');
  assert.equal(s.stop.code, 'bootstrap-baseline-failed'); assert.equal(s.stop.reason, 'budget');
  assert.match(s.stop.detail, /after 1 bootstrap attempts/); assert.equal(s.stop.approval_at_stop, env.approval);
  assert.equal(s.history[0].outcome, 'protocol-incomplete');
  assert.equal(env.optimizerStarts().length, 1, 'no new optimizer after the limit');
  assert.equal(env.goal().activation, 'disarmed');
  assert.equal(env.subagents.calls.send.length, 0);
});

test('automation: a verifier that ends without evidence closes the attempt as protocol-incomplete and retries', async t => {
  const env = autoEnv(t, { repairLimit: 1 });
  await env.auto.initialize(env.root); await env.drain();
  handOffFunctional(env); await finishOptimizer$(env);
  const v = await finishVerifier(env); // no evidence recorded
  assert.equal(env.subagents.calls.send.length, 1); assert.equal(env.subagents.calls.send[0].targetId, v.session_id);
  assert.match(env.subagents.calls.send[0].content[0].text, /Record EACH missing independent verdict/);
  env.subagents.calls.wait[0].resolve(); await env.drain();
  const s = env.state();
  assert.equal(s.history.at(-1).outcome, 'protocol-incomplete');
  assert.match(s.history.at(-1).note, /Verifier ended without admissible independent evidence/);
  assert.equal(s.bootstrap.attempts, 1); assert.equal(s.round, 0); assert.equal(s.verifier, null);
  assert.equal(s.optimizer.model_identity, 'Model B'); assert.equal(env.optimizerStarts().length, 2);
});

test('automation: wall expiry in round 0 exhausts the budget, interrupts the optimizer and disarms', async t => {
  const env = autoEnv(t);
  await env.auto.initialize(env.root); await env.drain();
  const s0 = env.state(); s0.started_at = Date.now() - 7200 * 1000; env.writeRaw(s0);
  await env.drain();
  const s = env.state();
  assert.equal(s.status, 'BUDGET_EXHAUSTED'); assert.equal(s.stage, 'STOP'); assert.equal(s.round, 0); assert.equal(s.bootstrap.status, 'BUILD');
  assert.equal(env.goal().activation, 'disarmed');
  assert.ok(env.subagents.calls.interrupt.some(c => c.targetSessionId === s.optimizer.session_id));
  assert.equal(env.optimizerStarts().length, 1);
  await assert.rejects(env.auto.resume(env.root), /budget is exhausted/);
});

test('automation resume: a human pause in round 0 resumes into IMPLEMENT_VERIFY and continues to the BOOTSTRAP verifier', async t => {
  const env = autoEnv(t);
  await env.auto.initialize(env.root); await env.drain();
  const g = env.goal(); env.goals.pause(env.root, { id: g.id, revision: g.revision });
  handOffFunctional(env); await finishOptimizer$(env);
  assert.equal(env.verifierStarts().length, 0, 'paused goal: no verifier');
  await env.auto.resume(env.root); await env.drain();
  const s = env.state();
  assert.equal(s.round, 0); assert.equal(s.stage, 'IMPLEMENT_VERIFY'); assert.equal(s.bootstrap.status, 'BUILD');
  assert.equal(env.verifierStarts().length, 1);
  assert.match(env.verifierStarts()[0].spec.request.prompt[0].text, /BOOTSTRAP round 0/);
});

test('automation resume: optimizer_model_unavailable in round 0 resumes to IMPLEMENT_VERIFY with a fresh round-0 optimizer', async t => {
  const env = autoEnv(t);
  await env.auto.initialize(env.root); await env.drain();
  const s0 = env.state();
  s0.optimizer.status = 'failed'; s0.optimizer_history.at(-1).status = 'failed';
  s0.status = 'PAUSED'; s0.stage = 'STOP'; s0.stop = { reason: 'permission', code: 'optimizer_model_unavailable', detail: 'synthetic outage' };
  s0.optimizer = null; env.writeRaw(s0);
  await env.auto.resume(env.root); await env.drain();
  const s = env.state();
  assert.equal(s.status, 'RUNNING'); assert.equal(s.stage, 'IMPLEMENT_VERIFY', 'bootstrap resumes into round 0, never PROFILE');
  assert.equal(s.round, 0); assert.equal(s.optimizer.round, 0); assert.equal(env.optimizerStarts().length, 2);
  assert.match(env.optimizerStarts()[1].spec.request.prompt[0].text, /BOOTSTRAP round 0/);
});

test('automation resume: bootstrap-baseline-failed needs renewed approval; the renewed resume must start a fresh attempt, not re-verify the stale candidate', async t => {
  const env = autoEnv(t, { config: { bootstrap: { max_attempts: 1 } } });
  await env.auto.initialize(env.root); await env.drain();
  handOffFunctional(env); await finishOptimizer$(env);
  verdict(env, env.state().verifier.session_id, FUNC, { correctness: 'FAIL', measurement: 'NOT_RUN', mechanism: 'inconclusive', latency_ns: undefined });
  await finishVerifier(env);
  let s = env.state();
  assert.equal(s.status, 'PAUSED'); assert.equal(s.stop.code, 'bootstrap-baseline-failed'); assert.equal(env.goal().activation, 'disarmed');
  await assert.rejects(env.auto.resume(env.root), /Resolve the permission\/safety boundary/);
  env.approval = 'MI-G0G1-APPROVED: synthetic-rev2';
  await assert.rejects(env.auto.resume(env.root, {}), /name resolved_stop_code|Resolve the permission/);
  const verifiersBefore = env.verifierStarts().length, optimizersBefore = env.optimizerStarts().length;
  await env.auto.resume(env.root, { resolved_stop_code: 'bootstrap-baseline-failed' }); await env.drain();
  s = env.state();
  assert.equal(env.verifierStarts().length, verifiersBefore,
    `renewed resume re-verified the already-settled failed handoff (status=${s.status}, stop=${s.stop?.code}, attempts=${s.bootstrap.attempts})`);
  assert.equal(env.optimizerStarts().length, optimizersBefore + 1, 'a fresh optimizer should build a new functional kernel');
});

// ================================================================== progress projection
/** Bootstrap with one failed attempt (A) and one successful attempt (B), synced at each step. */
function progressScenario(stopAt) {
  const dir = mkdtempSync(join(FIX, 'progress-'));
  const s = boot({ optimizer_models: [ROUTE_A, ROUTE_B] });
  const sync = now => syncRoundProgress(dir, s, null, { now, git: false });
  const steps = [
    () => sync(T0 + 1),
    () => { assignOptimizer(s, 'opt-a', ROUTE_A, 0); return sync(T0 + 2); },
    () => { verifierReady(s); recordEvidence(s, VERIFIER, bootEvidence(s, FAILED), ART); return sync(T0 + 3); },
    () => { finishOptimizer(s); settleLoop(s, T0 + 4); return sync(T0 + 4); },                       // 3: attempt 1 settled (failed)
    () => { assignOptimizer(s, 'opt-b', ROUTE_B, 1); return sync(T0 + 5); },
    () => { verifierReady(s, 'verifier-2'); recordEvidence(s, 'verifier-2', bootEvidence(s), ART); return sync(T0 + 6); }, // 5: live attempt 2 evidence
    () => { finishOptimizer(s); settleLoop(s, T0 + 7); return sync(T0 + 7); },                       // 6: round 1
  ];
  const results = steps.slice(0, stopAt + 1).map(f => f());
  return { dir, s, sync, results, md: () => readFileSync(progressPaths(dir, ROOT).markdown, 'utf8'), read: () => readRoundProgress(dir, ROOT) };
}

test('progress: round 0, retried round-0 history entries and round 1 project without throwing and appear in progress.md', () => {
  const sc = progressScenario(2);
  let p = sc.read();
  assert.equal(sc.results[0].current.round, 0); assert.equal(sc.results[0].rounds, 1);
  assert.deepEqual(p.round_index.map(x => [x.key, x.is_current, x.status, x.stage]), [['stage1-bootstrap:r1', true, 'RUNNING', 'IMPLEMENT_VERIFY']]);
  assert.equal(p.round_index[0].evidence.fail, 1); assert.equal(p.round_index[0].proposals, 1);
  assert.equal(p.current.round, 0); assert.equal(p.current.champion.id, 'unbuilt'); assert.equal(p.current.native_baseline, null);
  assert.match(p.current.next_action, /^BOOTSTRAP round 0/);
  assert.match(sc.md(), /Now: stage1 round 0\/5, RUNNING\/IMPLEMENT_VERIFY; champion unbuilt@unbuilt/);
  assert.match(sc.md(), /\| stage1-bootstrap \| 1 \(current\) \| RUNNING \| IMPLEMENT_VERIFY \| Model A \|/);
  const full = progressScenario(6);
  assert.equal(full.results[6].current.round, 1); assert.equal(full.results[6].rounds, 3, 'one record per bootstrap attempt plus round 1');
  assert.doesNotThrow(() => full.sync(T0 + 8));
  p = full.read();
  assert.deepEqual(p.round_index.map(x => [x.key, x.is_current]), [['stage1-bootstrap:r1', false], ['stage1-bootstrap:r2', false], ['stage1:r1', true]]);
  const a1 = p.rounds.find(x => x.phase === 'stage1-bootstrap' && x.round === 1), a2 = p.rounds.find(x => x.phase === 'stage1-bootstrap' && x.round === 2);
  assert.deepEqual(Object.keys(a1.optimizer_runs), ['opt-a']); assert.deepEqual(Object.keys(a2.optimizer_runs), ['opt-b']);
  assert.equal(a1.evidence['functional-v0'].correctness, 'FAIL'); assert.equal(a2.evidence['functional-v0'].correctness, 'PASS');
  assert.ok(a1.events.some(e => e.subject === 'evidence:functional-v0' && /^FAIL\//.test(e.to)), 'the failed attempt left an evidence event');
  assert.ok(a2.events.some(e => e.subject === 'evidence:functional-v0' && /^PASS\//.test(e.to)), 'the successful attempt left an evidence event');
  const md = full.md();
  assert.match(md, /\| stage1-bootstrap \| 1 \| SETTLED-FAILED \|/); assert.match(md, /\| stage1-bootstrap \| 2 \| SETTLED \|/);
  assert.match(md, /\| stage1 \| 1 \(current\) \| RUNNING \| PROFILE \|/);
  assert.match(md, /\| stage1-bootstrap \| 1 \| SETTLED-FAILED \|| IMPLEMENT_VERIFY \| Model A \|/); assert.match(md, /\| stage1-bootstrap \| 2 \| SETTLED \|| IMPLEMENT_VERIFY \| Model B \|/);
  assert.match(md, /champion functional-v0@f00d001/);
  assert.equal(readdirSync(progressPaths(full.dir, ROOT).rounds).length, 3);
});

test('progress: a settled round-0 record names the established functional kernel as champion_after', () => {
  const r0 = progressScenario(6).read().rounds.find(x => x.phase === 'stage1-bootstrap' && x.round === 2);
  assert.deepEqual(r0.settlement.champion_after, FUNC, 'history records the champion AFTER the decision');
  assert.equal(r0.settlement.champion_changed, true);
});

test('progress: a failed bootstrap attempt is shown as baseline-failed, not as a champion decision', () => {
  const sc = progressScenario(3);
  const row = /\| stage1-bootstrap \| 1 [^\n]*/.exec(sc.md())?.[0];
  assert.ok(row, 'round 0 row present');
  assert.match(row, /baseline-failed/, `rendered as "${row}"`);
});

test('progress: while a retry runs, round 0 is shown RUNNING with the live attempt\'s evidence', () => {
  const sc = progressScenario(5);
  const r0 = sc.read().round_index.find(x => x.key === 'stage1-bootstrap:r2');
  assert.equal(r0.is_current, true);
  assert.deepEqual({ status: r0.status, pass: r0.evidence.pass }, { status: 'RUNNING', pass: 1 },
    'the live attempt 2 is its own record with its own status and evidence');
});

test('progress: re-syncing an unchanged state with repeated round-0 history entries is idempotent', () => {
  const sc = progressScenario(6);
  const again = sc.sync(T0 + 9);
  const third = sc.sync(T0 + 10);
  assert.deepEqual({ added: again.events_added, changed: again.changed_rounds }, { added: 0, changed: [] },
    'two history entries for the same round key overwrite each other on every sync, re-appending events');
  assert.equal(third.events_added, 0);
});
