// Pure policy for the MI team plugin. No DSH imports: everything here works on
// plain TeamTaskView / TeamMemberView objects so it can be unit-tested.
//
// Task tags are plain lines inside a task description, for example:
//   mi-owner: implementor
//   mi-stage: writer
//   mi-candidate: cand-a
//   mi-worktree: C:/work/repo/worktrees/cand-a
// The DSH task board stays authoritative; tags say who should own a task once
// it is ready and which worktree it works in.
import { isAbsolute, relative, resolve, sep } from 'node:path';

const NAME = /^[a-z][a-z0-9-]{0,63}$/;
const CANDIDATE = /^[A-Za-z0-9_-]{1,64}$/;
const ROUND = /^[A-Za-z0-9_-]{1,32}$/;
const SKETCH = /^[A-Za-z0-9_-]{1,32}\/F\d{1,3}$/;
const DISPATCHABLE = new Set(['running', 'inactive']);

export function readTag(description, key) {
  const match = new RegExp(`^\\s*${key}:\\s*(\\S+)\\s*$`, 'mi').exec(description ?? '');
  return match ? match[1] : undefined;
}

export function designatedOwner(task) {
  const owner = readTag(task.description, 'mi-owner');
  return owner !== undefined && NAME.test(owner) ? owner : undefined;
}

/**
 * Which ready, unowned tasks the plugin should assign now.
 * @param tasks - current non-deleted TeamTaskView[] from listTasks(lead).
 * @param members - TeamMemberView[] from listMembers(lead).
 * @param attempted - Set of `${id}@${revision}` already tried (dedup).
 * @returns [{ taskId, revision, owner }] in board order.
 */
export function planDispatch(tasks, members, attempted = new Set()) {
  const live = new Map(members
    .filter(m => m.role === 'teammate' && DISPATCHABLE.has(m.status))
    .map(m => [m.name, m]));
  const plan = [];
  for (const task of tasks) {
    if (task.status !== 'pending' || task.ready !== true || task.ownerName !== undefined) continue;
    const owner = designatedOwner(task);
    if (owner === undefined || !live.has(owner)) continue;
    const key = `${task.id}@${task.revision}`;
    if (attempted.has(key)) continue;
    plan.push({ taskId: task.id, revision: task.revision, owner });
  }
  return plan;
}

/**
 * Worktrees a task hands over: its own `mi-worktree` and those of the tasks it
 * was blocked by (the previous stage). Used in the dispatch message so every
 * handoff names the worktree explicitly.
 */
export function handoffWorktrees(task, tasks) {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const out = [];
  const own = readTag(task.description, 'mi-worktree');
  if (own) out.push({ path: own, from: task.id, own: true });
  for (const id of task.blockedBy ?? []) {
    const blocker = byId.get(id);
    const path = blocker && readTag(blocker.description, 'mi-worktree');
    if (path && !out.some(w => w.path === path)) out.push({ path, from: id, own: false });
  }
  return out;
}

export function dispatchMessage(task, tasks) {
  const worktrees = handoffWorktrees(task, tasks);
  const lines = [`[mi-kernel-team] Task ${task.id} "${task.subject}" is ready and is now assigned to you `
    + `(revision ${task.revision}). Read it with team_task_get, do it, then complete it with team_task_update `
    + `and report to "lead".`];
  if (worktrees.length) {
    lines.push('Worktree handoff:');
    for (const w of worktrees) lines.push(`- ${w.path} (${w.own ? 'this task' : `from ${w.from}`})`);
  }
  const scopes = task.writeScopes ?? [];
  lines.push(scopes.length
    ? `You may write only inside: ${scopes.join(', ')}. Shell commands must also stay inside them.`
    : 'This task grants no write scope: do not modify files.');
  return lines.join('\n');
}

function line(task) {
  const stage = readTag(task.description, 'mi-stage');
  const cand = readTag(task.description, 'mi-candidate');
  const tree = readTag(task.description, 'mi-worktree');
  const space = readTag(task.description, 'mi-design-space');
  const tags = [stage && `stage ${stage}`, cand && `candidate ${cand}`, tree && `worktree ${tree}`,
    space && `design-space ${space}`].filter(Boolean).join(', ');
  return `- ${task.id} r${task.revision} "${task.subject}"${tags ? ` (${tags})` : ''}`;
}

function capped(items, max) {
  const shown = items.slice(0, max);
  if (items.length > max) shown.push(`- … ${items.length - max} more (team_task_list)`);
  return shown;
}

/**
 * Per-member runtime context. Empty string when there is no team work, so a
 * root session without teammates is not affected.
 */
export function renderWorkContext({ role, name, tasks, members, children = [], max = 12 }) {
  const teammates = members.filter(m => m.role === 'teammate');
  if (teammates.length === 0 && tasks.length === 0) return '';
  const header = 'MI team work (task board is authoritative; re-read with team_task_get before acting).';
  if (role === 'teammate') {
    const mine = tasks.filter(t => t.ownerName === name && t.status === 'in_progress');
    const waiting = tasks.filter(t => t.status === 'pending' && t.ownerName === undefined
      && designatedOwner(t) === name);
    const scopes = [...new Set(mine.flatMap(t => t.writeScopes ?? []))];
    const out = [header, `You are "${name}". Only the Lead assigns tasks; you dispatch work only to your own subagents.`];
    out.push(mine.length ? 'In progress and owned by you:' : 'You own no in-progress task.');
    out.push(...capped(mine.map(line), max));
    out.push(scopes.length ? `Your write scope: ${scopes.join(', ')}` : 'You have no write scope right now: do not modify files.');
    if (waiting.length) {
      out.push('Designated to you, not yet ready (blocked) or awaiting assignment:');
      out.push(...capped(waiting.map(t => `${line(t)}${t.ready ? '' : ` blocked by ${t.blockedBy.join(', ')}`}`), max));
    }
    if (children.length) {
      out.push('Live child agents you started:');
      out.push(...capped(children.map(c => `- ${c.id} ${c.status}`), max));
    }
    out.push('When a task is done, complete it with team_task_update and tell "lead" what changed (name the worktree).');
    return out.join('\n');
  }
  const active = new Set(teammates.filter(m => DISPATCHABLE.has(m.status)).map(m => m.name));
  const inProgress = tasks.filter(t => t.status === 'in_progress');
  const stuck = inProgress.filter(t => t.ownerName !== 'lead' && !active.has(t.ownerName));
  const readyUnowned = tasks.filter(t => t.status === 'pending' && t.ready && t.ownerName === undefined);
  const needsLead = readyUnowned.filter(t => {
    const owner = designatedOwner(t);
    return owner === undefined || owner === 'lead' || !active.has(owner);
  });
  const blocked = tasks.filter(t => t.status === 'pending' && !t.ready).length;
  const out = [header];
  const byOwner = new Map();
  for (const t of inProgress) byOwner.set(t.ownerName, (byOwner.get(t.ownerName) ?? 0) + 1);
  out.push(`In progress: ${inProgress.length}${byOwner.size ? ` (${[...byOwner].map(([o, n]) => `${o} ${n}`).join(', ')})` : ''}; blocked: ${blocked}; completed: ${tasks.filter(t => t.status === 'completed').length}.`);
  if (needsLead.length) {
    out.push('Ready tasks that need your decision (no active mi-owner):');
    out.push(...capped(needsLead.map(line), max));
  }
  if (stuck.length) {
    out.push('In-progress tasks whose owner is not active (failed/superseded/provisioning) — reassign or replace:');
    out.push(...capped(stuck.map(t => `${line(t)} owner ${t.ownerName}`), max));
  }
  const open = stage => tasks.filter(t => t.status !== 'completed' && readTag(t.description, 'mi-stage') === stage).length;
  const ideation = open('ideation');
  const designs = open('design');
  const writers = open('writer') + open('debug');
  out.push(`Design pipeline: ideation rounds open ${ideation}, design cards open ${designs}, writer/debug open ${writers}.`
    + (ideation === 0 && designs <= writers
      ? ' Design is not ahead of implementation: start mi_design_round now (do not wait for candidates to settle).'
      : ''));
  out.push('Ready tasks with an active mi-owner are assigned and the owner is woken automatically. Only you create and assign tasks.');
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Authority: only the Lead dispatches to teammates.

const TEAMMATE_TASK_ACTIONS = new Set(['complete']);

/**
 * Decide whether a Team tool call made by a TEAMMATE is allowed.
 * @returns undefined to allow, or a denial reason.
 */
export function teammateTeamToolDenial(toolName, args, { messageTargets = 'lead-only', ownChildIds = new Set() } = {}) {
  if (toolName === 'team_task_create') {
    return 'Only the Team Lead creates and assigns tasks. Ask "lead" with send_message; dispatch your own work only to your subagents.';
  }
  if (toolName === 'team_task_update' && !TEAMMATE_TASK_ACTIONS.has(args?.action)) {
    return `Teammates may only complete their own tasks (action "complete"). "${args?.action}" changes assignment or the board; ask "lead".`;
  }
  if (toolName === 'send_message' && messageTargets === 'lead-only') {
    const target = args?.target;
    if (target !== 'lead' && !ownChildIds.has(target)) {
      return 'Teammates message only "lead" (and their own subagents). Route requests for other teammates through the Lead.';
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Write scopes (worktree isolation).

function normalized(path) {
  const full = resolve(path);
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

export function insideAny(target, scopes) {
  const t = normalized(target);
  return scopes.some(scope => {
    const s = normalized(scope);
    if (t === s) return true;
    const rel = relative(s, t);
    return rel !== '' && !isAbsolute(rel) && !rel.split(sep).includes('..');
  });
}

/**
 * Write-scope decision for a file-writing tool.
 * @param filePath - the tool's file path argument.
 * @param cwd - working directory of the calling agent (relative paths).
 * @param scopes - absolute scope paths granted by the responsible teammate's in-progress tasks.
 * @returns undefined to allow, or a denial reason.
 */
export function writeScopeDenial(filePath, cwd, scopes, memberName) {
  if (typeof filePath !== 'string' || !filePath.trim()) return undefined; // let the tool report bad input
  const target = isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
  if (!scopes.length) {
    return `"${memberName}" owns no in-progress task with a write scope, so file writes are blocked. Ask "lead" for a task.`;
  }
  if (insideAny(target, scopes)) return undefined;
  return `Write outside the task's write scope is blocked: ${target}. Allowed: ${scopes.join(', ')} (worktree isolation).`;
}

export function resolveScopes(writeScopes, baseDir) {
  return writeScopes.map(s => (isAbsolute(s) ? resolve(s) : resolve(baseDir, s)));
}

// ---------------------------------------------------------------------------
// Candidate pipeline task templates.

const RULES = {
  design: [
    'Promote the selected design-space sketch (mi-sketch, if given) to a full D1–D3 design card (agent/method/kernel-design.md) in this task\'s write scope: math/numeric equivalence with counterexamples, per workload×gfx resource prediction, producer→consumer/sync DAG, expected emitted and exercised change, falsifier.',
    'Split independent D1/D2/D3 sub-analyses (e.g. per bucket × gfx forecast, equivalence counterexample search) across your own subagents in ONE message; you merge and sign the card.',
    'Report the design path and SHA to "lead" when you complete this task.',
  ],
  writer: [
    'Work ONLY in the worktree named here (write scope is enforced for file tools; keep shell commands inside it too). One writer per worktree.',
    'Handoff bar (agent/policies/bring-up-and-triage.md): the candidate COMPILES and RUNS ON THE GPU (launches and completes, no fault/hang, outputs written, dispatched path confirmed), on your own single-card reservation. No rocprof/ATT/PMC, no timing for ranking.',
    'If the golden is established, finish preliminary debug against the public golden cases BEFORE handoff and record the golden revision. This is debugging, not a correctness verdict; never edit the golden.',
    'Fan out with the `subagent` tool (one call per independent piece, all in one message); give each subagent a sub-directory of the worktree.',
    'Cannot make it build/run/pass public golden within the bring-up budget → write triage-request.md in your records scope and tell "lead"; the Lead decides whether Design is needed.',
    'Complete this task only with a FROZEN identity, and tell "lead": worktree path + branch + commit, source/build/code-object hashes, dispatched path, golden revision debugged against.',
  ],
  debug: [
    'Correctness debug round: reproduce with the public reproducer below and the public golden cases in the SAME worktree; never ask for hidden inputs.',
    'Fix, confirm it still compiles and runs on the GPU, freeze a NEW binary (old gate/timing results do not carry over) and complete this task naming worktree, commit and new hashes.',
    'Cannot fix → write triage-request.md and tell "lead".',
  ],
  perf: [
    'Accept only the FROZEN identity from the worktree handoff (golden revision must match the current golden). Do not modify the worktree.',
    'Run the hidden gate ONCE on the exact binary to be timed. Do not debug or investigate failures.',
    'Gate FAIL: complete this task with the FAIL recorded in your records scope (case IDs, V family, error class, a PUBLIC reproducer — never hidden values) and tell "lead". The Lead opens the debug round with mi_correctness_debug_round.',
    'Gate PASS: baseline, unprofiled A/A–A/B, held-out rerun, ATT-first then targeted PMC on Architect request; keep correctness.md and measurement.md separate.',
  ],
};

function validNames(pairs) {
  for (const [field, value] of pairs) {
    if (!NAME.test(value ?? '') || value === 'lead') throw new Error(`${field} must be a teammate name`);
  }
}

function body(tags, hypothesis, extra, rules) {
  return [...Object.entries(tags).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`), '',
    hypothesis ? `Hypothesis: ${hypothesis.trim()}` : '', ...extra, '', ...rules.map(r => `- ${r}`)]
    .filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n');
}

const fwd = p => p.replace(/\\/g, '/');

/**
 * DSH task-board write_scopes are workspace-relative (no drive, no `..`):
 * express an absolute path relative to the Lead's working directory.
 */
export function scopeFor(baseDir, absPath) {
  const rel = relative(resolve(baseDir), resolve(absPath));
  if (!rel || isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
    throw new Error(`${absPath} is not inside the Lead working directory ${baseDir}; put the repository/records under it or change the Lead's directory`);
  }
  return fwd(rel);
}

/**
 * Task specs for one candidate: design → writer → perf, chained by blockers.
 * @param recordsDir - absolute records/experiments/<candidate> directory.
 * @param worktreePath - absolute worktree directory (created by the caller).
 */
export function candidatePipeline({ candidateId, hypothesis, designOwner, writerOwner, evidenceOwner,
  goldenRevision, worktreePath, recordsDir, baseDir, sketch }) {
  if (!CANDIDATE.test(candidateId ?? '')) throw new Error('candidate_id must be 1-64 of [A-Za-z0-9_-]');
  validNames([['design_owner', designOwner], ['writer_owner', writerOwner], ['evidence_owner', evidenceOwner]]);
  if (writerOwner === evidenceOwner) throw new Error('writer_owner and evidence_owner must differ (no self-certification)');
  if (typeof hypothesis !== 'string' || !hypothesis.trim()) throw new Error('hypothesis is required');
  if (!isAbsolute(worktreePath ?? '') || !isAbsolute(recordsDir ?? '')) throw new Error('worktree and records paths must be absolute');
  const tree = fwd(worktreePath);
  const rec = fwd(recordsDir);
  const golden = goldenRevision ? `Current golden revision: ${goldenRevision}.` : 'Golden not yet established (handoff = compile + GPU run; golden debug later).';
  if (sketch !== undefined && !SKETCH.test(sketch)) throw new Error('sketch must look like <round>/F<n>, e.g. r2/F3');
  const tags = (stage, owner, extra = {}) => ({ 'mi-owner': owner, 'mi-stage': stage, 'mi-candidate': candidateId, ...extra });
  const base = baseDir ?? worktreePath;
  const s = p => scopeFor(base, p);
  return [
    { key: 'design', subject: `${candidateId}: design D1–D3`, writeScopes: [s(`${rec}/design`)],
      description: body(tags('design', designOwner, sketch ? { 'mi-sketch': sketch } : {}), hypothesis,
        [`Records: ${rec}/design`, ...sketch ? [`From design-space sketch: ${sketch}`] : []], RULES.design) },
    { key: 'writer', subject: `${candidateId}: implement and bring up`, writeScopes: [s(tree), s(`${rec}/implementation`)],
      description: body(tags('writer', writerOwner, { 'mi-worktree': tree }), hypothesis,
        [`Worktree: ${tree}`, `Records: ${rec}/implementation`, golden], RULES.writer) },
    { key: 'perf', subject: `${candidateId}: hidden gate and performance`, writeScopes: [s(`${rec}/evidence`)],
      description: body(tags('perf', evidenceOwner, { 'mi-worktree': tree, 'mi-writer': writerOwner }), hypothesis,
        [`Worktree (read-only for you): ${tree}`, `Records: ${rec}/evidence`, golden], RULES.perf) },
  ];
}

/** Debug round + re-gate task specs after a gate FAIL (created by the Lead). */
export function debugRound({ candidateId, round, reproducer, writerOwner, evidenceOwner, worktreePath, recordsDir, baseDir }) {
  if (!CANDIDATE.test(candidateId ?? '')) throw new Error('candidate_id must be 1-64 of [A-Za-z0-9_-]');
  if (!Number.isSafeInteger(round) || round < 1) throw new Error('round must be a positive integer');
  validNames([['writer_owner', writerOwner], ['evidence_owner', evidenceOwner]]);
  if (writerOwner === evidenceOwner) throw new Error('writer_owner and evidence_owner must differ');
  if (typeof reproducer !== 'string' || !reproducer.trim()) throw new Error('reproducer (public case IDs, V family, error class) is required');
  const tree = fwd(worktreePath);
  const rec = fwd(recordsDir);
  const base = baseDir ?? worktreePath;
  const s = p => scopeFor(base, p);
  return [
    { key: 'debug', subject: `${candidateId}: correctness debug round ${round}`, writeScopes: [s(tree), s(`${rec}/implementation`)],
      description: body({ 'mi-owner': writerOwner, 'mi-stage': 'debug', 'mi-candidate': candidateId, 'mi-worktree': tree, 'mi-round': String(round) },
        '', [`Worktree: ${tree}`, `Public reproducer: ${reproducer.trim()}`], RULES.debug) },
    { key: 'regate', subject: `${candidateId}: re-gate round ${round}`, writeScopes: [s(`${rec}/evidence`)],
      description: body({ 'mi-owner': evidenceOwner, 'mi-stage': 'regate', 'mi-candidate': candidateId, 'mi-worktree': tree, 'mi-round': String(round) },
        '', [`Worktree (read-only for you): ${tree}`], RULES.perf) },
  ];
}

// ---------------------------------------------------------------------------
// Design-space rounds: divergent exploration BEFORE candidates exist.
//
// The Architect gets one ideation task per round, fans out one subagent per
// assigned mechanism family/axis in a single message (plus a red-team child),
// and merges the result into <round dir>/design-space.md. The Lead then picks
// candidates from that map (mi_candidate_pipeline with sketch: <round>/F<n>).

export const DEFAULT_AXES = [
  'memory-access-layout', 'tiling-blocking', 'pipelining-overlap', 'instruction-selection',
  'fusion-epilogue', 'algorithmic-reformulation', 'work-decomposition', 'occupancy-resources',
  'synchronization', 'launch-dispatch',
];

const STATUSES = ['SKETCHED', 'REJECTED', 'NEEDS-DIAGNOSIS'];

/**
 * Parse design-space.md. A considered family is a heading line
 *   ### F<n>: <name> | axis: <axis> | status: SKETCHED|REJECTED|NEEDS-DIAGNOSIS
 * @returns {{ families: {id,name,axis,status}[], axes: string[], hasRedTeam: boolean, hasRanking: boolean }}
 */
export function parseDesignSpace(text) {
  const families = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const m = /^###\s+(F\d{1,3})\s*:\s*(.*)$/.exec(raw.trim());
    if (!m) continue;
    const parts = m[2].split('|').map(x => x.trim());
    const field = key => parts.find(x => x.toLowerCase().startsWith(`${key}:`))?.slice(key.length + 1).trim();
    const status = (field('status') ?? '').toUpperCase();
    families.push({ id: m[1], name: parts[0], axis: (field('axis') ?? '').toLowerCase(), status });
  }
  const unique = new Map(families.map(f => [f.id, f]));
  const list = [...unique.values()];
  return {
    families: list,
    axes: [...new Set(list.map(f => f.axis).filter(Boolean))],
    hasRedTeam: /^##\s+Red[- ]team/mi.test(String(text ?? '')),
    hasRanking: /^##\s+Ranking/mi.test(String(text ?? '')),
  };
}

/**
 * Breadth gate for completing an ideation task.
 * @returns undefined when the round may complete, otherwise the reason.
 */
export function designSpaceDenial(text, { minFamilies, minAxes, childrenStarted, minSubagents }) {
  if (text === undefined) return 'design-space.md is missing in this round\'s directory; write it (see agent/method/design-space.template.md) before completing.';
  const parsed = parseDesignSpace(text);
  const problems = [];
  const bad = parsed.families.filter(f => !STATUSES.includes(f.status) || !f.axis);
  if (bad.length) problems.push(`families without a valid "axis:" and "status: ${STATUSES.join('|')}": ${bad.map(f => f.id).join(', ')}`);
  if (parsed.families.length < minFamilies) {
    problems.push(`only ${parsed.families.length} considered families (need >= ${minFamilies}; rejected ones count — list what you considered and why it was rejected)`);
  }
  if (parsed.axes.length < minAxes) problems.push(`only ${parsed.axes.length} distinct axes (need >= ${minAxes}; do not submit variants of one idea)`);
  if (!parsed.families.some(f => f.status === 'SKETCHED')) problems.push('no family is SKETCHED');
  if (!parsed.hasRedTeam) problems.push('missing "## Red-team" section (challenge of the favourite)');
  if (!parsed.hasRanking) problems.push('missing "## Ranking" section');
  if (childrenStarted !== undefined && childrenStarted < minSubagents) {
    problems.push(`only ${childrenStarted} subagent(s) started for this round (need >= ${minSubagents}; start one per assigned family in ONE message)`);
  }
  return problems.length ? `Design-space round not complete: ${problems.join('; ')}.` : undefined;
}

const IDEATION_RULES = [
  'Goal: DIVERGE before anyone commits. Map the option space for the stated objective; do not write full D1–D3 cards here.',
  'Fan out in ONE message: start one subagent per assigned axis/family below (fresh, or fork with an explicit "explore ONLY this axis; do not return to <current favourite>" instruction), plus one red-team subagent that argues against the current favourite. Each child writes its sketch into this round directory (sketch-F<n>.md).',
  'Do NOT wait for ATT/PMC to start sketching. Use existing evidence when present; mark what a trace would promote or kill (NEEDS-DIAGNOSIS) and request the smallest discriminating ATT/PMC from the Evidence Owner via "lead".',
  'Each family: mechanism, D2-lite forecast (bytes/FLOP/VGPR/LDS/occupancy delta per bucket × gfx, with formulas or ranges), expected effect range, prerequisites and risks, kill criterion, the ATT/PMC signal that would promote or kill it, rough cost. Rejected families stay listed with the reason.',
  'Merge into design-space.md using agent/method/design-space.template.md: one "### F<n>: <name> | axis: <axis> | status: SKETCHED|REJECTED|NEEDS-DIAGNOSIS" heading per considered family, then "## Ranking" and "## Red-team". Never fabricate filler; but claiming that only one idea is feasible requires the rejected families with reasons.',
  'Completion is gated by the plugin (families, distinct axes, red-team, ranking, subagents started). Tell "lead" the ranked shortlist; the Lead selects candidates (mi_candidate_pipeline with sketch: <round>/F<n>).',
];

/** Ideation task spec for one design-space round. */
export function designRoundSpec({ round, objective, architect, minFamilies, minAxes, axes, roundDir, baseDir, minSubagents }) {
  if (!ROUND.test(round ?? '')) throw new Error('round must be 1-32 of [A-Za-z0-9_-]');
  validNames([['architect', architect]]);
  if (typeof objective !== 'string' || !objective.trim()) throw new Error('objective is required');
  if (!Number.isSafeInteger(minFamilies) || minFamilies < 1) throw new Error('min_families must be a positive integer');
  if (!Number.isSafeInteger(minAxes) || minAxes < 1 || minAxes > minFamilies) throw new Error('min_axes must be 1..min_families');
  const assigned = (axes?.length ? axes : DEFAULT_AXES).map(a => String(a).toLowerCase());
  const dir = fwd(roundDir);
  return {
    subject: `design-space round ${round}`,
    writeScopes: [scopeFor(baseDir, roundDir)],
    description: body({
      'mi-owner': architect, 'mi-stage': 'ideation', 'mi-round': round, 'mi-design-space': dir,
      'mi-min-families': String(minFamilies), 'mi-min-axes': String(minAxes), 'mi-min-subagents': String(minSubagents),
    }, '', [`Objective: ${objective.trim()}`, `Round directory: ${dir}`,
      `Need >= ${minFamilies} considered families over >= ${minAxes} distinct axes and >= ${minSubagents} subagents.`,
      `Axes to cover (assign one child each, at least ${minAxes}): ${assigned.join(', ')}`], IDEATION_RULES),
  };
}
// ---------------------------------------------------------------------------
// Sketch provenance (optional): when a candidate names a design-space sketch,
// it must be a SKETCHED family of a COMPLETED round.

/**
 * @param sketch - "<round>/F<n>" or undefined (no sketch: nothing to check).
 * @param tasks - the Team's tasks.
 * @param readSpace - (dir) => design-space.md text or undefined.
 * @returns undefined when allowed, otherwise the reason.
 */
export function sketchDenial(sketch, tasks, readSpace) {
  if (sketch === undefined) return undefined;
  if (!SKETCH.test(sketch)) return 'sketch must look like <round>/F<n>, e.g. r1/F2';
  const [round, family] = sketch.split('/');
  const rounds = tasks.filter(t => readTag(t.description, 'mi-stage') === 'ideation' && readTag(t.description, 'mi-round') === round);
  if (!rounds.length) return `sketch ${sketch}: no design-space round "${round}" on this board.`;
  const done = rounds.find(t => t.status === 'completed');
  if (!done) return `sketch ${sketch}: design-space round "${round}" is not completed yet.`;
  const fam = parseDesignSpace(readSpace(readTag(done.description, 'mi-design-space'))).families.find(f => f.id === family);
  if (!fam) return `sketch ${sketch}: ${family} is not a family in round "${round}".`;
  if (fam.status !== 'SKETCHED') return `sketch ${sketch} is ${fam.status}, not SKETCHED (resolve NEEDS-DIAGNOSIS first; never promote a REJECTED family).`;
  return undefined;
}

// ---------------------------------------------------------------------------
// Intake gate (task-loop §1, launch prompt §2): the first response is intake
// only, and nothing that builds the team or starts work happens before the
// HUMAN approves G0/G1. Both the intake marker and the approval must come from
// host-attested human messages (user/message with source.kind 'user' in the
// root session), the same authority DSH's goal tools use; a teammate, a
// subagent or the Lead itself cannot produce one.

export const INTAKE_MARKER = /\bMI-INTAKE\b/i;
const APPROVAL = /^\s*MI-G0G1-APPROVED:\s*(\S.*?)\s*$/im;
const REVOKE = /^\s*MI-G0G1-REVOKED\b/im;

/** Tools that build the team or start work; blocked while intake is open. */
export const INTAKE_BLOCKED_TOOLS = new Set([
  'spawn_teammate', 'replace_teammate', 'team_task_create', 'subagent', 'subagent_fork', 'workflow',
  'create_worktree', 'mi_design_round', 'mi_candidate_pipeline', 'mi_correctness_debug_round', 'mi_worker', 'mi_loop',
]);

/**
 * Fold the human messages of a root session, in order.
 * @param humanTexts - texts of host-attested human messages, oldest first.
 * @param forced - true when the root is listed in intakeRootSessionIds.
 * @returns {{ required: boolean, approved: string | undefined }}
 */
export function intakeState(humanTexts, forced = false) {
  let required = forced;
  let approved;
  for (const text of humanTexts) {
    if (INTAKE_MARKER.test(text)) required = true;
    if (REVOKE.test(text)) approved = undefined;
    const match = APPROVAL.exec(text);
    if (match && required) approved = match[1];
  }
  return { required, approved };
}

export function intakeDenial(toolName, state) {
  if (!state.required || state.approved !== undefined || !INTAKE_BLOCKED_TOOLS.has(toolName)) return undefined;
  return `Intake gate: G0/G1 is not approved yet, so "${toolName}" is blocked. The first response is intake only `
    + '(objective, per-role model/backend table, run config, missing decisions, read-only validation plan; agent/loop/task-loop.md §1). '
    + 'Ask the human to approve the exact revisions by sending a line "MI-G0G1-APPROVED: <run-config/spec/plan revision or hash>".';
}

export function renderIntake(state) {
  if (!state.required) return '';
  return state.approved !== undefined
    ? `Intake: G0/G1 approved by the human ("${state.approved}"). Work only within that approved run config; a material change needs re-approval.`
    : 'Intake gate OPEN: G0/G1 not approved. Intake only — no teammates, delegation, tasks, worktrees, builds, kernel runs, benchmarks or profiling. '
      + 'Present the intake (agent/loop/task-loop.md §1) and ask the human to send "MI-G0G1-APPROVED: <exact revision/hash>".';
}

// ---------------------------------------------------------------------------
// Single-loop trial mode (2026-10-28, temporary). A session whose HUMAN launch
// message carries `MI-SINGLE-LOOP` runs one main agent loop instead of a team
// of persistent roles (prompts/kernel-loop-single.md). The plugin then:
//   - refuses persistent teammates (subagents stay available after intake);
//   - keeps the root agent out of the sealed hidden-test directory, so the
//     author cannot read what will judge it (fresh verifier subagents can);
//   - counts kernel-wiki lookups made by the loop and its subagents and keeps a
//     kernel-wiki-first reminder in the required work context.

export const SINGLE_LOOP_MARKER = /\bMI-SINGLE-LOOP\b/i;
export const SINGLE_LOOP_BLOCKED_TOOLS = new Set(['spawn_teammate', 'replace_teammate']);
const SHELL_TOOLS = new Set(['pwsh', 'powershell', 'bash', 'sh', 'shell', 'exec_command', 'run_command']);
const PATH_TOOLS = new Set(['read', 'write', 'edit', 'grep', 'glob', 'read_image', 'list', 'ls']);

export function singleLoopOn(humanTexts, forced = false) {
  return forced || humanTexts.some(text => SINGLE_LOOP_MARKER.test(text));
}

const norm = value => String(value ?? '').replace(/\\/g, '/');
const argText = (args, keys) => keys.map(k => norm(args?.[k])).filter(Boolean).join(' ');

/** A short label when this tool call consults kernel-wiki (or a skill that reads it), else undefined. */
export function wikiLookup(toolName, args) {
  if (toolName === 'skill') {
    const skill = String(args?.name ?? '');
    return /^(kernel-wiki|rocprof-report)$/.test(skill) ? `skill ${skill}` : undefined;
  }
  if (SHELL_TOOLS.has(toolName)) {
    const command = norm(args?.command ?? args?.cmd);
    const m = /kernel-wiki\/scripts\/([\w-]+\.py)[^\n;|&]*/.exec(command) ?? /\b(query|get_page|bottleneck_pmc|pmc_plan|capture_check|analyze)\.py\b[^\n;|&]*/.exec(command)
      ?? /rocprof-report\/helpers\/(analyze_run\.py)[^\n;|&]*/.exec(command);
    if (!m) return undefined;
    if (!/kernel-wiki|rocprof-report/.test(command) && !/(query|get_page|bottleneck_pmc|pmc_plan)\.py/.test(m[0])) return undefined;
    return m[0].replace(/\s+\d?>.*$/, '').replace(/\s+/g, ' ').trim().slice(0, 140);
  }
  if (PATH_TOOLS.has(toolName)) {
    const target = argText(args, ['file_path', 'path', 'pattern']);
    return /kernel-wiki\/(wiki|data|queries|references)\//.test(target) ? `${toolName} ${target.slice(-120)}` : undefined;
  }
  return undefined;
}

/** Deny the root agent any file or shell access that names the sealed directory segment. */
export function sealedDenial(toolName, args, segment = 'records/sealed') {
  const seg = norm(segment).replace(/^\/+|\/+$/g, '');
  if (!seg) return undefined;
  let text = '';
  if (PATH_TOOLS.has(toolName)) text = argText(args, ['file_path', 'path', 'pattern', 'glob']);
  else if (SHELL_TOOLS.has(toolName)) text = norm(args?.command ?? args?.cmd);
  else return undefined;
  if (!text.toLowerCase().includes(seg.toLowerCase())) return undefined;
  return `Sealed: "${seg}" holds the hidden gate set and sealed evidence. The main loop authored the candidate, so it must not read or change what judges it. `
    + 'Ask a fresh verifier subagent (different route) to run the gate there and return PASS/FAIL with case IDs, V family, error class and a public reproducer only.';
}

export function renderSingleLoop({ wikiCount = 0, recent = [], sealed = 'records/sealed', fixed = false } = {}) {
  if (fixed) return 'Single-loop trial: fixed rounds active; no persistent teammates. Your per-round, per-actor mi_wiki requirements below replace the lifetime lookup hint.\n' + `Sealed: never read or write "${sealed}" yourself; the independent verifier owns it.`;
  const lines = [
    'Single-loop trial (prompts/kernel-loop-single.md): you plan, design, implement and analyze in this one loop. No persistent teammates; '
      + 'subagents only for independent verification, disposable parallel candidate work, or bulky parsing that returns a compact result.',
    `kernel-wiki first: lookups so far in this run: ${wikiCount}${recent.length ? ` (latest: ${recent.join(' | ')})` : ''}. `
      + 'Before any hardware fact, bottleneck call, counter plan or optimization choice, consult the kernel-wiki skill '
      + '(bottleneck_pmc.py / query.py / get_page.py / pmc_plan.py) for the exact arch and log it in records/wiki-basis.md; '
      + 'a fact the wiki lacks stays "unknown", never filled from memory.',
    `Sealed: never read or write "${sealed}" yourself; the verifier subagent owns it.`,
  ];
  if (wikiCount === 0) lines.splice(1, 0, 'WARNING: no kernel-wiki lookup recorded yet in this run.');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Phase-2 write gate (single-loop trial). Integration repositories (aiter,
// ATOM, ...) listed in config.integrationRepos stay read-only for the main loop
// and its workers until the HUMAN sends
//   MI-PHASE2-APPROVED: <G5 prototype revision> <destination repo/branch scope>
// (exact G5 + separate integration authorization). MI-PHASE2-REVOKED closes it.

const PHASE2_APPROVAL = /^\s*MI-PHASE2-APPROVED:\s*(\S.*?)\s*$/im;
const PHASE2_REVOKE = /^\s*MI-PHASE2-REVOKED\b/im;

export function phase2State(humanTexts) {
  let approved;
  for (const text of humanTexts) {
    if (PHASE2_REVOKE.test(text)) approved = undefined;
    const m = PHASE2_APPROVAL.exec(text);
    if (m) approved = m[1];
  }
  return { approved };
}

/** Deny a write into an integration repository before the human's Phase-2 authorization. */
export function phase2WriteDenial(target, repos, state) {
  if (!repos.length || state.approved !== undefined || typeof target !== 'string' || !target.trim()) return undefined;
  if (!insideAny(target, repos)) return undefined;
  return `Phase-2 gate: ${target} is inside an integration repository (${repos.join(', ')}). It stays read-only until the human sends `
    + '"MI-PHASE2-APPROVED: <exact G5 prototype revision> <destination repo/branch scope>" (exact G5 + separate integration authorization). '
    + 'Prepare the integration brief and handoff (prompts/kernel-loop-single.md §9) and ask for it.';
}

export function renderPhase2(repos, state) {
  if (!repos.length) return '';
  return state.approved !== undefined
    ? `Phase 2 authorized by the human ("${state.approved}"): write only within that scope; G6 evidence through the ATOM call path, G7 before any push/PR.`
    : `Phase 2 NOT authorized: integration repos are read-only (${repos.join(', ')}). Needs exact G5 + "MI-PHASE2-APPROVED: …" from the human.`;
}
