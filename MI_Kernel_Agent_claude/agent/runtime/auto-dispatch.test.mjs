import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sha256, loadContinuity } from './continuity-state.mjs';
import { loadRoleState } from './role-continuity.mjs';
import { seal } from './seal.mjs';
import { dispatchReadyChildren, recoverPendingLaunches } from './auto-dispatch.mjs';
import { apply } from './dsh-plugin.mjs';

const goal = 'Explore two independent kernel designs';
const put = (root, path, text) => {
  const file = join(root, path);
  mkdirSync(resolve(file, '..'), { recursive: true });
  writeFileSync(file, text, 'utf8');
};
const read = (root, path) => JSON.parse(readFileSync(join(root, path), 'utf8'));

function fixture(t, { corruptBoard = false } = {}) {
  const root = mkdtempSync(resolve('agent/runtime/auto-dispatch-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ownerId = 'writer-owner';
  put(root, 'records/goal.md', `# Goal\n${goal}\n`);
  put(root, 'records/checkpoints.md', '# Active: C1\n');
  put(root, 'records/approvals/G1.md', 'Approved CPU-only two candidate test\nAutonomous CPU delegation: APPROVED run=r1\n');
  put(root, 'evidence/runs/r1/checkpoints/C1.md', '# C1 active\n');
  const checkpointSha = sha256(readFileSync(join(root, 'records/checkpoints.md')));
  const approvalSha = sha256(readFileSync(join(root, 'records/approvals/G1.md')));
  const candidates = ['A', 'B'].map((id, i) => ({ id, mechanismId: i ? 'occupancy' : 'memory',
    score: 10 - i, design: 'ready', designSha256: 'a'.repeat(64), leadDesignGate: 'ACCEPT',
    worktreePath: `worktrees/${id}`, writer: 'none', evidence: 'none', checkpointId: 'C1',
    checkpointIndexSha256: checkpointSha, writerSessionId: ownerId,
    evidenceOwnerSessionId: 'evidence-owner', codeObjectSha256: 'b'.repeat(64),
    actualPath: `kernel-${id}` }));
  const board = { format: 1, approved: true, scopeValid: true, baselineValidated: true,
    approvalSha256: approvalSha, checkpointId: 'C1', checkpointIndexSha256: checkpointSha,
    slots: { design: 2, writer: 2, evidence: 2 },
    budget: { experimentsRemaining: 2, verificationReserved: true, correctnessDebugRounds: 2 },
    golden: { established: true, revision: 'G1', sha256: 'c'.repeat(64) },
    candidates, gpu: { authorized: false, parallelismVerified: false },
    bringUpGpu: { authorized: true, wrapper: 'tools/gpu-reserve.ps1 -Card auto --' }, tasks: [] };
  for (const id of ['A', 'B']) {
    const path = `records/task-packets/${id}.md`;
    const prompt = `CPU-only write kernel ${id} within worktrees/${id}; do not run GPU`;
    put(root, path, prompt);
    board.tasks.push({ type: 'START_WRITER', candidateId: id, ownerSessionId: ownerId,
      localId: id, branchId: `${ownerId}/${id}`, provider: 'spawn',
      description: `implement design ${id}`, dependencies: [], localDependencies: [],
      writeScopes: [`worktrees/${id}`],
      prompt: { path, sha256: sha256(Buffer.from(prompt)) } });
  }
  const boardText = JSON.stringify(board, null, 2) + '\n';
  put(root, 'records/auto-exploration.json', boardText);
  const ids = board.tasks.map(task => task.branchId);
  const leadLedger = `# Lead ledger\nauto-exploration-board-sha256: ${sha256(Buffer.from(boardText))}\n${ids.map(id => `${id} planned`).join('\n')}\n`;
  const roleLedger = `# Writer branches\n${ids.map(id => `${id} planned`).join('\n')}\n`;
  put(root, 'records/branch-ledger.md', leadLedger);
  const planned = id => ({ id, status: 'planned', executionMode: 'continuable',
    ownerSessionId: ownerId, checkpointId: 'C1', checkpointIndexSha256: checkpointSha,
    dependencies: [] });
  put(root, 'records/branches-state.json', JSON.stringify({ format: 1, branches: ids.map(planned) }));
  put(root, `records/roles/${ownerId}/branch-ledger.md`, roleLedger);
  put(root, `records/roles/${ownerId}/branches-state.json`, JSON.stringify({ format: 1,
    ownerSessionId: ownerId, revision: 1, checkpointIndexSha256: checkpointSha,
    ledgerSha256: sha256(Buffer.from(roleLedger)), branches: ids.map(id => {
      const { ownerSessionId: _owner, ...local } = planned(id); return local;
    }) }));
  seal(root, { action: 'init', runId: 'r1', objective: goal, checkpointId: 'C1',
    checkpointRecord: 'evidence/runs/r1/checkpoints/C1.md', approval: 'records/approvals/G1.md' });
  if (corruptBoard) put(root, 'records/auto-exploration.json', boardText.replace('memory', 'compute'));
  const catalog = [];
  const owner = { id: ownerId };
  const ctx = { subagents: { startContinuable: async spec => {
    const childId = `child-${catalog.length + 1}`;
    assert.equal(spec.provider, 'spawn');
    assert.equal(spec.label, `MI:${ownerId}/${catalog.length ? 'B' : 'A'}`);
    assert.equal(spec.request.parent, owner);
    // Writers own bring-up: they get a shell for build and dev-subset runs,
    // routed through the approved per-card wrapper, never the profiler.
    assert.equal(spec.request.toolFilter.allow.includes('pwsh'), true);
    const text = spec.request.prompt[0].text;
    assert.match(text, /COMPILES and RUNS ON THE GPU/);
    assert.match(text, /You do not judge correctness/);
    assert.match(text, /BEFORE handing off you MUST run the public golden cases/);
    assert.match(text, /revision G1/);
    assert.match(text, /gpu-reserve\.ps1/);
    assert.match(text, /No rocprof\/ATT\/PMC/);
    assert.match(text, /never read the hidden gate set/);
    catalog.push({ id: childId, owner: ownerId, mode: 'continuable', activity: 'running' });
    return { childId };
  } } };
  const observe = async () => {
    const leadState = loadContinuity(root, { liveJobs: [], childCatalog: catalog });
    const roleState = loadRoleState(root, ownerId, leadState, [], leadState.branches, catalog);
    return { leadState, roleState };
  };
  return { root, ownerId, catalog, ctx, owner, observe };
}

test('one approved teammate launches and registers two continuable CPU children concurrently', async t => {
  const f = fixture(t);
  const result = await dispatchReadyChildren({ ctx: f.ctx, taskRoot: f.root,
    owner: f.owner, observe: f.observe, maxPerStep: 2 });
  assert.equal(result.length, 2);
  assert.equal(f.catalog.length, 2);
  assert.deepEqual(result.map(row => row.childSessionId), ['child-1', 'child-2']);
  assert.deepEqual(read(f.root, 'records/branches-state.json').branches.map(row => row.status), ['running', 'running']);
  assert.deepEqual(read(f.root, `records/roles/${f.ownerId}/branches-state.json`).branches.map(row => row.childSessionId), ['child-1', 'child-2']);
  assert.equal((await f.observe()).roleState.branches.length, 2);
});

test('opt-in teammate pre-step actually creates two registered continuable children', async t => {
  const f = fixture(t);
  const lead = { id: 'lead', session: { header: { cwd: f.root }, snapshotEvents: () => [] } };
  const member = { ...f.owner, session: { header: { cwd: f.root }, snapshotEvents: () => [] } };
  const hooks = new Map();
  const pluginCtx = {
    ...f.ctx,
    on: (name, listener) => hooks.set(name, listener),
    logger: { warn: warning => { throw new Error(warning); } },
    goals: { get: () => ({ phase: 'active', objective: goal }) },
    jobs: { list: () => [] },
    agents: { get: id => f.catalog.some(row => row.id === id) ? { status: 'running' } : undefined },
    agentTeams: {
      tryMembership: agent => agent === member
        ? { role: 'teammate', root: lead, name: 'implementor' }
        : { role: 'lead', root: lead, name: 'lead' },
      listMembers: () => [{ id: 'lead', role: 'lead' }, { id: f.ownerId, role: 'teammate' }],
    },
  };
  pluginCtx.subagents.listChildren = async id => id === f.ownerId
    ? f.catalog.map(row => ({ id: row.id, mode: 'continuable' })) : [];
  // Ensure the fake provider receives this exact teammate's live Agent.
  f.owner = member;
  pluginCtx.subagents.startContinuable = async spec => {
    assert.equal(spec.request.parent, member);
    const id = `child-${f.catalog.length + 1}`;
    f.catalog.push({ id, owner: f.ownerId, mode: 'continuable', activity: 'running' });
    return { childId: id };
  };
  apply(pluginCtx, { taskRoot: f.root, sessionWorkspace: f.root,
    autoDispatch: true, maxAutoChildrenPerStep: 2 });
  const pre = hooks.get('agent/pre-step');
  const result = await pre({ agent: member, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
  assert.equal(f.catalog.length, 2);
  assert.equal(read(f.root, 'records/branches-state.json').branches.filter(row => row.status === 'running').length, 2);
  assert.match(result.messages[0].content[0].text, /child-2/);
  const toolGate = hooks.get('tools/pre-execute');
  const denied = await toolGate({ agent: member, name: 'subagent', arguments: {
    description: 'untracked child', prompt: 'do not launch',
  } }, async () => ({ kind: 'allow' }));
  assert.equal(denied.kind, 'deny');
  assert.match(denied.reason, /Automatic CPU delegation owns subagent dispatch/);
});

test('Lead wakes one inactive approved owner once per pinned board so teammate can auto-dispatch', async t => {
  const f = fixture(t);
  const lead = { id: 'lead', session: { header: { cwd: f.root }, snapshotEvents: () => [] } };
  const inbox = [];
  const hooks = new Map();
  const ctx = {
    subagents: { listChildren: async () => [] }, agents: { get: () => undefined },
    jobs: { list: () => [] }, goals: { get: () => ({ phase: 'active', objective: goal }) },
    on: (name, fn) => hooks.set(name, fn), logger: { warn: error => { throw new Error(error); } },
    agentTeams: {
      tryMembership: agent => agent === lead ? { role: 'lead', root: lead, name: 'lead' } : undefined,
      listMembers: () => [{ id: 'lead', name: 'lead', role: 'lead', status: 'running' },
        { id: f.ownerId, name: 'implementor', role: 'teammate', status: 'inactive' }],
      sendMessage: async (_lead, request) => { inbox.push(request); return { status: 'queued', messageId: 'm1' }; },
    },
  };
  apply(ctx, { taskRoot: f.root, sessionWorkspace: f.root, autoDispatch: true });
  const pre = hooks.get('agent/pre-step');
  await pre({ agent: lead, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].target, 'implementor');
  await pre({ agent: lead, step: 2 }, async () => ({ kind: 'enter', messages: [] }));
  assert.equal(inbox.length, 1); // do not flood a child with duplicate wakeups
});

test('crash after child admission recovers exact session without creating a duplicate', async t => {
  const f = fixture(t);
  const branchId = `${f.ownerId}/A`;
  const board = read(f.root, 'records/auto-exploration.json');
  const intent = { format: 1, branchId, label: `MI:${branchId}`, status: 'STARTING',
    ownerSessionId: f.ownerId, provider: 'spawn',
    checkpointIndexSha256: board.checkpointIndexSha256,
    promptSha256: board.tasks[0].prompt.sha256 };
  put(f.root, `records/launch-intents/${f.ownerId}/A.json`, JSON.stringify(intent));
  f.catalog.push({ id: 'crash-child', owner: f.ownerId, mode: 'continuable', activity: 'inactive' });
  f.ctx.subagents.listChildren = async () => [{ id: 'crash-child', mode: 'continuable', label: intent.label }];
  f.ctx.subagents.startContinuable = async () => { throw new Error('duplicate spawn forbidden'); };
  const observeExcluding = async childId => {
    const catalog = f.catalog.filter(row => row.id !== childId);
    const leadState = loadContinuity(f.root, { liveJobs: [], childCatalog: catalog });
    return { leadState, roleState: loadRoleState(f.root, f.ownerId,
      leadState, [], leadState.branches, catalog) };
  };
  const result = await recoverPendingLaunches({ ctx: f.ctx, taskRoot: f.root,
    owner: f.owner, observeExcluding });
  assert.deepEqual(result, [{ branchId, childSessionId: 'crash-child' }]);
  assert.equal(read(f.root, `records/launch-intents/${f.ownerId}/A.json`).status, 'REGISTERED');
  assert.equal(read(f.root, 'records/branches-state.json').branches[0].childSessionId, 'crash-child');
  assert.equal((await f.observe()).roleState.branches[0].status, 'running');
});

test('missing human-approved autonomous delegation prevents all child creation', async t => {
  const f = fixture(t);
  put(f.root, 'records/approvals/G1.md', 'Approved goal but not child delegation\n');
  await assert.rejects(() => dispatchReadyChildren({ ctx: f.ctx, taskRoot: f.root,
    owner: f.owner, observe: f.observe }), /STALE_FILE|APPROVAL_REQUIRED/);
  assert.equal(f.catalog.length, 0);
});

test('tampering with Lead-pinned board prevents child creation', async t => {
  const f = fixture(t, { corruptBoard: true });
  await assert.rejects(() => dispatchReadyChildren({ ctx: f.ctx, taskRoot: f.root,
    owner: f.owner, observe: f.observe }), /does not pin exact auto-exploration board/);
  assert.equal(f.catalog.length, 0);
});

test('a failed DSH start leaves an immutable intent and never guesses a child id', async t => {
  const f = fixture(t);
  f.ctx.subagents.startContinuable = async () => { throw new Error('provider unavailable'); };
  await assert.rejects(() => dispatchReadyChildren({ ctx: f.ctx, taskRoot: f.root,
    owner: f.owner, observe: f.observe }), /provider unavailable/);
  assert.equal(f.catalog.length, 0);
  await assert.rejects(() => dispatchReadyChildren({ ctx: f.ctx, taskRoot: f.root,
    owner: f.owner, observe: f.observe }), /launch intent .* exists/);
});
