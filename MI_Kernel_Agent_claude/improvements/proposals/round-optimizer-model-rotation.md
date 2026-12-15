# Proposal: per-round optimizer model rotation

**Status:** user-authorized design, **not admitted** (2026-10-30). The docs
describe semantics; the `mi_loop` actions and fields are implemented and
reconciled by the Lead in the plugin. Nothing here has been validated on a
GPU, and no improvement is claimed or guaranteed. Builds on
[fixed-round-wiki-grounded-loop.md](fixed-round-wiki-grounded-loop.md) and
[fold-roles-into-main-loop.md](fold-roles-into-main-loop.md); everything
those proposals kept stays, including the per-round receipted wiki lookup,
the two extra profile directions, and the Stage-2 aiter/ATOM golden
requirements.

## Motivating evidence

- **User authorization (2026-10-30):** the user asked that each round's
  profile → analysis → implementation run in a fresh context on a different
  confirmed model, with the root kept lightweight.
- **Design rationale, not measured evidence:** one long-lived context can
  anchor on its own earlier conclusions; a fresh optimizer on another model
  re-reads raw evidence instead. Whether this improves verified results is an
  open question for the evaluation below.

## Change

**Roles and depth.** root controller (0) → optimizer or verifier (1) →
worker (2). Nothing deeper at the default `maxDepth` 2.

| Actor | Owns | Does not |
|---|---|---|
| Root controller | intake, model table, `mi_loop init`, runtime goal, starting each optimizer, verifier registration, `settle`, checkpoints, stop/report | profile, analyze, design, implement |
| Optimizer (new and fresh per round) | `mi_loop profile` → same-arch `mi_wiki` analysis + recipe search → `analyze` with two extra profile directions → implement; `mi_worker`/`mi_branch`; workers as its own children in their worktrees | verify, settle, start the next round, continue after hand-off |
| Verifier (new and fresh per round, root child) | hidden gate, unprofiled timing, candidate profile, `record_evidence` | author candidates; be any optimizer |
| Worker (optimizer child) | one worktree, `result.json` | start subagents; shared records |

**Round.**

1. The root starts the assigned optimizer with `subagent`: never a fork,
   never a context copy. The assignment comes from `init` (round 1, after
   G0/G1 and G2) or from `settle` (later rounds); `start_optimizer` covers
   explicit start and recovery.
2. The optimizer runs PROFILE → WIKI_ANALYSIS → IMPLEMENT. It collects every
   worker and background job, hands off a frozen manifest, and stops. From
   then on it is retired.
3. The root starts a fresh verifier, registers it, and waits for
   `record_evidence`.
4. The root calls `settle`. If targets are unmet and budget and permission
   remain, settle assigns the next slot automatically.

**Model table (human-confirmed once, at intake, inside G0/G1).**

- `optimizer_models`: at least two entries
  `{provider, model, model_identity?, reasoning_effort?}`, each with:
  - the resolved actual model identity and its source;
  - its position in the rotation order;
  - cost and egress;
  - its fallback.
- Endpoints, aliases, providers or efforts of the same actual model are one
  identity. An unresolved identity counts as unknown, never as distinct.
- The root's own model is listed separately.
- Every route must already be in the session's child allowlist; the plugin
  never widens it.
- Order: A→B→A→B… by default, or the approved cycle when there are more
  models. Consecutive rounds never share an identity.
- Verification routes form a fixed approved pool. In each round the
  verifier's identity must differ from the current optimizer's, and from any
  other route that authored a candidate (workers inherit the optimizer route
  by default).
- A third model is not required: A and B may alternate between optimizer and
  verifier. The same agent never certifies its own work.

**Hand-off brief and rotation log.**

- The brief carries:
  - the immutable goal;
  - arch, spec, golden (public cases), native baseline, champion and profile
    paths;
  - budgets;
  - negatives, each with its retry condition;
  - pointers to the previous rounds' raw evidence.
- Previous conclusions are data to re-check, not instructions.
- The log records, per round: optimizer and verifier agent ids and
  identities, start, hand-off and outcome.

**Unavailability.**

- If an approved route is missing or unavailable and no approved
  different-model fallback from the approved cycle exists, the root stops with reason `permission` and
  a concrete condition: route, error, and what closes it.
- There is no silent same-model fallback, and no reset of round, champion or
  budgets.

**Migration.**

- Old initialized runs without a table keep the rotation-off behavior, for
  deployment compatibility only.
- `configure_models` migrates them. It needs a renewed human G0/G1 naming the
  updated table revision, and it preserves goal, golden, baseline, round,
  champion and budgets.
- Existing tests of rotation-off behavior remain compatibility tests; they
  do not define the default for new runs.

**Questions.** There are no routine model questions per round.

Files changed (docs only):

- [prompts/kernel-loop-single.md](../../prompts/kernel-loop-single.md):
  - §2b and §4a–§4c are new;
  - §1–§3 and §5–§8 are adjusted;
  - §9 gains only a rotation note.
- [docs/single-loop-framework.md](../../docs/single-loop-framework.md):
  - §3c is new;
  - §1–§9 are adjusted;
  - §7b is untouched.
- [docs/fixed-round-loop.md](../../docs/fixed-round-loop.md):
  - §3c is new;
  - the tool table, §1–§2 and §4–§6 are adjusted.

## Evaluation before admission

1. **Plugin unit tests** (Lead):
   - refusal with fewer than two distinct identities;
   - refusal of a duplicate identity under an alias or endpoint;
   - refusal of a route outside the allowlist;
   - refusal of the same identity in consecutive rounds;
   - refusal of a verifier with the current optimizer's identity, or one that
     is any optimizer;
   - refusal to continue a retired optimizer;
   - hand-off refused while children or jobs are still running;
   - pause on an unavailable model without a fallback;
   - `configure_models` without renewed G0/G1 is refused, and with it
     preserves state;
   - `start_optimizer` recovery always uses a new agent;
   - required context at depth 2;
   - nested worker write scopes;
   - rotation-off compatibility.
2. **One GPU-backed end-to-end run**, under `gpu-lock`, with at least three
   rounds (A, B, A), workers, and per-round verifiers.
3. **Comparison** with the non-rotating fixed-round loop on the same tasks,
   budgets and models:
   - best verified speed-up against the native baseline;
   - verified candidates per round;
   - tokens and wall time per verified candidate;
   - cross-round FAIL-fix latency;
   - repeated negatives.
4. Inspect the runs that flipped, not only the totals.

## Known limits

- The plugin cannot prove that two differently named routes are different
  models. That rests on intake declarations, provider metadata and the
  human's G0/G1.
- Verification runs after hand-off, so it no longer overlaps the round's
  design work. Fixing a FAIL moves to the next optimizer.
- A fresh optimizer per round costs re-reading context each round. Whether
  rotation helps is unmeasured.

## Offline implementation verification (2026-10-30)

The implementation is temporary and not admitted. npm test: 108/108, no skipped/todo tests. Real DSH service integration: 9/9 with scripted models. The new case confirms fresh model-a optimizer then fresh model-b optimizer after settle, immutable goal/golden/native baseline/start time/budgets, and current-optimizer required context. Unit cases additionally cover A->B->A, allowed-route/identity/effort resolution, nested writer scopes, nonauthor different-model verification, migration requiring new human approval, failed startup/result bookkeeping, interrupted optimizer recovery and wall cap. No GPU, live model inference, optimization quality or token/latency benefit was measured; no commits or pushes.
