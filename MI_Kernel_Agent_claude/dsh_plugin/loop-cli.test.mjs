// loop-cli: the fixed single-loop engine driven from any host through a JSON CLI.
// Real temp dirs, a synthetic wiki/skills fixture, and spawnSync of the actual CLI.
// No GPU, no model, no git.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loopPath } from './round-loop.mjs';
import { withCodegen, withEstimate, withFair } from './estimate-fixtures.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'loop-cli.mjs');
const SESSION = 'root-1';
const APPROVAL = 'MI-G0G1-APPROVED: spec@r1 golden@r1 plan@r1';
const sha = s => createHash('sha256').update(s).digest('hex');
const ROUTES = [{ provider: 'prov-a', model: 'model-a', model_identity: 'Model A' }, { provider: 'prov-b', model: 'model-b', model_identity: 'Model B' }];
const FUNC = { id: 'functional-v0', commit: 'f00d001', code_object_sha256: sha('functional-co-1') };
const BASE = { id: 'base', commit: 'base-commit', code_object_sha256: sha('base-co') };
const C1 = { id: 'c1', commit: 'c1-commit', code_object_sha256: sha('c1-co') };
const SLOW = { m128: 1500, m4096: 30000 };
const FAST = { m128: 500, m4096: 11000 };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mi-loop-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wiki = join(dir, 'knowledge');
  for (const arch of ['mi350', 'mi400', 'common']) {
    const folder = join(wiki, 'wiki', arch); mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${arch}-page.md`), `---\n${JSON.stringify({ id: `${arch}-page`, title: 'LDS MFMA recipe measurement', arch, confidence: 'experimental', tags: ['LDS'], type: 'technique' })}\n---\n# LDS measurement\nOnly this architecture. Keep qualifiers.\n`);
  }
  const skills = join(dir, 'skills');
  for (const name of ['kernel-wiki', 'rocprof-report', 'mi355-profiling', 'mi450-pmc-collect']) {
    mkdirSync(join(skills, name, 'scripts'), { recursive: true });
    writeFileSync(join(skills, name, 'SKILL.md'), `# ${name}\nSynthetic fixture method.\n`);
    writeFileSync(join(skills, name, 'scripts', 'run.py'), '# fixture');
  }
  let n = 0;
  const f = { dir, wiki, skills,
    json: (name, value) => { const p = join(dir, 'inputs', `${n++}-${name}`); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(value)); return p; },
    file: (name, text = '{}') => { const p = join(dir, 'artifacts', name); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); return p; },
    statePath: () => loopPath(dir, SESSION),
    state: () => JSON.parse(readFileSync(loopPath(dir, SESSION), 'utf8')) };
  return f;
}
function envFor(caller) {
  const env = { ...process.env }; delete env.MI_LOOP_ACTOR;
  if (caller) env.MI_LOOP_ACTOR = caller;
  return env;
}
const globalArgs = f => ['--root', f.dir, '--session', SESSION, '--wiki-root', f.wiki, '--skills-root', f.skills];
function cli(f, args, { caller, input } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...globalArgs(f), ...args], { cwd: f.dir, env: envFor(caller), input, encoding: 'utf8' });
  let out;
  try { out = JSON.parse(r.stdout); } catch { assert.fail(`stdout is not ONE JSON object: ${r.stdout}\n${r.stderr}`); }
  return { code: r.status, out };
}
function ok(f, args, opts) { const r = cli(f, args, opts); assert.equal(r.code, 0, JSON.stringify(r.out)); assert.equal(r.out.error, undefined); return r.out; }
function fail(f, args, pattern, opts) { const r = cli(f, args, opts); assert.equal(r.code, 1, `expected failure: ${JSON.stringify(r.out)}`); assert.match(r.out.error, pattern); return r.out; }
const as = (actor, ...args) => ['--actor', actor, ...args];

function bootConfig(over = {}) {
  return { objective: 'gemm bf16 meets per-bucket latency targets on gfx950', target_gfx: 'gfx950', spec_revision: 'spec@r1', golden_revision: 'golden@r1', bootstrap: true,
    targets: [{ bucket: 'm128', max_ns: 600 }, { bucket: 'm4096', max_ns: 12000 }], max_rounds: 5, max_wall_seconds: 3600, optimizer_models: ROUTES, ...over };
}
function legacyConfig(over = {}) {
  const { bootstrap, ...rest } = bootConfig();
  return { ...rest, functional_kernel: BASE, targets: [{ bucket: 'm128', baseline_ns: 1000, max_ns: 600 }, { bucket: 'm4096', baseline_ns: 20000, max_ns: 12000 }], ...over };
}
const init = (f, config, approval = APPROVAL) => ok(f, ['init', '--config', f.json('config.json', config), '--approval', approval]);
function optimizerReady(f, id) {
  for (const name of ['kernel-wiki', 'rocprof-report', 'mi355-profiling']) ok(f, as(id, 'skill', '--name', name));
  wikiAnalysis(f, id);
}
function wikiAnalysis(f, id) {
  ok(f, as(id, 'wiki', '--purpose', 'analysis', '--mode', 'get_page', '--page-id', 'mi350-page'));
  ok(f, as(id, 'wiki', '--purpose', 'reference', '--mode', 'search', '--query', 'LDS MFMA recipe'));
}
function verifierReady(f, id) {
  for (const name of ['rocprof-report', 'mi355-profiling']) ok(f, as(id, 'skill', '--name', name));
  ok(f, as(id, 'wiki', '--purpose', 'measurement', '--mode', 'get_page', '--page-id', 'mi350-page'));
}
const handoffData = (f, kernel, id = kernel.id) => f.json('handoff.json', { candidate_ids: [id], summary: `${id} frozen (synthetic)`, candidates: [withCodegen({ id, kernel, worktree: f.dir })] });
function evidenceData(f, state, kernel, over = {}) {
  return f.json('evidence.json', withFair({ round: state.round, spec_revision: 'spec@r1', golden_revision: 'golden@r1', kernel, correctness: 'PASS', measurement: 'VALID',
    mechanism: 'confirmed', latency_ns: SLOW, evidence_path: f.file(`evidence-${kernel.id}-${Math.random()}.json`), ...over }));
}
const directions = () => ['reuse-placement', 'writeback-overlap'].map((family, i) => ({
  id: `extra-${i}`, mechanism_family: family, mechanism: `profile-derived ${family}`, profile_observation: 'synthetic profile observation',
  expected_effect: 'lower uncovered latency', falsifier: 'no signal change', resource_tradeoff: 'more live registers',
  difference_from_wiki: 'distinct from wiki LDS padding', wiki_ids: ['mi350-page'], status: 'proposed' }));
const analysisData = f => f.json('analysis.json', { summary: 'profile shows LDS bank conflicts', profile_directions: directions(),
  proposals: [withEstimate({ id: 'c1', mechanism: 'LDS padding', expected_effect: 'less LDS conflict', falsifier: 'no change', wiki_ids: ['mi350-page'] })] });
/** One full bootstrap attempt from assignment to settle, with the given verdict. */
function bootstrapAttempt(f, optimizer, verifier, verdict = {}) {
  const a = ok(f, ['assign-optimizer', '--actor', optimizer]);
  optimizerReady(f, optimizer);
  ok(f, as(optimizer, 'handoff', '--data', handoffData(f, FUNC)));
  ok(f, ['finish-actor', '--actor', optimizer, '--status', 'finished']);
  const n = ok(f, ['next']); assert.equal(n.action, 'start_verifier');
  ok(f, ['register-verifier', '--actor', verifier, '--model', n.model]);
  verifierReady(f, verifier);
  ok(f, as(verifier, 'evidence', '--data', evidenceData(f, f.state(), FUNC, verdict)));
  ok(f, ['finish-actor', '--actor', verifier, '--status', 'finished']);
  assert.equal(ok(f, ['next']).action, 'settle');
  return { assigned: a, verifierModel: n.model, settled: ok(f, ['settle']) };
}

test('help and usage errors are one JSON object; actor identity is declared self-attested', t => {
  const f = fixture(t);
  const help = ok(f, ['--help']);
  assert.match(help.attestation, /self-declared/); assert.ok(help.help.some(l => /IDENTITY: self-declared/.test(l)));
  assert.ok(['init', 'status', 'next', 'assign-optimizer', 'finish-actor', 'register-verifier', 'wiki', 'skill', 'profile', 'analyze', 'handoff', 'evidence', 'settle', 'stop', 'resume', 'progress', 'brief', 'check', 'gate'].every(c => help.commands.includes(c)));
  fail(f, ['bogus'], /Unknown command/);
  fail(f, ['status', '--nope', 'x'], /Unknown flag --nope/);
  assert.equal(ok(f, ['status']).initialized, false);
  fail(f, ['next'], /No fixed loop/);
  const pre = ok(f, ['wiki', '--purpose', 'reference', '--mode', 'search', '--arch', 'mi350', '--query', 'LDS']);
  assert.equal(pre.receipt, null); assert.deepEqual(pre.results.map(r => r.id).sort(), ['common-page', 'mi350-page']);
});

test('bootstrap end-to-end: round 0 build/verify, rotation to the OTHER model, round 1 profile/analyze/handoff/evidence, MET', t => {
  const f = fixture(t);
  const started = init(f, bootConfig());
  assert.equal(started.round, 0); assert.equal(started.stage, 'IMPLEMENT_VERIFY'); assert.match(started.attestation, /self-declared/);
  assert.deepEqual(started.bootstrap, { status: 'BUILD', attempts: 0, max_attempts: 3, candidate_id: 'functional-v0', native_required: false });
  assert.equal(started.next.action, 'start_optimizer'); assert.equal(started.next.model, 'prov-a/model-a');
  assert.equal(f.state().host.actor_attestation, 'self-declared');
  assert.deepEqual(f.state().skill_requirements.optimizer, ['kernel-wiki', 'rocprof-report', 'mi355-profiling']);
  fail(f, ['init', '--config', f.json('again.json', bootConfig()), '--approval', APPROVAL], /already exists/);

  let n = ok(f, ['next']); assert.equal(n.action, 'start_optimizer'); assert.match(n.brief, /BOOTSTRAP round 0, attempt 1\/3/);
  fail(f, ['assign-optimizer', '--actor', 'opt-0'], /root-only/, { caller: 'opt-0' }); // an agent cannot assign itself
  fail(f, ['assign-optimizer', '--actor', SESSION], /NEW agent/);
  const assigned = ok(f, ['assign-optimizer', '--actor', 'opt-0']);
  assert.equal(assigned.optimizer.model, 'model-a'); assert.equal(assigned.optimizer.status, 'running'); assert.equal(assigned.optimizer.round, 0);
  assert.match(assigned.brief, /^ROUND_OPTIMIZER \(BOOTSTRAP round 0, attempt 1\/3\)/); assert.match(assigned.cli_usage, /--actor opt-0/);
  fail(f, ['assign-optimizer', '--actor', 'opt-x'], /already has an optimizer/);
  assert.equal(ok(f, ['next']).action, 'wait_optimizer');

  // Gated write path: status shows what is missing, gate refuses code edits until the optimizer's own receipts exist.
  let st = ok(f, as('opt-0', 'status'));
  assert.equal(st.role, 'optimizer'); assert.match(st.context, /BOOTSTRAP round 0/); assert.match(st.context, /skill: mi_skill name=kernel-wiki/);
  assert.equal(st.driver.next_preview.action, 'wait_optimizer');
  let g = ok(f, as('opt-0', 'gate', '--tool', 'write', '--path', 'kernel.hip'));
  assert.equal(g.allow, false); assert.match(g.reason, /wiki gate/);
  const skill = ok(f, as('opt-0', 'skill', '--name', 'kernel-wiki'));
  assert.equal(skill.receipt, true); assert.ok(skill.still_required.some(s => /rocprof-report/.test(s)));
  fail(f, as('opt-0', 'skill', '--name', 'mi450-pmc-collect'), /not part of the pinned mi350 method set/);
  optimizerReady(f, 'opt-0');
  const wiki = ok(f, as('opt-0', 'wiki', '--purpose', 'implementation', '--mode', 'get_page', '--page-id', 'mi350-page'));
  assert.ok(existsSync(wiki.receipt)); assert.equal(wiki.actor_id, 'opt-0');
  fail(f, as('opt-0', 'wiki', '--purpose', 'analysis', '--mode', 'get_page', '--page-id', 'mi400-page', '--arch', 'mi400'), /Cross-architecture/);
  st = ok(f, as('opt-0', 'status')); assert.deepEqual(st.needs, []);
  g = ok(f, as('opt-0', 'gate', '--tool', 'write', '--path', 'kernel.hip'));
  assert.equal(g.allow, true); assert.equal(g.recorded_author, true);
  assert.deepEqual(f.state().author_model_routes, [{ provider: 'prov-a', model: 'model-a' }]);
  assert.match(ok(f, ['gate', '--tool', 'write', '--path', 'kernel.hip'], { caller: SESSION }).reason ?? '', /lightweight controller/);
  assert.match(ok(f, as('opt-0', 'gate', '--tool', 'write', '--path', join('records', 'single-loop', SESSION, 'state.json'))).reason, /loop-owned/);

  // Hidden gate set: refused for optimizer and root across file tools and shell text, any slash style.
  const SEG = ['records', 'sealed'];
  for (const [tool, data] of [['Read', { file_path: SEG.join('/') + '/gate.json' }], ['Bash', { command: 'cat C:\\task\\' + SEG.join('\\') + '\\cases.json' }], ['Grep', { path: '/work/' + SEG.join('/'), pattern: 'x' }]]) {
    const sg = ok(f, as('opt-0', 'gate', '--tool', tool, '--data', f.json(`sealed-${tool}.json`, data)));
    assert.equal(sg.allow, false, tool); assert.match(sg.reason, /^Sealed:/);
  }
  assert.equal(ok(f, ['gate', '--tool', 'Read', '--data', f.json('sealed-root.json', { file_path: SEG.join('/') + '/x' })], { caller: SESSION }).allow, false);
  assert.equal(ok(f, as('opt-0', 'gate', '--tool', 'Read', '--data', f.json('public.json', { file_path: 'records/public/x' }))).allow, true);
  fail(f, as('opt-0', 'handoff', '--data', f.json('bad.json', { candidate_ids: ['nope'], summary: 'x' })), /proposed frozen\/failed candidates/);
  ok(f, as('opt-0', 'handoff', '--data', handoffData(f, FUNC)));
  fail(f, ['register-verifier', '--actor', 'ver-0', '--model', 'prov-b/model-b'], /Wait for the round optimizer to finish/);
  ok(f, ['finish-actor', '--actor', 'opt-0', '--status', 'finished']);
  assert.equal(ok(f, ['check']).ok, true);

  n = ok(f, ['next']);
  assert.equal(n.action, 'start_verifier'); assert.equal(n.model, 'prov-b/model-b'); assert.deepEqual(n.candidates.map(c => c.kernel), [FUNC]);
  fail(f, ['register-verifier', '--actor', 'ver-0', '--model', 'prov-a/model-a'], /different confirmed model/);
  fail(f, ['register-verifier', '--actor', 'opt-0', '--model', 'prov-b/model-b'], /non-author/);
  fail(f, ['register-verifier', '--actor', 'ver-0', '--model', 'prov-z/model-z'], /not confirmed/);
  const v = ok(f, ['register-verifier', '--actor', 'ver-0', '--model', 'prov-b/model-b']);
  assert.match(v.brief, /^ROUND_VERIFIER phase stage1, round 0\./); assert.match(v.brief, /Candidate "functional-v0" is the functional kernel/);
  assert.equal(v.verifier.status, 'running');
  assert.equal(ok(f, ['brief', '--role', 'verifier']).brief, v.brief, 'brief prints the same prompt read-only');
  assert.equal(ok(f, ['next']).action, 'wait_verifier');

  const ev0 = evidenceData(f, f.state(), FUNC);
  fail(f, as('opt-0', 'evidence', '--data', ev0), /does not certify itself/);
  fail(f, as('stranger', 'evidence', '--data', ev0), /registered independent verifier/);
  fail(f, as(SESSION, 'evidence', '--data', ev0), /does not certify itself/);
  fail(f, as('ver-0', 'evidence', '--data', ev0), /Verifier wiki gate/);
  verifierReady(f, 'ver-0');
  fail(f, as('ver-0', 'evidence', '--data', evidenceData(f, f.state(), { ...FUNC, commit: 'other' })), /exact frozen binary/);
  fail(f, as('ver-0', 'evidence', '--data', evidenceData(f, { round: 1 }, FUNC)), /Stale evidence/);
  fail(f, as('ver-0', 'evidence', '--model', 'prov-a/model-a', '--data', ev0), /differs from the model accepted/);
  ok(f, as('ver-0', 'evidence', '--data', ev0));
  fail(f, ['settle'], /root-only/, { caller: 'ver-0' });
  fail(f, as('opt-0', 'settle'), /root-only/);
  fail(f, ['settle'], /Wait for the verifier/);
  ok(f, ['finish-actor', '--actor', 'ver-0', '--status', 'finished']);
  fail(f, as('ver-0', 'evidence', '--data', ev0), /already ended/);
  assert.equal(ok(f, ['next']).action, 'settle');

  const s0 = ok(f, ['settle']);
  assert.equal(s0.status, 'RUNNING'); assert.equal(s0.round, 1); assert.equal(s0.bootstrap.outcome, 'baseline-established');
  assert.deepEqual(s0.champion, FUNC);
  assert.equal(s0.next.action, 'start_optimizer'); assert.equal(s0.next.model, 'prov-b/model-b', 'next optimizer runs on the OTHER model');
  assert.deepEqual(f.state().targets.map(t => t.baseline_ns), [1500, 30000]);
  fail(f, ['assign-optimizer', '--actor', 'opt-1', '--model', 'prov-a/model-a'], /not an available confirmed DIFFERENT optimizer model/);
  fail(f, ['assign-optimizer', '--actor', 'opt-0'], /NEW agent/);
  const a1 = ok(f, ['assign-optimizer', '--actor', 'opt-1', '--model', 'prov-b/model-b']);
  assert.equal(a1.optimizer.model_identity, 'Model B'); assert.match(a1.brief, /^ROUND_OPTIMIZER: phase stage1, round 1\./);
  assert.equal(ok(f, ['brief', '--role', 'optimizer']).brief, a1.brief);

  // Round 1: the assigned optimizer alone profiles/analyzes/hands off.
  const profile = f.json('profile.json', { kernel: FUNC, status: 'observed', path: f.file('profile.json'), analysis_path: f.file('analysis.json') });
  fail(f, as('opt-1', 'profile', '--data', profile), /methods are not loaded/);
  fail(f, as(SESSION, 'profile', '--data', profile), /lightweight controller/);
  fail(f, as('ver-0', 'profile', '--data', profile), /Only the assigned current-round optimizer/);
  fail(f, as('opt-0', 'profile', '--data', profile), /Only the assigned current-round optimizer.*retired-optimizer/);
  for (const name of ['kernel-wiki', 'rocprof-report', 'mi355-profiling']) ok(f, as('opt-1', 'skill', '--name', name));
  fail(f, as('opt-1', 'profile', '--data', f.json('sealed.json', { kernel: FUNC, status: 'observed', path: 'records/sealed/x.json' })), /Sealed/);
  assert.equal(ok(f, as('opt-1', 'profile', '--data', profile)).stage, 'WIKI_ANALYSIS');
  fail(f, as('opt-1', 'analyze', '--data', analysisData(f)), /wiki gate/);
  wikiAnalysis(f, 'opt-1');
  fail(f, as('opt-0', 'analyze', '--data', analysisData(f)), /Only the assigned/);
  assert.equal(ok(f, as('opt-1', 'analyze', '--data', analysisData(f))).stage, 'IMPLEMENT_VERIFY');
  ok(f, as('opt-1', 'handoff', '--data', handoffData(f, C1)));
  ok(f, ['finish-actor', '--actor', 'opt-1', '--status', 'finished']);
  n = ok(f, ['next']); assert.equal(n.action, 'start_verifier'); assert.equal(n.model, 'prov-a/model-a');
  fail(f, ['register-verifier', '--actor', 'ver-0', '--model', 'prov-a/model-a'], /FRESH agent/);
  fail(f, ['register-verifier', '--actor', 'ver-1', '--model', 'prov-b/model-b'], /different confirmed model/);
  ok(f, ['register-verifier', '--actor', 'ver-1', '--model', 'prov-a/model-a']);
  verifierReady(f, 'ver-1');
  const ev1 = evidenceData(f, f.state(), C1, { latency_ns: FAST, profile_path: f.file('c1-profile.json') });
  fail(f, as('ver-0', 'evidence', '--data', ev1), /registered independent verifier/, undefined); // previous-round verifier is stale
  fail(f, as('opt-1', 'evidence', '--data', ev1), /does not certify itself/);
  ok(f, as('ver-1', 'evidence', '--data', ev1));
  ok(f, ['finish-actor', '--actor', 'ver-1', '--status', 'finished']);
  const met = ok(f, ['settle']);
  assert.equal(met.status, 'MET'); assert.deepEqual(met.champion, C1); assert.equal(met.next.action, 'done'); assert.equal(met.next.status, 'MET');
  assert.equal(ok(f, ['next']).action, 'done');

  const audit = ok(f, ['check']);
  assert.equal(audit.ok, true, JSON.stringify(audit.violations)); assert.deepEqual(audit.violations, []);
  const progress = ok(f, ['progress']);
  assert.ok(existsSync(progress.paths.json) && existsSync(progress.paths.markdown));
  assert.deepEqual(progress.round_index.map(r => [r.key, r.status]), [['stage1-bootstrap:r1', 'SETTLED'], ['stage1:r1', 'SETTLED-MET']]);
  assert.ok(readdirSync(progress.paths.rounds).length >= 2);
  const hist = f.state().optimizer_history.map(o => [o.session_id, o.round, o.model_identity, o.status]);
  assert.deepEqual(hist, [['opt-0', 0, 'Model A', 'finished'], ['opt-1', 1, 'Model B', 'finished']]);
});

test('legacy init with functional_kernel starts at round 1 PROFILE; init validation never writes partial state', t => {
  const f = fixture(t);
  fail(f, ['init', '--config', f.json('one.json', legacyConfig({ optimizer_models: [ROUTES[0]] })), '--approval', APPROVAL], /at least TWO different optimizer_models/);
  fail(f, ['init', '--config', f.json('alias.json', legacyConfig({ optimizer_models: [ROUTES[0], { ...ROUTES[1], model_identity: 'model a' }] })), '--approval', APPROVAL], /SAME model/);
  fail(f, ['init', '--config', f.json('both.json', bootConfig({ functional_kernel: BASE })), '--approval', APPROVAL], /do not also supply functional_kernel/);
  fail(f, ['init', '--config', f.json('nokernel.json', legacyConfig({ functional_kernel: undefined })), '--approval', APPROVAL], /kernel\.id is required/);
  fail(f, ['init', '--config', f.json('gfx.json', legacyConfig({ target_gfx: 'sm_90' })), '--approval', APPROVAL], /Unsupported target_gfx/);
  fail(f, ['init', '--config', f.json('ok.json', legacyConfig())], /--approval/);
  fail(f, ['init', '--config', f.json('ok.json', legacyConfig()), '--approval', APPROVAL], /root-only/, { caller: 'opt-0' });
  assert.equal(existsSync(f.statePath()), false, 'failed init leaves no state');
  assert.equal(existsSync(dirname(f.statePath())), false, 'and no empty state directory');
  const s = init(f, legacyConfig({ verification_models: [{ provider: 'prov-c', model: 'verifier-c' }] }));
  assert.equal(s.round, 1); assert.equal(s.stage, 'PROFILE'); assert.equal(s.bootstrap, null); assert.deepEqual(s.champion, BASE);
  assert.equal(s.next.action, 'start_optimizer'); assert.equal(s.next.model, 'prov-a/model-a'); assert.match(s.next.brief, /ROUND_OPTIMIZER: phase stage1, round 1\./);
  assert.deepEqual(f.state().verification_models.map(r => r.model), ['verifier-c']);
  const st = ok(f, ['status']);
  assert.equal(st.role, 'root'); assert.match(st.context, /round 1\/5; RUNNING\/PROFILE/); assert.match(st.next, /profile the current champion/);
  assert.equal(ok(f, ['status', '--role', 'verifier']).role, 'verifier');
  // Root cannot profile; verifier pool excludes optimizer models when one is given.
  ok(f, ['assign-optimizer', '--actor', 'opt-1']);
  for (const name of ['kernel-wiki', 'rocprof-report', 'mi355-profiling']) ok(f, as('opt-1', 'skill', '--name', name));
  ok(f, as('opt-1', 'profile', '--data', f.json('p.json', { kernel: BASE, status: 'observed', path: f.file('p.json'), analysis_path: f.file('a.json') })));
  wikiAnalysis(f, 'opt-1');
  ok(f, as('opt-1', 'analyze', '--data', analysisData(f)));
  ok(f, as('opt-1', 'handoff', '--data', handoffData(f, C1)));
  ok(f, ['finish-actor', '--actor', 'opt-1', '--status', 'finished']);
  const n = ok(f, ['next']); assert.equal(n.action, 'start_verifier'); assert.equal(n.model, 'prov-c/verifier-c');
  fail(f, ['register-verifier', '--actor', 'v', '--model', 'prov-b/model-b'], /not confirmed in the intake verification_models/);
});

test('failed bootstrap retries on the other model; max attempts stop; resume needs renewed approval and resets attempts', t => {
  const f = fixture(t);
  init(f, bootConfig({ bootstrap: { max_attempts: 2 } }));
  const FAILED = { correctness: 'FAIL', measurement: 'NOT_RUN', mechanism: 'inconclusive', latency_ns: undefined };
  const first = bootstrapAttempt(f, 'opt-a', 'ver-a', FAILED);
  assert.equal(first.assigned.optimizer.model, 'model-a'); assert.equal(first.verifierModel, 'prov-b/model-b');
  assert.equal(first.settled.status, 'RUNNING'); assert.equal(first.settled.round, 0);
  assert.deepEqual(first.settled.bootstrap, { status: 'BUILD', attempts: 1, outcome: 'baseline-failed' });
  assert.equal(first.settled.next.action, 'start_optimizer'); assert.equal(first.settled.next.model, 'prov-b/model-b');
  assert.match(first.settled.next.brief, /attempt 2\/2/);
  const second = bootstrapAttempt(f, 'opt-b', 'ver-b', FAILED);
  assert.equal(second.assigned.optimizer.model, 'model-b'); assert.equal(second.verifierModel, 'prov-a/model-a');
  assert.equal(second.settled.status, 'PAUSED');
  assert.equal(second.settled.next.action, 'stopped'); assert.equal(second.settled.next.stop.code, 'bootstrap-baseline-failed');
  assert.equal(ok(f, ['next']).action, 'stopped');
  fail(f, ['assign-optimizer', '--actor', 'opt-c'], /only at PROFILE/);
  fail(f, ['resume'], /renewed human G0\/G1/);
  fail(f, ['resume', '--resolved-stop-code', 'bootstrap-baseline-failed', '--approval', APPROVAL], /renewed human G0\/G1/);
  fail(f, ['resume', '--resolved-stop-code', 'wrong-code', '--approval', 'MI-G0G1-APPROVED: new plan@r2'], /renewed human G0\/G1/);
  fail(f, ['resume', '--resolved-stop-code', 'bootstrap-baseline-failed', '--approval', 'MI-G0G1-APPROVED: new plan@r2'], /root-only/, { caller: 'opt-a' });
  const resumed = ok(f, ['resume', '--resolved-stop-code', 'bootstrap-baseline-failed', '--approval', 'MI-G0G1-APPROVED: new plan@r2']);
  assert.equal(resumed.resumed, true); assert.equal(resumed.renewed_approval, true);
  assert.equal(resumed.status.status, 'RUNNING'); assert.equal(resumed.status.bootstrap.attempts, 0);
  assert.equal(resumed.next.action, 'start_optimizer'); assert.equal(resumed.next.model, 'prov-a/model-a', 'rotation continues after the last (B) attempt');
  const s = f.state();
  assert.equal(s.max_wall_seconds, 3600); assert.equal(s.max_rounds, 5, 'resume never resets budgets');
  assert.equal(s.history.filter(h => h.bootstrap).length, 2);
  const progress = ok(f, ['progress']);
  assert.deepEqual(progress.round_index.map(r => [r.key, r.status]), [['stage1-bootstrap:r1', 'SETTLED-FAILED'], ['stage1-bootstrap:r2', 'SETTLED-FAILED'], ['stage1-bootstrap:r3', 'RUNNING']]);
});

test('stop/resume rules: human_pause is ordinary, hard stops need renewed approval, budget stops and wall expiry never resume', t => {
  const f = fixture(t);
  init(f, legacyConfig());
  fail(f, ['stop', '--reason', 'no-gain', '--detail', 'x'], /--reason must be/);
  fail(f, ['stop', '--reason', 'human_pause', '--detail', 'x'], /root-only/, { caller: 'someone' });
  let out = ok(f, ['stop', '--reason', 'human_pause', '--detail', 'human asked to pause']);
  assert.equal(out.status, 'PAUSED'); assert.equal(out.next.action, 'stopped'); assert.equal(out.stop.approval_at_stop, APPROVAL);
  out = ok(f, ['resume']); assert.equal(out.resumed, true); assert.equal(out.status.status, 'RUNNING'); assert.equal(out.next.action, 'start_optimizer');
  assert.equal(ok(f, ['resume']).resumed, false, 'resume of a running loop is a no-op');
  ok(f, ['stop', '--reason', 'safety', '--detail', 'device shared with another tenant']);
  fail(f, ['resume'], /renewed human G0\/G1/);
  fail(f, ['resume', '--approval', APPROVAL], /renewed human G0\/G1/);
  out = ok(f, ['resume', '--approval', 'MI-G0G1-APPROVED: exclusive device r2']);
  assert.equal(out.renewed_approval, true); assert.equal(f.state().latest_approval, 'MI-G0G1-APPROVED: exclusive device r2');
  ok(f, ['stop', '--reason', 'permission', '--detail', 'node access revoked']);
  fail(f, ['resume', '--approval', 'MI-G0G1-APPROVED: exclusive device r2'], /renewed human G0\/G1/, undefined); // the same renewed approval cannot be reused
  ok(f, ['resume', '--approval', 'MI-G0G1-APPROVED: access restored r3']);
  out = ok(f, ['stop', '--reason', 'budget', '--detail', 'GPU hours spent']);
  assert.equal(out.status, 'BUDGET_EXHAUSTED'); assert.equal(out.next.action, 'done');
  fail(f, ['resume', '--approval', 'MI-G0G1-APPROVED: more r4'], /budget is exhausted/);

  const g = fixture(t);
  init(g, legacyConfig({ max_wall_seconds: 0.001 }));
  fail(g, ['assign-optimizer', '--actor', 'opt-1'], /Wall budget expired/);
  fail(g, ['resume'], /budget is exhausted/);
  assert.equal(ok(g, ['status']).driver.next_preview.action, 'done', 'status previews without writing');
  assert.equal(g.state().status, 'RUNNING');
  const audit = ok(g, ['check']); assert.equal(audit.ok, false); assert.ok(audit.violations.some(v => v.code === 'wall-budget-expired'));
  const n = ok(g, ['next']); assert.equal(n.action, 'done'); assert.equal(n.status, 'BUDGET_EXHAUSTED'); assert.equal(n.wall_cap, true);
  assert.equal(g.state().status, 'BUDGET_EXHAUSTED');
});

test('next covers repair_optimizer -> protocol-incomplete close, and repair_verifier -> settle', t => {
  const f = fixture(t);
  init(f, bootConfig());
  ok(f, ['assign-optimizer', '--actor', 'opt-0']);
  ok(f, ['finish-actor', '--actor', 'opt-0', '--status', 'finished']); // ended without a handoff
  let n = ok(f, ['next']);
  assert.equal(n.action, 'repair_optimizer'); assert.equal(n.actor, 'opt-0'); assert.equal(n.attempt, 1); assert.match(n.detail, /Supply mi_loop handoff/);
  assert.equal(f.state().optimizer.status, 'repairing');
  assert.equal(ok(f, ['next']).action, 'wait_optimizer');
  ok(f, ['finish-actor', '--actor', 'opt-0', '--status', 'finished']);
  n = ok(f, ['next']); assert.equal(n.action, 'repair_optimizer'); assert.equal(n.attempt, 2);
  ok(f, ['finish-actor', '--actor', 'opt-0', '--status', 'failed']);
  n = ok(f, ['next']);
  assert.equal(n.closed.outcome, 'protocol-incomplete'); assert.equal(n.action, 'start_optimizer'); assert.equal(n.model, 'prov-b/model-b');
  let s = f.state(); assert.equal(s.bootstrap.attempts, 1); assert.equal(s.history.at(-1).outcome, 'protocol-incomplete'); assert.equal(s.optimizer, null);
  ok(f, ['assign-optimizer', '--actor', 'opt-1']);
  optimizerReady(f, 'opt-1');
  ok(f, as('opt-1', 'handoff', '--data', handoffData(f, FUNC)));
  ok(f, ['finish-actor', '--actor', 'opt-1', '--status', 'finished']);
  n = ok(f, ['next']); assert.equal(n.action, 'start_verifier'); assert.equal(n.model, 'prov-a/model-a');
  ok(f, ['register-verifier', '--actor', 'ver-1', '--model', 'prov-a/model-a']);
  ok(f, ['finish-actor', '--actor', 'ver-1', '--status', 'finished']); // ended with only a chat verdict
  n = ok(f, ['next']); assert.equal(n.action, 'repair_verifier'); assert.equal(n.actor, 'ver-1'); assert.match(n.message, /protocol repair 1\/2/);
  assert.equal(ok(f, ['next']).action, 'wait_verifier');
  verifierReady(f, 'ver-1');
  ok(f, as('ver-1', 'evidence', '--data', evidenceData(f, f.state(), FUNC)), 'a repairing verifier may still record');
  ok(f, ['finish-actor', '--actor', 'ver-1', '--status', 'finished']);
  assert.equal(ok(f, ['next']).action, 'settle');
  const settled = ok(f, ['settle']); assert.equal(settled.round, 1);
  s = f.state(); assert.deepEqual(s.driver.repairs, {}); assert.equal(s.verifier, null);
  fail(f, ['finish-actor', '--actor', 'ver-1', '--status', 'finished'], /neither the current optimizer nor the current verifier/);
});

test('check flags tampering, unregistered evidence and corrupt state, read-only and with exit 0', t => {
  const f = fixture(t);
  init(f, bootConfig());
  ok(f, ['assign-optimizer', '--actor', 'opt-0']);
  optimizerReady(f, 'opt-0');
  ok(f, as('opt-0', 'handoff', '--data', handoffData(f, FUNC)));
  ok(f, ['finish-actor', '--actor', 'opt-0', '--status', 'finished']);
  ok(f, ['register-verifier', '--actor', 'ver-0', '--model', 'prov-b/model-b']);
  verifierReady(f, 'ver-0');
  const data = JSON.parse(readFileSync(evidenceData(f, f.state(), FUNC), 'utf8'));
  ok(f, as('ver-0', 'evidence', '--data', f.json('ev.json', data)));
  assert.equal(ok(f, ['check']).ok, true);
  writeFileSync(data.evidence_path, '{"tampered":true}');
  const s = f.state();
  s.evidence.intruder = { ...s.evidence['functional-v0'], actor_id: 'intruder', kernel: { ...FUNC, id: 'intruder' } };
  s.verifier_history[0].model_identity = 'Model A'; s.verifier_history[0].model = 'model-a';
  writeFileSync(f.statePath(), JSON.stringify(s));
  const before = readFileSync(f.statePath(), 'utf8');
  const audit = ok(f, ['check']);
  assert.equal(audit.ok, false);
  const codes = new Set(audit.violations.map(v => v.code));
  for (const code of ['artifact-changed', 'evidence-unregistered-actor', 'evidence-not-registered-verifier', 'verifier-optimizer-model-overlap']) assert.ok(codes.has(code), `${code} in ${[...codes]}`);
  assert.equal(readFileSync(f.statePath(), 'utf8'), before, 'check is read-only');
  // settle drops inadmissible evidence exactly like the DSH tick.
  ok(f, ['finish-actor', '--actor', 'ver-0', '--status', 'finished']);
  const settled = ok(f, ['settle']);
  assert.deepEqual(settled.rejected_evidence.map(r => r.id), ['intruder']);
  writeFileSync(f.statePath(), '{not json');
  const corrupt = ok(f, ['check']); assert.equal(corrupt.violations[0].code, 'state-corrupt');
  fail(f, ['status'], /JSON/);
});

test('human policy: decision log, question gate for both tool names (recorded, no revision bump), allowed outside RUNNING; status/check counts', t => {
  const f = fixture(t);
  assert.ok(ok(f, ['--help']).commands.includes('decision'));
  assert.ok(ok(f, ['--help']).help.some(l => l.startsWith('HUMAN POLICY (all actors): HUMAN POLICY.')));
  // Before init: intake questions are a human checkpoint.
  const pre = ok(f, as('anyone', 'gate', '--tool', 'AskUserQuestion'));
  assert.equal(pre.allow, true); assert.equal(pre.tool, 'ask_user_question');
  fail(f, ['decision', '--topic', 't', '--chosen', 'c'], /No fixed loop/);
  init(f, bootConfig());
  // decision: root (default caller) and registered actors; topic/chosen required; unknown actors refused.
  fail(f, ['decision', '--topic', 'retry'], /needs --topic T --chosen C/);
  let d = ok(f, ['decision', '--topic', 'next model', '--chosen', 'prov-a/model-a', '--options', 'prov-a/model-a|prov-b/model-b', '--why', 'next says so']);
  assert.equal(d.count, 1); assert.equal(d.logged.actor, SESSION); assert.equal(d.logged.role, 'root'); assert.equal(d.logged.round, 0);
  assert.deepEqual(d.logged.options, ['prov-a/model-a', 'prov-b/model-b']); assert.ok(d.logged.ts);
  assert.equal(d.file, join(dirname(f.statePath()), 'decisions.jsonl'));
  fail(f, as('stranger', 'decision', '--topic', 't', '--chosen', 'c'), /not registered in this loop/);
  ok(f, ['assign-optimizer', '--actor', 'opt-0']);
  d = ok(f, as('opt-0', 'decision', '--topic', 'bring-up order', '--chosen', 'm128 first'));
  assert.equal(d.count, 2); assert.equal(d.logged.role, 'optimizer'); assert.deepEqual(d.logged.options, []); assert.equal(d.logged.why, '');
  // Question tools while RUNNING: refused with the policy, recorded, revision NOT advanced (not progress for the Stop hook).
  const rev = f.state().revision;
  for (const [actor, tool] of [['opt-0', 'AskUserQuestion'], [SESSION, 'ask_user_question']]) {
    const g = ok(f, as(actor, 'gate', '--tool', tool, '--data', f.json('q.json', { questions: [{ question: 'which direction?' }] })));
    assert.equal(g.allow, false, tool); assert.equal(g.tool, 'ask_user_question');
    assert.match(g.reason, /^Fixed loop: no routine human questions.*Continue BOOTSTRAP round 0/); assert.match(g.reason, /HUMAN POLICY\./); assert.match(g.reason, /decision --topic T --chosen C/);
  }
  const s = f.state();
  assert.equal(s.revision, rev, 'question attempts are an audit side-record');
  assert.deepEqual(s.question_attempts.map(q => [q.actor, q.round, q.tool]), [['opt-0', 0, 'AskUserQuestion'], [SESSION, 0, 'ask_user_question']]);
  assert.ok(s.question_attempts.every(q => q.ts && q.role)); assert.equal(s.question_attempts_total, 2);
  let st = ok(f, ['status']);
  assert.equal(st.decisions_count, 2); assert.equal(st.question_attempts, 2); assert.match(st.context, /HUMAN POLICY\./);
  let audit = ok(f, ['check']);
  assert.equal(audit.ok, true, JSON.stringify(audit.violations)); assert.equal(audit.decisions_count, 2); assert.equal(audit.question_attempts, 2);
  assert.equal(audit.notes[0].code, 'question-attempts'); assert.ok(!audit.violations.some(v => /question|decision/.test(v.code)));
  // Cap: only the last 50 attempts are kept; the total keeps counting.
  const capped = f.state(); capped.question_attempts = Array.from({ length: 50 }, (_, i) => ({ actor: 'opt-0', role: 'optimizer', round: 0, ts: 'x', tool: `old-${i}` })); capped.question_attempts_total = 60;
  writeFileSync(f.statePath(), JSON.stringify(capped));
  ok(f, as('opt-0', 'gate', '--tool', 'AskUserQuestion'));
  assert.equal(f.state().question_attempts.length, 50); assert.equal(f.state().question_attempts.at(-1).tool, 'AskUserQuestion'); assert.equal(f.state().question_attempts.at(0).tool, 'old-1');
  assert.equal(ok(f, ['status']).question_attempts, 61);
  // Not RUNNING (a hard stop or awaiting acceptance): the human checkpoint question is allowed and not recorded.
  ok(f, ['stop', '--reason', 'safety', '--detail', 'device health unknown after a hang']);
  const after = ok(f, as('opt-0', 'gate', '--tool', 'AskUserQuestion'));
  assert.equal(after.allow, true); assert.match(after.note, /PAUSED\/STOP/);
  assert.equal(f.state().question_attempts_total, 61);
  st = ok(f, ['status']); assert.equal(st.decisions_count, 2);
});

test('errors never write partial state; mutations are serialized and atomic', async t => {
  const f = fixture(t);
  init(f, legacyConfig());
  ok(f, ['assign-optimizer', '--actor', 'opt-1']);
  for (const name of ['kernel-wiki', 'rocprof-report', 'mi355-profiling']) ok(f, as('opt-1', 'skill', '--name', name));
  const before = readFileSync(f.statePath(), 'utf8');
  fail(f, as('opt-1', 'profile', '--data', f.json('p.json', { kernel: BASE, status: 'observed', path: join(f.dir, 'missing-profile.json'), analysis_path: f.file('a.json') })), /ENOENT/);
  fail(f, as('opt-1', 'profile', '--data', f.json('p2.json', { kernel: BASE, status: 'observed', path: f.file('p.json') })), /analysis_path is required/);
  fail(f, as('opt-1', 'profile', '--data', join(f.dir, 'no-such.json')), /ENOENT/);
  fail(f, as('opt-1', 'analyze', '--data', '-'), /not valid JSON/, { input: 'nope' });
  fail(f, as('opt-1', 'wiki', '--purpose', 'analysis', '--mode', 'get_page', '--page-id', 'no-such-page'), /not in pinned/);
  fail(f, ['register-verifier', '--actor', 'v', '--model', 'prov-b/model-b'], /RUNNING\/PROFILE/);
  assert.equal(readFileSync(f.statePath(), 'utf8'), before, 'state bytes unchanged after every failed command');
  // stdin data path works.
  const profile = JSON.stringify({ kernel: BASE, status: 'observed', path: f.file('p.json'), analysis_path: f.file('a.json') });
  assert.equal(ok(f, as('opt-1', 'profile', '--data', '-'), { input: profile }).stage, 'WIKI_ANALYSIS');
  // Two invocations in sequence: both receipts land and the revision moves monotonically.
  const r0 = f.state().revision;
  ok(f, as('w1', 'wiki', '--purpose', 'implementation', '--mode', 'get_page', '--page-id', 'mi350-page'));
  ok(f, as('w2', 'wiki', '--purpose', 'implementation', '--mode', 'get_page', '--page-id', 'mi350-page'));
  let s = f.state();
  assert.ok(s.revision >= r0 + 2); assert.ok(s.participants.w1 && s.participants.w2);
  // Concurrent invocations: the lock serializes read-modify-write so no receipt is lost.
  const run = actor => new Promise((res, rej) => {
    const child = spawn(process.execPath, [CLI, ...globalArgs(f), ...as(actor, 'wiki', '--purpose', 'reference', '--mode', 'search', '--query', 'LDS')], { cwd: f.dir, env: envFor() });
    let out = ''; child.stdout.on('data', d => { out += d; }); child.on('error', rej);
    child.on('close', code => res({ code, out: JSON.parse(out) }));
  });
  const actors = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
  const results = await Promise.all(actors.map(run));
  assert.ok(results.every(r => r.code === 0), JSON.stringify(results.map(r => r.out.error)));
  s = f.state();
  for (const a of actors) assert.equal(s.participants[a]?.receipts.length, 1, `${a} receipt kept`);
  assert.equal(new Set(results.map(r => r.out.revision)).size, actors.length, 'each invocation saw a distinct revision');
  const dir = dirname(f.statePath());
  assert.deepEqual(readdirSync(dir).filter(n => /\.(tmp|lock)$/.test(n)), [], 'no temp or lock files remain');
});

test('progress command projects rounds into the shared progress files', t => {
  const f = fixture(t);
  fail(f, ['progress'], /No fixed loop/);
  init(f, bootConfig());
  const p = ok(f, ['progress']);
  assert.equal(p.paths.state, f.statePath());
  assert.ok(existsSync(p.paths.json) && existsSync(p.paths.markdown));
  assert.deepEqual(p.round_index.map(r => r.key), ['stage1-bootstrap:r1']);
  assert.equal(p.current.round, 0);
  assert.match(readFileSync(p.paths.markdown, 'utf8'), /Round progress — root-1/);
  ok(f, ['assign-optimizer', '--actor', 'opt-0']);
  const idx = JSON.parse(readFileSync(p.paths.json, 'utf8'));
  assert.equal(idx.current.optimizer_handoff.current.session_id, 'opt-0', 'mutations keep the projection current');
});
