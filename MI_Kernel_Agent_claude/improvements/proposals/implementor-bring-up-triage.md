# Proposal: Implementor compile+GPU-run handoff, golden-based debug, Lead triage — DRAFT

**Status: PROPOSED / NOT INSTALLED / NOT INDEPENDENTLY EVALUATED.** Follow the
[improvement loop](../../docs/rsi-loop.md) before claiming admission.

> 2026-10-19: the role split is unchanged, but its runtime moved to DSH 0.2.1.
> References below to `auto-dispatch.mjs` and Lead/role ledgers are legacy;
> stages are now Team tasks (`mi-stage: writer|debug|regate|perf`) dispatched
> by the [mi-kernel-team plugin](../../dsh_plugin/README.md), see
> [team-plugin-dsh021](team-plugin-dsh021.md).

## Motivating evidence

The user observed that the kernel agent loop spent too much time debugging
functionality *between* teammates: compile errors, launch failures and wrong
results were passed from the Implementor to the Evidence Owner, Architect or
Lead and back. User direction, verbatim intent: the Implementor must take a
candidate from implementation to a program that runs normally before handing
it to other teammates; if it cannot solve a problem it reports to the Lead,
who decides overall whether Design needs to be involved; the Evidence Owner
only does profiling and testing in the performance-optimization stage.
Refined direction (second round): the Implementor's tests must guarantee the
candidate compiles and runs on the GPU; correctness is judged by the Evidence
Owner or the Reviewer; once the golden is established, the Implementor does
preliminary debugging of correctness failures, and reports to the Lead what
it cannot fix.

No run-level timing breakdown (hours spent per role on functional debug) was
collected for this proposal. **This is the main evidence gap**: the claimed
time saving is the user's observation, not a measured quantity. The
evaluation below must measure it.

## Change

Authoritative text: [bring-up-and-triage](../../agent/policies/bring-up-and-triage.md).

1. The Evidence Owner establishes the **golden** (reference/oracle, comparator,
   tolerance, V0–V6 suite) **once per frozen spec revision**: public golden
   cases and a hidden gate set.
2. Handoff bar: the Implementor's tests show the candidate **compiles and runs
   on the GPU** (own single-card reservation). **Once it has the golden**, it
   must also finish preliminary debug against the public golden cases before
   handoff (third-round user direction). A candidate frozen before the golden
   goes back for golden debug when the golden arrives. It does not judge
   correctness.
   It exits `FROZEN`, `NEEDS_TRIAGE` (reported to the Lead) or `FAILED`,
   within a per-candidate bring-up budget set at G0/G1.
3. Correctness is judged by the Evidence Owner (hidden gate once on the exact
   binary to be timed) or the Checkpoint Reviewer (at checkpoint exits).
4. A gate FAIL goes **back to the Implementor** with case IDs, V family, error
   class and a public reproducer, for preliminary debug within a G0/G1
   per-candidate correctness-debug round budget. Only what it cannot fix is
   reported to the Lead, who decides: back to Implementor, ask Design, spec
   question, golden question, or stop.

Code: [`exploration-planner.mjs`](../../agent/runtime/exploration-planner.mjs)
replaces per-candidate test preparation with `START_CORRECTNESS_DEBUG` (gate
FAIL, rounds left), `LEAD_TRIAGE` (a Lead decision, not a dispatched child)
and `REQUEST_PERF_EVALUATION` (gate then timing, `FROZEN` only, golden
established; otherwise `WAIT_GOLDEN`). [`auto-dispatch.mjs`](../../agent/runtime/auto-dispatch.mjs)
gives writer children a shell for build and bring-up, and names an approved
per-card wrapper from the board's `bringUpGpu` field. **The shell is not path-
or GPU-sandboxed by the adapter.**

## Tension with repository invariants, and how it is resolved

`AGENTS.md`: "Implementation does not certify itself. Acceptance evidence
comes from something that did not author the change." The user chose to keep
this with a **single** independent point: the Evidence Owner's pre-timing
hidden gate on the exact timed binary. The Implementor never issues a
correctness verdict; its handoff evidence is compile + GPU run only.
The Implementor's preliminary golden debug is required once the golden exists,
but it is debugging, not acceptance. Gate FAILs come back with a public
reproducer, and the Evidence Owner strengthens the public cases whenever a
candidate passes them but fails the gate. Before the golden exists, handoff is
compile + run only; those candidates return for golden debug later, which the
evaluation must count as extra round trips.

Risk introduced: Implementor GPU access during bring-up. Without a verified
per-card lock, all GPU work stays serial under one scheduler; rocprof/ATT/PMC
remain node-exclusive and Evidence-owned.

## Frozen evaluation before admission

1. Offline cases [E197–E213](../../evaluation/cases/kernel-team.md) plus the
   revised E07, E77, E78, E161 and E188–E193.
2. `node agent/runtime/exploration-planner.test.mjs` and
   `node agent/runtime/auto-dispatch.test.mjs` (CPU-only; they do not launch
   real agents or GPU work).
3. A live A/B on an approved, dedicated profile, against a frozen pre-change
   revision: per-candidate wall time from D1–D3 to `FROZEN`, number of
   cross-teammate messages about functional failures, public-golden debug
   time, gate FAIL rate after public-golden pass and correctness-debug rounds
   per candidate, candidates sent back for golden debug, how many reached the Lead and how
   many of those reached the Architect, invalid promotions. Claim a saving only
   from these numbers.

An independent party that did not author these edits must evaluate before an
admission entry in `improvements/ledger.md`.
