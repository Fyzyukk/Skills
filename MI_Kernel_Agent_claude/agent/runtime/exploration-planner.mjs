// CPU-only reference policy for the Lead's rolling multi-design window.
// Returns ready task *requests*, not DSH tools, jobs, model calls or GPU locks.
// Role split follows agent/policies/bring-up-and-triage.md:
//   Architect design -> Implementor makes it compile and run on the GPU and,
//   once the golden is established, finishes preliminary debug against the
//   public golden cases -> FROZEN -> Evidence Owner judges correctness
//   (hidden gate) and then times it. A candidate frozen before the golden
//   (or against an older golden revision) goes back for golden debug first.
//   Gate FAIL -> back to the Implementor for preliminary debug (bounded
//   rounds) -> still failing, or Implementor gives up -> LEAD_TRIAGE.
//   The Lead decides whether Design is needed; LEAD_TRIAGE is not a child task.

const DESIGN = new Set(['queued', 'running', 'ready', 'blocked']);
const WRITER = new Set(['none', 'running', 'frozen', 'debugging', 'failed', 'needs_triage']);
const TRIAGE = new Set(['none', 'running', 'done']);
const EVIDENCE = new Set(['none', 'testing', 'gate_fail', 'measured', 'invalid']);
const SHA = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const isCap = n => Number.isSafeInteger(n) && n >= 0;

export function planExploration(state) {
  if (state?.approved !== true) return { status: 'NEEDS_G0_G1', actions: [] };
  if (state.scopeValid !== true) return { status: 'NEEDS_HUMAN_SCOPE', actions: [] };
  if (!ID.test(state.checkpointId ?? '') || !SHA.test(state.checkpointIndexSha256 ?? '')) {
    return { status: 'STALE_CHECKPOINT', actions: [] };
  }
  const cap = { ...state.slots };
  if (cap.triage === undefined) cap.triage = cap.design;
  const budget = state.budget ?? {};
  if (!['design', 'writer', 'triage', 'evidence'].every(key => isCap(cap[key]))
    || !isCap(budget.experimentsRemaining) || budget.verificationReserved !== true
    || !isCap(budget.correctnessDebugRounds)
    || !Array.isArray(state.candidates)) {
    return { status: 'INVALID_PLAN', actions: [] };
  }
  // Golden = Evidence-owned reference/oracle, comparator, tolerance and V0–V6
  // suite for this spec revision. No correctness judgment or correctness
  // debugging happens before it is established.
  const golden = state.golden ?? {};
  const goldenReady = golden.established === true
    && ID.test(golden.revision ?? '') && SHA.test(golden.sha256 ?? '');
  const seen = new Set();
  const worktrees = new Set();
  for (const c of state.candidates) {
    const triage = c?.triage ?? 'none';
    const rounds = c?.correctnessDebugRoundsUsed ?? 0;
    if (!ID.test(c?.id ?? '') || !ID.test(c?.mechanismId ?? '') || seen.has(c.id)
      || !DESIGN.has(c.design) || !WRITER.has(c.writer) || !EVIDENCE.has(c.evidence)
      || !TRIAGE.has(triage) || !isCap(rounds)
      || c.checkpointId !== state.checkpointId
      || c.checkpointIndexSha256 !== state.checkpointIndexSha256
      || !Number.isFinite(c.score ?? NaN)) {
      return { status: 'INVALID_CANDIDATE', actions: [] };
    }
    seen.add(c.id);
    if (c.design === 'ready' && (!SHA.test(c.designSha256 ?? '') || c.leadDesignGate !== 'ACCEPT')) {
      return { status: 'MISSING_D1_D3_GATE', actions: [] };
    }
    // The writer may never be the one who judges its own binary.
    if (c.writerSessionId && c.evidenceOwnerSessionId
      && c.writerSessionId === c.evidenceOwnerSessionId) {
      return { status: 'SELF_CERTIFICATION', actions: [] };
    }
    if (c.design === 'ready') {
      const path = c.worktreePath;
      const key = process.platform === 'win32' && typeof path === 'string' ? path.toLowerCase() : path;
      if (typeof path !== 'string' || !path.startsWith('worktrees/')
        || path.split('/').some(part => !part || part === '.' || part === '..')
        || path.includes('\\') || path.includes(':') || worktrees.has(key)) {
        return { status: 'WORKTREE_CONFLICT', actions: [] };
      }
      worktrees.add(key);
    }
  }
  const active = {
    design: state.candidates.filter(c => c.design === 'running').length,
    writer: state.candidates.filter(c => ['running', 'debugging'].includes(c.writer)).length,
    triage: state.candidates.filter(c => c.triage === 'running').length,
    evidence: state.candidates.filter(c => c.evidence === 'testing').length,
  };
  if (Object.keys(active).some(key => active[key] > cap[key])) {
    return { status: 'SLOTS_OVERCOMMITTED', actions: [] };
  }
  const ranked = [...state.candidates].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const actions = [];
  // A mechanism is occupied while any of its candidates is designed, written,
  // debugged, waiting for the Lead or frozen; never fill a slot with a duplicate.
  const activeMechanisms = new Set(state.candidates.filter(c =>
    c.design === 'running' || ['running', 'frozen', 'debugging', 'needs_triage'].includes(c.writer)
  ).map(c => c.mechanismId));
  const free = Object.fromEntries(Object.keys(active).map(key => [key, cap[key] - active[key]]));
  let newCandidateSlots = budget.experimentsRemaining;

  // 1. Correctness failures. A gate FAIL returns to the Implementor first while
  //    debug rounds remain; it reaches the Lead only when the rounds are spent.
  //    An Implementor that gives up (needs_triage) also goes to the Lead.
  for (const c of ranked) {
    if ((c.triage ?? 'none') !== 'none') continue;
    const used = c.correctnessDebugRoundsUsed ?? 0;
    if (c.evidence === 'gate_fail' && c.writer === 'frozen' && goldenReady
      && used < budget.correctnessDebugRounds) {
      // Hidden-gate FAIL: same Implementor, with a public reproducer.
      if (free.writer === 0) continue;
      actions.push({ type: 'START_CORRECTNESS_DEBUG', candidateId: c.id, gpu: false,
        round: used + 1, goldenRevision: golden.revision });
      free.writer -= 1;
      continue;
    }
    if (c.writer === 'needs_triage'
      || (c.evidence === 'gate_fail' && used >= budget.correctnessDebugRounds)) {
      if (free.triage === 0) continue;
      actions.push({ type: 'LEAD_TRIAGE', candidateId: c.id, gpu: false, owner: 'lead',
        source: c.writer === 'needs_triage' ? 'IMPLEMENTOR' : 'DEBUG_ROUNDS_SPENT' });
      free.triage -= 1;
    }
  }
  // 1b. Frozen without preliminary golden debug for the CURRENT golden (frozen
  //     before the golden existed, or the golden was revised): back to the
  //     Implementor before Evidence may see it.
  const goldenDebugged = c => goldenReady && c.goldenDebugRevision === golden.revision;
  for (const c of ranked) {
    if (!goldenReady || c.writer !== 'frozen' || c.evidence !== 'none' || goldenDebugged(c)) continue;
    if ((c.triage ?? 'none') !== 'none' || free.writer === 0) continue;
    actions.push({ type: 'START_GOLDEN_DEBUG', candidateId: c.id, gpu: false,
      goldenRevision: golden.revision });
    free.writer -= 1;
  }
  // 2. Writers for ready designs: compile and run on the GPU, plus preliminary
  //    golden debug once the golden exists. GPU runs go through the shared
  //    per-card scheduler inside the writer task.
  const handoffBar = goldenReady ? 'COMPILE_GPU_RUN_AND_GOLDEN_DEBUG' : 'COMPILE_AND_GPU_RUN';
  for (const c of ranked) {
    if (c.design !== 'ready' || c.writer !== 'none') continue;
    if (free.writer === 0 || newCandidateSlots === 0 || activeMechanisms.has(c.mechanismId)) continue;
    actions.push({ type: 'START_WRITER', candidateId: c.id, gpu: false, handoffBar,
      ...goldenReady ? { goldenRevision: golden.revision } : {} });
    free.writer -= 1;
    newCandidateSlots -= 1;
    activeMechanisms.add(c.mechanismId);
  }
  // 3. New distinct designs; no filler duplicate mechanism just to fill a cap.
  for (const c of ranked) {
    if (free.design === 0 || newCandidateSlots === 0) break;
    if (c.design !== 'queued' || activeMechanisms.has(c.mechanismId)) continue;
    actions.push({ type: 'START_DESIGN', candidateId: c.id, gpu: false });
    activeMechanisms.add(c.mechanismId);
    free.design -= 1;
    newCandidateSlots -= 1;
  }
  if (state.candidates.length === 0 && free.design > 0 && newCandidateSlots > 0) {
    actions.push({ type: 'REQUEST_ARCHITECT_IDEAS', slots: Math.min(free.design, newCandidateSlots), gpu: false });
  }
  // 4. Evidence Owner: correctness judgment (hidden gate) then timing, FROZEN
  //    binaries that finished golden debug for the current golden only.
  const frozenWaiting = ranked.filter(c => c.writer === 'frozen' && c.evidence === 'none');
  const evidenceReady = frozenWaiting.filter(goldenDebugged);
  const gpu = state.gpu ?? {};
  const gpuSlots = gpu.parallelismVerified === true
    ? Math.max(0, (isCap(gpu.maxConcurrent) ? gpu.maxConcurrent : 0) - active.evidence)
    : Math.max(0, 1 - active.evidence);
  if (gpu.authorized === true && goldenReady) {
    for (const c of evidenceReady.slice(0, Math.min(gpuSlots, free.evidence))) {
      if (!ID.test(c.writerSessionId ?? '') || !ID.test(c.evidenceOwnerSessionId ?? '')
        || !SHA.test(c.codeObjectSha256 ?? '') || !c.actualPath) {
        return { status: 'MISSING_FROZEN_IDENTITY', actions: [] };
      }
      actions.push({ type: 'REQUEST_PERF_EVALUATION', candidateId: c.id, gpu: true,
        steps: ['HIDDEN_GATE', 'TIMING'], goldenRevision: golden.revision,
        resourceMode: gpu.parallelismVerified === true ? 'AUTHORIZED_QUEUE' : 'SERIAL_QUEUE_ONLY' });
    }
  }
  if (!actions.length && frozenWaiting.length && !goldenReady) {
    return { status: 'WAIT_GOLDEN', actions };
  }
  return { status: actions.length ? 'ACTIVE' : (budget.experimentsRemaining === 0 ? 'STOP_NEW_CANDIDATES' : 'WAIT_DEPENDENCIES'),
    actions };
}
