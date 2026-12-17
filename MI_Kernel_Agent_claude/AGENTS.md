# AGENTS.md — repository invariants

Entry point for coding agents working in this repository. Keep it short:
long procedures belong in skills and `docs/`; only invariants that always
hold belong here.

`CLAUDE.md` points at this file. They previously diverged while one claimed
to be an identical copy of the other, so there is now one source.

## What this repository is

An agent that improves GPU kernels and revises itself from the evidence its
runs produce. `skills/kernel-wiki` is one component — the knowledge one —
not the subject. See [README](README.md) and
[docs/architecture.md](docs/architecture.md).

## Invariants

- **Know which repository you are in.** This public copy holds the agent's
  design only. Captures, binaries, hardware knowledge, and derived
  confidential material belong to the internal repository and are not
  published. A code playground URL is not publication authority.
- **Evidence carries its scope.** Every performance claim names its code,
  binary, workload, environment, measurement protocol, and supporting
  evidence. A claim without them is not a claim.
- **Check a capture before computing from it.** Missing data and
  uncomputable metrics stay explicit. Missing is not zero, and
  "defined but not collected" is a distinct third state.
- **No fabrication.** `event_name: null` means unknown. An unbound counter
  stays unbound. Do not invent a selector or an encoding.
- **Refusal is a result.** Report what is missing, why, and what would close
  the gap, rather than producing a hedged estimate.
- **A negative claim carries its scope.** "X does not exist" names the sources
  searched and the terms used. Not-found and not-looked-for are different
  states — the same distinction as "missing" vs "defined but not collected"
  above. When a concept may be encoded under another name — a latency as a
  level counter, a window violation as a timeout, divergence as an EXEC-mask
  change — searching the literal term is not a search.
- **Implementation does not certify itself.** Acceptance evidence comes from
  something that did not author the change.
- **Intake cannot be bypassed.** A kernel task's first response is
  [intake only](agent/loop/task-loop.md#1-intake-first); no teammate,
  delegation, task, worktree, build, kernel run, benchmark or profile happens
  before the **human** approves G0/G1 bound to exact revisions. Approval comes
  only from the human, never from an agent, teammate or summary. In a DSH 0.2.1
  Team the [mi-kernel-team plugin](dsh_plugin/README.md) enforces this for a
  session whose human launch message carries `MI-INTAKE`, until the human sends
  `MI-G0G1-APPROVED: <exact revisions>`.
- **A worktree is not a machine.** Separate checkouts do not separate GPUs,
  clocks, global device state, or shared caches. Comparable measurements on
  one device serialize. Unknown is not idle.
- **Do not disturb other tenants.** Do not terminate others' jobs, change
  clocks, voltage, registers, or global profiling state, install, reboot, or
  push without authorization. A command existing in a skill is not approval
  to run it.
- **Check wrappers for side effects** — automatic cleanup, installation,
  register writes, persistent clock changes — before reuse.
- **Bulk evidence stays out of Git.** Record hash, location, retention, and
  backup owner in `evidence/`; keep the artifact in private storage.

## Changing the agent

A change to the agent's knowledge, skills, workflows, or policies follows
[the improvement loop](docs/rsi-loop.md): motivating evidence, a proposal, an
evaluation against a frozen baseline, then admission. Discussion of a change
is not admission of it.

## Entry points

| Task | Start at |
|---|---|
| Design and layering | [docs/architecture.md](docs/architecture.md) |
| Changing the agent | [docs/rsi-loop.md](docs/rsi-loop.md) |
| Capture analysis constraints | `docs/agent-flow.md` — internal, not published |
| Multi-role kernel work | [agent/](agent/README.md) |
| DSH team plugin and its install | [dsh_plugin/README.md](dsh_plugin/README.md) |
| Single loop on hosts without Node ≥22 (python ledger + driver, trial) | [agent/loop/portable-py/README.md](agent/loop/portable-py/README.md) |
| Single loop in Claude Code, gfx950 GEMM (trial, branch `claude-code-flow`) | [docs/claude-code-flow.md](docs/claude-code-flow.md); root procedure [skills/kernel-loop/SKILL.md](skills/kernel-loop/SKILL.md) |
| Single loop in Pi, gfx1250 or gfx950 GEMM (trial) | [docs/pi-flow.md](docs/pi-flow.md); root procedure [skills/pi-kernel-loop/SKILL.md](skills/pi-kernel-loop/SKILL.md) |
| Hardware knowledge | [kernel-wiki](skills/kernel-wiki/SKILL.md): use `--arch gfx1250` or `--arch gfx950`; do not publish before the owner decides (first invariant above). |

**These invariants also need to reach the actual task workspace.** An agent
started from a separate checkout does not read this file.
