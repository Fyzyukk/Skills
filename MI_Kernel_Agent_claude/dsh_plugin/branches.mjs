// Branch registry for the single-loop trial (2026-10-28).
//
// The main loop fans out disposable worker subagents, one per mechanistically
// distinct candidate, each in its own worktree. State that must survive
// compaction and restarts lives in files, not in the loop's context:
//   <root>/records/branches/registry.json      written by the plugin's tools
//   <repo>/records/experiments/<id>/result.json written by the worker
// The required work context re-renders a compact branch table from both every
// step, so a compacted loop still sees every branch and what needs a decision.

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';

/** Move a previous result aside when a branch is re-armed, so it cannot be mistaken for the new run. */
export function archiveResult(file) {
  if (!file || !existsSync(file)) return undefined;
  const target = file.replace(/\.json$/, `.prev-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  renameSync(file, target);
  return target;
}

export const RESULT_STATUSES = ['FROZEN', 'BLOCKED', 'FAILED', 'ABANDONED'];
export const DECISIONS = ['sent-to-verifier', 'kept', 'rejected', 'killed', 'merged', 'superseded', 'retry'];
const ID = /^[A-Za-z0-9_-]{1,64}$/;

export function registryPath(rootDir) {
  return join(rootDir, 'records', 'branches', 'registry.json');
}

export function loadRegistry(rootDir) {
  const file = registryPath(rootDir);
  if (!existsSync(file)) return { version: 1, branches: {} };
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return data && typeof data.branches === 'object' ? data : { version: 1, branches: {} };
  } catch {
    return { version: 1, branches: {}, corrupt: true };
  }
}

export function saveRegistry(rootDir, registry) {
  const file = registryPath(rootDir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(registry, null, 1)}\n`);
  renameSync(tmp, file);
}

export function validId(id) {
  return typeof id === 'string' && ID.test(id);
}

/** The worker's result file, parsed; `{ missing: true }` or `{ invalid: reason }` otherwise. */
export function readResult(file) {
  if (!file || !existsSync(file)) return { missing: true };
  try {
    const bytes = readFileSync(file);
    const data = JSON.parse(bytes.toString('utf8'));
    const problems = validateResult(data);
    return { data, sha256: createHash('sha256').update(bytes).digest('hex'), mtime: statSync(file).mtimeMs, ...(problems.length ? { invalid: problems.join('; ') } : {}) };
  } catch (error) {
    return { invalid: `not JSON: ${String(error.message ?? error)}`, mtime: statSync(file).mtimeMs };
  }
}

export function validateResult(data) {
  const p = [];
  if (!data || typeof data !== 'object') return ['not an object'];
  if (!RESULT_STATUSES.includes(data.status)) p.push(`status must be one of ${RESULT_STATUSES.join('/')}`);
  for (const key of ['candidate_id', 'summary']) if (typeof data[key] !== 'string' || !data[key].trim()) p.push(`${key} required`);
  if (data.status === 'FROZEN') {
    for (const key of ['commit', 'code_object_sha256']) if (typeof data[key] !== 'string' || !data[key].trim()) p.push(`${key} required for FROZEN`);
  }
  if (data.status === 'BLOCKED' && (typeof data.question !== 'string' || !data.question.trim())) p.push('question required for BLOCKED');
  return p;
}

/**
 * Derive one branch's display state.
 * @param entry - registry entry.
 * @param result - readResult() of its result file.
 * @param live - whether the bound worker agent is still alive (undefined when unbound).
 */
export function branchState(entry, result, live) {
  const decisionAt = entry.decisionAt ?? 0;
  if (result.data && !result.invalid) {
    // A result newer than the last decision is pending; otherwise the decision stands.
    if (!entry.decision || (entry.decidedResultSha !== undefined ? result.sha256 !== entry.decidedResultSha : (result.mtime ?? 0) > decisionAt)) return { state: result.data.status, needsDecision: true, active: false };
    if (entry.decision !== 'retry') return { state: entry.decision, needsDecision: false, active: false };
  }
  if (result.invalid) return { state: 'RESULT-INVALID', needsDecision: true, active: false, note: result.invalid };
  if (entry.decision && entry.decision !== 'retry') return { state: entry.decision, needsDecision: false, active: false };
  // "retry" decided but mi_worker has not re-armed the branch yet.
  if (entry.decision === 'retry' && (entry.preparedAt ?? 0) < decisionAt && !entry.startingAt && !(entry.workerId && live)) {
    return { state: 'retry', needsDecision: false, active: false };
  }
  if (entry.workerId === undefined) {
    if (entry.startingAt) return { state: 'starting', needsDecision: false, active: true };
    return { state: 'prepared', needsDecision: false, active: false };
  }
  if (live) return { state: 'running', needsDecision: false, active: true };
  return { state: 'IDLE-NO-RESULT', needsDecision: true, active: false, note: 'worker is idle or gone without a valid result.json (finished without writing it, or waiting on its own children)' };
}

export function renderBranches(rows, cap) {
  if (!rows.length) return '';
  const active = rows.filter(r => r.active).length;
  const pending = rows.filter(r => r.needsDecision);
  const head = `Branches: ${active} active / cap ${cap}, ${Math.max(0, cap - active)} free slot(s); `
    + `${pending.length} need your decision${pending.length ? ` (${pending.map(r => r.id).join(', ')})` : ''}. `
    + 'Registry: records/branches/registry.json; results: <records>/result.json. Handle every "decide" row this turn (mi_branch), then refill free slots.';
  const order = r => (r.needsDecision ? 0 : r.active ? 1 : 2);
  const lines = rows.slice().sort((a, b) => order(a) - order(b) || a.id.localeCompare(b.id)).slice(0, 16).map(r => {
    const tail = r.needsDecision ? ' → decide' : '';
    const info = r.summary ? ` — ${r.summary.slice(0, 90)}` : r.note ? ` — ${r.note.slice(0, 90)}` : '';
    return `- ${r.id} [${r.state}] base ${String(r.base ?? '?').slice(0, 8)} ${r.worktree}${info}${tail}`;
  });
  return [head, ...lines].join('\n');
}

/** The prompt a worker subagent receives (fresh context; compact packet). */
export function workerBrief({ id, worktree, branch, base, records, resultFile, brief, designCard, ruledOut = [], sealed, loop }) {
  return [
    `You are a disposable WORKER for candidate "${id}" in a single-loop kernel optimization run.`,
    `Worktree (your working directory; write only here and in ${records}): ${worktree} on branch ${branch}, base commit ${base}.`,
    designCard ? `Design card (D1–D3; read it first): ${designCard}` : 'Design: see the brief below.',
    '',
    'Brief from the main loop:',
    brief,
    '',
    ruledOut.length ? `Already ruled out — do not retry: ${ruledOut.join('; ')}` : 'Ruled out so far: none recorded.',
    '',
    'Rules:',
    ...(loop ? [
      `Fixed goal: ${loop.objective}; round ${loop.round}; ONLY ${loop.target_gfx}/${loop.wiki_arch}; spec ${loop.spec_revision}, golden ${loop.golden_revision}.`,
      `Current profile anchor: ${loop.champion?.id}@${loop.champion?.commit}; artifact ${loop.profile?.path ?? 'none'} (read details only as needed). Do not restart reference-source research.`,
      'Before any edit, use mi_wiki yourself: get_page (purpose implementation) for relevant same-arch hardware/mechanism, then search (purpose reference) for existing optimization recipes. Parent/old-round lookups and skill loading never satisfy your gate.',
      'No routine questions to the human and no other-architecture guessing. Implement the assigned bounded recommendation; return BLOCKED to the main loop if needed. Independent verifier, not you, judges correctness/time/profile.',
      'Use gpu-lock skill before any authorized shared-GPU leaf command. Same mechanism parameter variants use scripts; distinct designs may run as separate workers.',
    ] : []),
    '- Implement only this candidate. Use the kernel-wiki skill for any hardware fact or hardware-specific lever (cite page/lever ids); unknown stays unknown.',
    '- Bring it up yourself: compiles; runs on the GPU only on a single-card reservation granted by the run\'s GPU resource authority; actual dispatched path confirmed. No rocprof/ATT/PMC; no timing for ranking (a quick timing is a hint, labelled exploratory).',
    '- Explore parameter variants inside this family with a script (generate variants, compile in parallel, queue GPU runs), not with more agents. Keep the best variant.',
    '- Debug against PUBLIC golden cases only. Never read or write ' + sealed + ' (the hidden gate set).',
    '- Do not message other workers; do not edit shared records. If blocked, stop and report BLOCKED with one concrete question.',
    '- Commit your final state in the worktree.',
    '',
    `Finish by writing ${resultFile} (UTF-8 JSON) and replying with the same JSON:`,
    '{ "candidate_id": "' + id + '", "status": "FROZEN|BLOCKED|FAILED|ABANDONED", "summary": "<=2 sentences",',
    '  "base_commit": "...", "commit": "...", "code_object_sha256": "...", "dispatched_path": "...",',
    '  "golden_revision": "... or null", "public_golden": "pass/fail/not-run",',
    '  "asm_vs_d2": "<=3 lines: predicted vs emitted (regs, LDS, waits, key opcodes)",',
    '  "best_variant": "...", "exploratory_signal": "... (not evidence)",',
    '  "wiki_basis": ["page or lever ids used"], "open_issues": ["..."], "question": "only when BLOCKED",',
    '  "artifacts": ["paths to logs, ASM, scripts"] }',
    'Keep the reply compact; raw logs stay in files.',
  ].join('\n');
}
