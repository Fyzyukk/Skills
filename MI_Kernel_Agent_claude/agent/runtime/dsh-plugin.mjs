// LEGACY (DSH 0.1.x). Targets APIs removed in DSH 0.2.1; do not mount. See dsh_plugin/README.md.
// Optional Cordis plugin for an APPROVED MI Kernel Agent task. Mount only in a
// dedicated profile after records/continuity.json has been sealed. No DSH core
// patch is needed; without mounting this plugin the Markdown rules are advisory.
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadContinuity } from './continuity-state.mjs';
import { loadRoleState } from './role-continuity.mjs';
import { observeDirectChildren } from './observe-children.mjs';
import { dispatchReadyChildren, recoverPendingLaunches, readyOwnersToWake } from './auto-dispatch.mjs';

export const name = 'mi-kernel-continuity-guard';
export const inject = ['agentTeams', 'jobs', 'goals', 'subagents', 'agents', 'sessionQuery'];

function samePath(a, b) {
  const lhs = resolve(a);
  const rhs = resolve(b);
  return process.platform === 'win32' ? lhs.toLowerCase() === rhs.toLowerCase() : lhs === rhs;
}

function successfulCompactionSeq(agent) {
  for (const event of agent.session.snapshotEvents().slice().reverse()) {
    if (event.type === 'compaction/end' && !event.data.error) return event.seq;
  }
  return null;
}

function sourcedContext(text) {
  return {
    id: randomUUID(), role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'mi-kernel-continuity' },
  };
}

function stateText(state) {
  const pending = state.branches.filter(branch => !['completed', 'failed', 'cancelled', 'superseded'].includes(branch.status));
  return `<mi-kernel-continuity>\nApproved objective: ${state.objective}\nRun: ${state.runId}; continuity revision: ${state.revision}\nActive checkpoint: ${state.activeCheckpoint.id}; index sha256: ${state.checkpointIndex.sha256}\nLead branch ledger sha256: ${state.branchLedger.sha256}\nOpen branches: ${JSON.stringify(pending.map(branch => ({ id: branch.id, status: branch.status, owner: branch.ownerSessionId ?? null, mode: branch.executionMode ?? 'job', child: branch.childSessionId ?? branch.jobId ?? null, dependencies: branch.dependencies })))}\nBefore new dispatch, reconcile task files and actual child sessions/jobs. A branch that is ready is NOT whole-task completion. The Planner owns checkpoint meaning; the Lead owns branch/job state.\n</mi-kernel-continuity>`;
}

function sealCommand(taskRoot) {
  const script = fileURLToPath(new URL('./seal.mjs', import.meta.url));
  return `node "${script}" refresh --task-root "${resolve(taskRoot)}"`;
}

function repairAllowed(exec, taskRoot, workspace, reconciliationTargets) {
  if (['read', 'grep', 'glob', 'job_list', 'list_agents', 'team_task_get', 'team_task_list', 'get_goal', 'ask_user_question'].includes(exec.name)) return true;
  if (exec.name === 'update_goal' && exec.arguments?.action === 'resume') return true;
  if (exec.name === 'send_message' && reconciliationTargets.has(exec.arguments?.target)) return true;
  if (exec.name === 'pwsh') {
    return exec.arguments?.command === sealCommand(taskRoot)
      && samePath(exec.arguments?.workdir ?? workspace, workspace)
      && exec.arguments?.run_in_background !== true;
  }
  if (exec.name === 'edit' || exec.name === 'write') {
    const file = exec.arguments?.file_path;
    if (typeof file !== 'string') return false;
    try {
      const actual = realpathSync(resolve(workspace, file));
      return ['records/branch-ledger.md', 'records/branches-state.json']
        .some(name => samePath(actual, realpathSync(resolve(taskRoot, name))));
    } catch { return false; }
  }
  return false;
}

/** The configuration is deliberately exact to avoid blocking unrelated Web sessions. */
export function apply(ctx, config = {}) {
  const taskRoot = config.taskRoot;
  const sessionWorkspace = config.sessionWorkspace;
  if (typeof taskRoot !== 'string' || !isAbsolute(taskRoot)
    || typeof sessionWorkspace !== 'string' || !isAbsolute(sessionWorkspace)) {
    throw new Error('mi-kernel-continuity-guard: taskRoot and sessionWorkspace must be absolute paths');
  }
  const injected = new WeakMap();
  // One child spawn per role-ledger revision; a new version must record the
  // actual job/failed attempt before another launch. This is not an atomic
  // job launcher across process crashes, but prevents same-turn duplicate
  // subagent calls from consuming one predeclared planned branch twice.
  const roleDispatchStamp = new WeakMap();
  const dispatching = new WeakSet();
  const wakeStamps = new Map();
  const membership = agent => {
    if (!agent?.session?.header?.cwd || !samePath(agent.session.header.cwd, sessionWorkspace)) return undefined;
    return ctx.agentTeams.tryMembership(agent);
  };
  const observedJobs = lead => {
    const ids = new Set([String(lead.id)]);
    for (const member of ctx.agentTeams.listMembers(lead)) ids.add(String(member.id));
    const result = new Map();
    for (const id of ids) {
      for (const job of ctx.jobs.list(id)) {
        if (String(job.owner) === id) result.set(String(job.id), {
          id: String(job.id), owner: id, status: job.status,
        });
      }
    }
    return [...result.values()];
  };
  const check = async lead => {
    const goal = ctx.goals.get(lead);
    if (goal?.objective === undefined || goal.phase !== 'active') {
      throw new Error('Lead has no active persisted runtime goal matching the approved task');
    }
    const roster = ctx.agentTeams.listMembers(lead);
    const owners = [lead.id, ...roster.map(member => member.id)];
    const teammateIds = new Set(roster.filter(member => member.role === 'teammate')
      .map(member => String(member.id)));
    const childCatalog = await observeDirectChildren(ctx, owners, teammateIds);
    return loadContinuity(taskRoot, {
      liveJobs: observedJobs(lead), childCatalog, goalObjective: goal.objective,
    });
  };
  const checkRole = async (agent, member, excludeChildId) => {
    const lead = member.root;
    const roster = ctx.agentTeams.listMembers(lead);
    const owners = [lead.id, ...roster.map(row => row.id)];
    const teammateIds = new Set(roster.filter(row => row.role === 'teammate').map(row => String(row.id)));
    const skip = excludeChildId === undefined ? new Set() : new Set([excludeChildId]);
    const leadCatalog = (await observeDirectChildren(ctx, owners, teammateIds))
      .filter(child => !skip.has(child.id));
    const goal = ctx.goals.get(lead);
    if (goal?.phase !== 'active') throw new Error('approved persisted goal is not active');
    const leadState = loadContinuity(taskRoot, { liveJobs: observedJobs(lead),
      childCatalog: leadCatalog, goalObjective: goal.objective });
    const id = String(agent.id);
    const jobs = observedJobs(lead).filter(job => job.owner === id);
    const childCatalog = (await observeDirectChildren(ctx, [id])).filter(child => !skip.has(child.id));
    const role = loadRoleState(taskRoot, id, leadState, jobs, leadState.branches, childCatalog);
    return { leadState, role };
  };

  // Runs at every model step, including goal continuations after compaction.
  // Delegate first so compaction registered downstream runs before validation;
  // compaction registered upstream has already run when this listener begins.
  ctx.on('agent/pre-step', async ({ agent, step }, next) => {
    const decision = await next();
    const member = membership(agent);
    if (!member || decision.kind !== 'enter') return decision;
    if (member.role === 'teammate') {
      let state;
      if (config.autoDispatch === true && !dispatching.has(agent)) {
        dispatching.add(agent);
        try { await recoverPendingLaunches({ ctx, taskRoot, owner: agent,
          observeExcluding: async id => { const result = await checkRole(agent, member, id);
            return { leadState: result.leadState, roleState: result.role }; } }); }
        catch (error) {
          ctx.logger.warn(`MI launch recovery paused: ${String(error)}`);
          return { ...decision, messages: [...decision.messages, sourcedContext(
            `<mi-launch-recovery-blocked>\n${String(error)}\nDo not create a duplicate child; inspect DSH catalog, launch intent and both ledgers with Lead.\n</mi-launch-recovery-blocked>`) ] };
        } finally { dispatching.delete(agent); }
      }
      try { state = await checkRole(agent, member); }
      catch (error) {
        ctx.logger.warn(`MI teammate branch guard blocked new child dispatch: ${String(error)}`);
        const recovery = `<mi-role-branches-blocked>\nNo new child dispatch: ${String(error)}\nRead your role-owned records/roles/<session-id>/branch-ledger.md and branches-state.json, the Lead ledger, current Planner checkpoint and actual owned jobs. Update only your own ledger/projection; tell Lead the branch IDs and hashes, and ask for reconciliation if Lead or live job state differs. Never restart a child because compaction omitted it. This plugin does not certify work or give GPU permission.\n</mi-role-branches-blocked>`;
        return { ...decision, messages: [...decision.messages, sourcedContext(recovery)] };
      }
      if (config.autoDispatch === true && !dispatching.has(agent)) {
        dispatching.add(agent);
        try {
          const launched = await dispatchReadyChildren({ ctx, taskRoot, owner: agent,
            observe: async () => { const value = await checkRole(agent, member);
              return { leadState: value.leadState, roleState: value.role }; },
            maxPerStep: config.maxAutoChildrenPerStep ?? 2 });
          state = await checkRole(agent, member);
          if (launched.length) roleDispatchStamp.set(agent, `${state.role.revision}:${state.role.ledgerSha256}`);
        } catch (error) {
          ctx.logger.warn(`MI auto-dispatch paused for manual reconciliation: ${String(error)}`);
          const recovery = `<mi-auto-dispatch-paused>\n${String(error)}\nDo not restart an unknown child. Reconcile the immutable launch intent, DSH direct-child catalog, role and Lead ledgers and current checkpoint; if needed ask Lead for help. This does not authorize GPU work.\n</mi-auto-dispatch-paused>`;
          return { ...decision, messages: [...decision.messages, sourcedContext(recovery)] };
        } finally { dispatching.delete(agent); }
      }
      const marker = `${state.role.revision}:${state.role.ledgerSha256}:${state.leadState.checkpointIndex.sha256}:${successfulCompactionSeq(agent)}`;
      if (step !== 1 && injected.get(agent) === marker) return decision;
      injected.set(agent, marker);
      const open = state.role.branches.filter(branch => !['completed', 'failed', 'cancelled', 'superseded'].includes(branch.status));
      const reminder = `<mi-role-branches>\nRole session: ${agent.id}; role ledger: ${state.role.ledgerPath}; revision: ${state.role.revision}; sha256: ${state.role.ledgerSha256}\nPlanner checkpoint: ${state.leadState.activeCheckpoint.id}; index sha256: ${state.leadState.checkpointIndex.sha256}\nOwned open children: ${JSON.stringify(open.map(branch => ({ id: branch.id, status: branch.status, mode: branch.executionMode ?? 'job', child: branch.childSessionId ?? branch.jobId ?? null, dependencies: branch.dependencies })))}\nBefore any new child dispatch reconcile this ledger, Lead's global ledger and actual jobs; a ready branch is not whole-task completion.\n</mi-role-branches>`;
      return { ...decision, messages: [...decision.messages, sourcedContext(reminder)] };
    }
    let state;
    try { state = await check(agent); }
    catch (error) {
      ctx.logger.warn(`MI continuity guard entered repair-only mode: ${String(error)}`);
      const recovery = `<mi-kernel-continuity-blocked>\nNo new branch/task/tool dispatch is allowed: ${String(error)}\nInspect the task-root goal, checkpoint, signed branches, Lead ledger and actual jobs. Coordinate checkpoint repairs with the Planner. Only the Lead may change its ledger and machine branch state. When reconciled, run this exact foreground command from the configured session workspace:\n${sealCommand(taskRoot)}\nThe command does NOT attest that a child job is alive; the runtime checks real jobs again after sealing. If the task root or live jobs cannot be reconciled, stop and ask the human instead of continuing from a compaction summary.\n</mi-kernel-continuity-blocked>`;
      return { ...decision, messages: [...decision.messages, sourcedContext(recovery)] };
    }
    if (config.autoDispatch === true) {
      try {
        const { boardSha256, owners } = readyOwnersToWake(taskRoot, state,
          ctx.agentTeams.listMembers(agent));
        for (const owner of owners) {
          const key = `${state.runId}:${owner.id}`;
          if (wakeStamps.get(key) === boardSha256) continue;
          const signal = new AbortController().signal;
          await ctx.agentTeams.sendMessage(agent, { target: owner.name,
            content: [{ type: 'text', text: `Approved candidate board SHA ${boardSha256}; reconcile your planned branches at checkpoint ${state.activeCheckpoint.id} and dispatch ready children through the MI adapter. Writer bring-up GPU runs only via the approved per-card wrapper; no profiler.` }], signal });
          wakeStamps.set(key, boardSha256);
        }
      } catch (error) {
        ctx.logger.warn(`MI auto-wake paused: ${String(error)}`);
        return { ...decision, messages: [...decision.messages, sourcedContext(
          `<mi-auto-wake-paused>\n${String(error)}\nDo not infer a teammate was woken; check the approved candidate board, owner roster and actual branch ledger before dispatch.\n</mi-auto-wake-paused>`) ] };
      }
    }
    const marker = `${state.revision}:${successfulCompactionSeq(agent)}`;
    if (step !== 1 && injected.get(agent) === marker) return decision;
    injected.set(agent, marker);
    return { ...decision, messages: [...decision.messages, sourcedContext(stateText(state))] };
  });

  // Protect against files/jobs changing BETWEEN the model preflight and a
  // tool dispatch. This applies to all Lead tools, not just spawn_teammate.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const member = membership(exec.agent);
    if (!member) return next();
    if (member.role === 'teammate') {
      // This scoped prototype guards branch creation only; ordinary repair,
      // existing-child settlement and role-owned ledger edits remain possible.
      if (exec.name === 'workflow') {
        return { kind: 'deny', reason: 'Role continuity prototype cannot map workflow fan-out to predeclared child branch IDs' };
      }
      const modelSubagent = ['subagent', 'subagent_fork'].includes(exec.name);
      if (config.autoDispatch === true && modelSubagent) {
        return { kind: 'deny', reason: 'Automatic CPU delegation owns subagent dispatch in this approved task; add an authorized candidate-board task and let the adapter register its exact child session' };
      }
      const dispatch = modelSubagent
        || (exec.name === 'pwsh' && exec.arguments?.run_in_background === true);
      if (!dispatch) return next();
      let state;
      try { state = await checkRole(exec.agent, member); }
      catch (error) {
        ctx.logger.warn(`MI role ledger denied ${exec.name}: ${String(error)}`);
        return { kind: 'deny', reason: `Role branch ledger is stale or untracked: ${String(error)}` };
      }
      if (!state.role.branches.some(branch => branch.status === 'planned')) {
        return { kind: 'deny', reason: 'Predeclare a planned direct-child branch in the role ledger before dispatch' };
      }
      const stamp = `${state.role.revision}:${state.role.ledgerSha256}`;
      if (roleDispatchStamp.get(exec.agent) === stamp) {
        return { kind: 'deny', reason: 'Role ledger has not recorded the previous child dispatch; reconcile the real job ID and version both ledgers before another spawn' };
      }
      roleDispatchStamp.set(exec.agent, stamp);
      return next();
    }
    try { await check(exec.agent); }
    catch (error) {
      const members = ctx.agentTeams.listMembers(exec.agent);
      const targets = new Set(members.filter(member => member.id !== exec.agent.id
        && typeof member.target === 'string').map(member => member.target));
      if (repairAllowed(exec, taskRoot, sessionWorkspace, targets)) return next();
      ctx.logger.warn(`MI continuity guard denied ${exec.name}: ${String(error)}`);
      return { kind: 'deny', reason: `MI continuity state is stale or unverifiable: ${String(error)}` };
    }
    return next();
  });
}
