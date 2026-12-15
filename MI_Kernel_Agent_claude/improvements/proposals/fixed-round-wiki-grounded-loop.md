# Proposal: fixed-round, wiki-grounded single loop

**Status:** temporary implementation, **not admitted** (2026-10-30). The
user authorized the change; the `mi_loop` / `mi_wiki` plugin tools are implemented with CPU-only tests. Nothing here has been validated on a GPU, and no
claim of a GPU-validated round is made. Builds on
[fold-roles-into-main-loop.md](fold-roles-into-main-loop.md); everything that
proposal kept stays.

## Motivating evidence

User observations from single-loop runs:

- **Goal drift.** The loop redefined what it was optimizing mid-run, or
  measured progress against a moving reference.
- **Reference-code rabbit holes.** Long reads of aiter/ATOM/CK and other
  kernels with no question from the current analysis behind them.
- **Unnecessary human questions.** "Which design next?", "no gain, continue?"
  and correctness-debug questions that the loop owned and the budget already
  answered.
- **Wiki use was advisory.** A lookup counter warns at zero, but nothing tied
  a design to the pinned arch's pages, and loading the skill counted as use.

The user asked for a fixed round, not more structure: no DAG expansion, no
per-round bureaucracy.

## Change

After the functional-correctness baseline (G2), each round is:

```
PROFILE ─► WIKI_ANALYSIS ─► IMPLEMENT_VERIFY ─► settle ─► PROFILE (next round)
```

1. **`mi_loop init`** (once) pins objective, gfx, spec, golden revision,
   native aiter/ATOM baseline identity, numeric per-bucket targets,
   `max_rounds` and the wall cap. Goal, spec and oracle are fixed for the
   run; only the performance champion may change. The native baseline is
   kept and targets are judged against it.
2. **PROFILE** — `mi_loop profile` binds a local profile artifact to the
   current champion's code identity, either observed or a documented
   "unavailable" fallback with its reason.
3. **WIKI_ANALYSIS** — `mi_loop analyze` requires receipts from the root,
   in the current round: a same-arch `mi_wiki` analysis page
   (hardware/bottleneck) and a search for existing optimization recipes.
   It may register documented gaps.
4. **IMPLEMENT_VERIFY** — a proposal (D1–D3 self-check), implementation
   (worker subagents allowed for mechanistically distinct designs), freeze,
   then evidence from a verifier registered by `mi_loop register_verifier`:
   a direct child that did not author the candidate. Only that verifier
   calls `mi_loop record_evidence` (correctness, measurement and profile
   verdicts, latencies).
5. **`mi_loop settle`** (root) consumes only independent evidence. The
   champion is updated or left unchanged. MET requires **every** expected
   target. If not met and budget and permission remain, the next round and
   its PROFILE start automatically, with no new human vote. `max_rounds` and
   the wall cap stop the run. A plateau triggers a structure review in the
   next analysis, not a question or a stop.
6. **`mi_loop status`** reports the run; **`mi_loop stop`** accepts only
   permission, safety, budget or human_pause.

**`mi_wiki`** is a local canonical-kernel-wiki retrieval tool (`search`,
`get_page`, `bottleneck`) with the pinned arch injected and receipts per actor
and per round.

- Loading a skill or running arbitrary command text does **not** grant a
  strict receipt.
- A fresh worker must retrieve same-arch pages and search references itself
  before code edits. The verifier must read same-arch measurement material
  before recording evidence.
- External search is refused until the actor has met its own current-round
  wiki requirements, and then only for a gap registered by `analyze`.
- Cross-arch wiki access is refused in a strict round. An unknown hardware
  fact is never filled from another arch.
- The main loop and all descendants get the required context back after
  compaction.

**Questions.** While a run is active, routine questions are refused: design
choice, no gain, correctness debugging. A genuine safety, scope or
permission issue goes through `stop`, then to the human.

**Three verdicts.**

- **Correctness** is judged against the pinned golden.
- **Performance** is unprofiled per-bucket latency against the native
  baseline and the champion.
- **Mechanism** says whether the profile moved as the proposal predicted. It
  is scoped to this kernel, shapes and arch. It does not stand in for a
  universal speed-up, and it never replaces the performance verdict. A
  contradicted wiki lever is written to `wiki-feedback.md`; the wiki is not
  edited automatically.

**GPU.** On a shared node, load the `gpu-lock` skill before shared GPU work.
Every GPU-touching top-level command runs under `gpu-lock`.

**Unchanged:** intake and G0/G1, G5, corpus admission, Phase-2 entry and the
ATOM golden-alignment requirements (G6), and G7.

Additional implementation: [round-loop.mjs](../../dsh_plugin/round-loop.mjs), [round-tools.mjs](../../dsh_plugin/round-tools.mjs), runtime wiring and tests. [Activation/API guide](../../docs/fixed-round-loop.md). Reference reads are bounded when reference_source_roots is configured. Strict workers default to the champion commit; worktree preparation is serialized to avoid cwd/registry races. The DSH runtime goal supplies turn continuation. A separately human-authorized Stage2 may start a new frozen round scope, preserving the prior phase and re-establishing evidence.

Files changed:

- [prompts/kernel-loop-single.md](../../prompts/kernel-loop-single.md):
  §1–§8 (§9 Phase 2 untouched).
- [docs/single-loop-framework.md](../../docs/single-loop-framework.md):
  §3, the new §3b, and §4, §6–§9 (§7b untouched).

## Evaluation before admission

1. **Plugin unit tests** (Lead) for each refusal and transition:
   - init pinning;
   - profile identity binding;
   - analyze without a root/current-round/same-arch receipt;
   - verifier registration of an author or a non-child;
   - `record_evidence` from a non-verifier;
   - settle with partial targets;
   - automatic next round;
   - cap stop;
   - plateau to structure review;
   - routine-question refusal;
   - external search before receipts or without a gap;
   - cross-arch `mi_wiki`;
   - required context after compaction for descendants.
2. **One GPU-backed end-to-end run** on a kernel with a known outcome, under
   `gpu-lock`, with at least two rounds, a worker and a verifier.
3. **Comparison** with the trial single loop on the same tasks, models and
   budgets:
   - human questions per run;
   - rounds whose analysis cites pinned-arch pages;
   - off-objective reference-code reads;
   - tokens and wall time per verified candidate;
   - best verified speed-up against the native baseline.
4. Inspect the runs that flipped, not only the totals.

## Known limits

- Only `mi_wiki` receipts are strict. Shell reads of wiki files or other
  arches are bounded by rules alone.
- The documented-unavailable profile fallback weakens the mechanism verdict
  for that round. The round still runs on timing, ASM and wiki evidence.
- Exact tool argument names belong to the plugin documentation. The prompt
  and framework doc describe semantics only.

## Offline verification (2026-10-30)

All plugin unit tests: 74/74, no skipped/todo failures. Real DSH 0.2.1 integration: 8/8 (scripted model; actual sessions, subagent scopes, required context, worktrees and restart services). The new integration case proves separate actor wiki receipts and pinned round context. No GPU workload or performance/token benefit was measured. GPU end-to-end evaluation and admission remain pending.

## Additional requirement: two extra profile-derived directions (2026-10-30)

The human requested two extra optimization directions beyond wiki method lookup each round. Final analyze now requires profile_directions (exactly two), distinct mechanism families, current-profile observations, expected effect, falsifier, resource tradeoff, difference from wiki, and actual current-actor same-arch hardware citations. The engine injects profile_anchor. Missing profile evidence is needs-diagnosis, not fabricated observations; diagnostic directions cannot be selected for implementation. The implementation shortlist is separately ranked from wiki options plus the two extra directions. Selected profile IDs must correspond to their declared mechanism. No global novelty or speedup is claimed. Added five offline direction tests; full unit suite 79/79 and DSH integration 8/8, with final direction/scoped-tool checks 51/51. No GPU runs, commits or pushes.
