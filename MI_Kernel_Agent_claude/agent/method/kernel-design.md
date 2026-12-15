# Per-candidate kernel Design contract — DRAFT

This is an **Architect → Lead → Implementor pre-build handoff**, for every
Phase-1 kernel candidate (and any Phase-2 change introducing a new algorithmic
or structural path). It is not a proof engine, a resource scheduler, a compiler
modification, or a guarantee of performance. Copy the [blank design card](<kernel-design.template.md>) into the approved private `records/experiments/<id>/design.md`; never edit the frozen spec/reference to fit a design. A corpus-only task with no candidate implementation does not need to invent one. Existing Opus code may be the unchanged A arm; only design an actual missing semantic variant or a controlled edit.

## D1 — Mathematics, semantics and numerical equivalence

Start with the Planner's **approved** mathematical operation and entire legal
input/output domain, including shape, dtype, scales, strides, layouts, alias,
mask, state/history, special values and observable side effects. Give a
stepwise mapping from the reference to the proposed algorithm, with the exact
preconditions of every reassociation, factorization, fusion, tiling, splitting,
short-cut, approximate function or reduction. For each changed step record:

- The property preserved: `bitwise-identical`, `mathematically equivalent
  over exact arithmetic`, or `within the approved numerical tolerance`. These
  are **not interchangeable**. A real-number algebraic identity does not
  imply equal floating-point results, order of rounding, atomic ordering or
  reproducibility. If the spec requires a fixed rounding/NaN/Inf/signed-zero
  rule, carry it explicitly through the transformation.
- Domain proof obligations and counterexamples: when a constant, ignored
  contribution, guard, early exit, history truncation or fixed-layout shortcut
  is legal for **all** claimed inputs; if not, narrow the *approved* domain or
  keep the exact fallback. Distributional typicality is not an identity.
- Independent falsifier: an input or metamorphic property that distinguishes
  the proposed algorithm from the reference if an assumption is wrong. Give
  it to the Evidence Owner, who decides whether the frozen V0–V6 suite already
  covers it or needs a versioned suite revision
  ([built once per spec revision](../policies/bring-up-and-triage.md)); do not
  choose the hidden gate's values or treat public-golden-case runs as an equivalence proof.

Mark each claim `justified-with-assumptions`, `test-only`, or `unresolved`.
Unresolved equivalence is a **design blocker** for an algorithmic change:
obtain a stronger argument or explicit human approval of a *new* spec, never
quietly weaken acceptance. A design following the reference without an
algorithm change still records the identity mapping and numerical choices.

## D2 — Architecture- and workload-scoped resource forecast

For **each relevant bucket × target gfx/stepping**, estimate the necessary
work and resource footprint before implementation. State assumptions,
formulas, units and evidence for each value; ranges and `unknown` are better
than invented exact allocations. Separate workload-derived quantities from
compiler/hardware allocations:

| Forecast | Minimum information |
|---|---|
| Computation | Useful operations by dtype/accumulation, arithmetic intensity at each modeled memory level, expected matrix/vector mix and redundant work from split/tail/padding. `FLOP` and `IOP` accounting must not be interchanged. |
| Data traffic | Logical bytes per tensor/tile, reuse and writeback, scratch/reducer traffic, best-case versus plausible HBM/L2/LDS bytes; physical cache transactions are predictions until measured. |
| Parallel shape | Blocks/WGs, waves per WG, waves per target device/partition, tile count, tails, and expected underfill/oversubscription. |
| Storage and occupancy | Source/layout-dependent VGPR, AGPR **if applicable**, SGPR and LDS per WG, pipeline depth × live buffers, scratch/spill risk, wave/barrier slots and occupancy limiter candidates. A source-level estimate is not a code-object allocation. |
| Timing envelope | Compute/traffic lower-bound assumptions, launch and dependency-chain costs, critical-path overlap opportunities and additional synchronization; do not sum overlapping lower bounds or call a microbenchmark a proven bound. |

Use only the target architecture's pinned kernel-wiki/ISA and state confidence
or source conflict; **gfx950 wave64/MFMA and gfx1250 wave32/WMMA/TDM must not
share register, occupancy, wait or PMC constants by substitution**. Name
reject/resize thresholds but do not install universal resource rules. Flag
what cannot be estimated without emitted ISA. Each candidate gets a
predicted-vs-observed table filled by Implementor **after** compilation:
actual symbol/code-object, instructions, VGPR/AGPR/SGPR, LDS, scratch/spills,
wait/barriers and per-path differences. Rebuilds invalidate the old table;
a mismatch forces Architect to revise the model before claiming a bottleneck.

## D3 — Executable dataflow and synchronization plan

Describe a **dependency DAG**, not just a list of instructions. For each
stage/tile/wave state: owner, inputs, outputs, layout/address, producer,
consumer, memory location, live range, and completion/visibility event. At
minimum trace:

`load → layout/scale/transform → compute → reduction/epilogue → store`

Include alternate dispatch/fallback, partial/tail and multiple-block paths
when legal. Annotate prefetch/compute overlap, double buffers, bounded stages,
where old data is retired before buffer reuse, cross-wave/workgroup hazards,
producer completion versus arrival/barrier semantics, wait counters and
memory ordering. A barrier **alone** is not proof of memory completion;
arch-specific dependencies and errata require their own checks. Specify what
would be emitted and actually exercised and a minimal *negative control*
showing that the effect/synchronization check could fail. Readers must be
able to identify the hot path, required output writes and a differentiating
runtime test without guessing from source names.

## Evidence-driven redesign after a runnable baseline exists

For optimization, fill the [ATT-first diagnosis](<att-first-diagnosis.md>) row
*before* prescribing a code change: exact executed PC/path and sampled stall
scope → competing explanations → narrow, arch-validated PMC → matching wiki
premises → predeclared D1/D2/D3 transformation and falsifier. Reference its
capture/code-object hashes in this candidate card. A greenfield kernel with
no runnable baseline marks ATT/PMC `not-yet-observable` and may design from
spec and resource estimates, but cannot claim a measured bottleneck. An
unavailable trace uses an explicitly labelled alternative diagnostic, not a
fabricated ATT signal. **ATT and PMC are diagnostic inputs; the prior D1–D3
card remains the pre-implementation handoff and unprofiled timing determines
performance.**

## Design-space round and sketch tier

Design has two tiers. **Divergent screening first:** for an optimization
round the Lead opens a design-space round (`mi_design_round`), and the
Architect fans out one subagent per assigned mechanism family/axis plus one
red-team subagent; each writes a cheap **sketch** (mechanism, D2-lite
forecast per bucket × gfx, expected effect range, prerequisites/risks, kill
criterion, ATT/PMC promote/kill signal, rough cost). The Architect merges
them into `records/design-space/<round>/design-space.md` using the
[design-space template](<design-space.template.md>): every **considered**
family is listed as `SKETCHED`, `REJECTED` (with the reason) or
`NEEDS-DIAGNOSIS`, followed by a ranking and the red-team challenge. The
plugin refuses to complete the round below the minimum breadth (default ≥ 4
families, ≥ 3 distinct axes, ≥ 1 sketched, ≥ 3 subagents started). Sketching
does **not** wait for ATT/PMC: a family a trace would decide is marked
`NEEDS-DIAGNOSIS` and the smallest discriminating capture is requested via
the Lead; ATT/PMC then prunes and re-ranks families.

**Convergent card second:** the Lead selects candidates **from the map**
(`mi_candidate_pipeline(..., sketch: "<round>/F<n>")`), and only those
selected sketches are promoted to the full D1–D3 card above (the Architect may
split independent D1/D2/D3 sub-analyses across its subagents). A sketch is
screening material, never an implementation handoff. Never fabricate filler
families, but always show the considered set: "only one feasible design"
must list the rejected families with reasons. `sketch` is optional
provenance on `mi_candidate_pipeline`; when given, it must name a `SKETCHED`
family of a completed round.

## Design gate and ownership

| When | Requirement | Owner / decision |
|---|---|---|
| Before candidates are chosen (each optimization round) | Design-space map: ≥ min families (rejected ones count) over ≥ min distinct axes, ≥ 1 `SKETCHED`, ranking and red-team sections, ≥ min subagents started; sketches per family. A `sketch: "<round>/F<n>"` given to `mi_candidate_pipeline` must name a `SKETCHED` family of a **completed** round (`REJECTED`/`NEEDS-DIAGNOSIS` cannot be promoted) | Architect fans out and signs the map (plugin-gated completion); Lead selects candidates from it and records the rationale; the plugin refuses a `sketch` that does not name a `SKETCHED` family of a completed round. |
| Before the first candidate build (and every material redesign) | D1–D3 card + pinned spec, reference, architecture basis table, hypothesis, expected ASM/resource/PMC signal, verifier falsifier and open risks | Architect authors; Lead checks completeness, approved scope and budget before dispatching Implementor; neither self-certifies correctness. |
| After build, before Evidence Owner handoff | Prediction-vs-emitted code-object/actual path and resource table; effects absent, wrong lowering, increased spills or new waits/barriers are explicit findings; compile-and-run bring-up (builds, launches and completes on the GPU) plus, once the golden is established, required preliminary public-golden debug with the golden revision recorded (no correctness verdict) to `FROZEN`/`NEEDS_TRIAGE`/`FAILED` | Implementor owns [bring-up](../policies/bring-up-and-triage.md) and freezes each iteration prompt/log/A/B source manifest and identity tuple; build/launch problems it cannot solve within the bring-up budget go to the Lead, who decides; Architect revises interpretation and, only when the Lead asks about a possible design problem, answers `IMPL_BUG` or `DESIGN_FLAW`; Evidence Owner separately owns the pre-timing hidden gate and measurement. |
| After hidden-gate `PASS` and valid timing/PMC | Accept or reject scoped mathematical/numerical and performance claims, preserving failed hypotheses and conditions | Independent Evidence Owner judges correctness and signs separate correctness (gate) and measurement records; a gate `FAIL` goes back to the Implementor with a public reproducer for preliminary debugging, and only what it cannot fix within its correctness-debug rounds is reported to the Lead for triage; one Checkpoint Reviewer challenges the proposed exit and causal scope; Planner changes checkpoint state and Lead records the ensuing task decision. |

A card with no mathematical argument, no per-bucket/gfx resource budget or
no producer–consumer plan is **not ready to implement**. For a family of
closely related A/B arms, a candidate may cite a frozen common D1–D3 base
by hash and record **only its controlled delta**, predicted effect and new
risks; unchanged obligations remain inherited by explicit reference, never
by conversation memory. If a quantity is
truly unknowable before compilation, record the bounded assumption and exact
post-build measurement that resolves it; do not pretend the design was fully
verified. This candidate card is deliberately lighter than the
[Phase-2 parameterization envelope](<parameterization.md>): the former is
required for every actual candidate, the latter is prepared only when
separately requesting broad integration support and tuning.
