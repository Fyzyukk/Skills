import test from 'node:test';
import assert from 'node:assert/strict';
import { planExploration } from './exploration-planner.mjs';

const hash = 'a'.repeat(64);
const candidate = (id, mechanismId, overrides = {}) => ({
  id, mechanismId, checkpointId: 'C2', checkpointIndexSha256: hash,
  score: 10, design: 'ready', designSha256: hash, leadDesignGate: 'ACCEPT',
  worktreePath: `worktrees/${id}`, writer: 'none', evidence: 'none', triage: 'none',
  writerSessionId: `writer-${id}`, evidenceOwnerSessionId: 'evidence-owner',
  codeObjectSha256: hash, actualPath: `kernel-${id}`, goldenDebugRevision: 'G1', ...overrides,
});
const run = (candidates, overrides = {}) => ({
  approved: true, scopeValid: true, checkpointId: 'C2', checkpointIndexSha256: hash,
  slots: { design: 3, writer: 2, triage: 2, evidence: 2 },
  budget: { experimentsRemaining: 3, verificationReserved: true, correctnessDebugRounds: 2 },
  golden: { established: true, revision: 'G1', sha256: hash },
  gpu: { authorized: false, parallelismVerified: false }, candidates, ...overrides,
});
const gpuOn = { gpu: { authorized: true, parallelismVerified: false } };
const types = result => result.actions.map(a => a.type);

test('with the golden established, writers must also finish golden debug before handoff', () => {
  const result = planExploration(run([candidate('A', 'memory'), candidate('B', 'occupancy')]));
  const writers = result.actions.filter(a => a.type === 'START_WRITER');
  assert.deepEqual(writers.map(a => a.candidateId), ['A', 'B']);
  assert.ok(writers.every(a => a.handoffBar === 'COMPILE_GPU_RUN_AND_GOLDEN_DEBUG'));
  assert.ok(writers.every(a => a.goldenRevision === 'G1'));
  assert.ok(result.actions.every(a => a.type !== 'PREPARE_INDEPENDENT_TESTS'));
});

test('before the golden exists, the handoff bar is compile + GPU run only', () => {
  const state = run([candidate('A', 'memory')]);
  state.golden = { established: false };
  const writer = planExploration(state).actions.find(a => a.type === 'START_WRITER');
  assert.equal(writer.handoffBar, 'COMPILE_AND_GPU_RUN');
  assert.equal(writer.goldenRevision, undefined);
});

test('candidate frozen before the golden goes back for golden debug, not to Evidence', () => {
  const result = planExploration(run([candidate('A', 'memory',
    { writer: 'frozen', goldenDebugRevision: undefined })], gpuOn));
  assert.deepEqual(result.actions, [{ type: 'START_GOLDEN_DEBUG', candidateId: 'A',
    gpu: false, goldenRevision: 'G1' }]);
});

test('a revised golden sends frozen candidates back for golden debug again', () => {
  const result = planExploration(run([candidate('A', 'memory',
    { writer: 'frozen', goldenDebugRevision: 'G0' })], gpuOn));
  assert.deepEqual(types(result), ['START_GOLDEN_DEBUG']);
});

test('Evidence Owner gets no work before the writer has frozen a candidate', () => {
  const result = planExploration(run([candidate('A', 'memory', { writer: 'running' })], gpuOn));
  assert.ok(!types(result).includes('REQUEST_PERF_EVALUATION'));
});

test('frozen candidate is judged (hidden gate) then timed while another writer works', () => {
  const result = planExploration(run([
    candidate('A', 'memory', { writer: 'frozen' }),
    candidate('B', 'occupancy', { writer: 'running' }),
  ], gpuOn));
  const perf = result.actions.filter(a => a.type === 'REQUEST_PERF_EVALUATION');
  assert.deepEqual(perf.map(a => a.candidateId), ['A']);
  assert.deepEqual(perf[0].steps, ['HIDDEN_GATE', 'TIMING']);
  assert.equal(perf[0].goldenRevision, 'G1');
  assert.equal(perf[0].resourceMode, 'SERIAL_QUEUE_ONLY');
});

test('no correctness judgment before the golden is established', () => {
  const state = run([candidate('A', 'memory', { writer: 'frozen' })], gpuOn);
  state.golden = { established: false };
  const result = planExploration(state);
  assert.equal(result.status, 'WAIT_GOLDEN');
  assert.ok(!types(result).includes('REQUEST_PERF_EVALUATION'));
});

test('gate FAIL goes back to the Implementor first, not to the Lead', () => {
  const result = planExploration(run([candidate('A', 'memory', { writer: 'frozen', evidence: 'gate_fail' })], gpuOn));
  assert.deepEqual(result.actions, [{ type: 'START_CORRECTNESS_DEBUG', candidateId: 'A',
    gpu: false, round: 1, goldenRevision: 'G1' }]);
});

test('second gate FAIL still returns to the Implementor while rounds remain', () => {
  const result = planExploration(run([candidate('A', 'memory',
    { writer: 'frozen', evidence: 'gate_fail', correctnessDebugRoundsUsed: 1 })]));
  assert.deepEqual(types(result), ['START_CORRECTNESS_DEBUG']);
  assert.equal(result.actions[0].round, 2);
});

test('gate FAIL after the debug rounds are spent is reported to the Lead', () => {
  const result = planExploration(run([candidate('A', 'memory',
    { writer: 'frozen', evidence: 'gate_fail', correctnessDebugRoundsUsed: 2 })]));
  assert.deepEqual(result.actions, [{ type: 'LEAD_TRIAGE', candidateId: 'A', gpu: false,
    owner: 'lead', source: 'DEBUG_ROUNDS_SPENT' }]);
});

test('Implementor that cannot build/run or gives up reports to the Lead', () => {
  const result = planExploration(run([candidate('A', 'memory', { writer: 'needs_triage' })]));
  assert.deepEqual(result.actions, [{ type: 'LEAD_TRIAGE', candidateId: 'A', gpu: false,
    owner: 'lead', source: 'IMPLEMENTOR' }]);
});

test('correctness debug uses a writer slot and blocks the mechanism', () => {
  const result = planExploration(run([
    candidate('A', 'memory', { writer: 'debugging' }),
    candidate('B', 'memory', { score: 9 }),
    candidate('C', 'compute', { score: 8 }),
  ], { slots: { design: 3, writer: 1, triage: 2, evidence: 2 } }));
  assert.ok(!types(result).includes('START_WRITER'));
});

test('Lead triage already running is not requested twice', () => {
  const result = planExploration(run([candidate('A', 'memory', { writer: 'needs_triage', triage: 'running' })]));
  assert.ok(!types(result).includes('LEAD_TRIAGE'));
});

test('without GPU permission writers still start but no perf evaluation is requested', () => {
  const result = planExploration(run([candidate('A', 'memory'),
    candidate('B', 'occupancy', { writer: 'frozen' })]));
  assert.ok(types(result).includes('START_WRITER'));
  assert.ok(!result.actions.some(a => a.gpu === true));
});

test('duplicate mechanism does not create a filler writer or design', () => {
  const result = planExploration(run([candidate('A', 'memory', { score: 10 }),
    candidate('B', 'memory', { score: 9 }),
    candidate('C', 'compute', { design: 'queued', score: 8 })]));
  assert.deepEqual(result.actions.filter(a => a.type === 'START_WRITER').map(a => a.candidateId), ['A']);
  assert.deepEqual(result.actions.filter(a => a.type === 'START_DESIGN').map(a => a.candidateId), ['C']);
});

test('initial approved scope requests Architect ideas automatically', () => {
  const result = planExploration(run([]));
  assert.deepEqual(result.actions, [{ type: 'REQUEST_ARCHITECT_IDEAS', slots: 3, gpu: false }]);
  assert.equal(planExploration(run([], { approved: false })).status, 'NEEDS_G0_G1');
});

test('missing gate+timing reserve or debug-round budget is an invalid plan', () => {
  const noReserve = run([candidate('A', 'memory')]);
  noReserve.budget.verificationReserved = false;
  assert.equal(planExploration(noReserve).status, 'INVALID_PLAN');
  const noRounds = run([candidate('A', 'memory')]);
  delete noRounds.budget.correctnessDebugRounds;
  assert.equal(planExploration(noRounds).status, 'INVALID_PLAN');
});

test('author cannot be the Evidence Owner who judges its binary', () => {
  const result = planExploration(run([candidate('A', 'memory', {
    writer: 'frozen', writerSessionId: 'implA', evidenceOwnerSessionId: 'implA',
  })], { gpu: { authorized: true, parallelismVerified: true, maxConcurrent: 2 } }));
  assert.deepEqual(result, { status: 'SELF_CERTIFICATION', actions: [] });
});

test('missing D1-D3 Lead gate or duplicate worktree blocks parallel writers', () => {
  assert.equal(planExploration(run([candidate('A', 'memory', { leadDesignGate: 'PENDING' })])).status,
    'MISSING_D1_D3_GATE');
  assert.equal(planExploration(run([candidate('A', 'memory'),
    candidate('B', 'occupancy', { worktreePath: 'worktrees/A' })])).status,
    'WORKTREE_CONFLICT');
});

test('perf evaluation requires an exact frozen binary identity', () => {
  const state = run([candidate('A', 'memory', { writer: 'frozen', codeObjectSha256: undefined })], gpuOn);
  assert.equal(planExploration(state).status, 'MISSING_FROZEN_IDENTITY');
});

test('GPU perf requests stay serial when per-card lock is unverified', () => {
  const ready = [candidate('A', 'memory', { writer: 'frozen' }),
    candidate('B', 'occupancy', { writer: 'frozen' })];
  assert.equal(planExploration(run(ready, gpuOn)).actions.filter(a => a.gpu).length, 1);
  const concurrent = planExploration(run(ready, {
    gpu: { authorized: true, parallelismVerified: true, maxConcurrent: 2 },
  }));
  assert.equal(concurrent.actions.filter(a => a.gpu).length, 2);
});

test('older boards without a triage cap fall back to the design cap', () => {
  const state = run([candidate('A', 'memory', { writer: 'needs_triage' })]);
  delete state.slots.triage;
  assert.deepEqual(types(planExploration(state)), ['LEAD_TRIAGE']);
});
