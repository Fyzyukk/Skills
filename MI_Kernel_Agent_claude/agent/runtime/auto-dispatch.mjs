// LEGACY (DSH 0.1.x). Targets APIs removed in DSH 0.2.1; do not mount. See dsh_plugin/README.md.
// Opt-in DSH adapter: launch one predeclared candidate child at a time, commit
// its continuable session id in BOTH branch projections, and repeat for other
// ready children. Writer children own bring-up (agent/policies/
// bring-up-and-triage.md) and get a shell for build/dev-subset runs; other
// children stay CPU-only. Evidence perf/gate work is never dispatched here.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { planExploration } from './exploration-planner.mjs';
import { ContinuityError, safeFile, sha256 } from './continuity-state.mjs';
import { seal } from './seal.mjs';

const ID = /^[A-Za-z0-9_-]{1,100}$/;
const SHA = /^[a-f0-9]{64}$/;
// LEAD_TRIAGE is a Lead decision, not a child task, so it is not dispatched.
const TYPES = new Set(['REQUEST_ARCHITECT_IDEAS', 'START_DESIGN', 'START_WRITER',
  'START_GOLDEN_DEBUG', 'START_CORRECTNESS_DEBUG']);
const WRITER_TYPES = new Set(['START_WRITER', 'START_GOLDEN_DEBUG', 'START_CORRECTNESS_DEBUG']);
const CPU_TOOLS = ['read', 'grep', 'glob', 'write', 'edit', 'send_message'];
// A writer must compile and run its own candidate. The shell is the only way
// to do that; it is NOT path- or GPU-sandboxed by this adapter. Own-GPU runs
// must go through the approved per-card scheduler wrapper named in the prompt.
const WRITER_TOOLS = [...CPU_TOOLS, 'pwsh'];

function writerPrompt(board, type) {
  const gpu = board.bringUpGpu;
  const gpuOk = gpu?.authorized === true && typeof gpu.wrapper === 'string' && gpu.wrapper.trim();
  const rules = gpuOk
    ? `Run GPU tests ONLY through \`${gpu.wrapper}\` (per-card reservation). `
      + `No rocprof/ATT/PMC, no timing for ranking, no global GPU state changes. `
    : `GPU runs are NOT authorized for this board: build only. No rocprof/ATT/PMC. `;
  const escalate = `If you cannot, write records/experiments/<id>/triage-request.md, report to the Lead `
    + `and stop as NEEDS_TRIAGE; the Lead decides whether Design is needed.`;
  const golden = board.golden;
  const goldenOk = golden?.established === true && typeof golden.revision === 'string';
  const goldenStep = goldenOk
    ? `The golden (revision ${golden.revision}) is established: BEFORE handing off you MUST run the public `
      + `golden cases with the golden reference and comparator, fix what fails, and record golden revision `
      + `${golden.revision} and the result. Never edit the golden; this is preliminary debugging, not a `
      + `correctness verdict. `
    : `The golden is not established yet: hand off on compile + GPU run; you will be asked to do golden `
      + `debug once it exists. `;
  if (type === 'START_CORRECTNESS_DEBUG') {
    return `The Evidence Owner's hidden gate FAILED on your frozen binary. Do preliminary debugging: `
      + `reproduce with the public reproducer and public golden cases (never ask for hidden inputs), fix it, `
      + `confirm it still compiles and runs on the GPU, freeze a NEW binary and hand it back for judgment. `
      + `You do not judge correctness yourself. ${rules}${escalate}`;
  }
  if (type === 'START_GOLDEN_DEBUG') {
    return `Your candidate was frozen before the current golden existed. ${goldenStep}`
      + `Re-freeze a NEW binary afterwards. ${rules}${escalate}`;
  }
  return `Your handoff bar: the candidate COMPILES and RUNS ON THE GPU (launches and completes for the `
    + `declared shapes, no crash/hang/fault, outputs written, actual dispatched path confirmed). `
    + `Fix build and launch problems yourself. ${goldenStep}`
    + `You do not judge correctness; the Evidence Owner does. ${rules}${escalate}`;
}

function atomic(file, text) {
  const temp = `${file}.pending-${process.pid}`;
  let fd;
  try {
    fd = openSync(temp, 'wx', 0o600);
    writeFileSync(fd, text, 'utf8'); fsyncSync(fd); closeSync(fd); fd = undefined;
    renameSync(temp, file);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(temp)) unlinkSync(temp);
  }
}

function readProject(root, path) {
  const file = safeFile(root, { path }, path);
  return JSON.parse(readFileSync(file, 'utf8'));
}

function replaceStatus(text, id, previous, current) {
  const before = `${id} ${previous}`;
  const lines = text.split('\n');
  const indexes = lines.flatMap((line, i) => line === before ? [i] : []);
  if (indexes.length !== 1) throw new ContinuityError('STALE_BRANCH', `exact current row ${before} is missing or repeated`);
  lines[indexes[0]] = `${id} ${current}`;
  return lines.join('\n');
}

function pinnedPrompt(root, item) {
  if (!item || !SHA.test(item.sha256) || typeof item.path !== 'string'
    || !item.path.startsWith('records/task-packets/')) {
    throw new ContinuityError('INVALID_STATE', 'auto-dispatch requires Lead-owned pinned private task packet');
  }
  const text = readFileSync(safeFile(root, item, 'task packet'), 'utf8');
  if (sha256(Buffer.from(text)) !== item.sha256) throw new ContinuityError('STALE_FILE', 'task packet changed');
  return text;
}

function validateBoard(root, leadState, roleState, ownerId, allowExistingIntentFor) {
  const boardFile = safeFile(root, { path: 'records/auto-exploration.json' }, 'Lead candidate board');
  const boardBytes = readFileSync(boardFile);
  const board = JSON.parse(boardBytes);
  const leadLedger = readFileSync(safeFile(root, { path: 'records/branch-ledger.md' }, 'Lead ledger'), 'utf8');
  if (!leadLedger.includes(`auto-exploration-board-sha256: ${sha256(boardBytes)}`)) {
    throw new ContinuityError('STALE_BRANCH', 'Lead ledger does not pin exact auto-exploration board bytes');
  }
  const approvalText = readFileSync(safeFile(root, leadState.approval, 'human approval'), 'utf8');
  if (!approvalText.split(/\r?\n/).includes(`Autonomous CPU delegation: APPROVED run=${leadState.runId}`)) {
    throw new ContinuityError('APPROVAL_REQUIRED', 'human approval does not authorize autonomous CPU delegation for this checkpoint');
  }
  if (board.format !== 1 || board.approvalSha256 !== leadState.approval.sha256
    || board.checkpointId !== leadState.activeCheckpoint.id
    || board.checkpointIndexSha256 !== leadState.checkpointIndex.sha256
    || board.approved !== true || board.scopeValid !== true || board.baselineValidated !== true
    || !Array.isArray(board.tasks)) {
    throw new ContinuityError('STALE_CHECKPOINT', 'Lead board lacks G0/G1/G2 and current checkpoint binding');
  }
  const decision = planExploration(board);
  if (!['ACTIVE', 'WAIT_DEPENDENCIES', 'STOP_NEW_CANDIDATES'].includes(decision.status)) {
    throw new ContinuityError('INVALID_STATE', `exploration readiness: ${decision.status}`);
  }
  const selected = [];
  const selectedScopes = [];
  const reservedBranches = new Set();
  const global = new Map(leadState.branches.map(row => [row.id, row]));
  const local = new Map(roleState.branches.map(row => [row.id, row]));
  for (const action of decision.actions) {
    if (!TYPES.has(action.type) || action.gpu !== false) continue;
    const matches = board.tasks.filter(task => task.type === action.type
      && (action.candidateId === undefined ? task.candidateId === undefined : task.candidateId === action.candidateId)
      && task.ownerSessionId === ownerId);
    if (matches.length > 1) throw new ContinuityError('INVALID_STATE', 'two tasks claim the same candidate action/owner');
    const task = matches[0];
    if (!task) continue;
    if (reservedBranches.has(task.branchId)) throw new ContinuityError('INVALID_STATE', 'same planned branch selected twice');
    reservedBranches.add(task.branchId);
    if (!ID.test(task.localId ?? '') || task.branchId !== `${ownerId}/${task.localId}`
      || task.provider !== 'spawn' || typeof task.description !== 'string' || !task.description.trim()) {
      throw new ContinuityError('INVALID_STATE', 'candidate task identity/provider/description invalid');
    }
    const lead = global.get(task.branchId);
    const role = local.get(task.branchId);
    if (!Array.isArray(task.dependencies) || task.dependencies.some(dep => typeof dep !== 'string')
      || !Array.isArray(task.localDependencies) || task.localDependencies.some(dep => typeof dep !== 'string')
      || !Array.isArray(task.writeScopes) || task.writeScopes.some(path => typeof path !== 'string')) {
      throw new ContinuityError('INVALID_STATE', 'auto-dispatch task requires cross-role/local dependency and write-scope lists');
    }
    if (task.dependencies.some(dep => !['ready-for-downstream', 'completed'].includes(global.get(dep)?.status))) continue;
    // Lead and teammate explicitly planned the ID and checked the checkpoint
    // before this adapter launches. Unknown/stale descendants are NOT retried.
    if (!lead || !role || lead.ownerSessionId !== ownerId || lead.status !== 'planned'
      || role.status !== 'planned' || lead.checkpointIndexSha256 !== board.checkpointIndexSha256
      || role.checkpointIndexSha256 !== board.checkpointIndexSha256
      || JSON.stringify(lead.dependencies) !== JSON.stringify(task.dependencies)
      || JSON.stringify(role.dependencies) !== JSON.stringify(task.localDependencies)
      || lead.executionMode !== 'continuable' || role.executionMode !== 'continuable') continue;
    const intent = `records/launch-intents/${ownerId}/${task.localId}.json`;
    if (existsSync(resolve(root, intent)) && allowExistingIntentFor !== task.branchId) {
      throw new ContinuityError('UNKNOWN_CHILD', `launch intent ${intent} exists; reconcile catalog before retry`);
    }
    if (task.writeScopes.some(path => !path.startsWith('worktrees/') && !path.startsWith('scratch/')
      || path.includes('\\') || path.includes(':')
      || path.split('/').some(part => !part || part === '.' || part === '..'))
      || new Set(task.writeScopes).size !== task.writeScopes.length) {
      throw new ContinuityError('INVALID_STATE', 'auto-dispatch write scopes must be safe unique worktrees/ or scratch/ paths');
    }
    if (WRITER_TYPES.has(task.type) && !task.writeScopes.includes(
      board.candidates.find(candidate => candidate.id === task.candidateId)?.worktreePath)) {
      throw new ContinuityError('INVALID_STATE', 'writer task does not own candidate worktree');
    }
    for (const scope of task.writeScopes) {
      const name = process.platform === 'win32' ? scope.toLowerCase() : scope;
      if (selectedScopes.some(existing => name === existing || name.startsWith(`${existing}/`) || existing.startsWith(`${name}/`))) {
        throw new ContinuityError('INVALID_STATE', 'two auto-dispatch children have overlapping write scopes');
      }
      selectedScopes.push(name);
    }
    selected.push({ task, intent, prompt: pinnedPrompt(root, task.prompt), board });
  }
  return selected;
}

function commit(root, ownerId, branchId, childId, roleState) {
  const roleLedgerPath = `records/roles/${ownerId}/branch-ledger.md`;
  const roleProjectionPath = `records/roles/${ownerId}/branches-state.json`;
  const leadLedgerPath = 'records/branch-ledger.md';
  const leadProjectionPath = 'records/branches-state.json';
  const roleLedger = safeFile(root, { path: roleLedgerPath }, 'role ledger');
  const leadLedger = safeFile(root, { path: leadLedgerPath }, 'Lead ledger');
  const roleText = replaceStatus(readFileSync(roleLedger, 'utf8'), branchId, 'planned', 'running');
  const leadText = replaceStatus(readFileSync(leadLedger, 'utf8'), branchId, 'planned', 'running');
  const local = readProject(root, roleProjectionPath);
  const global = readProject(root, leadProjectionPath);
  if (local.revision !== roleState.revision || local.ledgerSha256 !== roleState.ledgerSha256) {
    throw new ContinuityError('STALE_BRANCH', 'role ledger changed while starting child');
  }
  const localRow = local.branches.find(row => row.id === branchId);
  const globalRow = global.branches.find(row => row.id === branchId);
  if (!localRow || !globalRow || localRow.status !== 'planned' || globalRow.status !== 'planned') {
    throw new ContinuityError('STALE_BRANCH', 'planned child changed while starting');
  }
  const running = row => ({ ...row, status: 'running', ownerSessionId: ownerId,
    executionMode: 'continuable', childSessionId: childId });
  const roleSha = sha256(Buffer.from(roleText));
  const nextLocal = { ...local, revision: local.revision + 1, ledgerSha256: roleSha,
    branches: local.branches.map(row => row.id === branchId ? running(row) : row) };
  const nextGlobal = { ...global, branches: global.branches.map(row => {
    const next = row.id === branchId ? running(row) : row;
    return next.ownerSessionId === ownerId && next.roleLedger
      ? { ...next, roleLedger: { path: roleLedgerPath, sha256: roleSha } } : next;
  }) };
  // Synchronous writes keep other model steps blocked by stale seal until
  // every owner-owned projection and the Lead seal are updated. If the process
  // dies partway through, the immutable intent and DSH catalog force repair.
  atomic(roleLedger, roleText);
  atomic(safeFile(root, { path: roleProjectionPath }, 'role projection'), JSON.stringify(nextLocal, null, 2) + '\n');
  atomic(leadLedger, leadText);
  atomic(safeFile(root, { path: leadProjectionPath }, 'Lead projection'), JSON.stringify(nextGlobal, null, 2) + '\n');
  seal(root, { action: 'refresh' });
}

export function readyOwnersToWake(taskRoot, leadState, members) {
  const root = resolve(taskRoot);
  const boardBytes = readFileSync(safeFile(root, { path: 'records/auto-exploration.json' }, 'Lead candidate board'));
  const boardSha = sha256(boardBytes);
  const ledger = readFileSync(safeFile(root, { path: 'records/branch-ledger.md' }, 'Lead ledger'), 'utf8');
  if (!ledger.includes(`auto-exploration-board-sha256: ${boardSha}`)) {
    throw new ContinuityError('STALE_BRANCH', 'Lead ledger does not pin auto-exploration board for waking owners');
  }
  const board = JSON.parse(boardBytes);
  if (board?.format !== 1 || board.approved !== true || board.scopeValid !== true
    || board.baselineValidated !== true || board.approvalSha256 !== leadState.approval.sha256
    || board.checkpointId !== leadState.activeCheckpoint.id
    || board.checkpointIndexSha256 !== leadState.checkpointIndex.sha256
    || !readFileSync(safeFile(root, leadState.approval, 'human approval'), 'utf8')
      .split(/\r?\n/).includes(`Autonomous CPU delegation: APPROVED run=${leadState.runId}`)) {
    throw new ContinuityError('APPROVAL_REQUIRED', 'Lead wake requires exact approved G0/G1/G2 board');
  }
  const decision = planExploration(board);
  if (!['ACTIVE', 'WAIT_DEPENDENCIES', 'STOP_NEW_CANDIDATES'].includes(decision.status)) {
    throw new ContinuityError('INVALID_STATE', `exploration readiness: ${decision.status}`);
  }
  const memberById = new Map(members.filter(member => member.role === 'teammate'
    && member.status === 'inactive').map(member => [String(member.id), member]));
  const ready = new Map();
  for (const action of decision.actions) {
    if (!TYPES.has(action.type) || action.gpu !== false) continue;
    for (const task of board.tasks ?? []) {
      if (task.type !== action.type || task.candidateId !== action.candidateId) continue;
      const member = memberById.get(task.ownerSessionId);
      const branch = leadState.branches.find(row => row.id === task.branchId);
      if (member && branch?.status === 'planned' && branch.ownerSessionId === task.ownerSessionId
        && branch.executionMode === 'continuable') ready.set(member.id, member);
    }
  }
  return { boardSha256: boardSha, owners: [...ready.values()] };
}

export async function recoverPendingLaunches({ ctx, taskRoot, owner, observeExcluding }) {
  const root = resolve(taskRoot);
  const ownerId = String(owner.id);
  if (!ID.test(ownerId) || typeof observeExcluding !== 'function') throw new Error('invalid launch recovery owner/observer');
  const dir = resolve(root, `records/launch-intents/${ownerId}`);
  if (!existsSync(dir)) return [];
  const recovered = [];
  for (const name of readdirSync(dir).filter(name => name.endsWith('.json')).sort()) {
    const localId = name.slice(0, -5);
    if (!ID.test(localId)) throw new ContinuityError('UNSAFE_PATH', 'unsafe launch intent name');
    const path = safeFile(root, { path: `records/launch-intents/${ownerId}/${name}` }, 'launch intent');
    const intent = JSON.parse(readFileSync(path, 'utf8'));
    if (intent.status === 'REGISTERED') continue;
    const branchId = `${ownerId}/${localId}`;
    if (intent.format !== 1 || intent.branchId !== branchId || intent.ownerSessionId !== ownerId
      || intent.label !== `MI:${branchId}` || intent.provider !== 'spawn'
      || !SHA.test(intent.checkpointIndexSha256 ?? '') || !SHA.test(intent.promptSha256 ?? '')
      || !['STARTING', 'STARTED'].includes(intent.status)) {
      throw new ContinuityError('INVALID_STATE', `malformed launch intent ${name}`);
    }
    const matches = (await ctx.subagents.listChildren(owner.id))
      .filter(row => row.mode === 'continuable' && row.label === intent.label);
    if (matches.length !== 1 || (intent.childSessionId && intent.childSessionId !== String(matches[0].id))) {
      throw new ContinuityError('UNKNOWN_CHILD', `launch intent ${name} has ${matches.length} matching durable children; manual reconciliation required`);
    }
    const childId = String(matches[0].id);
    if (!ID.test(childId)) throw new ContinuityError('UNSAFE_PATH', 'unsafe recovered child session ID');
    const { leadState, roleState } = await observeExcluding(childId);
    if (leadState.checkpointIndex.sha256 !== intent.checkpointIndexSha256) {
      throw new ContinuityError('STALE_CHECKPOINT', 'checkpoint changed during launch recovery');
    }
    const selected = validateBoard(root, leadState, roleState, ownerId, branchId)
      .find(item => item.task.branchId === branchId);
    if (!selected || selected.task.prompt.sha256 !== intent.promptSha256) {
      throw new ContinuityError('STALE_BRANCH', `launch intent ${name} no longer matches planned task/board`);
    }
    commit(root, ownerId, branchId, childId, roleState);
    atomic(path, JSON.stringify({ ...intent, status: 'REGISTERED', childSessionId: childId }) + '\n');
    recovered.push({ branchId, childSessionId: childId });
  }
  return recovered;
}

export async function dispatchReadyChildren({ ctx, taskRoot, owner, observe,
  signal, maxPerStep = 2 }) {
  const root = resolve(taskRoot);
  if (!Number.isSafeInteger(maxPerStep) || maxPerStep < 1 || maxPerStep > 8) {
    throw new Error('auto-dispatch maxPerStep must be 1..8');
  }
  if (typeof observe !== 'function') throw new Error('auto-dispatch requires a fresh runtime observation');
  const ownerId = String(owner.id);
  if (!ID.test(ownerId)) throw new Error('unsafe owner session id');
  const spawned = [];
  for (let slot = 0; slot < maxPerStep; slot++) {
    signal?.throwIfAborted?.();
    const { leadState, roleState } = await observe();
    const [{ task, intent, prompt, board } = {}] = validateBoard(root, leadState, roleState, ownerId);
    if (!task) break;
    const file = resolve(root, intent);
    mkdirSync(resolve(file, '..'), { recursive: true });
    const label = `MI:${task.branchId}`;
    const intentData = { format: 1, branchId: task.branchId, label, status: 'STARTING',
      checkpointIndexSha256: leadState.checkpointIndex.sha256, promptSha256: task.prompt.sha256,
      ownerSessionId: ownerId, provider: 'spawn' };
    const fd = openSync(file, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(intentData) + '\n'); fsyncSync(fd); }
    finally { closeSync(fd); }
    // Unique label permits exact DSH catalog recovery if the process crashes
    // after child admission but before the local/Lead ledgers are updated.
    const isWriter = WRITER_TYPES.has(task.type);
    const roleText = isWriter ? writerPrompt(board, task.type)
      : 'CPU-only task: no shell or GPU. A design answer is diagnosis, not certification.';
    const result = await ctx.subagents.startContinuable({ provider: 'spawn', label,
      request: { parent: owner, prompt: [{ type: 'text',
        text: `MI candidate branch ${task.branchId}. Approved advisory write scopes: ${task.writeScopes.join(', ') || '(read-only)'}. Never edit the frozen spec, oracle, dev subset or tolerance; never read the hidden gate set; never self-certify. ${roleText}\n\n${prompt}` }],
        maxDepth: 2, toolFilter: { allow: isWriter ? WRITER_TOOLS : CPU_TOOLS } },
      signal: signal ?? new AbortController().signal });
    const childId = String(result.childId);
    if (!ID.test(childId)) throw new ContinuityError('UNKNOWN_CHILD', 'DSH returned unsafe child session ID');
    atomic(file, JSON.stringify({ ...intentData, status: 'STARTED', childSessionId: childId }) + '\n');
    commit(root, ownerId, task.branchId, childId, roleState);
    atomic(file, JSON.stringify({ ...intentData, status: 'REGISTERED', childSessionId: childId }) + '\n');
    spawned.push({ branchId: task.branchId, childSessionId: childId });
    // Next observe reads the newly sealed ledgers AND actual child catalog.
    // The children already admitted are free to work concurrently.
  }
  return spawned;
}
