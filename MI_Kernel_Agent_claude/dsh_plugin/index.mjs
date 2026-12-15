// MI Kernel Agent team plugin for DSH 0.2.1 Agent Teams.
//
// DSH already provides the roster, a durable task board (DAG + ready flag +
// CAS revisions), wake-on-message and parallel `subagent` activations. This
// plugin adds:
//   1. Auto-dispatch: a ready, unowned task tagged `mi-owner: <teammate>` is
//      reassigned to that teammate (as the Lead) and the teammate is woken.
//      The wake message names the worktree being handed over and the write scope.
//   2. Work context: each Team member gets a required runtime-context entry
//      (`mi-team:work`) listing its own work; re-emitted after compaction.
//   3. Authority: only the Lead creates/assigns tasks. A teammate may only
//      complete its own tasks, message the Lead (and its own subagents), and
//      dispatch work to its own subagents.
//   4. Worktree isolation: file-writing tools (`write`, `edit`) of a teammate
//      AND of its subagents are allowed only inside the write_scopes of the
//      teammate's in-progress tasks. `mi_candidate_pipeline` creates a git
//      worktree per candidate and scopes the writer to it.
//   5. Lead tools `mi_candidate_pipeline` and `mi_correctness_debug_round`.
// It never edits kernels, never runs GPU work and never marks anything correct.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLoop, saveLoop, roundDenial, renderLoop, participantRole, enforceWallCap, referenceSourceLookup } from './round-loop.mjs';
import { roundTools } from './round-tools.mjs';
import { createOptimizerRuntime, isCurrentOptimizer, isOptimizerAuthor, rotationEnabled } from './optimizer-rotation.mjs';
import { createLoopAutomation, directResumeText } from './loop-automation.mjs';
import { recordMutation } from './round-progress.mjs';
import {
  DEFAULT_AXES, candidatePipeline, debugRound, designRoundSpec, designSpaceDenial, dispatchMessage, planDispatch,
  insideAny, intakeDenial, intakeState, readTag, renderIntake, renderWorkContext, resolveScopes, sketchDenial,
  SINGLE_LOOP_BLOCKED_TOOLS, renderSingleLoop, sealedDenial, singleLoopOn, wikiLookup,
  phase2State, phase2WriteDenial, renderPhase2,
  teammateTeamToolDenial, writeScopeDenial,
} from './policy.mjs';
import { ensureCandidateWorktree, gitSafe, repositoryRoot } from './worktree.mjs';
import {
  DECISIONS, archiveResult, branchState, loadRegistry, readResult, renderBranches, saveRegistry, validId, workerBrief,
} from './branches.mjs';

export { ensureCandidateWorktree } from './worktree.mjs';

export const name = 'mi-kernel-team';
export const inject = ['agentTeams', 'agents'];

const CONTEXT_ORDER = 126; // just after DSH's team:identity (125)
const RETRYABLE = new Set(['TEAM_TASK_STALE_REVISION', 'TEAM_TASK_BLOCKED', 'TEAM_TASK_INVALID_TRANSITION',
  'TEAM_TASK_ALREADY_CLAIMED', 'TEAM_TASK_DELETED', 'TEAM_TASK_NOT_FOUND']);
const TEAM_TOOLS = new Set(['team_task_create', 'team_task_update', 'send_message']);

function text(value) {
  return [{ type: 'text', text: value }];
}

export function apply(ctx, config = {}) {
  const autoDispatch = config.autoDispatch !== false;
  const enforceWriteScopes = config.enforceWriteScopes !== false;
  const messageTargets = config.teammateMessages === 'any' ? 'any' : 'lead-only';
  const writeTools = new Set(Array.isArray(config.writeTools) ? config.writeTools : ['write', 'edit']);
  const maxDebugRounds = Number.isSafeInteger(config.maxDebugRounds) && config.maxDebugRounds > 0 ? config.maxDebugRounds : 2;
  const maxContextItems = Number.isSafeInteger(config.maxContextItems) && config.maxContextItems > 0
    ? config.maxContextItems : 12;
  const positive = (value, fallback) => (Number.isSafeInteger(value) && value > 0 ? value : fallback);
  const defaultMinFamilies = positive(config.minDesignFamilies, 4);
  const defaultMinAxes = Math.min(positive(config.minDesignAxes, 3), defaultMinFamilies);
  const defaultMinSubagents = Number.isSafeInteger(config.minIdeationSubagents) && config.minIdeationSubagents >= 0
    ? config.minIdeationSubagents : 3; // 0 disables the subagent-count check
  const worktreeDirectory = typeof config.worktreeDirectory === 'string' && config.worktreeDirectory.trim()
    ? config.worktreeDirectory : 'worktrees'; // fallback pool; the DSH service uses its own `directory` config
  const readSpace = dir => {
    const file = dir ? join(dir, 'design-space.md') : undefined;
    return file && existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  };
  const dispatchedAt = new Map(); // taskId -> ms when this process assigned it (subagent count window)
  const installed = new Map(); // agent -> disposer
  const leadTools = new Map(); // lead agent -> disposer
  const attempted = new Set(); // `${taskId}@${revision}`
  const scheduled = new Set(); // lead agents with a pending dispatch pass

  const dirOf = agent => ctx.get?.('workingDirectory')?.get?.(agent.session) ?? agent.session?.header?.cwd ?? process.cwd();

  // Team scope. Other Teams in the same DSH process (e.g. a task running its own
  // approved continuity plugin) must not be affected:
  //   excluded  — listed in excludeRootSessionIds: no tools, context, dispatch or enforcement at all;
  //   enabled   — listed in includeRootSessionIds, or its board has a task tagged mi-owner:/mi-stage:
  //               (created by the mi_* Lead tools or by hand): context, dispatch and enforcement apply;
  //   otherwise — only the Lead tools are offered so the Lead can opt in.
  const listOf = value => new Set((Array.isArray(value) ? value : []).map(String));
  const excludedRoots = listOf(config.excludeRootSessionIds);
  const includedRoots = listOf(config.includeRootSessionIds);
  const MI_TAG = /^\s*mi-(owner|stage):/mi;
  const isExcluded = lead => excludedRoots.has(String(lead?.id));

  // Intake gate: read host-attested human messages of the root session.
  const intakeGate = config.intakeGate !== false;
  const intakeRoots = listOf(config.intakeRootSessionIds);
  const intakeCache = new WeakMap(); // session -> { count, state }
  const humanTexts = session => {
    let events = [];
    try { events = session?.snapshotEvents?.() ?? []; } catch { events = []; }
    return { count: events.length, texts: events
      .filter(e => e?.type === 'user/message' && e.data?.source?.kind === 'user')
      .map(e => (e.data.content ?? []).map(b => (b?.type === 'text' ? b.text : '')).join('\n')) };
  };
  const intakeOf = lead => {
    if (!intakeGate || lead === undefined || isExcluded(lead)) return { required: false, approved: undefined };
    const cached = intakeCache.get(lead.session);
    const { count, texts } = humanTexts(lead.session);
    if (cached && cached.count === count) return cached.state;
    const state = intakeState(texts, intakeRoots.has(String(lead.id)));
    if (lead.session) intakeCache.set(lead.session, { count, state });
    return state;
  };

  // Single-loop trial mode: human marker MI-SINGLE-LOOP (or singleLoopRootSessionIds).
  const singleLoopRoots = listOf(config.singleLoopRootSessionIds);
  const sealedSegment = typeof config.sealedPathSegment === 'string' ? config.sealedPathSegment : 'records/sealed';
  const singleCache = new WeakMap(); // session -> { count, on }
  const singleLoopOf = lead => {
    if (lead === undefined || isExcluded(lead) || config.singleLoop === false) return false;
    const cached = singleCache.get(lead.session);
    const { count, texts } = humanTexts(lead.session);
    if (cached && cached.count === count) return cached.on;
    const on = singleLoopOn(texts, singleLoopRoots.has(String(lead.id)));
    if (lead.session) singleCache.set(lead.session, { count, on });
    return on;
  };
  // Phase-2 write gate for integration repositories (aiter, ATOM, ...).
  const integrationRepos = (Array.isArray(config.integrationRepos) ? config.integrationRepos : [])
    .filter(p => typeof p === 'string' && p.trim()).map(p => resolve(p));
  const phase2Cache = new WeakMap();
  const phase2Of = root => {
    const cached = phase2Cache.get(root.session);
    const { count, texts } = humanTexts(root.session);
    if (cached && cached.count === count) return cached.state;
    const state = phase2State(texts);
    if (root.session) phase2Cache.set(root.session, { count, state });
    return state;
  };
  const wikiUse = new Map(); // root session id -> { count, recent }
  /** The live root agent of any agent (itself, its Team Lead, or the root its subagent chain hangs off). */
  const rootOf = agent => {
    const m = ctx.agentTeams.tryMembership(agent);
    if (m !== undefined) return m.root;
    let current = agent;
    for (let hops = 0; hops < 16; hops++) {
      const parent = current?.session?.header?.parentSession;
      if (parent === undefined) return current;
      const next = ctx.agents.get(parent);
      if (next === undefined) return undefined;
      const pm = ctx.agentTeams.tryMembership(next);
      if (pm !== undefined) return pm.root;
      current = next;
    }
    return undefined;
  };

  // Stable, session-scoped round state. Worktree cwd switches must not move the goal ledger.
  // The loop-root pointer is plugin-owned state in a side file, NEVER a custom session event: DSH refuses to load a
  // session log that holds an unknown event type not marked ignorable, and a plugin may not append "plugin:" records
  // (appendPluginRecord is reserved for packages/experimental). Older sessions carry the pointer as an event; it is
  // still read (legacy name and its migrated "plugin:" name) but never written.
  const loopRoots = new WeakMap();
  const pointerDir = resolve(config.loopRootPointerDirectory ?? process.env.MI_KERNEL_POINTER_DIR ?? join(homedir(), '.dsh', 'mi-kernel', 'loop-roots'));
  const pointerFile = id => join(pointerDir, `${String(id).replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  const readPointer = id => {
    try { const d = JSON.parse(readFileSync(pointerFile(id), 'utf8'))?.directory; return typeof d === 'string' && d ? d : undefined; } catch { return undefined; }
  };
  const writePointer = (id, directory) => {
    try {
      mkdirSync(pointerDir, { recursive: true });
      const file = pointerFile(id), tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ directory, written_at: Date.now() }));
      renameSync(tmp, file);
    } catch (error) { ctx.logger?.warn?.(`[mi-kernel] could not persist the loop-root pointer: ${error.message}`); }
  };
  const loopRootDir = root => {
    if (loopRoots.has(root)) return loopRoots.get(root);
    const events = root.session?.snapshotEvents?.() ?? [];
    const legacy = events.filter(e => e.type === 'mi-kernel/loop-root' || e.type === 'plugin:mi-kernel/loop-root').at(-1)?.data?.directory;
    const saved = readPointer(root.id) ?? legacy;
    if (saved || config.loopStateDirectory) {
      loopRoots.set(root, resolve(config.loopStateDirectory ?? saved));
      return loopRoots.get(root);
    }
    return resolve(dirOf(root)); // before init, follow actual cwd, not the session's initial header
  };
  const pinLoopRoot = (root, directory) => {
    loopRoots.set(root, directory);
    writePointer(root.id, directory); // durable pointer across cwd changes/restarts, outside the session log
    schedule(root); // remove obsolete role-pipeline schemas once strict rounds start
  };
  const kernelWikiRoot = resolve(config.kernelWikiRoot ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'kernel-wiki'));
  const skillsRoot = resolve(config.skillsRoot ?? dirname(kernelWikiRoot));
  const loopOf = root => {
    const state = loadLoop(loopRootDir(root), String(root.id));
    if (enforceWallCap(state)) saveLoop(loopRootDir(root), state);
    return state;
  };

  let automation;
  const optimizerRuntime = createOptimizerRuntime({ ctx, readState: loopOf, rootDir: loopRootDir,
    writeState: (root, state) => { saveLoop(loopRootDir(root), state); automation?.request(root, 'optimizer-state'); }, provider: config.optimizerSubagentProvider ?? 'spawn', canStart: root => !automation?.enabled || automation.mayRun(root) });
  automation = createLoopAutomation({ ctx, readState: loopOf, writeState: (root, state) => saveLoop(loopRootDir(root), state), rootDir: loopRootDir, optimizerRuntime,
    approvalOf: root => intakeState(humanTexts(root.session).texts, true).approved, enabled: config.autoAdvance !== false, repairLimit: config.protocolRepairLimit ?? 2, provider: config.optimizerSubagentProvider ?? 'spawn' });
  const requireOptimizationOwner = (exec, root, owner, tool) => {
    if (exec.agent !== owner || !singleLoopOf(root) || (owner !== root && !isCurrentOptimizer(loopOf(root), owner.id))) throw new Error(`${tool} is for the main loop of a single-loop session only (or its assigned current-round optimizer)`);
  };

  const teamEnabled = lead => {
    if (lead === undefined || isExcluded(lead)) return false;
    if (includedRoots.has(String(lead.id)) || intakeOf(lead).required || singleLoopOf(lead)) return true;
    try { return ctx.agentTeams.listTasks(lead).some(t => MI_TAG.test(t.description ?? '')); } catch { return false; }
  };

  const childrenOf = agent => ctx.agents.list()
    .filter(child => child !== agent && child.session?.header?.parentSession === agent.id
      && ctx.agentTeams.tryMembership(child) === undefined)
    .map(child => ({ id: String(child.id), status: child.status }));

  /** The teammate responsible for an agent: itself, or the teammate its subagent tree hangs off. */
  const responsibleTeammate = agent => {
    const own = ctx.agentTeams.tryMembership(agent);
    if (own !== undefined) return own.role === 'teammate' ? { lead: own.root, name: own.name } : undefined;
    const members = new Map(); // session id -> { lead, name }
    for (const live of ctx.agents.list()) {
      const m = ctx.agentTeams.tryMembership(live);
      if (m?.role !== 'lead') continue;
      for (const row of ctx.agentTeams.listMembers(live)) {
        if (row.role === 'teammate') members.set(String(row.id), { lead: live, name: row.name });
      }
    }
    let id = agent.session?.header?.parentSession;
    for (let hops = 0; id !== undefined && hops < 16; hops++) {
      if (members.has(String(id))) return members.get(String(id));
      const next = ctx.agents.get(id)?.session?.header ?? ctx.get?.('sessions')?.get?.(id)?.header;
      id = next?.parentSession;
    }
    return undefined;
  };

  const render = agent => {
    const membership = ctx.agentTeams.tryMembership(agent);
    if (membership === undefined) {
      const root = rootOf(agent);
      if (!root || !singleLoopOf(root)) return '';
      try {
        const state = loopOf(root);
        return state ? [renderLoop(state, String(agent.id), participantRole(state, String(agent.id), String(root.id))), automation.context(root)].filter(Boolean).join('\n') : '';
      } catch (error) { return `Fixed-loop state error: ${String(error)}. Reconcile persisted state; never reset the goal.`; }
    }
    if (!teamEnabled(membership.root)) return '';
    try {
      const lead = membership.root;
      const use = wikiUse.get(String(lead.id)) ?? { count: 0, recent: [] };
      const intake = membership.role === 'lead'
        ? [renderIntake(intakeOf(lead)), singleLoopOf(lead) ? renderSingleLoop({ wikiCount: use.count, recent: use.recent, sealed: sealedSegment, fixed: Boolean(loopOf(lead)) }) : '',
          singleLoopOf(lead) ? renderPhase2(integrationRepos, phase2Of(lead)) : '',
          singleLoopOf(lead) ? renderBranches(branchRows(lead), maxActiveWorkers) : '',
          singleLoopOf(lead) && loopOf(lead) ? renderLoop(loopOf(lead), String(lead.id), 'root') : '',
           singleLoopOf(lead) && loopOf(lead) ? automation.context(lead) : '']
          .filter(Boolean).join('\n')
        : '';
      const single = singleLoopOf(lead);
      // A marker that arrived mid-turn must also register the single-loop tools, not only the text.
      if (single && membership.role === 'lead' && !singleTools.has(lead)) schedule(lead);
      const tasks = ctx.agentTeams.listTasks(lead);
      // In single-loop mode the team block (and its "start mi_design_round" hint) only shows for real MI tasks.
      const work = single && membership.role === 'lead' && (loopOf(lead) || !tasks.some(t => MI_TAG.test(t.description ?? '')))
        ? ''
        : renderWorkContext({
          role: membership.role, name: membership.name,
          tasks, members: ctx.agentTeams.listMembers(lead),
          children: membership.role === 'teammate' ? childrenOf(agent) : [], max: maxContextItems,
        });
      const state = single ? loopOf(lead) : undefined;
      const participant = state && membership.role !== 'lead' ? renderLoop(state, String(agent.id), participantRole(state, String(agent.id), String(lead.id))) : '';
      return [intake, work, participant].filter(Boolean).join('\n');
    } catch (error) {
      ctx.logger?.warn?.(`mi-kernel-team: work context unavailable: ${String(error)}`);
      return '';
    }
  };

  const install = agent => {
    const membership = ctx.agentTeams.tryMembership(agent);
    const root = membership?.root ?? rootOf(agent);
    if (installed.has(agent) || root === undefined || isExcluded(root) || (membership === undefined && !singleLoopOf(root))) return;
    const scoped = agent.ctx;
    if (scoped?.systemPrompt === undefined) return;
    installed.set(agent, scoped.systemPrompt.context({
      name: 'mi-team:work', order: CONTEXT_ORDER, required: true, text: () => render(agent),
    }));
  };

  const requireLead = (exec, lead, tool) => {
    if (exec.agent !== lead || ctx.agentTeams.tryMembership(exec.agent)?.role !== 'lead') {
      throw new Error(`${tool} is Team Lead only`);
    }
  };
  const teammateNames = lead => new Set(ctx.agentTeams.listMembers(lead)
    .filter(m => m.role === 'teammate' && m.status !== 'superseded').map(m => m.name));
  const createChain = async (lead, specs, first = []) => {
    const ids = {};
    let previous = first;
    for (const spec of specs) {
      const task = await ctx.agentTeams.createTask(lead, {
        subject: spec.subject, description: spec.description, blockedBy: previous, writeScopes: spec.writeScopes,
      });
      ids[spec.key] = task.id;
      previous = [task.id];
    }
    return ids;
  };

  const names = { type: 'string', pattern: '^[a-z][a-z0-9-]{0,63}$' };
  const pipelineTool = lead => ({
    name: 'mi_candidate_pipeline',
    description: 'Create the MI candidate pipeline on the Team task board: design → writer (bring-up) → hidden gate + performance, '
      + 'chained by blockers, tagged with mi-owner so each stage is assigned and its owner woken automatically when ready. '
      + 'Creates a git worktree per candidate (branch mi/<candidate_id>) and scopes the writer to it. Team Lead only.',
    parameters: {
      type: 'object', additionalProperties: false,
      required: ['candidate_id', 'hypothesis', 'design_owner', 'writer_owner', 'evidence_owner'],
      properties: {
        candidate_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$', description: 'Stable candidate id, e.g. cand-lds-swizzle.' },
        hypothesis: { type: 'string', description: 'One-paragraph mechanism and predicted, falsifiable effect.' },
        design_owner: { ...names, description: 'Architect teammate name.' },
        writer_owner: { ...names, description: 'Implementor teammate name.' },
        evidence_owner: { ...names, description: 'Evidence Owner teammate name (must differ from writer).' },
        golden_revision: { type: 'string', description: 'Current golden revision, if established.' },
        repo_dir: { type: 'string', description: 'Git repository for the worktree (default: your working directory).' },
        base: { type: 'string', description: 'Commit-ish the worktree starts from (default HEAD).' },
        records_dir: { type: 'string', description: 'Records directory (default <repo>/records/experiments/<candidate_id>).' },
        create_worktree: { type: 'boolean', description: 'Create the git worktree (default true). false: worktree_path must already exist.' },
        worktree_path: { type: 'string', description: 'Existing absolute worktree path when create_worktree is false.' },
        blocked_by: { type: 'array', items: { type: 'string' }, description: 'Existing task ids the design task waits for.' },
        sketch: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,32}/F[0-9]{1,3}$', description: 'Design-space sketch this candidate promotes, e.g. r2/F3; must be a SKETCHED family of a completed mi_design_round.' },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false, required: ['design', 'writer', 'perf', 'worktree'],
        properties: {
          design: { type: 'string' }, writer: { type: 'string' }, perf: { type: 'string' },
          worktree: { type: 'string' }, branch: { type: 'string' }, records: { type: 'string' },
          worktree_via: { type: 'string' },
        },
      },
      render: (_args, value) => text(JSON.stringify(value)),
    },
    async execute(args, exec) {
      requireLead(exec, lead, 'mi_candidate_pipeline');
      const members = teammateNames(lead);
      for (const field of ['design_owner', 'writer_owner', 'evidence_owner']) {
        if (!members.has(args[field])) throw new Error(`${field} "${args[field]}" is not a teammate`);
      }
      const sketchProblem = sketchDenial(args.sketch, ctx.agentTeams.listTasks(lead), readSpace);
      if (sketchProblem !== undefined) throw new Error(sketchProblem);
      const repoDir = resolve(dirOf(lead), args.repo_dir ?? '.');
      let tree;
      let branch;
      let via = 'provided';
      if (args.create_worktree === false) {
        if (!isAbsolute(args.worktree_path ?? '') || !existsSync(args.worktree_path)) {
          throw new Error('create_worktree:false needs an existing absolute worktree_path');
        }
        tree = resolve(args.worktree_path);
      } else {
        const made = await ensureCandidateWorktree({
          repoDir, candidateId: args.candidate_id, base: args.base, directory: worktreeDirectory,
          service: ctx.get?.('worktrees'), workingDirectory: ctx.get?.('workingDirectory'), lead, signal: exec.signal,
        });
        tree = made.path;
        branch = made.branch;
        via = made.via;
      }
      let rootForRecords = repoDir;
      try { rootForRecords = repositoryRoot(repoDir); } catch { /* not a repo: use repoDir */ }
      const records = resolve(rootForRecords, args.records_dir ?? join('records', 'experiments', args.candidate_id));
      for (const sub of ['design', 'implementation', 'evidence']) mkdirSync(join(records, sub), { recursive: true });
      const specs = candidatePipeline({
        candidateId: args.candidate_id, hypothesis: args.hypothesis,
        designOwner: args.design_owner, writerOwner: args.writer_owner, evidenceOwner: args.evidence_owner,
        goldenRevision: args.golden_revision, worktreePath: tree, recordsDir: records, baseDir: dirOf(lead),
        sketch: args.sketch,
      });
      const ids = await createChain(lead, specs, args.blocked_by ?? []);
      return { ...ids, worktree: tree.replace(/\\/g, '/'), ...branch ? { branch } : {}, records: records.replace(/\\/g, '/'), worktree_via: via };
    },
  });

  const debugTool = lead => ({
    name: 'mi_correctness_debug_round',
    description: 'After an Evidence Owner reports a hidden-gate FAIL, open the next correctness-debug round for that candidate: '
      + 'a debug task for the original writer in the same worktree, and a re-gate task for the Evidence Owner blocked by it. '
      + 'Refuses once the debug-round budget is spent (then do Lead triage). Team Lead only.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['candidate_id', 'reproducer'],
      properties: {
        candidate_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' },
        reproducer: { type: 'string', description: 'PUBLIC reproducer from the Evidence Owner: case IDs, V family, error class. Never hidden values.' },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false, required: ['debug', 'regate', 'round'],
        properties: { debug: { type: 'string' }, regate: { type: 'string' }, round: { type: 'number' } },
      },
      render: (_args, value) => text(JSON.stringify(value)),
    },
    async execute(args, exec) {
      requireLead(exec, lead, 'mi_correctness_debug_round');
      const tasks = ctx.agentTeams.listTasks(lead).filter(t => readTag(t.description, 'mi-candidate') === args.candidate_id);
      const writer = tasks.find(t => readTag(t.description, 'mi-stage') === 'writer');
      const perf = tasks.find(t => readTag(t.description, 'mi-stage') === 'perf');
      if (!writer || !perf) throw new Error(`no writer/perf tasks found for candidate ${args.candidate_id}`);
      const used = tasks.filter(t => readTag(t.description, 'mi-stage') === 'debug').length;
      if (used >= maxDebugRounds) {
        throw new Error(`debug-round budget (${maxDebugRounds}) spent for ${args.candidate_id}: do Lead triage instead (bring-up-and-triage §4)`);
      }
      const worktree = readTag(writer.description, 'mi-worktree');
      const recordsScope = (writer.writeScopes ?? []).find(s => /\/implementation$/.test(s.replace(/\\/g, '/')));
      if (!worktree || !recordsScope) throw new Error('writer task lacks mi-worktree or records scope');
      const base = dirOf(lead);
      const specs = debugRound({
        candidateId: args.candidate_id, round: used + 1, reproducer: args.reproducer,
        writerOwner: readTag(writer.description, 'mi-owner'), evidenceOwner: readTag(perf.description, 'mi-owner'),
        worktreePath: worktree, recordsDir: resolve(base, recordsScope.replace(/[\\/]implementation$/, '')), baseDir: base,
      });
      const ids = await createChain(lead, specs);
      return { ...ids, round: used + 1 };
    },
  });

  const designRoundTool = lead => ({
    name: 'mi_design_round',
    description: 'Open a design-space round BEFORE choosing candidates: an ideation task for the Architect that must map the '
      + 'option space across distinct mechanism families/axes, fanning out one subagent per family in one message plus a '
      + 'red-team child, into <records>/design-space/<round>/design-space.md. Completion is gated on breadth. '
      + 'Pick candidates from it with mi_candidate_pipeline(sketch: "<round>/F<n>"). Team Lead only.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['round', 'objective', 'architect'],
      properties: {
        round: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,32}$', description: 'Round id, e.g. r1.' },
        objective: { type: 'string', description: 'What to improve and for which buckets/gfx; current evidence (baseline, ATT/PMC if any).' },
        architect: { ...names, description: 'Architect teammate name.' },
        min_families: { type: 'integer', minimum: 1, description: `Minimum considered families (default ${defaultMinFamilies}).` },
        min_axes: { type: 'integer', minimum: 1, description: `Minimum distinct axes (default ${defaultMinAxes}).` },
        axes: { type: 'array', items: { type: 'string' }, description: `Axes to cover (default: ${DEFAULT_AXES.join(', ')}).` },
        records_dir: { type: 'string', description: 'Round directory (default <your dir>/records/design-space/<round>).' },
        blocked_by: { type: 'array', items: { type: 'string' }, description: 'Task ids this round waits for (rarely needed: do not wait for ATT).' },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false, required: ['task', 'directory'],
        properties: { task: { type: 'string' }, directory: { type: 'string' } },
      },
      render: (_args, value) => text(JSON.stringify(value)),
    },
    async execute(args, exec) {
      requireLead(exec, lead, 'mi_design_round');
      if (!teammateNames(lead).has(args.architect)) throw new Error(`architect "${args.architect}" is not a teammate`);
      const base = dirOf(lead);
      const roundDir = resolve(base, args.records_dir ?? join('records', 'design-space', args.round));
      const minFamilies = args.min_families ?? defaultMinFamilies;
      const spec = designRoundSpec({
        round: args.round, objective: args.objective, architect: args.architect, minFamilies,
        minAxes: args.min_axes ?? Math.min(defaultMinAxes, minFamilies), axes: args.axes, roundDir, baseDir: base,
        minSubagents: defaultMinSubagents,
      });
      mkdirSync(roundDir, { recursive: true });
      const task = await ctx.agentTeams.createTask(lead, {
        subject: spec.subject, description: spec.description, blockedBy: args.blocked_by ?? [], writeScopes: spec.writeScopes,
      });
      return { task: task.id, directory: roundDir.replace(/\\/g, '/') };
    },
  });

  /** Breadth gate when a teammate completes its ideation task. */
  const ideationDenial = async (agent, membership, args) => {
    if (args?.action !== 'complete' || typeof args.task_id !== 'string') return undefined;
    const task = ctx.agentTeams.listTasks(membership.root).find(t => t.id === args.task_id);
    if (!task || readTag(task.description, 'mi-stage') !== 'ideation') return undefined;
    const dir = readTag(task.description, 'mi-design-space');
    const file = dir ? join(dir, 'design-space.md') : undefined;
    const content = file && existsSync(file) ? readFileSync(file, 'utf8') : undefined;
    const minFamilies = Number(readTag(task.description, 'mi-min-families')) || defaultMinFamilies;
    const minAxes = Number(readTag(task.description, 'mi-min-axes')) || defaultMinAxes;
    const tagged = Number(readTag(task.description, 'mi-min-subagents'));
    const minSubagents = Number.isSafeInteger(tagged) && tagged >= 0 ? tagged : defaultMinSubagents;
    let childrenStarted;
    const since = dispatchedAt.get(task.id);
    const subagents = ctx.get?.('subagents');
    if (since !== undefined && subagents?.listChildren) {
      try {
        childrenStarted = (await subagents.listChildren(agent.id)).filter(c => Number(c.createdAt) >= since).length;
      } catch { childrenStarted = undefined; }
    }
    return designSpaceDenial(content, { minFamilies, minAxes, childrenStarted, minSubagents });
  };

  // ---- Single-loop trial: worker branches ---------------------------------------
  const maxActiveWorkers = Number.isSafeInteger(config.maxActiveWorkers) && config.maxActiveWorkers > 0 ? config.maxActiveWorkers : 6;
  const branchRootDir = root => loopOf(root) ? loopRootDir(root) : dirOf(root);
  const branchRows = root => {
    const rootDir = branchRootDir(root);
    const registry = loadRegistry(rootDir);
    return Object.entries(registry.branches).map(([id, entry]) => {
      const result = readResult(entry.resultFile);
      const worker = entry.workerId !== undefined ? ctx.agents.get(entry.workerId) : undefined;
      const live = entry.workerId !== undefined ? (worker !== undefined && worker.status !== 'idle') : undefined;
      const derived = branchState(entry, result, live);
      return { id, ...entry, ...derived, summary: result.data?.summary };
    });
  };
  const requireSingleLoopRoot = (exec, root, tool) => {
    if (exec.agent !== root || !singleLoopOf(root)) throw new Error(`${tool} is for the main loop of a single-loop session only`);
  };

  // Serialize preparation, not exploration: the worktree service temporarily moves the Lead cwd.
  // Parallel mi_worker calls must not race that cwd or overwrite each other's registry entries.
  const workerPreparations = new Map();
  const workerTool = (root, owner = root) => ({
    name: 'mi_worker',
    description: 'Single-loop trial: prepare a parallel WORKER branch for one mechanistically distinct candidate — '
      + 'creates (or reuses) the git worktree mi/<candidate_id>, registers the branch, and returns the worker prompt. '
      + 'Then start it with the `subagent` tool using cwd = the returned worktree (fresh context; start several in ONE message to run them in parallel). '
      + 'The plugin binds the worker to the branch, confines its writes to the worktree and its records, enforces the active-branch cap, '
      + 'and shows every branch in your context after compaction. Main loop only.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['candidate_id', 'brief'],
      properties: {
        candidate_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' },
        brief: { type: 'string', description: 'Hypothesis, mechanism, D1–D3 essentials or where the card is, expected emitted change, kill criterion, budget.' },
        design_card: { type: 'string', description: 'Path to the frozen D1–D3 card, if written.' },
        ruled_out: { type: 'array', items: { type: 'string' }, description: 'Routes already ruled out (from records/checkpoints.md) so the worker does not repeat them.' },
        repo_dir: { type: 'string', description: 'Git repository (default: your working directory).' },
        base: { type: 'string', description: 'Fixed loop defaults to the verified champion commit; legacy defaults to HEAD. Another integration repository requires its approved repo-specific base.' },
        records_dir: { type: 'string', description: 'Default <repo>/records/experiments/<candidate_id>.' },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: true, required: ['worktree', 'records', 'result_file', 'prompt'],
        properties: {
          worktree: { type: 'string' }, records: { type: 'string' }, result_file: { type: 'string' }, prompt: { type: 'string' },
          branch: { type: 'string' }, base: { type: 'string' }, worktree_via: { type: 'string' },
          active_after_start: { type: 'number' }, cap: { type: 'number' }, previous_result: { type: 'string' }, next: { type: 'string' },
        },
      },
      render: (_args, value) => text(JSON.stringify(value)),
    },
    async execute(args, exec) {
      requireOptimizationOwner(exec, root, owner, 'mi_worker');
      const previous = workerPreparations.get(root) ?? Promise.resolve();
      let release;
      const lock = new Promise(resolveLock => { release = resolveLock; });
      workerPreparations.set(root, lock);
      await previous;
      try {
      if (!validId(args.candidate_id)) throw new Error('candidate_id must be 1-64 of [A-Za-z0-9_-]');
      const loop = loopOf(root);
      if (loop && (loop.status !== 'RUNNING' || loop.stage !== 'IMPLEMENT_VERIFY' || !loop.analysis?.proposals.some(p => p.id === args.candidate_id))) {
        throw new Error('Fixed loop: mi_worker must implement a direction proposed by this round\'s profile + same-arch wiki analysis; read mi_loop status and follow its next action.');
      }
      const rootDir = branchRootDir(root);
      const registry = loadRegistry(rootDir);
      const existing = registry.branches[args.candidate_id];
      const rows = branchRows(root);
      const mine = rows.find(r => r.id === args.candidate_id);
      if (mine && (mine.active || (mine.state !== 'retry' && mine.state !== 'prepared'))) {
        throw new Error(`branch ${args.candidate_id} already exists in state ${mine.state}; decide it with mi_branch (e.g. decision "retry") or pick a new candidate_id`);
      }
      const active = rows.filter(r => r.active).length;
      if (active >= maxActiveWorkers) {
        throw new Error(`active-branch cap reached (${active}/${maxActiveWorkers}). Handle returned branches first (mi_branch), or explore variants inside a family with a sweep script instead of another worker.`);
      }
      const repoDir = resolve(rootDir, args.repo_dir ?? '.');
      const phase2 = phase2WriteDenial(repoDir, integrationRepos, phase2Of(root));
      if (phase2 !== undefined) throw new Error(phase2);
      let baseRef = args.base;
      if (!baseRef && loop) {
        try { gitSafe(repoDir, ['rev-parse', '--verify', `${loop.champion.commit}^{commit}`]); baseRef = loop.champion.commit; }
        catch { throw new Error('Current champion commit is not in this repository. Supply its approved repo-specific base from the integration handoff; do not silently start again from an old reference.'); }
      }
      const made = await ensureCandidateWorktree({
        repoDir, candidateId: args.candidate_id, base: baseRef, directory: worktreeDirectory,
        service: ctx.get?.('worktrees'), workingDirectory: ctx.get?.('workingDirectory'), lead: owner, signal: exec.signal,
      });
      let repoRoot = repoDir;
      try { repoRoot = repositoryRoot(repoDir); } catch { /* not a repo */ }
      const records = resolve(repoRoot, args.records_dir ?? join('records', 'experiments', args.candidate_id));
      mkdirSync(records, { recursive: true });
      let base = '';
      try { base = gitSafe(made.path, ['rev-parse', 'HEAD']); } catch { base = 'unknown'; }
      const resultFile = join(records, 'result.json');
      const archived = archiveResult(resultFile);
      registry.branches[args.candidate_id] = {
        ...(existing ?? {}), worktree: made.path.replace(/\\/g, '/'), branch: made.branch, base, records: records.replace(/\\/g, '/'),
        resultFile: resultFile.replace(/\\/g, '/'), designCard: args.design_card, createdAt: existing?.createdAt ?? Date.now(),
        preparedAt: Date.now(), workerId: undefined, startingAt: undefined,
        decision: existing?.decision === 'retry' ? 'retry' : undefined, decisionAt: existing?.decisionAt,
        ...(loop ? { optimizer_id: loop.optimizer?.session_id, round: loop.round, target_gfx: loop.target_gfx, objective: loop.objective } : {}),
      };
      saveRegistry(rootDir, registry);
      const prompt = workerBrief({
        id: args.candidate_id, worktree: made.path.replace(/\\/g, '/'), branch: made.branch, base,
        records: records.replace(/\\/g, '/'), resultFile: resultFile.replace(/\\/g, '/'), brief: args.brief,
        designCard: args.design_card, ruledOut: args.ruled_out ?? [], sealed: sealedSegment,
        loop: loop ? { round: loop.round, objective: loop.objective, target_gfx: loop.target_gfx, wiki_arch: loop.wiki_arch, spec_revision: loop.spec_revision, golden_revision: loop.golden_revision, champion: loop.champion, profile: loop.profile } : undefined,
      });
      return {
        worktree: made.path.replace(/\\/g, '/'), branch: made.branch, base, records: records.replace(/\\/g, '/'),
        result_file: resultFile.replace(/\\/g, '/'), worktree_via: made.via, active_after_start: active + 1, cap: maxActiveWorkers,
        ...(archived ? { previous_result: archived.replace(/\\/g, '/') } : {}),
        next: 'Start the worker now: subagent({ description: "worker ' + args.candidate_id + '", cwd: <worktree>, prompt: <prompt> }). Batch several workers in one message.',
        prompt,
      };
      } finally {
        release();
        if (workerPreparations.get(root) === lock) workerPreparations.delete(root);
      }
    },
  });

  const branchTool = (root, owner = root) => ({
    name: 'mi_branch',
    description: 'Single-loop trial: record your decision on a worker branch so the branch table and restarts stay consistent '
      + '(idempotent: a branch already decided is not shown as pending again until its result file changes). '
      + `Decisions: ${DECISIONS.join(', ')} ("retry" lets mi_worker re-arm the same candidate). Main loop only.`,
    parameters: {
      type: 'object', additionalProperties: false, required: ['candidate_id', 'decision'],
      properties: {
        candidate_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' },
        decision: { type: 'string', enum: DECISIONS },
        note: { type: 'string', description: 'One line: why, and what it changes (e.g. ruled-out route, merged into <id>).' },
      },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => text(JSON.stringify(value)) },
    async execute(args, exec) {
      requireOptimizationOwner(exec, root, owner, 'mi_branch');
      const rootDir = branchRootDir(root);
      const registry = loadRegistry(rootDir);
      const entry = registry.branches[args.candidate_id];
      if (owner !== root && entry && entry.round !== loopOf(root).round) throw new Error("Current optimizer cannot decide another round's branch");
      if (!entry) throw new Error(`no branch ${args.candidate_id}; known: ${Object.keys(registry.branches).join(', ') || 'none'}`);
      entry.decision = args.decision;
      const observed = readResult(entry.resultFile);
      entry.decidedResultSha = observed.sha256 ?? null;
      entry.decisionAt = Math.max(Date.now(), observed.mtime ?? 0);
      entry.history = [...(entry.history ?? []), { at: new Date().toISOString(), decision: args.decision, note: args.note ?? '' }].slice(-20);
      saveRegistry(rootDir, registry);
      return { candidate_id: args.candidate_id, decision: args.decision };
    },
  });

  /** Locate a branch writer anywhere below the root (root->optimizer->writer supported). */
  const workerBinding = new Map();
  const workerOf = agent => {
    const root = rootOf(agent);
    if (!root || root === agent || !singleLoopOf(root)) return undefined;
    const registry = loadRegistry(branchRootDir(root));
    const chain = [];
    let current = agent;
    for (let i = 0; current && current !== root && i < 16; i++) {
      chain.push(current);
      current = ctx.agents.get(current.session?.header?.parentSession);
    }
    // Inherit the writer scope for helpers, but a worker in a DIFFERENT prepared worktree owns that branch.
    const ownHit = Object.entries(registry.branches).find(([, e]) => e.worktree && insideAny(dirOf(agent), [e.worktree]));
    const ancestorBinding = chain.slice(1).map(a => workerBinding.get(String(a.id))).find(Boolean);
    if (ownHit && ancestorBinding && ownHit[0] !== ancestorBinding.id) {
      const [id, entry] = ownHit;
      entry.workerId = String(agent.id); entry.startedAt = Date.now(); entry.startingAt = undefined;
      saveRegistry(branchRootDir(root), registry);
      const bound = { root, id, workerId: String(agent.id), worktree: entry.worktree, records: entry.records };
      workerBinding.set(String(agent.id), bound); return bound;
    }
    for (const a of chain) if (workerBinding.has(String(a.id))) return workerBinding.get(String(a.id));
    const known = chain.find(a => Object.values(registry.branches).some(e => e.workerId === String(a.id)));
    const writer = known ?? chain.slice().reverse().find(a => Object.values(registry.branches).some(e => e.worktree && insideAny(dirOf(a), [e.worktree])));
    if (!writer) return undefined;
    const hit = Object.entries(registry.branches).find(([, e]) => e.workerId === String(writer.id) || (e.worktree && insideAny(dirOf(writer), [e.worktree])));
    if (!hit) return undefined;
    const [id, entry] = hit;
    if (entry.workerId !== String(writer.id)) {
      entry.workerId = String(writer.id); entry.startedAt = Date.now(); entry.startingAt = undefined;
      saveRegistry(branchRootDir(root), registry);
    }
    const bound = { root, id, workerId: String(writer.id), worktree: entry.worktree, records: entry.records };
    workerBinding.set(String(writer.id), bound); return bound;
  };

  const loopAuthorOf = agent => {
    if (workerOf(agent)) return true;
    const rotationRoot = rootOf(agent);
    if (rotationRoot && isOptimizerAuthor(loopOf(rotationRoot), agent.id)) return true;
    const root = rootOf(agent);
    const ids = root ? (loopOf(root)?.author_ids ?? []) : [];
    let current = agent;
    for (let i = 0; current && i < 16; i++) {
      if (ids.includes(String(current.id))) return true;
      current = ctx.agents.get(current.session?.header?.parentSession);
    }
    return false;
  };
  const loopToolDefs = (root, owner) => roundTools({ root, owner, ctx, rootDir: loopRootDir, wikiRoot: kernelWikiRoot,
    stateOf: loopOf, pinRoot: pinLoopRoot, approved: r => intakeState(humanTexts(r.session).texts, true).approved,
    phase2Approval: r => phase2Of(r).approved, sealedPath: sealedSegment, skillsRoot, requireSkillReceipts: config.requireSkillReceipts !== false, authorOf: loopAuthorOf, optimizerRuntime, requireOptimizerRotation: config.requireOptimizerRotation !== false, automation, humanResumeAuthorized: r => {
      const latest = humanTexts(r.session).texts.at(-1); return typeof latest === 'string' && directResumeText(latest);
    } });
  const participantTools = new Map();
  const syncParticipantTools = agent => {
    const root = rootOf(agent);
    if (!root || root === agent || !singleLoopOf(root) || !loopOf(root) || !agent.ctx?.tools || participantTools.has(agent)) return;
    const defs = [...loopToolDefs(root, agent), ...(isCurrentOptimizer(loopOf(root), agent.id) ? [workerTool(root, agent), branchTool(root, agent)] : [])];
    const disposers = defs.map(def => agent.ctx.tools.register(def));
    participantTools.set(agent, () => { for (const dispose of disposers) dispose(); });
  };

  // Lead tools appear only for a Lead that actually has teammates, so ordinary
  // sessions (every root is an implicit Team Lead) are not cluttered.
  const singleTools = new Map();
  const syncSingleLoopTools = root => {
    const on = singleLoopOf(root) && root.ctx?.tools !== undefined;
    const current = singleTools.get(root);
    if (on && current === undefined) {
      const disposers = [workerTool(root), branchTool(root), ...loopToolDefs(root, root)].map(def => root.ctx.tools.register(def));
      singleTools.set(root, () => { for (const d of disposers) d(); });
    } else if (!on && current !== undefined) {
      current();
      singleTools.delete(root);
    }
  };
  const syncLeadTools = lead => {
    syncSingleLoopTools(lead);
    let hasTeam = false;
    try {
      hasTeam = !isExcluded(lead) && !(singleLoopOf(lead) && loopOf(lead))
        && ctx.agentTeams.listMembers(lead).some(m => m.role === 'teammate' && m.status !== 'superseded');
    } catch { hasTeam = false; }
    const current = leadTools.get(lead);
    if (hasTeam && current === undefined && lead.ctx?.tools !== undefined) {
      const disposers = [lead.ctx.tools.register(pipelineTool(lead)), lead.ctx.tools.register(debugTool(lead)),
        lead.ctx.tools.register(designRoundTool(lead))];
      leadTools.set(lead, () => { for (const d of disposers) d(); });
    } else if (!hasTeam && current !== undefined) {
      current();
      leadTools.delete(lead);
    }
  };

  const dispatch = async lead => {
    if (!teamEnabled(lead) || (singleLoopOf(lead) && loopOf(lead))) return; // strict loop does not wake old role tasks
    const tasks = ctx.agentTeams.listTasks(lead);
    const members = ctx.agentTeams.listMembers(lead);
    for (const step of planDispatch(tasks, members, attempted)) {
      attempted.add(`${step.taskId}@${step.revision}`);
      try {
        dispatchedAt.set(step.taskId, Date.now());
        const task = await ctx.agentTeams.updateTask(lead, {
          taskId: step.taskId, expectedRevision: step.revision, action: 'reassign', owner: step.owner,
        });
        // A resident owner enters its worktree before it reads the message; a cold one on agent/created.
        const ownerRow = members.find(m => m.name === step.owner);
        const resident = ownerRow && ctx.agents.get(ownerRow.id);
        if (resident) await bindWorktreeCwd(resident);
        await ctx.agentTeams.sendMessage(lead, {
          target: step.owner, content: text(dispatchMessage(task, ctx.agentTeams.listTasks(lead))),
          signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        if (!RETRYABLE.has(error?.code)) ctx.logger?.warn?.(`mi-kernel-team: dispatch ${step.taskId} failed: ${String(error)}`);
      }
    }
  };

  const schedule = lead => {
    if (lead === undefined || scheduled.has(lead)) return;
    scheduled.add(lead);
    queueMicrotask(() => {
      scheduled.delete(lead);
      if (ctx.agents.get(lead.id) !== lead) return;
      syncLeadTools(lead);
      if (autoDispatch) void dispatch(lead).catch(error => ctx.logger?.warn?.(`mi-kernel-team: ${String(error)}`));
    });
  };

  // Put a writer/debug owner's working directory into its candidate worktree, once per (agent, task):
  // relative paths and the subagents it starts then land in the worktree. Evidence is never moved.
  const boundCwd = new Set(); // `${agentId}:${taskId}`
  const bindWorktreeCwd = async agent => {
    const membership = agent && ctx.agentTeams.tryMembership(agent);
    const directories = ctx.get?.('workingDirectory');
    if (membership?.role !== 'teammate' || !directories?.set || !teamEnabled(membership.root)) return;
    for (const task of ctx.agentTeams.listTasks(membership.root)) {
      const stage = readTag(task.description, 'mi-stage');
      const tree = readTag(task.description, 'mi-worktree');
      if (task.ownerName !== membership.name || task.status !== 'in_progress' || !tree || !['writer', 'debug'].includes(stage)) continue;
      const key = `${agent.id}:${task.id}`;
      if (boundCwd.has(key)) continue;
      boundCwd.add(key);
      if (!existsSync(tree) || insideAny(dirOf(agent), [tree])) continue;
      try { await directories.set(agent, tree); }
      catch (error) { ctx.logger?.warn?.(`mi-kernel-team: could not enter worktree ${tree}: ${String(error)}`); }
    }
  };

  const touch = agent => {
    install(agent);
    try { if (ctx.agentTeams.tryMembership(agent) === undefined) workerOf(agent); } catch { /* binding is best effort */ }
    const membership = ctx.agentTeams.tryMembership(agent);
    if (membership !== undefined) schedule(membership.root);
    try { syncParticipantTools(agent); } catch (error) { ctx.logger?.warn?.(`mi-kernel-team: participant tools: ${String(error)}`); }
  };

  // Authority and worktree isolation.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec.agent;
    if (agent === undefined) return next();
    const membership = ctx.agentTeams.tryMembership(agent);
    // Intake gate: the Lead of an intake-marked session builds nothing before human G0/G1 approval.
    if (membership?.role === 'lead' && membership.root === agent) {
      const reason = intakeDenial(exec.name, intakeOf(agent));
      if (reason !== undefined) return { kind: 'deny', reason };
    }
    // Single-loop trial: no persistent teammates, sealed hidden set, kernel-wiki usage tally.
    const root = rootOf(agent);
    if (root !== undefined && singleLoopOf(root)) {
      let state;
      try { state = loopOf(root); } catch (error) {
        return { kind: 'deny', reason: `Fixed-loop state is corrupt: ${String(error)}. Reconcile it; never silently start a new goal.` };
      }
      if (state) {
        const role = participantRole(state, String(agent.id), String(root.id));
        const worker = agent === root ? undefined : workerOf(agent);
        const staleRound = worker && loadRegistry(branchRootDir(root)).branches[worker.id]?.round;
        const reason = roundDenial(state, String(agent.id), role, exec.name, exec.arguments, dirOf(agent), staleRound,
          [join(loopRootDir(root), 'records'), ...(worker ? [worker.records] : [])]);
        if (reason) return { kind: 'deny', reason };
        if (role !== 'verifier' && referenceSourceLookup(state, exec.name, exec.arguments, dirOf(agent))) {
          state.reference_reads = (state.reference_reads ?? 0) + 1;
          saveLoop(loopRootDir(root), state);
        }
        if (writeTools.has(exec.name)) {
          const target = resolve(dirOf(agent), exec.arguments?.file_path ?? '').replace(/\\/g, '/');
          if (/\/records\/single-loop\//.test(target)) return { kind: 'deny', reason: 'Round state and receipts are plugin-owned; use mi_loop/mi_wiki, never forge or rewrite the goal ledger.' };
          if (!/(?:^|\/)records\//.test(target)) {
            if (role === 'verifier') return { kind: 'deny', reason: 'The independent verifier cannot author candidate code; write public evidence under records only.' };
            state.author_ids = [...new Set([...(state.author_ids ?? []), String(agent.id)])];
            if (agent.options?.provider && agent.options?.model) state.author_model_routes = [...(state.author_model_routes ?? []), { provider: agent.options.provider, model: agent.options.model }].slice(-64);
            saveLoop(loopRootDir(root), state);
          }
        }
      }
      if (integrationRepos.length && writeTools.has(exec.name) && typeof exec.arguments?.file_path === 'string') {
        const target = resolve(dirOf(agent), exec.arguments.file_path);
        const reason = phase2WriteDenial(target, integrationRepos, phase2Of(root));
        if (reason !== undefined) return { kind: 'deny', reason };
      }
      if (agent === root) {
        if (SINGLE_LOOP_BLOCKED_TOOLS.has(exec.name)) {
          return { kind: 'deny', reason: 'Single-loop trial: no persistent teammates. Do the work in this loop; use `subagent` only for independent verification, disposable parallel candidate work or bulky parsing (prompts/kernel-loop-single.md).' };
        }
        const sealed = sealedDenial(exec.name, exec.arguments, sealedSegment);
        if (sealed !== undefined) return { kind: 'deny', reason: sealed };
        // Starting a worker into a registered branch worktree: one live worker per branch, active cap.
        if ((exec.name === 'subagent' || exec.name === 'subagent_fork') && typeof exec.arguments?.cwd === 'string') {
          const rootDir = branchRootDir(root);
          const target = resolve(rootDir, exec.arguments.cwd);
          const registry = loadRegistry(rootDir);
          const hit = Object.entries(registry.branches).find(([, e]) => e.worktree && insideAny(target, [e.worktree]));
          if (hit !== undefined) {
            const rows = branchRows(root);
            const row = rows.find(r => r.id === hit[0]);
            if (row?.active) return { kind: 'deny', reason: `Branch ${hit[0]} already has a live worker (${row.state}); one worker per worktree.` };
            if (row && !['prepared', 'retry'].includes(row.state)) {
              return { kind: 'deny', reason: `Branch ${hit[0]} is ${row.state}; decide it with mi_branch (decision "retry" to run again) before starting a new worker there.` };
            }
            const active = rows.filter(r => r.active).length;
            if (active >= maxActiveWorkers) {
              return { kind: 'deny', reason: `Active-branch cap reached (${active}/${maxActiveWorkers}). Handle returned branches first, or sweep variants with a script.` };
            }
            hit[1].startingAt = Date.now();
            hit[1].workerId = undefined;
            saveRegistry(rootDir, registry);
          }
        }
      } else {
        if (isCurrentOptimizer(state, agent.id) && exec.name === 'subagent' && typeof exec.arguments?.cwd === 'string') {
          const target = resolve(dirOf(agent), exec.arguments.cwd);
          const registry = loadRegistry(branchRootDir(root));
          const hit = Object.entries(registry.branches).find(([, e]) => e.worktree && insideAny(target, [e.worktree]));
          if (hit) {
            const rows = branchRows(root), row = rows.find(r => r.id === hit[0]);
            if (row?.active || !['prepared', 'retry'].includes(row?.state)) return { kind: 'deny', reason: 'Only one live writer per prepared branch; decide/rescope it first.' };
            if (rows.filter(r => r.active).length >= maxActiveWorkers) return { kind: 'deny', reason: 'Active worker cap reached; handle feedback before refilling.' };
            hit[1].startingAt = Date.now(); hit[1].workerId = undefined; saveRegistry(branchRootDir(root), registry);
          }
        }
        // Inside a worker's subtree: authors never touch the sealed set; writes stay in the branch.
        const worker = workerOf(agent);
        if (worker !== undefined) {
          const sealed = sealedDenial(exec.name, exec.arguments, sealedSegment);
          if (sealed !== undefined) return { kind: 'deny', reason: sealed };
          if (writeTools.has(exec.name)) {
            const reason = writeScopeDenial(exec.arguments?.file_path, dirOf(agent), [worker.worktree, worker.records], `worker ${worker.id}`);
            if (reason !== undefined) return { kind: 'deny', reason };
          }
        }
      }
      const lookup = wikiLookup(exec.name, exec.arguments);
      if (lookup !== undefined) {
        const key = String(root.id);
        const use = wikiUse.get(key) ?? { count: 0, recent: [] };
        use.count += 1;
        use.recent = [lookup, ...use.recent].slice(0, 3);
        wikiUse.set(key, use);
      }
    }
    if (exec.name === 'create_worktree' && membership?.role !== 'lead' && teamEnabled(responsibleTeammate(agent)?.lead)) {
      return { kind: 'deny', reason: 'Worktrees are created by the Lead\'s mi_candidate_pipeline (one per candidate, tied to its task write scope); use the worktree named in your dispatch message.' };
    }
    if (membership?.role === 'teammate' && TEAM_TOOLS.has(exec.name) && teamEnabled(membership.root)) {
      const ownChildIds = new Set(childrenOf(agent).map(c => c.id));
      const reason = teammateTeamToolDenial(exec.name, exec.arguments, { messageTargets, ownChildIds })
        ?? (exec.name === 'team_task_update' ? await ideationDenial(agent, membership, exec.arguments) : undefined);
      if (reason !== undefined) return { kind: 'deny', reason };
    }
    if (enforceWriteScopes && writeTools.has(exec.name)) {
      const owner = responsibleTeammate(agent);
      if (owner !== undefined && teamEnabled(owner.lead)) {
        const base = dirOf(owner.lead);
        const scopes = resolveScopes([...new Set(ctx.agentTeams.listTasks(owner.lead)
          .filter(t => t.ownerName === owner.name && t.status === 'in_progress')
          .flatMap(t => t.writeScopes ?? []))], base);
        const reason = writeScopeDenial(exec.arguments?.file_path, dirOf(agent), scopes, owner.name);
        if (reason !== undefined) return { kind: 'deny', reason };
      }
    }
    return next();
  });

  for (const agent of ctx.agents.list()) touch(agent);
  ctx.on('agent/created', ({ agent }) => { touch(agent); void bindWorktreeCwd(agent); });
  ctx.on('agent/status', ({ agent }) => { touch(agent); const root = rootOf(agent); if (root && singleLoopOf(root)) automation.request(root, 'agent-status'); });
  ctx.on('agent/disposed', ({ agent }) => {
    automation.close(agent);
    installed.get(agent)?.();
    installed.delete(agent);
    participantTools.get(agent)?.();
    participantTools.delete(agent);
    singleTools.get(agent)?.();
    singleTools.delete(agent);
    leadTools.get(agent)?.();
    leadTools.delete(agent);
  });
  ctx.on('tools/result', (exec, result) => {
    const root = exec.agent && rootOf(exec.agent);
    if (!root || !singleLoopOf(root) || !loopOf(root) || !automation.enabled) return;
    try { const bound = workerOf(exec.agent); recordMutation(loopRootDir(root), loopOf(root), exec, result, { cwd: dirOf(exec.agent), candidateId: bound?.id, registry: loadRegistry(branchRootDir(root)) }); }
    catch (error) { ctx.logger?.warn?.(`round mutation tracking: ${String(error)}`); }
    automation.request(root, `tool-${exec.name}`);
  });
  ctx.on('goal/activation-changed', payload => {
    const root = ctx.agents.get(payload.sessionId);
    if (root && singleLoopOf(root) && loopOf(root)) automation.onGoal(root);
  });
  const jobs = ctx.get?.('jobs');
  const jobDispose = jobs?.events?.subscribe?.({ owners: 'all' }, event => {
    automation.onJob(event);
  });
  // Task-board and roster commits land as `team/task` / `team/member` events
  // in the Lead session; react to them without waiting for a model step.
  ctx.on('session/event', (session, event) => {
    // user/message: a human marker (MI-SINGLE-LOOP, MI-PHASE2-APPROVED, ...) may change which tools apply.
    if (event?.type !== 'team/task' && event?.type !== 'team/member' && event?.type !== 'user/message') return;
    const lead = ctx.agents.get(session.id);
    if (lead !== undefined && ctx.agentTeams.tryMembership(lead)?.role === 'lead') {
      schedule(lead);
      const text = event.type === 'user/message' && event.data?.source?.kind === 'user' ? (event.data.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n') : '';
      if (loopOf(lead) && singleLoopOf(lead)) {
        if (directResumeText(text)) void automation.resume(lead).catch(e => ctx.logger?.warn?.(`loop resume: ${String(e)}`));
        else automation.request(lead, 'session-event');
      }
    }
  });
  ctx.effect(() => () => {
    for (const dispose of installed.values()) dispose();
    for (const dispose of participantTools.values()) dispose();
    participantTools.clear();
    for (const dispose of singleTools.values()) dispose();
    for (const dispose of leadTools.values()) dispose();
    jobDispose?.();
    void automation.dispose().catch(e => ctx.logger?.warn?.(`automatic loop cleanup: ${String(e)}`));
    void optimizerRuntime.dispose().catch(error => ctx.logger?.warn?.(`optimizer cleanup: ${String(error)}`));
    installed.clear();
    singleTools.clear();
    leadTools.clear();
  }, 'mi-kernel-team');
}
