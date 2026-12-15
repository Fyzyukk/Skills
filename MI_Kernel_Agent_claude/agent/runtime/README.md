# MI Kernel continuity guard — opt-in runtime prototype (LEGACY, DSH 0.1.x)

> **Legacy since DSH 0.2.1 (2026-10-19).** `dsh-plugin.mjs`,
> `continuity-state.mjs`, `role-continuity.mjs`, `seal.mjs`,
> `observe-children.mjs`, `auto-dispatch.mjs` and `cordis.patch.example.yml`
> target APIs removed in 0.2.1 (`subagents.startContinuable`, `toolFilter`,
> jobs-backed subagents) and must not be mounted. Use the
> [mi-kernel-team plugin](../../dsh_plugin/README.md) with the native Team task
> board instead. Still current here: [`exploration-planner.mjs`](exploration-planner.mjs)
> (pure candidate-readiness policy) and
> [`checkpoint-review-gate.mjs`](checkpoint-review-gate.mjs) (offline review
> receipt check). The text below is kept as history of the 0.1.x design.

**DSH core code does not need to change.** DSH already exposes
`agent/pre-step` (model context/reject) and `tools/pre-execute` (tool deny).
`dsh-plugin.mjs` is a separate project-local Cordis plugin using those seams.
It is **not installed in the current Web session**. The example
[`cordis.patch.example.yml`](cordis.patch.example.yml) must be adapted for an
approved, dedicated profile; a patch file sitting here does not enable it.
The prototype checks both the Lead's global projection and each scoped
teammate's role ledger with [`role-continuity.mjs`](role-continuity.mjs).
It now distinguishes one-shot `jobId` from DSH continuable `childSessionId`
using the parent's **durable direct-child catalog** (including inactive
sessions), not `ctx.jobs.list()` for continuable children. An **opt-in**
`autoDispatch: true` composition calls [the adapter](auto-dispatch.mjs) on
a teammate model step; an approved Lead candidate board and the two planned
ledgers are prerequisites. Lead can wake an inactive ready owner by a durable
Team message. Its CPU fake-Team tests are **not** live Web/Team integration
proof.
Do not start a replacement Web server just to test this plugin.

## Scope of its guarantee

After G0/G1, before mounting the plugin, the Lead must have a *private* task
root with its approved `records/goal.md`, Planner `records/checkpoints.md`,
active `evidence/runs/<run-id>/checkpoints/<id>.md`, Lead
`records/branch-ledger.md`, `records/branches-state.json` and a separate human
approval file. The Lead sets the same-session runtime goal to the exact
approved objective and runs `seal.mjs init`; only then mount the plugin with
absolute `taskRoot` and exact `sessionWorkspace`. The plugin acts only on an
Agent Teams **Lead** in that workspace. It requires the DSH Agent Teams,
local jobs, and goal services. If any is absent, its `inject` dependencies
prevent mounting instead of silently claiming enforcement.

`records/branches-state.json` is the Lead-owned machine projection of the
branch ledger, for example:

```json
{
  "format": 1,
  "branches": [
    {
      "id": "A",
      "status": "running",
      "checkpointId": "C1",
      "checkpointIndexSha256": "<actual SHA-256 of records/checkpoints.md>",
      "dependencies": [],
      "ownerSessionId": "<teammate session id>",
      "jobId": "<background job id>",
      "record": { "path": "records/branches/A.md" }
    }
  ]
}
```

Use a private task root; neither the manifest nor internal evidence belongs
in a public remote. Initial example commands (run from this repo, supplying
**real approved paths** rather than the placeholders):

```text
node agent/runtime/seal.mjs init --task-root "<TASK_ROOT>" --run-id "<run-id>" --checkpoint-id C1 --checkpoint-record evidence/runs/<run-id>/checkpoints/C1.md --approval records/approvals/<approval-id>.md --objective "<approved goal sentence>"
node agent/runtime/seal.mjs refresh --task-root "<TASK_ROOT>"
```

The seal atomically writes `records/continuity.json`, pins the exact file
hashes, and never silently drops a previously tracked branch. Refresh after
any legitimate Planner checkpoint or Lead ledger/branch transition **before
new dispatch**. Open branches must explicitly reference the current checkpoint
hash; a changed checkpoint never silently re-scopes old work. A one-shot `executionMode: "job"` active branch needs a real matching Task
in `ctx.jobs`; a continuable `executionMode: "continuable"` branch instead
names `childSessionId` and must be found in its exact parent's DSH catalog.
Its `inactive` turn status is **not** success or a missing child. A missing
job/child, untracked child, stale hash, changed goal without a
different human approval, missing file, or inconsistent branch projection
fails closed. Versioned `goal.md`/checkpoint/ledger bytes are the durable
source; a compaction-generated summary is not.

On each Lead model step the plugin reads and validates the sealed files and
live jobs. It re-injects a bounded recovery reminder after a compaction or a
new turn. A Lead `ready-for-downstream` or terminal branch using the new
`<owner-session-id>/<local-id>` identity must pin the role ledger path/SHA in
its `roleLedger` field, and the role ledger must mention the branch ID; the
Lead seal becomes stale if that role ledger changes without a matching
refresh. Legacy branch IDs without a role binding remain readable as history,
not proof that they satisfied the new role-ledger contract. Before each Lead tool execution it rechecks again, so a stale file
or a just-finished job cannot authorize another dispatch. When invalid it
enters **repair-only mode**: reads, job/Team observation, reconciliation messages to **existing
Team roster targets (Planner and actual branch owners)**, edits of the Lead's
existing ledger/machine projection, and an exact
foreground `seal.mjs refresh` command are allowed; new subagents, teammates,
GPU jobs and promotion tools are denied. The Lead must ask for human help if
reconciliation is impossible. Other teammates are not blocked by the Lead's
recovery guard; they still own and settle their existing children.

## Role-owned ledger and compaction handoff

At role activation, give each approved teammate a **unique session-ID** (not
its reusable name) and a private `records/roles/<session-id>/branch-ledger.md`
plus `branches-state.json`, initially empty. The role owns both files and
updates them before/after each child dispatch and at every child outcome. The
machine projection example (replace every placeholder with an actual SHA-256):

```json
{
  "format": 1,
  "ownerSessionId": "teammate-1",
  "revision": 1,
  "checkpointIndexSha256": "<64-lowercase-hex SHA-256 of records/checkpoints.md>",
  "ledgerSha256": "<64-lowercase-hex SHA-256 of own branch-ledger.md>",
  "branches": []
}
```

Branch IDs are `<immutable-session-id>/<local-id>`, unique across the run.
For each machine row the human ledger contains its **current**
`<branch-id> <status>` pair (other notes may follow); a branch ID in an old
history paragraph alone is not a sufficient current-status record.
Before creating children, declare a `planned` row in the **role** projection
with the active Planner checkpoint ID/hash, local dependency IDs and budget,
then mirror the planned/running job in the Lead's global projection and seal
it. A new child immediately makes either missing registry stale: record its
**actual returned `childSessionId` for continuable mode, or `jobId` for a
one-shot Task**, in both projections, update the role ledger/SHA and refresh
the Lead seal before *further* dispatch. Never copy a continuable ID into
`jobId`: DSH has no Task for it. Each settlement adds a
signed `records/branches/<branch-id>.md` with SHA and a role-ledger revision;
Lead checks the reported row/job against its global state before granting
branch-local downstream work. Never discard ready or terminal role rows.
Teammate replacement gets a new session-ID directory; the prior directory
remains evidence, with transferred work and resource ownership explicitly
reconciled. Cross-role dependencies belong in the Lead DAG; local
`dependencies` list only branches from that role's projection.

The plugin reads the role projection and ledger anew on **each teammate model
step**, re-injects open child IDs/jobs after compaction, and checks again before
`subagent`, `subagent_fork` or a background `pwsh` dispatch. The teammate
`workflow` tool is refused in this prototype because it can fan out more
children than predeclared role rows; use individually registered branches
until an adapter can map every child. A missing/changed ledger, stale checkpoint, unknown/live-untracked owned job or
Lead/role running-branch mismatch denies **new child dispatch**. A planned
row is mandatory even when the projection is otherwise valid. The optional
hook permits **only one child dispatch per role-ledger revision** to avoid
reusing the same planned row twice in one turn; after a failed launch, version
its failure/actual job state and reconcile Lead's ledger before retry. This
in-memory guard still is **not transactional across agent replacement, plugin
restart or process crash**: actual registry and two ledgers remain authoritative. Ordinary reads,
repairs, messaging Lead and settlement of existing work remain possible; a
role alert is *not* permission to kill or restart a child. Lead retains its
broader repair-only guard. The plugin cannot prove a DSH job survived a host
crash, protect uninstrumented subprocesses, guarantee teammate response, or
safely promote work without Lead and independent review. The role projection
is verified by hash but is **not separately signed by an independent human**;
its owner could edit both files. GPU reservations are still separate.

## Optional teammate automatic CPU delegation — explicit G0/G1 opt-in

The [autonomous adapter](auto-dispatch.mjs) is now callable from this plugin
when a dedicated approved profile sets `autoDispatch: true` (off by default)
and `maxAutoChildrenPerStep` (default 2, hard cap 8). Before any model child,
Lead's approved `records/approvals/<id>.md` includes the exact line
`Autonomous CPU delegation: APPROVED run=<run-id>` (one G0/G1 approval for
the whole run; later Planner checkpoint revisions do not need a new human
answer, but each board must bind the current checkpoint SHA). In this mode
manual `subagent`/`subagent_fork` calls by teammates are denied so every
child goes through the board and both ledgers. Lead owns a
`records/auto-exploration.json` format-1 board with `approved`, `scopeValid`,
`baselineValidated`, matching `approvalSha256`, checkpoint ID/index SHA,
`slots` (`design/writer/evidence`), reserved verification budget, distinct
candidate states and `tasks[]`. The global ledger pins the exact board SHA
on `auto-exploration-board-sha256: <64-hex-SHA>`. For each approved CPU task,
Lead and the named teammate first record `<owner-session-id>/<local-id>` as
`planned`, `executionMode: "continuable"`, matching checkpoint/dependencies,
and a pinned private `records/task-packets/<id>.md` prompt; a writer task also
lists its distinct `worktrees/<candidate-id>` in `writeScopes`. Tasks can be
`REQUEST_ARCHITECT_IDEAS`, `START_DESIGN`, `START_WRITER`,
`START_GOLDEN_DEBUG` (candidate frozen before the current golden) or
`START_CORRECTNESS_DEBUG` (Implementor's preliminary debug after a gate FAIL),
nothing else. When the board's `golden` is established, the writer prompt
requires preliminary debug against the public golden cases before handoff. `LEAD_TRIAGE` is a Lead decision (back to Implementor, ask Design,
Planner/Evidence question or stop; see
[bring-up-and-triage](../policies/bring-up-and-triage.md)) and is never
dispatched as a child. Evidence Owner's
`REQUEST_PERF_EVALUATION` (hidden gate + timing) is never dispatched here; it
goes to the real GPU scheduler. An optional `bringUpGpu: { authorized, wrapper }`
on the board tells writers which per-card reservation wrapper to use for
their own functional runs.

When Lead's model step sees an **inactive** authorized task owner, it sends a
durable wake message once per board SHA in this plugin instance. A teammate
model step uses the DSH `spawn` **continuable** provider to launch one
predeclared child, records its returned `childSessionId` in both role/Lead
ledgers and refreshes the seal, then repeats for the next ready task; the
first child keeps running while the second starts. CPU fake-Team tests verify
two concurrent registered children. Design children get
read/grep/glob/write/edit and messaging tools only. **Writer children also get
`pwsh`**, because they must make the candidate compile and run on the GPU,
and later debug gate failures against the public golden cases.
That shell is **not** path- or GPU-sandboxed by this adapter: the prompt names
the approved per-card wrapper and forbids profilers and global state, but
nothing here enforces it. The adapter checks task `writeScopes` do not
overlap; paths remain **advisory**. Use only approved worktrees, one named
writer per worktree, and a real per-card scheduler before enabling
`bringUpGpu.authorized`.

A fsynced per-branch `records/launch-intents/<owner>/<local>.json` binds the
prompt SHA, checkpoint and unique `MI:<branch-id>` DSH label. If the runtime
stops after admitting a child but before recording it, the next teammate
step finds **that exact child** in the durable direct-child catalog and
repairs planned ledgers rather than spawning an equivalent job. Missing,
ambiguous or conflicting child identities fail closed for manual Lead repair.
Likewise a start failure leaves its intent: first prove the child absent
before recording a failed attempt or asking for an in-budget retry. This is
not a multi-file transaction; partial ledger write/crash and role replacement
need explicit reconciliation.

**Not deployed in the existing Web GUI**: the example profile patch is not
an active task profile, and no approved private task root/G0/G1 exists for
this session. Enabling it in a dedicated profile and live-testing real DSH
Agent Teams, model route/data permissions, GPU isolation and child settlement
requires its own authorized run. `planExploration` suggests which stage to
start; the adapter executes only predeclared design/writer children.

## CPU-only autonomous exploration readiness policy — NOT an installed runner

[`exploration-planner.mjs`](exploration-planner.mjs) exposes `planExploration(state)`
for an approved checkpoint's multi-design candidate board. It returns
`START_DESIGN`, `START_WRITER` (handoff bar: compiles and runs on the GPU;
plus preliminary debug against the public golden cases once the golden is
established), `START_GOLDEN_DEBUG` (frozen candidate whose
`goldenDebugRevision` is not the current golden revision: back to the
Implementor before Evidence may see it),
`START_CORRECTNESS_DEBUG` (Evidence `gate_fail` with debug rounds left: back
to the Implementor), `LEAD_TRIAGE` (writer `needs_triage`, or `gate_fail`
after `budget.correctnessDebugRounds` are spent; the Lead decides whether
Design is needed) and `REQUEST_PERF_EVALUATION` (hidden gate then timing,
`FROZEN` only, golden established) **requests**, or a fail-closed status
(`WAIT_GOLDEN` while frozen candidates wait for the golden). It requires
design/writer/triage/evidence slot limits (triage defaults to the design cap),
a reserved gate+timing budget, a debug-round budget, a frozen D1–D3 SHA/Lead
internal gate and unique writer worktrees; perf requests need an exact frozen
binary/actual path and a different Evidence Owner identity. A missing
per-device lock returns **at most one `SERIAL_QUEUE_ONLY` GPU request**, not
permission to run it. Its [CPU readiness tests](exploration-planner.test.mjs) cover distinct
designs, no Evidence work before `FROZEN` or before the golden exists, gate
FAIL back to the Implementor until debug rounds are spent and only then to the
Lead, no per-candidate human selection, early perf
evaluation while another writer runs and budget/identity failures. The
[fake-DSH adapter tests](auto-dispatch.test.mjs) actually launch/register
two continuable children, wake an inactive teammate once per board SHA,
reject a tampered board and recover a uniquely labelled child after a crash.
These are not a live-model throughput or GPU claim. In **opt-in** `autoDispatch: true` mode the adapter now does register and
launch predeclared CPU children and observe DSH continuable sessions; the
Lead/teammate must still prepare approved board/planned branches and sign
results. The plugin does **not** choose a new kernel hypothesis on its own,
enforce per-child file paths, execute a GPU test, guarantee a model's useful
output or replace human/Reviewer gates. Its behavior has fake-Team CPU tests
only, not live Web/Agent Teams validation. The project task loop is DRAFT,
not deployed multi-agent automation. See [rolling pipeline](../loop/autonomous-exploration.md).

## Explicit pre-MET checkpoint review check (separate opt-in helper)

`node agent/runtime/checkpoint-review-gate.mjs <absolute-private-task-root> records/reviews/checkpoints/<id>/<review-id>.json` validates the **current active Planner index SHA** against the Reviewer-owned machine receipt, byte hashes of an immutable `PROPOSED_MET` Markdown proposal and one Markdown Reviewer report, and exact `ACCEPT`/Reviewer/proposal canonical header lines. The JSON receipt has `format: 1`, `checkpointId`, `indexSha256`, `verdict: "ACCEPT"`, `reviewerSessionId`, `authorSessionIds` (must exclude Reviewer), and `{path,sha256}` pairs for `proposal` and `report`. The proposal carries `Checkpoint: <id>`, `Status: PROPOSED_MET`, `Current index SHA256: <hash>`; the report carries `Checkpoint: <id>`, `Verdict: ACCEPT`, `Reviewer: <session-id>`, `Proposal SHA256: <hash>`. The Lead runs this while the index is still active and passes its receipt hash to Planner, who alone writes MET. A changed index/proposal/report, `REVIEW_UNAVAILABLE`, self-review or missing file fails closed.

**This is an explicit CPU-only command, NOT automatically called by `dsh-plugin.mjs` or `seal.mjs`.** Until an approved adapter wires it into actual Planner state writes, process documents and this tool cannot prevent a human/agent from bypassing it. It does not authenticate Reviewer or human signatures, accept missing correctness, run GPU tests, or supply G5/G7/corpus approval. See [checkpoint contract](../loop/checkpoint-review.md).

## What it does NOT prove

- **Not yet deployed or tested against a live DSH Web process.** Tests use a
  fake Cordis context and forced compaction event. Enabling the opt-in plugin
  in a dedicated profile, validating its exact DSH APIs and a real
  compaction/recovery run remain prerequisites before saying production
  continuity is guaranteed.
- This is an integrity and fail-closed preflight, **not a transactional job
  launcher, independent evaluator, GPU scheduler, or source of human approval**.
  The explicit `seal` command cannot prove a job is alive; the plugin checks
  DSH's live job registry. After a host crash, jobs missing from that registry
  remain `unknown` until a human or separate authoritative process reconciles
  them. Do not relabel `inactive` as completed or start a duplicate.
- A valid hash attests that a file did not change since sealing; it does not
  prove that the author interpreted a performance counter correctly or that
  the human approval is genuine. Preserve approvals and evidence separately.
  A compromised owner able to alter both a file and its seal remains outside
  this threat model. Files require the task's approved retention and backups.
- The plugin targets **only** Team members in the configured workspace, not
  arbitrary subagents or other Web sessions. It re-injects teammate ledger
  state and blocks new child dispatch when invalid, but does not replace their
  versioned task packets, grant permissions, or certify each role's result.

Run the zero-GPU, zero-model regression suite directly (Node's `--test`
subprocess transport can be unavailable under confined Windows hosts):

```text
node agent/runtime/continuity.test.mjs
```
