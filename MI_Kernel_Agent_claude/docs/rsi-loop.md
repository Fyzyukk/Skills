# The improvement loop

How the agent changes itself, and what has to be true before a change is
admitted.

## Why this is separate from the task loop

A task-loop mistake costs one experiment and is visible in that run's
results. An improvement-loop mistake is inherited by every run afterwards,
and it is invisible precisely because the agent's later reasoning is built
on it. A wrong counter semantic admitted into the knowledge base does not
announce itself; it produces confident, wrong analysis until something
independent contradicts it.

So the improvement loop is slower than the task loop on purpose, and it is
not automatic.

## What can change

| Kind | Lives in | Motivating evidence | Evaluated by |
|---|---|---|---|
| Knowledge | `skills/kernel-wiki/wiki/` | A source, a controlled experiment, or a contradiction found in review | Re-deriving the affected claims; the corrections ledger entry |
| Capability | `skills/mi450-*`, `skills/helios*` | A tool interface changed, or a silent failure mode was found | The skill's own tests plus one real capture |
| Workflow | `workflow/` | A run produced a wrong or unreviewable result | Replaying the recorded case |
| Policy | `agent/policies/` | A stopping rule fired too late, or not at all | Cases in `evaluation/cases/` |
| Analysis constraint | `docs/agent-flow.md` | An unsupported conclusion survived review | The case that produced it, added to `evaluation/cases/` |

## What does not change this way

- **Evidence records.** A run's record is what happened. A later
  understanding produces a new record that supersedes it; it does not
  rewrite the old one.
- **Frozen baselines and tolerances.** Weakening the thing a change is
  measured against, in order to admit the change, is the failure this whole
  structure exists to prevent.
- **Invariants in `AGENTS.md`.** They change by human decision, not by a run
  concluding they were inconvenient.

## The loop

```
run produces evidence
        ↓
contradiction, gap, or repeated failure identified
        ↓
proposal written to improvements/proposals/   ← motivating evidence, expected effect,
        ↓                                        what it would invalidate
evaluated against a frozen baseline
        ↓
reviewed by something that did not author it
        ↓
admitted, rejected, or deferred  →  improvements/ledger.md
```

### A proposal states

- What is wrong now, with the evidence that established it — not an
  intuition that it could be better.
- What changes, at which path.
- What it is expected to affect, and what it would invalidate if admitted.
  A knowledge correction invalidates every claim derived from the corrected
  fact; the proposal names them.
- How it will be evaluated, chosen before the result is known.

### Evaluation

Against a frozen baseline, on cases including the one that motivated the
change and at least one the change is not supposed to affect. The second is
the one people skip, and it is where a narrow fix that broke something else
shows up.

A change whose effect cannot be measured is not admitted as an improvement.
It may still be admitted as a change — recorded as such, with the reason it
could not be evaluated.

### Admission

The ledger records rejections and deferrals, not only admissions. A rejected
proposal that resurfaces should meet its own prior rejection rather than a
blank page, and a later run that overturns an admitted change appends to the
same entry rather than starting a new story.

## The precedent that already works

`skills/kernel-wiki/wiki/mi400/mi400-corrections-ledger.md` is this loop,
applied to one layer, running today. It records what the knowledge base
asserted, what contradicted it, who found it, and how it resolved —
including corrections found by independent review of an earlier batch, which
is the loop catching its own output.

Two properties are worth copying rather than reinventing:

- **The contradiction is recorded, not just the fix.** An entry that only
  says what the page now claims cannot tell a later reader whether the
  current claim has already been challenged.
- **Resolution has states.** Open, resolved, and superseded are different,
  and an entry that never left "open" is information about the knowledge
  base rather than an oversight in the ledger.

Generalizing it is the work the reserved directories are for: the knowledge
layer corrects itself today, while a skill that produced a wrong capture or
a workflow that produced an unreviewable result has nowhere to record it.
