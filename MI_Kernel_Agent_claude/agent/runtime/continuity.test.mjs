import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ContinuityError, loadContinuity, sha256 } from './continuity-state.mjs';
import { seal } from './seal.mjs';
import { apply } from './dsh-plugin.mjs';
import { loadRoleState } from './role-continuity.mjs';
import { verifyCheckpointReview } from './checkpoint-review-gate.mjs';
import { observeDirectChildren } from './observe-children.mjs';

const OBJECTIVE = 'Produce evidence-backed kernel examples';

function fixture(t) {
  const root = mkdtempSync(resolve('agent/runtime/continuity-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => {
    const file = join(root, path);
    mkdirSync(resolve(file, '..'), { recursive: true });
    writeFileSync(file, text, 'utf8');
  };
  put('records/goal.md', `# Goal\n${OBJECTIVE}\n`);
  put('records/checkpoints.md', '# Active: C1\n');
  put('records/branch-ledger.md', '# Lead branch ledger\n(no branches)\n');
  put('records/branches-state.json', JSON.stringify({ format: 1, branches: [] }));
  put('records/approvals/G1.md', 'Approved exact goal and spec\n');
  put('evidence/runs/r1/checkpoints/C1.md', '# C1 active\n');
  const start = () => seal(root, { action: 'init', runId: 'r1', objective: OBJECTIVE,
    checkpointId: 'C1', checkpointRecord: 'evidence/runs/r1/checkpoints/C1.md',
    approval: 'records/approvals/G1.md' });
  return { root, put, start };
}

function hasCode(code) {
  return error => error instanceof ContinuityError && error.code === code;
}

test('sealed state survives a cold reload and refuses a stale checkpoint', t => {
  const { root, put, start } = fixture(t);
  const state = start();
  assert.equal(state.revision, 1);
  assert.equal(loadContinuity(root, { liveJobs: [] }).activeCheckpoint.id, 'C1');
  put('records/checkpoints.md', '# Active: C2\n');
  assert.throws(() => loadContinuity(root, { liveJobs: [] }), hasCode('STALE_FILE'));
});

test('an open branch must match the current checkpoint and a real live job', t => {
  const { root, put, start } = fixture(t);
  const initial = start();
  put('records/branches/A.md', '# A: still running\n');
  put('records/branch-ledger.md', '# Lead branch ledger\nA running\n');
  put('records/branches-state.json', JSON.stringify({ format: 1, branches: [{
    id: 'A', status: 'running', ownerSessionId: 'teammate-1', jobId: 'subagent-1',
    checkpointId: 'C1', checkpointIndexSha256: initial.checkpointIndex.sha256,
    dependencies: [], record: { path: 'records/branches/A.md' },
  }] }));
  const updated = seal(root, { action: 'refresh' });
  assert.equal(updated.branches[0].record.sha256, sha256(readFileSync(join(root, 'records/branches/A.md'))));
  const live = [{ id: 'subagent-1', owner: 'teammate-1', status: 'running' }];
  assert.equal(loadContinuity(root, { liveJobs: live }).branches[0].id, 'A');
  assert.throws(() => loadContinuity(root, { liveJobs: [] }), hasCode('UNKNOWN_JOB'));
  assert.throws(() => loadContinuity(root, { liveJobs: [...live,
    { id: 'subagent-2', owner: 'teammate-1', status: 'running' }] }), hasCode('UNTRACKED_JOB'));
  put('records/checkpoints.md', '# Active: C2\n');
  put('evidence/runs/r1/checkpoints/C2.md', '# C2 active\n');
  assert.throws(() => seal(root, { action: 'refresh', checkpointId: 'C2',
    checkpointRecord: 'evidence/runs/r1/checkpoints/C2.md' }), hasCode('STALE_BRANCH'));
});

test('continuable child session catalog, not jobs Task, drives live branch continuity', t => {
  const { root, put, start } = fixture(t);
  const initial = start();
  const owner = 'teammate-1';
  const id = `${owner}/A`;
  const child = { id: 'session-child-1', owner, mode: 'continuable', activity: 'running' };
  put('records/branch-ledger.md', `# Lead branch ledger\n${id} running\n`);
  put(`records/branches/${id}.md`, '# A running\n');
  put('records/branches-state.json', JSON.stringify({ format: 1, branches: [{
    id, status: 'running', executionMode: 'continuable', childSessionId: child.id,
    ownerSessionId: owner, checkpointId: 'C1', checkpointIndexSha256: initial.checkpointIndex.sha256,
    dependencies: [], record: { path: `records/branches/${id}.md` },
  }] }));
  seal(root, { action: 'refresh' });
  assert.equal(loadContinuity(root, { liveJobs: [], childCatalog: [child] }).branches[0].childSessionId, child.id);
  assert.equal(loadContinuity(root, { liveJobs: [], childCatalog: [{ ...child, activity: 'inactive' }] }).branches[0].status, 'running');
  assert.throws(() => loadContinuity(root, { liveJobs: [], childCatalog: [] }), hasCode('UNKNOWN_CHILD'));
  assert.throws(() => loadContinuity(root, { liveJobs: [], childCatalog: [{ ...child, owner: 'another' }] }), hasCode('UNKNOWN_CHILD'));
  put('records/branches-state.json', JSON.stringify({ format: 1, branches: [{
    id, status: 'running', jobId: child.id, ownerSessionId: owner,
    checkpointId: 'C1', checkpointIndexSha256: initial.checkpointIndex.sha256, dependencies: [],
  }] }));
  // Seal uses structural stand-ins, not observed jobs. The plugin's runtime
  // check rejects this bogus Task identity against DSH's actual catalogs.
  seal(root, { action: 'refresh' });
  assert.throws(() => loadContinuity(root, { liveJobs: [], childCatalog: [child] }), hasCode('UNKNOWN_JOB'));
});

test('direct-child observation excludes Team roster members and preserves inactive continuable sessions', async () => {
  const ctx = {
    subagents: { listChildren: async id => id === 'lead' ? [
      { id: 'teammate-1', mode: 'continuable' }, { id: 'plain-child', mode: 'continuable' },
      { id: 'one-shot-child', mode: 'one-shot' },
    ] : [] },
    agents: { get: id => id === 'plain-child' ? { status: 'idle' } : undefined },
  };
  assert.deepEqual(await observeDirectChildren(ctx, ['lead', 'teammate-1'], new Set(['teammate-1'])), [
    { id: 'plain-child', owner: 'lead', mode: 'continuable', activity: 'inactive' },
  ]);
  await assert.rejects(() => observeDirectChildren({ ...ctx, subagents: { listChildren: async () => {
    throw new Error('catalog unavailable');
  } } }, ['lead']), /catalog unavailable/);
});

test('a refresh cannot silently remove an already recorded branch', t => {
  const { root, put, start } = fixture(t);
  const initial = start();
  put('records/branches/A.md', '# A completed\n');
  put('records/branch-ledger.md', '# Lead branch ledger\nA completed\n');
  put('records/branches-state.json', JSON.stringify({ format: 1, branches: [{
    id: 'A', status: 'completed', checkpointId: 'C1',
    checkpointIndexSha256: initial.checkpointIndex.sha256, dependencies: [],
    record: { path: 'records/branches/A.md' },
  }] }));
  seal(root, { action: 'refresh' });
  put('records/branches-state.json', JSON.stringify({ format: 1, branches: [] }));
  assert.throws(() => seal(root, { action: 'refresh' }), hasCode('LOST_BRANCH'));
});

test('a goal edit without a changed human approval cannot be resealed', t => {
  const { root, put, start } = fixture(t);
  start();
  put('records/goal.md', `# Goal\n${OBJECTIVE}\nNew acceptance threshold\n`);
  assert.throws(() => seal(root, { action: 'refresh' }), hasCode('APPROVAL_REQUIRED'));
});

test('the plugin re-injects after compaction and blocks stale tool dispatch', async t => {
  const { root, put, start } = fixture(t);
  start();
  const hooks = new Map();
  const events = [];
  const warnings = [];
  const agent = { id: 'lead', session: {
    header: { cwd: root }, snapshotEvents: () => events,
  } };
  const ctx = {
    agentTeams: { tryMembership: () => ({ role: 'lead' }), listMembers: () => [
      { id: 'lead' }, { id: 'architect-1', name: 'architect', target: 'known-architect-target' },
    ] },
    jobs: { list: () => [] },
    subagents: { listChildren: async () => [] },
    agents: { get: () => undefined },
    goals: { get: () => ({ phase: 'active', objective: OBJECTIVE }) },
    on: (event, fn) => { hooks.set(event, fn); },
    logger: { warn: warning => warnings.push(warning) },
  };
  apply(ctx, { taskRoot: root, sessionWorkspace: root });
  const pre = hooks.get('agent/pre-step');
  const next = () => Promise.resolve({ kind: 'enter', messages: [] });
  const first = await pre({ agent, step: 1 }, next);
  assert.equal(first.messages.length, 1);
  assert.match(first.messages[0].content[0].text, /Active checkpoint: C1/);
  const second = await pre({ agent, step: 2 }, next);
  assert.equal(second.messages.length, 0);
  events.push({ type: 'compaction/end', seq: 200, data: { turn: 2 } });
  const afterCompact = await pre({ agent, step: 2 }, next);
  assert.equal(afterCompact.messages.length, 1);
  put('records/branch-ledger.md', '# Changed without sealing\n');
  const recovery = await pre({ agent, step: 3 }, next);
  assert.equal(recovery.kind, 'enter');
  assert.match(recovery.messages.at(-1).content[0].text, /mi-kernel-continuity-blocked/);
  const gate = hooks.get('tools/pre-execute');
  const allow = () => Promise.resolve({ kind: 'allow' });
  const blocked = await gate({ agent, name: 'spawn_teammate' }, allow);
  assert.equal(blocked.kind, 'deny');
  assert.match(blocked.reason, /STALE_FILE/);
  assert.equal((await gate({ agent, name: 'edit', arguments: {
    file_path: join(root, 'records/branch-ledger.md'),
  } }, allow)).kind, 'allow');
  assert.equal((await gate({ agent, name: 'pwsh', arguments: {
    command: 'arbitrary shell command', workdir: root,
  } }, allow)).kind, 'deny');
  assert.equal((await gate({ agent, name: 'send_message', arguments: {
    target: 'known-architect-target', message: 'Reconcile owned child job IDs',
  } }, allow)).kind, 'allow');
  assert.equal((await gate({ agent, name: 'send_message', arguments: {
    target: 'unknown-target', message: 'Cannot add a new owner during repair',
  } }, allow)).kind, 'deny');
  seal(root, { action: 'refresh' });
  assert.equal((await gate({ agent, name: 'spawn_teammate' }, allow)).kind, 'allow');
  assert.ok(warnings.length >= 2);
});

test('a plugin without explicit scope fails rather than silently disabling enforcement', () => {
  assert.throws(() => apply({ on() {} }, {}), /taskRoot and sessionWorkspace/);
});

test('Lead branch binds the dispatching role ledger hash and branch ID', t => {
  const { root, put, start } = fixture(t);
  const first = start();
  const branchId = 'teammate-1/A';
  const rolePath = 'records/roles/teammate-1/branch-ledger.md';
  const text = `# Architect branches\n${branchId} ready\n`;
  put(rolePath, text);
  put(`records/branches/${branchId}.md`, `# ${branchId} ready\n`);
  put('records/branch-ledger.md', `# Lead branch ledger\n${branchId} ready\n`);
  put('records/branches-state.json', JSON.stringify({ format: 1, branches: [{
    id: branchId, status: 'ready-for-downstream', ownerSessionId: 'teammate-1',
    checkpointId: 'C1', checkpointIndexSha256: first.checkpointIndex.sha256,
    dependencies: [], record: { path: `records/branches/${branchId}.md` },
    roleLedger: { path: rolePath, sha256: sha256(Buffer.from(text)) },
  }] }));
  seal(root, { action: 'refresh' });
  assert.equal(loadContinuity(root, { liveJobs: [] }).branches[0].id, branchId);
  put(rolePath, '# Architect branches\n(no branches)\n');
  assert.throws(() => loadContinuity(root, { liveJobs: [] }), hasCode('STALE_FILE'));
});

test('a role ledger refuses wrong owner, stale hash and untracked live child', t => {
  const { root, put, start } = fixture(t);
  const lead = start();
  const id = 'teammate-1';
  const base = `records/roles/${id}`;
  const ledger = '# Architect branch ledger\n(no children)\n';
  put(`${base}/branch-ledger.md`, ledger);
  const project = { format: 1, revision: 1, ownerSessionId: id,
    checkpointIndexSha256: lead.checkpointIndex.sha256,
    ledgerSha256: sha256(Buffer.from(ledger)), branches: [] };
  put(`${base}/branches-state.json`, JSON.stringify(project));
  assert.equal(loadRoleState(root, id, lead, []).branches.length, 0);
  assert.throws(() => loadRoleState(root, '../lead', lead, []), hasCode('UNSAFE_PATH'));
  put(`${base}/branches-state.json`, JSON.stringify({ ...project, ownerSessionId: 'other' }));
  assert.throws(() => loadRoleState(root, id, lead, []), hasCode('INVALID_STATE'));
  put(`${base}/branches-state.json`, JSON.stringify(project));
  put(`${base}/branch-ledger.md`, `${ledger}A was launched\n`);
  assert.throws(() => loadRoleState(root, id, lead, []), hasCode('STALE_FILE'));
  put(`${base}/branch-ledger.md`, ledger);
  const live = [{ id: 'child-1', owner: id, status: 'running' }];
  assert.throws(() => loadRoleState(root, id, lead, live), hasCode('UNTRACKED_JOB'));
  assert.throws(() => loadRoleState(root, id, lead, [], [
    { id: `${id}/A`, ownerSessionId: id, status: 'completed' },
  ]), hasCode('LOST_BRANCH'));
});

test('teammate compaction reloads its owned branches and blocks lost child tracking', async t => {
  const { root, put, start } = fixture(t);
  const leadState = start();
  const id = 'teammate-1';
  const branchId = `${id}/A`;
  const base = `records/roles/${id}`;
  const events = [];
  const jobs = [];
  const lead = { id: 'lead', session: { header: { cwd: root }, snapshotEvents: () => events } };
  const teammate = { id, session: { header: { cwd: root }, snapshotEvents: () => events } };
  const ledger = text => put(`${base}/branch-ledger.md`, text);
  const project = (text, branches, revision) => put(`${base}/branches-state.json`, JSON.stringify({
    format: 1, ownerSessionId: id, revision,
    checkpointIndexSha256: leadState.checkpointIndex.sha256,
    ledgerSha256: sha256(Buffer.from(text)), branches,
  }));
  ledger('# Architect branches\n(none)\n');
  project('# Architect branches\n(none)\n', [], 1);
  const hooks = new Map();
  const ctx = {
    agentTeams: {
      tryMembership: agent => agent === teammate
        ? { role: 'teammate', root: lead, name: 'architect' }
        : { role: 'lead', root: lead, name: 'lead' },
      listMembers: () => [{ id: 'lead', name: 'lead' }, { id, name: 'architect' }],
    },
    jobs: { list: owner => owner === id ? jobs : [] },
    subagents: { listChildren: async () => [] },
    agents: { get: () => undefined },
    goals: { get: () => ({ phase: 'active', objective: OBJECTIVE }) },
    on: (event, fn) => hooks.set(event, fn),
    logger: { warn: () => {} },
  };
  apply(ctx, { taskRoot: root, sessionWorkspace: root });
  const pre = hooks.get('agent/pre-step');
  const next = () => Promise.resolve({ kind: 'enter', messages: [] });
  const first = await pre({ agent: teammate, step: 1 }, next);
  assert.match(first.messages[0].content[0].text, /Owned open children: \[\]/);
  const gate = hooks.get('tools/pre-execute');
  const allow = () => Promise.resolve({ kind: 'allow' });
  assert.match((await gate({ agent: teammate, name: 'subagent' }, allow)).reason, /Predeclare/);
  assert.match((await gate({ agent: teammate, name: 'workflow' }, allow)).reason, /cannot map workflow fan-out/);
  const planned = { id: branchId, status: 'planned', checkpointId: 'C1',
    checkpointIndexSha256: leadState.checkpointIndex.sha256, dependencies: [] };
  ledger(`# Architect branches\n${branchId} planned\n`);
  project(`# Architect branches\n${branchId} planned\n`, [planned], 2);
  put('records/branch-ledger.md', `# Lead branch ledger\n${branchId} planned\n`);
  put('records/branches-state.json', JSON.stringify({ format: 1, branches: [
    { ...planned, ownerSessionId: id },
  ] }));
  seal(root, { action: 'refresh' });
  assert.equal((await gate({ agent: teammate, name: 'subagent' }, allow)).kind, 'allow');
  assert.match((await gate({ agent: teammate, name: 'subagent' }, allow)).reason,
    /previous child dispatch/);  // one planned row cannot be spent twice
  put(`records/branches/${branchId}.md`, `# ${branchId} running\n`);
  put('records/branch-ledger.md', `# Lead branch ledger\n${branchId} running\n`);
  const running = { ...planned, status: 'running', ownerSessionId: id,
    jobId: 'child-1', record: { path: `records/branches/${branchId}.md` } };
  put('records/branches-state.json', JSON.stringify({ format: 1, branches: [running] }));
  seal(root, { action: 'refresh' });
  jobs.push({ id: 'child-1', owner: id, status: 'running' });
  const signed = { ...running, record: { ...running.record,
    sha256: sha256(readFileSync(join(root, running.record.path))) } };
  ledger(`# Architect branches\n${branchId} running child-1\n`);
  project(`# Architect branches\n${branchId} running child-1\n`, [signed], 3);
  events.push({ type: 'compaction/end', seq: 300, data: {} });
  const reloaded = await pre({ agent: teammate, step: 2 }, next);
  assert.match(reloaded.messages[0].content[0].text, /child-1/);
  assert.equal((await gate({ agent: teammate, name: 'subagent' }, allow)).kind, 'deny');
  // Erasing a running branch while its child is still live is not recovery.
  ledger('# Architect branches\n(none)\n');
  project('# Architect branches\n(none)\n', [], 4);
  const blocked = await gate({ agent: teammate, name: 'subagent_fork' }, allow);
  assert.equal(blocked.kind, 'deny');
  assert.match(blocked.reason, /UNTRACKED_JOB|STALE_BRANCH/);
  const reminder = await pre({ agent: teammate, step: 3 }, next);
  assert.match(reminder.messages[0].content[0].text, /mi-role-branches-blocked/);
});

test('one accepted checkpoint review binds exact proposal and current index', t => {
  const { root, put, start } = fixture(t);
  const state = start();
  const base = 'records/reviews/checkpoints/C1';
  const proposalPath = `${base}/proposals/p1.md`;
  const proposal = `Checkpoint: C1\nStatus: PROPOSED_MET\nCurrent index SHA256: ${state.checkpointIndex.sha256}\n`;
  put(proposalPath, proposal);
  const proposalSha = sha256(Buffer.from(proposal));
  const reportPath = `${base}/r1.md`;
  const report = `Checkpoint: C1\nVerdict: ACCEPT\nReviewer: reviewer-1\nProposal SHA256: ${proposalSha}\n`;
  put(reportPath, report);
  const receiptPath = `${base}/r1.json`;
  const receipt = { format: 1, checkpointId: 'C1', indexSha256: state.checkpointIndex.sha256,
    verdict: 'ACCEPT', reviewerSessionId: 'reviewer-1',
    authorSessionIds: ['planner-1', 'architect-1', 'evidence-1'],
    proposal: { path: proposalPath, sha256: proposalSha },
    report: { path: reportPath, sha256: sha256(Buffer.from(report)) } };
  const save = () => put(receiptPath, JSON.stringify(receipt));
  save();
  const accepted = verifyCheckpointReview(root, receiptPath,
    { expectedCheckpoint: 'C1', expectedProposalSha: proposalSha });
  assert.equal(accepted.proposalSha256, proposalSha);
  assert.equal(accepted.reviewSha256, receipt.report.sha256);
  receipt.verdict = 'REVIEW_UNAVAILABLE'; save();
  assert.throws(() => verifyCheckpointReview(root, receiptPath), hasCode('REVIEW_INVALID'));
  receipt.verdict = 'ACCEPT'; receipt.reviewerSessionId = 'evidence-1'; save();
  assert.throws(() => verifyCheckpointReview(root, receiptPath), hasCode('REVIEW_INVALID'));
  receipt.reviewerSessionId = 'reviewer-1'; save();
  const denied = report.replace('Verdict: ACCEPT', 'Verdict: NOT ACCEPT');
  put(reportPath, denied);
  receipt.report.sha256 = sha256(Buffer.from(denied)); save();
  assert.throws(() => verifyCheckpointReview(root, receiptPath), hasCode('REVIEW_INVALID'));
  receipt.report.sha256 = sha256(Buffer.from(report)); save();
  put(reportPath, report + '\nChanged after acceptance\n');
  assert.throws(() => verifyCheckpointReview(root, receiptPath), hasCode('REVIEW_STALE'));
  put(reportPath, report);
  put('records/checkpoints.md', '# Active: C1\nnew revision\n');
  assert.throws(() => verifyCheckpointReview(root, receiptPath), hasCode('REVIEW_STALE'));
});
