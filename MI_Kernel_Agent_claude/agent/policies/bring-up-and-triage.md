# Implementor bring-up, correctness debug and Lead triage — DRAFT

> Authoritative split of debug work. It supersedes older text that made the
> Evidence Owner prepare per-candidate tests or debug correctness, text that
> made the Architect classify every failure, and text that made the
> Implementor certify correctness before handoff.
> Status: PROPOSED / NOT INDEPENDENTLY EVALUATED
> ([proposal](../../improvements/proposals/implementor-bring-up-triage.md)).

**Rules in short:**

1. **Handoff bar always includes: compiles and runs on the GPU.**
2. **Once the Implementor has the golden** (reference and how to build the
   public golden cases), the handoff bar **also** includes preliminary
   debugging against the public golden cases. The Implementor debugs first and
   hands off only after that. What it cannot fix is reported to the **Lead**,
   who decides whether Design is needed.
3. **Correctness is judged by the Evidence Owner** (per candidate, hidden gate)
   **or the Checkpoint Reviewer** (at a proposed checkpoint exit). The
   Implementor's golden check is preliminary debugging, never a verdict.
4. A hidden-gate FAIL also goes back to the Implementor first, with a public
   reproducer: the Evidence Owner records it and tells the Lead, and the Lead
   opens the debug round with `mi_correctness_debug_round` without triaging
   it; still unfixed after the debug rounds → Lead triage.

**Why:** the loop spent most of its time bouncing compile, launch and numeric
failures between teammates. Build and run problems now never leave the
Implementor; correctness failures return to the Implementor with a concrete
reproducer; only what it cannot fix reaches the Lead.

## 1. The golden — established once, owned by the Evidence Owner

At G1/G2 the Evidence Owner establishes the **golden** for the frozen spec
revision: reference/oracle, comparator, frozen tolerance and non-finite
policy, legal domain, and the [V0–V6 suite](../method/verifier-test-construction.md).
It is built **once per spec revision**, not per candidate, in two parts:

| Part | Visible to | Purpose |
|---|---|---|
| **Public golden cases** (dev subset) | Implementor, writers, Architect, Lead | Reproducible legal-domain cases, tails/edges, extremes, with the oracle and comparator adapter. Used by the Implementor to reproduce and debug correctness failures. |
| **Hidden gate set** | Evidence Owner only | Private salted inputs, isolated holdout, Graph replay if exposed, real data if approved. Never shown to authors. |

Only the Evidence Owner may change the golden, through a versioned
invalidation record. No author can weaken the oracle, tolerance or legal
domain. The golden is **established** when its revision and hashes are
recorded; until then nobody judges correctness and the Implementor has
nothing to debug against. A Checkpoint Reviewer or the Lead may challenge the
golden; only the Evidence Owner revises it.

## 2. Implementor: compiles and runs on the GPU

For each approved D1–D3 card, the Implementor (and its writers) resolve **on
their own, without handing the problem to another teammate**:

- compile, link and build errors, toolchain flags, ABI/layout mismatches;
- launch failures, crashes, hangs, page faults, illegal instructions, wrong
  dispatch/fallback path, outputs never written;
- post-compile ASM effect check and gfx1250 errata scan
  (asm-diagnostics (`agent/method/asm-diagnostics.md` — internal, not published)).

GPU runs use the Implementor's **own** single-card reservation from the shared
scheduler ([gpu-scheduling](./gpu-scheduling.md)). Not allowed: rocprof/ATT/PMC,
timing used for ranking, and any global-state change. Timing seen here is not
a measurement.

**Preliminary golden debug (required once the golden is established).** The
Implementor runs the public golden cases with the golden reference and
comparator on its own GPU reservation and fixes what fails (indexing, masking,
tails, sync/waitcnt, races, unwritten outputs). It records the golden revision
it debugged against and the result. This is debugging, not a correctness
verdict; it cannot edit the golden.

The bring-up budget (attempts and wall time per candidate, covering build, run
and preliminary golden debug) is set in the G0/G1 task packet. Exit is one of:

- `FROZEN`: builds; launches and completes on the GPU for the declared shapes
  without fault or hang; actual dispatched symbol/path confirmed; ASM/errata
  reviewed; **and, if the golden is established, the public golden cases pass
  for its recorded golden revision.** Freeze source, build and code-object
  hashes plus the iteration manifest, complete the writer task and report to
  the Lead the **worktree path + branch + commit** and those hashes; the
  perf task then becomes ready for the Evidence Owner, whose dispatch names
  the same worktree.
- `NEEDS_TRIAGE`: cannot make it build, run or pass the public golden cases
  within budget, or suspects the design. Report to the **Lead** (§4).
- `FAILED`: the cause is clearly its own implementation and it stops. Record a
  negative with logs.

## 3. Correctness: judged by Evidence, debugged first by the Implementor

0. **Frozen before the golden existed.** A candidate frozen on compile + run
   only, before the golden was established (or against an older golden
   revision), goes **back to the Implementor** for preliminary golden debug
   when the golden arrives, and is re-frozen. It does not go to the Evidence
   Owner until its recorded golden revision matches the current one.
1. **Judgment.** The Evidence Owner runs the hidden gate **once** on the exact
   `FROZEN` binary and entry path that will be timed. `PASS` is recorded in
   `reviews/correctness.md` and is the independent correctness evidence
   (AGENTS.md: implementation does not certify itself). The Checkpoint
   Reviewer later judges whether the correctness evidence supports a proposed
   checkpoint exit; it does not run GPU tests.
2. **`FAIL` goes back to the Implementor**, not to Lead triage and not to the
   Architect. The Evidence Owner records case IDs, V family, error class
   and a **public reproducer** in its evidence records: an existing public
   golden case that shows the failure, or a new public case it adds to the
   golden through a versioned revision. It never reveals hidden values and
   does not investigate the cause. It completes its perf/re-gate task with the
   FAIL recorded and tells the Lead; it does not create tasks. The **Lead**
   then opens the round with `mi_correctness_debug_round(candidate_id,
   reproducer)`: a debug task for the original writer in the **same
   worktree**, and a re-gate task for the Evidence Owner blocked by it
   ([team plugin](../../dsh_plugin/README.md)). Opening the round is routing,
   not triage.
3. **Preliminary debug.** The Implementor reproduces the failure against the
   golden on its own GPU reservation, fixes it in the same worktree, freezes a
   new binary and completes the debug task, reporting worktree path + branch
   + commit and the new hashes to the Lead. The new binary is a new identity:
   old gate and timing results do not carry over. The number of
   correctness-debug rounds per candidate is set at G0/G1 (plugin
   `maxDebugRounds`, default 2).
4. **Cannot fix → Lead.** If the rounds are spent (`mi_correctness_debug_round`
   then refuses and the Lead does triage, §4), or the Implementor believes
   the failure is not an implementation bug, it writes
   `records/experiments/<id>/triage-request.md` and reports to the Lead (§4).

A candidate that passes the public golden cases but fails the hidden gate
means the public cases are too weak. The Evidence Owner strengthens them in
the next golden revision.

## 4. Lead triage: decide whether Design is needed

The triage request states what fails (build/launch errors, or gate case IDs
with the public reproducer), observed vs expected, error pattern (magnitude,
location, input dependence), binary hash, what was tried and the
Implementor's suspicion. The **Lead** decides, and involves the Architect
only when the problem might be a design problem:

| Lead decision | When | What happens |
|---|---|---|
| **Back to Implementor** | Looks like an implementation bug, missed case or tooling issue | Same writer, with Lead's direction; may grant a bounded extra budget |
| **Ask Design (Architect)** | Error pattern points at algorithm, reduction order, precision/accumulation, tiling, or a D1–D3 assumption | Architect answers `IMPL_BUG` (with a pointer, back to Implementor) or `DESIGN_FLAW` (new D1–D3 revision, or reject as a recorded negative) |
| **Spec question** | The frozen spec does not decide the case | Planner; a material change goes back to the human |
| **Golden question** | Reference, comparator or a golden case looks wrong | Evidence Owner checks the golden and records a versioned invalidation or rejection; nobody else edits it |
| **Stop** | Not worth more budget | Record as a negative with the triage record |

Triage is **diagnosis, not certification**. Neither Lead nor Architect marks a
candidate correct. The triage record names the decision, the evidence, who
was consulted and the D1–D3 revision it applies to.

## 5. Evidence Owner: correctness judgment and performance stage

The Evidence Owner receives only `FROZEN` candidates whose preliminary golden
debug matches the current golden revision. It does not debug correctness or
prepare per-candidate tests. Per candidate:

1. Hidden gate once (§3). `FAIL` → recorded with a public reproducer and
   reported to the Lead, who opens the Implementor's debug round. No timing
   for a failing binary.
2. After `PASS`: baseline, unprofiled A/A–A/B, held-out winner rerun,
   ATT-first diagnosis and targeted PMC on Architect's request, data quality,
   `measurement.md`. In the timing session it also swaps inputs after timing
   (V4) on the same binary; a V4 failure invalidates the timing and goes back
   to the Implementor like a gate `FAIL`.
3. Owns node-exclusive profiler and multi-GPU jobs and the timing protocol;
   shares the per-card scheduler with Implementor GPU runs.
4. Reads the candidate worktree but never modifies it; it writes only under
   `records/experiments/<candidate>/evidence` (enforced for file tools).

## 6. What did not change

- Implementation does not certify itself; correctness and measurement are
  separate signed records.
- One Checkpoint Reviewer judges proposed checkpoint exits.
- Human gates: G0/G1, exact G5, private corpus admission, Phase-2 entry, G7.
- Phase 2: the Integration Owner brings code up in aiter; the Evidence Owner
  establishes the expanded-domain golden and re-runs the gate (no inherited
  Phase-1 PASS).
- Same-card GPU work serializes; without a verified per-card lock, all GPU
  work (Implementor runs and perf) is serial under one scheduler.
