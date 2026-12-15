// LEGACY (DSH 0.1.x). Targets APIs removed in DSH 0.2.1; do not mount. See dsh_plugin/README.md.
// CPU-only, opt-in per-teammate ledger preflight. The Lead still owns global
// cross-role decisions; this file verifies a role's *direct* child roster and
// live jobs after compaction, not correctness, GPU exclusivity or approval.
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertBranches, ContinuityError, safeFile, sha256 } from './continuity-state.mjs';

const ID = /^[A-Za-z0-9_-]{1,100}$/;
const SHA = /^[a-f0-9]{64}$/;

export function loadRoleState(taskRoot, ownerSessionId, checkpoint, liveJobs, leadBranches = [], childCatalog) {
  if (typeof ownerSessionId !== 'string' || !ID.test(ownerSessionId)) {
    throw new ContinuityError('UNSAFE_PATH', 'role session ID is not a single safe path component');
  }
  const root = resolve(taskRoot);
  const base = `records/roles/${ownerSessionId}`;
  const ledger = safeFile(root, { path: `${base}/branch-ledger.md` }, 'role ledger');
  const projection = safeFile(root, { path: `${base}/branches-state.json` }, 'role branch projection');
  if (statSync(projection).size > 200_000) {
    throw new ContinuityError('INVALID_STATE', 'role branch projection exceeds metadata size limit');
  }
  let machine;
  try { machine = JSON.parse(readFileSync(projection, 'utf8')); }
  catch { throw new ContinuityError('INVALID_STATE', 'role branch projection is not valid JSON'); }
  if (machine?.format !== 1 || machine.ownerSessionId !== ownerSessionId
    || !Number.isSafeInteger(machine.revision) || machine.revision < 1
    || !Array.isArray(machine.branches) || !SHA.test(machine.ledgerSha256)
    || !SHA.test(machine.checkpointIndexSha256)) {
    throw new ContinuityError('INVALID_STATE', 'role branch projection header/owner/revision is invalid');
  }
  if (machine.checkpointIndexSha256 !== checkpoint.checkpointIndex.sha256) {
    throw new ContinuityError('STALE_BRANCH', 'role projection has an older Planner checkpoint');
  }
  const actual = sha256(readFileSync(ledger));
  if (machine.ledgerSha256 !== actual) {
    throw new ContinuityError('STALE_FILE', `role ledger changed without projection update (${ownerSessionId})`);
  }
  const ledgerText = readFileSync(ledger, 'utf8');
  const local = new Map();
  for (const branch of machine.branches) {
    if (typeof branch?.id !== 'string' || !branch.id.startsWith(`${ownerSessionId}/`)
      || !ID.test(branch.id.slice(ownerSessionId.length + 1))) {
      throw new ContinuityError('INVALID_STATE', `role ${ownerSessionId}: unsafe/non-owned branch ID`);
    }
    if (!ledgerText.includes(`${branch.id} ${branch.status}`)) {
      throw new ContinuityError('STALE_BRANCH', `role ledger omits current branch/status ${branch.id} ${branch.status}`);
    }
    if (local.has(branch.id)) throw new ContinuityError('INVALID_STATE', `duplicate role branch ${branch.id}`);
    if (branch.status === 'planned' && (branch.jobId !== undefined || branch.childSessionId !== undefined
      || branch.ownerSessionId !== undefined)) {
      throw new ContinuityError('INVALID_STATE', `role branch ${branch.id}: planned child must not claim a launched job/session`);
    }
    local.set(branch.id, branch);
  }
  // The shared checker validates local child DAGs and refuses any owned live
  // job absent from this role's projection; external deps belong in a separate
  // reviewed task packet and the Lead's global DAG, not this local DAG.
  assertBranches({ ...checkpoint, branches: machine.branches }, root, liveJobs, childCatalog);
  const globalById = new Map(leadBranches.map(row => [row.id, row]));
  for (const branch of machine.branches) {
    const global = globalById.get(branch.id);
    if (!global || global.ownerSessionId !== ownerSessionId) {
      throw new ContinuityError('STALE_BRANCH', `role branch ${branch.id} is not registered under its owner in Lead ledger`);
    }
  }
  for (const global of leadBranches) {
    if (global.ownerSessionId !== ownerSessionId) continue;
    const row = local.get(global.id);
    if (!row) throw new ContinuityError('LOST_BRANCH', `role ledger dropped Lead-known branch ${global.id}`);
    if (['running', 'downstream-running'].includes(global.status)
      && (row.executionMode !== global.executionMode
        || row.jobId !== global.jobId || row.childSessionId !== global.childSessionId
        || row.ownerSessionId !== ownerSessionId
        || !['running', 'downstream-running'].includes(row.status))) {
      throw new ContinuityError('STALE_BRANCH', `Lead/role running child identity differs for ${global.id}`);
    }
  }
  return { ...machine, ledgerSha256: actual, ledgerPath: `${base}/branch-ledger.md` };
}
