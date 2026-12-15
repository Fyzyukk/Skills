// CPU-only tests for the fixed-round, wiki-grounded optimization loop (round-loop.mjs).
// Synthetic temp wiki corpus + artifact files only: no GPU, no git, no network.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  readSkill, recordSkill, skillNeeds, skillRequirements, skillsAllowedFor,  enforceWallCap, initLoop, loadLoop, loopPath, nextAction, receiptNeeds, recordAnalysis, recordEvidence,
  recordProfile, recordWiki, registerVerifier, renderLoop, retrieveWiki, roundDenial, saveLoop, settleLoop, stopLoop,
  validateMeasurementProtocol, PERFTEST_HARNESS, HUMAN_POLICY, isQuestionTool, appendDecision, countDecisions, decisionsPath,
} from './round-loop.mjs';
import { optimizerHandoff } from './optimizer-rotation.mjs';
import { verifierBrief } from './loop-automation.mjs';
import { validEstimate, withFair } from './estimate-fixtures.mjs';

const ROOT = 'root-session';
const WORKER = 'worker-1';
const WORKER2 = 'worker-2';
const VERIFIER = 'verifier-1';
const T0 = 1_700_000_000_000;
const sha = s => createHash('sha256').update(s).digest('hex');

// ---------------------------------------------------------------- fixtures
const FIX = mkdtempSync(join(tmpdir(), 'mi-round-loop-'));
after(() => rmSync(FIX, { recursive: true, force: true }));
const WIKI = join(FIX, 'kernel-wiki');

function writeFile(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
  return path;
}
function page(root, arch, id, meta, body) {
  return writeFile(join(root, 'wiki', arch, `${id}.md`),
    `---\n${JSON.stringify({ id, arch, ...meta })}\n---\n${body}\n`);
}
page(WIKI, 'mi350', 'mi350-lds-bank-conflicts',
  { title: 'LDS bank conflicts on gfx950', type: 'hardware', confidence: 'measured', tags: ['lds', 'bank'] },
  'gfx950 LDS: synthetic hardware fact. Qualifier: only for ds_read_b128 with stride 64; unknown otherwise.');
page(WIKI, 'mi350', 'mi350-mfma-tiling-recipe',
  { title: 'MFMA tiling recipe', type: 'optimization', confidence: 'documented', tags: ['mfma', 'tiling', 'recipe'] },
  'Synthetic optimization recipe for gfx950 MFMA tiles.');
page(WIKI, 'mi350', 'mi350-timing-protocol',
  { title: 'Kernel timing protocol', type: 'measurement', confidence: 'documented', tags: ['timing', 'measurement'] },
  'Synthetic measurement protocol: warmup, serialize, report median.');
page(WIKI, 'mi400', 'mi400-tdm-lds-staging',
  { title: 'TDM LDS staging on gfx1250', type: 'hardware', confidence: 'measured', tags: ['lds', 'tdm', 'mfma'] },
  'mi400-only synthetic page: lds tdm mfma tiling.');
page(WIKI, 'common', 'common-roofline',
  { title: 'Roofline basics', type: 'concept', confidence: 'documented', tags: ['roofline', 'lds'] },
  'Generic roofline concept; not a hardware fact for any architecture.');
writeFile(join(WIKI, 'data', 'mi350_bottleneck_pmc.json'), JSON.stringify({
  evidence_status: 'synthetic-test',
  bottlenecks: [{ id: 'lds_bank_conflict', aliases: ['LDS-CONFLICT'], counters: ['SQ_LDS_BANK_CONFLICT'] }],
}));

const ART = join(FIX, 'work');
writeFile(join(ART, 'artifacts', 'profile-native.json'), '{"kind":"profile","kernel":"native"}');
writeFile(join(ART, 'artifacts', 'profile-unavailable.md'), 'profiler unavailable; bounded controlled experiment');
writeFile(join(ART, 'artifacts', 'cand-profile.json'), '{"kind":"profile","kernel":"candidate"}');
const evidenceFile = id => writeFile(join(ART, 'artifacts', `evidence-${id}.json`), JSON.stringify({ candidate: id }));

const NATIVE = { id: 'native', commit: 'c0ffee0', code_object_sha256: sha('native-co') };
const cand = id => ({ id, commit: `commit-${id}`, code_object_sha256: sha(`co-${id}`) });

function config(over = {}) {
  return {
    objective: 'gemm bf16 meets per-bucket latency targets on gfx950',
    target_gfx: 'gfx950', spec_revision: 'spec@r1', golden_revision: 'golden@r1',
    functional_kernel: NATIVE,
    targets: [{ bucket: 'm128', baseline_ns: 1000, max_ns: 600 }, { bucket: 'm4096', baseline_ns: 20000, max_ns: 12000 }],
    max_rounds: 5, max_wall_seconds: 3600, ...over,
  };
}
const fresh = over => initLoop(config(over), ROOT, { approved_by: 'human', revisions: 'spec@r1,golden@r1' }, T0);

// Real retrieval through the pinned arch, then a recorded receipt.
function lookup(state, actor, purpose, args) {
  const answer = retrieveWiki(WIKI, args, state.wiki_arch);
  recordWiki(state, actor, purpose, answer, T0);
  return answer;
}
const getPage = (state, actor, purpose, id) => lookup(state, actor, purpose, { mode: 'get_page', page_id: id });
const searchRef = (state, actor, query = 'mfma tiling recipe') => lookup(state, actor, 'reference', { mode: 'search', query });
function rootReceipts(state, actor = ROOT) {
  getPage(state, actor, 'analysis', 'mi350-lds-bank-conflicts');
  searchRef(state, actor);
}
const proposal = (id, wiki_ids = ['mi350-lds-bank-conflicts']) => ({
  id, mechanism: 'pad LDS rows to remove bank conflicts', expected_effect: 'lower LDS stall cycles',
  falsifier: 'SQ_LDS_BANK_CONFLICT unchanged', wiki_ids, estimate: validEstimate(),
});
function profile(state) {
  recordProfile(state, { kernel: state.champion, status: 'observed', path: 'artifacts/profile-native.json' }, ART);
}
function extraDirections(state) {
  const absent = state.profile?.status !== 'observed';
  return ['cross-item-overlap', 'operand-reuse'].map((family, i) => ({
    id: `extra-${i}`, mechanism_family: family,
    mechanism: i ? 'reuse operands across the current inner loop' : 'overlap writeback with next item loading',
    profile_observation: absent ? 'Profile unavailable: this mechanism needs a scoped capture' : 'Synthetic profile observation from the test fixture',
    expected_effect: 'lower uncovered latency', falsifier: 'the intended trace/time signal does not move',
    resource_tradeoff: 'may increase live registers or buffers', difference_from_wiki: 'not the selected wiki LDS-padding mechanism',
    wiki_ids: ['mi350-lds-bank-conflicts'], status: absent ? 'needs-diagnosis' : 'proposed',
    ...(absent ? { diagnostic_next: 'obtain an authorized narrow trace' } : {}),
  }));
}
function toImplement(state, ids, extra = {}) {
  profile(state);
  rootReceipts(state);
  recordAnalysis(state, ROOT, { profile_directions: extraDirections(state), summary: 'LDS-bound per profile', proposals: ids.map(id => proposal(id)), ...extra });
}
function verifierReady(state, actor = VERIFIER) {
  registerVerifier(state, actor);
  getPage(state, actor, 'measurement', 'mi350-timing-protocol');
}
function evidence(state, id, latency, over = {}) {
  return withFair({
    round: state.round, spec_revision: state.spec_revision, golden_revision: state.golden_revision,
    kernel: cand(id), correctness: 'PASS', measurement: 'VALID', mechanism: 'confirmed',
    latency_ns: latency, profile_path: 'artifacts/cand-profile.json', evidence_path: evidenceFile(id), ...over,
  });
}
// One complete round with the given candidate latencies; returns the settle result.
function runRound(state, candidates, now = T0 + 1000) {
  toImplement(state, Object.keys(candidates));
  verifierReady(state);
  for (const [id, latency] of Object.entries(candidates)) recordEvidence(state, VERIFIER, evidence(state, id, latency), ART);
  return settleLoop(state, now);
}
const SLOWER = { m128: 1100, m4096: 21000 };
const BETTER_UNMET = { m128: 900, m4096: 18000 };
const MEETS_ALL = { m128: 500, m4096: 11000 };

// ---------------------------------------------------------------- init
test('initLoop pins arch, objective, native oracle and per-bucket targets', () => {
  const s = fresh();
  assert.equal(s.target_gfx, 'gfx950');
  assert.equal(s.wiki_arch, 'mi350');
  assert.equal(initLoop(config({ target_gfx: 'gfx1250' }), ROOT, null, T0).wiki_arch, 'mi400');
  assert.deepEqual(s.native_baseline, NATIVE);
  assert.deepEqual(s.champion, NATIVE);
  assert.deepEqual(s.champion_ns, { m128: 1000, m4096: 20000 });
  assert.equal(s.round, 1);
  assert.equal(s.stage, 'PROFILE');
  assert.equal(s.status, 'RUNNING');
  assert.equal(s.started_at, T0);
  assert.deepEqual(s.targets.map(t => t.weight), [1, 1]);

  assert.throws(() => fresh({ target_gfx: 'gfx1100' }), /Unsupported target_gfx gfx1100/);
  assert.throws(() => fresh({ targets: [] }), /targets must contain/);
  assert.throws(() => fresh({ targets: [{ bucket: 'a', baseline_ns: 1, max_ns: 1 }, { bucket: 'a', baseline_ns: 1, max_ns: 1 }] }), /Duplicate bucket a/);
  assert.throws(() => fresh({ targets: [{ bucket: 'a', baseline_ns: 0, max_ns: 1 }] }), /baseline_ns must be positive/);
  assert.throws(() => fresh({ max_rounds: 2.5 }), /max_rounds must be an integer/);
  assert.throws(() => fresh({ max_wall_seconds: 0 }), /max_wall_seconds must be positive/);
  assert.throws(() => fresh({ functional_kernel: { id: 'native', commit: 'c0' } }), /code_object_sha256 is required/);
  assert.throws(() => fresh({ spec_revision: ' ' }), /spec_revision is required/);
});

// ---------------------------------------------------------------- stage ordering
test('stages run in order PROFILE -> WIKI_ANALYSIS -> IMPLEMENT_VERIFY; out-of-order actions throw', () => {
  const s = fresh();
  rootReceipts(s);
  assert.throws(() => recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'x', proposals: [proposal('a')] }), /RUNNING\/PROFILE; next action is profile/);
  registerVerifier(s, VERIFIER);
  assert.throws(() => recordEvidence(s, VERIFIER, evidence(s, 'a', MEETS_ALL), ART), /RUNNING\/PROFILE/);
  assert.throws(() => settleLoop(s, T0), /RUNNING\/PROFILE/);

  assert.throws(() => recordProfile(s, { kernel: cand('other'), status: 'observed', path: 'artifacts/profile-native.json' }, ART), /does not match the current champion/);
  assert.throws(() => recordProfile(s, { kernel: NATIVE, status: 'guessed', path: 'artifacts/profile-native.json' }, ART), /observed or unavailable/);
  assert.throws(() => recordProfile(s, { kernel: NATIVE, status: 'unavailable', path: 'artifacts/profile-unavailable.md' }, ART), /profile\.fallback/);
  assert.throws(() => recordProfile(s, { kernel: NATIVE, status: 'observed', path: 'artifacts/missing.json' }, ART), /ENOENT/);
  assert.equal(s.stage, 'PROFILE');

  profile(s);
  assert.equal(s.stage, 'WIKI_ANALYSIS');
  assert.equal(s.profile.sha256, sha(readFileSync(join(ART, 'artifacts', 'profile-native.json'))));
  assert.equal(s.profile.path, join(ART, 'artifacts', 'profile-native.json'));
  assert.throws(() => profile(s), /RUNNING\/WIKI_ANALYSIS/);
  assert.throws(() => settleLoop(s, T0), /RUNNING\/WIKI_ANALYSIS/);

  // Analysis must consult the wiki after this profile, not reuse pre-profile planning.
  assert.throws(() => recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'LDS-bound', proposals: [proposal('a')] }), /wiki gate/);
  rootReceipts(s);
  recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'LDS-bound', proposals: [proposal('a')] });
  assert.equal(s.stage, 'IMPLEMENT_VERIFY');
  assert.throws(() => recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'again', proposals: [proposal('b')] }), /IMPLEMENT_VERIFY/);
  assert.throws(() => settleLoop(s, T0), /No independent evidence/);
});

test('an unavailable profile is accepted only with a documented fallback artifact', () => {
  const s = fresh();
  recordProfile(s, { kernel: NATIVE, status: 'unavailable', fallback: 'bounded A/B on LDS padding', path: 'artifacts/profile-unavailable.md' }, ART);
  assert.equal(s.profile.status, 'unavailable');
  assert.equal(s.profile.fallback, 'bounded A/B on LDS padding');
  assert.equal(s.stage, 'WIKI_ANALYSIS');
});

// ---------------------------------------------------------------- retrieval
test('retrieveWiki searches only the pinned arch plus common, never another arch', () => {
  const r = retrieveWiki(WIKI, { mode: 'search', query: 'lds tdm mfma tiling' }, 'mi350');
  const ids = r.results.map(x => x.id);
  assert.ok(ids.includes('mi350-lds-bank-conflicts'));
  assert.ok(ids.includes('mi350-mfma-tiling-recipe'));
  assert.ok(ids.includes('common-roofline'));
  assert.ok(!ids.includes('mi400-tdm-lds-staging'), 'mi400 page leaked into mi350 search');
  assert.equal(r.arch, 'mi350');
  assert.match(r.scope, /wiki\/mi350 and wiki\/common only/);
  for (const hit of r.results) assert.ok(['mi350', 'common'].includes(hit.arch));

  const limited = retrieveWiki(WIKI, { mode: 'search', query: 'lds mfma roofline timing', limit: 1 }, 'mi350');
  assert.equal(limited.results.length, 1);

  assert.throws(() => retrieveWiki(WIKI, { mode: 'search', query: 'lds', arch: 'mi400' }, 'mi350'), /Cross-architecture retrieval refused: pinned mi350, requested mi400/);
  assert.throws(() => retrieveWiki(WIKI, { mode: 'search', query: 'lds', arch: 'mi355' }), /exact wiki arch/);
  assert.throws(() => retrieveWiki(WIKI, { mode: 'search', query: 'lds', arch: 'common' }), /exact wiki arch/);
  assert.throws(() => retrieveWiki(WIKI, { mode: 'search' }, 'mi350'), /wiki\.query is required/);
  assert.throws(() => retrieveWiki(WIKI, { mode: 'grep', query: 'lds' }, 'mi350'), /search, get_page or bottleneck/);
});

test('get_page returns exact-arch page with hash and full qualifiers; wrong-arch page is rejected', () => {
  const p = retrieveWiki(WIKI, { mode: 'get_page', page_id: 'mi350-lds-bank-conflicts' }, 'mi350');
  const file = join(WIKI, 'wiki', 'mi350', 'mi350-lds-bank-conflicts.md');
  assert.equal(p.arch, 'mi350');
  assert.equal(p.sha256, sha(readFileSync(file)));
  assert.match(p.body, /Qualifier: only for ds_read_b128 with stride 64; unknown otherwise\./);

  assert.throws(() => retrieveWiki(WIKI, { mode: 'get_page', page_id: 'mi400-tdm-lds-staging' }, 'mi350'), /not in pinned mi350\/common; no receipt granted/);
  assert.throws(() => retrieveWiki(WIKI, { mode: 'get_page', page_id: 'mi400-tdm-lds-staging', arch: 'mi400' }, 'mi350'), /Cross-architecture retrieval refused/);
  // The same page is reachable when the run is actually pinned to mi400.
  assert.equal(retrieveWiki(WIKI, { mode: 'get_page', page_id: 'mi400-tdm-lds-staging' }, 'mi400').arch, 'mi400');
  // A common page keeps its own 'common' arch label (it is not relabelled as mi350).
  assert.equal(retrieveWiki(WIKI, { mode: 'get_page', page_id: 'common-roofline' }, 'mi350').arch, 'common');
});

test('bottleneck map is exact-arch; metadata/partition mismatch fails closed', () => {
  const b = retrieveWiki(WIKI, { mode: 'bottleneck', query: 'lds-conflict' }, 'mi350');
  assert.equal(b.results[0].id, 'lds_bank_conflict');
  assert.equal(b.evidence_status, 'synthetic-test');
  assert.equal(b.sha256, sha(readFileSync(join(WIKI, 'data', 'mi350_bottleneck_pmc.json'))));
  assert.throws(() => retrieveWiki(WIKI, { mode: 'bottleneck', query: 'valu_bound' }, 'mi350'), /No matching mi350 bottleneck valu_bound/);
  assert.throws(() => retrieveWiki(WIKI, { mode: 'bottleneck', query: 'lds_bank_conflict' }, 'mi300'), /No bottleneck map for this arch/);
  // mi400 maps to the mi450 file, which this corpus lacks: absent data is an error, not an empty answer.
  assert.throws(() => retrieveWiki(WIKI, { mode: 'bottleneck', query: 'lds_bank_conflict' }, 'mi400'), /ENOENT/);

  const bad = join(FIX, 'bad-wiki');
  writeFile(join(bad, 'wiki', 'mi350', 'mislabelled.md'), `---\n${JSON.stringify({ id: 'mislabelled', arch: 'mi400', title: 'x' })}\n---\nbody\n`);
  assert.throws(() => retrieveWiki(bad, { mode: 'search', query: 'x' }, 'mi350'), /Wiki metadata\/partition mismatch/);
});

// ---------------------------------------------------------------- receipts
test('a common page does not satisfy the hardware-page requirement; an exact-arch page does', () => {
  const s = fresh();
  getPage(s, ROOT, 'analysis', 'common-roofline');
  assert.equal(s.participants[ROOT].receipts[0].same_arch_page, false);
  assert.match(receiptNeeds(s, ROOT, 'root').join('\n'), /^analysis: get_page of mi350/m);
  getPage(s, ROOT, 'analysis', 'mi350-lds-bank-conflicts');
  assert.doesNotMatch(receiptNeeds(s, ROOT, 'root').join('\n'), /^analysis:/m);
  // Bottleneck map of the pinned arch also counts as hardware basis.
  const v = fresh();
  lookup(v, VERIFIER, 'measurement', { mode: 'bottleneck', query: 'lds_bank_conflict' });
  assert.deepEqual(receiptNeeds(v, VERIFIER, 'verifier'), []);
});

test('receipts are independent per actor and per purpose', () => {
  const s = fresh();
  rootReceipts(s, ROOT);
  assert.deepEqual(receiptNeeds(s, ROOT, 'root'), []);
  // Another actor gets nothing from the root's lookups.
  const w = receiptNeeds(s, WORKER, 'worker');
  assert.equal(w.length, 2);
  assert.match(w[0], /^implementation:/);
  assert.match(w[1], /^reference:/);
  assert.match(receiptNeeds(s, VERIFIER, 'verifier').join(), /^measurement:/);
  // The root's 'analysis' get_page does not satisfy an 'implementation' requirement even for the same actor.
  assert.match(receiptNeeds(s, ROOT, 'worker').join(), /^implementation:/);
  // Worker 2's lookups do not help worker 1.
  getPage(s, WORKER2, 'implementation', 'mi350-mfma-tiling-recipe');
  searchRef(s, WORKER2);
  assert.deepEqual(receiptNeeds(s, WORKER2, 'worker'), []);
  assert.equal(receiptNeeds(s, WORKER, 'worker').length, 2);
  // Verifier needs no reference search, only its own measurement page.
  getPage(s, VERIFIER, 'measurement', 'mi350-timing-protocol');
  assert.deepEqual(receiptNeeds(s, VERIFIER, 'verifier'), []);
  assert.throws(() => recordWiki(s, ROOT, 'guess', { mode: 'search', results: [] }), /purpose must be/);
});

test('receipts are per round: a stale participant entry is ignored and reset on the next lookup', () => {
  const s = fresh();
  rootReceipts(s);
  s.round = 2; // simulate the round having advanced without the participant table being cleared
  assert.equal(receiptNeeds(s, ROOT, 'root').length, 2);
  searchRef(s, ROOT);
  assert.equal(s.participants[ROOT].round, 2);
  assert.equal(s.participants[ROOT].receipts.length, 1, 'round-1 receipts must be dropped');
  assert.match(receiptNeeds(s, ROOT, 'root').join(), /^analysis:/);
});

test('a reference search with no hits is still recorded and satisfies the reference requirement', () => {
  const s = fresh();
  const none = searchRef(s, WORKER, 'qqzx nonexistent-recipe');
  assert.deepEqual(none.results, []);
  assert.match(none.scope, /no hits is not a global absence claim/);
  const receipt = s.participants[WORKER].receipts[0];
  assert.equal(receipt.purpose, 'reference');
  assert.equal(receipt.mode, 'search');
  assert.equal(receipt.query, 'qqzx nonexistent-recipe');
  assert.deepEqual(receipt.ids, []);
  assert.deepEqual(receiptNeeds(s, WORKER, 'worker').map(n => n.split(':')[0]), ['implementation']);
});

test('skill loading and arbitrary shell text do not count as wiki receipts', () => {
  const s = fresh();
  toImplement(s, ['a']);
  assert.equal(roundDenial(s, WORKER, 'worker', 'skill', { name: 'kernel-wiki' }, ART), undefined);
  const shellWiki = { command: 'python skills/kernel-wiki/scripts/query.py --arch mi350 get_page mi350-lds-bank-conflicts' };
  assert.equal(roundDenial(s, WORKER, 'worker', 'pwsh', shellWiki, ART), undefined);
  assert.equal(s.participants[WORKER], undefined, 'tool calls must not create receipts');
  // Hand-made answers that are not real get_page/search/bottleneck answers do not satisfy anything.
  recordWiki(s, WORKER, 'implementation', { mode: 'skill', arch: 'mi350', id: 'mi350-lds-bank-conflicts' }, T0);
  recordWiki(s, WORKER, 'reference', { mode: 'shell', arch: 'mi350', results: [{ id: 'mi350-mfma-tiling-recipe' }] }, T0);
  assert.equal(receiptNeeds(s, WORKER, 'worker').length, 2);
  // Hence code edits and build commands remain gated.
  assert.match(roundDenial(s, WORKER, 'worker', 'write', { file_path: 'src/kernel.hip' }, ART), /Round 1 gfx950\/mi350 wiki gate: implementation:/);
  assert.match(roundDenial(s, WORKER, 'worker', 'pwsh', { command: 'hipcc -O3 --offload-arch=gfx950 kernel.hip' }, ART), /wiki gate/);
  assert.equal(roundDenial(s, WORKER, 'worker', 'pwsh', { command: 'Get-ChildItem src' }, ART), undefined);
});

// ---------------------------------------------------------------- analysis
test('analysis requires the root to have retrieved every cited wiki id itself, this round', () => {
  const s = fresh();
  profile(s);
  assert.throws(() => recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'x', proposals: [proposal('a')] }), /Round 1 wiki gate: analysis:.*reference:/);
  // Lookups done by a worker do not let the root analyze.
  rootReceipts(s, WORKER);
  assert.throws(() => recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'x', proposals: [proposal('a')] }), /wiki gate/);
  rootReceipts(s, ROOT);
  getPage(s, WORKER, 'implementation', 'mi350-timing-protocol');
  const cites = /Every proposal must cite actual current-round wiki retrieval ids/;
  assert.throws(() => recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'x', proposals: [proposal('a', ['mi350-invented-page'])] }), cites);
  assert.throws(() => recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'x', proposals: [proposal('a', ['mi350-timing-protocol'])] }), cites, 'id retrieved only by another actor');
  assert.throws(() => recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'x', proposals: [proposal('a', ['mi400-tdm-lds-staging'])] }), cites);
  assert.throws(() => recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'x', proposals: [proposal('a', [])] }), cites);
  assert.throws(() => recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'x', proposals: [] }), /must contain implementable directions/);
  assert.throws(() => recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: '', proposals: [proposal('a')] }), /analysis\.summary is required/);
  assert.throws(() => recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'x', proposals: [{ ...proposal('a'), falsifier: '' }] }), /proposal\.falsifier is required/);
  assert.throws(() => recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'x', proposals: [proposal('a'), proposal('a')] }), /Duplicate proposal id/);
  assert.equal(s.stage, 'WIKI_ANALYSIS');
  // Ids from search hits (including common) are actual retrieval ids and may be cited.
  searchRef(s, ROOT, 'roofline');
  recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'x', proposals: [proposal('a', ['mi350-lds-bank-conflicts', 'mi350-mfma-tiling-recipe', 'common-roofline'])] });
  assert.equal(s.stage, 'IMPLEMENT_VERIFY');
  assert.equal(s.analysis.external_gap, null);
});

// ---------------------------------------------------------------- evidence
test('recordEvidence accepts only a registered verifier with its own measurement receipt', () => {
  const s = fresh();
  toImplement(s, ['a']);
  assert.throws(() => recordEvidence(s, WORKER, evidence(s, 'a', MEETS_ALL), ART), /registered independent verifier/);
  assert.throws(() => recordEvidence(s, ROOT, evidence(s, 'a', MEETS_ALL), ART), /registered independent verifier/);
  registerVerifier(s, VERIFIER);
  registerVerifier(s, VERIFIER);
  assert.deepEqual(s.verifier_ids, [VERIFIER]);
  assert.throws(() => recordEvidence(s, VERIFIER, evidence(s, 'a', MEETS_ALL), ART), /Verifier wiki gate: measurement:/);
  // The root's analysis receipt is not the verifier's measurement receipt.
  getPage(s, VERIFIER, 'analysis', 'mi350-timing-protocol');
  assert.throws(() => recordEvidence(s, VERIFIER, evidence(s, 'a', MEETS_ALL), ART), /Verifier wiki gate/);
  getPage(s, VERIFIER, 'measurement', 'mi350-timing-protocol');
  recordEvidence(s, VERIFIER, evidence(s, 'a', MEETS_ALL), ART);
  const e = s.evidence.a;
  assert.equal(e.actor_id, VERIFIER);
  assert.equal(e.round, 1);
  assert.deepEqual(e.latency_ns, MEETS_ALL);
  assert.equal(e.proof.sha256, sha(readFileSync(join(ART, 'artifacts', 'evidence-a.json'))));
  assert.equal(e.profile.sha256, sha(readFileSync(join(ART, 'artifacts', 'cand-profile.json'))));
});

test('recordEvidence rejects stale round/spec/golden, unproposed candidates and invalid verdicts', () => {
  const s = fresh();
  toImplement(s, ['a']);
  verifierReady(s);
  const reject = (over, re) => assert.throws(() => recordEvidence(s, VERIFIER, evidence(s, 'a', MEETS_ALL, over), ART), re);
  reject({ round: 0 }, /Stale evidence round\/spec\/golden/);
  reject({ round: 2 }, /Stale evidence/);
  reject({ spec_revision: 'spec@r0' }, /Stale evidence/);
  reject({ golden_revision: 'golden@r0' }, /Stale evidence/);
  reject({ kernel: cand('never-proposed') }, /was not proposed in this round/);
  reject({ kernel: { id: 'a', commit: 'x' } }, /code_object_sha256 is required/);
  reject({ correctness: 'MAYBE' }, /correctness must be/);
  reject({ measurement: 'GOOD' }, /measurement must be/);
  reject({ mechanism: 'plausible' }, /mechanism must be/);
  reject({ correctness: 'FAIL' }, /No ranking timings from failed correctness/);
  reject({ correctness: 'INCONCLUSIVE' }, /No ranking timings from failed correctness/);
  reject({ latency_ns: { m128: 500 } }, /latency_ns\.m4096 must be positive/);
  reject({ latency_ns: { m128: 0, m4096: 11000 } }, /latency_ns\.m128 must be positive/);
  reject({ profile_path: undefined }, /needs a profile artifact/);
  reject({ evidence_path: join(ART, 'artifacts', 'nope.json') }, /ENOENT/);
  assert.deepEqual(s.evidence, {});

  // FAIL with no timing is a legitimate record and carries no latency.
  recordEvidence(s, VERIFIER, evidence(s, 'a', MEETS_ALL, { correctness: 'FAIL', measurement: 'NOT_RUN', mechanism: 'inconclusive', profile_path: undefined }), ART);
  assert.deepEqual(s.evidence.a.latency_ns, {});
  assert.equal(s.evidence.a.profile, null);
});

// ---------------------------------------------------------------- settle
test('no gain settles automatically into the next PROFILE and resets per-round receipts', () => {
  const s = fresh();
  const r = runRound(s, { slow: SLOWER });
  assert.equal(r.status, 'RUNNING');
  assert.equal(r.round, 2);
  assert.match(r.next_action, /^profile the current champion/);
  assert.equal(r.architecture_review_due, false);
  assert.equal(s.stage, 'PROFILE');
  assert.deepEqual(s.champion, NATIVE);
  assert.deepEqual(s.champion_ns, { m128: 1000, m4096: 20000 });
  assert.equal(s.no_gain_rounds, 1);
  assert.deepEqual(s.participants, {});
  assert.deepEqual(s.evidence, {});
  assert.equal(s.analysis, null);
  assert.equal(s.profile, null);
  assert.equal(s.history.length, 1);
  assert.equal(s.history[0].round, 1);
  assert.equal(s.history[0].met, false);
  assert.equal(s.history[0].evidence[0].kernel.id, 'slow');
  // Everyone must retrieve again; the verifier stays registered but needs a new measurement receipt.
  assert.equal(receiptNeeds(s, ROOT, 'root').length, 2);
  assert.deepEqual(s.verifier_ids, [VERIFIER]);
  assert.equal(receiptNeeds(s, VERIFIER, 'verifier').length, 1);
  profile(s);
  assert.equal(s.stage, 'WIKI_ANALYSIS');
});

test('a winning valid candidate becomes champion; unmet targets continue; native oracle is preserved', () => {
  const s = fresh();
  const r = runRound(s, { better: BETTER_UNMET, slow: SLOWER });
  assert.equal(r.status, 'RUNNING');
  assert.equal(r.round, 2);
  assert.deepEqual(r.champion, cand('better'));
  assert.deepEqual(s.champion, cand('better'));
  assert.deepEqual(s.champion_ns, BETTER_UNMET);
  assert.equal(s.no_gain_rounds, 0);
  assert.deepEqual(s.native_baseline, NATIVE);
  assert.deepEqual(s.targets.map(t => t.baseline_ns), [1000, 20000]);
  assert.match(renderLoop(s, ROOT), /champion=better@commit-better; native baseline=native/);
  // The next profile must be of the new champion, not the native kernel.
  assert.throws(() => recordProfile(s, { kernel: NATIVE, status: 'observed', path: 'artifacts/profile-native.json' }, ART), /does not match the current champion/);
  recordProfile(s, { kernel: cand('better'), status: 'observed', path: 'artifacts/cand-profile.json' }, ART);
  assert.deepEqual(s.profile.kernel, cand('better'));
});

test('a candidate faster in score but slower in any bucket does not replace the champion', () => {
  const s = fresh();
  const r = runRound(s, { mixed: { m128: 300, m4096: 20500 } });
  assert.deepEqual(r.champion, NATIVE);
  assert.equal(s.no_gain_rounds, 1);
});

test('min_improvement_fraction: a sub-threshold gain is not adopted and counts toward plateau', () => {
  const s = fresh({ min_improvement_fraction: 0.05 });
  runRound(s, { tiny: { m128: 990, m4096: 19800 } });
  assert.deepEqual(s.champion, NATIVE);
  assert.equal(s.no_gain_rounds, 1);
});

test('rounds with no valid measurement (FAIL / INVALID) do not establish a plateau', () => {
  const s = fresh({ architecture_review_after: 1 });
  toImplement(s, ['broken', 'noisy']);
  verifierReady(s);
  recordEvidence(s, VERIFIER, evidence(s, 'broken', MEETS_ALL, { correctness: 'FAIL', measurement: 'NOT_RUN', mechanism: 'refuted' }), ART);
  recordEvidence(s, VERIFIER, evidence(s, 'noisy', MEETS_ALL, { measurement: 'INVALID', mechanism: 'inconclusive' }), ART);
  const r = settleLoop(s, T0 + 1000);
  assert.equal(r.status, 'RUNNING');
  assert.equal(s.no_gain_rounds, 0);
  assert.equal(r.architecture_review_due, false);
  assert.deepEqual(s.champion, NATIVE);
});

test('plateau requires a structure review inside the round; it neither stops nor asks', () => {
  const s = fresh({ architecture_review_after: 2 });
  assert.equal(runRound(s, { s1: SLOWER }).architecture_review_due, false);
  const r = runRound(s, { s2: SLOWER });
  assert.equal(r.architecture_review_due, true);
  assert.equal(r.status, 'RUNNING');
  assert.equal(s.stage, 'PROFILE');
  assert.equal(s.round, 3);
  assert.match(renderLoop(s, ROOT), /STRUCTURE REVIEW DUE inside this round/);
  assert.match(roundDenial(s, ROOT, 'root', 'ask_user_question', { questions: [] }, ART), /no routine human questions/);
  profile(s);
  rootReceipts(s);
  assert.throws(() => recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'x', proposals: [proposal('s3')] }), /Plateau: include a structure_review/);
  recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'x', proposals: [proposal('s3')], structure_review: 'split K loop across two kernels; recompute scales' });
  assert.equal(s.stage, 'IMPLEMENT_VERIFY');
  assert.equal(s.analysis.structure_review, 'split K loop across two kernels; recompute scales');
});

test('MET only when every target bucket is within its max', () => {
  const partial = fresh();
  const r1 = runRound(partial, { half: { m128: 500, m4096: 15000 } });
  assert.equal(r1.status, 'RUNNING');
  assert.equal(partial.history[0].met, false);
  assert.deepEqual(partial.champion, cand('half'));

  const edge = fresh();
  const r2 = runRound(edge, { exact: { m128: 600, m4096: 12000 } });
  assert.equal(r2.status, 'MET', 'max_ns is inclusive');

  const s = fresh();
  const r = runRound(s, { good: MEETS_ALL, slow: SLOWER });
  assert.equal(r.status, 'MET');
  assert.equal(s.stage, 'REVIEW');
  assert.equal(r.round, 1);
  assert.match(r.next_action, /MET is not acceptance/);
  assert.deepEqual(s.champion, cand('good'));
  assert.equal(s.history[0].met, true);
  assert.throws(() => profile(s), /Fixed loop is MET\/REVIEW/);
  assert.equal(roundDenial(s, ROOT, 'root', 'update_goal', { action: 'complete' }, ART), undefined);
});

test('weights steer the winner among valid candidates', () => {
  const s = fresh({ targets: [{ bucket: 'm128', baseline_ns: 1000, max_ns: 100, weight: 10 }, { bucket: 'm4096', baseline_ns: 20000, max_ns: 100 }] });
  runRound(s, { smallFast: { m128: 500, m4096: 19000 }, largeFast: { m128: 950, m4096: 10000 } });
  assert.deepEqual(s.champion, cand('smallFast'));
});

test('round cap stops with BUDGET_EXHAUSTED and no further stage actions', () => {
  const s = fresh({ max_rounds: 2 });
  assert.equal(runRound(s, { a: SLOWER }).status, 'RUNNING');
  const r = runRound(s, { b: BETTER_UNMET });
  assert.equal(r.status, 'BUDGET_EXHAUSTED');
  assert.equal(r.round, 2);
  assert.equal(s.stage, 'STOP');
  assert.match(r.next_action, /report the exact stop condition/);
  assert.deepEqual(s.champion, cand('b'), 'improvement in the last round is still kept');
  assert.throws(() => profile(s), /BUDGET_EXHAUSTED\/STOP/);
});

test('wall cap: settle past the wall budget stops; enforceWallCap trips exactly at the boundary', () => {
  const s = fresh({ max_wall_seconds: 60 });
  const r = runRound(s, { a: SLOWER }, T0 + 60_000);
  assert.equal(r.status, 'BUDGET_EXHAUSTED');
  assert.equal(r.round, 1);

  const w = fresh({ max_wall_seconds: 60 });
  const rev = w.revision;
  assert.equal(enforceWallCap(w, T0 + 59_999), false);
  assert.equal(w.status, 'RUNNING');
  assert.equal(w.revision, rev);
  assert.equal(enforceWallCap(w, T0 + 60_000), true);
  assert.equal(w.status, 'BUDGET_EXHAUSTED');
  assert.equal(w.stage, 'STOP');
  assert.equal(w.revision, rev + 1);
  assert.equal(enforceWallCap(w, T0 + 120_000), false, 'already stopped');
  assert.equal(enforceWallCap(undefined, T0), false);
});

// ---------------------------------------------------------------- persistence
test('saveLoop/loadLoop round-trip; missing is undefined; corrupt or foreign state throws', () => {
  const dir = mkdtempSync(join(FIX, 'state-'));
  assert.equal(loadLoop(dir, ROOT), undefined);
  const s = fresh();
  profile(s);
  rootReceipts(s);
  saveLoop(dir, s);
  const file = loopPath(dir, ROOT);
  assert.equal(file, join(dir, 'records', 'single-loop', ROOT, 'state.json'));
  assert.equal(existsSync(`${file}.tmp`), false);
  assert.deepEqual(loadLoop(dir, ROOT), JSON.parse(JSON.stringify(s)));
  assert.equal(loopPath(dir, 'a/b:c..d'), join(dir, 'records', 'single-loop', 'a_b_c__d', 'state.json'));

  writeFileSync(file, '{"version":1,', 'utf8');
  assert.throws(() => loadLoop(dir, ROOT), SyntaxError);
  writeFileSync(file, JSON.stringify({ ...s, version: 2 }), 'utf8');
  assert.throws(() => loadLoop(dir, ROOT), /Invalid fixed-loop state; reconcile it, never silently reset/);
  writeFileSync(file, JSON.stringify({ ...s, root_id: 'someone-else' }), 'utf8');
  assert.throws(() => loadLoop(dir, ROOT), /Invalid fixed-loop state/);
  writeFileSync(file, JSON.stringify({ ...s, targets: null }), 'utf8');
  assert.throws(() => loadLoop(dir, ROOT), /Invalid fixed-loop state/);
});

// ---------------------------------------------------------------- denial policy
test('while active: routine questions, goal completion and goal replacement are denied', () => {
  const s = fresh();
  assert.match(roundDenial(s, ROOT, 'root', 'ask_user_question', { questions: [{ id: 'q', question: 'which direction?' }] }, ART),
    /no routine human questions.*Continue profile the current champion/);
  assert.match(roundDenial(s, ROOT, 'root', 'update_goal', { action: 'complete' }, ART), /targets are not MET/);
  assert.equal(roundDenial(s, ROOT, 'root', 'update_goal', { action: 'pause' }, ART), undefined);
  assert.match(roundDenial(s, ROOT, 'root', 'create_goal', { objective: 'investigate reference repo' }, ART), /must equal the pinned loop objective/);
  assert.equal(roundDenial(s, ROOT, 'root', 'create_goal', { objective: s.objective }, ART), undefined);
  assert.equal(roundDenial(undefined, ROOT, 'root', 'ask_user_question', {}, ART), undefined, 'no loop, no policy');
});

test('a stopped loop permits safety questions; stop requires a genuine reason and detail', () => {
  const s = fresh();
  assert.throws(() => stopLoop(s, 'no_gain', 'three flat rounds'), /no-gain or a difficult reference is not a reason/);
  assert.throws(() => stopLoop(s, 'safety', ''), /concrete stop detail is required/);
  assert.equal(s.status, 'RUNNING');
  stopLoop(s, 'safety', 'another tenant holds the GPU lock; clocks would change');
  assert.equal(s.status, 'PAUSED');
  assert.equal(s.stage, 'STOP');
  assert.deepEqual(s.stop, { reason: 'safety', detail: 'another tenant holds the GPU lock; clocks would change' });
  assert.equal(roundDenial(s, ROOT, 'root', 'ask_user_question', { questions: [{ id: 'q', question: 'may I wait?' }] }, ART), undefined);
  const b = fresh();
  stopLoop(b, 'budget', 'cluster quota exhausted');
  assert.equal(b.status, 'BUDGET_EXHAUSTED');
});

test('HUMAN_POLICY: compact checkpoint text reaches the denial, root context and every round brief', () => {
  assert.ok(HUMAN_POLICY.length <= 1300, `policy is ${HUMAN_POLICY.length} chars`);
  for (const needle of ['G0/G1', 'measurement protocol', 'permission|safety|budget|human_pause', 'bootstrap-baseline-failed', 'approved model unavailable',
    'G5', 'corpus admission', 'Stage2/Phase-2', 'G7', 'push/PR/publish', "other tenants' jobs", 'credentials', 'reboots', 'new machines',
    '`decision`', 'worst-target bucket', 'cheapest falsifier', 'worker split', 'test order', 'model fallback within the confirmed table',
    'most conservative reading', 'is a violation', 'never end a turn with a question', '`next` says done/stopped', '`stop` with concrete detail',
    'Optimizer decides direction', 'root decides process']) assert.ok(HUMAN_POLICY.includes(needle), `policy misses ${needle}`);
  const s = fresh();
  for (const tool of ['ask_user_question', 'AskUserQuestion']) {
    const reason = roundDenial(s, ROOT, 'root', tool, { questions: [{ id: 'q', question: 'which direction?' }] }, ART);
    assert.match(reason, /^Fixed loop: no routine human questions.*Continue profile the current champion/, tool);
    assert.ok(reason.includes(HUMAN_POLICY), `${tool}: denial carries the policy`);
    assert.match(reason, /mi_loop decision .*loop-cli: decision --topic T --chosen C/);
    assert.ok(!reason.includes('\n'), 'one line, so the leading-phrase regexes keep matching');
  }
  assert.equal(isQuestionTool('AskUserQuestion'), true); assert.equal(isQuestionTool('ask_user_question'), true); assert.equal(isQuestionTool('write'), false);
  assert.ok(renderLoop(s, ROOT, 'root').includes(HUMAN_POLICY), 'root context');
  assert.ok(!renderLoop(s, WORKER, 'worker').includes(HUMAN_POLICY), 'workers get it through their optimizer, not every turn');
  const opt = optimizerHandoff(s, 'C:/task');
  assert.ok(opt.includes(HUMAN_POLICY)); assert.match(opt, /You are the optimizer: choose the direction\/proposals/);
  const boot = fresh({ functional_kernel: undefined, bootstrap: true });
  const bootText = optimizerHandoff(boot, 'C:/task');
  assert.match(bootText.split('\n')[0], /^ROUND_OPTIMIZER \(BOOTSTRAP round 0/); assert.ok(bootText.includes(HUMAN_POLICY));
  const ver = verifierBrief(s, [], 'C:/task');
  assert.ok(ver.includes(HUMAN_POLICY)); assert.match(ver, /You are the verifier: decide measurement details .* and ask nothing/);
});

test('appendDecision writes one JSON line per decision beside state.json; topic and chosen are required', () => {
  const dir = mkdtempSync(join(FIX, 'decisions-'));
  const s = fresh();
  assert.equal(countDecisions(dir, ROOT), 0);
  const a = appendDecision(dir, s, 'opt-1', 'optimizer', { topic: 'direction', chosen: 'lds-padding', options: 'lds-padding| split-k |', why: 'worst bucket m128' }, T0);
  assert.equal(a.count, 1); assert.equal(a.file, decisionsPath(dir, ROOT)); assert.equal(dirname(a.file), dirname(loopPath(dir, ROOT)));
  assert.deepEqual(a.logged, { actor: 'opt-1', role: 'optimizer', round: 1, phase: 'stage1', ts: new Date(T0).toISOString(), topic: 'direction', options: ['lds-padding', 'split-k'], chosen: 'lds-padding', why: 'worst bucket m128' });
  assert.equal(appendDecision(dir, s, ROOT, 'root', { topic: 'retry', chosen: 'next model', options: ['a', 'b'] }).count, 2);
  assert.throws(() => appendDecision(dir, s, ROOT, 'root', { topic: 'x' }), /decision.chosen is required/);
  assert.throws(() => appendDecision(dir, s, ROOT, 'root', { chosen: 'x' }), /decision.topic is required/);
  const lines = readFileSync(decisionsPath(dir, ROOT), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(lines.map(l => l.topic), ['direction', 'retry']); assert.equal(lines[1].why, '');
  assert.equal(existsSync(loopPath(dir, ROOT)), false, 'the decision log never writes the loop state');
});

test('external search needs the actor\'s own receipts AND a documented same-arch wiki gap', () => {
  const s = fresh();
  const web = { queries: ['lds padding gemm amd'] };
  profile(s);
  assert.match(roundDenial(s, ROOT, 'root', 'web_search', web, ART), /wiki gate: analysis:/);
  rootReceipts(s);
  assert.match(roundDenial(s, ROOT, 'root', 'web_search', web, ART), /External search is not the default optimization path/);
  assert.match(roundDenial(s, ROOT, 'root', 'mcp__commons_remote__conduct_research', { query: 'x' }, ART), /External search is not the default/);

  const g = fresh();
  toImplement(g, ['a']);
  assert.match(roundDenial(g, ROOT, 'root', 'web_fetch', { url: 'https://example.invalid' }, ART), /External search is not the default/, 'analysis without a gap');

  const h = fresh();
  toImplement(h, ['a'], { external_gap: 'wiki/mi350 has no page on ds_read_b128 swizzle legality' });
  assert.equal(roundDenial(h, ROOT, 'root', 'web_search', web, ART), undefined);
  assert.equal(roundDenial(h, ROOT, 'root', 'mcp__commons_remote__fetch', { url: 'https://example.invalid' }, ART), undefined);
  // The root's receipts and gap do not license a worker that has not retrieved for itself.
  assert.match(roundDenial(h, WORKER, 'worker', 'web_search', web, ART), /wiki gate: implementation:/);
  getPage(h, WORKER, 'implementation', 'mi350-lds-bank-conflicts');
  searchRef(h, WORKER);
  assert.equal(roundDenial(h, WORKER, 'worker', 'web_search', web, ART), undefined);
  // Cross-architecture substitution stays refused even with receipts and a gap.
  assert.match(roundDenial(h, ROOT, 'root', 'web_search', { queries: ['gfx1250 lds latency'] }, ART), /Cross-architecture hardware substitution refused/);
  assert.match(roundDenial(h, ROOT, 'root', 'web_search', { queries: ['Hopper smem bank conflicts'] }, ART), /Cross-architecture hardware substitution refused/);
});

test('direct reads of another arch partition of kernel-wiki are refused; the pinned arch is not', () => {
  const s = fresh();
  assert.match(roundDenial(s, WORKER, 'worker', 'read', { file_path: 'skills\\kernel-wiki\\wiki\\mi400\\tdm.md' }, ART), /Cross-architecture lookup refused: run is pinned to gfx950\/mi350; requested mi400/);
  assert.match(roundDenial(s, WORKER, 'worker', 'pwsh', { command: 'python skills/kernel-wiki/q.py --arch mi450 search lds' }, ART), /requested mi450/);
  assert.equal(roundDenial(s, WORKER, 'worker', 'read', { file_path: 'skills/kernel-wiki/wiki/mi350/lds.md' }, ART), undefined);
  assert.equal(roundDenial(s, WORKER, 'worker', 'read', { file_path: 'skills/kernel-wiki/wiki/common/roofline.md' }, ART), undefined);
});

test('code edits wait for analysis and own wiki receipts; administrative records stay writable', () => {
  const s = fresh();
  const code = { file_path: 'src/kernel.hip' };
  assert.match(roundDenial(s, ROOT, 'root', 'edit', code, ART), /Fixed round: code edits wait for profile/);
  assert.match(roundDenial(s, WORKER, 'worker', 'write', code, ART), /code edits wait for/);
  assert.match(roundDenial(s, ROOT, 'root', 'mi_worker', {}, ART), /before dispatching implementations/);
  assert.equal(roundDenial(s, ROOT, 'root', 'write', { file_path: 'records/round-1/notes.md' }, ART), undefined);
  assert.equal(roundDenial(s, ROOT, 'root', 'write', { file_path: join(ART, 'records', 'blocked.md') }, ART), undefined);
  assert.match(roundDenial(s, ROOT, 'root', 'edit', { file_path: 'records/goal.md' }, ART), /goal\/spec is pinned/);
  assert.match(roundDenial(s, ROOT, 'root', 'write', { file_path: 'records/spec.md' }, ART), /goal\/spec is pinned/);

  profile(s);
  rootReceipts(s);
  assert.match(roundDenial(s, ROOT, 'root', 'edit', code, ART), /code edits wait for mi_wiki analysis/, 'receipts alone do not open edits');
  recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'x', proposals: [proposal('a')] });
  assert.equal(roundDenial(s, ROOT, 'root', 'mi_worker', {}, ART), undefined);
  assert.match(roundDenial(s, WORKER, 'worker', 'edit', code, ART), /wiki gate: implementation:.*reference:/);
  getPage(s, WORKER, 'implementation', 'mi350-lds-bank-conflicts');
  assert.match(roundDenial(s, WORKER, 'worker', 'edit', code, ART), /wiki gate: reference:/);
  searchRef(s, WORKER);
  assert.equal(roundDenial(s, WORKER, 'worker', 'edit', code, ART), undefined);
  assert.equal(roundDenial(s, WORKER, 'worker', 'pwsh', { command: 'hipcc -O3 kernel.hip' }, ART), undefined);
  // A worker scoped to an older round must not keep editing code, but may still record BLOCKED.
  assert.match(roundDenial(s, WORKER, 'worker', 'edit', code, ART, 0), /older round/);
  assert.equal(roundDenial(s, WORKER, 'worker', 'write', { file_path: 'records/blocked.md' }, ART, 0), undefined);
  // The pinned goal stays pinned in every stage.
  assert.match(roundDenial(s, WORKER, 'worker', 'write', { file_path: 'records/goal.md' }, ART), /goal\/spec is pinned/);
});

test('renderLoop reports pins, per-role needs and is empty without a loop', () => {
  const s = fresh();
  const text = renderLoop(s, WORKER, 'worker');
  assert.match(text, /target=gfx950\/mi350; round 1\/5; RUNNING\/PROFILE/);
  assert.match(text, /Pinned spec=spec@r1, golden=golden@r1/);
  assert.match(text, /m128 <= 600ns \(native 1000ns\); m4096 <= 12000ns \(native 20000ns\)/);
  assert.match(text, /\(worker\): implementation: .*reference:/);
  assert.doesNotMatch(text, /STRUCTURE REVIEW/);
  rootReceipts(s);
  assert.match(renderLoop(s, ROOT), /\(root\): satisfied/);
  assert.equal(renderLoop(undefined, ROOT), '');
  assert.equal(nextAction(s), 'profile the current champion (or bind its already captured profile)');
});

// ---------------------------------------------------------------- fixed edge-case regressions
test('regression: MET is missed when the best-score candidate misses a bucket but another valid candidate meets all', () => {
  const s = fresh();
  const r = runRound(s, { skewed: { m128: 100, m4096: 12500 }, balanced: { m128: 600, m4096: 12000 } });
  assert.equal(r.status, 'MET');
  assert.deepEqual(s.champion, cand('balanced'));
});

test('regression: the root session cannot register itself as the independent verifier', () => {
  const s = fresh();
  assert.throws(() => registerVerifier(s, ROOT), /independent/);
});

test('regression: a non-administrative code path containing a records/ segment is not an admin record', () => {
  const s = fresh();
  assert.match(roundDenial(s, ROOT, 'root', 'edit', { file_path: 'src/records/kernel.hip' }, ART) ?? '', /code edits wait/);
});

test('regression: recordWiki trusts answer.arch for bottleneck/search receipts', () => {
  const s = fresh();
  assert.throws(() => recordWiki(s, VERIFIER, 'measurement', { mode: 'bottleneck', arch: 'mi400', query: 'x', results: [{ id: 'x' }] }, T0), /Cross-architecture/);
  assert.equal(receiptNeeds(s, VERIFIER, 'verifier').length, 1);
});

test('regression: update_goal complete stays denied after BUDGET_EXHAUSTED/PAUSED (targets not MET)', () => {
  const s = fresh();
  stopLoop(s, 'budget', 'quota');
  assert.ok(roundDenial(s, ROOT, 'root', 'update_goal', { action: 'complete' }, ART));
});

test('regression: external search text naming another arch partition or MI product is refused', () => {
  const h = fresh();
  toImplement(h, ['a'], { external_gap: 'wiki/mi350 lacks swizzle legality' });
  assert.match(roundDenial(h, ROOT, 'root', 'web_search', { queries: ['kernel-wiki wiki/mi400 tdm'] }, ART) ?? '', /Cross-architecture/);
  assert.match(roundDenial(h, ROOT, 'root', 'web_search', { queries: ['MI300X LDS bank count'] }, ART) ?? '', /Cross-architecture/);
});

test('native comparison and functional champion may have different identities and timings', () => {
  const s = fresh({ native_baseline: cand('library'), functional_latency_ns: { m128: 800, m4096: 17000 } });
  assert.deepEqual(s.native_baseline, cand('library'));
  assert.deepEqual(s.champion_ns, { m128: 800, m4096: 17000 });
  assert.deepEqual(s.targets.map(t => t.baseline_ns), [1000, 20000]);
});
test('a documented gap does not skip analysis or force an invented implementation', () => {
  const s = fresh(); profile(s); rootReceipts(s);
  recordAnalysis(s, ROOT, { profile_directions: extraDirections(s), summary: 'need exact compiler constraint', external_gap: 'same-arch wiki lacks the option', proposals: [] });
  assert.equal(s.stage, 'WIKI_ANALYSIS');
  assert.equal(roundDenial(s, ROOT, 'root', 'web_search', { queries: ['ROCm compiler option'] }, ART), undefined);
  assert.match(roundDenial(s, ROOT, 'root', 'write', { file_path: 'kernel.hip' }, ART), /code edits wait/);
});
test('known reference source is bounded to a round-local question and read budget', () => {
  const s = fresh({ reference_source_roots: [join(ART, 'reference')], reference_read_limit: 2 });
  toImplement(s, ['a']);
  const args = { file_path: join(ART, 'reference', 'kernel.cpp') };
  assert.match(roundDenial(s, ROOT, 'root', 'read', args, ART), /reference_question/);
  s.analysis.reference_question = 'which ABI controls the measured fallback?';
  assert.equal(roundDenial(s, ROOT, 'root', 'read', args, ART), undefined);
  s.reference_reads = 2;
  assert.match(roundDenial(s, ROOT, 'root', 'read', args, ART), /budget.*spent/);
  assert.equal(roundDenial(s, VERIFIER, 'verifier', 'read', args, ART), undefined);
});
test('profile preparation reads measurement rules, analysis reads again after capture', () => {
  const s = fresh();
  const args = { command: 'rocprofv3 --kernel-trace -- ./kernel' };
  assert.match(roundDenial(s, ROOT, 'root', 'pwsh', args, ART), /Profile setup/);
  getPage(s, ROOT, 'measurement', 'mi350-timing-protocol');
  assert.equal(roundDenial(s, ROOT, 'root', 'pwsh', args, ART), undefined);
  profile(s);
  assert.ok(receiptNeeds(s, ROOT, 'root').length);
  assert.match(roundDenial(s, WORKER, 'worker', 'pwsh', args, ART), /bring-up only/);
});
test('terminal budget state blocks further kernel edits but permits records and safety questions', () => {
  const s = fresh(); stopLoop(s, 'budget', 'GPU time budget exhausted');
  assert.match(roundDenial(s, ROOT, 'root', 'write', { file_path: 'kernel.hip' }, ART), /stopped/);
  assert.equal(roundDenial(s, ROOT, 'root', 'write', { file_path: 'records/report.md' }, ART), undefined);
  assert.equal(roundDenial(s, ROOT, 'root', 'ask_user_question', {}, ART), undefined);
});
test('bare unavailable flags and invalid optional budgets are rejected', () => {
  const s = fresh(); toImplement(s, ['a']); verifierReady(s);
  assert.throws(() => recordEvidence(s, VERIFIER, evidence(s, 'a', MEETS_ALL, { profile_path: null, profile_unavailable: true }), ART), /profile artifact/);
  assert.throws(() => fresh({ reference_read_limit: 0 }), /positive integer/);
  assert.throws(() => fresh({ architecture_review_after: 0 }), /positive integer/);
});


test('each final analysis requires two extra profile directions and preserves their profile anchor', () => {
  const s = fresh(); profile(s); rootReceipts(s);
  const data = { summary: 'profile-backed analysis', proposals: [proposal('a')] };
  assert.throws(() => recordAnalysis(s, ROOT, data), /exactly two EXTRA/);
  assert.throws(() => recordAnalysis(s, ROOT, { ...data, profile_directions: extraDirections(s).slice(0, 1) }), /exactly two EXTRA/);
  recordAnalysis(s, ROOT, { ...data, profile_directions: extraDirections(s) });
  assert.equal(s.analysis.profile_directions.length, 2);
  assert.equal(s.analysis.profile_directions[0].profile_anchor.sha256, s.profile.sha256);
  assert.equal(s.analysis.proposals[0].origin, 'wiki');
  assert.match(renderLoop(s, ROOT), /Extra profile directions: extra-0/);
});
test('extra directions reject duplicate families and duplicated wiki interventions', () => {
  const s = fresh(); profile(s); rootReceipts(s);
  const dirs = extraDirections(s), data = { summary: 'profile-backed', proposals: [proposal('a')], profile_directions: dirs };
  dirs[1].mechanism_family = dirs[0].mechanism_family;
  assert.throws(() => recordAnalysis(s, ROOT, data), /distinct mechanism families/);
  const other = extraDirections(s); other[0].mechanism = proposal('a').mechanism;
  assert.throws(() => recordAnalysis(s, ROOT, { ...data, profile_directions: other }), /duplicates a wiki/);
});
test('extra directions need observations, resource tradeoffs, differentiation and own same-arch hardware basis', () => {
  const s = fresh(); profile(s); rootReceipts(s);
  for (const key of ['profile_observation', 'resource_tradeoff', 'difference_from_wiki', 'falsifier']) {
    const dirs = extraDirections(s); dirs[0][key] = '';
    assert.throws(() => recordAnalysis(s, ROOT, { summary: 'x', proposals: [proposal('a')], profile_directions: dirs }), /is required/);
  }
  getPage(s, ROOT, 'analysis', 'common-roofline');
  const dirs = extraDirections(s); dirs[0].wiki_ids = ['common-roofline'];
  assert.throws(() => recordAnalysis(s, ROOT, { summary: 'x', proposals: [proposal('a')], profile_directions: dirs }), /same-arch page/);
});
test('unavailable profile never supplies fabricated extra profile observations or dispatchable directions', () => {
  const s = fresh();
  recordProfile(s, { kernel: s.champion, status: 'unavailable', path: 'artifacts/profile-unavailable.md', fallback: 'bounded unprofiled comparison' }, ART);
  rootReceipts(s);
  const dirs = extraDirections(s); dirs[0].status = 'proposed';
  assert.throws(() => recordAnalysis(s, ROOT, { summary: 'x', proposals: [proposal('a')], profile_directions: dirs }), /Profile is unavailable/);
  const diagnostic = extraDirections(s);
  assert.throws(() => recordAnalysis(s, ROOT, { summary: 'x', proposals: [{ ...proposal('extra-0'), origin: 'profile' }], profile_directions: diagnostic }), /needs-diagnosis direction/);
  recordAnalysis(s, ROOT, { summary: 'known wiki route with explicit diagnostic extras', proposals: [proposal('a')], profile_directions: diagnostic });
  assert.equal(s.analysis.profile_directions[0].status, 'needs-diagnosis');
});
test('profile directions may be selected in the shortlist but unlisted profile proposals are rejected', () => {
  const s = fresh(); profile(s); rootReceipts(s);
  assert.throws(() => recordAnalysis(s, ROOT, { summary: 'x', proposals: [{ ...proposal('other'), origin: 'profile' }], profile_directions: extraDirections(s) }), /must identify one/);
  assert.throws(() => recordAnalysis(s, ROOT, { summary: 'x', proposals: [proposal('extra-0')], profile_directions: extraDirections(s) }), /declared profile direction/);
  const dirs = extraDirections(s);
  recordAnalysis(s, ROOT, { summary: 'x', proposals: [{ ...proposal('extra-0'), mechanism: dirs[0].mechanism }], profile_directions: dirs });
  assert.equal(s.analysis.proposals[0].origin, 'profile');
});


test('skill requirements are pinned per exact arch and a method set never crosses architectures', () => {
  assert.deepEqual(skillRequirements('mi350'), { optimizer: ['kernel-wiki', 'rocprof-report', 'mi355-profiling'], verifier: ['rocprof-report', 'mi355-profiling'] });
  assert.ok(skillRequirements('mi400').optimizer.includes('mi450-pmc-collect'));
  assert.deepEqual(skillsAllowedFor('mi300'), ['kernel-wiki']);
  assert.ok(!skillsAllowedFor('mi350').includes('mi450-pmc-collect'));
});
test('readSkill returns the whole method plus absolute script paths and refuses other arch/escapes', () => {
  const root = join(ART, 'skills-fixture'); mkdirSync(join(root, 'mi355-profiling', 'scripts'), { recursive: true });
  writeFileSync(join(root, 'mi355-profiling', 'SKILL.md'), '# method'); writeFileSync(join(root, 'mi355-profiling', 'scripts', 'go.py'), 'x');
  const got = readSkill(root, 'mi355-profiling', 'mi350');
  assert.equal(got.content, '# method'); assert.ok(got.scripts[0].endsWith('go.py')); assert.match(got.sha256, /^[0-9a-f]{64}$/);
  assert.throws(() => readSkill(root, 'mi450-pmc-collect', 'mi350'), /not part of the pinned mi350/);
  assert.throws(() => readSkill(root, '../etc', 'mi350'), /kebab-case/);
});
test('skill receipts are per actor/round, gate analysis and survive the profile capture reset', () => {
  const s = fresh({ skill_requirements: skillRequirements('mi350') });
  assert.equal(skillNeeds(s, ROOT, 'root').length, 3);
  assert.equal(skillNeeds(s, WORKER, 'worker').length, 0, 'workers are gated by implementation wiki receipts, not the optimizer method set');
  for (const name of s.skill_requirements.optimizer) recordSkill(s, ROOT, { name, sha256: 'a'.repeat(64) });
  assert.equal(skillNeeds(s, ROOT, 'root').length, 0);
  assert.throws(() => profile(s), /analysis_path is required/);
  recordProfile(s, { kernel: s.champion, status: 'observed', path: 'artifacts/profile-native.json', analysis_path: 'artifacts/cand-profile.json' }, ART);
  assert.equal(skillNeeds(s, ROOT, 'root').length, 0, 'loaded methods are not profile data');
  assert.ok(s.profile.analysis.sha256);
  s.round += 1; assert.equal(skillNeeds(s, ROOT, 'root').length, 3, 'a new round needs the actor to load methods again');
});
test('without pinned skill requirements legacy loops are not gated', () => {
  assert.deepEqual(skillNeeds(fresh(), ROOT, 'root'), []);
});


test('measurement protocol pins aiter perftest graph replay as the only ranking basis', () => {
  const ok = { harness: PERFTEST_HARNESS, testGraph: true, aiter_commit: '6b5ef5dbd' };
  assert.deepEqual(validateMeasurementProtocol(ok), { harness: PERFTEST_HARNESS, testGraph: true, aiter_commit: '6b5ef5dbd', num_iters: 101, num_warmup: 2, num_rotate_args: 0, profile_warm_iters: 1 });
  assert.equal(validateMeasurementProtocol(undefined), null);
  assert.throws(() => validateMeasurementProtocol({ ...ok, harness: 'my_timing_loop' }), /no private timing loop/);
  assert.throws(() => validateMeasurementProtocol({ ...ok, testGraph: false }), /testGraph must be true/);
  assert.throws(() => validateMeasurementProtocol({ ...ok, aiter_commit: '' }), /aiter_commit is required/);
  assert.throws(() => validateMeasurementProtocol({ ...ok, num_iters: 0 }), /num_iters must be a positive integer/);
  assert.throws(() => validateMeasurementProtocol({ ...ok, num_rotate_args: -1 }), /non-negative/);
  assert.throws(() => fresh({ measurement_protocol: { ...ok, testGraph: false } }), /testGraph/);
});
test('with a pinned protocol VALID timing needs the raw harness log and it is hashed; legacy loops are unchanged', () => {
  const s = fresh({ measurement_protocol: { harness: PERFTEST_HARNESS, testGraph: true, aiter_commit: '6b5ef5dbd' } });
  toImplement(s, ['a']); verifierReady(s);
  assert.match(renderLoop(s, ROOT), /Performance basis \(frozen\): aiter\.test_common\.perftest\(testGraph=True\)/);
  assert.throws(() => recordEvidence(s, VERIFIER, evidence(s, 'a', MEETS_ALL), ART), /measurement_log/);
  recordEvidence(s, VERIFIER, evidence(s, 'a', MEETS_ALL, { measurement_log: evidenceFile('a') }), ART);
  assert.match(s.evidence.a.measurement_log.sha256, /^[0-9a-f]{64}$/);
  // A FAIL/INVALID verdict carries no ranking timing, so it does not need the log.
  const f = fresh({ measurement_protocol: { harness: PERFTEST_HARNESS, testGraph: true, aiter_commit: 'x' } });
  toImplement(f, ['b']); verifierReady(f);
  recordEvidence(f, VERIFIER, evidence(f, 'b', undefined, { correctness: 'FAIL', measurement: 'NOT_RUN', latency_ns: undefined, mechanism: 'inconclusive' }), ART);
  assert.equal(f.evidence.b.measurement_log, null);
  const legacy = fresh(); toImplement(legacy, ['c']); verifierReady(legacy);
  recordEvidence(legacy, VERIFIER, evidence(legacy, 'c', MEETS_ALL), ART);
  assert.equal(legacy.evidence.c.measurement_log, null);
  assert.doesNotMatch(renderLoop(legacy, ROOT), /Performance basis/);
});
