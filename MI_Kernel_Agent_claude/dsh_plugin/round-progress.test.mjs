// CPU-only tests for the per-root round progress projection (round-progress.mjs).
// Real temporary files; git is used only on a throwaway temp fixture repository.
// No GPU, no model/API, no change to any real repository.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { initLoop, loopPath, saveLoop, settleLoop, stopLoop } from './round-loop.mjs';
import { saveRegistry } from './branches.mjs';
import { progressPaths, readRoundProgress, recordMutation, syncRoundProgress } from './round-progress.mjs';

const ROOT = 'root-session';
const OPT1 = 'optimizer-aaa';
const OPT2 = 'optimizer-bbb';
const VERIFIER = 'verifier-1';
const T0 = 1_700_000_000_000;
const sha = s => createHash('sha256').update(s).digest('hex');
const FIX = mkdtempSync(join(tmpdir(), 'mi-round-progress-'));
after(() => rmSync(FIX, { recursive: true, force: true }));
let n = 0;
const freshRoot = () => { const d = join(FIX, `root-${n++}`); mkdirSync(d, { recursive: true }); return d; };
function writeFile(path, text) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text, 'utf8'); return path; }

const NATIVE = { id: 'native', commit: 'c0ffee0', code_object_sha256: sha('native-co') };
const cand = (id, commit = `commit-${id}`) => ({ id, commit, code_object_sha256: sha(`co-${id}`) });
const MODELS = [{ provider: 'p1', model: 'model-one', model_identity: 'Model One' }, { provider: 'p2', model: 'model-two', model_identity: 'Model Two' }];
function fresh(rootId = ROOT, over = {}) {
  return initLoop({ objective: 'gemm bf16 meets per-bucket latency targets on gfx950', target_gfx: 'gfx950', spec_revision: 'spec@r1',
    golden_revision: 'golden@r1', functional_kernel: NATIVE, targets: [{ bucket: 'm128', baseline_ns: 1000, max_ns: 600 }],
    max_rounds: 5, max_wall_seconds: 36000, optimizer_models: MODELS, ...over }, rootId, { approved_by: 'human', revisions: 'spec@r1,golden@r1' }, T0);
}
function assignOptimizer(state, sessionId, idx, status = 'running') {
  const m = MODELS[idx];
  const row = { session_id: sessionId, phase: state.phase, round: state.round, index: idx, ...m, resolved_name: m.model_identity, status, started_at: T0 + state.round };
  state.optimizer = row; state.optimizer_history.push({ ...row });
}
function finishOptimizer(state) {
  state.optimizer.status = 'finished';
  state.optimizer_history.find(h => h.session_id === state.optimizer.session_id).status = 'finished';
}
/** Drive a round to IMPLEMENT_VERIFY by setting the control fields directly (the gates are tested in round-loop.test.mjs). */
function toImplement(state, rootDir, ids) {
  const profile = writeFile(join(rootDir, 'artifacts', `profile-r${state.round}.json`), `{"round":${state.round}}`);
  state.profile = { path: profile, sha256: sha(readFileSync(profile)), status: 'observed', kernel: state.champion };
  state.stage = 'WIKI_ANALYSIS';
  state.analysis = { summary: `round ${state.round} analysis`, proposals: ids.map(id => ({ id, mechanism: `mechanism ${id}`, expected_effect: 'x', falsifier: 'y', wiki_ids: ['mi350-page'], origin: 'wiki' })),
    profile_directions: [{ id: 'dir-a', mechanism_family: 'lds', status: 'proposed' }, { id: 'dir-b', mechanism_family: 'occupancy', status: 'needs-diagnosis' }], external_gap: null, reference_question: null };
  state.stage = 'IMPLEMENT_VERIFY';
  if (!state.verifier_ids.includes(VERIFIER)) state.verifier_ids.push(VERIFIER);
}
function addEvidence(state, rootDir, kernel, correctness, measurement, latency) {
  const proof = writeFile(join(rootDir, 'artifacts', `evidence-${kernel.id}-r${state.round}.json`), JSON.stringify({ kernel: kernel.id, correctness }));
  state.evidence[kernel.id] = { actor_id: VERIFIER, round: state.round, kernel, correctness, measurement, mechanism: correctness === 'PASS' ? 'confirmed' : 'refuted',
    latency_ns: measurement === 'VALID' ? { m128: latency } : {}, proof: { path: proof, sha256: sha(readFileSync(proof)) }, profile: null,
    profile_unavailable: measurement === 'VALID' ? 'profiler not authorized in fixture' : undefined, note: '' };
}
const agent = (id, provider, model) => ({ id, ...(provider ? { options: { provider, model } } : {}) });
const writeExec = (file_path, callId, actor = agent(OPT1, 'p1', 'model-one'), extra = {}) => ({ name: 'write', callId, agent: actor, arguments: { file_path, content: 'SECRET-CONTENT-DO-NOT-LOG', ...extra } });
const ok = { isError: false };
const failed = { isError: true, error: 'disk full' };
const allProgressText = (rootDir, rootId = ROOT) => {
  const p = progressPaths(rootDir, rootId);
  const files = [p.json, p.markdown, ...(existsSync(p.rounds) ? readdirSync(p.rounds).map(f => join(p.rounds, f)) : [])];
  return files.filter(existsSync).map(f => readFileSync(f, 'utf8')).join('\n');
};

test('progressPaths namespaces progress under the per-root loop directory', () => {
  const rootDir = freshRoot();
  const p = progressPaths(rootDir, 'root/../x');
  assert.equal(p.dir, dirname(loopPath(rootDir, 'root/../x')));
  assert.equal(p.json, join(p.dir, 'progress.json'));
  assert.equal(p.markdown, join(p.dir, 'progress.md'));
  assert.ok(p.rounds.startsWith(p.dir));
  assert.equal(readRoundProgress(rootDir, ROOT), undefined);
});

test('successful write is hashed from the actual file after the call; no content or arguments are logged', () => {
  const rootDir = freshRoot();
  const state = fresh(); assignOptimizer(state, OPT1, 0); toImplement(state, rootDir, ['cand-a']);
  const wt = join(rootDir, 'wt');
  writeFile(join(wt, 'src', 'kernel.hip'), 'kernel v1');
  const m = recordMutation(rootDir, state, writeExec('src/kernel.hip', 'call-1', agent(OPT1, 'p1', 'model-one')), ok, { cwd: wt, candidateId: 'cand-a', now: T0 + 10 });
  assert.equal(m.status, 'modified');
  assert.equal(m.path, join(wt, 'src', 'kernel.hip'));
  assert.equal(m.after_sha256, sha('kernel v1'));
  assert.equal(m.after_bytes, 9);
  assert.equal(m.content_change, 'no-prior-record');
  assert.deepEqual([m.phase, m.round, m.stage, m.tool, m.call_id, m.candidate_id], ['stage1', 1, 'IMPLEMENT_VERIFY', 'write', 'call-1', 'cand-a']);
  assert.equal(m.actor_id, OPT1); assert.equal(m.actor_role, 'optimizer'); assert.equal(m.actor_is_round_optimizer, true);
  assert.deepEqual(m.actor_route, { provider: 'p1', model: 'model-one' });
  assert.equal(m.round_optimizer.model_identity, 'Model One'); assert.equal(m.round_optimizer.session_id, OPT1);
  assert.equal(m.at, new Date(T0 + 10).toISOString());
  const text = allProgressText(rootDir);
  assert.ok(!text.includes('SECRET-CONTENT-DO-NOT-LOG') && !text.includes('kernel v1'), 'neither file content nor arguments are recorded');
  // Edit with different bytes → modified/changed; identical rewrite → unchanged, never a fresh modification claim.
  writeFile(join(wt, 'src', 'kernel.hip'), 'kernel v2');
  const e = recordMutation(rootDir, state, { name: 'edit', callId: 'call-2', agent: agent('worker-x'), arguments: { file_path: join(wt, 'src', 'kernel.hip'), old_string: 'v1', new_string: 'v2' } }, ok, { cwd: rootDir, now: T0 + 11 });
  assert.equal(e.status, 'modified'); assert.equal(e.content_change, 'changed-since-last-recorded'); assert.equal(e.previous_recorded_sha256, sha('kernel v1'));
  assert.equal(e.actor_role, 'worker'); assert.equal(e.actor_is_round_optimizer, false);
  const same = recordMutation(rootDir, state, writeExec(join(wt, 'src', 'kernel.hip'), 'call-3'), ok, { cwd: rootDir, now: T0 + 12 });
  assert.equal(same.status, 'unchanged');
  // Successful call but the file is gone afterwards: hash null, not "modified".
  const gone = recordMutation(rootDir, state, writeExec(join(wt, 'src', 'deleted.hip'), 'call-4'), ok, { cwd: rootDir, now: T0 + 13 });
  assert.equal(gone.status, 'missing-after-success'); assert.equal(gone.after_sha256, null);
  // Not applicable → null.
  assert.equal(recordMutation(rootDir, state, { name: 'pwsh', callId: 'c', arguments: { command: 'echo hi > x' } }, ok, { cwd: wt }), null);
  assert.equal(recordMutation(rootDir, state, { name: 'write', callId: 'c', arguments: {} }, ok, { cwd: wt }), null);
  assert.equal(recordMutation(rootDir, state, writeExec('rel.txt', 'c5'), ok, {}), null, 'a relative path without cwd is not guessed');
  assert.equal(recordMutation(rootDir, state, writeExec(join(wt, 'x'), 'c6'), {}, { cwd: wt }), null, 'unknown isError is not a success');
  const r1 = readRoundProgress(rootDir, ROOT).rounds[0];
  assert.deepEqual(r1.mutations.map(x => x.seq), [1, 2, 3, 4]);
  assert.deepEqual(readRoundProgress(rootDir, ROOT).round_index[0].mutations, { modified: 2, unchanged: 1, missing_after_success: 1, failed: 0, files_modified: 1 });
});

test('a failed write/edit is logged as failed and never as modified, and is not hashed', () => {
  const rootDir = freshRoot();
  const state = fresh(); toImplement(state, rootDir, ['cand-a']);
  const file = writeFile(join(rootDir, 'wt', 'k.hip'), 'pre-existing');
  const m = recordMutation(rootDir, state, writeExec(file, 'call-f'), failed, { cwd: rootDir, now: T0 });
  assert.equal(m.status, 'failed');
  assert.equal(m.after_sha256, null);
  assert.equal(m.content_change, 'not-assessed (call failed)');
  const p = readRoundProgress(rootDir, ROOT);
  assert.equal(p.round_index[0].mutations.modified, 0);
  assert.equal(p.round_index[0].mutations.failed, 1);
  assert.ok(!JSON.stringify(p.rounds[0].mutations).includes('"modified"'));
  assert.match(readFileSync(p.paths.markdown, 'utf8'), /\| failed \|/);
  // A later success after a failure has no prior hash from the failure.
  const s = recordMutation(rootDir, state, writeExec(file, 'call-s'), ok, { cwd: rootDir, now: T0 + 1 });
  assert.equal(s.status, 'modified'); assert.equal(s.previous_recorded_sha256, null);
});

test('own state/progress/receipt files are never tracked (no recursion)', () => {
  const rootDir = freshRoot();
  const state = fresh(); toImplement(state, rootDir, ['cand-a']);
  saveLoop(rootDir, state);
  syncRoundProgress(rootDir, state, null, { now: T0 });
  const p = progressPaths(rootDir, ROOT);
  const before = allProgressText(rootDir);
  for (const target of [p.json, p.markdown, p.state, join(p.rounds, 'stage1-r0001.json'), join(p.dir, 'wiki', 'r1', 'x.json'),
    join(rootDir, 'records', 'single-loop', 'other-root', 'state.json')]) {
    assert.equal(recordMutation(rootDir, state, writeExec(target, `own-${target}`), ok, { cwd: rootDir, now: T0 + 5 }), null, target);
    assert.equal(recordMutation(rootDir, state, writeExec(target, `own-f-${target}`), failed, { cwd: rootDir, now: T0 + 5 }), null, target);
  }
  // Relative spelling that resolves into the progress dir is excluded too.
  assert.equal(recordMutation(rootDir, state, writeExec('records/single-loop/root-session/progress.md', 'rel'), ok, { cwd: rootDir }), null);
  assert.equal(allProgressText(rootDir), before);
});

test('replay of the same call id and repeated sync are idempotent', () => {
  const rootDir = freshRoot();
  const state = fresh(); assignOptimizer(state, OPT1, 0); toImplement(state, rootDir, ['cand-a']);
  const file = writeFile(join(rootDir, 'wt', 'k.hip'), 'v1');
  const a = recordMutation(rootDir, state, writeExec(file, 'call-1'), ok, { cwd: rootDir, now: T0 });
  const b = recordMutation(rootDir, state, writeExec(file, 'call-1'), ok, { cwd: rootDir, now: T0 + 99 });
  assert.deepEqual(b, a);
  const s1 = syncRoundProgress(rootDir, state, null, { now: T0 + 1 });
  assert.equal(s1.changed, true);
  const snap = allProgressText(rootDir);
  const s2 = syncRoundProgress(rootDir, state, null, { now: T0 + 2 });
  const s3 = syncRoundProgress(rootDir, state, null, { now: T0 + 3 });
  assert.equal(s2.changed, false); assert.equal(s3.changed, false);
  assert.equal(s2.events_added, 0); assert.equal(s3.seq, s1.seq);
  assert.equal(allProgressText(rootDir), snap, 'byte-identical after idempotent syncs');
  const p = readRoundProgress(rootDir, ROOT);
  assert.equal(p.rounds[0].mutations.length, 1);
});

test('sync and recordMutation never change the goal, budgets or control revision', () => {
  const rootDir = freshRoot();
  const state = fresh(); assignOptimizer(state, OPT1, 0); toImplement(state, rootDir, ['cand-a']);
  addEvidence(state, rootDir, cand('cand-a'), 'PASS', 'VALID', 500);
  saveLoop(rootDir, state);
  const stateBytes = readFileSync(loopPath(rootDir, ROOT));
  const snapshot = JSON.stringify(state);
  const file = writeFile(join(rootDir, 'wt', 'k.hip'), 'v1');
  recordMutation(rootDir, state, writeExec(file, 'c1'), ok, { cwd: rootDir, now: T0 });
  syncRoundProgress(rootDir, state, { version: 1, branches: {} }, { now: T0 + 1 });
  syncRoundProgress(rootDir, state, undefined, { now: T0 + 2 });
  assert.equal(JSON.stringify(state), snapshot, 'in-memory control state is untouched');
  assert.deepEqual(readFileSync(loopPath(rootDir, ROOT)), stateBytes, 'state.json bytes untouched');
  const cur = readRoundProgress(rootDir, ROOT).current;
  assert.equal(cur.objective, state.objective);
  assert.equal(cur.control_revision, state.revision);
  assert.deepEqual(cur.budgets, { max_rounds: 5, current_round: 1, max_wall_seconds: 36000, started_at: new Date(T0).toISOString(), wall_deadline_at: new Date(T0 + 36000_000).toISOString() });
  assert.equal(cur.optimizer_handoff.current.session_id, OPT1);
  assert.deepEqual(cur.optimizer_handoff.confirmed_models, ['Model One', 'Model Two']);
});

test('settle resets the control state but prior rounds, mutations and decisions survive from history', () => {
  const rootDir = freshRoot();
  const state = fresh(); assignOptimizer(state, OPT1, 0); toImplement(state, rootDir, ['cand-a', 'cand-b']);
  syncRoundProgress(rootDir, state, null, { now: T0 + 1 });
  const file = writeFile(join(rootDir, 'wt', 'k.hip'), 'r1 code');
  recordMutation(rootDir, state, writeExec(file, 'r1-call'), ok, { cwd: rootDir, candidateId: 'cand-a', now: T0 + 2 });
  addEvidence(state, rootDir, cand('cand-a'), 'PASS', 'VALID', 800);
  addEvidence(state, rootDir, cand('cand-b'), 'FAIL', 'NOT_RUN');
  finishOptimizer(state);
  syncRoundProgress(rootDir, state, null, { now: T0 + 3 });
  const r1Profile = state.profile.sha256;
  const settled = settleLoop(state, T0 + 4);
  assert.equal(settled.round, 2);
  assert.equal(state.profile, null); assert.equal(state.analysis, null); assert.deepEqual(state.evidence, {});
  const s = syncRoundProgress(rootDir, state, null, { now: T0 + 5 });
  assert.equal(s.current.round, 2); assert.equal(s.rounds, 2);
  let p = readRoundProgress(rootDir, ROOT);
  const r1 = p.rounds.find(r => r.round === 1);
  assert.equal(r1.status, 'SETTLED');
  assert.equal(r1.profile.sha256, r1Profile);
  assert.deepEqual(r1.analysis.proposals.map(x => x.id), ['cand-a', 'cand-b']);
  assert.deepEqual(r1.analysis.profile_directions.map(d => d.status), ['proposed', 'needs-diagnosis']);
  assert.equal(r1.evidence['cand-a'].correctness, 'PASS'); assert.deepEqual(r1.evidence['cand-a'].latency_ns, { m128: 800 });
  assert.equal(r1.evidence['cand-b'].correctness, 'FAIL'); assert.equal(r1.evidence['cand-b'].latency_ns, null, 'no timing invented for a failed candidate');
  assert.equal(r1.settlement.outcome, 'champion-updated');
  assert.equal(r1.settlement.champion_after.id, 'cand-a'); assert.equal(r1.settlement.champion_before.id, 'native');
  assert.equal(r1.optimizer_runs[OPT1].status, 'finished'); assert.equal(r1.optimizer_runs[OPT1].model_identity, 'Model One');
  assert.equal(r1.mutations.length, 1); assert.equal(r1.mutations[0].candidate_id, 'cand-a');
  const r1Bytes = readFileSync(join(p.paths.rounds, 'stage1-r0001.json'));
  // Round 2: new optimizer, new mutation, then a second settle that keeps the champion.
  assignOptimizer(state, OPT2, 1); syncRoundProgress(rootDir, state, null, { now: T0 + 6 });
  toImplement(state, rootDir, ['cand-c']);
  writeFile(file, 'r2 code');
  const m2 = recordMutation(rootDir, state, writeExec(file, 'r2-call', agent(OPT2, 'p2', 'model-two')), ok, { cwd: rootDir, now: T0 + 7 });
  assert.equal(m2.round, 2); assert.equal(m2.round_optimizer.model_identity, 'Model Two');
  addEvidence(state, rootDir, cand('cand-c'), 'PASS', 'VALID', 900);
  finishOptimizer(state);
  settleLoop(state, T0 + 8);
  syncRoundProgress(rootDir, state, null, { now: T0 + 9 });
  p = readRoundProgress(rootDir, ROOT);
  assert.deepEqual(p.rounds.map(r => r.key), ['stage1:r1', 'stage1:r2', 'stage1:r3']);
  assert.deepEqual(readFileSync(join(p.paths.rounds, 'stage1-r0001.json')), r1Bytes, 'round 1 record not rewritten by later rounds');
  const r2 = p.rounds[1];
  assert.equal(r2.settlement.outcome, 'champion-kept'); assert.equal(r2.mutations[0].previous_recorded_sha256, sha('r1 code'));
  assert.equal(r2.champion_at_start.id, 'cand-a');
  assert.equal(p.round_index.find(r => r.is_current).key, 'stage1:r3');
  // Idempotent: replaying sync with the same history adds nothing.
  const again = syncRoundProgress(rootDir, state, null, { now: T0 + 10 });
  assert.equal(again.changed, false); assert.equal(again.events_added, 0);
});

test('progress seen only after several settles is rebuilt from history; a met loop settles its current round once', () => {
  const rootDir = freshRoot();
  const state = fresh(ROOT, { optimizer_models: undefined }); toImplement(state, rootDir, ['cand-a']);
  addEvidence(state, rootDir, cand('cand-a'), 'PASS', 'VALID', 900);
  settleLoop(state, T0 + 1);
  toImplement(state, rootDir, ['cand-b']);
  addEvidence(state, rootDir, cand('cand-b'), 'PASS', 'VALID', 550);
  const r = settleLoop(state, T0 + 2);
  assert.equal(r.status, 'MET'); assert.equal(state.round, 2);
  syncRoundProgress(rootDir, state, null, { now: T0 + 3 });
  const p = readRoundProgress(rootDir, ROOT);
  assert.deepEqual(p.rounds.map(x => [x.key, x.status]), [['stage1:r1', 'SETTLED'], ['stage1:r2', 'SETTLED-MET']]);
  assert.equal(p.rounds[0].settlement.outcome, 'champion-change-unknown', 'first round start champion was never observed, so it is not invented');
  assert.equal(p.rounds[1].settlement.outcome, 'MET');
  assert.equal(p.rounds[1].stage, 'REVIEW');
  assert.equal(p.current.status, 'MET');
  assert.equal(syncRoundProgress(rootDir, state, null, { now: T0 + 4 }).changed, false);
});

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
let gitOk = true;
try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { gitOk = false; }

test('current-round branches link base/commit/code object/changed files/worker/result/verification/decision', { skip: !gitOk && 'git not available' }, () => {
  const rootDir = freshRoot();
  const repo = join(rootDir, 'fixture-repo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q');
  writeFile(join(repo, 'kernel.hip'), 'base'); writeFile(join(repo, 'README.md'), 'readme');
  git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  writeFile(join(repo, 'kernel.hip'), 'candidate'); writeFile(join(repo, 'tile.h'), 'new');
  git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'candidate');
  const commit = git(repo, 'rev-parse', 'HEAD');
  const headBefore = git(repo, 'rev-parse', 'HEAD'); const statusBefore = git(repo, 'status', '--porcelain');

  const state = fresh(); assignOptimizer(state, OPT1, 0); toImplement(state, rootDir, ['cand-a', 'cand-b']);
  const records = join(rootDir, 'records', 'experiments');
  const resultA = join(records, 'cand-a', 'result.json');
  const reg = { version: 1, branches: {
    'cand-a': { worktree: repo, branch: 'mi/cand-a', base, records: join(records, 'cand-a'), resultFile: resultA, createdAt: T0, round: 1, optimizer_id: OPT1, workerId: 'worker-a', startedAt: T0 + 1 },
    'cand-b': { worktree: repo, branch: 'mi/cand-b', base, records: join(records, 'cand-b'), resultFile: join(records, 'cand-b', 'result.json'), createdAt: T0, round: 1, optimizer_id: OPT1 },
    'old-round': { worktree: repo, branch: 'mi/old', base, resultFile: join(records, 'old', 'result.json'), round: 0 },
  } };
  saveRegistry(rootDir, reg);
  let s = syncRoundProgress(rootDir, state, undefined, { now: T0 + 2, live: id => (id === 'cand-a' ? true : undefined) });
  let r = readRoundProgress(rootDir, ROOT).rounds[0];
  assert.deepEqual(Object.keys(r.candidates).sort(), ['cand-a', 'cand-b'], 'only current-round branches');
  assert.equal(r.candidates['cand-a'].branch_state, 'running');
  assert.equal(r.candidates['cand-b'].branch_state, 'prepared');
  assert.equal(r.candidates['cand-a'].verdict, 'not-verified');
  assert.equal(s.candidates, 2);

  // Worker freezes a result; verifier records evidence for the same identity.
  const coSha = sha('co-cand-a');
  writeFile(resultA, JSON.stringify({ candidate_id: 'cand-a', status: 'FROZEN', summary: 'padded LDS', base_commit: base, commit, code_object_sha256: coSha, public_golden: 'pass' }));
  addEvidence(state, rootDir, { id: 'cand-a', commit, code_object_sha256: coSha }, 'PASS', 'VALID', 580);
  syncRoundProgress(rootDir, state, reg, { now: T0 + 3 });
  r = readRoundProgress(rootDir, ROOT).rounds[0];
  const a = r.candidates['cand-a'];
  assert.equal(a.base, base); assert.equal(a.result.commit, commit); assert.equal(a.result.code_object_sha256, coSha);
  assert.equal(a.frozen, true); assert.equal(a.branch_state, 'FROZEN'); assert.equal(a.worker_id, 'worker-a');
  assert.deepEqual(a.changed_files.sort(), ['kernel.hip', 'tile.h']); assert.equal(a.changed_files_total, 2);
  assert.equal(a.result.sha256, sha(readFileSync(resultA)));
  assert.deepEqual(a.verification, { correctness: 'PASS', measurement: 'VALID', mechanism: 'confirmed', verifier_id: VERIFIER, proof_sha256: state.evidence['cand-a'].proof.sha256, identity_matches_result: true });
  assert.equal(a.verdict, 'pass');
  assert.equal(r.candidates['cand-b'].changed_files, null); assert.equal(r.candidates['cand-b'].changed_files_error, 'no frozen commit reported');

  // Decision recorded later → chronological event; cand-b fails verification.
  reg.branches['cand-a'].decision = 'kept'; reg.branches['cand-a'].decisionAt = Date.now() + 60_000;
  reg.branches['cand-a'].history = [{ at: new Date(T0 + 4).toISOString(), decision: 'kept', note: 'verified' }];
  addEvidence(state, rootDir, cand('cand-b'), 'FAIL', 'NOT_RUN');
  syncRoundProgress(rootDir, state, reg, { now: T0 + 4 });
  r = readRoundProgress(rootDir, ROOT).rounds[0];
  assert.equal(r.candidates['cand-a'].decision, 'kept'); assert.equal(r.candidates['cand-a'].branch_state, 'kept');
  assert.equal(r.candidates['cand-b'].verdict, 'fail');
  const seqs = r.events.map(e => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y), 'events in chronological order');
  assert.ok(r.events.every((e, i) => i === 0 || e.at >= r.events[i - 1].at));
  const aState = r.events.filter(e => e.subject === 'candidate:cand-a:state').map(e => e.to);
  assert.deepEqual(aState, ['running', 'FROZEN', 'kept']);
  assert.deepEqual(r.events.filter(e => e.subject === 'candidate:cand-b:verdict').map(e => e.to), ['not-verified', 'fail']);

  // Branch removed from registry is kept in progress, marked as not present.
  delete reg.branches['cand-b'];
  syncRoundProgress(rootDir, state, reg, { now: T0 + 5 });
  r = readRoundProgress(rootDir, ROOT).rounds[0];
  assert.equal(r.candidates['cand-b'].registry_present, false);
  const md = readFileSync(progressPaths(rootDir, ROOT).markdown, 'utf8');
  assert.match(md, /## Candidates — stage1 round 1/);
  assert.match(md, /\| cand-a \| kept \| FROZEN \|/);
  assert.match(md, /PASS\/VALID\/confirmed/);
  // Read-only: the fixture repository is unchanged.
  assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore);
  assert.equal(git(repo, 'status', '--porcelain'), statusBefore);
});

test('private roots are isolated', () => {
  const rootDir = freshRoot();
  const a = fresh('root-A'); toImplement(a, rootDir, ['cand-a']);
  const b = fresh('root-B'); toImplement(b, rootDir, ['cand-b']);
  const file = writeFile(join(rootDir, 'wt-a', 'k.hip'), 'A code');
  recordMutation(rootDir, a, writeExec(file, 'a-1'), ok, { cwd: rootDir, now: T0 });
  syncRoundProgress(rootDir, a, null, { now: T0 + 1 });
  syncRoundProgress(rootDir, b, null, { now: T0 + 1 });
  // A writing B's progress file is excluded as plugin-owned, not recorded anywhere.
  assert.equal(recordMutation(rootDir, a, writeExec(progressPaths(rootDir, 'root-B').json, 'a-2'), ok, { cwd: rootDir }), null);
  const pa = readRoundProgress(rootDir, 'root-A'), pb = readRoundProgress(rootDir, 'root-B');
  assert.notEqual(pa.paths.dir, pb.paths.dir);
  assert.equal(pa.rounds[0].mutations.length, 1);
  assert.equal(pb.rounds[0].mutations.length, 0);
  assert.equal(pb.root_id, 'root-B');
  assert.ok(!readFileSync(pb.paths.markdown, 'utf8').includes('wt-a'));
  // A foreign index cannot be merged into another root.
  writeFileSync(pb.paths.json, readFileSync(pa.paths.json));
  assert.throws(() => syncRoundProgress(rootDir, b, null, { now: T0 + 2 }), /does not belong to root root-B/);
});

test('corrupt or missing progress history fails closed instead of being reset', () => {
  const rootDir = freshRoot();
  const state = fresh(); toImplement(state, rootDir, ['cand-a']);
  syncRoundProgress(rootDir, state, null, { now: T0 });
  const p = progressPaths(rootDir, ROOT);
  const roundFile = join(p.rounds, 'stage1-r0001.json');
  const saved = readFileSync(roundFile);
  writeFileSync(roundFile, '{not json');
  assert.throws(() => syncRoundProgress(rootDir, state, null, { now: T0 + 1 }), /Corrupt progress record/);
  assert.equal(readFileSync(roundFile, 'utf8'), '{not json', 'not overwritten');
  unlinkSync(roundFile);
  assert.throws(() => recordMutation(rootDir, state, writeExec(join(rootDir, 'x.txt'), 'c'), failed, { cwd: rootDir }), /is missing/);
  writeFileSync(roundFile, saved);
  assert.equal(syncRoundProgress(rootDir, state, null, { now: T0 + 2 }).changed, false);
});

test('markdown is a concise round table with code-modification and evidence status; updates are chronological', () => {
  const rootDir = freshRoot();
  const state = fresh(); assignOptimizer(state, OPT1, 0);
  syncRoundProgress(rootDir, state, null, { now: T0 });
  toImplement(state, rootDir, ['cand-a']);
  syncRoundProgress(rootDir, state, null, { now: T0 + 1 });
  const file = writeFile(join(rootDir, 'wt', 'k.hip'), 'v1');
  recordMutation(rootDir, state, writeExec(file, 'c1'), ok, { cwd: rootDir, candidateId: 'cand-a', now: T0 + 2 });
  recordMutation(rootDir, state, writeExec(join(rootDir, 'wt', 'other.hip'), 'c2'), failed, { cwd: rootDir, now: T0 + 3 });
  addEvidence(state, rootDir, cand('cand-a'), 'INCONCLUSIVE', 'NOT_RUN');
  syncRoundProgress(rootDir, state, null, { now: T0 + 4 });
  stopLoop(state, 'human_pause', 'human asked to pause');
  syncRoundProgress(rootDir, state, null, { now: T0 + 5 });
  const p = readRoundProgress(rootDir, ROOT);
  const md = readFileSync(p.paths.markdown, 'utf8');
  assert.match(md, /^# Round progress — root-session/);
  assert.match(md, /\| Phase \| Round \| Status \| Stage \| Optimizer \| Profile \| Proposals \| Candidates frozen\/total \| Files modified \(writes\) \| Failed writes \| Evidence pass\/fail\/inc \(valid timing\) \| Decision \|/);
  assert.match(md, /\| stage1 \| 1 \(current\) \| PAUSED \| STOP \| Model One \| observed \| 1 \| 0\/0 \| 1 \(1\) \| 1 \| 0\/0\/1 \(0\) \| — \|/);
  assert.match(md, /## Recent code mutations/);
  assert.match(md, /\| 1 \| .* \| stage1\/r1 \| optimizer-aaa \| cand-a \| write \| wt\/k\.hip \| [0-9a-f]{12} \| modified \|/);
  assert.match(md, /\| 2 \| .* \| wt\/other\.hip \| — \| failed \|/);
  assert.match(md, /control state \(state\.json\) stays authoritative/);
  assert.ok(md.split('\n').length < 40, 'concise');
  const r = p.rounds[0];
  assert.deepEqual(r.events.filter(e => e.subject === 'stage').map(e => e.to), ['PROFILE', 'IMPLEMENT_VERIFY', 'STOP']);
  assert.deepEqual(r.events.filter(e => e.subject === 'status').map(e => e.to), ['RUNNING', 'PAUSED']);
  assert.ok(r.events.every((e, i) => i === 0 || (e.seq > r.events[i - 1].seq && e.at >= r.events[i - 1].at)));
  assert.equal(p.current.stop.reason, 'human_pause');
  assert.ok(p.seq >= 5);
});
