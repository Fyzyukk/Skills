# ATT-first bottleneck diagnosis → targeted PMC → Implementor handoff — DRAFT

For **optimization of an executable kernel**, the preferred diagnostic order is
**frozen baseline and actual path → bounded ATT trace → targeted PMC triage →
architecture-matched kernel-wiki interpretation → falsifiable D1–D3 Design
card → Implementor**. This is a method and ownership contract, not permission
to profile, an installed collector or proof that an observed stall dominates
kernel time. If no runnable baseline exists yet (greenfield design), construct
D1–D3 from the frozen spec and mark ATT/PMC `not-yet-observable`; diagnose
only after a runnable implementation exists. Do not invent a stall to satisfy
the sequence. Generic kernel-wiki T0/T1/T2/T3 collection pages remain
reference plans, **not** a requirement to collect PMC before ATT for this
agent's optimization workflow.

## 0. Establish comparability before profiling

Evidence Owner first establishes the baseline's hidden-gate correctness and legal workload bucket;
Evidence Owner supplies unprofiled latency distribution, exact compiler,
source/header/flags, code-object SHA, launch/dispatch/symbol and physical
arch/stepping. An optional T0 kernel trace identifies the *actual* kernel and
resource metadata, not a PMC-first bottleneck verdict. If the selected path
is a fallback or the binary differs from what is timed, resolve that before
attribution. Evidence Owner checks wrapper side effects, authorization,
node-exclusive profiler reservation, capture cost and raw evidence retention;
profiling time is **never** a performance ranking metric.

## 1. ATT first: localize, then form competing hypotheses

Architect predeclares the question and the **smallest** representative ATT
scope (bucket, dispatch, code object, PC range, SE/SIMD/wave, sampling/window)
and what observation would falsify a suspected issue. Evidence Owner runs
an authorized capture; apply the capture's observability check **before**
interpretation. Architect maps sampled PCs back to the exact encoded
assembly, dynamic instruction, loop and D3 producer–consumer stage. Report
where waits/stalls are *observed*, their documented category and window,
what fraction of relevant sampled waves the view covers, and whether the
site is on the candidate's critical dependency chain. Separate wait-for-
memory, insufficient parallel work, dependency/ready state, resource pressure
and synchronization hypotheses; name an alternative mechanism and a
counterexample. ATT's local stall share or sampled instruction share is **not
end-to-end time share, absolute latency or proof of the dominant bottleneck**.

`ATT_unavailable`, `ATT_uninterpretable`, `no_local_stall_observed` and
`wrong_path` are useful scoped outcomes, **not** zero stalls or license to
pick a favorite optimization. With no interpretable ATT, record the exact
reason, source/alias searches and cost of reattempt; request a narrower valid
trace if worthwhile. If not possible, use a **labelled PMC-only fallback** or
unprofiled controlled experiment, never claim an ATT finding. Launch-bound
or host-dominated work may have no meaningful device stall to localize.

## 2. PMC after ATT: test the competing explanations

Architect sends Evidence Owner an ATT-linked question: two or more
competing explanations, **the smallest validated architecture-specific
counter/derived-metric set** that distinguishes them, predicted direction
and falsifier, and any same-pass requirements. Evidence Owner verifies
availability on this exact SKU/stepping/toolchain (`-L`/config as applicable),
units, numerator/denominator window, instance reduction and pass slot budget;
checks raw capture validity before any formula. A metric defined but not
collected, a refused capture and a measured zero are distinct. Different
profiler passes are not simultaneous; a sampled ATT wave cannot be equated
with device-wide PMC and values must be bound to comparable invocations.

PMC triage may **corroborate, redirect or leave open** the ATT hypothesis:
for example, a local VMEM wait may reflect low producer parallelism rather
than saturated memory, and fewer bank conflicts may not improve the critical
path. Never divide counts by unverified clock domains or attribute a stall
to one resource from its name. If no counter with validated semantics can
distinguish the mechanisms, mark the question `inconclusive` and propose a
controlled differentiating change; do not fabricate an event selector.

## 3. Translate evidence into an implementable, scoped Design recommendation

Query the **same-arch** kernel-wiki ISA/hardware, PMC and pattern/technique
pages, including conflicts/corrections. gfx950 MFMA/wave64 and gfx1250
WMMA/wave32/stepping must not share unverified wait/resource/PMC rules. An
external technique card and a PR are idea/provenance sources, **not** proof of
speedup on this kernel. Architect authors a diagnosis row tied to exact
`source → symbol → code object → ATT PC → PMC pass → wiki page` identity:

| Field | Required content |
|---|---|
| Observation / scope | Baseline unprofiled bucket/time and noise, ATT capture hash/PC/wave sampling and limits, raw PMC/pass/metric/window/units and counterexample |
| Interpretation | Leading mechanism, at least one alternative, observed vs inferred vs unknown, what ATT/PMC cannot establish; wiki page IDs/confidence/conflicts |
| Proposed change | One bounded Opus/HIP source/launch lever and its D1 numerical equivalence, D2 resource trade-off, D3 producer–consumer/wait change; keep semantics and reference frozen |
| Predeclared effect | Expected emitted **and exercised** opcode/CFG/resource/spill/wait delta, chosen PMC direction, unprofiled timing direction and explicit falsifier/guardrail; risk of moving the bottleneck |
| Handoff and disposition | Architect-authored design revision/hash, Lead's scope/budget check, Implementor's required post-compile report and bring-up exit (incl. preliminary public-golden debug and golden revision once the golden is established), frozen V0–V6 suite revision (pre-timing hidden gate), Evidence Owner's authorized A/A/A/B protocol |

Lead checks the diagnosis and D1–D3 card **before dispatching the edit**.
Implementor reports predicted versus actual ISA/resources/path; a lowered-away,
unexercised or compound/confounded change returns for redesign rather than
becoming a positive/negative primitive; a gate `FAIL` returns to the
Implementor with a public reproducer first, and only what it cannot fix
within its correctness-debug rounds is reported to the Lead for
[triage](../policies/bring-up-and-triage.md). Evidence Owner owns **separate** pre-timing gate correctness judgment and valid
unprofiled measurement records; Architect interprets the mechanism and the
single Checkpoint Reviewer challenges formal causal claims **as part of its
exit review**, not in a second review pass. If B gets faster
but expected ASM/PMC does not move, report unexplained improvement and test
alternatives rather than retroactively relabel the mechanism. Preserve a
technique-negative only when the proposed lever truly fired, the comparison
was valid and the supported workload/arch scope is explicit.
