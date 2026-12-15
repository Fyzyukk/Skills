# evaluation/

Whether the agent is getting better, measured the same way it measures
kernels: against a frozen baseline, with dispersion, on held-out cases.

Reserved. Nothing here is wired up yet.

| Path | Holds |
|---|---|
| `cases/` | Scenario cases the agent must handle correctly |
| `baselines/` | Frozen results a change is compared against |
| `runs/` | Recorded evaluation runs with their exact agent revision |

An improvement that cannot be evaluated is not an improvement; it is a
change. The distinction is the whole point of this directory.
