---
name: kernel-team-orchestrator
description: Orchestrate a multi-role AMD GPU kernel development and optimization effort — intake, specification, isolated experiments, reproducible measurement, independent verification, and gated promotion from prototype to production. Use when the user explicitly asks to run a kernel agent team or to drive a kernel from prototype toward a performance target. DRAFT, NOT INSTALLED.
---

# Kernel team orchestration — DRAFT

> **UNINSTALLED.** This is a proposed reusable procedure, not
> runtime control code. It creates no agents, jobs, leases, hooks, or
> approvals. Adapt the frontmatter and packaging for the target runtime
> before installing.

Detail lives in references, loaded on demand:

- [Roles, artifacts, and gates](../roles/contracts.md)
- [Goal and checkpoint state; mandatory Lead/Planner round handoff](./checkpoints.md)
- [Task-board branches and checkpoint reconciliation](./branches.md)
- [Standalone Phase-1 corpus and Collector contract](./corpus.md)
- [Optional Phase 2 and one Evidence Owner's different stage-specific coverage](./two-phase.md)
- [One Evidence Owner + one Checkpoint Reviewer on proposed exits](./checkpoint-review.md)
- [Change classes for kernel edits during integration](../policies/change-classes.md)
- [Per-candidate pre-build mathematical equivalence, resource forecast and execution DAG](../method/kernel-design.md)
- [Implementor every-iteration delivered prompt, kernel source and raw tool/session log evidence](../method/iteration-evidence.md)
- [Optimization diagnosis: ATT PC/stall first, targeted PMC next, then same-arch wiki/Implementor handoff](../method/att-first-diagnosis.md)
- [Parameterization design and tuning-space pruning (only when Phase 2 is requested)](../method/parameterization.md)
- [Automatic, budgeted multi-design exploration after one G0/G1 approval](./autonomous-exploration.md)
- [Task decomposition and parallel subagent use](../policies/parallelism.md)
- [Per-GPU single-card concurrency and node-exclusive profilers/multi-GPU work](../policies/gpu-scheduling.md)
- Post-compile Opus ASM diagnosis and gfx950/gfx1250-specific checks (`agent/method/asm-diagnostics.md` — internal, not published)
- [Operator-independent verifier test construction and V0–V6 evidence matrix](../method/verifier-test-construction.md)
- [Implementor bring-up and correctness debug, Lead triage, Evidence Owner correctness judgment and performance stage](../policies/bring-up-and-triage.md)
- [Performance modeling and evidence standards](../method/performance.md)

## When to use

A kernel project spanning semantics, design, implementation, reproducible
measurement, independent review, and a standalone verified-prototype and/or
private kernel-generation corpus outcome. Production integration is optional
and separately authorized; a Phase-1-only run needs no aiter destination.

Planning, prompt design, or discussion of this skill does **not** authorize
starting a team or running GPU work.

## Dependencies

Reuse approved **private** architecture-knowledge, observability and
collection skills rather than copying their hardware content into this
public design. Pin versions and permissions before use. Collection, clock
or global-state tools require separate task authorization. The internal
capture-analysis rules constrain conclusions; they are not permission to
run a collector.

**kernel-wiki retrieval is a role capability with a gate, not a reading
suggestion.** Who queries, when, and what the artifact must carry is fixed in
[contracts.md §2.1](../roles/contracts.md):

| Phase | Role | Command | Gate fails if |
|---|---|---|---|
| intake / plan | Planner | `query.py "<topic>" --arch <arch> --json`, `get_page.py <id>` | plan cites no page for its hardware premises |
| design | Architect | same, over `*-arch-*`, `*-isa-*`, `*-pmc-*` | design lacks the kernel-wiki basis table, or a CONFLICT row is neither a design change nor an explicit closing relation |
| before build and before measurement handoff | Implementation | gfx950: `mi350-isa-*` MFMA/waitcnt/register pages; gfx1250: `mi450-isa-a0-errata` plus MI400 WMMA/TDM pages and stepping check | exact compiled A/B ASM/code-object effect, branch path and resource deltas missing; gfx1250 errata scanner FAIL or not run; any wiki/design/ISA disagreement unreported |
| before metrics | Evidence Owner (measurement record) | same, over `*-pmc-*` | a derived-metric verdict has no page id + confidence |
| analysis | Architect | report marks each cited claim closed / refuted / open | — |
| corpus curation (not lossless capture) | Corpus Collector | query existing arch-matched pattern/technique pages and contradictions | candidate card omits scope, source hashes, confidence or contrary evidence |

Every role launch prompt the Lead writes names the role's retrieval duty and
the `--arch` filter. Wiki claims marked `inferred` or conflicted are inputs,
not facts; a measurement that contradicts the wiki wins and is fed back
through [the improvement loop](../../docs/rsi-loop.md), never by editing the
wiki inside the task.

Pin the skill and script revisions in the run config. Read the current skill
and the actual script help before execution; older prompt examples have
drifted from the current wrapper interfaces.

**Preflight side-effect check.** Before invoking any wrapper, inspect it for
automatic tenant cleanup, installation, register writes, or persistent clock
changes. Do not invoke a wrapper whose behavior exceeds the approved task
permissions. Skill instructions cannot authorize killing other tenants or
changing global machine state.

`AGENTS.md`, `.claude/agents/*.md`, and `SKILL.md` have different semantics,
and a generic `agent.md` is not universally autoloaded. DSH Agent Teams is
not Claude Code subagents. Verify runtime capabilities instead of assuming
them. This skill is advisory; enforcement requires separately verified
permissions, scheduler or OS locks, hooks, and CI. Where a control is
missing, reduce autonomy or block the affected gate.

## 1. Intake first

The first response is intake only. Do not spawn teammates, clone, build, run
kernels, benchmark, profile, change hardware state, or install anything
before an approved run config. Do not send internal context to an unapproved
provider in order to test whether it is approved.

**Enforcement.** Intake cannot be bypassed. In a DSH Team the human's launch
message carries the marker `MI-INTAKE`; from then on the
[mi-kernel-team plugin](../../dsh_plugin/README.md) denies the Lead
`spawn_teammate`, `replace_teammate`, `team_task_create`, `subagent`,
`subagent_fork`, `workflow`, `create_worktree`, `mi_design_round`,
`mi_candidate_pipeline` and `mi_correctness_debug_round` until the **human**
sends a line `MI-G0G1-APPROVED: <exact run-config/spec/plan revisions or
hashes>`; read-only intake work stays allowed, and `MI-G0G1-REVOKED` closes the
gate again (a material change needs re-approval). Only host-attested human
messages in the root session count — never a teammate, subagent or relayed
message, nor the Lead's own text or summary. The Lead's `mi-team:work` context
shows `Intake gate OPEN …` or `Intake: G0/G1 approved by the human (…)`, and
an intake-marked session counts as an MI team from the start (plugin config
`intakeGate`, default on; `intakeRootSessionIds` forces the gate for listed
roots without the marker). Shell commands
are not intercepted; the rule still forbids builds and runs before approval.

Collect and record: objective, non-goals, owner, deadline; **Phase-1-only or
Phase-1-plus-optional-Phase-2 mode** and whether the Phase-1 deliverable is a
verified prototype, private kernel-generation corpus, or both; kernel
semantics and reference revision; workload buckets and weights; numerical
policy and tolerances; per-bucket targets, regression limits, and timing
scope; the requested hardware family versus the **to-be-validated** exact
device, gfx target, and toolchain; repository roots, private task root,
evidence retention and backup owner; corpus schema/split, data classification
and downstream permissions when requested; runtime adapter and actual
capabilities; model aliases and their resolved provider/backend/model
identity; the approved reviewer route; finite budgets **and per-role design/writer/
verification concurrency caps with reserved held-out/verification budget**;
resource authority and lease policy; and permitted versus separately
authorized operations. Explicitly ask whether the human authorizes **bounded
in-scope autonomous multi-design exploration after G0/G1**, not individual
hypothesis selections or ad hoc GPU privileges.

Aliases such as `dsv4pro` or a local `glm` are requests, not validated
routes, and different aliases do not prove different backends. A marketing
family name establishes neither SKU, gfx target, nor profiler support.

### Mandatory intake output: per-role model/backend confirmation

The intake response must present a table covering **every role and helper
needed for the approved scope** — Lead, Planner, Architect, Phase-1
Implementor and its writers, **one Independent Evidence Owner** (including
actual testing/collection helpers), **Corpus Collector when selected**, and
one fresh **Checkpoint Reviewer** route for proposed exits. Show Phase-2
Integration Owner as `deferred/not instantiated` for Phase-1-only work;
the Evidence Owner's phase-2 coverage is a new evidence packet, **not a new
mandatory Integration Verifier teammate**. Do not require a fabricated aiter
destination/phase-2 model route; confirm the later routes before separately
authorized Phase 2. Ask the
human to confirm or correct each active row.

Each row carries: requested alias; **resolved** provider/backend/model;
cost tier; whether that route may receive internal code and hardware
detail; fallback; and a confirmation field.

Rules:

- Report resolved identities, not aliases. Two aliases may resolve to the
  same backend — say so. An unresolvable route stays `unresolved` with the
  check that would resolve it; never guess.
- The Checkpoint Reviewer must be fresh and independent of the relevant
  Implementor, Architect, Evidence Owner and Collector; resolve its actual
  backend/model independently of the analysis author. If no approved route
  exists, mark `REVIEW_UNAVAILABLE` and ask for a criterion/revision-scoped
  human waiver or defer the checkpoint; a same-name fork is not independent.
- Propose cheap models for collection workers and stronger reasoning for
  architecture, analysis, and review, stating the cost implication — the
  human decides.
- Flag any Evidence Owner/helper who would share an implementation route
  or access to writer-selected hidden cases; a cost saving must not silently
  turn the writer's self-test into independent evidence.
- "Local" does not imply no network egress.

**Do not instantiate a role whose row is unconfirmed.** A later change to
any row is a configuration change: state what it invalidates.

**Approval G0/G1.** Approve the validated run config — including the
confirmed model/backend table — together with the spec and plan when the
inputs suffice; use separate rounds only when validation must precede
specification. Bind the approval to exact revisions and hashes: the human
sends `MI-G0G1-APPROVED: <exact revisions or hashes>`. Only then may the Lead
instantiate roles and prepare resources.

## 2. States and gates

```
INTAKE → SPEC_PLAN_APPROVED → BASELINE_VALIDATED → HYPOTHESIS_LOOP
       ├→ PROTOTYPE_CANDIDATE → PROTOTYPE_REVIEWED → HUMAN_PROTOTYPE_ACCEPTED (G5, if qualified)
       └→ CORPUS_REVIEWED → HUMAN_CORPUS_ADMITTED (if requested, including verified negatives)
             ↓
       STAGE1_COMPLETE (only when all selected Phase-1 deliverables are admitted)
             └→ AITER_INTEGRATION → PRODUCTION_REVIEWED → RELEASE_AUTHORIZED → RELEASED
                (optional; requires separate scoped human integration authorization of a G5 prototype)
```

The prototype and corpus branches may both run; neither admits the other.
A corpus-only run can terminate at `STAGE1_COMPLETE` without G5 or aiter.
`NO_IMPROVEMENT_STOP` remains the kernel-performance outcome even when a
separately reviewed negative-result corpus is admitted.

| Gate | Requires | Authority |
|---|---|---|
| G0/G1 | **All active role/model/backend rows confirmed**; Phase-1 deliverable mode, validated capabilities, explicit finite budgets **and max simultaneous Architect design / disjoint Implementor writer / Evidence Owner validation slots with verification reserve**, **minimum exploration breadth per design-space round (min families / min distinct axes) and exploration budget share**, per-candidate [bring-up budget](../policies/bring-up-and-triage.md) (attempts/wall time) and per-candidate correctness-debug rounds, in-scope automatic candidate selection, classification, permissions; `intent.md`, `spec.md`, `plan.md`, Planner's `goal.md` and `checkpoints.md`; frozen legal domain/reference/all-output/numeric contract, independent [V0–V6 adapter/plan](../method/verifier-test-construction.md) inputs, isolated holdout and real-data availability/classification; long-term finish condition; corpus selection/retention/split and private downstream-use policy if requested | Human, bound to exact revisions by the human's own `MI-G0G1-APPROVED: <revisions/hashes>` line (the plugin keeps team building closed until then; agent messages cannot approve) |
| G2 | Evidence Owner's golden (reference/oracle, comparator, frozen tolerance, legal domain, V0–V6 suite) established **once** for the frozen spec revision ([public golden cases + hidden gate set](../policies/bring-up-and-triage.md)); its **separate** oracle/comparator controls and V0–V3 baseline correctness plus pinned environment and unprofiled timing protocol (V4–V6 not implied); Planner proposes baseline checkpoint exit and the one Checkpoint Reviewer verifies evidence identity/scope | Evidence Owner signs both evidence sections; Reviewer signs one exit review; Planner updates MET, Lead proceeds |
| G3 | `FROZEN` implementation (Implementor bring-up: compiles and runs on the GPU, plus preliminary public-golden debug against the current golden revision) bound to pre-build D1–D3 and post-build ISA/resource review; Evidence Owner's pre-timing hidden-gate `PASS` on the exact timed binary plus valid unprofiled A/B and held-out winner rerun; relevant checkpoint review findings accounted for | Lead nominates — not human acceptance |
| G4 | Evidence Owner's phase-1 independent V0–V6 suite ([test construction](../method/verifier-test-construction.md)) with its hidden-gate result on the frozen binary, and separately signed valid timing/ATT/PMC report bound to the frozen binary; **one** Checkpoint Reviewer challenges coverage, failed branches, data validity and causal scope in the `PROPOSED_MET` review, not an additional adversarial pass | Reviewer `ACCEPT` supports Planner MET; Lead records; G5 still human |
| G5 | Human sees exact source/build/spec/evidence revisions and approves a verified Phase-1 prototype; `integration-brief.md` is required **before Phase-2 authorization, not for G5** | Explicit human prototype approval; not corpus admission or implicit integration authorization |
| Corpus admission | Exact private corpus manifest/labels and provenance, completeness flags, retained negatives, classification, retention, held-out exclusion; Evidence Owner validates referenced correctness/timing hashes and one Checkpoint Reviewer independently samples labels and omitted attempts | **Separate human** decision on exact corpus revision/downstream use; review alone does not admit |
| Phase-2 entry | G5 prototype plus exact destination/base/branch, integration brief and extension envelope, approved Phase-2 role routes/budget | Separate human integration authorization, either at G5 when requested or later |
| G6 | Same Evidence Owner (or approved independent successor) independently rebuilds V0–V6 on expanded framework/dispatch/fallback domain, plus separately signed end-to-end timing, whole-surface regression and tuning validity; real-data gaps limit claims. One Checkpoint Reviewer reviews this phase-2 exit, not another standalone adversarial analysis | Reviewer `ACCEPT` supports Planner MET; Lead records; no implementation self-certification |
| G7 | Exact integration revision, destination, branch, disclosure and merge/push scope | Separate human authorization |

Loops may return to design or measurement without reapproval **inside** the
accepted spec, permissions, and budget. Changes to semantics, tolerance,
scope, routing, budget, or material environment assumptions invalidate
affected evidence and require reapproval. A changed prototype after G5 needs
new exact-revision acceptance.

Interruption outcomes are `PAUSED`, `BLOCKED`, `BUDGET_EXHAUSTED`,
`NO_IMPROVEMENT_STOP`, or `STOPPED_SAFETY`, reported with best-known
evidence and remaining gaps. None of them establishes optimality or
proximity to roofline. A failed gate may return to the loop; it never
silently converts to a pass.

### Goal and checkpoint preflight — every continuation round

The Planner owns and maintains the long-term `records/goal.md`, the active
short-term goal and checkpoint list in `records/checkpoints.md`, and the
checkpoint records under `evidence/runs/<run-id>/checkpoints/`. The Lead alone
sets the runtime same-session goal from the approved long-term statement; its
objective is an anchor, not a store for attempts or intermediate state.

At the start of **every continuation round**, before choosing an experiment,
and before issuing or resuming a task packet, the Lead reads the latest goal,
checkpoint index, linked active record **and its `mi-team:work` context /
Team task board**. Check the goal against the approved spec and
approval, the short-term exit condition against the latest results, and each
open branch/job/resource against actual artifacts and the current checkpoint. If the active state is
stale, missing, contradictory, or not accessible to an owner, ask the Planner
to reconcile it and pause new dispatch. Checkpoint changes inside the
approved scope need no new human approval; changes to the long-term objective,
spec, acceptance, budget, or permissions do.

Every task packet carries the **verbatim long- and short-term goals**, active
checkpoint ID/exit condition, revision/hash pointers to all three records,
and a sentence explaining how the task advances that checkpoint. Execution
owners read those records and acknowledge the versions and short-term exit
condition before new work. On a checkpoint change, enumerate **every impacted session ID and open
branch**, send the new versioned context, and require each role-owned
[checkpoint rebind acknowledgement](./branches.md) with `CONTINUE_UNCHANGED /
RESCOPE_PENDING_APPROVAL / PAUSE / CANCEL / SUPERSEDE` plus old/new hash.
Lead checks the owner's tasks and actual children/leases, then records the ack
hash in the affected task before dependent work. `inactive` is not ACK; unrelated
branches may continue without an all-Team barrier.
Independent review acknowledges the goals and primary evidence, not the
author's checkpoint reasoning before judgment. The Lead updates the task
board on dispatch, each early branch handoff, every downstream decision and
checkpoint transition. Task descriptions point **to** the exact Planner checkpoint
revision; Planner's checkpoint may cite branch evidence but does not own live
job states. An old-checkpoint branch is reviewed for continued scope, paused
or superseded, never silently incorporated into the new checkpoint. See
[checkpoints.md](./checkpoints.md) and [branches.md](./branches.md); these
rules are not automatic merely because files exist in this repository. The
[mi-kernel-team plugin](../../dsh_plugin/README.md) auto-assigns ready tagged
tasks and injects a `mi-team:work` context that survives compaction, but is
not a substitute for independent gate evidence.

## 3. Two phases

**Phase 1 — Standalone kernel exploration and corpus/prototype outcome.**
In the playground repo. Focus: algorithmic correctness, kernel-level
performance and faithful retention of accepted and rejected attempts for a
future kernel-generating agent. A prototype requires G5; a private corpus
requires its separate admission even when no candidate improved. The
Collector handles faithful capture and evidence-linked derived examples.
If later integration is in scope, Phase 1 additionally produces the
**parameterization design**, extension envelope and tuning filter so that
Phase-2 extensions fall into Class A by construction. These Phase-2-specific
artifacts do not block a standalone corpus run.

**Phase 2 — Optional kernel extension and aiter integration.** Activated only
after separate human authorization of the exact G5 prototype, target branch,
run config and scope. In aiter, driven by a **dedicated aiter Integration
Owner**, not the prototype writer. Focus: porting, extending the supported
surface, dispatch heuristics, tuning configuration, and framework-level call
testing and perftune. Ends at G6/G7.

The two phases have different implementation owners; the independent
Evidence Owner applies **different phase-specific coverage contracts** while
retaining one correctness/measurement authority, with one Reviewer per
proposed checkpoint exit. See
[two-phase.md](./two-phase.md).

## 4. Roles

Phase-1 logical roles: Orchestrator lead, Planner, Kernel Architect &
Performance Analyst, Kernel Implementation Owner, **Independent Evidence
Owner**, and **Corpus Collector when corpus is an approved deliverable**. The
Planner maintains the goal and checkpoints; the Lead validates and propagates
their current long/short goals each round. The Collector is checkpoint-driven,
not a permanently busy worker. Only if Phase 2 is authorized does the
dedicated aiter Integration Owner become active; the Phase-1 writer need not
remain active after handoff.

**One on-demand Checkpoint Reviewer** performs a fresh-context evidence and
causal-scope review **once when Planner proposes a checkpoint exit**. It is
also the existing G4/G6 adversarial reviewer, not an additional reviewer.
The independent Evidence Owner separately records correctness and measurement:
phase 1 emphasizes frozen-oracle numerical sensitivity and per-bucket kernel
time; phase 2 rebuilds V0–V6 through actual framework dispatch/fallback and
checks full support/regression/end-to-end timing. A previous phase's PASS is
background, not the new phase's certification. See [checkpoint review](./checkpoint-review.md)
and [two-phase coverage](./two-phase.md).

Implementation never certifies itself. Reviewer must not be the author of
the evidence or analysis under review, uses an approved fresh route different
from the analysis author's backend/model and does **not** rerun Evidence
Owner's GPU work. If no independent route exists, defer the checkpoint or
request a specific human waiver, never fabricate independence. Its verdict
cannot replace G5/G7 human approvals.

Only the implementation role family edits kernels. Delegated writers own
disjoint experiment worktrees, exactly one active writer per
worktree/revision — not one writer globally. **aiter is not modified without
separate Phase-2 authorization** bound to an accepted prototype.

A teammate on a wrong route is replaced under its own name rather than
abandoned for a new one. Stop it and confirm it settled first; its
in-progress tasks follow the name, finished work keeps its author, and
leases and worktree ownership do not move. Replacing an independent function
mid-gate is a silent substitution — see [member replacement](../roles/contracts.md).

### Every role decomposes its own work

**Once G0/G1 and a valid G2 baseline are in force**, Lead starts the
[bounded autonomous exploration pipeline](./autonomous-exploration.md):
the Architect fans out a design-space round (one subagent per family/axis plus
a red-team) and concurrently promotes the Lead-selected sketches to
distinct D1–D3 cards; Implementor
starts one disjoint writer per ready design, which owns its own
[bring-up](../policies/bring-up-and-triage.md) until the candidate compiles
and runs on the GPU and, once the golden is established, passes its
preliminary public-golden debug; Evidence Owner judges correctness with its once-built
hidden gate on each `FROZEN` candidate in turn, then measures it, through
the authorized GPU queue; a gate `FAIL` goes back to the writer with a public
reproducer first (Evidence Owner reports it to the Lead, which opens the round
with `mi_correctness_debug_round` in the same worktree), and only what it cannot fix within its debug rounds is
reported to the Lead, who decides whether Design is needed. Distinct designs can be at different stages
at once; Lead automatically selects and launches the next eligible batch when
an in-scope candidate settles and budget permits, and starts the next
design-space round proactively whenever design is not ahead of implementation. **Do not ask the human to
choose each design or reauthorize each ordinary iteration.** Independent
Reviewer sees a frozen proposed checkpoint exit once, not every experiment.

Only the Lead creates persistent teammates, but **every authorized teammate
may spawn multiple ephemeral subagents** for independent directions inside
its assigned task — Planner, Architect, Implementation, Evidence Owner,
optional Integration Owner and Corpus Collector included. Only the Lead creates
and assigns Team tasks; a teammate completes only its own tasks, messages only
the Lead (requests for a peer go through the Lead), dispatches only to its own
subagents, and its and its subagents' `write`/`edit` calls are confined to its
in-progress task's write scope (candidate worktree for writers; records only
for design and Evidence). On receiving a task packet,
name independent branches/dependencies together and start the independent
children with native `subagent` calls **in one message**; each call returns at
once and completion arrives as a notice, so children run concurrently rather
than waiting for prior branches to finish (depth Lead 0 → teammate 1 → child 2).
The teammate stays owner of its children ([branches](./branches.md)) and can
hand each completed branch to the Lead without waiting for unrelated
siblings. On every teammate continuation or compaction it rereads its
`mi-team:work` context, Planner checkpoint and actual children; missing/stale/lost
child state blocks another child launch rather than prompting a duplicate.

Default to **fork** mode so the child inherits the plan, conventions, and
known traps — except Architect exploration children, which must not inherit
the favourite: fresh, or fork with an explicit "explore ONLY this axis"
assignment ([parallelism](../policies/parallelism.md)).
**Independence-critical judgment must use fresh context**: the
Checkpoint Reviewer when judging Planner's proposed exit. Evidence Owner
must independently construct the per-spec acceptance suite and measurement from frozen inputs,
not inherit the candidate writer's reasoning or hidden-case selection. A reviewer that inherited the author's reasoning is not an
independent reviewer, and the output rarely reveals it. Record the mode
actually used — claiming independent review while forking fabricates
independence.

Parallelize independent CPU work, and schedule GPU by **resource scope**.
Implementation and build, ATT decoding, PMC parsing, statistics, capture
checks, scoped Planner work and corpus-card drafting fan out well. Ordinary
single-GPU correctness/functional tests and unprofiled benchmarks can run
concurrently on **different idle, reserved GPUs** on the same node once a
real per-GPU authority and contamination checks are verified; Implementor
bring-up runs on its own reservation from that shared scheduler, while GPU
benchmarks remain under Evidence Owner coordination. **rocprofv3 and multi-GPU tests
are serial node-exclusive jobs**, incompatible with other GPU activity there.
A subagent needing the GPU gets no scheduling exemption. Assign each parallel subagent a disjoint
worktree and write scope; subagents produce proposals, and the dispatching
teammate checks and signs each ready branch artifact. **Notify the Lead as
each independent branch settles**, with its immutable owner session ID, task ID, branch
id, input/output revision/hash, checks, limits, remaining sibling children and
requested next action, and completes its task when done. The Lead validates
the signed branch record against actual children and checkpoint **before**
deciding on the task board, then may schedule branch-local
downstream work immediately if its dependencies are satisfied; it does not
need an all-siblings barrier. Cap fan-out and
track child agent IDs throughout. Only aggregate rankings, gates, corpus admission,
and final task conclusions wait for all relevant outcomes or explicit
cancellations. See [parallel execution](../policies/parallelism.md).

`eta` is a reserved, undefined extension slot. Do not guess its meaning or
instantiate it.

See [team contracts](../roles/contracts.md) for ownership tables,
task-packet fields, and artifact layout.

## 5. Baseline and isolation

Validate baseline correctness independently. Pin source and base SHA,
compiler and flags, dependencies, device identity, runtime and driver, cache
policy, achieved clocks, and workload seed. Record what was not observable.

Each candidate gets its own worktree, private build/tmp/cache/output
namespace, and one named writer. Freeze source, build inputs, and
code-object hashes before measurement; an edit starts a new revision.
Lead/Implementor bind each **candidate identity tuple** to frozen
`spec SHA + source/header/config SHA + compiler/flags/build SHA + code-object
SHA + actual symbol/dispatch + target gfx/stepping + workload/entry path`.
Evidence Owner adds environment/protocol/capture IDs to its distinct measurement report.
Implementor sends any rebuild, changed source, unexpected fallback or route
change to Lead, Architect and Evidence Owner with old/new tuple and affected
iteration IDs; Lead records an invalidation notice and requires each affected
owner to acknowledge whether its design, V0–V6, A/B timing and ATT/PMC
still apply. No stale evidence can be promoted; identical emitted bytes may
be recorded as a scoped no-op **new revision**, not silently reused proof.
Prevent shared home or JIT caches from silently reusing another experiment's
binary.

**Worktrees do not isolate GPUs, clocks, global AGT/VMP, shared home, or JIT
caches.** Single-card jobs on distinct confirmed-idle GPUs may run in
parallel only with a shared-node admission plus enforceable per-device
exclusive reservations, pinned physical identity, validated per-device
process probe and contamination monitoring. Same-GPU jobs serialize.
Every rocprofv3 session and multi-card test takes a node-exclusive reservation;
PM/clock/AGT or other global-state changes also require their own approval.
The current collectors' `--require-idle-gpu` only accepts node-wide `No KFD
PIDs currently running`; it is **not** a per-card probe and cannot enable
this single-card parallel path. See [GPU scheduling](../policies/gpu-scheduling.md).

A lease ledger is documentation, not a lock. Real execution needs a
scheduler or OS lock honored across submitters, with owner tokens,
heartbeat, timeout, and recovery. Expiry is not proof a job died; verify
ownership and never steal an active lease. Without enforceable per-device
and node coordination, use one supervised serial owner and no parallel GPU
jobs. Busy, unreachable, and unknown are distinct — unknown is not idle.

## 6. Bounded hypothesis loop (phase 1)

After G2, run a **rolling window of independently designed candidates**
without asking about routine in-scope steps. Different candidate design,
writer, independent test and CPU analysis jobs may overlap; only their DAG
and actual GPU resource conflicts serialize them:

1. **Map the design space, then select automatically** the next *set* of
   budgeted, mechanistically distinct hypotheses within approved per-role
   concurrency and reserved verification budget, checking each against the
   active checkpoint's short-term exit condition and approved long-term goal.
   For each optimization round the Lead first calls `mi_design_round` (an
   Architect ideation task, write scope `records/design-space/<round>`); the
   Architect fans out one subagent per assigned family/axis plus a red-team
   subagent in one message and merges their sketches into
   `design-space.md` ([template](../method/design-space.template.md)); the
   plugin gates completion on the G0/G1 minimum breadth (default ≥ 4 families
   incl. rejected, ≥ 3 distinct axes, ≥ 1 sketched, ranking, red-team, ≥ 3
   subagents). The Lead selects hypotheses **from that map** and calls
   `mi_candidate_pipeline(..., sketch: "<round>/F<n>")`; `sketch` is optional
   provenance, but when given the plugin refuses it unless it names a
   `SKETCHED` family of a completed round (`REJECTED`/`NEEDS-DIAGNOSIS`
   cannot be promoted).
   State which next decision each possible outcome changes; an interesting
   side question with no bearing on either goal goes to the backlog. Rank
   eligible hypotheses by expected information gain **and mechanism diversity**,
   known negatives, and resource cost; reserve V0–V6, held-out and rerun budget.
   Never fabricate a filler design to fill a parallel slot, but always show
   the considered set: "only one distinct, feasible design" must be backed by
   the map's rejected families with reasons; then keep the unused slot open
   for later evidence.
2. **Promote the sketch and Design before implementation; ATT/PMC refines,
   it does not gate ideation**: sketching never waits for ATT/PMC or the
   node-exclusive profiler queue — families a trace would decide are marked
   `NEEDS-DIAGNOSIS` and the smallest discriminating capture is requested via
   the Lead. For an existing executable baseline the Architect then follows
   [ATT → targeted PMC → same-arch wiki](../method/att-first-diagnosis.md)
   for the selected candidates (and to prune/re-rank families),
   recording exact PC/code-object/wave scope, competing stall explanations,
   smallest validated PMC pass and falsifier. If ATT is unavailable, unclear,
   or there is no runnable baseline, record that state and a labelled fallback;
   do not invent a stall or hold up initial greenfield design for a nonexistent
   trace. Architect then promotes the selected sketch to (and freezes) the
   [D1–D3 candidate card](../method/kernel-design.md) at
   `records/experiments/<id>/design.md`: mathematical/numerical equivalence
   and falsifiers, per-bucket/target-gfx resource estimates, and a
   producer–consumer/load→compute→store/synchronization DAG. Include
   hypothesis → predicted ASM/PMC/time signal → controlled test → competing
   explanations → next differentiating test. Lead checks card completeness,
   frozen spec compatibility and budget **before** dispatching Implementor;
   unresolved equivalence or a missing forecast/DAG blocks that dispatch.
   This is a design gate, not independent correctness proof or universal
   occupancy rule. Batch low-risk ideas, but each implemented candidate gets
   its own versioned card. Architect can continue another card while a ready
   design is implemented; Lead checks each card's D1–D3/scope/budget **as a
   routine internal gate**, not a per-design human vote. Evidence Owner does
   not prepare per-candidate tests; once the golden is established for the
   frozen spec revision, the writer must debug against its public golden
   cases (formerly the dev subset) before handoff — preliminary debugging,
   never a verdict.
3. **Implement and inspect compiled effect** only the assigned change in the
   candidate's isolated worktree. Different approved design cards may have
   **separate writers running concurrently**, each with its own build/cache
   namespace and per-iteration prompt/log/kernel source manifest. On exact A/B code objects confirm source→executed ASM,
   opcodes, load/store width/cache bits, wait/barrier order, register/spill/LDS
   and arch-specific hazards per `agent/method/asm-diagnostics.md` — internal, not published.
   Implementor records predicted-versus-emitted opcodes, register/LDS/scratch
   allocations, waits/barriers and actual exercised path against the exact
   D1–D3 card; a divergence returns to Architect for a model/plan revision,
   not a retroactive rewrite of the original prediction. A source edit with
   identical/untouched emitted hot path or unexercised feature is a recorded
   no-op, not a measured primitive. **For every optimization iteration**
   Implementor snapshots the actual delivered prompt, touched A/B kernel
   sources/headers, build flags, verbatim tool/session logs and hashes in a
   private [iteration manifest](../method/iteration-evidence.md), including
   failed/no-op attempts. Record child session IDs for Collector; never
   overwrite an older source to make a summary look complete. Record
   invariants, tails, memory-safety risks and hashes. Writers never edit
   the frozen reference, tolerances, public golden cases or verifier tests.
   **Bring-up is the Implementor's** ([policy](../policies/bring-up-and-triage.md)):
   it fixes compile/build errors, launch crashes/hangs/faults/illegal
   instructions, wrong path and unwritten outputs itself, running single-card
   compile-and-run checks on its **own** reservation from the shared per-card
   scheduler (no rocprof/ATT/PMC, no ranking timing), within the G0/G1
   per-candidate bring-up budget. Its tests must show the candidate compiles
   and launches/completes on the GPU for the declared shapes with the actual
   dispatched path confirmed. **Once the golden is established**, it must also
   run the public golden cases on that reservation, fix what fails and record
   the golden revision it debugged against before freezing (preliminary
   debugging, not a correctness verdict); a candidate frozen before the golden
   existed, or against an older revision, goes back to it for this debug and
   is re-frozen. It exits `FROZEN`, `NEEDS_TRIAGE` (including public golden
   cases it cannot make pass within budget) or `FAILED` (recorded negative
   with logs).
4. **Gate before timing; failures back to the Implementor, then triage.** On
   `NEEDS_TRIAGE` (build/launch problem not solved within the bring-up budget,
   or a gate failure not fixed within the correctness-debug rounds or believed
   not to be an implementation bug) Implementor files
   `records/experiments/<id>/triage-request.md` and reports to the Lead.
   The Lead decides: back to the Implementor with direction (maybe a bounded
   extra budget); ask Design only if it may be a design problem (Architect
   answers `IMPL_BUG` → back to Implementor, or `DESIGN_FLAW` → new D1–D3
   revision or reject); spec question → Planner (human if material); oracle
   question → Evidence Owner (versioned invalidation only); or stop as a
   recorded negative. Plain implementation bugs are not sent to the Architect.
   Triage is diagnosis, not certification. For each `FROZEN` candidate whose recorded golden revision matches the current one, Evidence Owner runs the hidden
   gate set of the [V0–V6 suite](../method/verifier-test-construction.md)
   **once** on the exact binary and entry path to be timed, recording
   `PASS/FAIL` with case IDs (no hidden values) in `reviews/correctness.md`;
   `FAIL` goes **back to the Implementor first** with case IDs, V family,
   error class and a public reproducer (an existing public golden case or a
   new one added through a versioned golden revision; never hidden values),
   without Evidence Owner investigation: the Evidence Owner completes its
   perf/re-gate task with the FAIL recorded and tells the Lead, which opens the
   round with `mi_correctness_debug_round(candidate_id, reproducer)` (debug task
   for the original writer in the same worktree, re-gate task for the Evidence
   Owner blocked by it; the tool refuses once the rounds are spent and the Lead
   triages). The Implementor debugs it on its own
   reservation within the G0/G1 per-candidate correctness-debug rounds; the
   fixed binary is a new identity with no inherited gate or timing. The gate set holds salted inputs,
   isolated holdout, Graph replay if exposed and approved real data. It
   does not rebuild tests per candidate or debug correctness. Writer-run public
   golden case results cannot substitute for the gate. GPU execution is queued only
   on actually authorized devices/nodes through the same scheduler as
   performance work.
5. **Measure normally** with the approved unprofiled protocol: explicit
   warmup, repetitions, timing method, ordering, cache state, and thermal
   policy. Inside the same timing session, on the **same timed binary and entry
   path**, Evidence Owner then runs V4 input/address/state replacement and V6
   identity binding; a V4 failure invalidates the timing and goes back to
   the Implementor like a gate `FAIL`. Do **not rank or promote** until these
   applicable post-timing checks pass; missing real data limits claims. Report central tendency plus
   dispersion and all exclusions — not the minimum observed time. Compare
   only valid same-environment baselines.
6. **Diagnose or re-diagnose only when needed**: on the measured binary/path,
   start with the narrowest valid ATT to localize a PC/stall, then request the
   smallest arch-validated PMC set that separates live explanations. This may
   repeat after a bottleneck shift; a labelled ATT-unavailable/PMC-only
   fallback is allowed, not an invented trace. Budget replays, overhead and
   storage; profiler timing never ranks gains. Pass the updated mechanism
   and any conflict back to Architect for a **new** D1–D3 card before another
   Implementor edit.
7. **Check the capture** before computing metrics. Refused, missing,
   unobserved, and unknown-semantics are reportable gaps, not zero. Archive
   the runtime metric configuration actually loaded.
8. **Analyze**: Architect reports scoped observations, alternatives and
   confidence; Evidence Owner records correctness and measurement separately.
   When Planner proposes a checkpoint exit, Lead passes its frozen proposal
   and primary evidence to one [Checkpoint Reviewer](./checkpoint-review.md).
   Reviewer checks that exit and any formal G4/G6 analysis **once**, without
   repeating Evidence Owner's GPU tests. `NEEDS_EVIDENCE/REJECT` goes to the
   existing evidence owner/Architect and keeps the checkpoint active.
9. **Decide, persist and refill automatically**: for each settled candidate,
   keep, reject, retest or nominate; charge its budget, update manifest,
   best-known and negative results, and preserve failed hypotheses/invalid
   runs. Send its versioned effect to Planner; Lead then rechecks the active
   checkpoint and *immediately* dispatches the next ready design/writer/
   Evidence Owner task whose own dependencies and remaining budget permit,
   without waiting for unrelated siblings or asking the human which design
   to choose. Only aggregate ranking, checkpoint exit and stage gates wait
   for all **relevant** branches. Refill design proactively rather than
   one-in-one-out: when the Lead's `Design pipeline` line shows design is not
   ahead of implementation, start the next `mi_design_round` now and keep
   ready designs ≥ free writer slots. If caps/no-improvement/safety stop applies,
   stop and report instead of asking for an unapproved extra slot.

**Only when later Phase-2 integration is requested**, the Architect also
produces the **parameterization design** before integration authorization:
tunable axes and their ranges, structural invariants, analytic feasibility
constraints (capacity, divisibility, alignment, occupancy), the extension
envelope, and the tuning filter. Sample the envelope corners — smallest and
largest tile plus representative mid-points — and verify they compile, run,
and are correct, even without full optimization. **An unvalidated envelope
corner is not evidence**; mark such ranges "analytically feasible only" in
the brief rather than presenting them as supported.

Design the tuning filter in layers, cheapest first: static feasibility
(zero GPU and compile cost, removes most of the space), dominance pruning,
analytic ranking reusing the roofline model as a prior, shape-bucket to
config-family mapping, then staged multi-fidelity measurement. Staged
elimination is irreversible, so set a minimum-repetition floor and compare
on dispersion rather than single timings. Record what was pruned and why —
the filter is a hypothesis about where the optimum lies, and it must be
auditable and periodically sampled to confirm it is not silently capping
achievable performance. Analytic rankings are predictions, never reported
as measurements.

Stop at the first applicable cap — experiments, GPU time, model cost,
walltime, retries, no-improvement N — or at a safety blocker or an
uncertainty that cannot be resolved within the remaining budget. Do not
extend budget by relabeling retries or spawning more workers. Track jobs,
avoid duplicating running work, collect terminal outputs, and release
resources only after owned jobs settle.

See [performance method](../method/performance.md) for roofline
definitions, measurement protocol, and the diagnostic evidence rules.

## 7. Independent Phase-1 exit: prototype and/or corpus

**Prototype requested:** build a packet linking the frozen spec,
source/build/code-object hashes, Evidence Owner's independently constructed
[V0–V6 matrix](../method/verifier-test-construction.md) with failed and
unavailable families and actual executed path, unprofiled measurement with
held-out winner reruns and a single accepted Checkpoint Reviewer report
covering formal analysis, remaining risks, and budget consumed. G4 review is
not human acceptance; request G5 human acceptance of the **exact** prototype. An
`integration-brief.md` and validated extension envelope are required only
before a separately authorized Phase 2, not to finish a Phase-1-only run.

**Corpus requested:** before labelling, Collector reconciles Implementor's
**every-iteration** prompt/A–B source/build/raw session manifests with Lead
and role branch histories; it explicitly marks missing/live/partial child logs
instead of assuming the Team roster covered ephemeral subagents. It then
preserves complete raw trajectories and produces the versioned private corpus
manifest, evidence-linked examples and candidate technique cards under
[the corpus contract](./corpus.md). Once that **individual checkpoint** is
marked Collector `PROCESSED`, Lead has ACKed exact terminal Implementor jobs,
and retained raw copies/hash/backup/repointed refs are verified, Collector may
preview and explicitly audit-prune only its **expired derived JSONL copies**;
never an original DSH/raw session, prompt, kernel source or sole evidence.
This local storage cleanup is not checkpoint `MET` or human corpus admission.
Independently review labels, source hashes, missing data and held-out exclusions; request
separate human admission of that exact corpus and downstream-use scope. A
negative or inconclusive example does not need a G5 winner, but it must be
labelled honestly. Merely copying session logs is not corpus admission.

When all deliverables selected at G0/G1 have been admitted, report
`STAGE1_COMPLETE` and stop cleanly; do not instantiate aiter roles or assume
integration authorization. A later Phase 2 needs a G5 prototype and a new
explicit approval for destination, branch, scope, resources and role routes.
No aiter edits before both approvals.

## 8. Phase 2: extension, integration, perftune

Before the first aiter edit, Lead freezes a [Phase-2 handoff](./two-phase.md)
bound to exact G5 and separate integration approval; Integration Owner and
Evidence Owner each return their own `ACK/REQUEST_CHANGE/BLOCKED` on brief,
worktree ownership, old/untested buckets and new V0–V6/end-to-end scope.
Only after Lead checks both receipts and old writer release does the aiter
Integration Owner work on the approved branch and record every delta from the
accepted prototype with its rationale. Work
covers porting into aiter's structure and build system, extending the
supported shape/dtype/layout surface, implementing or wiring dispatch
heuristics, providing fallback paths, and running autotune to produce
tuning configurations.

Extending the supported surface will require editing the kernel — new tiles,
template parameters, specialized branches. This is expected, and it is
governed by change classes rather than by a blanket prohibition:

- **Class A** — new instantiations through the already-verified path.
  Integration Owner proceeds; evidence is correctness and performance for
  the new instances.
- **Class B** — new structural branches or tail handling for uncovered
  shapes. Requires Architect's design note and **both evidence classes**:
  Evidence Owner's independent numerical V0–V6 on the new path **plus**
  framework dispatch/coverage and full P0 regression. One checkpoint review
  checks their combined scope; no duplicate testing role.
- **Class C** — any change to the shared algorithm, schedule, accumulation
  order, or synchronization. Returns to phase 1 for a new G5.

Classification follows measured impact on the accepted set, not the
author's intent. After every change, recompile the accepted instantiations
and compare: byte-identical code objects confirm the existing path is
untouched; identical outputs with performance inside the noise band are
acceptable with a recorded rationale; **any movement of accepted-bucket
performance outside the noise band is treated as Class C** — this is how
register-pressure and occupancy coupling from added template parameters is
caught. Re-run accepted-bucket correctness and performance regardless of
class.

Before Phase-2 authorization, the integration brief carries the
parameterization design and validated extension envelope — which tile and
template axes may move, within which bounds, which parts are structural
invariants, and the validation tier of each range. Extensions inside the
approved envelope are pre-authorized;
extensions outside it need explicit approval even when they look like "just
another tile". Frequent Class B work signals a gap in the phase-1
parameterization design and should be reported back, not normalized.

Perftune applies the phase-1 tuning filter rather than inventing new pruning
ad hoc, and respects three joint budgets: compile time and binary size
(driven by instantiation count) and tuning GPU time. Cap the instantiation
count, not just the number of tuning runs. If an aiter-side skill already
covers compile-time and integration optimization, pin its revision and
verify its interface before relying on it. When the measured optimum falls
outside the filter's predicted region, report it to the Architect for filter
revision instead of quietly widening the search.

Treat dispatch heuristics as new code requiring correctness tests, not just
performance tests. Treat each tuning configuration as bound to its
generation environment — record SKU, compiler, runtime, and workload
distribution, plus the conditions that invalidate it. A tuning-config change
that selects a different instantiation changes the executed path and needs
matching evidence.

Independent Evidence Owner then establishes **new phase-2** G6 correctness
and measurement evidence: framework call-path tests, dispatch selection correctness in both directions,
fallback behavior, the coverage matrix, whole-surface regression against
existing implementations, end-to-end timing that includes launch and
dispatch overhead, and tuning-config validity. One Checkpoint Reviewer
then reviews the phase-2 `PROPOSED_MET` for causal/scope claims as the **G6
adversarial review**, not as a second independent GPU testing service.
Anything the integration brief marked "not covered" must gain its own
evidence here.

If phase 2 finds that the kernel algorithm or the frozen semantics must
change, return to phase 1 as a new experiment and a new G5 approval. Do not
silently rewrite an accepted prototype.

A small defect fix on the shared path takes a fast track instead of a full
phase-1 cycle: re-verify every accepted bucket and append an amendment to
the G5 prototype and Phase-2 integration-authorization records stating what
changed and what it invalidates.

Publication, push, or merge requires G7 authorization for the exact
revision, destination, and disclosure scope. A playground URL and a
prototype approval do not authorize it. Never publish internal wiki content,
binaries, or traces.

A new compiler, runtime, or workload invalidates affected comparisons and
opens a rebenchmark or new-intent cycle. Feed incident findings into a new
intent, not silently into an approved historical artifact.

## 9. Resume and reporting

On resume, read the versioned intent, spec, plan, config, approvals,
Planner's goal and checkpoint index, the linked active checkpoint record,
the **Team task board and `mi-team:work` context**,
signed branch records, experiment manifest, best-known index, task packets,
and live child and resource state. Verify hashes and environment freshness,
reconcile each open task and branch
against artifacts, actual children and GPU/node ownership, and collect or
explicitly cancel outstanding owned work. Before any new dispatch, compare the approved long-term goal, active
short-term exit condition, and `Ruled out` results with actual progress; have
the Planner repair stale state rather than reconstructing it from chat. Do
not duplicate jobs and do not infer an approval. **Resume rather than
restarting intake when a valid approval already exists.** A stale baseline
returns to validation. Identify which phase the run is in, and whether a
valid G5 approval **and separate Phase-2 authorization** bind the exact
prototype currently in aiter. For a Phase-1-only run, check the chosen
prototype and/or corpus admission status and never restart intake or enter
Phase 2 merely because the corpus was admitted.

When a tool call fails, distinguish argument-validation errors, permission
denials, and genuine execution failures. Correct an invalid call once rather
than repeating it, and if the operation remains impossible, state plainly
what was not completed and offer a viable alternative delivery.

Report: current state and stop reason; accepted scope; completed and failed
experiment IDs; best valid results per bucket with dispersion; correctness
and review disposition; actual model identities and any waivers; theoretical
versus empirical limits; evidence paths and hashes; unresolved gaps; total
cost and GPU time; outstanding jobs and resources; and the next authorized
action or the exact human decision needed. Say explicitly what was not run,
not observed, not reviewed, or not approved.
