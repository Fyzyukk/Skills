// Durable per-root progress projection for the fixed-round loop (round-loop.mjs).
//
// state.json is the control plane and stays authoritative; this module never
// writes it, never touches the goal/budget/revision, and never runs a GPU, a
// model or a mutating git command. It keeps a separate, append-preserving
// record of what actually happened per phase/round:
//   <root>/records/single-loop/<root>/progress.json         index + current projection
//   <root>/records/single-loop/<root>/progress.md           concise human table
//   <root>/records/single-loop/<root>/progress-rounds/<phase>-rNNNN.json  one full record per round
// Round records are never deleted. Settled rounds are rebuilt from state.history
// (the control state resets profile/analysis/evidence after settle), so earlier
// rounds' profile, analysis, evidence, champion and decision survive the reset.
// Code mutations are recorded from actual write/edit tool results: the file is
// hashed AFTER a successful call; failed calls are logged as failed, never as
// modified. No file content and no tool arguments beyond the target path are kept.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { loopPath, nextAction, participantRole } from './round-loop.mjs';
import { loadRegistry, readResult } from './branches.mjs';
import { gitSafe } from './worktree.mjs';

export const PROGRESS_VERSION = 1;
export const MUTATION_TOOLS = ['write', 'edit'];
export const MUTATION_STATUSES = ['modified', 'unchanged', 'missing-after-success', 'failed'];
const PHASE_ORDER = { 'stage1-bootstrap': 0.5, stage1: 1, stage2: 2 };
const ROUND_FILE = /^[A-Za-z0-9_-]+-r\d{4,}\.json$/;
const REV = /^(?!-)[A-Za-z0-9._/^~-]{1,200}$/;
const MAX_CHANGED_FILES = 200;
const MAX_EVENTS_PER_ROUND = 2000;

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const iso = ms => new Date(ms).toISOString();
const roundKey = (phase, round) => `${phase}:r${round}`;
const roundFileName = (phase, round) => `${String(phase).replace(/[^a-zA-Z0-9_-]/g, '_')}-r${String(round).padStart(4, '0')}.json`;
const pathKey = p => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
const short = (v, n = 300) => (typeof v === 'string' ? (v.length > n ? `${v.slice(0, n)}…` : v) : v ?? null);
function inside(root, p) {
  const rel = relative(pathKey(root), pathKey(p));
  return rel === '' || (!isAbsolute(rel) && !rel.split(/[\\/]/).includes('..'));
}
/** Canonical JSON (sorted keys) so idempotence does not depend on key order. */
function canon(value, omit = []) {
  const walk = v => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v).filter(k => !omit.includes(k) && v[k] !== undefined).sort().map(k => [k, walk(v[k])]));
    }
    return v;
  };
  return JSON.stringify(walk(value));
}
let tmpCounter = 0;
function atomicWrite(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${tmpCounter++}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, file);
}
function readJson(file) {
  if (!existsSync(file)) return undefined;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch (error) {
    throw new Error(`Corrupt progress record ${file}: ${String(error?.message ?? error)}. Reconcile it by hand; progress history is never silently reset.`);
  }
}
const kernelOf = k => (k ? { id: k.id ?? null, commit: k.commit ?? null, code_object_sha256: k.code_object_sha256 ?? null } : null);
const sameKernel = (a, b) => Boolean(a && b && a.commit === b.commit && a.code_object_sha256 === b.code_object_sha256);
const artifactOf = a => (a ? { path: a.path ?? null, sha256: a.sha256 ?? null } : null);

/** Files of one root's progress projection (all under dirname(loopPath)). */
export function progressPaths(rootDir, rootId) {
  const state = loopPath(rootDir, rootId);
  const dir = dirname(state);
  return { dir, state, json: join(dir, 'progress.json'), markdown: join(dir, 'progress.md'), rounds: join(dir, 'progress-rounds') };
}

function newIndex(rootId) {
  return { version: PROGRESS_VERSION, kind: 'mi-round-progress', root_id: String(rootId), seq: 0, event_seq: 0, mutation_seq: 0,
    updated_at: null,
    authority: 'Projection only. records/single-loop/<root>/state.json is the control state; this file records observed progress and never changes the goal, budgets or control revision.',
    current: null, rounds: [] };
}
function newRound(rootId, phase, round, at) {
  return { version: PROGRESS_VERSION, root_id: String(rootId), key: roundKey(phase, round), phase, round, file: roundFileName(phase, round),
    first_seen_at: at, updated_at: at, status: 'UNKNOWN', stage: null, champion_at_start: null, optimizer_runs: {},
    profile: null, analysis: null, evidence: {}, candidates: {}, settlement: null, mutations: [], events: [], signatures: {} };
}

function loadStore(rootDir, rootId) {
  const paths = progressPaths(rootDir, rootId);
  const index = readJson(paths.json);
  if (index && (index.version !== PROGRESS_VERSION || index.root_id !== String(rootId) || !Array.isArray(index.rounds))) {
    throw new Error(`Progress index ${paths.json} does not belong to root ${rootId} or has an unknown version; refusing to overwrite it.`);
  }
  const rounds = new Map();
  if (existsSync(paths.rounds)) {
    for (const name of readdirSync(paths.rounds).filter(n => ROUND_FILE.test(n)).sort()) {
      const rec = readJson(join(paths.rounds, name));
      if (!rec || rec.root_id !== String(rootId) || typeof rec.key !== 'string') throw new Error(`Round progress ${name} does not belong to root ${rootId}; refusing to merge it.`);
      rounds.set(rec.key, rec);
    }
  }
  for (const r of index?.rounds ?? []) {
    if (!rounds.has(r.key)) throw new Error(`Round progress file ${r.file} listed in ${paths.json} is missing; restore it before more progress is recorded (history is never silently dropped).`);
  }
  return { paths, index: index ?? newIndex(rootId), rounds };
}

function ensureRound(ctx, phase, round, at) {
  const k = roundKey(phase, round);
  let rec = ctx.rounds.get(k);
  if (!rec) { rec = newRound(ctx.index.root_id, phase, round, at); ctx.rounds.set(k, rec); }
  return rec;
}

/** Append a chronological event when a tracked signature actually changes. */
function track(ctx, rec, subject, value, source) {
  const sig = value === undefined || value === null ? null : typeof value === 'string' ? value : canon(value);
  const prev = rec.signatures[subject] ?? null;
  if (prev === sig) return false;
  rec.signatures[subject] = sig;
  ctx.index.event_seq += 1;
  rec.events.push({ seq: ctx.index.event_seq, at: ctx.at, subject, from: prev, to: sig, source });
  if (rec.events.length > MAX_EVENTS_PER_ROUND) rec.events_truncated = (rec.events_truncated ?? 0) + rec.events.splice(0, rec.events.length - MAX_EVENTS_PER_ROUND).length;
  return true;
}

function optimizerOf(o) {
  if (!o) return null;
  return { session_id: o.session_id ?? null, model_identity: o.model_identity ?? null, resolved_name: o.resolved_name ?? null,
    provider: o.provider ?? null, model: o.model ?? null, reasoning_effort: o.reasoning_effort ?? null, index: o.index ?? null,
    phase: o.phase ?? null, round: o.round ?? null, status: o.status ?? null, stop_reason: o.stop_reason ?? null,
    started_at: Number.isFinite(o.started_at) ? iso(o.started_at) : null };
}
/** Merge every source of one optimizer run (history copy, optimizer_history row, live state) before tracking it once. */
function collectOptimizer(pending, k, o) {
  const row = optimizerOf(o);
  if (!row?.session_id) return;
  const runs = pending.get(k) ?? new Map();
  runs.set(row.session_id, { ...(runs.get(row.session_id) ?? {}), ...Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null)) });
  pending.set(k, runs);
}
function applyOptimizers(ctx, pending) {
  for (const [k, runs] of pending) {
    const rec = ctx.rounds.get(k);
    if (!rec) continue;
    for (const [id, row] of runs) {
      rec.optimizer_runs[id] = { ...(rec.optimizer_runs[id] ?? {}), ...row };
      track(ctx, rec, `optimizer:${id}`, `${rec.optimizer_runs[id].model_identity ?? '?'}|${rec.optimizer_runs[id].status ?? '?'}`, 'optimizer');
    }
  }
}
function applyProfile(ctx, rec, p, source) {
  if (!p) return;
  rec.profile = { status: p.status ?? null, path: p.path ?? null, sha256: p.sha256 ?? null, fallback: short(p.fallback), kernel: kernelOf(p.kernel) };
  track(ctx, rec, 'profile', `${rec.profile.status}|${rec.profile.sha256}`, source);
}
/** Compact per-proposal estimate (decision, bound_ns, vs_baseline); absent for legacy proposals so old records do not change. */
function estimateOf(p) {
  if (p?.estimate) return { estimate: { decision: p.estimate.decision ?? null, bound_ns: p.estimate.bound_ns ?? null, vs_baseline: p.estimate.vs_baseline ?? null } };
  if (p?.estimate_unavailable) return { estimate: { decision: 'implement', bound_ns: null, vs_baseline: 'unknown', unavailable: short(p.estimate_unavailable, 200) } };
  return {};
}
/** Compact bound check (bound vs measured gap) when the verifier recorded one. */
function boundOf(e) {
  const b = e?.bound_check;
  if (!b) return {};
  return { bound_check: { bound_ns: b.bound_ns ?? null, gap_ratio: b.gap_ratio ?? null, below_bound: b.below_bound ?? null, gap_note: short(b.gap_note ?? null, 200) } };
}
function applyAnalysis(ctx, rec, a, source) {
  if (!a) return;
  rec.analysis = { summary: short(a.summary),
    proposals: (a.proposals ?? []).map(p => ({ id: p.id, origin: p.origin ?? null, mechanism: short(p.mechanism, 200), wiki_ids: p.wiki_ids ?? [], ...estimateOf(p) })),
    profile_directions: (a.profile_directions ?? []).map(d => ({ id: d.id, mechanism_family: d.mechanism_family ?? null, status: d.status ?? null })),
    external_gap: short(a.external_gap ?? null), reference_question: short(a.reference_question ?? null), structure_review: Boolean(a.structure_review),
    ...(a.no_implementable_route ? { no_implementable_route: short(a.no_implementable_route) } : {}) };
  track(ctx, rec, 'analysis', rec.analysis.proposals.map(p => `${p.id}/${p.origin}${p.estimate?.decision === 'drop' ? ':drop' : ''}`).join(',') + (rec.analysis.external_gap ? ' +gap' : '') + (rec.analysis.no_implementable_route ? ' +no-route' : ''), source);
}
function applyEvidence(ctx, rec, e, source) {
  const id = e?.kernel?.id;
  if (!id) return;
  rec.evidence[id] = { candidate_id: id, verifier_id: e.actor_id ?? null, round: e.round ?? rec.round, kernel: kernelOf(e.kernel),
    correctness: e.correctness ?? null, measurement: e.measurement ?? null, mechanism: e.mechanism ?? null,
    latency_ns: e.measurement === 'VALID' ? (e.latency_ns ?? {}) : null, proof: artifactOf(e.proof), profile: artifactOf(e.profile),
    profile_unavailable: short(e.profile_unavailable ?? null), note: short(e.note ?? ''), ...boundOf(e) };
  track(ctx, rec, `evidence:${id}`, `${e.correctness}/${e.measurement}/${e.mechanism}|${e.proof?.sha256 ?? '?'}`, source);
}
function applySettlement(ctx, rec, h, prevChampion) {
  const champion = kernelOf(h.champion);
  const before = prevChampion ?? rec.champion_at_start ?? null;
  const changed = before ? !sameKernel(before, champion) : null;
  const evidence = h.evidence ?? [];
  rec.settlement = { settled_at: Number.isFinite(h.settled_at) ? iso(h.settled_at) : null, met: Boolean(h.met), champion_before: before,
    champion_after: champion, champion_changed: changed,
    outcome: h.bootstrap && h.outcome === 'baseline-established' ? (h.met ? 'MET' : 'baseline-established') : h.bootstrap && h.outcome === 'baseline-failed' ? 'baseline-failed' : h.outcome === 'protocol-incomplete' ? 'protocol-incomplete (not a performance negative)' : h.outcome === 'no-implementable-route' ? 'no-implementable-route (no-gain by estimate)' : h.met ? 'MET' : changed === true ? 'champion-updated' : changed === false ? 'champion-kept' : 'champion-change-unknown',
    note: h.note ?? null,
    evidence_count: evidence.length, valid_count: evidence.filter(e => e.correctness === 'PASS' && e.measurement === 'VALID').length };
  rec.status = h.outcome === 'protocol-incomplete' ? 'SETTLED-INCONCLUSIVE' : h.bootstrap && h.outcome === 'baseline-failed' ? 'SETTLED-FAILED' : h.met ? 'SETTLED-MET' : 'SETTLED';
  track(ctx, rec, 'settlement', `${rec.settlement.outcome}|${champion?.id}@${champion?.commit}`, 'history');
  track(ctx, rec, 'status', rec.status, 'history');
}

/** Read-only `git diff --name-only base commit` in the candidate worktree; no index/ref/worktree change. */
function changedFiles(worktree, base, commit) {
  if (!worktree || !existsSync(worktree)) return { files: null, error: 'worktree not present' };
  if (!REV.test(String(base ?? '')) || !REV.test(String(commit ?? ''))) return { files: null, error: 'base/commit not available as a revision' };
  try {
    const out = gitSafe(worktree, ['--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', String(base), String(commit), '--']);
    const files = out ? out.split(/\r?\n/).filter(Boolean) : [];
    return { files: files.slice(0, MAX_CHANGED_FILES), total: files.length };
  } catch (error) {
    return { files: null, error: `git diff unavailable: ${String(error?.message ?? error).split(/\r?\n/)[0].slice(0, 160)}` };
  }
}
function branchView(entry, result, live) {
  if (result.invalid) return 'RESULT-INVALID';
  if (result.data) {
    if (entry.decision && entry.decision !== 'retry' && (result.mtime ?? 0) <= (entry.decisionAt ?? 0)) return entry.decision;
    return result.data.status;
  }
  if (entry.decision && entry.decision !== 'retry') return entry.decision;
  if (entry.decision === 'retry') return 'retry';
  if (entry.workerId === undefined) return entry.startingAt ? 'starting' : 'prepared';
  if (live === true) return 'running';
  if (live === false) return 'IDLE-NO-RESULT';
  return 'worker-bound-no-result (liveness not observed)';
}
function applyCandidate(ctx, rec, id, entry, opts) {
  const result = readResult(entry.resultFile);
  const data = result.data && !result.invalid ? result.data : null;
  let resultSha = null;
  try { if (entry.resultFile && existsSync(entry.resultFile)) resultSha = sha(readFileSync(entry.resultFile)); } catch { resultSha = null; }
  const prev = rec.candidates[id] ?? {};
  const base = data?.base_commit ?? entry.base ?? null;
  const commit = data?.commit ?? null;
  if (rec.signatures[`candidate:${id}:registry`]) track(ctx, rec, `candidate:${id}:registry`, 'present', 'registry');
  // Reuse only a successful snapshot of the same base..commit; failures are retried next sync.
  let diff = prev.changed_files_basis === `${base}..${commit}` && Array.isArray(prev.changed_files) ? { files: prev.changed_files, total: prev.changed_files_total, error: null } : null;
  if (!diff) diff = commit && opts.git !== false ? changedFiles(entry.worktree, base, commit) : { files: null, error: commit ? 'git snapshot disabled' : 'no frozen commit reported' };
  const live = typeof opts.live === 'function' ? opts.live(id, entry) : undefined;
  const ev = rec.evidence[id] ?? null;
  const cand = {
    candidate_id: id, registry_present: true, branch: entry.branch ?? null, worktree: entry.worktree ?? null, records: entry.records ?? null,
    base, worker_id: entry.workerId ?? null, optimizer_id: entry.optimizer_id ?? null,
    created_at: Number.isFinite(entry.createdAt) ? iso(entry.createdAt) : null, started_at: Number.isFinite(entry.startedAt) ? iso(entry.startedAt) : null,
    branch_state: branchView(entry, result, live),
    result: { file: entry.resultFile ?? null, present: !result.missing, sha256: resultSha, invalid: result.invalid ? short(result.invalid, 200) : null,
      status: data?.status ?? null, commit, code_object_sha256: data?.code_object_sha256 ?? null, public_golden: data?.public_golden ?? null,
      summary: short(data?.summary ?? null, 200) },
    frozen: data?.status === 'FROZEN',
    changed_files: diff.files, changed_files_total: diff.total ?? null, changed_files_error: diff.error ?? null, changed_files_basis: `${base}..${commit}`,
    verification: ev ? { correctness: ev.correctness, measurement: ev.measurement, mechanism: ev.mechanism, verifier_id: ev.verifier_id,
      proof_sha256: ev.proof?.sha256 ?? null,
      identity_matches_result: commit ? sameKernel(ev.kernel, { commit, code_object_sha256: data?.code_object_sha256 }) : null } : null,
    verdict: ev ? (ev.correctness === 'PASS' ? 'pass' : ev.correctness === 'FAIL' ? 'fail' : 'inconclusive') : 'not-verified',
    decision: entry.decision ?? null, decision_at: Number.isFinite(entry.decisionAt) ? iso(entry.decisionAt) : null,
    decision_history: (entry.history ?? []).map(h => ({ at: h.at ?? null, decision: h.decision ?? null, note: short(h.note ?? '', 200) })),
  };
  rec.candidates[id] = cand;
  track(ctx, rec, `candidate:${id}:state`, cand.branch_state, 'registry');
  track(ctx, rec, `candidate:${id}:result`, cand.result.present ? `${cand.result.status ?? 'invalid'}|${commit}|${cand.result.code_object_sha256}|${resultSha}` : null, 'result');
  track(ctx, rec, `candidate:${id}:decision`, cand.decision, 'registry');
  track(ctx, rec, `candidate:${id}:verdict`, cand.verdict, 'evidence');
}
function entryBelongs(state, entry) {
  if (entry?.round !== state.round) return false;
  if (entry.optimizer_id) {
    const run = (state.optimizer_history ?? []).find(o => o.session_id === entry.optimizer_id) ?? (state.optimizer?.session_id === entry.optimizer_id ? state.optimizer : null);
    if (run) return run.phase === state.phase && run.round === state.round;
  }
  return true;
}

function currentProjection(state) {
  let next;
  try { next = nextAction(state) ?? null; } catch { next = null; }
  return { objective: state.objective ?? null, phase: state.phase ?? null, round: state.round ?? null, stage: state.stage ?? null,
    status: state.status ?? null, control_revision: state.revision ?? null, target_gfx: state.target_gfx ?? null, wiki_arch: state.wiki_arch ?? null,
    spec_revision: state.spec_revision ?? null, golden_revision: state.golden_revision ?? null,
    champion: kernelOf(state.champion), champion_ns: state.champion_ns ?? null, native_baseline: kernelOf(state.native_baseline),
    targets: state.targets ?? [], no_gain_rounds: state.no_gain_rounds ?? null,
    architecture_review_due: Number.isFinite(state.no_gain_rounds) && Number.isFinite(state.architecture_review_after) ? state.no_gain_rounds >= state.architecture_review_after : null,
    budgets: { max_rounds: state.max_rounds ?? null, current_round: state.round ?? null, max_wall_seconds: state.max_wall_seconds ?? null,
      started_at: Number.isFinite(state.started_at) ? iso(state.started_at) : null,
      wall_deadline_at: Number.isFinite(state.started_at) && Number.isFinite(state.max_wall_seconds) ? iso(state.started_at + state.max_wall_seconds * 1000) : null },
    optimizer_handoff: { current: optimizerOf(state.optimizer), previous_round_model: state.previous_round_model ?? null,
      last_optimizer_model: state.last_optimizer_model ?? null,
      confirmed_models: (state.optimizer_models ?? []).map(m => m.model_identity ?? m.model) },
    verifier_ids: state.verifier_ids ?? [], stop: state.stop ?? null, next_action: next };
}

function phaseRank(phase) { return PHASE_ORDER[phase] ?? 99; }
function sortedRounds(rounds) {
  return [...rounds.values()].sort((a, b) => phaseRank(a.phase) - phaseRank(b.phase) || String(a.phase).localeCompare(String(b.phase)) || a.round - b.round);
}
const dropCount = rec => { const n = (rec.analysis?.proposals ?? []).filter(p => p.estimate?.decision === 'drop').length; return n ? { dropped: n } : {}; };
function summarizeRound(rec, currentKey) {
  const muts = rec.mutations ?? [];
  const count = s => muts.filter(m => m.status === s).length;
  const ev = Object.values(rec.evidence ?? {});
  const cands = Object.values(rec.candidates ?? {});
  const runs = Object.values(rec.optimizer_runs ?? {});
  return { key: rec.key, phase: rec.phase, round: rec.round, file: `progress-rounds/${rec.file}`, is_current: rec.key === currentKey,
    status: rec.status, stage: rec.stage, optimizer_models: runs.map(r => r.model_identity ?? r.model ?? r.session_id),
    profile_status: rec.profile?.status ?? null, proposals: rec.analysis?.proposals?.length ?? 0, ...dropCount(rec),
    candidates: { total: cands.length, frozen: cands.filter(c => c.frozen).length, decided: cands.filter(c => c.decision).length },
    evidence: { total: ev.length, pass: ev.filter(e => e.correctness === 'PASS').length, fail: ev.filter(e => e.correctness === 'FAIL').length,
      inconclusive: ev.filter(e => e.correctness === 'INCONCLUSIVE').length, valid_timing: ev.filter(e => e.measurement === 'VALID').length },
    mutations: { modified: count('modified'), unchanged: count('unchanged'), missing_after_success: count('missing-after-success'), failed: count('failed'),
      files_modified: new Set(muts.filter(m => m.status === 'modified').map(m => pathKey(m.path))).size },
    decision: rec.settlement?.outcome ?? null, settled_at: rec.settlement?.settled_at ?? null, updated_at: rec.updated_at };
}

const cell = v => String(v ?? '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const shortSha = s => (s ? String(s).slice(0, 12) : '—');
function displayPath(rootDir, p) {
  if (!p) return '—';
  return inside(rootDir, p) ? relative(rootDir, p).replace(/\\/g, '/') : String(p).replace(/\\/g, '/');
}
function renderMarkdown(rootDir, index, rounds) {
  const c = index.current ?? {};
  const all = sortedRounds(rounds);
  const currentKey = (index.rounds ?? []).find(x => x.is_current)?.key ?? (index.current ? roundKey(c.phase, c.round) : null);
  const lines = [
    `# Round progress — ${index.root_id}`,
    '',
    `Observed-progress projection (seq ${index.seq}, updated ${index.updated_at ?? '—'}). The control state (state.json) stays authoritative; a stage in the control state is not by itself evidence of code or verification progress — see the mutation and evidence columns.`,
    '',
    `- Objective: ${cell(c.objective)}; target ${cell(c.target_gfx)}/${cell(c.wiki_arch)}`,
    `- Now: ${cell(c.phase)} round ${cell(c.round)}/${cell(c.budgets?.max_rounds)}, ${cell(c.status)}/${cell(c.stage)}; champion ${cell(c.champion?.id)}@${cell(c.champion?.commit)}; wall deadline ${cell(c.budgets?.wall_deadline_at)}`,
    `- Optimizer: ${c.optimizer_handoff?.current ? `${cell(c.optimizer_handoff.current.model_identity)} / ${cell(c.optimizer_handoff.current.session_id)} [${cell(c.optimizer_handoff.current.status)}]` : 'none assigned'}`,
    '',
    '| Phase | Round | Status | Stage | Optimizer | Profile | Proposals | Candidates frozen/total | Files modified (writes) | Failed writes | Evidence pass/fail/inc (valid timing) | Decision |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...all.map(r => {
      const s = summarizeRound(r, currentKey);
      return `| ${cell(s.phase)} | ${s.round}${s.is_current ? ' (current)' : ''} | ${cell(s.status)} | ${cell(s.stage)} | ${cell(s.optimizer_models.join(', ') || null)} | ${cell(s.profile_status)} | ${s.proposals}${s.dropped ? ` (${s.dropped} dropped)` : ''} | ${s.candidates.frozen}/${s.candidates.total} | ${s.mutations.files_modified} (${s.mutations.modified}) | ${s.mutations.failed} | ${s.evidence.pass}/${s.evidence.fail}/${s.evidence.inconclusive} (${s.evidence.valid_timing}) | ${cell(s.decision)} |`;
    }),
  ];
  const cur = rounds.get(currentKey);
  const cands = Object.values(cur?.candidates ?? {});
  if (cands.length) {
    lines.push('', `## Candidates — ${cur.phase} round ${cur.round}`, '',
      '| Candidate | Branch state | Result | Base | Commit | Code object | Changed files | Verification | Decision |', '|---|---|---|---|---|---|---|---|---|',
      ...cands.sort((a, b) => a.candidate_id.localeCompare(b.candidate_id)).map(x => `| ${cell(x.candidate_id)} | ${cell(x.branch_state)} | ${cell(x.result.status ?? (x.result.present ? 'invalid' : 'missing'))} | ${shortSha(x.base)} | ${shortSha(x.result.commit)} | ${shortSha(x.result.code_object_sha256)} | ${x.changed_files ? x.changed_files_total : cell(x.changed_files_error)} | ${x.verification ? `${x.verification.correctness}/${x.verification.measurement}/${x.verification.mechanism}` : 'not verified'} | ${cell(x.decision)} |`));
  }
  const estimated = (cur?.analysis?.proposals ?? []).filter(p => p.estimate);
  const bounded = Object.values(cur?.evidence ?? {}).filter(e => e.bound_check);
  if (estimated.length || bounded.length || cur?.analysis?.no_implementable_route) {
    lines.push('', `## Estimates and bound gaps — ${cur.phase} round ${cur.round}`, '');
    if (cur.analysis?.no_implementable_route) lines.push(`No implementable route: ${cell(cur.analysis.no_implementable_route)}`, '');
    if (estimated.length) lines.push('| Proposal | Decision | Bound ns | vs baseline |', '|---|---|---|---|', ...estimated.map(p => `| ${cell(p.id)} | ${cell(p.estimate.decision)}${p.estimate.unavailable ? ' (estimate unavailable)' : ''} | ${cell(p.estimate.bound_ns)} | ${cell(p.estimate.vs_baseline)} |`));
    if (bounded.length) lines.push('', '| Candidate | Bound ns | Measured/bound | Below bound | Gap note |', '|---|---|---|---|---|', ...bounded.map(e => `| ${cell(e.candidate_id)} | ${cell(e.bound_check.bound_ns)} | ${e.bound_check.gap_ratio ? cell(Object.entries(e.bound_check.gap_ratio).map(([b, r]) => `${b}=${r}`).join(', ')) : '—'} | ${cell(e.bound_check.below_bound)} | ${cell(e.bound_check.gap_note)} |`));
  }
  const recent = all.flatMap(r => r.mutations ?? []).sort((a, b) => a.seq - b.seq).slice(-10);
  if (recent.length) {
    lines.push('', '## Recent code mutations', '', '| # | Time | Phase/round | Actor | Candidate | Tool | Path | After SHA-256 | Status |', '|---|---|---|---|---|---|---|---|---|',
      ...recent.map(m => `| ${m.seq} | ${cell(m.at)} | ${cell(m.phase)}/r${m.round} | ${cell(m.actor_id)} | ${cell(m.candidate_id)} | ${cell(m.tool)} | ${cell(displayPath(rootDir, m.path))} | ${shortSha(m.after_sha256)} | ${cell(m.status)} |`));
  }
  lines.push('', `Round records: progress-rounds/*.json (${all.length}); full index: progress.json.`, '');
  return lines.join('\n');
}

/** Write changed round files first, then the index, then markdown; each atomically. Returns what changed. */
function persist(ctx, rootDir, state, before) {
  const { paths, index, rounds } = ctx;
  const changed = [];
  for (const rec of rounds.values()) {
    if (before.get(rec.key) === canon(rec, ['updated_at'])) continue;
    rec.updated_at = ctx.at;
    atomicWrite(join(paths.rounds, rec.file), `${JSON.stringify(rec, null, 1)}\n`);
    changed.push(rec.key);
  }
  const liveBootstrapAttempt = state.bootstrap?.status === 'BUILD' && state.round === 0 ? (state.history ?? []).filter(h => h?.bootstrap).length + 1 : null;
  const currentKey = liveBootstrapAttempt ? roundKey(`${state.phase}-bootstrap`, liveBootstrapAttempt) : roundKey(state.phase, state.round);
  index.current = currentProjection(state);
  index.rounds = sortedRounds(rounds).map(r => summarizeRound(r, currentKey));
  let indexChanged = false;
  if (canon(index, ['updated_at', 'seq']) !== ctx.indexBefore) {
    index.seq += 1; index.updated_at = ctx.at; indexChanged = true;
    atomicWrite(paths.json, `${JSON.stringify(index, null, 1)}\n`);
  }
  const md = renderMarkdown(rootDir, index, rounds);
  let mdChanged = false;
  if (!existsSync(paths.markdown) || readFileSync(paths.markdown, 'utf8') !== md) { atomicWrite(paths.markdown, md); mdChanged = true; }
  return { changed_rounds: changed, index_changed: indexChanged, markdown_changed: mdChanged };
}
function openCtx(rootDir, rootId, now) {
  const store = loadStore(rootDir, rootId);
  const before = new Map([...store.rounds].map(([k, v]) => [k, canon(v, ['updated_at'])]));
  return { ctx: { ...store, at: iso(now), indexBefore: canon(store.index, ['updated_at', 'seq']) }, before };
}

/**
 * Record one actual code mutation from a finished write/edit call.
 * @param exec - the tool execution ({ name, arguments: { file_path }, callId?, rootCallId?, agent? }).
 * @param result - the tool result; only `isError` is read (true → failed, false → hashed, else ignored).
 * @param opts - { cwd (resolves a relative file_path), candidateId?, registry? (infer candidate by worktree), now? }.
 * @returns the stored mutation record, the previously stored one on replay of the same call id, or null when not applicable.
 */
export function recordMutation(rootDir, state, exec, result, opts = {}) {
  if (!state?.root_id || !exec || !MUTATION_TOOLS.includes(exec.name)) return null;
  const filePath = exec.arguments?.file_path;
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  if (result?.isError !== true && result?.isError !== false) return null;
  if (!isAbsolute(filePath) && (typeof opts.cwd !== 'string' || !opts.cwd)) return null;
  const path = isAbsolute(filePath) ? resolve(filePath) : resolve(opts.cwd, filePath);
  // Never track the plugin-owned control/progress records themselves (no recursion).
  if (inside(join(rootDir, 'records', 'single-loop'), path) || inside(progressPaths(rootDir, state.root_id).dir, path)) return null;
  const now = opts.now ?? Date.now();
  const { ctx, before } = openCtx(rootDir, state.root_id, now);
  const callId = exec.callId === undefined || exec.callId === null ? null : String(exec.callId);
  if (callId) {
    for (const rec of ctx.rounds.values()) {
      const hit = (rec.mutations ?? []).find(m => m.call_id === callId && m.tool === exec.name);
      if (hit) return hit; // replayed hook: never a second record for one call
    }
  }
  const prior = sortedRounds(ctx.rounds).flatMap(r => r.mutations ?? []).filter(m => pathKey(m.path) === pathKey(path) && m.after_sha256).sort((a, b) => a.seq - b.seq).at(-1);
  let status, after = null, bytes = null, hashError = null;
  if (result.isError) status = 'failed';
  else {
    try { const data = readFileSync(path); after = sha(data); bytes = data.length; } catch (error) {
      if (error?.code !== 'ENOENT') hashError = String(error?.code ?? 'unreadable');
    }
    status = after === null ? 'missing-after-success' : prior?.after_sha256 === after ? 'unchanged' : 'modified';
  }
  const actorId = exec.agent?.id === undefined || exec.agent?.id === null ? null : String(exec.agent.id);
  let role = null;
  try { role = actorId ? participantRole(state, actorId, state.root_id) : null; } catch { role = null; }
  let candidateId = opts.candidateId ?? null;
  if (!candidateId && opts.registry?.branches) {
    const hit = Object.entries(opts.registry.branches).find(([, e]) => [e.worktree, e.records].some(r => r && inside(r, path)));
    if (hit) candidateId = hit[0];
  }
  const roundOptimizer = state.optimizer && state.optimizer.round === state.round && state.optimizer.phase === state.phase ? state.optimizer : null;
  const rec = ensureRound(ctx, state.phase, state.round, ctx.at);
  if (!rec.stage) rec.stage = state.stage ?? null;
  if (rec.status === 'UNKNOWN') rec.status = state.status ?? 'UNKNOWN';
  ctx.index.mutation_seq += 1;
  const mutation = {
    id: `m${ctx.index.mutation_seq}`, seq: ctx.index.mutation_seq, at: ctx.at, phase: state.phase, round: state.round, stage: state.stage ?? null,
    actor_id: actorId, actor_role: role,
    actor_route: exec.agent?.options?.provider && exec.agent?.options?.model ? { provider: exec.agent.options.provider, model: exec.agent.options.model } : null,
    round_optimizer: roundOptimizer ? { session_id: roundOptimizer.session_id ?? null, model_identity: roundOptimizer.model_identity ?? null,
      resolved_name: roundOptimizer.resolved_name ?? null, provider: roundOptimizer.provider ?? null, model: roundOptimizer.model ?? null } : null,
    actor_is_round_optimizer: Boolean(roundOptimizer && actorId && roundOptimizer.session_id === actorId),
    candidate_id: candidateId, tool: exec.name, call_id: callId,
    root_call_id: exec.rootCallId === undefined || exec.rootCallId === null ? null : String(exec.rootCallId),
    path, status, after_sha256: after, after_bytes: bytes, hash_error: hashError,
    previous_recorded_sha256: prior?.after_sha256 ?? null,
    content_change: status === 'failed' ? 'not-assessed (call failed)' : after === null ? 'file-absent-after-call' : !prior ? 'no-prior-record' : prior.after_sha256 === after ? 'same-as-last-recorded' : 'changed-since-last-recorded',
  };
  rec.mutations.push(mutation);
  persist(ctx, rootDir, state, before);
  return mutation;
}

/**
 * Project the current control state (+ history and the branch registry) into the progress store.
 * Idempotent: an unchanged state/registry writes nothing and appends no event.
 * @param registry - branch registry object; undefined → loadRegistry(rootDir); null → skip candidates.
 * @param opts - { now?, git? (false disables read-only git diff), live?(id, entry) → boolean|undefined }.
 */
export function syncRoundProgress(rootDir, state, registry, opts = {}) {
  if (!state?.root_id || !Number.isFinite(state.round) || !state.phase) throw new Error('syncRoundProgress needs a loaded fixed-loop state');
  const now = opts.now ?? Date.now();
  const { ctx, before } = openCtx(rootDir, state.root_id, now);
  const eventsBefore = ctx.index.event_seq;
  const history = Array.isArray(state.history) ? state.history : [];
  const settledKeys = new Set();
  const pendingOptimizers = new Map();
  let prevChampion = null;
  let bootstrapAttempts = 0;
  for (const h of history) {
    if (!Number.isFinite(h?.round)) continue;
    // Each bootstrap attempt (round 0) is its own record so retries never overwrite each other.
    const phase = h.bootstrap ? `${h.phase ?? state.phase}-bootstrap` : (h.phase ?? state.phase);
    const roundNo = h.bootstrap ? ++bootstrapAttempts : h.round;
    const rec = ensureRound(ctx, phase, roundNo, Number.isFinite(h.settled_at) ? iso(h.settled_at) : ctx.at);
    settledKeys.add(rec.key);
    if (h.optimizer) collectOptimizer(pendingOptimizers, rec.key, h.optimizer);
    applyProfile(ctx, rec, h.profile, 'history');
    applyAnalysis(ctx, rec, h.analysis, 'history');
    for (const e of h.evidence ?? []) applyEvidence(ctx, rec, e, 'history');
    applySettlement(ctx, rec, h, prevChampion);
    prevChampion = h.champion ?? prevChampion;
  }
  const liveBootstrap = state.bootstrap?.status === 'BUILD' && state.round === 0;
  const rec = liveBootstrap ? ensureRound(ctx, `${state.phase}-bootstrap`, bootstrapAttempts + 1, ctx.at) : ensureRound(ctx, state.phase, state.round, ctx.at);
  const settled = settledKeys.has(rec.key);
  if (!settled && !rec.champion_at_start) rec.champion_at_start = kernelOf(state.champion);
  rec.stage = state.stage ?? null;
  track(ctx, rec, 'stage', rec.stage, 'state');
  if (!settled) {
    rec.status = state.status ?? 'UNKNOWN';
    track(ctx, rec, 'status', rec.status, 'state');
    applyProfile(ctx, rec, state.profile, 'state');
    applyAnalysis(ctx, rec, state.analysis, 'state');
    for (const e of Object.values(state.evidence ?? {})) applyEvidence(ctx, rec, e, 'state');
  }
  for (const o of state.optimizer_history ?? []) {
    if (o?.phase && Number.isFinite(o.round) && !(state.bootstrap && o.round === 0)) collectOptimizer(pendingOptimizers, roundKey(o.phase, o.round), o);
  }
  if (state.optimizer?.phase === state.phase && state.optimizer?.round === state.round) collectOptimizer(pendingOptimizers, rec.key, state.optimizer);
  applyOptimizers(ctx, pendingOptimizers);
  if (registry !== null) {
    const reg = registry ?? loadRegistry(rootDir);
    for (const [id, entry] of Object.entries(reg?.branches ?? {})) if (entryBelongs(state, entry)) applyCandidate(ctx, rec, id, entry, opts);
    for (const [id, cand] of Object.entries(rec.candidates)) {
      if (!reg?.branches?.[id] || !entryBelongs(state, reg.branches[id])) {
        if (cand.registry_present) { cand.registry_present = false; track(ctx, rec, `candidate:${id}:registry`, 'left-registry-or-reassigned', 'registry'); }
      }
    }
  }
  const out = persist(ctx, rootDir, state, before);
  const paths = ctx.paths;
  return { root_id: state.root_id, seq: ctx.index.seq, changed: out.changed_rounds.length > 0 || out.index_changed || out.markdown_changed,
    changed_rounds: out.changed_rounds, events_added: ctx.index.event_seq - eventsBefore,
    current: { phase: state.phase, round: state.round, stage: state.stage, status: state.status },
    rounds: ctx.rounds.size, mutations_total: sortedRounds(ctx.rounds).reduce((n, r) => n + (r.mutations?.length ?? 0), 0),
    candidates: Object.keys(rec.candidates).length, json: paths.json, markdown: paths.markdown, round_file: join(paths.rounds, rec.file) };
}

/** Index plus every full round record (chronological phase/round order); undefined when nothing was recorded. */
export function readRoundProgress(rootDir, rootId) {
  const paths = progressPaths(rootDir, rootId);
  if (!existsSync(paths.json) && !existsSync(paths.rounds)) return undefined;
  const { index, rounds } = loadStore(rootDir, rootId);
  return { ...index, rounds: sortedRounds(rounds), round_index: index.rounds, paths };
}
