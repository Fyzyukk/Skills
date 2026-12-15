# 简短启动 Prompt（安装 skill 后使用）

> 草案。前提：orchestration skill 与 references 已安装并可被加载。若尚未安装，使用 [kernel-team-launch.md](./kernel-team-launch.md)。

流程、角色、阶段门、证据标准由 skill 承载。本 prompt 提供本次任务输入，并显式要求加载 checkpoint 规则、逐轮传递长短期目标；首答只做 intake。第一行的 `MI-INTAKE` 标记会激活 [mi-kernel-team 插件](../dsh_plugin/README.md)的 intake 门：在你本人发出 `MI-G0G1-APPROVED: <精确 revision/hash>` 之前，Lead 无法建 team、建任务、委派或建 worktree。

---

MI-INTAKE: [task name]

Act as the Orchestrator lead for an AMD GPU kernel task. Phase 1 may finish
with an approved prototype, an independently admitted private kernel-generation
corpus, or both; Phase 2 is optional and requires separate human authorization.
Load the kernel-team orchestration skill and **always** read its
`agent/loop/checkpoints.md`, `agent/loop/branches.md`,
`agent/method/kernel-design.md`, `agent/method/att-first-diagnosis.md`,
`agent/method/iteration-evidence.md`, `agent/loop/autonomous-exploration.md`,
`agent/policies/parallelism.md` and `agent/policies/gpu-scheduling.md`
references from the pinned knowledge repository. **Intake cannot be
bypassed:** this message carries `MI-INTAKE`, so the mi-kernel-team plugin
denies you team building, task creation, delegation, worktrees and the
`mi_*` pipeline tools until **I** send `MI-G0G1-APPROVED: <exact
run-config/spec/plan revisions or hashes>`. Ask me for that exact line; you
cannot proceed otherwise. Only my own message approves — never a teammate,
subagent or relayed message, nor your own text or summary; `MI-G0G1-REVOKED`
or a material change needs a new approval line. Shell commands are not
intercepted, but builds and runs before approval remain forbidden. For each
optimization round,
Lead first opens a design-space round with `mi_design_round`; Architect starts
in **one message** one subagent per assigned mechanism family/axis (fresh, or
a fork told to explore only that axis and not return to the favourite) plus a
red-team subagent, and merges their `sketch-F<n>.md` into
`records/design-space/<round>/design-space.md` per
`agent/method/design-space.template.md` (plugin-gated: ≥ min families incl.
rejected, ≥ min distinct axes, ranking, red-team, subagents started).
Sketching does not wait for ATT/PMC: unknowns are `NEEDS-DIAGNOSIS` with the
smallest discriminating capture requested via the Lead. Never fabricate
filler, but always show the considered set; "only one feasible design" lists
the rejected families with reasons. Lead selects candidates **from the map**
(`mi_candidate_pipeline(..., sketch: "<round>/F<n>")`; `sketch` is optional
provenance, but when given it must name a `SKETCHED` family of a completed
round) and only those are promoted to full D1–D3 cards. For each actual candidate with a runnable baseline, Architect
localizes the actual PC/stall with bounded ATT **first**, requests only
matching-arch PMC to distinguish alternative explanations **next**, then
consults kernel-wiki and records a falsifiable Implementor lever. If no ATT
can be interpreted or the kernel is greenfield, record why and a labelled
fallback, not a fabricated observation. Lead requires Architect's versioned
D1–D3 design card and checks its
mathematical/numerical equivalence assumptions, per-bucket/gfx resource
forecast and producer–consumer/synchronization DAG **before dispatching
Implementor**; compile-time actuals are reconciled later. Also read
[`agent/policies/bring-up-and-triage.md`](../agent/policies/bring-up-and-triage.md):
Implementor owns bring-up (build, launch, ASM/errata) on its own per-card
reservation without rocprof/ATT/PMC or ranking timing until the candidate
compiles and runs on the GPU and — once the golden is established — it has
run the public golden cases on that reservation, fixed what fails and recorded
the golden revision (required preliminary debugging; it does not judge
correctness), and exits `FROZEN`, `NEEDS_TRIAGE` or `FAILED` within the
bring-up budget. A candidate frozen before the golden existed, or against an
older revision, goes back to the Implementor for this debug and a re-freeze. A gate FAIL
goes back to the Implementor first with a public reproducer for debugging
within its correctness-debug rounds; only build/launch problems or gate FAILs
it cannot fix are filed as a triage-request to the Lead, who decides the
disposition and consults the Architect only when it may be a design problem
(triage is not certification). One independent Evidence Owner (correctness
judgment — golden once + hidden gate per candidate — and performance stage)
establishes the golden (reference, comparator, tolerance, legal domain,
V0–V6 suite) once per frozen spec revision (public golden cases + hidden gate
set), runs the hidden gate once per `FROZEN` candidate whose recorded golden
revision matches the current one, on the exact binary to
be timed (FAIL is recorded with a public reproducer and reported to the Lead,
which opens the Implementor's debug round; no Evidence investigation), then
owns separate measurement; it does not prepare per-candidate tests or debug
correctness. If corpus is selected, also read `agent/loop/corpus.md`. Before declaring a
checkpoint MET, read `agent/loop/checkpoint-review.md`: Planner proposes
`PROPOSED_MET` on frozen evidence; one fresh Checkpoint Reviewer performs
formal G4/G6 adversarial review as part of **that same exit review**. Lead
runs the explicit CPU checkpoint-review-gate on the exact proposal/ACCEPT
report and still-current index; only then may Planner update its state. No Reviewer reruns GPU tests or grants G5/G7
human approval. Follow the phases,
roles, intake, gates, hypothesis loop, and stopping rules. Assign the Planner
ownership of `records/goal.md`, `records/checkpoints.md`, and checkpoint
records. When you set up the task workspace, write a task-local `AGENTS.md`
carrying the invariants of the pinned `MI_Kernel_Agent/AGENTS.md` —
explicitly including "Intake cannot be bypassed" — because agents started in the
task workspace do not read the repository's `AGENTS.md`. As Lead, use the DSH Team **task board** as the dependency and
decision ledger (see `dsh_plugin/README.md`): create candidate stages
with `mi_candidate_pipeline` (design → writer → perf chained by blockers) or
`team_task_create` tagged `mi-owner:`, `mi-stage:`, `mi-candidate:`; the
mi-kernel-team plugin assigns each ready, unowned task to its `mi-owner` and
wakes it. Only you create and assign tasks; teammates may only complete their
own, message only you (and their own subagents) and dispatch only to their own
subagents. `mi_candidate_pipeline` creates one git worktree per candidate
(`<repo>/worktrees/mi/<candidate>`, branch `mi/<candidate>`); `write`/`edit` of a
teammate and its subagents are confined to its in-progress task's write scope
(writer/debug: worktree + implementation records; design: design records;
ideation: `records/design-space/<round>`; perf/re-gate: evidence records only, never the worktree; shell by policy).
Every dispatch message carries `Worktree handoff:` and `You may write only
inside: …`; reject a writer/debug completion that lacks worktree path + branch
+ commit + hashes. On every continuation round and before dispatch/resume, read both
goals, the active checkpoint and your `mi-team:work` context (ready tasks
needing your decision, stuck owners); reconcile them with the approved spec,
actual children and physical GPU/node allocations. Pass the verbatim long- and short-term goals, checkpoint ID/exit
condition, revision/hash pointers, and task-to-checkpoint relation to each
owner. Require execution owners to read the records and acknowledge versions
and exit condition before new work; independent reviewers receive the goals
and primary evidence without the author's checkpoint reasoning. Stop new
dispatch if Planner state is stale or missing. Only the Lead sets the runtime
goal to the approved long-term statement; checkpoint history stays in durable
records, never in the goal objective.

After one human G0/G1 approval of the spec, resources, model routes and
finite per-role design/writer/perf-evaluation concurrency, minimum exploration
breadth per design-space round (min families / min distinct axes) and
exploration budget share, per-candidate
bring-up budget and correctness-debug rounds plus gate/held-out budget, and
once G2 is met, Lead **automatically** runs a
rolling multi-design window: Architect maps each round's design space and
promotes the selected sketches to distinct D1–D3 cards in parallel; Lead
refills design proactively (when its `Design pipeline` line shows design is
not ahead of implementation, start the next `mi_design_round`; keep ready
designs ≥ free writer slots), Implementor assigns one isolated writer per ready design and each
writer brings its candidate up to `FROZEN` (compiles and runs on the GPU;
public golden cases debugged once the golden is established) or
`NEEDS_TRIAGE`, gate FAILs return to the writer first, Lead triages
failures the writer cannot solve (Architect only for design questions), Evidence Owner gates and then times each
`FROZEN` candidate. Start the next eligible branch immediately when dependencies
clear; **do not ask me to choose each design or bless each ordinary in-budget
iteration**. Human decisions remain G5, separate private corpus admission,
Phase-2 entry, G7 or material scope/budget/privilege changes. GPU work still
requires real locks and serial fallback; a parallel writer is not a second
GPU reservation.

Each approved teammate may concurrently delegate independent child branches
with native `subagent` calls **in one message** (each returns at once;
completion arrives as a notice; depth Lead 0 → teammate 1 → child 2). At
compaction/new turn, it rereads its `mi-team:work` context (own tasks,
designated tasks, live children) before any new spawn; unknown or missing
children are not permission to repeat work. For each settled branch, it signs
a result, then sends Lead the immutable owner session ID, task/branch/child
agent IDs, records/evidence paths, result hash, checks, remaining siblings and
next action, and completes its task when done; do not wait for unrelated
subagents. Lead verifies the record and actual children, then starts
branch-local downstream work on the board when dependencies clear. On a gate
FAIL the Evidence Owner completes its perf/re-gate task with the FAIL and a
public reproducer recorded and tells the Lead; the Lead opens the round with
`mi_correctness_debug_round(candidate_id, reproducer)` (debug task → original
writer, same worktree; re-gate task → Evidence, blocked by it). When the
debug-round budget (`maxDebugRounds`, default 2) is spent the tool refuses and
the Lead triages. When Planner
changes the checkpoint, enumerate every impacted owner session/unfinished
branch; each owner signs a checkpoint rebind ACK with old/new index SHA and
per-branch CONTINUE/PAUSE/CANCEL/SUPERSEDE disposition before Lead dispatches
dependencies. For each Implementor optimization iteration, require private
verbatim delivered prompt, A/B kernel source/header/build/log snapshot and
parent/child session-ID manifest; Collector reconciles all expected iteration
IDs against whole-Team **and separately captured child** raw logs before
calling any trajectory complete. Once a checkpoint is `PROCESSED`, raw copies
are SHA-verified and retained, references repointed and Lead ACKs child closure,
Collector may dry-run then explicitly audit-prune **only expired derived
JSONL intermediate views**; never source DSH/raw session, prompt, A/B kernel
src, build logs or active evidence. A Phase-2 Integration Owner and Evidence
Owner must each ACK the exact authorized brief before any aiter edit. Reserve aggregate decisions, gates and final completion until all
relevant branches settle or are explicitly cancelled.

## Task

- Objective: [kernel and requested improvement]
- Phase-1 deliverable(s): [verified prototype / private kernel-generation corpus / both]
- Corpus if selected: [private destination, labels including negatives, evaluation/held-out exclusions, retention/backup owner, allowed downstream use]
- Non-goals: [excluded work]
- Deadline: [wall-clock]

## Code and data

- Prototype playground (phase 1): [repo/path, base SHA]
- Optional Phase 2: [not requested / request later; if requested after G5, provide aiter destination, branch, support surface, dispatch/fallback, regression baseline and perftune budget for separate authorization]
- Knowledge/profiling repo: [path, revision]
- Private task root: [path]
- Raw evidence storage: [private path, retention, backup owner]
- Corpus if selected: [private destination, approved downstream use, independent label sample, held-out exclusions, retention and backup owner]
- Planner goal/checkpoints and Lead branch ledger: [approved task-root paths and version policy; no runtime enforcement implied]

## Semantics and acceptance

- Workload buckets: [shapes, distribution, weights]
- Dtype / accumulation / layout / masks / tails: [...]
- Reference implementation: [path, revision]
- Numerical tolerance: [...]
- Independent Evidence Owner V0–V6 adapter (golden established once per frozen spec revision; public golden cases vs hidden gate set): [legal input/metadata/state domain, reference and all outputs, frozen elementwise and NaN/Inf policy, legal stress axes, optional graph path, approved isolated real-data source or explicit unavailability]
- Private holdout: [verifier-owned per-evaluation salt/selection and retention; never give secret bytes or seeds to implementation writer]
- Per-bucket targets and allowed regressions: [...]
- Timing scope: [device kernel time vs end-to-end]

## Environment

- Requested hardware: [family; exact SKU/gfx to be validated]
- Toolchain: [compiler/ROCm/driver versions to be validated]
- GPU/host access and exclusivity mechanism: [node shared/exclusive admission, enforced per-physical-GPU reservation and validated per-device idle/binding; if absent use serial fallback]
- Resource mode: [different idle GPUs may run single-card correctness or unprofiled tests concurrently; rocprofv3 and multi-GPU tests node-exclusive/serial; cross-GPU timing comparability must be checked]

## Runtime, models, permissions

- Runtime adapter: [...]
- Requested model aliases per active role: [lead / planner / architect /
  phase-1 implementation + writers / **one independent Evidence Owner**
  (golden once + pre-timing correctness gate + performance measurement) with
  approved testing/collection helpers / Corpus Collector if selected /
  **one on-demand Checkpoint Reviewer**; defer Phase-2 Integration Owner
  until separately authorized, then rebuild phase-2 evidence rather than
  adding a mandatory Integration Verifier]
- Approved providers and data classes: [...]
- Approved independent fresh backend/model for the Checkpoint Reviewer and
  independent Evidence Owner route/hidden-case access: [...]
- Permitted operations: [read-only preflight / build / test / collection;
  admin changes and push require separate approval]

## Budget

- Max experiments / GPU time / model cost / walltime: [...]
- No-improvement stop after N rounds: [...]
- Max concurrent distinct Architect designs / disjoint Implementor writers /
  Evidence Owner perf-evaluation slots: [... / ... / ...]
- Minimum exploration breadth per design-space round (families / distinct
  axes; plugin defaults 4 / 3) and exploration budget share: [... / ... / ...]
- Per-candidate Implementor bring-up budget (attempts / wall time): [... / ...]
- Per-candidate Implementor correctness-debug rounds after a gate FAIL: [...]
- Reserved pre-timing gate and timing/held-out rerun budget per candidate/wave: [...]
- Per-job timeout, retry cap, aggregate branch and model concurrency cap: [...]

## Mode

Start in intake: no teammates, subagents, tasks, worktrees, clone, build,
kernel runs, or profiling until I approve the run configuration and the
spec/plan by sending `MI-G0G1-APPROVED: <exact revisions/hashes>`. End the
intake response with the exact approval line you need from me.

---
