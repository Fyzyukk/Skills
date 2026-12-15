# claude-fanout flow — one fixed optimizer model, fan-out workers, multi-round handoff (TRIAL, not admitted)

Motivation (2026-11-08, [README](README.md) verification table): with the rotating-model design the optimizer
slot was filled by a GPT-family model, whose host session has no subagent tool, so "fan-out inside the optimizer" could not happen;
a Claude-type optimizer did fan out (3 `Agent` calls in one message). This flow makes that the designed path.
It is the already-existing "rotation off" compatibility switch ([fixed-round §3c](../../../docs/fixed-round-loop.md)) made explicit
and given the missing pieces. It does **not** change the other loop rules. Enable with `"flow": "claude-fanout"` in the init config.

## What differs from the rotating flow

| | rotating (default) | `claude-fanout` |
|---|---|---|
| optimizer model | >=2 models, adjacent rounds differ | **exactly one** model; every round is a **fresh context** of it |
| verifier | new, non-author, model != this round's optimizer | same rule; `verification_models` is **required** and may not contain the optimizer model |
| fan-out | outside the ledger | **registered workers** (`register-worker`), cap `max_workers` (default 4/round), no nesting, each with own token and own wiki receipts |
| cross-round memory | brief pointers only | **`round_notes`** in handoff, stored by the ledger with a hash; next `analyze` must carry `prior_notes_sha` |
| gate on handoff | receipts, analyze | + every worker finished or `worker-abandon`ed, + valid `round_notes` |

## Round, step by step

1. root: `next` -> `assign-optimizer` (always the one model) -> start a fresh optimizer with the brief (driver adds the previous notes).
2. optimizer: own wiki+skill receipts; `prior-notes` (round >= 2); two profile directions; `analyze` (carries `prior_notes_sha`).
3. fan-out (optional): `register-worker --batch B` for each independent direction, then launch **all workers of the batch in one message**.
   Worker: own receipts -> one direction -> `worker-result {summary}`. Workers cannot `analyze`/`handoff`/`verdict`, cannot register workers,
   cannot act as verifier (role `worker`). Optimizer fans in, may `worker-abandon` a dead worker.
4. optimizer: implement, `handoff` with `round_notes` {tried, falsified, open_questions, next_candidates, pointers} (all lists;
   tried and next_candidates not both empty). The ledger writes `rounds/<n>/notes.json` and records its sha.
5. root: fresh verifier (other model) -> `verdict` -> `settle`. Round n+1 starts at 1 with a **new** optimizer id.

## Auditing fan-out
`check` prints `fanout: {batch: {workers, register_spread_s}}`. Registration spread is a weak signal (it shows the optimizer
registered them together, not that they ran concurrently). Concurrency itself must be read from the host transcript: one assistant
message holding N `Agent` calls, and overlapping worker start/end timestamps. That is how it was checked on 2026-11-08.

## Limits (same honesty rules as the portable doc)
- Worker and optimizer identity and model are self-reported; workers share the OS user and filesystem. Nothing stops a worker from
  using the optimizer's token if it is passed in its environment: pass only the worker's own token.
- `round_notes` are claims by the previous optimizer. The next round must re-check them against a fresh profile; the brief says so, nothing enforces it.
- Stable model identity is a label in the table; a host alias that changes under you is not detected, so "no rotation" is not proof of one model.
- Not admitted: needs a proposal and a frozen-baseline evaluation per [rsi-loop](../../../docs/rsi-loop.md) before replacing the default.
