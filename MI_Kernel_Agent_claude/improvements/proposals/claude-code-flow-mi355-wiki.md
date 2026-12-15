# Proposal: an mi355 kernel-wiki and a Claude Code host for the single loop

**Status:** user-requested, **not admitted** (2026-11-25). CPU tests and one
small host smoke test only; no round has been run with real models and
nothing has run on a GPU. No improvement is claimed. Builds on
[portable-py](../../agent/loop/portable-py/README.md) and its
[claude-fanout flow](../../agent/loop/portable-py/claude-flow.md).

## What is wrong now

- **The portable loop cannot take a wiki receipt in this repository.**
  `loop_cli.py receipt --kind wiki` runs `skills/kernel-wiki/scripts/query.py`,
  which is not in this copy. Evidence: at `61a9e43`,
  `python3 agent/loop/portable-py/test_loop.py` skips every test marked
  `needs_wiki` (6 of 13), and a handoff is refused without a wiki receipt, so
  no round can complete.
- **`receipt` defaults to `--arch mi400`**, for which this copy has no pages,
  while the only vendored method skill (`mi355-profiling`) is gfx950.
- **The Claude Code path is examples only**
  (`agent/loop/host-examples/`, Node), with no agent definitions, no root
  procedure as a skill, and a stated inability to tell actors apart in an
  interactive session.

## What changes, and where

| Path | Change |
|---|---|
| `skills/mi355-gemm-optimization/` | New. The user's gfx950 OPUS GEMM skill: 12 reference pages, five GPU-free check scripts, an iteration-log template. One cross reference corrected (`03` §4 last row: `04` §6 → §7) |
| `skills/kernel-wiki/` | New. `scripts/query.py` (search / `page:` / `symptom:`), `wiki/sources.json`, `wiki/glossary.json`, `wiki/mi355/corrections-ledger.md`, tests. Pages are sections of the two mi355 skills; nothing is copied |
| `agent/loop/portable-py/loop_cli.py` | `receipt`: arch from config `arch`, cross-arch refused when pinned, wiki default otherwise; usage text. State schema unchanged |
| `bin/lc` | New. Front end to `loop_cli.py` using a per-checkout pointer `tasks/.active-loop.json` |
| `.claude/agents/`, `.claude/hooks/`, `.claude/settings.json`, `.claude/skills/` (symlinks) | New. Optimizer / worker / verifier definitions; role gate and root Stop hook |
| `skills/kernel-loop/` | New. Root procedure, record templates, tests |
| `docs/claude-code-flow.md` | New. Usage, mapping, verification status, limits |

## Expected effect, and what it invalidates

- A handoff and a verdict become reachable in this repository for gfx950 GEMM
  tasks; receipts carry page ids and caveat markers.
- Role separation in an interactive Claude Code root is enforced for file
  tools and text-matched shell commands instead of by prompt only.
- **Invalidates:** the statements in `README.md`, `AGENTS.md` and
  `portable-py/README.md` that hardware knowledge is absent from this copy.
  `AGENTS.md` still says hardware knowledge is not published here; the mi355
  skill cites internal bandwidth notes. **Where this branch may be pushed is
  the owner's decision and is not made by this proposal.**
- Does not affect the DSH plugin, `loop-cli.mjs`, or the rotating-model flow.

## Evaluation (chosen before any result)

Baseline: `61a9e43` with the same task input.

1. **Motivating case:** one gfx950 GEMM kernel family with an existing
   functional kernel, `bootstrap` plus two rounds, in an interactive Claude
   Code root. Pass: `bin/lc check` reports no violations; every actor has its
   own receipts; verdicts are bound to the handed-off sha; the baseline cannot
   complete round 0.
2. **Role gate:** during that run, an optimizer attempt to read
   `records/sealed/` and a verifier attempt to edit kernel source are both
   refused and visible in the transcript.
3. **A case the change must not affect:** `node --test dsh_plugin/*.test.mjs`
   gives the same result before and after.
4. **Wiki quality:** for ten symptoms taken from real ATT summaries, whether
   the top `symptom:` row names the mechanism a human reviewer picks. Recorded
   as a count, not as a pass.

Whether verified kernel latency improves faster than a single long context is
not evaluated here and is not claimed.

## Evidence so far (2026-11-25)

See the verification table in
[docs/claude-code-flow.md](../../docs/claude-code-flow.md#5-验证状态2026-11-25):
25 CPU tests pass; skill discovery, agent registration and `agent_type` in
hook input were observed once on Claude Code v2.1.331. Item 3 was run:
`node --test dsh_plugin/*.test.mjs` gives 246 pass, 0 fail both at `61a9e43`
and with this change (Node v26.13.1). Evaluation items 1, 2 and 4 are not
done.
