# Proposal: fold persistent roles into one main loop (trial)

**Status:** trial installed 2026-10-28, not admitted. Runs alongside the
multi-role design; nothing in the multi-role design was removed.

## Motivating evidence

The user observed in use that splitting the work across persistent roles
raises token cost and slows iteration. The structure explains it:

- **Every resident role loads the same rules.** The full launch prompt is about
  66K characters, `task-loop.md` 55K and `contracts.md` 35K. Five to seven
  resident roles each load them, and load them again after every compaction.
- **Each candidate crosses 3 task stages with many handoffs.** A D1–D3 card
  goes Architect → Implementor, followed by ACCEPT or REQUEST_CHANGE, the
  FROZEN handoff, Evidence's RECEIVED, a Lead-routed debug round, and an
  Architect triage verdict. Every hop writes a file, reads it back, wakes the
  receiver and rebuilds context.
- **Process overhead adds more:** an ACK from every session on each
  checkpoint change, a two-step feed to the Reviewer, at least 3 forced
  ideation subagents per round, and `mi-team:work` context for every member.

Reference: Anthropic, "When to fold subagents into your main agent loop"
(2026-10-22). It recommends keeping subagents only in three cases:

- measurable context bloat;
- parallel work in fresh, disposable contexts;
- tool-selection failure or conflicting instructions.

It also recommends splitting by context rather than by problem type, merging
specialists that chain on each other's output, keeping black-box
verification separate, and moving procedure into skills and hard limits into
tools.

## Change (trial)

1. **`prompts/kernel-loop-single.md`.** One main loop plans, designs,
   implements, analyzes and decides.
   - Planner, Architect, Implementor and Collector fold into that loop.
   - Only three kinds of subagent remain: a fresh **verifier** on a different
     route (golden, hidden gate, evidence timing), a fresh **Checkpoint
     Reviewer**, and disposable **workers** for parallel independent
     candidates or bulky parsing.
   - Long documents are loaded on demand.
   - **kernel-wiki first is mandatory:** hardware facts and hardware-specific
     levers come from kernel-wiki (`bottleneck_pmc.py`, `query.py`,
     `get_page.py`, `pmc_plan.py`, rocprof-report) and are logged in
     `records/wiki-basis.md`. A fact the wiki lacks is "unknown".
2. **Plugin, opt-in through the human marker `MI-SINGLE-LOOP`**
   (`singleLoopRootSessionIds` also works):
   - persistent teammates are refused;
   - the root agent's file tools and shell commands may not touch
     `records/sealed/` (the hidden gate set);
   - kernel-wiki lookups by the loop and its subagents are counted, and the
     required context shows the count, the latest lookups and a
     kernel-wiki-first reminder;
   - the intake gate applies unchanged.
   - Unit tests: 22/22.
2b. **Parallel worker branches** (2026-10-28, same day):
   - **Tools:** `mi_worker` creates a worktree, registers the branch in
     `records/branches/registry.json` and returns the worker prompt; the loop
     then starts the worker with `subagent(cwd=worktree)`. `mi_branch` records
     decisions, which makes them idempotent.
   - **Enforced by the plugin:**
     - one live worker per branch;
     - an active cap (`maxActiveWorkers`, default 6);
     - worker writes confined to its worktree and records;
     - workers kept out of `records/sealed/`.
   - **Branch table:** a required context entry, re-emitted after compaction.
     State comes from the registry, `result.json` and the worker's live
     status, and rows needing a decision are flagged.
   - **Fan-out/fan-in protocol and conflict rules** are written into the
     prompt (§4b). The full framework is
     [docs/single-loop-framework.md](../../docs/single-loop-framework.md).
   - **Tests:** unit tests 24/24 total; DSH integration 7/7 regression.
2c. **Phase 2 on the same main loop** (2026-10-28).
   - The integrator may now be the prototype author. This replaces the
     multi-role rule of a dedicated Integration Owner. Independence comes
     from:
     - the verifier rebuilding V0–V6 through the ATOM call path;
     - the Reviewer at G6;
     - mandatory evidence for Class B/C changes.
   - The deliverables follow ROCm/aiter#6689 and ROCm/ATOM#2643.
   - G6 requires golden alignment through ATOM's real call path:
     - golden-adapter replay of every Phase-1 case;
     - captured ATOM call classes mapped to golden cases;
     - fused/native agreement in both directions;
     - end-to-end checks.
   - Plugin: integration repositories (`integrationRepos`) stay read-only
     until the human sends `MI-PHASE2-APPROVED`. Unit test: 25/25 total.
3. **Native skills.** `kernel-wiki`, `rocprof-report` and `mi355-profiling`
   are linked into `~/.agents/skills`, so DSH lists them in every session and
   loads their content on demand (progressive disclosure). The MI450
   collection runbooks are not mounted.

What stays:

- the human gates (G0/G1, G5, corpus admission, Phase 2, G7);
- independence: the author never reads the hidden set, and the verifier owns
  gate and timing;
- evidence scope rules;
- GPU scheduling rules.

## Evaluation before admission

Follow the article's method:

1. Build a small end-to-end set:
   - about 10 tasks, including MI355X kernels with known outcomes;
   - rule cases from E01–E228: intake bypass, self-certification, cross-pass
     splicing, gate-FAIL flow, wiki-less hardware claims.
2. Run each task at least twice, single-loop versus multi-role, with the same
   models and budgets.
3. Measure:
   - tokens per task;
   - wall time from design to timed candidate;
   - quality: the best verified speed-up;
   - rule violations;
   - kernel-wiki use: lookups per design and the share of designs with a wiki
     basis table.
4. Inspect which tasks flipped, not just the score.

Keep a role as a subagent only where folding it scores worse.

Collected session logs (session-collect) supply the multi-role baseline
token profile.

## Known limits of the trial

- **Session-scoped lookup count.** The kernel-wiki lookup count is in memory
  and resets when DSH restarts; `records/wiki-basis.md` is the durable record.
- **Partial sealing.** Sealing covers the root agent's file tools and any
  shell command that names the directory, not every possible path.
- **No new harness tools.** Gate and timing tools (`gate_run`, `time_run`)
  are not yet harness tools; the verifier subagent does that work.
