# agent/method/

How results are judged.

| File | Holds |
|---|---|
| [`performance.md`](performance.md) | Roofline definitions, measurement protocol, evidence constraints |
| [`att-first-diagnosis.md`](att-first-diagnosis.md) | Optimization diagnosis order: bounded ATT first, competing-hypothesis PMC next, same-arch wiki and scoped Implementor recommendation; fallback is explicit |
| [`kernel-design.md`](kernel-design.md) | Per-candidate pre-build D1–D3 mathematical/numerical equivalence, architecture/workload resource forecast and producer–consumer DAG |
| [`kernel-design.template.md`](kernel-design.template.md) | Blank candidate design handoff, prediction-versus-emitted-code reconciliation and independent falsifier fields |
| [`iteration-evidence.md`](iteration-evidence.md) | Implementor per-optimization-round delivered prompt, kernel A/B source, build/tool/session raw log snapshot and Collector completeness handshake |
| [`verifier-test-construction.md`](verifier-test-construction.md) | Operator-independent V0–V6 acceptance suite construction (golden established once per frozen spec revision; public golden cases + hidden gate set), independent oracle, private changing inputs and per-element verdicts; **contract, not an installed generator** |
| [`verifier-test-plan.template.md`](verifier-test-plan.template.md) | Blank private-task acceptance plan (suite revision, dev/hidden split, invalidation records) and per-candidate pre-timing gate matrix; no hidden input bytes or real traces belong here |
| `agent/method/asm-diagnostics.md` — internal, not published | Opus post-compile ASM, arch-specific gfx950/gfx1250 checks and primitive-effect handoff |
| `agent/method/asm_effect_check.py` — internal, not published | Bounded offline A/B opcode-effect check on hashed emitted `.s` (not correctness/race/performance certification) |
| [`parameterization.md`](parameterization.md) | Tunable axes, extension envelopes, tuning-space pruning |

These are judgement criteria, not bounds on a run — which is why they are
separate from [`../policies/`](../policies/README.md). A policy says what a
run may do; a method says whether what it produced counts.
