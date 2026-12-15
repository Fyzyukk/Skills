# agent/loop/

How one kernel task runs.

| File | Holds |
|---|---|
| [`task-loop.md`](task-loop.md) | Intake, gates, baseline, the bounded hypothesis loop, promotion, resume |
| [`autonomous-exploration.md`](autonomous-exploration.md) | Once-approved rolling multi-design, disjoint writer and independent per-candidate evidence pipeline without per-iteration human selection |
| [`two-phase.md`](two-phase.md) | Standalone Phase 1 and optional Phase-2 integration; one Evidence Owner, different coverage |
| [`checkpoint-review.md`](checkpoint-review.md) | Single independent checkpoint review after Planner PROPOSED_MET; not a duplicate verifier or GPU runner |
| [`corpus.md`](corpus.md) | Phase-1 training corpus, Collector curation and private admission contract |
| [`checkpoints.md`](checkpoints.md) | Planner-owned long/short goals, checkpoint records, and mandatory Lead handoff on every round |
| [`branches.md`](branches.md) | Task-board branches and teammate children (legacy 0.1.x ledgers noted), early handoffs, checkpoint reconciliation |

The gate sequence and the state chain are defined in `task-loop.md`; every
other file in `agent/` refers to them rather than restating them. Loading the
task loop does not automatically load its references: the Lead and Planner
must explicitly read `checkpoints.md` and `branches.md` and reconcile the
current private task records.
