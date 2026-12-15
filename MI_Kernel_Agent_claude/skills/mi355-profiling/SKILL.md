---
name: mi355-profiling
description: Profile a kernel on MI355X / MI350X (gfx950, CDNA4) — choosing between rocprofv3, rocprof-compute and rocprof-sys, making a timing trustworthy, proving the kernel actually ran, and placing it on a gfx950 roofline. Knowledge only; it runs nothing and touches no hardware.
---

# MI355X profiling (gfx950, CDNA4)

> **Public-sourced, unverified here.** Derived from [AMD-AGI/GEAK](https://github.com/AMD-AGI/GEAK)
> at commit `61222ab` (Apache-2.0), vendored under `references/`. Every number below
> cites the reference it came from. Nothing here was measured on this repository's
> hardware — see [PROVENANCE.md](PROVENANCE.md).

Methodology, not tooling. The collection skills arm registers and run
profilers; this decides **which** measurement to take and whether the one you
took means anything.

## Prerequisites

- ROCm with `rocprofv3`, `rocprof-compute`, `rocprof-sys` — all three sit on
  rocprofiler-sdk. Names changed in ROCm 6.3: Omniperf became `rocprof-compute`,
  Omnitrace became `rocprof-sys`. See [tooling_overview.md](references/tooling_overview.md).
- The gfx target, confirmed rather than assumed. It drives both the counter
  set and the roofline peaks, and **gfx942 (MI300X) and gfx950 (MI355X/MI350X)
  differ in both**.
- Clock control or at least clock monitoring (`rocm-smi` / `amd-smi`).

## Step 1 — pick the tool by the question

| Question | Tool | Reference |
|---|---|---|
| Compute- or bandwidth-bound? | `rocprof-compute` | [rocprof_compute_workflow.md](references/rocprof_compute_workflow.md), [roofline_on_mi.md](references/roofline_on_mi.md) |
| Which counter is pinned? | `rocprofv3` | [rocprofv3_counters.md](references/rocprofv3_counters.md), [reading_a_kernel_bottleneck.md](references/reading_a_kernel_bottleneck.md) |
| Where are the gaps and host stalls? | `rocprof-sys` | [trace_analysis.md](references/trace_analysis.md) |
| Is my tuned kernel the one running? | `rocprofv3 --kernel-trace` | [engagement_verification.md](references/engagement_verification.md) |

**Enumerate counters instead of reusing a list.** A counter present on gfx942
may be absent or renamed on gfx950 — use `-L` ([rocprofv3_counters.md](references/rocprofv3_counters.md)).

## Step 2 — make the timing trustworthy

A number that fails any of these is not evidence ([benchmarking_methodology.md](references/benchmarking_methodology.md)):

1. **Warm.** Discard cold runs — they measure clock ramp and cache fill.
2. **Repeated.** `REPEATS=7` is the upstream standard, median-of-3 the floor.
   Report **median and spread**, never a single number.
3. **Inside a noise band.** A delta within **~0.5% end-to-end is not a result.**
4. **Clocks controlled, or at least monitored.** Reject a run where the clock
   drifted between reference and candidate.
5. **A/B in the same session, non-overlapping.** Reference then candidate,
   back to back, same process, same clocks. **Never compare across sessions,
   boxes, or days.**

**Profile in a separate pass from the one you time.** Tracing and counter
collection perturb timing; a traced run is a diagnosis, not a measurement.

### The one exception

An isolated single-kernel sweep across many build variants reports the
**minimum over interleaved replays**, not the median. That is a sweep for the
best achievable configuration, not an end-to-end claim
([benchmarking_methodology.md](references/benchmarking_methodology.md)).

## Step 3 — prove the kernel actually ran

**The most common reason a tuned kernel shows no speedup is that it never
ran** ([engagement_verification.md](references/engagement_verification.md)). Prove dispatch before trusting any A/B:

```bash
export AITER_LOG_TUNED_CONFIG=1
export AITER_LOG_MORE=1
# run the warm server, then:
grep -c 'is tuned on cu_num' server.log     # must be > 0
```

For a custom kernel, look for **your** kernel name in `rocprofv3 --kernel-trace`.

**PyTorch TunableOp and `HIPBLASLT_TUNING_FILE` get zero engagement under
sglang / vllm / aiter**, because aiter bypasses PyTorch dispatch. A tuning
file that is never read produces a perfectly reproducible number about the
wrong code.

## Step 4 — place it on the roofline

Build the roof **empirically**; the datasheet line sits above what the box
achieves ([roofline_on_mi.md](references/roofline_on_mi.md)):

```bash
rocprof-compute profile --name myrun --roof-only -- python bench.py
rocprof-compute analyze -p workloads/myrun/MI350X/ --roofline-data-type FP16
```

Output lands in a **SoC-named** directory, so a run profiled on one part sits
beside one profiled on another. **The path is not the identity** — record the
part with the result.

### gfx950 roofs and ridge points

Datasheet anchors for MI355X / MI350X — 256 CU, 1024 matrix cores, HBM3E
**8.0 TB/s**, 288 GB ([roofline_on_mi.md](references/roofline_on_mi.md)):

| dtype | compute roof | ridge (peak ÷ HBM) |
|---|---|---|
| FP16 / BF16 | 2.5 PF | ≈ 312 FLOP/byte |
| FP8 | 5 PF | ≈ 625 FLOP/byte |
| FP6 / FP4 | 10 PF | ≈ 1250 FLOP/byte |

**TF32 is removed on gfx950.** A pipeline that assumed it silently falls back.

## Reading the results

- **On the sloped roof** → bandwidth-bound. Raise arithmetic intensity: fuse
  epilogues, larger `BLOCK_K`, reuse in L2. A smaller dtype moves you to a
  *different* roof and shifts the ridge.
- **On the flat roof** → compute-bound. Only a lower-precision path or a
  better MFMA-shaped kernel helps.
- **Neither, and well below both** → latency- or occupancy-bound. Go to the
  counter decision flow in [reading_a_kernel_bottleneck.md](references/reading_a_kernel_bottleneck.md).

### What differs from MI300X

The contrast is the point, so it is kept rather than stripped:

| | MI300X (gfx942) | MI355X / MI350X (gfx950) |
|---|---|---|
| CUs | 304 @ 2.1 GHz boost | 256, 1024 matrix cores |
| HBM | HBM3, 5.325 TB/s | HBM3E, **8.0 TB/s**, 288 GB |
| FP16/BF16 roof | 1307 TF | **2.5 PF** |
| TF32 | present | **removed** |
| FP6 / FP4 | — | **10 PF** |

**The ridge point is higher on gfx950, so more kernels land bandwidth-bound.**
Cutting bytes — lower precision, fusion, L2 reuse — pays more here than it did
on MI300X. That is the single most consequential difference for deciding what
to optimise.

### What this cannot measure

- **Whether the peak is achievable.** Roofs here are datasheet anchors. The
  empirical roof from `--roof-only` is the honest ceiling, and it sits lower.
- **Sustained clock.** Boost is a ceiling, not a rate. Compute achieved
  TFLOP/s from **measured time**, never from an assumed clock.
- **Anything about gfx1250.** This skill covers gfx942 and gfx950 only. MI450
  collection lives in the `mi450-*` skills and its counter definitions do not
  transfer.

## Checklist

- [ ] gfx target confirmed, not assumed
- [ ] Counters enumerated with `-L` on **this** target
- [ ] Timing pass separate from the traced pass
- [ ] Warm, `REPEATS=7`, median **and** spread reported
- [ ] Delta clears the ~0.5% noise band
- [ ] Clocks locked, or drift monitored and the run rejected on drift
- [ ] A/B same session, non-overlapping
- [ ] Engagement proven before the A/B was trusted
- [ ] Roofline built with `--roof-only`, compared against the empirical roof
- [ ] Part recorded alongside the result, not inferred from the output path
