# Running the single loop unattended with a CLI agent host

`dsh_plugin/loop-driver.mjs` runs the fixed single loop without DSH. It calls
`dsh_plugin/loop-cli.mjs`, the only writer of the loop state, and starts one
host process per round actor. A host can be Claude Code, Codex or any CLI
agent. This directory holds **examples** for that driver.

> **Verify everything here against your installed versions.** The Claude Code
> flags were checked with `claude --help` (v2.1.268) on the machine where this
> was written. The hook contract (input JSON fields, "exit 2 + stderr blocks")
> was written from the Claude Code hooks documentation. Nobody ran it with a
> real Claude session here. Codex is **not installed** there, so its example
> is **UNVERIFIED**. Check `codex exec --help`.

| File | What it is |
|---|---|
| [`driver-hosts.example.json`](driver-hosts.example.json) | `--hosts` file: Claude Code (stdin and system-prompt-file variants, verifier override) and Codex (unverified) |
| [`claude-code.settings.example.json`](claude-code.settings.example.json) | Claude Code `--settings` file: permissions plus the two hooks |
| [`gate-hook.mjs`](gate-hook.mjs) | `PreToolUse` hook → `loop-cli gate` |
| [`stop-hook.mjs`](stop-hook.mjs) | `Stop` hook that keeps a hand-driven **root** session working until the loop is done or stopped |

The driver never runs `init`. A loop exists only after a human approves G0/G1
and someone runs `loop-cli init --approval "<human text>"`. The driver does not
make that approval for anyone.

## Run

```
node dsh_plugin/loop-driver.mjs --root <task root> --session <loop session id> --hosts hosts.json \
     [--max-steps 1000] [--poll-ms 2000] [--dry-run] [--wiki-root dir] [--skills-root dir] [--repair-limit n]
```

Do a dry run first. `--dry-run` is read-only. It prints the next action and,
for a launch, the exact argv, cwd, env, prompt mode and brief-file path. It
assigns nothing, spawns nothing and writes no files.

| Exit | Meaning |
|---|---|
| 0 | `done`: MET or BUDGET_EXHAUSTED (`status` in the summary) |
| 2 | Hard error. The loop was **not** stopped, so a human decides. Fix the cause and rerun. |
| 3 | `stopped`: PAUSED (permission, safety, budget, human pause, model or bootstrap failure) |
| 4 | `--max-steps` reached. Rerun to continue. |
| 130 | SIGINT/SIGTERM. The running host was killed and recorded `interrupted`. |

stdout holds one JSON summary. stderr shows progress. Logs go under
`<root>/records/single-loop/<session>/driver/`:

- `driver.log.jsonl`: every `next` and command the driver ran, every spawn,
  kill, exit, reconcile and error.
- `<actor>/prompt-N.md`: the exact prompt.
- `<actor>/stdout-N.log` and `<actor>/stderr-N.log`.
- `<actor>/run-N.json`: argv, pid, host, exit code, signal, kill reason and
  the finish status.

## The loop, step by step

The driver calls `next` and does what it says:

| `next` | Driver action |
|---|---|
| `start_optimizer` | Picks the first of `model` and then `alternatives` that has a hosts entry, then runs `assign-optimizer --actor opt-<uuid> --model <it>`. It writes the HOST ADAPTER plus the brief to `prompt-N.md`, spawns the host with role `optimizer`, waits, then runs `finish-actor`. |
| `start_verifier` | Tries `model` first, then the other verification-pool models that have hosts entries, using `register-verifier --actor ver-<uuid> --model <it>`. A CLI refusal (same model as the optimizer, an author's model, not confirmed) moves to the next candidate. If none is accepted, exit 2. It never falls back to the same model. Then it spawns the host with role `verifier` and runs `finish-actor`. |
| `repair_optimizer` / `repair_verifier` | Starts a **fresh process with the same actor id and model** (see below). The prompt is the brief, the adapter and a `REPAIR` block. Then `finish-actor`. |
| `settle` | `settle` as root |
| `wait_optimizer` / `wait_verifier` | The driver runs actors one at a time, so this can only be a leftover from a dead driver. It is reconciled (see below). |
| `done` / `stopped` | Any listed `interrupt[]` actor is reconciled `interrupted`. Exit 0 or 3. |

A host process ends as one of three statuses:

| How it ended | Status recorded |
|---|---|
| exit 0 | `finished` |
| non-zero exit, or `timeout_s` reached (SIGTERM, then SIGKILL after `kill_grace_s`) | `failed` |
| killed by a SIGINT/SIGTERM to the driver, by the wall budget, or because a `status` poll showed the loop done/stopped with this actor in `interrupt[]` | `interrupted` |
| could not start (bad program, missing cwd, command line too long) | `interrupted`, then exit 2 |

The `interrupt[]` poll catches a human `loop-cli stop` issued from another
terminal while the host is still running. A host that cannot start does not
burn a round on a configuration error.

### Design decisions

- **Repairs reuse the actor id.** `next` returns `repair_*` with the same
  `actor`, and the CLI sets that actor to `repairing`, which is not terminal.
  So that id may still run `profile`/`analyze`/`handoff`/`evidence`, and
  `finish-actor` accepts it. A new id would be refused (`register-verifier`
  rejects a second verifier, and `assign-optimizer` rejects a second optimizer
  in the round), and it would break the author/verifier separation that the
  audit checks. "Same agent" here means the same loop identity and route, in
  a new OS process.
  - Conversation continuity is optional. Give the entry a `repair_command`
    (for example Claude Code `--resume {host_session}`, **unverified**).
    `{host_session}` is a UUID derived from session and actor, so it is the
    same across repairs and driver restarts.
  - The repair budget (`--repair-limit`, default 2) is counted by the CLI, not
    by the driver.
- **Reads are read-only.** The driver reads `state.json` only to get wall-clock
  and model-identity facts. It never writes it. While a host runs, it polls
  `loop-cli status` (`next_preview` computed on a clone), never `next`, so
  polling cannot change state.
- **The wall guard has two parts.** Each host gets
  `min(timeout_s, started_at + max_wall_seconds - now)`. The poll catches the
  CLI's own wall cap. After a wall kill, `next` enforces the cap and returns
  `done`/`BUDGET_EXHAUSTED`.
- **No silent auto-stop.** The driver never runs `stop`, `resume` or `init`.
  On any hard error it prints the error and exits 2, and the state stays as
  the CLI left it.
- **One driver per task root.** It holds the lock
  `<root>/records/single-loop/loop-driver.lock` (pid, host, session, time).
  - A lock from a dead pid on the same host is taken over and logged.
  - A live lock, or one from another host, means exit 2. It is never removed
    automatically.
- **A restart is safe.** Rerun the same command and it continues from `next`.
  A `running`/`repairing` actor left by a dead driver is reconciled with
  `finish-actor --status interrupted`, and the CLI then usually asks for a
  repair of that same actor.
  - The driver first checks that actor's `run-N.json` files. If a recorded
    host pid is still alive on this host, or was started on another host, it
    exits 2 and changes nothing: two processes must never act as one actor.
  - If the pid was reused by an unrelated process, stop it yourself or add
    `"ended_at"` to the run file.
  - Each reconcile spends one CLI repair. A crash between `assign-optimizer`
    or `next`(repair) and the spawn spends one too.
- **Nothing goes through a shell.** Every launch is `spawn(argv[0], argv[1..],
  {shell:false})`. Shell metacharacters in hosts entries or prompts are passed
  through literally. The tests check this.
- **The role environment** for every host process:
  - `MI_LOOP_ACTOR`, `MI_LOOP_ROLE`, `MI_LOOP_ROOT`, `MI_LOOP_SESSION`
  - `MI_LOOP_CLI` (absolute `loop-cli.mjs`)
  - `MI_LOOP_CLI_ARGS` (JSON array of the global flags)
  - `MI_LOOP_BRIEF_FILE`, `MI_LOOP_MODEL`
  - `MI_LOOP_DATA_DIR` (`<root>/records/loop-cli-data/<actor>/`, for
    `--data` JSON files)

  A hosts entry cannot override `MI_LOOP_*`.
- **The HOST ADAPTER block** comes first in every prompt. It maps the DSH tool
  names used in the brief to CLI commands:
  - `mi_wiki` → `wiki`, `mi_skill` → `skill`
  - `mi_loop profile/analyze/handoff/record_evidence` → the CLI commands of
    the same name, with `--data`
  - `mi_worker`/`mi_branch` have no CLI. The adapter tells the actor to use the
    host's own subagents/worktrees and never touch `records/single-loop/`.

  It lists the allowed commands (`wiki skill status brief check gate decision`,
  plus `profile analyze handoff` for the optimizer or `evidence` for the
  verifier) and the forbidden ones (`settle stop resume init assign-optimizer
  register-verifier next finish-actor`). It also tells the actor to exit when
  its work is recorded.
- **Asking is impossible in a driver run.** The adapter states the human
  policy (`HUMAN_POLICY` in `round-loop.mjs`): the human is involved only at
  the four checkpoints (intake/re-approval, hard stops, acceptance gates,
  authority beyond the grant). Every other choice is the actor's, written with
  `loop-cli decision` to `records/single-loop/<session>/decisions.jsonl`. The
  Claude examples also pass `--disallowedTools AskUserQuestion`.

## hosts.json

```json
{"models": {"<provider/model | model_identity>": {
   "command": ["prog", "arg", "{placeholder}"],
   "prompt": "stdin | arg | file",
   "cwd": "{task_root}", "env": {"K": "v"}, "timeout_s": 7200, "kill_grace_s": 10,
   "model_arg": "cli-alias", "repair_command": ["..."],
   "optimizer": {"...role override..."}, "verifier": {"...role override..."}}},
 "default": {"...optional fallback entry..."}}
```

**Lookup order.** An exact `provider/model` key, then the `model_identity`
(exact, then case/punctuation-insensitive), then `default`. The keys must
match the loop's confirmed `optimizer_models`/`verification_models`. On start,
any key that matches nothing is logged as `hosts-warning`.

**Placeholders.**

| Placeholder | Expands to |
|---|---|
| `{model}` | The loop's model id |
| `{model_arg}` | `model_arg` if given, else `{model}`. Use this to map a loop model to a CLI alias such as `opus`. |
| `{provider}` `{route}` `{model_identity}` `{actor}` `{role}` `{task_root}` `{session}` | The named value |
| `{brief_file}` | The absolute path of the prompt file |
| `{prompt}` | The full prompt in `arg` mode. Otherwise a one-line kickoff that names `{brief_file}`. |
| `{host_session}` | A deterministic UUID for (session, actor) |

An unknown `{name}` is a validation error. The driver checks every problem in
the file before doing anything and exits 2 if there are any.

**Prompt modes.** `stdin` (the default) writes the full prompt to the host's
stdin. `arg` puts it into the `{prompt}` element. On Windows, a command line
over about 32k characters is refused, so use `stdin` or `file` there. `file`
writes it only to `{brief_file}`, and the command must reference `{brief_file}`
or `{prompt}`. The prompt is always also written to `prompt-N.md` for audit.

**Role overrides.** The `optimizer`/`verifier` sub-objects shallow-merge over
the entry (`env` is merged by key). Use them, for example, to deny edit tools
to the verifier.

`"_"`-prefixed keys are comments. Unknown keys are errors.

## Claude Code notes (verify for your version)

Verified on Claude Code v2.1.268 (2026-11-06, small real runs): `claude -p --resume <id>` continues the earlier conversation (the model remembered a word from the first run); a **second process given the same `--session-id` is refused** (`Session ID ... is already in use`), so a `command` that uses `--session-id {host_session}` MUST be paired with a `repair_command` using `--resume {host_session}` (the driver now refuses such a hosts.json). With the model gateway used in these trials the `haiku` alias failed (`adaptive thinking is not supported on this model`); use models the gateway supports (sonnet, opus worked).

- `claude -p` runs headless. `--model {model_arg}` takes an alias or a full
  name. In `-p`, a tool that is not allowed is denied, not asked about.
  `--allowedTools`, `--permission-mode` and the settings `permissions` together
  are the authorization surface.
  - Building, running the GPU and profiling (`hipcc`, `python`, `rocprofv3`)
    happen **only if you allow them** and only within the human-approved
    G0/G1 scope. The examples allow only `node` for Bash, which is enough for
    `loop-cli`.
  - Prefer `acceptEdits` with an explicit allowlist over `bypassPermissions`.
- `--session-id {host_session}` with `--resume {host_session}` in
  `repair_command` resumes the actor's conversation on a repair. Do not add
  `--no-session-persistence` if you want that.
- `--append-system-prompt-file {brief_file}` (shown in the second example) is
  listed in the `--bare` documentation. Check that `-p` accepts it in your
  version.
- `--max-budget-usd` (print mode only) caps spend per host process.
  `--output-format json` gives a parseable stdout log.
- **Windows:** the driver spawns without a shell, and Node cannot spawn
  `.cmd`/`.bat` shims without one. So `claude` must resolve to a real
  executable (`claude.exe` from the native installer). Otherwise, give the
  absolute path of the executable, or `node` plus the CLI's JS entry.
- **Hooks:** point `--settings` at a copy of
  `claude-code.settings.example.json` with the absolute paths filled in.
  Hooks inherit Claude's environment, so they see the `MI_LOOP_*` variables
  that the driver set. Verify this.
  - `gate-hook.mjs`:
    - **Fails closed** (exit 2, no CLI needed) for these:
      - writes or edits into `records/single-loop/` or `records/sealed/`
      - reads of `records/sealed/` by anyone but the verifier
      - shell commands that write into those paths
      - an actor's shell command that runs a root-only `loop-cli` command
    - Otherwise it asks `loop-cli gate`, and `allow:false` → exit 2 with the
      reason.
    - **Fails open** with a loud `FAIL-OPEN` stderr line when `loop-cli`
      crashes, times out, prints no JSON or returns `{"error"}`.
      `loop-cli check` still audits afterwards.
  - `stop-hook.mjs` acts only for a **root** session that drives the loop by
    hand (no actor, or `MI_LOOP_ROLE=root`, with
    `MI_LOOP_ROOT`/`MI_LOOP_SESSION` set).
    - It blocks the stop while `loop-cli status`'s `next_preview` is not
      `done`/`stopped`. It never calls `next`.
    - Loop protection: after `MI_LOOP_STOP_MAX_BLOCKS` (default 3)
      consecutive blocks with `stop_hook_active` and no change in the loop
      revision, it lets the stop through with a loud message.
    - It fails open if the CLI crashes.
    - Actor sessions are always allowed to stop, because the driver needs
      their exit.
    - Its block message restates the policy: continue per `next`, do not ask,
      log the choice with `decision`, use `stop` only for the four checkpoints.
  - `AskUserQuestion` is in the `PreToolUse` matcher (the gate hook maps it to
    `ask_user_question`; `loop-cli gate` refuses it while the loop is RUNNING
    and records the attempt in `state.question_attempts`) and in
    `permissions.deny`. **Verify the tool name and the deny syntax against your
    Claude Code version.**

## Interactive Claude Code as the root

> Claude Code v2.1.268 also has `/goal <condition>` (a separate evaluator keeps the session working until the condition is met; `claude -p "/goal ..."` works headless). Use it together with the Stop hook and the AskUserQuestion deny; see agent/loop/single-loop-portable.md §3a-1 for the recommended condition text. Long-run behaviour is unverified.

Use this only when a person watches the session. Users report that an
interactive root asks the human far too often: DSH denies routine questions in
its plugin, but a plain Claude Code chat does not unless you configure it.

1. Install the `Stop` hook and the `AskUserQuestion` deny rule (both in
   `claude-code.settings.example.json`), and export `MI_LOOP_ROOT` /
   `MI_LOOP_SESSION` for the session.
   - The deny rule also blocks the question tool at intake and at G5/G7.
     Ask those checkpoint questions in plain text, or give the root a copy of
     the settings without the deny entry and rely on the state-aware gate hook
     (it allows the tool before `init` and when the loop is not RUNNING).
2. After every step run `loop-cli next` and do what it says. Never end a turn
   with a question. Decide and log with `loop-cli decision`. The only
   sanctioned way to involve the human is `loop-cli stop --reason
   permission|safety|budget|human_pause --detail <concrete condition>`.
3. `loop-cli status` shows `decisions_count` and `question_attempts`;
   `loop-cli check` reports question attempts as a note.

**For unattended runs use the headless driver instead.** It removes the root
chat entirely, so there is no conversation in which a question could wait.

**Limit.** No hook fully prevents a model from ending its turn with a
question written in plain text. The `Stop` hook only blocks ending the turn
while the loop is RUNNING, and lets the stop through after
`MI_LOOP_STOP_MAX_BLOCKS` blocks without progress (refused question attempts
do not count as progress: they do not advance the revision).

## Codex notes (UNVERIFIED)

The example is `codex exec -m {model_arg} --cd {task_root} --sandbox
workspace-write --skip-git-repo-check -` with the prompt on stdin. Check every
flag and the stdin convention with `codex exec --help`.

Codex has no Claude-style pre-tool hook. There, the gate is advisory: the
adapter tells the agent to call `loop-cli gate`, and `loop-cli check` audits
afterwards. The human policy is an honor system there too: `codex exec` has
nobody to answer, and the adapter tells the actor to decide and log with
`decision`.

## Limitations

- **Identity is self-declared.** Like `loop-cli`, the driver passes
  `MI_LOOP_ACTOR`, but nothing attests which process uses it. Role gating
  holds only for honest hosts. Audit with `loop-cli check`.
- **Some of the gate is heuristic.** `roundDenial`'s handling of shell
  commands is a pattern match, not an OS sandbox. Without hooks (Codex,
  generic CLIs), the gate depends on the agent calling it.
- **Actors run one at a time.** Parallelism inside a round is the host's own
  subagents. The driver does not track them. Only the actor's process exit
  counts.
- **Windows process handling.**
  - There is no graceful SIGTERM. The driver runs `taskkill /T /F` on the host
    tree, then falls back to TerminateProcess.
  - Ctrl-C in the console also reaches child processes. `loop-cli` saves
    atomically and recovers a stale state lock after 120 s.
  - SIGINT handling is tested only on POSIX. On Windows, the dead-driver
    reconciliation test covers that path.
- **POSIX process handling.** Hosts run in their own process group (`detached`)
  so the whole group can be signalled. If the driver itself is SIGKILLed, its
  host keeps running as an orphan. The next driver detects it from the run
  file and refuses to continue until a human deals with it.
- **The lock is not network-safe.** The driver lock and the orphan check use
  pid plus hostname. On a shared filesystem across hosts they cannot check
  liveness, so they refuse and leave the decision to a human.
- **These are examples.** The Claude Code commands, settings and hooks are
  unexercised here, and Codex is unverified.
