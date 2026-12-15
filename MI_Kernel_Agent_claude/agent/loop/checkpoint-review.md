# One Evidence Owner + one checkpoint review — DRAFT, not installed

This simplifies three overlapping jobs without removing any evidence gate.
**Independent Evidence Owner** owns two distinct, versioned products:
`records/experiments/<id>/reviews/correctness.md` and
`records/experiments/<id>/measurement.md`. It is independent of the kernel
writer and cannot edit the implementation, frozen spec, oracle policy or
acceptance tolerances. It may delegate *execution* of approved tests, ATT/PMC
decoding and statistics with disjoint write scopes, but retains responsibility
for matching source/code-object/actual-path hashes and data validity. The
correctness product is the golden — reference/oracle, comparator, frozen
tolerance, legal domain and operator-independent V0–V6 suite (public golden
cases, formerly the dev subset, + hidden gate set) — established **once per
frozen spec revision** with its phase-specific coverage, plus each `FROZEN` candidate's (recorded golden revision matching the current one) single pre-timing
hidden-gate `PASS/FAIL` on the exact timed binary; it does not prepare
per-candidate tests or debug correctness; a `FAIL` goes back to the
Implementor with a public reproducer
([bring-up and triage](../policies/bring-up-and-triage.md)). The measurement product includes baseline, unprofiled timing,
A/A–A/B dispersion, environment, profiler observability, ATT-first/targeted
PMC and limitations. Keep **separate verdicts**, even when one owner signs
both: `correctness PASS` is not `performance improved`, and numerical evidence
does not fill a missing profiler capture. Implementor's compile-and-run bring-up,
its required preliminary public-golden debug (once the golden is
established), its correctness debug and any Lead triage record are diagnosis, not
certification. There is one GPU scheduling authority for all work,
including Implementor bring-up and the gate run; no new lock is installed by this page.

**Checkpoint Reviewer** is the existing independent adversarial review
function reused *once for each proposed checkpoint exit*, not a third person
rerunning tests and not an extra formal reviewer after G4/G6. Use a fresh
context and approved independent backend/model route; confirm actual identity
and data permission. Reviewer does not own kernel, oracle, tests, benchmark,
Profiler, Planner index or Lead gate. It reads frozen primary evidence first
and challenges whether the *specific predeclared checkpoint exit condition*
is supported, whether the experiment manifest and task board account for every
relevant open or failed branch, whether validity/coverage and scope match the
spec, and whether the Architect's interpretation overclaims what ATT/PMC or
unprofiled timing establish. Reviewer may request a targeted correction or
additional test from the existing owner. It may independently recalculate a
bounded formula/hash from **existing** raw evidence to challenge a claim,
but does **not** initiate a second GPU test or publish an alternative
correctness/timing result from its own unreviewed execution.

## Checkpoint transition (no duplicate review)

1. Planner creates the active checkpoint with exit criterion before work.
   When evidence is ready, it writes an **immutable, separate**
   `records/reviews/checkpoints/<id>/proposals/<proposal-id>.md` with status
   `PROPOSED_MET`: approved spec/goal and *current* checkpoint-index hash,
   criteria, `Attempted`↔`Effect`, the exact Evidence Owner correctness and
   measurement record hashes or spec-backed `NOT_APPLICABLE`, signed role/Lead
   branch statuses **and impacted-owner checkpoint rebind ACK hashes**,
   iteration completeness inventory when corpus is selected, contradictions
   and claimed scope. **Do not rewrite the
   active checkpoint record/index to claim MET before Reviewer signs**; it
   remains `active` while review is pending. If a relevant input or the cited
   index hash changes during review, supersede the proposal and review new
   bytes; unrelated branch-local work can continue. A separate proposal
   avoids circular index self-reference. Historical records remain historical.
2. Lead reconciles all **checkpoint-relevant** branch jobs, leases, code
   objects, budget and dependencies, plus each affected teammate's role-owned
   rebind/ACK receipt and exact candidate identity; unrelated siblings continue. It freezes
   the proposal; first sends Reviewer only the approved criterion and primary
   Evidence Owner/branch/Collector pointers, asks it to record an initial
   evidence-only checklist, **then** sends Planner's proposal and Architect's
   explanation for adversarial comparison. This sequencing prevents the
   proposal's own `Attempted/Effect` interpretation from anchoring the fresh
   Reviewer before it inspects raw records.
   Missing actual jobs/evidence is `unknown`, not completion.
3. Reviewer issues one versioned `records/reviews/checkpoints/<id>/<review-id>.md`
   with canonical lines `Checkpoint: <id>`, `Verdict: ACCEPT` (or another exact
   verdict), `Proposal SHA256: <hash>`, `Reviewer: <session-id>`. Reviewer also
   owns a same-ID `.json` receipt for the CPU-only
   [exact-byte preflight](../runtime/checkpoint-review-gate.mjs), binding
   format 1, checkpointId, prior indexSha256, exact proposal/report paths and
   hashes, reviewerSessionId and authorSessionIds. Planner proposal has
   canonical `Checkpoint: <id>`, `Status: PROPOSED_MET` and
   `Current index SHA256: <hash>` lines. In the report list each finding's
   criterion, path/hash, severity, coverage and next owner/action. `ACCEPT`
   means evidence supports exactly the proposed checkpoint state, **not**
   approval of G5, G7, corpus admission or a universal speedup. The same
   Reviewer performs the existing *formal adversarial* G4/G6 analysis in this
   checkpoint review; do not schedule another identical Reviewer pass.
4. Lead runs `node agent/runtime/checkpoint-review-gate.mjs <approved-absolute-
   task-root> records/reviews/checkpoints/<id>/<review-id>.json` **while
   checkpoint index still matches the proposed bytes** and records its
   machine verdict/hash; failed verification leaves the checkpoint `active`.
   Planner alone then updates checkpoint/index to `MET` on `ACCEPT`, citing
   the **frozen proposal hash, review report hash and receipt hash**. On `NEEDS_EVIDENCE` or
   `REJECT`, keep the checkpoint active and version its `Ruled out`/next-test
   record. On `REVIEW_UNAVAILABLE`, keep the checkpoint active. A human may waive
   *only the different-backend route constraint* for that exact proposal and
   name an approved **fresh independent Reviewer**; the replacement must still
   inspect primary evidence and return `ACCEPT` on the exact proposal before
   Planner can mark `MET`. Human waiver never supplies missing correctness,
   valid timing, corpus completeness or the G5/G7 approvals. If no reviewer
   can judge, defer rather than treating waiver as an `ACCEPT`. Lead checks the new index,
   task board and actual children before dispatching dependent work.

The reviewer signs the *separate immutable proposal's* hash; the Planner's
later `MET` snapshot cites the proposal and reviewer hashes. This one-way
reference avoids circular hashes and
multiple writers. A new candidate/source/test/benchmark/ABI revision makes
prior review inapplicable wherever its claim depends on changed bytes.
If the proposed exit includes multiple independent branches, it cannot pass
until every **relevant** branch settles or is explicitly cancelled with its
impact recorded. Independent branch-local downstream work may proceed before
that aggregate exit where its own dependencies and permissions permit.

## Review intensity and stage-specific boundaries

Always run cheap deterministic preflight of version/hash, approved exit
criterion, existence and actual-branch/job consistency. At a checkpoint exit,
Reviewer makes **one** bounded independent decision based on that checkpoint's
risk; for a low-risk metadata/negative-finding checkpoint it can be concise,
while baseline establishment, prototype correctness/performance, phase
transitions and corpus admission require reading the corresponding primary
evidence and contradictions. Review does not trigger a fresh GPU run merely
to fill a template. Ask the existing owner (Evidence Owner for gate, suite
or measurement) to run a discriminating test if the
claim cannot be decided within approved permissions and budget.

| Exit type | Evidence Owner supplies | Reviewer checks, without repeating execution |
|---|---|---|
| Baseline/G2 | Independent oracle/comparator controls and V0–V3 baseline correctness; frozen, reproducible unprofiled timing and actual environment. | Which tests and binary actually ran, noise/contamination and stated limitations. V4–V6 are not mislabelled as already complete. |
| Candidate/G3–G4 | Phase-1 V0–V6 suite revision and the hidden-gate result on the exact timed binary; exact source→ISA→runtime path; paired A/A–A/B, held-out winner, valid scoped ATT/PMC. | All-output legality, A/B comparability, unexercised levers, overbroad bottleneck claims, coverage, triage records and rejected/negative attempts. G4's adversarial review is **this** checkpoint review. |
| Integration/G6 | New phase-2 V0–V6 through the expanded framework dispatch/fallback matrix, accepted-bucket regressions, end-to-end timing and tuning validity. | Both should-/should-not-select paths, newly introduced branches, unchanged accepted buckets, baseline drift; not an inherited G4 verdict. G6's adversarial review is **this** review. |
| Corpus exit | Collector's private manifest, provenance/held-out exclusions and sample labels with references to Evidence Owner records and Lead decisions. | Independently sample label/source hashes and contradictions; `ACCEPT` supports **requesting** separate human corpus admission, never admits the corpus. |

G0/G1 scope, budget, model/data routes, frozen reference and acceptance remain
human-approved. G5 exact prototype acceptance, Phase-2 entry permission and
G7 publication remain separate human decisions. Reviewer absence does not
allow Lead or Architect to sign on its behalf. A high-risk reviewer cannot be
the candidate's Implementor, Evidence Owner, Architect or Collector whose own
claim is under review; a different name or forked context does not make a
review independent. When a reviewer or owner changes mid-check, invalidate
or explicitly re-evaluate the affected checkpoint packet. Preserve the actual
provider/backend/model, waiver and cost. This is an **advisory process
contract** with an explicit CPU-only pre-MET checker, **not** an installed
DSH Stop Hook, transactional checkpoint gate, proof of human identity, model
training or license to push private artifacts. The checker validates bytes
and route IDs claimed in files; Lead must still reconcile actual jobs, data
permissions, model provider and human approvals. CI tests use synthetic files,
not a live Team.
