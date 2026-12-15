# Proposal: automatic goal, round progress and single-loop advancement

Status: user-authorized implementation trial, not admitted. Motivating evidence: the human reports that the single loop fails to set its runtime goal, does not track each round's code modifications, and stalls until a human operates the controller.

The prior implementation froze a file state machine, spawned optimizers and described root actions in a prompt, but `mi_loop init` did not invoke DSH GoalService, and optimizer completion did not automatically start independent verification/settlement. Normal operation therefore still depended on model compliance or human takeover.

## Intended change

- After approved G0/G1 and functional G2, init creates or binds the root's same-objective DSH runtime goal. Never silently replace an unrelated goal, erase counters or rearm a human pause.
- Persist per-root, per-phase/per-round source-mutation hashes and candidate/profile/evidence/model/decision statuses in a separate progress projection and concise Markdown.
- A serialized event-driven host controller starts a fresh independent verifier after a frozen handoff, consumes only registered independent evidence, settles and starts the next confirmed different-model optimizer. It reacts to tool results, agent settlement and owned job settlement, without busy polling or a new permanent LLM role.
- Missing handoff/evidence triggers bounded same-round protocol repair, not a routine human question. Exhausted non-evidence rounds remain explicitly inconclusive and may advance only within original round/wall budgets; never fabricate ranking data or negative mechanisms.
- Restart requires a direct human resume before rearming persisted goals. Recover lost activations without interpreting interruption as successful completion. Permissions, GPU health, goal pause, wall/round caps and human acceptance remain boundaries.

## Evaluation

Freeze the existing 108 CPU unit and 9 scripted-model real DSH integration tests as compatibility baseline. Add deterministic tests for automatic goal creation/reuse/conflict, mutation tracking, optimizer->verification->settle->different optimizer with NO root model tool calls, duplicate signals, missing protocol outputs, owned jobs, pauses/budgets, and restart. Real DSH tests use scripted models and synthetic evidence and must not be described as GPU or scientific-performance validation.

GPU-backed end-to-end and comparative token/performance/quality evaluation remain required before admission. Internal-only, no actual GPU jobs or commits/pushes during this implementation.
