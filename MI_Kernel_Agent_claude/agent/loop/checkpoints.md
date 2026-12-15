# Checkpoints and the run goal

How a long task keeps its direction, and how a round that starts cold finds
out what has already been tried.

## The mechanism this compensates for

A same-session goal re-injects exactly three things at the start of every
continuation round:

```
Objective: <the objective string>
Round: <n>/<max>
Continue working toward the objective in this same session. Treat the current
workspace, tool results, and durable session state as authoritative; inspect
them instead of assuming earlier narration is still current.
```

**The goal is an anchor, not a memory.** It restates the destination every
round, which is what stops the direction drifting. It carries no record of
what was attempted or what happened, so a round that starts after compaction
knows where it is going and nothing about where it has been.

That gap is why long runs re-try an approach that already failed, or abandon
one that was working. The round prompt names the fix itself: durable state is
authoritative, narration is not. Checkpoint records are that durable state.

Capacity is not the constraint. The round limit defaults to **256** and is
raisable by editing the goal; hitting it blocks with `round-limit` rather than
failing, and raising the cap re-arms the same goal. The objective string has
no length limit — but it is the anchor, edited rarely and read every round.
Do not accumulate state in it.

## The Planner owns the goal and checkpoint state

Before the loop starts, the Planner creates two versioned, private task
records; the Lead checks them against the approved spec before dispatch:

- `records/goal.md` holds **one long-term goal statement**: a single sentence
  naming a checkable finish condition, such as a bucket target met with
  correctness evidence, not "make the kernel faster". It cites the exact
  `records/spec.md` revision/hash; at G0/G1 the human approval separately
  binds both the spec and goal revisions, avoiding a self-referential approval
  hash. The Planner maintains this statement; only the Lead submits it to the
  runtime's same-session goal. A material change to its outcome, scope, or
  acceptance requires human approval and invalidation of affected downstream
  evidence, not a quiet goal edit.
- `records/checkpoints.md` is the **current checkpoint index**. It quotes the
  long-term goal and its `records/goal.md` revision/hash, lists checkable
  checkpoints and their status, names exactly one active checkpoint while work
  remains (or a terminal stop reason), and states a one-sentence **short-term
  goal** with a checkable exit condition for that active checkpoint. It links
  the active checkpoint's current record and its revision/hash, identifies the
  next discriminating action and remaining budget, and records why the active
  checkpoint changed. It does not copy each live task/branch status from the
  Team task board or its changing revision. The short-term goal must say how reaching it advances the approved
  long-term goal; an interesting side question is not a goal. Lead/Planner
  ownership and the one-way revision reference are in [branches.md](./branches.md).

A checkpoint is a state the run can be in that is independently meaningful —
a baseline established, a hypothesis falsified, a candidate passing
correctness — not a task someone performs. A checkpoint that cannot be true
or false is a step, not a checkpoint. Checkpoints are ordered but not a
schedule. Reaching them out of order, skipping one, or adding one revises
`records/checkpoints.md` with a reason and evidence; it does not rewrite the
approved long-term goal.

The Planner updates the index and relevant checkpoint records whenever a
result changes the next decision. **Before** marking an exit criterion met,
Planner freezes a **separate immutable** `PROPOSED_MET` proposal at
`records/reviews/checkpoints/<id>/proposals/<proposal-id>.md` citing the
*current* active checkpoint/index hash and asks Lead to obtain one
[Checkpoint Reviewer](./checkpoint-review.md) verdict. The current record
and index remain `active` while review or missing evidence is pending; a
proposal cannot alter its own input hash. If a relevant input or index hash
changes before the verdict, freeze a new proposal and disregard the old one;
unrelated branch-local work may continue. Only after Reviewer `ACCEPT` of the
exact still-current proposal **and Lead's successful explicit
[checkpoint-review-gate CPU preflight](../runtime/checkpoint-review-gate.mjs)**
does Planner update the checkpoint record/index to `MET`,
citing proposal/review hashes. `ACCEPT` does not grant G5/G7 human approval. `REVIEW_UNAVAILABLE` keeps the
checkpoint active; a scoped human waiver can approve an alternate fresh
independent review **route**, not substitute for that review's `ACCEPT` or
relax missing correctness/measurement evidence. This review applies to exit transitions, **not** every intermediate edit. During
intake the Lead may explicitly act in the Planner function to draft these
records before a Planner exists, with that authorship recorded; it cannot
self-issue the human approval. After role handoff, the Lead owns priorities
and task packets, but does not silently rewrite the Planner's goal or
checkpoint state. If the Planner is unavailable or the records disagree with
the approved spec or actual work, pause new dispatch and reconcile them
rather than guessing from chat.

## The record

One record per checkpoint, created when it becomes active and updated as
experiments finish, at
`evidence/runs/<run-id>/checkpoints/<checkpoint-id>.md`. The first active
record exists before the first task packet; unknown outcomes are explicitly
`not yet attempted`, not invented successes or failures. Preserve versions
when a record changes rather than overwriting accepted history. For a legacy
run whose record lacks the goals, add a new superseding snapshot with the
current approved goal and its evidence links; do not backdate or rewrite what
the historical record claimed.

| Field | Holds |
|---|---|
| Checkpoint | Which one and whether active, `MET` with proposal/review hashes, abandoned, or revised; `PROPOSED_MET` lives in a separate immutable review proposal while the checkpoint stays active |
| Long-term goal | Exact approved goal statement and `records/goal.md` revision/hash |
| Short-term goal | This checkpoint's current checkable target and exit condition; reconcile any change with the index |
| Attempted | Each approach tried, as a claim that can be checked |
| Effect | What each attempt produced — the number, the failure, the contradiction |
| Ruled out | What this checkpoint establishes is **not** worth retrying, and why |
| Evidence | Revisions/hashes of independent Evidence Owner correctness and measurement records, actual code object/path and task-board/branch-record status; not a summary standing in for them |
| Checkpoint review | Frozen `PROPOSED_MET` hash, independent Reviewer verdict/report hash, missing/falsifying cases; only `ACCEPT` supports `MET` on the same bytes |
| Next | The single most informative next action, and what would change it |

**The `Ruled out` field is the one that prevents the loop.** A record that
only says what succeeded lets a later round re-derive a dead end at full
cost. An attempt that failed is a result, and it is cheaper to write down
than to repeat.

**`Attempted` and `Effect` stay paired.** An attempt without its effect is
narration; an effect without its attempt cannot be acted on.

## Signalling on a checkpoint

Reaching a checkpoint is the natural boundary for anything that wants a
consistent slice of the run. In a corpus run, the Collector receives the
checkpoint ID, uses [`skills/session-collect`](../../skills/session-collect/SKILL.md)
to preserve the whole team's raw logs, and separately derives corpus samples
from frozen evidence under [the corpus contract](./corpus.md). The signal
carries the checkpoint ID and nothing else; the Collector reads the records
and the raw manifest itself, and never re-emits model-paraphrased logs as raw
trajectories. If no corpus is requested, capturing logs remains optional.

## Every-round handoff: Lead makes both goals visible

At the **start of every continuation round**, and again **before dispatching
or resuming work**, the Lead reads the current `records/goal.md`,
`records/checkpoints.md`, the linked active checkpoint record **and its
`mi-team:work` context / Team task board**. The Lead checks their revisions and hashes, the
short-term exit condition, all open task dependencies, and the `Ruled out`
findings against the approved spec, actual workspace, children, and leases. A checkpoint marked met is a claim about the past, not proof that its
artifacts still exist. Do not rely on the goal reinjection or older chat to
supply the short-term state.

The Lead's next task packet includes **both goal sentences verbatim**, the
active checkpoint ID and exit condition, the goal/index/record paths with
revisions and hashes, and the precise relation between this task and the
short-term goal. Each execution owner reads the cited records and returns
an acknowledgement naming the goal/index/active-record revisions and the
short-term exit condition before starting new work; a path alone is not
evidence of loading them. When the Planner revises the active checkpoint,
the Lead checks all open tasks against the new checkpoint and
sends the versioned handoff to already-running owners before assigning them
new work; an owner proceeding on an obsolete checkpoint must pause and
acknowledge the new scope. Lead marks any stale or superseded task on the
board; Planner cites only evidence that actually advances the new target. Checkpoint Reviewer receives the approved goal/exit criterion and primary
frozen correctness/measurement/branch evidence before the authors' analysis;
its single versioned review supports or rejects Planner's `PROPOSED_MET`.
It must not derive authority from the author's checkpoint reasoning, replace
Evidence Owner's raw verdicts or approve a human gate. The proposal and
review pointers remain for provenance after judgment.

If the checkpoint state is missing, stale, contradictory, or inaccessible to
a required owner, the Lead stops **new** task dispatch and asks the Planner
to reconcile it; the Lead does not improvise a replacement short-term goal.
The Lead, not the Planner, owns the runtime goal tool and ensures its objective
matches the approved long-term statement. The [mi-kernel-team plugin](../../dsh_plugin/README.md)
injects a `mi-team:work` context that survives compaction, but does not reread
or check the Planner files for the Lead. These document rules
alone are advisory: writing them here does not inject or enforce anything in
a running role.

## Where this stops

Checkpoint records describe **one run**. Evidence that the agent itself
should change — a skill that lost a counter, a policy that fired too late —
belongs in [the improvement loop](../../docs/rsi-loop.md), because a record
that ends with the run cannot improve anything after it.
