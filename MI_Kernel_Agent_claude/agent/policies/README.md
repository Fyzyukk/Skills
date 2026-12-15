# agent/policies/

What bounds a run.

| File | Holds |
|---|---|
| [`change-classes.md`](change-classes.md) | Which kernel edits are self-serve, which need both verifiers, which return for re-approval |
| [`parallelism.md`](parallelism.md) | Teammate subagent fan-out, per-branch early handoff and dependency-aware convergence |
| [`gpu-scheduling.md`](gpu-scheduling.md) | Concurrent single-card tests on distinct idle GPUs; node-exclusive rocprofv3 and multi-GPU jobs |

Stopping rules and budget caps currently live with the loop in
[`../loop/task-loop.md`](../loop/task-loop.md). They belong here once there is
more than one consumer of them.
