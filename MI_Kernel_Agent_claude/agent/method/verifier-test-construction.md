# Operator-independent verifier test construction — DRAFT

This is the **common acceptance-test construction contract** for every GPU
operator, not a set of fixed GEMM, attention or gated-state fixtures. It is
not an installed test generator, secret-data service, GPU runner or claim that
an existing suite passed. The threat model was prompted by the user's
excerpt of Ligeng Zhu's [KDAgent discussion](https://zhuanlan.zhihu.com/p/2089471656465121715); the page itself was not accessible to this review, and no result or quotation beyond the supplied excerpt is asserted. An operator-specific adapter supplies semantics;
the Independent Evidence Owner owns case construction, protected inputs,
oracle, comparison and the pre-timing **gate** verdict; a separate measurement
report remains required before a performance claim. The suite is part of
the **golden** (reference/oracle, comparator, frozen tolerance, legal domain,
V0–V6 suite), established **once per frozen spec revision** and split into
public golden cases and a hidden gate set
([bring-up-and-triage](../policies/bring-up-and-triage.md)). The Implementor's
handoff bar is "compiles and runs on the GPU" and, once the golden is
established, it must also debug against the public golden cases and record
the golden revision before freezing (preliminary debugging, never a verdict);
it uses them to reproduce and debug a gate `FAIL` returned to it, but cannot
weaken, select or see the hidden gate cases. The Evidence Owner accepts only
`FROZEN` candidates whose recorded golden revision matches the current one. Correctness is judged by the Evidence Owner's gate (or the
Checkpoint Reviewer at a proposed exit); the Evidence Owner does not debug or
diagnose correctness. Obtain ordinary GPU resource authority
before any execution; this document grants none.

## Freeze the test contract before looking at the candidate's score

Planner and human approve the legal domain and reference/tolerances in the
spec. Evidence Owner separately versions a private correctness plan against
that spec and records the adapter/test/oracle/comparator revision and a private
holdout-selection rule. It may add **stronger** tests after observing a
failure (for example, strengthening the public golden cases when a candidate
passes them but fails the gate, or publishing a new public reproducer for a
gate `FAIL`), but any change to either part of the suite is a new suite
revision with a versioned invalidation record: what changed, why, and which
previous verdicts it invalidates; it cannot silently change the spec,
denominator, public/hidden split or existing results to make a candidate pass.

### Public golden cases vs hidden gate set — established once per spec revision

| Part | Visible to | V-family content |
|---|---|---|
| **Public golden cases** (formerly dev subset) | Implementor, writers, Architect, Lead | V0 public legal-domain cases and dispatch selection; V2 tails/edges/boundaries and legal extremes; V3 comparator (with its negative controls) and the oracle adapter |
| **Hidden gate set** (pre-timing) | Evidence Owner only | V1 private salted changing inputs; isolated holdout regimes; Graph replay if exposed; V5 real/external data if approved |
| **Evidence timing session, same binary** | Evidence Owner only | V4 post-timing input/state replacement, run after timing on the exact timed binary; a V4 failure invalidates the timing and goes back to the Implementor like a gate `FAIL` |

V6 binding applies to every gate run. The per-candidate steps are **only** the
gate — run the hidden set once on the exact binary and entry path that will be
timed — and V4 inside the timing session. Nothing in the suite is rebuilt per
candidate.

Each adapter must declare, with spec citations:

| Adapter field | What the verifier must obtain |
|---|---|
| `legal_inputs` | Value/dtype/range and special values, every shape/stride/alignment/layout/aliasing constraint, dynamic metadata and valid state/history; supported versus explicitly illegal inputs |
| `oracle` | Independent reference or mathematically justified cross-check, its revision and known numerical limits; no writer-owned cached output or candidate implementation as the sole oracle |
| `outputs` | All returned tensors, mutated buffers and observable state; exact shape/dtype/write extent, untouched-region policy and output aliasing |
| `numeric_policy` | Per-output elementwise `atol`, `rtol`, equality/bit-exact fields, NaN/±Inf/signed-zero treatment and any legal nondeterminism; no post-hoc tolerance changes |
| `execution_paths` | Actual call/dispatch/fallback and, **if supported**, graph capture/replay, state reset/re-entry and dynamic-metadata binding |
| `stress_axes` | Legal extrema and meaningful relationships (e.g. long history, extreme scale or cancellation) with an oracle that remains valid there |
| `real_data` | Approved external/held-out end-to-end inputs or an explicit availability and classification limit; never paste private traces into a public repo or writer prompt |

The common generator derives case **families** from these fields; values
such as 32 tokens, Gaussian Q/K, a particular cu_seqlens array or an FP16
LUT are *examples of one operator's failure*, not universal test constants.

## Mandatory construction gates (V0–V6)

| Gate | Build and acceptance rule |
|---|---|
| **V0: complete legal-domain contract** | Map every claimed specialization and fallback to a spec-valid subdomain; verify both selected and not-selected dispatch, and prohibit substituting a statistical input assumption for a legal-input requirement. Missing domain/oracle/declared tolerance blocks correctness acceptance. |
| **V1: private changing inputs** | Evidence Owner controls a fresh, non-author-visible per-evaluation salt and predeclared generator rules. Vary legal values **and** distributions, strides/layouts, dynamic metadata, shapes and memory addresses independently, including at least one holdout regime unlike public/development fixtures. Protect seeds and inputs until adjudication; record their hash/version privately for replay. A fixed public seed or repeated writer-known fixtures alone do not pass. |
| **V2: systematic boundary and stress families** | Derive min/max and just-inside/just-outside *legal* boundaries, misalignment/non-multiple tails, empty/repeated indices where valid, data-dependent offsets, and lengths/history that cross every declared specialization. Cross strong/weak state evolution with short/long history when state is legal; span extrema, cancellation, saturation, subnormal/overflow/underflow risks and low-precision representation boundaries when numerics warrant. Test fallback/guard trigger frequency over the workload; a guard that passes synthetic input but rejects real in-domain data is not a performance success. Mark inapplicable axes with a spec citation, not silence. |
| **V3: exhaustive output comparison** | Pre-fill outputs with sentinels; compare **every** required element/state against the independent oracle using frozen elementwise `|actual-reference| <= atol + rtol*|reference|` or the stricter spec rule. Report outside count, worst coordinate, max absolute and defined relative error, NaN/Inf/signed-zero mismatches and untouched-output counts. Non-finite values follow the explicit spec rule, **never** default arithmetic (`inf - inf` and `nan <= bound` can hide mismatches). A percentage-pass or statistical average cannot replace an all-elements gate unless the *approved semantics themselves* are statistical, in which case the independent statistical test is specified in advance. Self-test the comparator with both-NaN under `equal_nan=false`, finite-versus-Inf, Inf-versus-finite, zero-reference and unwritten-sentinel controls. |
| **V4: post-timing input/state replacement** | On the *exact timed binary and entry path*, after normal timing mutate contents with the same shapes; separately switch legal input/output addresses and dynamic metadata, reset/re-enter state as specified, fill outputs with new sentinels and recheck the oracle. This detects precomputed answers, stale inputs, pointer capture and shape/layout hardcoding. If Graph replay is an exposed/claimed path, capture, replace inputs, replay and verify; when a new graph is required, test that re-capture actually occurs. If no graph path exists, record `NOT_APPLICABLE: no exposed graph path`, while **non-graph post-timing replacement remains mandatory**. |
| **V5: external end-to-end holdout** | For production/real-workload claims, test representative approved real or externally generated traces through the actual framework path in a verifier-controlled environment, isolated from the candidate author's training and selection process. Pin data provenance/classification and check dispatch/fallback and all outputs. If such data or isolation is unavailable, report `INCONCLUSIVE: real distribution not verified`; a valid synthetic-domain prototype may still be presented *only* with that explicit restriction, never as proven production coverage. Do not claim a public synthetic benchmark is real-model validation. |
| **V6: result binding and retest** | Bind each case verdict to spec + plan/adapter/oracle/comparator hashes, hidden-case commitment, candidate source/build/code-object hashes, actual invoked symbol/path, environment and test log/failed coordinates. Run case families across accepted architecture/shape/dtype/layout buckets; relevant source/compiler/dispatch changes invalidate affected passes. Phase 2 independently replays V0–V5 through framework dispatch/fallback for its **expanded** support matrix; it cannot inherit Phase-1 pass labels. |

A family verdict is `PASS`, `FAIL`, `INCONCLUSIVE` or `NOT_APPLICABLE`
(with a spec-based reason and responsible independent reviewer). A failure
cannot be averaged away by other cases or by a speedup. `NOT_APPLICABLE`
means a mechanism truly does not exist in the legal API, **not** "not
collected" or "we ran out of GPU time". A missing mandatory family blocks
full-domain acceptance; an unavailable external trace specifically blocks
real-distribution/production claims unless a human explicitly narrows the
approved goal. GPU tests and private holdouts require separate runtime,
permissions, storage and independent review; writing this contract installs
none of them.

## Verifier artifact and gate handoff

The Independent Evidence Owner maintains `acceptance-tests/` and a
**correctness-only** `records/experiments/<id>/reviews/correctness.md` with a
V0–V6 matrix. The same owner separately signs `measurement.md`; combining
owners does not merge verdicts. The correctness matrix records:
applicability/spec locator, generation rule/version (salt commitment without
exposing secret bytes to the writer), case IDs and input/output hashes,
oracle and comparator self-tests, executed binary/path, elementwise verdict,
evidence location/hash, omissions, rejected assumptions, reviewer identity,
and invalidation conditions. Reviewer obtains the raw test data under its
approved classification. A gate `FAIL` goes **back to the Implementor first**
as case IDs, V family, error class and a public reproducer (an existing public
golden case or a new one added through a versioned golden revision) — never
hidden input values. The Evidence Owner records it and tells the Lead, which
opens the round with `mi_correctness_debug_round` (same worktree; it creates
no tasks itself). The Implementor debugs it within its per-candidate
correctness-debug rounds; only what it cannot fix, or believes is not an
implementation bug, is reported to the Lead, who decides whether Design is
involved ([bring-up-and-triage §3](../policies/bring-up-and-triage.md)); the
Evidence Owner does not investigate it. Evidence Owner ranks only candidates with an
applicable gate `PASS` **and** valid unprofiled measurement; profiler
timing and successful writer public-golden-case runs do not close missing test families. At
checkpoint exit the single Reviewer audits both frozen reports without
creating a substitute oracle or measurement. G4/G5 or G6 must show this
matrix, with any
restricted acceptance scope explicitly approved rather than silently calling
all legal inputs covered.

**Historical counterexample, not a reused acceptance implementation:** a
separate Stage-1 MXFP8 comparison helper documented `equal_nan=false` but
reported `PASS` for both-NaN and for finite actual versus `+Inf` reference
(CPU-only in-memory reproduction). It shows why **the comparator needs
negative controls**. It does not imply all historical results were invalid
or authorize modifying their preserved evidence; investigate the exact
legal-input domain before changing any prior decision.
