# Kernel candidate Design handoff — BLANK TEMPLATE

> Duplicate into approved private `records/experiments/<id>/design.md`. Read the pinned repository's `agent/method/kernel-design.md` before filling; a relative link in this template would break after copying it into a separate task root. Blank entries are **not** evidence, and these placeholders do not authorize a GPU run. Do not put hidden verifier inputs or raw captures in the design.

- Experiment / candidate / parent A arm and exact source/hash:
- Owner (Architect), version/hash and approved checkpoint/long- and short-term goal:
- Frozen spec/reference/tolerance/ABI revision + approval:
- Target operator/semantic variant; bucket × dtype × gfx × stepping and legal-input support/fallback:
- Hypothesis, expected effect, *predeclared* ASM/PMC/latency changes and competing explanations:
- Arch-specific wiki basis `page ID | confidence | exact used fact | conflict/open status`:
- Optimization diagnosis if a runnable baseline exists: [pinned baseline unprofiled result → ATT raw hash + PC/wave/dispatch/visibility limits → competing stall explanations → smallest architecture-validated PMC/pass/units/window + falsifier → same-arch wiki evidence → proposed one-lever edit]; see pinned `agent/method/att-first-diagnosis.md`:
- ATT status: `observed / unavailable / uninterpretable / no-local-stall / wrong-path / not-yet-observable` and **reason**; if absent, what alternative diagnostic does and does not support:
- PMC status and competing explanations: `corroborated / redirected / inconclusive / not-collected` with capture hash, same-pass constraints and no invented selectors:

## D1. Mathematical and numerical equivalence

| Reference operation / semantic constraint | Proposed transformation | Required legal-domain premise | Equivalence tier: bitwise / exact-arithmetic / tolerance-scoped | Numeric/rounding/NaN/alias/state consequences | Justification and counterexample input for independent verifier | Status: justified / test-only / unresolved |
|---|---|---|---|---|---|---|
| | | | | | | |

- Inputs and outputs not yet covered by the argument:
- Does the transform change spec semantics, effective supported domain or approximation policy? If yes, stop and request Planner/human revision rather than silently proceeding:

## D2. Per-bucket and target-architecture resource forecast

| Bucket × gfx/stepping | Useful ops + redundant/tail ops | Logical HBM/L2/LDS bytes + reuse assumptions | WG/wave shape and underfill | Predicted VGPR/AGPR/SGPR, LDS, scratch/spill and occupancy limiter | Compute/traffic/dependency/launch model | Sources, confidence and uncertainty | Post-build values to inspect |
|---|---|---|---|---|---|---|---|
| | | | | | | | |

- Static rejection/resizing condition and its evidence (no fabricated constant):
- What is unknown until code-object/ISA emission, and which check will resolve it:
- What changes invalidate this estimate (compiler, target, shape, source, tile, extra live buffer):

## D3. Dataflow and synchronization DAG

`load → layout / scale / transform → compute → reduce / epilogue → store`

| Stage / data and owning wave/WG | Producer / input address and layout | Consumer / output and write extent | Live range and buffer generation | Completion and visibility requirement | Wait/barrier/order and arch-specific hazard | Tail/fallback path | Failure probe / expected ASM signal |
|---|---|---|---|---|---|---|---|
| | | | | | | | |

- Pipeline stages/depth, overlap window, buffer retirement before reuse:
- Cross-wave/workgroup coordination and any result that a static check cannot prove:
- Expected executed symbol and route (including when fallback must run):

## Hand-off and post-build reconciliation

- Pre-build status: `READY` only if D1–D3 complete, the ATT→PMC diagnosis or explicit not-yet-observable/fallback state is recorded, and no unjustified semantic change remains; otherwise `BLOCKED` with owner and closure test:
- Lead completeness/scope/budget check (not a correctness certification), date and exact design revision:
- Implementor post-build: actual source/header/flags `.s`/disassembly/code-object SHA and invoked symbol:
- Predicted ↔ actual instruction/resource/wait/barrier/spill table, with exceptions, independent check needed and Architect re-evaluation:
- Implementor bring-up exit (`FROZEN` = compiles and runs on the GPU and, once the golden is established, public golden cases debugged to pass / `NEEDS_TRIAGE` / `FAILED`), preliminary public-golden debug result and golden revision debugged against, or N/A if no golden yet (required once established; not a verdict), gate `FAIL` debug rounds used and any triage-request with Lead decision (and Architect answer if the Lead consulted Design) ([bring-up-and-triage](../policies/bring-up-and-triage.md)):
- Independent Evidence Owner hidden-gate correctness report (suite revision; falsifier covered or suite-revision reference) and **separate** unprofiled measurement report, hashes and rejected assumptions:
- One Checkpoint Reviewer verdict on the frozen exit proposal; Planner checkpoint update and Lead task decision; new card revision if a structural change is needed:
