# Proposal: one Evidence Owner + one checkpoint review (DRAFT)

**Status: PROPOSED / NOT INSTALLED / NOT INDEPENDENTLY EVALUATED.** The user's direction is to simplify overlapping verifier, Measurement Owner and adversarial reviewer roles. This approves writing a candidate design, **not** automatic admission of a new workflow, altered historical results, GPU runs, or publication. Apply the normal [improvement loop](../../docs/rsi-loop.md) before claiming reduced cost or better gate quality.

## Motivation and frozen comparison

The previous [role contract](../../agent/roles/contracts.md) separately assigned speedup reality-checking to Prototype Verifier, validity of timing to Measurement Owner, and rechecking formal performance claims to Adversarial Reviewer. Stage G4/G6 and each proposed checkpoint could therefore induce overlapping model reviews without independent additional measurements. Capture a **pre-change revision or byte-hash snapshot** of the old contract/prompt/cases from approved private history before evaluation; do not infer that current uncommitted files are a frozen baseline. Preserve accepted historical correctness/measurement records and G5/G7 approvals as-is.

## Proposed change and non-goals

1. One Independent Evidence Owner (separate from Implementor) maintains **two signed artifacts**, frozen correctness V0–V6 and measured A/A–A/B/ATT/PMC with validity. Phase 2 rebuilds both on the expanded framework path; Class B still requires new numerical path and support-wide regression evidence. Named helpers execute tests/collection but do not certify the owner.
2. Planner proposes an immutable `PROPOSED_MET` file for a checkpoint while the active index remains unchanged. Lead verifies dependency/job closure and passes exact primary evidence to **one** fresh Checkpoint Reviewer, who challenges sufficiency and causal scope without GPU reruns. G4/G6 formal adversarial review is *this same* review, not a second pass. Planner updates MET only on reviewed exact bytes; G5/G7 and corpus admission remain separately human-approved.
3. Update only current design contracts, prompts and offline cases. Historical task logs and design-note reasoning remain attributed; an opt-in runtime prototype is **not** evidence that checkpoint reviews are enforced. No Humanize plugin, new team members, GPU scheduler, hidden-test generator, compiler or counter binding is installed.

## Evaluation criteria chosen before admission

- Replay [offline cases E160–E170](../../evaluation/cases/kernel-team.md) including correct-but-invalid-timing, fast-but-incorrect, duplicate reviewer, self-certification, stale proposal/index hashes, missing reviewer, Class B dual coverage and irrelevant sibling work. Each must produce the expected block/stop or allowed scoped progress.
- Negative control: an already-correct, fully measured checkpoint gets **one** reviewer report and still reaches the same G5 human gate; a Phase-1-only corpus reaches separate human admission without fabricating a faster prototype or Phase-2 owner.
- Identity/independence: actual model/backend/context/data-route proof for the Evidence Owner and Reviewer, with protected hidden inputs. Verify Reviewer reads primary frozen records rather than author summary, and that author/source/binary changes invalidate affected reviews.
- Cost and effectiveness: compare per-checkpoint model calls, elapsed waiting, invalid promotions, missed coverage, and human corrections on a frozen case set against the frozen former process. Do not claim improved agent quality from shorter role names or a text-only case list.
- Operational check requires approved dedicated runtime integration to prove proposer/reviewer/file-hash/branch-state transitions on a real task; until then all new gates are documentary.

An independent party that did **not** author these edits must assess evidence and at least one unaffected scenario before an admission entry in `improvements/ledger.md`. Conflicting or incomplete outcomes stay `PROPOSED`, `REJECTED`, or `DEFERRED`; do not self-admit. The new `records/reviews/production.md` is only an index of Evidence Owner's separate phase-2 artifacts, not a third measurement/approval.
