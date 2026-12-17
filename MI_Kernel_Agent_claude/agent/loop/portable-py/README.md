# portable-py — single-loop ledger and driver without Node (TRIAL, not admitted)

For hosts with no Node >= 22, where `dsh_plugin/loop-cli.mjs` cannot run.
Generalised from a task-specific prototype (`mono_loop.py`) that hard-coded one task's approval text, bucket count and protocol.
Semantics follow [single-loop-portable.md](../single-loop-portable.md); this is **not** state-compatible with `loop-cli.mjs`
(own `state.json` schema).

| File | Role |
|---|---|
| `loop_cli.py` | ledger + gates (`init status next check settle assign-optimizer register-verifier finish-actor reopen-actor abandon-round receipt analyze handoff verdict gate decision stop resume new-window usage`) |
| `loop_driver.py` | headless driver: `next` -> fresh host process per actor (hosts.json) -> `finish-actor`; repair via `reopen-actor` (same id, same model) |
| [`claude-flow.md`](claude-flow.md) | `flow: claude-fanout`: one fixed optimizer model, registered fan-out workers, `round_notes` handoff across rounds |
| [Pi flow](../../../docs/pi-flow.md) | `flow: pi-serial`, `loop_driver.py --pi` instead of `--hosts`: one fixed optimizer, a distinct verifier, fresh Pi processes, no workers. Pin `arch` to `gfx1250` or `gfx950`. |
| `fake_host.py`, `test_loop.py` | CPU-only tests with a deterministic fake host: `python3 agent/loop/portable-py/test_loop.py` (13 pass, 2026-11-08) |

Changes vs that prototype: approval prefix, targets, protocol, handoff fields, receipt minimums, readonly/sealed paths come from the
init config; rotation is strict in-order over N models (was "first model != last"); `done` on MET or `max_rounds`
(was never reached by `assign`); `repair_*` phases now have a way out (`reopen-actor`, `abandon-round`, repair limit);
verifier may read sealed paths, others may not; verdict/handoff guards no longer crash on missing handoff; bad input files
give `{"ok":false}` not a traceback; no `max_ns` target is no longer vacuously MET.

Receipts: `receipt --kind wiki` runs `skills/kernel-wiki/scripts/query.py` and `--kind skill` reads `skills/<name>/SKILL.md` from the repo given by `--repo`. The tests that need receipts are skipped when `skills/kernel-wiki` is absent. On branch `claude-code-flow` an mi355 wiki is present, so they run (13 pass, 0 skipped, 2026-11-25). The architecture of a wiki receipt is `--arch`, else the config's `arch`, else the wiki's `default_arch`; when the config pins `arch`, a receipt for another architecture is refused. For Claude Code use `bin/lc` and [docs/claude-code-flow.md](../../../docs/claude-code-flow.md).

With `pi-serial`, the ledger checks each role's architecture-specific skill and Pi shell model label, and binds the task brief, round notes, artifact and timing logs by hash. Use absolute artifact/log paths and keep every round's evidence. See the [Pi config template](../../../skills/pi-kernel-loop/templates/loop-config.example.json). Same limits as the portable doc: actor identity and model identity are self-reported, no OS isolation.

## Verification status (2026-11-08)

| Claim | Result | Evidence / limit |
|---|---|---|
| Ledger + driver logic | OK | `test_loop.py`, 9 tests, fake host, CPU only |
| One real round with real models, run by an interactive root | OK (toy CPU task) | a GPT-family optimizer and a DeepSeek-family verifier, started as subagents of the root session. Root re-checked sha256, checksums and `check` (0 violations); verdict bound to the optimizer's sha256; own receipts per actor; 2 decisions logged; round settled `new-champion`. |
| Verifier failure handling | OK | First verifier run was permission-blocked in its own session, wrote nothing to the ledger; recorded `failed`, `reopen-actor` (same id, same model), second run passed. A null-latency verdict file was discarded, not submitted. |
| Parallel subagent fan-out (Claude Code) | OK | 3 Explore subagents launched in one message: starts 07:25:19.09/19.61/20.08Z, ends 22.71/23.10/23.57Z, each ~3.5 s, intervals overlap. Self-reported `date` stamps were useless (4 ms apart); transcript timestamps were used. |
| Parallel fan-out **inside an optimizer** | OK for a Claude-type actor; NOT available to the GPT-family actor | A `claude` subagent (sonnet) acting as optimizer `r1-opt-claude` had the Agent tool; its transcript shows ONE assistant message (07:28:42Z) holding 3 `Agent` calls (lds/barrier/occupancy) plus a Bash call; it handed off, root re-checked sha256/checksum, `check` 0 violations. The a GPT-family model actor had no subagent tool (decision logged), so fan-out inside a GPT-family optimizer is not possible in this setup. This second round was optimizer-only: no verifier ran for session C. Model identity "claude-sonnet-5-5" is the table label, not verified. |
| `loop_driver.py` with real `claude -p` actors | NOT run | Launch was blocked by the auto-mode classifier; only the fake-host path ran. |
| Hooks (`gate`/Stop) on a real host | NOT run | |
| GPU task, real wall-clock budget | NOT run | |

Toy task ended `BUDGET_EXHAUSTED` because it has `max_rounds: 1` and no `max_ns`; that is expected, not a failure.

## claude-fanout flow, real two-round run (2026-11-08, toy CPU task, session F)

Fixed optimizer model (`claude` subagent, sonnet; label `anthropic/claude-sonnet-5-5`), fresh context each round; verifier a DeepSeek-family model.
Run by an interactive root, not by `loop_driver.py`.

| Check | Result |
|---|---|
| Round 1: 3 workers registered, all gave results, notes stored with hash | OK; the 3 `Agent` calls are in one assistant message; `check` 0 violations |
| Round 1 verifier | PASS (1188.6 -> 10.1 us); it found a real out-of-domain divergence (champion returns `[]` for a one-shot iterator) and set PASS by calling it out of domain |
| Round 2: fresh optimizer bound to round-1 notes | OK: ledger accepted `analyze` only with the right `prior_notes_sha`; optimizer reproduced the iterator bug from the verifier's raw-evidence pointer, logged a `decision`, and fixed it |
| Round 2: 2 workers in one message | OK |
| Round 2 verifier (told: no out-of-domain carve-out, include iterator case) | PASS (8.3 us vs native 1231.8); my own independent re-run of 9 cases incl. iterator all matched; settled `new-champion` (geomean 0.82) |
| Final | `done`, `BUDGET_EXHAUSTED` (max_rounds 2); `check` 0 violations, 2 batches, 1 decision |

Not proven / incidents:
- **The loop stopped on `budget` mid-run.** The root waited for an optimizer report instead of acting on the already-recorded handoff; the 3600 s wall clock ran out (about 5300 s over). `new-window` needs a human approval and was given after the human answered "1"; the approval text recorded is a paraphrase of that reply, not a verbatim sentence.
- Whether round 2's optimizer actually **re-checked** the prior notes is only partly evidenced (it benchmarked, reproduced the iterator bug, logged a decision). The ledger enforces the hash binding, not the re-check.
- Worker concurrency was read from one-message `Agent` calls plus a 0.03-0.06 s registration spread; per-worker overlap timestamps were not extracted this time.
- Model identity of every actor is a table label, not verified. `loop_driver.py` with real `claude -p` is still unrun.
