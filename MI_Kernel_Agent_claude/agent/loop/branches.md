# Lead global ledger + role-owned branch ledgers — DRAFT

> **Legacy for DSH 0.1.x; with DSH 0.2.1 use the Team task board +
> mi-kernel-team plugin ([team plugin](../../dsh_plugin/README.md)).** The
> per-role ledger files, Lead projection, seal and launch intents described in
> the [legacy section](#legacy-dsh-01x-ledgers) below are no longer required;
> the normative rules in this file now refer to the task board.

A checkpoint answers **which goal and state of progress matter now**;
the **Team task board** answers **which independent explorations and child
work remain**. The Planner alone owns `records/goal.md`, `records/checkpoints.md`
and checkpoint evidence. The Lead owns the board's cross-role structure:
candidate stages created with `mi_candidate_pipeline` (design → writer → perf
chained by `blocked_by`) or `team_task_create` with the same `mi-owner:`,
`mi-stage:` and `mi-candidate:` tags, budget, accepted handoffs, next owner and
stage decisions. Only the Lead creates and assigns tasks; a teammate may only complete its
own tasks. The board (owner, `blocked_by` DAG, `ready`, CAS revision,
`write_scopes` — enforced by the plugin for the `write`/`edit` tools of the
teammate and its subagents, shell commands by policy) is persisted in the Lead session log and is the
authoritative work ledger. **Every active teammate that may dispatch a
subagent** — Planner, Architect, Implementor, Independent Evidence Owner,
optional Collector or Integration Owner, and the Checkpoint Reviewer if given
approved delegation — owns the tasks assigned to it and each signed
`records/branches/<branch-id>.md` result for its children; its own tasks,
designated tasks and live children are injected as the `mi-team:work` runtime
context, which survives compaction. No per-role branch ledger file is
required. Chat is a hint, not the ledger.

## Board entries and transitions

One task per candidate stage or independent cross-role branch. Its
description records:

- Stable branch ID, parent task/experiment ID, `mi-owner`/`mi-stage`/
  `mi-candidate` tags and `blocked_by` dependencies; the dispatching teammate
  records each returned child agent ID in its branch record.
- **Checkpoint ID plus the exact `records/checkpoints.md` revision/hash used
  at dispatch**, the long-/short-term goal references, scope, `write_scopes`,
  input revision/hash, required checks, and budget.
- Board status is `pending`/`in_progress`/`completed` plus computed `ready`.
  Finer outcomes — `ready-for-downstream`, `needs-retest`, `blocked`, `failed`,
  `cancelled`, `superseded` — go in the completion message and the referenced
  records (the board has no result field). A result being ready does not imply
  correctness certification, overall task completion, or permission to promote
  a kernel.
- Dispatching teammate's branch record path/revision/hash, actual output and
  tests, known limitations, Lead's decision, downstream task IDs, GPU/node
  resource scope if any, and the last transition reason/time. Keep rejected
  and invalid branches (mark them superseded) rather than removing their
  history.

The Lead creates tasks at dispatch; a ready, unowned task tagged
`mi-owner: <teammate>` is assigned to that teammate and the teammate is woken
by the plugin; the dispatch message carries `Worktree handoff:` (the task's own
`mi-worktree` and the previous stage's worktree) and `You may write only
inside: …`. On **each independent teammate handoff** the Lead checks the
signed branch artifact and current checkpoint; downstream tasks whose blockers
are completed become ready and are dispatched. It need not await unrelated
siblings. The dispatching teammate continues owning its unsettled children.
Lead records their terminal outcomes one by one, collects or explicitly
cancels outstanding relevant work before a cross-branch ranking, checkpoint
exit, stage gate or final claim, and never silently turns an unfinished branch
into a completed task.

## Teammate children (native `subagent`)

Use a stable branch ID unique within the run, e.g. `<immutable-role-session-id>/<local-id>`;
a role name alone is **not** stable across teammate replacement. A teammate
starts independent children with the native `subagent` tool: each call returns
immediately and completion arrives as a notice, so several calls **in one
message** run in parallel; do not start one, wait, then start the next. Depth
is Lead 0 → teammate 1 → child 2 (profile `subagent.maxDepth` 2). No planned
row, seal or launch-intent file precedes a launch. A `ready-for-downstream`
handoff **does not cancel** sibling children. On each settled child the role
validates the result, writes its signed branch record, and sends the Lead a
self-contained handoff with role session ID, task ID, branch ID, signed branch
record path/SHA, child agent ID/terminal observation, unresolved sibling IDs
and checkpoint SHA (a writer/debug handoff also names worktree path + branch +
commit + hashes; the Lead rejects one that does not); it completes its task when the task's scope is done. The
Lead verifies the record before deciding downstream work, and sends its
decision back. The role records the Lead decision/reference without claiming
that it made a cross-role or G5 decision itself. A teammate may only complete
tasks it owns (CAS revision); every other board change is the Lead's, and a
teammate messages only the Lead (and its own children), so requests for
another teammate go through the Lead; disagreement between board, records and live
children is `unknown`, not success.

At every teammate continuation, after compaction and **before another child
dispatch**, the role reads its `mi-team:work` context, Planner's
goal/checkpoint and the Lead's latest referenced task, compares live children
and its subagent catalog (finished children) plus GPU leases, and sends
discrepancies to Lead. `inactive` describes a member turn, not its child's
terminal state. If child liveness cannot be observed, stop dispatch and ask
Lead/human to reconcile; **never restart an equivalent child merely because a
summary omitted it**. At a checkpoint revision, the role records whether each
open child still belongs and waits for Lead scope confirmation before changing
work. A superseded role's records remain immutable historical evidence;
`replace_teammate` moves in-progress tasks, and the replacement owns a **new**
session-ID namespace and explicitly acknowledges transferred tasks and
untransferred child/lease uncertainty. Human decisions and actual GPU
scheduling remain separate.

## Cowork with Planner checkpoints

Use a one-way version pointer to avoid a circular authority or hash reference:
the **Lead's task descriptions cite the Planner checkpoint ID and exact index
revision/hash**. The Planner's checkpoint record may cite branch IDs and
specific signed branch records as evidence for an `Attempted`/`Effect` pair;
it does not mirror every live child or treat an early branch result as the
whole checkpoint being met. Its authority is the goal/active checkpoint, not
the board's dynamic task states. Neither owner edits the other's artifact.

On every continuation round and before new dispatch, the Lead reads both the
Planner's goal/checkpoint state **and** its `mi-team:work` context/task board,
reconciles them with actual child agents, GPU/node leases and workspace files,
then proceeds. If the Planner advances or revises the checkpoint, the Lead
reviews **all** open tasks against the new target: continue if still in scope
with a recorded rationale, re-scope after permission, or pause/cancel/supersede;
it does not change the old branch's approved inputs or present old evidence as
newly obtained. Meaningful branch outcomes flow back to the Planner so the
checkpoint record and short-term goal can change before the next dependent
experiment.

### Versioned checkpoint rebind acknowledgements

After **every** Planner checkpoint/index revision, Lead enumerates impacted
session IDs and open task/branch IDs from the task board and live children
(not just the currently active teammates). Lead sends each owner the new
goal/checkpoint revision/hash, changed exit criterion and its old branches.
Each impacted owner writes a role-owned `records/roles/<session-id>/checkpoint-acks/<id>-<revision>.md`
with the old/new index hash, exact affected branch list and per-branch
`CONTINUE_UNCHANGED / RESCOPE_PENDING_APPROVAL / PAUSE / CANCEL / SUPERSEDE`
decision, input/lease consequences and explicit `ACK` or `BLOCKED` with reason.
Lead checks the owner's tasks, children and resource state, records the ack
hash in the affected task or its decision record and acknowledges any re-scope
before further *dependent* dispatch. An `inactive` teammate has not
acknowledged; wake it with `send_message` or explicitly record
inaccessible/unknown and stop that dependent branch. Unrelated,
already-authorized branches can continue. Reviewer receives the impacted-owner
ack inventory on `PROPOSED_MET`; a missing relevant ack is `NEEDS_EVIDENCE`,
not an inferred terminal child. Replacing a teammate never silently transfers
its old session's records or resource token.

The board and `mi-team:work` context are maintained by DSH and the
[mi-kernel-team plugin](../../dsh_plugin/README.md); the plugin assigns and
wakes owners and enforces Lead-only task authority and per-task write scopes,
but never edits kernels, runs GPU work, marks a candidate correct
or replaces a human gate. A Markdown record, hash or status message does not
start/stop a subagent, provide a GPU lock, or make child state authoritative
without actual observation.

## Legacy (DSH 0.1.x ledgers)

Under DSH 0.1.x the Lead kept `records/branch-ledger.md` and
`records/branches-state.json`, each delegating role kept
`records/roles/<immutable-session-id>/branch-ledger.md` and
`branches-state.json` with a `planned` row before each launch, children were
one-shot jobs (`jobId`) or continuable sessions (`childSessionId`), and the
optional [continuity guard](../runtime/README.md) sealed and checked those
files. That prototype targeted APIs removed in DSH 0.2.1; earlier runs' ledgers
remain readable as historical evidence.
