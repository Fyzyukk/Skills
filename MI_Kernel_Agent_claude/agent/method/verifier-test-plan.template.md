# Independent Evidence Owner correctness plan — PRIVATE TASK TEMPLATE (DRAFT)

> This is a **blank record**, not a passed test or installed generator. Read [V0–V6 test construction](<verifier-test-construction.md>) first. Do not put secret seeds, raw inputs or model traces into this repository. Freeze this plan **before** using candidate timings for selection; later revisions need an invalidation record. The golden (reference/oracle, comparator, frozen tolerance, legal domain, V0–V6 suite) is established **once per frozen spec revision** (public golden cases + hidden gate set, see [bring-up-and-triage](../policies/bring-up-and-triage.md)); per candidate only the gate run below is filled in.

## Identity and scope

- Task ID, suite revision/SHA and frozen spec revision it was built for; Evidence Owner identity and separation from implementer; separately signed measurement.md identity/hash:
- Public golden cases (formerly dev subset) path + revision/SHA (public: V0 legal-domain cases, V2 tails/edges/extremes, V3 comparator + oracle adapter) and hidden gate set commitment (Evidence-only: V1 private salted inputs, isolated holdout, Graph replay if exposed, V5 real data if approved; V4 post-timing replacement runs in the Evidence timing session on the same binary, not in the pre-timing gate):
- Suite invalidation records (revision, what changed, why, which verdicts invalidated):
- Frozen legal-domain spec path + revision/SHA; human approval:
- Operator adapter ID + version/SHA; legal dtype, value, shape, stride, layout, alignment, alias, dynamic-metadata and state/history sets; explicitly unsupported inputs:
- All outputs, mutated state, sentinel/untouched-region policy and exact executed call path:
- Independent oracle path/version/SHA, cross-check and limits:
- Frozen comparator version/SHA; per-output exact/atol/rtol policy and NaN/±Inf/signed-zero handling; negative-control results:
- Per-candidate gate run: candidate ID, `FROZEN` handoff reference (compiles and runs on the GPU; preliminary public-golden debug result and the golden revision it was debugged against, which must match this suite revision — not a correctness claim), source/build/code-object hash of the exact binary to be timed, actual kernel symbol and dispatch/fallback identity:
- Hidden case generator version/SHA and private salt **commitment** (hash only; keep salt and fixtures inaccessible to writer); retention/backup owner:
- Approved real/externally generated trace source, classification and verifier isolation; or explicit unavailable reason and claim restriction:
- Resource authorization for any GPU run (not supplied by this plan):

## Coverage and gate matrix

| Gate | Construction rule / legal-domain spec locator | Case IDs and selection/seed commitment | Oracle/comparator version | Actual binary/path | Result `PASS / FAIL / INCONCLUSIVE / NOT_APPLICABLE` | Evidence path/hash and gap/invalidated claims |
|---|---|---|---|---|---|---|
| V0 legal-domain + independent oracle | | | | | | |
| V1 private changing inputs/distribution/layout/dynamic metadata | | | | | | |
| V2 legal boundaries, extrema and state/guard stress | | | | | | |
| V3 all-output elementwise comparison + nonfinite/sentinel negative controls | | | | | | |
| V4 **after timing**: new contents, input/output addresses, dynamic state; Graph replay only if exposed | | | | | | |
| V5 isolated real end-to-end holdout or explicit unavailability | | | | | | |
| V6 byte/symbol/dispatch binding and invalidation policy | | | | | | |

For every failure record first/worst coordinate, outside/expected count,
max absolute and defined relative error, non-finite/sentinel mismatch counts
and reproduction evidence privately. What leaves the Evidence Owner for a
hidden-gate `FAIL` is only case IDs, V family, error class and a public
reproducer (an existing public golden case or a new one added through a
versioned golden revision; no hidden input values); it goes back to the
Implementor for preliminary debugging, not to Evidence debugging, and reaches
the Lead only through the Implementor's triage-request when its debug rounds
are spent (a V4 failure invalidates the timing and is returned the same way). `NOT_APPLICABLE` needs a spec-backed absence of
that mechanism: no Graph API may exempt *Graph replay*, never V4 non-Graph
replacement; unavailable real traces are `INCONCLUSIVE` and restrict
production claims. A synthetic-domain prototype may proceed **only within
its explicitly approved restriction**. Evidence Owner signs its own
correctness report and **separate** measurement report, not the writer's.
The Checkpoint Reviewer reads these frozen reports but does not create a
replacement oracle or performance result. Phase 2 uses a new plan and data
on its expanded framework path; never reuse Phase-1 PASS by reference.
