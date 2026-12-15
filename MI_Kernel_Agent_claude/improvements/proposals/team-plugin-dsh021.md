# Proposal: replace the 0.1.x continuity/auto-dispatch prototype with a lean DSH 0.2.1 team plugin — DRAFT

**Status: PROPOSED / INSTALLED IN THE LOCAL WEB PROFILE / NOT INDEPENDENTLY EVALUATED.**
Follow the [improvement loop](../../docs/rsi-loop.md) before admission.

## Motivating evidence (2026-10-19)

- After the user upgraded DSH to 0.2.1-rc.2, teammates disappeared: the
  profile's Agent Team packages were 0.1.6-alpha.2 and the new compatibility
  preflight disables them (`evaluatePluginCompatibility` → DISABLED on all
  three). The old team code also calls `subagents.startContinuable`, which no
  longer exists.
- The MI prototype (`agent/runtime/dsh-plugin.mjs`, `auto-dispatch.mjs`, …)
  calls the removed `startContinuable` and `toolFilter`.
- 0.2.1 natively provides a durable task board with a DAG, background
  `subagent` activations with completion notices, wake-on-message, and
  required runtime context that survives compaction. DSH's own Agent Team
  tests in the checkout: 5 files, 114 tests passed.

## Change

1. Profile: team packages linked to the checkout's 0.2.1 sources (backup at
   `a timestamped copy of the profile`); obsolete
   `backgroundMode` and the removed `agent-team-web-profile` dependency dropped.
2. New [team plugin](../../dsh_plugin/README.md): ready-task
   auto-dispatch by `mi-owner`, per-member required work context, and the
   `mi_candidate_pipeline` Lead tool.
3. The 0.1.x runtime pieces are marked legacy (not deleted) so earlier
   evidence and tests stay readable.
4. (2026-10-19, user requirement) **Lead-only dispatch**: teammates may only
   complete their own tasks and message the Lead (and their own subagents);
   they dispatch only to their own subagents. **Worktree isolation**:
   `mi_candidate_pipeline` creates `<repo>/worktrees/<candidate>` on
   `mi/<candidate>`; file-writing tools of a teammate and its subagents are
   confined to the write scopes of the teammate's in-progress tasks; every
   dispatch message names the worktree being handed over. Gate FAIL rounds are
   opened by the Lead with `mi_correctness_debug_round` (budget
   `maxDebugRounds`).
5. (2026-10-19, defect fix) **Team scope / opt-in.** The plugin acted on every
   Team in the DSH process, including another task's Team, which runs its own
   human-approved 0.1.x continuity adapter. After the 12:50 restart, that task's
   teammates would have been unable to write files or message peers. Now a Team
   opts in only when its board has an `mi-owner:`/`mi-stage:` task or its root
   is in `includeRootSessionIds`; roots in `excludeRootSessionIds` are never
   touched (no tools, context, dispatch or enforcement). The local profile
   excludes that task's root session. Unit test added (16/16);
   integration 5/5 after the change. That task itself was not modified.
6. (2026-10-19, user requirement + defect fix) **Use DSH's worktree
   service.** The first implementation ran plain `git worktree add` in the
   DSH host process. That is unconfined, and it **executes repository hooks**:
   a unit-test control confirms `post-checkout` runs.
   - Now the plugin prefers `ctx.worktrees`
     (`@deepseek-ai/dsh-experimental-worktree`, mounted in the local profile
     with `directory: worktrees`). It runs git through DSH's subprocess
     service under the caller's sandbox policy, with hooks and filters
     disabled.
   - The plugin adds what the service lacks:
     - it reuses an existing `mi/<candidate>` worktree;
     - it points the Lead at the repository for creation and restores the
       Lead's directory afterwards, because the service moves its caller;
     - it writes the exclude entry;
     - it moves the writer/debug owner (never Evidence) into the worktree on
       dispatch;
     - it denies `create_worktree` to teammates and their subagents.
   - The `create_worktree` model tool is not mounted.
   - Without the service, the fallback git path also disables hooks (empty
     `core.hooksPath`), fsmonitor and filters.
   - Path is now `<repo>/worktrees/mi/<candidate>`.
   - Unit tests 21/21:
     - the hook control fires, and the plugin's fallback does not run it;
     - Lead directory restore on the service path, reuse, writer cwd binding,
       teammate `create_worktree` denial.
   - Integration 7/7, including the **real `WorktreeService`**: the worktree
     was created via the service, no hook ran, the Lead's directory was
     unchanged, the main checkout stayed clean, and the pipeline completed.
   - No remove/cleanup API exists in either path; removal stays manual.

## Evidence so far

- Unit tests: `dsh_plugin/plugin.test.mjs`, 11/11 (pure policy; fake service
  for wiring; real temporary git repo for worktree creation).
- **DSH-level integration**, `dsh_plugin/tests/dsh-integration.spec.ts` run by
  `run-dsh-integration.ps1` against the real 0.2.1 agent loop, JSONL session
  persistence, subagent service, Agent Teams and Team tools (only the model is
  scripted), 2026-10-19 09:01, **4/4 passed**:
  1. full `mi_candidate_pipeline` with three distinct teammates (arch, impl,
     evid): design → writer → perf auto-dispatched and completed through real
     `team_task_update` tool calls; git worktree created on `mi/cand-a`; impl
     and evid wake messages contain `Worktree handoff: …worktrees/cand-a`; then
     `mi_correctness_debug_round` → debug (impl) → re-gate (evid) completed;
  2. a teammate's real `team_task_create`, `send_message` to a peer, and
     `team_task_update claim` were all denied with the plugin's reasons; board
     stayed empty;
  3. **compaction**: the Lead's runtime-context snapshot was replaced by a
     compaction message between two steps whose `mi-team:work` text is
     unchanged; the next request carried `MI team work` again (re-emitted
     only because of the compaction); also present with optional runtime
     context suppressed;
  4. **restart**: board created and a stage completed in process 1 with
     auto-dispatch off; process 2 on the same storage resumed the Lead, the
     plugin dispatched the ready task, the owner was cold-resumed and
     completed it; Lead context present after restart.
- An attempt before the restart ran the old code (Node caches the plugin
  module; a config change re-applies the plugin but does not reload edited
  source): no interception — a teammate created a task and wrote outside any
  scope. It was aborted and cleaned up.
- **Live GUI after the DSH Web restart (2026-10-19 12:50–13:20)**, three real
  `DeepSeek-V4.1-Flash` teammates (arch / impl / evid) on a dry-run protocol,
  scratch git repo under the Lead directory (removed afterwards):
  - **Restart recovery (real process):** the roster (probe, arch, impl, evid)
    and the board survived the restart; the new code's Lead context was
    present without any action.
  - `mi_candidate_pipeline` created `worktrees/cand-live2` on `mi/cand-live2`
    (excluded from the main checkout); design → writer → perf ran by automatic
    dispatch only; then `mi_correctness_debug_round` → debug (impl, same
    worktree) → re-gate (evid). 5/5 tasks completed without Lead nudging.
  - Every dispatch message carried `Worktree handoff: <absolute path>` and
    `You may write only inside: …`.
  - ALLOWED as expected: arch → design records; impl → worktree; impl's
    **subagent** → worktree subdirectory; evid → evidence records; owners
    completing their own tasks.
  - DENIED as expected, with the plugin's reasons: arch / impl / impl's
    subagent writing outside scope; evid writing into the worktree; arch
    `team_task_create`; impl `send_message` to evid; evid `claim`.
  - Observation: a repeated write to an existing file first hits DSH's
    read-before-overwrite policy (recoverable, not a scope denial).
  - Not exercised live: the debug-round budget refusal (covered by unit and
    integration tests).
- Live, on the user's GUI (cheap `DeepSeek-V4.1-Flash` teammate `probe`):
  1. teammate started two `subagent` children in one message; both completion
     notices arrived without polling; summary reached the Lead;
  2. a ready task tagged `mi-owner: probe` was reassigned and the teammate
     woken automatically, then completed it;
  3. a task blocked by another was dispatched automatically when its blocker
     completed;
  4. the Lead's `mi-team:work` context updated on every board change.
- Not yet exercised: a real `compaction-basic` summary on the GUI (the
  integration test uses the same surface-replacement mechanism as DSH's own
  team-identity test).

## Evaluation before admission

An independent party runs, against the frozen pre-change revision: one full
candidate (design → writer → perf with a gate FAIL → debug → re-gate) on an
approved task, measuring Lead interventions, idle time between stages, wrong
or duplicate assignments, and context accuracy after a forced compaction.
