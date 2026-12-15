#!/usr/bin/env node
// LEGACY (DSH 0.1.x). Targets APIs removed in DSH 0.2.1; do not mount. See dsh_plugin/README.md.
// Explicit Lead-owned commit of task state before new dispatch. This tool
// seals files; it cannot grant human approval or certify a child job is alive.
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ContinuityError, fingerprint, loadContinuity, verifyContinuity } from './continuity-state.mjs';

function options(argv) {
  if (!['init', 'refresh', 'verify'].includes(argv[0])) throw new Error('use: node seal.mjs <init|refresh|verify> --task-root ABS [--run-id ID --checkpoint-id ID --checkpoint-record REL --approval REL --objective TEXT]');
  const result = { action: argv[0] };
  for (let i = 1; i < argv.length; i += 2) {
    const key = argv[i];
    if (!key?.startsWith('--') || argv[i + 1] === undefined) throw new Error(`missing value for ${key}`);
    result[key.slice(2)] = argv[i + 1];
  }
  if (!result['task-root']) throw new Error('--task-root is required');
  return result;
}

function pinned(root, path) {
  const entry = { path };
  return { ...entry, sha256: fingerprint(root, entry, path) };
}

function writeAtomic(path, text) {
  const temp = `${path}.pending-${process.pid}`;
  let fd;
  try {
    fd = openSync(temp, 'wx', 0o600);
    writeFileSync(fd, text, 'utf8');
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    renameSync(temp, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(temp)) unlinkSync(temp);
  }
}

export function seal(taskRoot, args) {
  const root = resolve(taskRoot);
  const target = resolve(root, 'records/continuity.json');
  const previous = existsSync(target) ? JSON.parse(readFileSync(target, 'utf8')) : undefined;
  if (args.action === 'init' && previous) throw new ContinuityError('ALREADY_INITIALIZED', 'continuity state already exists');
  if (args.action === 'refresh' && !previous) throw new ContinuityError('MISSING_STATE', 'first use init');
  if (args.action === 'verify') return loadContinuity(root, { liveJobs: args.liveJobs ?? [] });
  const runId = args.runId ?? args['run-id'] ?? previous?.runId;
  const objective = args.objective ?? previous?.objective;
  const checkpointId = args.checkpointId ?? args['checkpoint-id'] ?? previous?.activeCheckpoint?.id;
  const record = args.checkpointRecord ?? args['checkpoint-record'] ?? previous?.activeCheckpoint?.path;
  const approvalPath = args.approval ?? previous?.approval?.path;
  if (!runId || !objective || !checkpointId || !record || !approvalPath) {
    throw new ContinuityError('INVALID_STATE', 'run ID, objective, active checkpoint record, and human approval are required');
  }
  const goal = pinned(root, 'records/goal.md');
  if (!readFileSync(resolve(root, goal.path), 'utf8').includes(objective)) {
    throw new ContinuityError('GOAL_MISMATCH', 'objective is absent from the Planner goal record');
  }
  const approval = pinned(root, approvalPath);
  if (previous && goal.sha256 !== previous.goal.sha256
    && approval.sha256 === previous.approval.sha256) {
    throw new ContinuityError('APPROVAL_REQUIRED', 'a changed goal requires a different human approval record');
  }
  const index = pinned(root, 'records/checkpoints.md');
  const branchStatePath = 'records/branches-state.json';
  const machine = JSON.parse(readFileSync(resolve(root, branchStatePath), 'utf8'));
  if (machine?.format !== 1 || !Array.isArray(machine.branches)) {
    throw new ContinuityError('INVALID_STATE', 'records/branches-state.json needs {"format":1,"branches":[]}');
  }
  const branches = machine.branches.map(branch => ({
    ...branch,
    ...branch.record ? { record: pinned(root, branch.record.path) } : {},
  }));
  const byId = new Map(branches.map(branch => [branch.id, branch]));
  for (const old of previous?.branches ?? []) {
    const current = byId.get(old.id);
    if (!current) throw new ContinuityError('LOST_BRANCH', `previously tracked branch ${old.id} disappeared`);
    if (['completed', 'failed', 'cancelled', 'superseded'].includes(old.status) && current.status !== old.status) {
      throw new ContinuityError('INVALID_TRANSITION', `terminal branch ${old.id} was reopened or relabelled`);
    }
  }
  // The human ledger stays separate. A torn write to this machine projection
  // leaves the old seal stale and the runtime refuses further dispatch.
  if (JSON.stringify(branches) !== JSON.stringify(machine.branches)) {
    writeAtomic(resolve(root, branchStatePath), JSON.stringify({ ...machine, branches }, null, 2) + '\n');
  }
  const branchState = pinned(root, branchStatePath);
  const state = {
    format: 1,
    revision: (previous?.revision ?? 0) + 1,
    runId,
    objective,
    goal,
    checkpointIndex: index,
    activeCheckpoint: { id: checkpointId, ...pinned(root, record) },
    branchLedger: pinned(root, 'records/branch-ledger.md'),
    branchState,
    approval,
    branches,
  };
  // Reject stale checkpoint bindings and malformed branch DAG before writing.
  // Live-job observations cannot be forged here: the DSH runtime guard checks
  // the real jobs independently before allowing the next model/tool action.
  const running = branches.filter(branch => ['running', 'downstream-running'].includes(branch.status)
    && branch.executionMode !== 'continuable')
    .map(branch => ({ id: branch.jobId, owner: branch.ownerSessionId, status: 'running' }));
  const childCatalog = branches.filter(branch => branch.executionMode === 'continuable'
    && branch.childSessionId !== undefined)
    .map(branch => ({ id: branch.childSessionId, owner: branch.ownerSessionId,
      mode: 'continuable', activity: 'running' }));
  // These observations are ONLY structural stand-ins for sealing. The mounted
  // plugin checks the real DSH child catalog and jobs before any dispatch.
  verifyContinuity(root, state, { liveJobs: running, childCatalog });
  writeAtomic(target, JSON.stringify(state, null, 2) + '\n');
  return loadContinuity(root, { liveJobs: running, childCatalog });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = options(process.argv.slice(2));
    const state = seal(args['task-root'], args);
    console.log(JSON.stringify({ runId: state.runId, revision: state.revision,
      checkpoint: state.activeCheckpoint.id, branches: state.branches.length }));
  } catch (error) {
    console.error(String(error));
    process.exitCode = 1;
  }
}
