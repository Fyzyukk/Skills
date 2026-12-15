# GPU resource scopes: concurrent single-card tests, exclusive profilers — DRAFT

This is a scheduling contract, **not** an implemented lock or permission.
Implementor bring-up and correctness-debug runs (single-card compile-and-run
checks, the required preliminary public-golden debug once the golden is
established, and public-golden reproduction on its own reservation; no
rocprof/ATT/PMC, no ranking timing) and the Independent
Evidence Owner's pre-timing gate and timing runs share **one per-card
scheduler** and the same reporting rules
([bring-up-and-triage](./bring-up-and-triage.md)). The Evidence Owner owns
`node-exclusive` profiler and multi-GPU jobs and the timing protocol in both
phases. Without a verified per-card lock, all GPU work — bring-up and perf —
is serial under that one scheduler. A worktree and an idle probe do not
reserve hardware.

## Resource classes on one node

| Class | Examples | Admission | Concurrent work on that node |
|---|---|---|---|
| `single-gpu` | Correctness/functional tests and ordinary **unprofiled** single-GPU benchmarks | One explicitly identified idle GPU, an enforceable exclusive **per-GPU** reservation and compatible **shared node** admission | Other `single-gpu` jobs on distinct, independently idle GPUs may run concurrently; never two jobs on the same GPU |
| `node-exclusive` | Any `rocprofv3` session (PMC/ATT, even if targeting one GPU), any multi-GPU test, and separately authorized global AGT/PM/clock/VMP operations | Exclusive node/host reservation plus all affected devices and required administrative permission | No other GPU job on that node until this job and its capture/cleanup settle; run these jobs serially |

For multi-node jobs, reserve each affected node in a fixed global order and
release only after the job actually terminates. Different physical nodes
with no shared resource can run independently if their own authority permits;
this rule does not invent a cluster-wide lock.

Acquire the node shared/exclusive admission **before** per-GPU reservations in
a fixed order, and reserve physical GPU identities (not an unverified local
ordinal). Record device/host ID, process, owner, job, branch ID, revision,
lock/lease token, start/end and mapping from visible to physical devices in
`records/resources.md`. A failed probe is `unknown`, not idle; a missing
reservation is not made real by a Markdown row. If a shared/exclusive node
scheduler, validated per-device idle probe and per-GPU lock honored by all
submitters do not exist, **do not enable parallel GPU tests**: fall back to a
single supervised serial owner or defer the affected measurement. Never
seize an apparently expired reservation without verifying the process state.

## The existing idle gate is node-wide, not per-device

The current `skills/mi450-pmc-collect/scripts/pmc_run.sh` and
`skills/mi450-att-collect/scripts/att_run.sh` use optional
`--require-idle-gpu` / `REQUIRE_IDLE_GPU=1`. Their `rocm-smi --showpids`
gate accepts only the literal `No KFD PIDs currently running`; **it does not
establish that GPU 1 is idle while GPU 0 is running** and it is not a lock.
Do not rename that gate as a per-GPU check or turn it off to claim per-device
isolation. For `node-exclusive` rocprof use it as an extra fail-closed probe,
not as the reservation itself. The `single-gpu` path needs a *separately
validated* per-device probe and enforced lock/scheduler before the intended
parallelism is real. An authorized plain single-GPU test must actually be
pinned to the reserved physical device; if mapping or binding is uncertain,
stop rather than infer which GPU it used.

## Evidence validity

A correctness test yields pass/fail, not a performance number. Parallel
unprofiled benchmarks on different GPUs can produce useful per-GPU evidence
**only after** the protocol has established that host load, power/thermal
sharing, caches, memory/fabric and other tenants do not invalidate its
comparison; record actual achieved environment and occupancy throughout.
Otherwise label timing contaminated/incomparable and rerun the candidate
under controlled serial conditions before a promotion claim. Never use
profiled time to rank performance. A newly appearing outside process that
cannot be ruled out is not harmless: make the affected measurement invalid.

The run `stage0-pmc-calib-20260928` recorded cross-session rocprofv3 counter
corruption with profiler sessions on different GPUs (`C-xgpu`); therefore
`node-exclusive` for rocprof is not an optimization preference but a
correctness guard. No test in this repository has verified a per-device gate,
shared/exclusive scheduler or parallel-benchmark comparability for every
node. These must be validated before making the above scheduling contract
an operational claim.
