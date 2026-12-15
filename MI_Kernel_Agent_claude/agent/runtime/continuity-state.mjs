// LEGACY (DSH 0.1.x). Targets APIs removed in DSH 0.2.1; do not mount. See dsh_plugin/README.md.
// Private, project-local state validation. DSH compaction changes conversation
// history, not these task-root files. Reject unknown or torn state rather than
// reconstructing it from a model summary.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const SHA = /^[a-f0-9]{64}$/;
const OPEN = new Set(['planned', 'running', 'ready-for-downstream', 'downstream-running', 'needs-retest', 'blocked']);
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'superseded']);
const RUNNING = new Set(['running', 'downstream-running']);
const LIVE = new Set(['running', 'stopping']);

export class ContinuityError extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.name = 'ContinuityError';
    this.code = code;
  }
}

function requireField(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new ContinuityError('INVALID_STATE', `${label} is missing`);
  return value;
}

export function safeFile(root, item, label) {
  const spec = requireField(item?.path, `${label}.path`);
  if (isAbsolute(spec) || spec.includes('\\') || spec.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new ContinuityError('UNSAFE_PATH', `${label}: ${spec}`);
  }
  const full = resolve(root, spec);
  const rel = relative(root, full);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new ContinuityError('UNSAFE_PATH', `${label}: ${spec}`);
  }
  let real;
  try { real = realpathSync(full); } catch { throw new ContinuityError('MISSING_FILE', `${label}: ${spec}`); }
  const physical = relative(realpathSync(root), real);
  if (!physical || physical === '..' || physical.startsWith(`..${sep}`) || isAbsolute(physical)) {
    throw new ContinuityError('UNSAFE_PATH', `${label}: symlink leaves the task root`);
  }
  if (!statSync(real).isFile()) throw new ContinuityError('INVALID_STATE', `${label}: not a file`);
  if (statSync(real).size > 2_000_000) throw new ContinuityError('INVALID_STATE', `${label}: exceeds metadata size limit`);
  return real;
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function fingerprint(root, item, label) {
  return sha256(readFileSync(safeFile(root, item, label)));
}

function verifyFile(root, item, label, requiredPath) {
  if (!item || !SHA.test(item.sha256)) throw new ContinuityError('INVALID_STATE', `${label}.sha256 is invalid`);
  if (requiredPath && item.path !== requiredPath) throw new ContinuityError('INVALID_STATE', `${label}.path must be ${requiredPath}`);
  const actual = fingerprint(root, item, label);
  if (actual !== item.sha256) throw new ContinuityError('STALE_FILE', `${label}: expected ${item.sha256}, found ${actual}`);
}

export function assertBranches(state, root, liveJobs, childCatalog) {
  if (!Array.isArray(state.branches)) throw new ContinuityError('INVALID_STATE', 'branches must be an array');
  const seen = new Set();
  const live = new Map();
  const children = new Map();
  if (childCatalog !== undefined) {
    for (const child of childCatalog) {
      if (typeof child.id !== 'string' || typeof child.owner !== 'string'
        || child.mode !== 'continuable' || !['running', 'inactive'].includes(child.activity)
        || children.has(child.id)) {
        throw new ContinuityError('UNKNOWN_CHILD', 'malformed, duplicate or unsupported direct-child observation');
      }
      children.set(child.id, child);
    }
  }
  if (liveJobs !== undefined) {
    for (const job of liveJobs) {
      if (typeof job.id !== 'string' || typeof job.owner !== 'string' || typeof job.status !== 'string') {
        throw new ContinuityError('UNKNOWN_JOB', 'malformed runtime job observation');
      }
      if (live.has(job.id)) throw new ContinuityError('UNKNOWN_JOB', `duplicate runtime job ${job.id}`);
      live.set(job.id, job);
    }
  }
  const tracked = new Set();
  const trackedChildren = new Set();
  for (const branch of state.branches) {
    const id = requireField(branch?.id, 'branch.id');
    if (seen.has(id)) throw new ContinuityError('INVALID_STATE', `duplicate branch ${id}`);
    seen.add(id);
    if (!OPEN.has(branch.status) && !TERMINAL.has(branch.status)) {
      throw new ContinuityError('INVALID_STATE', `branch ${id}: unknown status`);
    }
    if (typeof branch.checkpointId !== 'string' || !SHA.test(branch.checkpointIndexSha256)) {
      throw new ContinuityError('INVALID_STATE', `branch ${id}: checkpoint identity missing`);
    }
    if (OPEN.has(branch.status) && (branch.checkpointId !== state.activeCheckpoint.id
      || branch.checkpointIndexSha256 !== state.checkpointIndex.sha256)) {
      throw new ContinuityError('STALE_BRANCH', `branch ${id} still references an older checkpoint`);
    }
    if (!Array.isArray(branch.dependencies) || branch.dependencies.some(dep => typeof dep !== 'string' || !dep)) {
      throw new ContinuityError('INVALID_STATE', `branch ${id}: invalid dependencies`);
    }
    if (branch.record) verifyFile(root, branch.record, `branch ${id} record`, `records/branches/${id}.md`);
    if (id.includes('/') && (branch.status === 'ready-for-downstream' || TERMINAL.has(branch.status))
      && !branch.roleLedger) {
      throw new ContinuityError('MISSING_FILE', `branch ${id}: owner role ledger hash required at handoff/terminal status`);
    }
    if (branch.roleLedger) {
      const owner = requireField(branch.ownerSessionId, `branch ${id}.ownerSessionId`);
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(owner)) throw new ContinuityError('UNSAFE_PATH', `branch ${id}: unsafe role owner`);
      verifyFile(root, branch.roleLedger, `branch ${id} role ledger`, `records/roles/${owner}/branch-ledger.md`);
      if (!readFileSync(safeFile(root, branch.roleLedger, `branch ${id} role ledger`), 'utf8').includes(id)) {
        throw new ContinuityError('STALE_BRANCH', `role ledger does not mention global branch ${id}`);
      }
    }
    if (branch.status === 'ready-for-downstream' || TERMINAL.has(branch.status)) {
      if (!branch.record) throw new ContinuityError('MISSING_FILE', `branch ${id}: signed record required`);
    }
    if (branch.executionMode !== undefined && !['job', 'continuable'].includes(branch.executionMode)) {
      throw new ContinuityError('INVALID_STATE', `branch ${id}: unknown executionMode`);
    }
    if (branch.executionMode === 'continuable' && branch.jobId !== undefined) {
      throw new ContinuityError('INVALID_STATE', `branch ${id}: continuable child cannot masquerade as a jobs Task`);
    }
    if (branch.executionMode !== 'continuable' && branch.childSessionId !== undefined) {
      throw new ContinuityError('INVALID_STATE', `branch ${id}: one-shot job cannot masquerade as a continuable child`);
    }
    if (branch.executionMode === 'continuable' && branch.childSessionId !== undefined) {
      const childId = requireField(branch.childSessionId, `branch ${id}.childSessionId`);
      const owner = requireField(branch.ownerSessionId, `branch ${id}.ownerSessionId`);
      if (trackedChildren.has(childId)) throw new ContinuityError('INVALID_STATE', `child ${childId} belongs to two branches`);
      trackedChildren.add(childId);
      if (childCatalog === undefined) throw new ContinuityError('UNKNOWN_CHILD', `branch ${id}: direct-child catalog unavailable`);
      const observed = children.get(childId);
      if (!observed || observed.owner !== owner) {
        throw new ContinuityError('UNKNOWN_CHILD', `branch ${id}: continuable child ${childId} is not a direct child of ${owner}`);
      }
      // Inactive means no current turn, not a completion verdict. Ready and
      // terminal branches also keep the durable child id for recovery.
    }
    if (RUNNING.has(branch.status)) {
      const owner = requireField(branch.ownerSessionId, `branch ${id}.ownerSessionId`);
      if (branch.executionMode === 'continuable') {
        requireField(branch.childSessionId, `branch ${id}.childSessionId`);
      } else {
        const jobId = requireField(branch.jobId, `branch ${id}.jobId`);
        if (tracked.has(jobId)) throw new ContinuityError('INVALID_STATE', `job ${jobId} belongs to two branches`);
        tracked.add(jobId);
        if (liveJobs === undefined) throw new ContinuityError('UNKNOWN_JOB', `branch ${id}: no runtime job observation`);
        const observed = live.get(jobId);
        if (!observed || observed.owner !== owner || !LIVE.has(observed.status)) {
          throw new ContinuityError('UNKNOWN_JOB', `branch ${id}: runtime job ${jobId} is absent or not live under ${owner}`);
        }
      }
    }
  }
  for (const branch of state.branches) {
    if (branch.dependencies.some(dep => !seen.has(dep) || dep === branch.id)) {
      throw new ContinuityError('INVALID_STATE', `branch ${branch.id}: missing or self dependency`);
    }
  }
  const visiting = new Set(); const visited = new Set();
  const byId = new Map(state.branches.map(branch => [branch.id, branch]));
  const visit = id => {
    if (visiting.has(id)) throw new ContinuityError('INVALID_STATE', `dependency cycle at ${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of byId.get(id).dependencies) visit(dep);
    visiting.delete(id); visited.add(id);
  };
  for (const id of seen) visit(id);
  if (liveJobs !== undefined) {
    for (const job of live.values()) {
      if (LIVE.has(job.status) && !tracked.has(job.id)) {
        throw new ContinuityError('UNTRACKED_JOB', `running job ${job.id} owned by ${job.owner} is absent from the ledger`);
      }
    }
  }
  if (childCatalog !== undefined) {
    for (const child of children.values()) {
      if (!trackedChildren.has(child.id)) {
        throw new ContinuityError('UNTRACKED_CHILD', `continuable child ${child.id} owned by ${child.owner} is absent from the ledger`);
      }
    }
  }
}

export function verifyContinuity(taskRoot, state, { liveJobs, childCatalog, goalObjective } = {}) {
  const root = resolve(taskRoot);
  if (state?.format !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 1
    || !requireField(state.runId, 'runId')) throw new ContinuityError('INVALID_STATE', 'invalid manifest header');
  verifyFile(root, state.goal, 'goal', 'records/goal.md');
  verifyFile(root, state.checkpointIndex, 'checkpoint index', 'records/checkpoints.md');
  verifyFile(root, state.branchLedger, 'Lead branch ledger', 'records/branch-ledger.md');
  if (typeof state.objective !== 'string' || !readFileSync(safeFile(root, state.goal, 'goal'), 'utf8').includes(state.objective)) {
    throw new ContinuityError('GOAL_MISMATCH', 'objective is absent from the Planner goal record');
  }
  verifyFile(root, state.branchState, 'Lead machine branch state', 'records/branches-state.json');
  let machineBranches;
  try { machineBranches = JSON.parse(readFileSync(safeFile(root, state.branchState, 'Lead machine branch state'), 'utf8')); }
  catch { throw new ContinuityError('INVALID_STATE', 'Lead machine branch state is not JSON'); }
  if (machineBranches?.format !== 1 || !Array.isArray(machineBranches.branches)
    || JSON.stringify(machineBranches.branches) !== JSON.stringify(state.branches)) {
    throw new ContinuityError('STALE_BRANCH', 'machine branch state and sealed branch list differ');
  }
  verifyFile(root, state.approval, 'human approval');
  if (!state.approval.path.startsWith('records/approvals/')) {
    throw new ContinuityError('UNSAFE_PATH', 'approval must live under records/approvals/');
  }
  if (!state.activeCheckpoint || !requireField(state.activeCheckpoint.id, 'activeCheckpoint.id')
    || !state.activeCheckpoint.path?.startsWith('evidence/runs/')
    || !state.activeCheckpoint.path.endsWith(`/checkpoints/${state.activeCheckpoint.id}.md`)) {
    throw new ContinuityError('INVALID_STATE', 'active checkpoint path/id mismatch');
  }
  verifyFile(root, state.activeCheckpoint, 'active checkpoint');
  if (!readFileSync(safeFile(root, state.checkpointIndex, 'checkpoint index'), 'utf8').includes(state.activeCheckpoint.id)
    || !readFileSync(safeFile(root, state.activeCheckpoint, 'active checkpoint'), 'utf8').includes(state.activeCheckpoint.id)) {
    throw new ContinuityError('STALE_CHECKPOINT', 'active checkpoint ID is absent from its index or record');
  }
  const ledgerText = readFileSync(safeFile(root, state.branchLedger, 'Lead branch ledger'), 'utf8');
  for (const branch of state.branches) {
    if (typeof branch.id !== 'string' || !ledgerText.includes(branch.id)) {
      throw new ContinuityError('STALE_BRANCH', `Lead ledger does not mention branch ${String(branch.id)}`);
    }
  }
  if (goalObjective !== undefined && state.objective !== goalObjective) {
    throw new ContinuityError('GOAL_MISMATCH', 'runtime goal differs from approved manifest objective');
  }
  requireField(state.objective, 'objective');
  assertBranches(state, root, liveJobs, childCatalog);
  return state;
}

export function loadContinuity(taskRoot, options = {}) {
  const root = resolve(taskRoot);
  let state;
  try {
    const manifest = safeFile(root, { path: 'records/continuity.json' }, 'continuity manifest');
    if (statSync(manifest).size > 200_000) throw new ContinuityError('INVALID_STATE', 'manifest is too large');
    state = JSON.parse(readFileSync(manifest, 'utf8'));
  } catch (error) {
    if (error instanceof ContinuityError) throw error;
    throw new ContinuityError('MISSING_STATE', `cannot load records/continuity.json: ${String(error)}`);
  }
  return verifyContinuity(root, state, options);
}
