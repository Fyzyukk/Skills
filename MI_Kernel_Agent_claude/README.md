# MI Kernel Agent

> **Pi trial, not admitted.** Use [Pi quickstart](../README.md) or
> [docs/pi-flow.md](docs/pi-flow.md). This checkout has separate gfx950 and
> gfx1250 methods and a shared wiki. It does **not** include the upstream
> internal `mi450-*` collectors, full wiki, or private workflows. The Pi
> project package runs no agents on load. Publishing requires owner approval.

> **Branch `claude-code-flow` (trial, not admitted).** Adds what the loop
> needs to run inside Claude Code for MI355X / gfx950 GEMM: an mi355
> `kernel-wiki`, the `mi355-gemm-optimization` skill, agent definitions, hooks
> and a `/kernel-loop` root procedure. Start at
> [docs/claude-code-flow.md](docs/claude-code-flow.md). This branch carries
> hardware knowledge the note above says is not published here: do not push it
> to a public remote before the owner decides.

An agent that improves GPU kernels, and whose own knowledge, skills, and
workflows improve from the evidence its runs produce.

The second half is the harder one, and it is the reason this repository
exists. A kernel agent that only optimizes kernels plateaus at whatever its
authors knew when they wrote it. One that also revises what it knows —
under the same evidence discipline it applies to performance claims — does
not.

## The two loops

| | Task loop | Improvement loop |
|---|---|---|
| Changes | A kernel and, when requested, a private kernel-generation corpus | The agent |
| Driven by | An approved kernel and/or corpus objective | Evidence a run produced |
| Succeeds when | The selected Phase-1 prototype/corpus deliverables pass their separate evidence and admission checks; optional Phase-2 integration has its own gates | The agent handles a case it previously failed |
| Defined in | [`agent/`](agent/README.md) | [`improvements/`](improvements/README.md) |
| Judged by | Phase gates, independent verification | [`evaluation/`](evaluation/README.md) |

A private training corpus is a **task-loop output**, not proof that the agent
or its model has improved. The improvement loop is not automatic and is not
meant to be. A change to the agent is admitted the same way a kernel change
is: by evidence, against a frozen baseline, reviewed by something that did
not author it.

## What already closes the loop

Two mechanisms exist and work today, which is why the framing is a
reorganization rather than a proposal:

- **Knowledge corrections.** `skills/kernel-wiki/wiki/mi400/mi400-corrections-ledger.md`
  records facts the knowledge base got wrong, who found them, and how they
  resolved. Review results re-enter the knowledge the agent runs on.
- **Workflow provenance.** `workflow/pr-review/` runs a real loop with cost
  accounting, provenance, validated-against records, and a standing list of
  its own known limitations.

What is missing is everything in the reserved directories below: the agent's
own definition, its evaluation, and an admission record for changes to
itself.

## Layout

Upstream design overview; some listed capabilities (including `mi450-*`,
`rocprof-report` and `helios*`) are internal-only and absent from this checkout.

```
├── .claude/               ← Claude Code host: agents, hooks, settings, skill symlinks   [branch claude-code-flow]
├── bin/lc                 ← front end to the portable ledger for the armed loop          [branch claude-code-flow]
├── agent/                 ← the agent: loop, roles, policies, method
├── dsh_plugin/            ← DSH 0.2.1 team plugin (task auto-dispatch, work context); install guide in its README
├── knowledge/aiter-kernel-zoo/ ← pinned aiter source/arch/PR inventory; not an admitted Opus port zoo
├── evaluation/            ← is the agent getting better?    [cases only]
├── improvements/          ← changes to the agent, and what was admitted [reserved]
├── evidence/              ← run and capture records                    [reserved]
├── skills/                ← capabilities
│   ├── kernel-wiki/       ← separate mi355 and mi455 indexes (default mi355)
│   ├── pi-kernel-loop/    ← Pi root procedure, roles and templates (pi-serial)
│   ├── mi455-gemm-optimization/ ← gfx1250 Wave32, WMMA, TDM, budgets and offline checks
│   ├── mi455-profiling/   ← gfx1250 bandwidth migration and counter planning
│   ├── kernel-loop/       ← root procedure for the single loop in Claude Code
│   ├── mi355-gemm-optimization/ ← gfx950 OPUS GEMM: hardware model, pipeline, symptom tables, check scripts
│   ├── mi450-pmc-collect/ ← counter collection
│   ├── mi450-att-collect/ ← instruction trace
│   ├── mi450-pm-capture/  ← telemetry capture
│   ├── mi450-clock-control/ ← clock and voltage control
│   ├── mi355-profiling/   ← profiling methodology, gfx950 (public source)
│   ├── rocprof-report/    ← rocprofv3 capture → kernel-wiki metrics → diagnosis report
│   ├── session-collect/   ← copy member session logs per role
│   ├── heliosr-config/
│   ├── heliosr-1p4g-config/
│   └── heliosp-perf-apply/
├── workflow/              ← multi-step automations
│   └── pr-review/         ← review loop with cost and provenance tracking
├── docs/                  ← architecture, the improvement loop, analysis constraints, design notes
├── prompts/               ← starter prompts
├── AGENTS.md              ← repository invariants and entry points
└── CLAUDE.md              ← pointer to AGENTS.md
```

Reserved directories carry a README stating their contract and nothing else.
They exist so the shape is visible before the content is.

## Where to start

| You want to | Read |
|---|---|
| Understand the design | [docs/architecture.md](docs/architecture.md) |
| Change the agent | [docs/rsi-loop.md](docs/rsi-loop.md) |
| Analyze a capture | `docs/agent-flow.md` — internal, not published |
| Run a multi-role kernel effort | [agent/](agent/README.md) |
| Use Pi (gfx1250 or gfx950) | [docs/pi-flow.md](docs/pi-flow.md), then `/skill:pi-kernel-loop` for intake |
| Port a GEMM to gfx1250 | [mi455-gemm-optimization](skills/mi455-gemm-optimization/SKILL.md) and [mi455-profiling](skills/mi455-profiling/SKILL.md) |
| Run the single loop in Claude Code (gfx950 GEMM) | [docs/claude-code-flow.md](docs/claude-code-flow.md), then `/kernel-loop` |
| Optimize a gfx950 GEMM kernel by hand | [skills/mi355-gemm-optimization/SKILL.md](skills/mi355-gemm-optimization/SKILL.md) |
| Install the DSH team plugin | [dsh_plugin/README.md](dsh_plugin/README.md) |
| Query hardware knowledge | [kernel-wiki](skills/kernel-wiki/SKILL.md) with `--arch gfx1250` or `--arch gfx950` |
| Browse aiter kernel sources by architecture and PR | `knowledge/aiter-kernel-zoo/` — internal, not published — inventory only, not validated Opus ports |
| Decide how to measure a kernel | [skills/mi355-profiling/SKILL.md](skills/mi355-profiling/SKILL.md) |
| Profile a kernel and write the diagnosis report | `skills/rocprof-report/SKILL.md` — internal, not published |

## Boundaries

Skills and prompts are advisory. Write permissions, GPU exclusivity, budget
caps, and approval checks are only real when a scheduler, an OS lock, a
hook, or CI enforces them. Where such a control is missing, reduce autonomy
or block the affected step.

Prototype acceptance, integration, and publication are three separately
authorized boundaries. A command existing in a skill does not mean the
operation is approved.
