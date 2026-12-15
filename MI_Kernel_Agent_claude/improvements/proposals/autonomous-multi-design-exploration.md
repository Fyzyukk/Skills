# Proposal: bounded autonomous multi-design kernel exploration — DRAFT

**Status: PROPOSED / NOT INSTALLED / NOT INDEPENDENTLY EVALUATED.** Human direction: after one G0/G1 approval, the agent should explore distinct kernel designs with simultaneous writer and independent evidence branches **without requesting a human choice every round**. This approves changing the design/launch contracts, not a live GPU run, new budget/provider permission, publication or automatic installation of a DSH scheduler. Follow the [improvement loop](../../docs/rsi-loop.md) before claiming admission.

**Status note (2026-10-19):** the DSH 0.1.x auto-dispatch adapter, role/Lead ledgers and seal referenced below are legacy; with DSH 0.2.1 the dispatch half of this proposal is carried by the Team task board + [mi-kernel-team plugin](../../dsh_plugin/README.md) (see [team-plugin-dsh021](team-plugin-dsh021.md)). The text below is kept as proposed.

## Baseline and change

Previous [parallelism guidance](../../agent/policies/parallelism.md) allowed several candidates but also said hand-written ASM/complex lane work should not fan out, and the [task loop](../../agent/loop/task-loop.md) read as a singular hypothesis/implementation/verification sequence. Freeze an **approved pre-change private revision** before comparing; this dirty checkout is not a frozen baseline.

Proposed [rolling candidate pipeline](../../agent/loop/autonomous-exploration.md) and
[CPU-only readiness helper](../../agent/runtime/exploration-planner.mjs)
plus opt-in [DSH auto-dispatch adapter](../../agent/runtime/auto-dispatch.mjs): Architect prepares multiple mechanistically distinct D1–D3 cards in parallel; Lead automatically checks in-scope completeness/budget and releases each ready card immediately; Implementor gives every approved design its own writer/worktree, brings each candidate up to a correctly running program and keeps per-iteration actual prompt/log/source history; Evidence Owner runs one pre-timing hidden gate and the performance work per `FROZEN` candidate under one physical resource authority, keeping correctness and measurement reports separate (role split amended by [implementor-bring-up-triage](implementor-bring-up-triage.md)). Lead starts next eligible work whenever one branch settles (no batch barrier). One Reviewer judges only proposed checkpoint exits, not each code tweak. G5, private corpus admission, Phase-2 permission and G7 remain separate human gates; unknown GPU locks mean CPU parallelism with serial supervised GPU, not an imaginary parallel device.

## Frozen evaluation before admission

1. Offline [E188–E196](../../evaluation/cases/kernel-team.md): 3 orthogonal cards with 2 writer slots, early per-candidate release while unrelated sibling runs, private V0–V6 per binary, fallback GPU serialism, reserved verification budget, no filler variants, complex independent ASM writers, and no per-iteration human approval. Also replay E07 self-certification and E23 exact G5 approval as negative controls.
2. First run `node agent/runtime/exploration-planner.test.mjs` for offline
   readiness/budget/self-certification/GPU queue negative controls; this
   policy function does **not** launch jobs. On a dedicated **approved** DSH
   profile, actually run at least two CPU-only independent designs/writers/
   verification-prep branches with disjoint worktrees, finite model budget and logged child IDs; verify Lead/role ledgers, resume/compaction and early handoff. This is **not done by writing documentation**. An authorized GPU experiment later needs tested locks and noise control.
3. Compare human interruptions, parallel overlap, model/compile/GPU costs, valid completed candidates, invalid promotions and time to G4 against the frozen baseline. No gain can be claimed from simply increasing attempted variants or treating writer self-tests as independent PASS.

Until independent evaluation and admission, these are explicit reusable **workflow instructions** and cases, not an installed auto-spawn daemon, GPU scheduler or permission to edit aiter. A safe run can proceed inside already approved scope; any missing route, privilege, budget or real resource lock still fails closed.
