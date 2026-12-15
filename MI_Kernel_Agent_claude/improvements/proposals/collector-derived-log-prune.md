# Proposal: checkpoint-local reclamation of derived Implementor logs — DRAFT

**Status: PROPOSED / NOT INSTALLED / NOT INDEPENDENTLY EVALUATED.** User direction permits deleting *expired intermediate* logs once Collector finishes one Implementor checkpoint. This draft restricts deletion to reserialised `session-collect` convenience JSONL whose canonical original session bytes remain private, hashed and backed up. It does **not** authorize deleting the DSH source log, sole `raw_output`, original delivered prompts, A/B kernel source/build evidence, Evidence Owner captures or approved corpus records. No existing run is pruned by editing this repository.

## Motivation and expected effect

The Collector retains both content-addressed original `session.vN` copies and inflated parsed JSONL views per session. Once it has built/frozen a checkpoint inventory and derived records, those views are repeatable from the retained raw. Reclaim their measured byte total without weakening V0–V6, independent Reviewer, G5/G7 or private corpus admission. A reference to a derived JSONL must be repointed to the retained raw+event locator **before** deleting it; missing or live child logs remain incomplete, not zero.

## Proposed gate

- G0/run config opts in per checkpoint with an exact `Derived log cleanup: APPROVED checkpoint=<id>` line, a named raw retention owner and backup location. Collector marks only its own exact checkpoint `PROCESSED` after comparing Lead/Implementor/role iteration IDs, child terminal states and raw hashes; Lead independently ACKs the roster, terminal jobs, corpus manifest SHA and repointed references. `PROCESSED` is storage state, not MET or human acceptance.
- Prune helper (`skills/session-collect/scripts/prune.py` — internal, not published) is **dry-run by default**. It only plans explicit manifest `output` JSONL of settled Implementor sessions, after checking current raw file SHA/size, exact derived file SHA/size and all versioned receipts/policy. `--apply` separately requires the identical plan hash and a new append-only audit path; every unlink rechecks both files. The tool never uses wildcard/rmtree, never targets `raw_output`, original source or other tenant, and a failed mid-run audit remains visibly partial.
- Scope is an approved private task root and one checkpoint; physical DSH job ownership, independent authority, retention outside that root and downstream references still require Lead/Collector review. A fake JSON receipt is not an authentication mechanism. No automatic post-capture cleanup is installed.

## Frozen evaluation required before admission

1. Freeze a separately approved baseline storage manifest and representative capture set; measure bytes reclaimed, extra CPU hash time and number of needed raw references. Do not use the current dirty working tree as a frozen baseline.
2. Replay [offline cases E181–E187](../../evaluation/cases/kernel-team.md) for live/unknown job, sole raw, symlink/traversal, changed plan, missing approval/backup owner, allowed pre-admission derived-only prune and partial audit after failure. Confirm original sessions and source/kernel evidence stay readable after an allowed cleanup.
3. Run CPU-only `python -B skills/session-collect/scripts/prune.test.py`, parse/link checks and existing Collector/iteration/continuity suites. **No real disk deletion in this evaluation**; the previous Windows sandbox refused creation and cleanup of a fake DSH session fixture, so apply-mode filesystem validation remains pending a separately approved dedicated environment. Do not retry a denied operation at a different path.
4. Independent evaluator checks at least one scenario unchosen by the author and verifies exact run-config authorization, real session termination, private backup owner and a recoverable copy. Only then may an admission entry in `improvements/ledger.md` claim this policy is ready; an opt-in runtime integration requires separate approval.

Any unresolved raw evidence, incomplete child trajectory, stale reference, untrusted route or permissions gap yields **no deletion**, with bounded report of what would close it. This is not permission to relax legal retention or erase incident evidence.
