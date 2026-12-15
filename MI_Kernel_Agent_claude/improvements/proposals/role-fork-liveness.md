# Proposal: fork-subagent liveness rule and route fallback for implementation/measurement roles

- **Status:** **admitted 2026-09-29 by human decision** ("apply fix", stage-1 intake). Applied to
  `agent/policies/parallelism.md` §5 (liveness bullet) and §8 (anti-pattern). Ledger: `improvements/ledger.md` — internal, not published.
  The launch-prompt text is carried by role prompts; the evaluation below remains open.
- **Date:** 2026-09-29
- **Scope:** `agent/policies/parallelism.md` (fan-out rules), `agent/roles/contracts.md` §2 (Implementation and
  Measurement rows), `prompts/kernel-team-launch.md` §4 "Decompose and parallelize".

## Motivating evidence (run stage0-pmc-calib-20260928)
- Round 1 (Kimi-K3 implementer): L4-wave lost 4 fork subagents (2 died while writing source, 1 misread, 1 died mid-analysis), L1 lost 1. The lane was finished by the implementer directly.
- Round 2: both Kimi-K3 implementation forks produced **no file in 20+ minutes**, and a restart fork failed too. The Kimi-K3 implementer's own session stopped twice. The DeepSeek-V4.1-Flash replacement failed twice mid-turn. glm-5.3 then finished both lanes directly, with no forks, in ~75 min.
- Round 2 profiling: both Kimi-K3 parsing forks failed, and the Kimi profiler failed. The glm-5.3 replacement evaluated R2-lds directly.
- The failures were silent: forks are not addressable by message. The owner and the lead found them only by polling the filesystem.
- Evidence: `stage0_work/impl/round2/subagents.md`, `stage0_work/profile/round2/subagents.md`, `stage0_work/LEAD_DECISIONS.md` D15–D17, session logs in `stage0_work/collect/stage0-pmc-calib-20260928/round2/sessions/`.

## Change
1. **Liveness rule for fork subagents:** a fork must write a first artifact (skeleton source, notes, or a gate stub) in its output scope within **10 minutes**, then at least one file every **15 minutes**. The owner checks mtimes. If a fork misses either deadline, the owner records it as failed, stops it, and does the lane itself. Restarting the same route is not the default.
2. **Fan-out by task type:** do not fork source-writing or evaluation of a single complex lane. Fork only independent, mostly-read work (e.g. parsing many lanes where each is small). A lane with hand-written asm is done by the owner.
3. **Route fallback is a human decision.** When a teammate's route fails twice, the lead asks the human which route to use (as done for D15–D17). The lead records the choice as a lead decision and replaces the teammate on the same name.
4. **Write-early rule:** role prompts require writing partial results to disk as work proceeds, so an interrupted session hands over state.

## Expected effect
Lanes stop waiting on dead forks: detection within about 10 minutes instead of 20–60+. Route changes happen sooner and are recorded.

## Evaluation
Next team run: count fork stalls detected by the rule vs. found late by the lead, and the time from stall to recovery. The run passes if no stall goes undetected for more than 15 minutes.

## Frozen baseline
`agent/policies/parallelism.md`, `agent/roles/contracts.md`, `prompts/kernel-team-launch.md` as of 2026-09-29 (after the admitted role-kernel-wiki-query change).
