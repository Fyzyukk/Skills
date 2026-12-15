# Proposal: design-space rounds so the Architect explores in parallel — DRAFT

**Status: PROPOSED / plugin code + docs changed in the working tree / NOT
INDEPENDENTLY EVALUATED.** Follow the [improvement loop](../../docs/rsi-loop.md)
before admission.

## Motivating evidence

User observation (2026-10-19): the design/architecture teammate almost never
explores alternative optimizations in parallel, so its subagents stay idle.
A review of the agent docs and loop found mechanical causes, not model
laziness:

1. The unit of parallelism was the *candidate*, and candidates/hypotheses were
   chosen by the Lead before any design task existed
   (`autonomous-exploration.md` candidate definition; Lead "selects a diverse
   set" in `task-loop.md` §6 and the launch prompt §9; `mi_candidate_pipeline`
   required a hypothesis and created one design task per candidate). Divergent
   exploration had no task, owner or artifact.
2. Only a convergent, expensive per-candidate D1–D3 card existed; no sketch tier.
3. One-sided anti-filler rules ("never invent a second design", "if only one
   feasible design exists…") repeated four times, with no requirement to show
   the considered set; G0/G1 set only *maximum* design concurrency.
4. ATT-first made ideation wait for the serial, node-exclusive profiler queue.
5. No Architect fan-out protocol; default `fork` children inherit the favourite.
6. Refill only after a candidate settled (one-in-one-out ⇒ serial).
7. The plugin's Lead-only tasks + write scopes left the Architect nowhere to
   record cross-candidate exploration.
8. No evaluation case could detect any of this.

## Change

- **Plugin** ([dsh_plugin](../../dsh_plugin/README.md)):
  - `mi_design_round(round, objective, architect, …)` creates an ideation task
    (write scope `records/design-space/<round>`).
  - Completing it is **gated**: ≥ `minDesignFamilies` (4) considered families
    including rejected ones, ≥ `minDesignAxes` (3) distinct axes, ≥ 1 SKETCHED,
    `## Ranking`, `## Red-team`, and ≥ `minIdeationSubagents` (3) subagents
    started by the Architect since dispatch.
  - `mi_candidate_pipeline(sketch: "<round>/F<n>")` records provenance; the
    design task promotes the sketch to a full card and may split D1/D2/D3
    sub-analyses across subagents.
  - The Lead context shows design-pipeline depth and asks for a round when
    design is not ahead of implementation.
  - `sketch` is optional provenance. When given, it must name a SKETCHED
    family of a completed round; REJECTED and NEEDS-DIAGNOSIS families are
    refused.
  - **Intake cannot be bypassed (user requirement, 2026-10-19).** The user
    asked that preliminary design be completed before the loop. They then
    decided the existing intake design is sufficient as that preliminary
    design, provided it cannot be bypassed. A briefly added "G2D"
    design-round entry gate, which required a sketch, was therefore
    withdrawn. Before this change intake was prompt-only (task-loop §1,
    launch prompt §2), and nothing stopped a Lead from spawning a team.
    - Now a session whose **human** launch message carries `MI-INTAKE`
      blocks the Lead's team-building and delegation tools until the
      **human** sends `MI-G0G1-APPROVED: <exact revisions>`. The blocked
      tools are spawn/replace teammate, subagent/fork/workflow, task and
      worktree creation, and the `mi_*` tools.
    - Only host-attested human messages count (`source.kind === 'user'`,
      the authority DSH's goal tools use).
    - `MI-G0G1-REVOKED` closes the gate again.
    - The repository AGENTS.md gains the "Intake cannot be bypassed"
      invariant. The launch prompts carry the marker and tell the Lead to
      put the invariants into the task-local AGENTS.md.
    - Shell commands are not intercepted (policy only).
- **Method**: [design-space template](../../agent/method/design-space.template.md)
  (sketch tier) and kernel-design changes; loop/policy/role/prompt docs and
  evaluation cases E220–E228 updated accordingly. E226–E228 now cover
  bypassing intake, forged approval, and carrying the intake invariant into
  the task workspace.

## Evidence so far

- Unit tests `dsh_plugin/plugin.test.mjs`: 19/19. They cover:
  - the breadth gate: missing file, one idea, variants of one axis, missing
    red-team, too few subagents, unknown window;
  - provenance and the Lead hint;
  - team scope;
  - sketch provenance;
  - intake: marker and approval only from human messages, an approval sent
    before the marker does not count, revoke, a forged agent-message approval
    is ignored, the excluded root is never gated.
- DSH-level integration (real 0.2.1 services, scripted model): 6/6.
  - A real Architect's first `team_task_update complete` on an ideation task
    was denied ("only 1 considered families"); the retry passed once a
    four-family, four-axis map existed.
  - A sketch from an open round and a REJECTED family were refused; a
    SKETCHED family was accepted.
  - Intake on a real root session:
    - `spawn_teammate` was denied after the human's `MI-INTAKE` message;
    - a `MI-G0G1-APPROVED` sent as an agent relay message did not open the
      gate, and no teammate existed afterwards;
    - after the human's approval message the teammate was spawned;
    - a root without the marker was not gated.
- Live GUI: **pending a DSH Web restart** (Node caches the plugin module).

## Evaluation before admission

Against the frozen pre-change revision, on one approved optimization task with
the same models and budgets, measure per design round: distinct mechanism
families and axes considered, subagents started by the Architect and their
overlap, time from round start to first sketch versus the ATT queue, number of
candidates whose sketch was promoted, idle writer time waiting for a design,
and the share of selected candidates later rejected for reasons the map had
already listed. Admission needs more distinct families and less idle writer
time without lower candidate quality (gate PASS rate, measured gains).
