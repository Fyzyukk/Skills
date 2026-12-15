---
name: session-collect
description: Copy each team member's session log out per role at a checkpoint boundary, with a manifest recording which dumps were taken live. Use when a run needs its trajectories preserved for later analysis or training. Loads on demand; it is not a default skill for any role.
---

# Skill: session-collect

> Collects existing logs; it does not intercept, and it adds
> nothing to the agent loop.

## When to use

At a checkpoint boundary, when the run's trajectories should be preserved
with role attribution and a frozen boundary — for later review, or as input
to an offline training pipeline.

**Do not load this by default in every role.** Nothing in a kernel task needs
it, and a role that reads collection instructions can decide to act on them.
Whoever is asked to collect loads it then.

## The one rule

**Run the script. Never read the logs and re-emit them.**

A trajectory paraphrased or truncated by a model in the middle is worse than
no trajectory, because it still looks usable. The script writes the files;
you report the manifest it printed. Megabytes of log never enter a context.

## Usage

```bash
# What sessions exist
python scripts/collect.py --list

# Collect the whole team — no roster input needed
python scripts/collect.py --checkpoint <id>

# From outside DSH, name the Lead
python scripts/collect.py --lead <lead-session-id> --checkpoint <id>

# Only specific members (skips team discovery)
python scripts/collect.py --member planner=<session-id> --member lead=<session-id>
```

**The default collects the whole team, and that is the mode to use.** The
script finds the Team Lead by following each session's `parentSession` link
up from `DSH_SESSION_ID`, so it works the same whether the Lead or a
dedicated collector teammate runs it. It then reads the roster from the
Lead's own log — the `team/member` events record every member ever admitted,
with its session id, route, and supersession. Replaced teammates are included:
a superseded teammate did work, and its log is the only record of it.

**Do not build the roster from `list_agents`.** From 0.1.7 it no longer returns
session ids, so its output cannot locate a log. An earlier version of this
skill took `list_agents` output as input and would now collect nobody.

`--member` exists for collecting a subset on purpose. It skips discovery, so
the manifest adds a completeness hint that team mode does not need.

## Output

Collections land in the workspace's own log tree, beside the run they
describe:

```
<workspace>/logs/session-collect/<checkpoint>/
  manifest.json
  <role>/<session-prefix>.jsonl
```

`--workspace` overrides the root (default: current directory); `--out`
overrides the whole path. **Collected logs are bulk evidence — do not commit
them.**

**One directory per role, one file per session.** A replaced teammate keeps
its predecessor's name, so a file keyed by role alone drops one of the two
silently. This was found by running the collector against a roster that had
one — not by reasoning about it.

## Reading the manifest

| Field | Means |
|---|---|
| `mode` | `team` (roster from the Lead's records) or `explicit` (`--member`) |
| `lead` | The Lead session the roster was read from |
| `members_collected` | Members whose logs were written |
| `events` | Events written |
| `log_version` | Format version of the file read — the newest present |
| `superseded_by` | Set on a replaced teammate: the session that took its name |
| `live_capture` | The log may still have been growing when it was read |
| `live_reasons` | Which signals fired: `collector-own-session`, `written-recently`, `file-grew`, `partial-decompress` |
| `decompress` | `complete`, or how many bytes were salvaged from a truncated frame |
| `unparsable_lines` | Lines that failed to parse, usually a partial tail |
| `uncollected_count` | Explicit mode only: other sessions in this workspace written since the oldest collected log |

`uncollected_count` appears only when members were named by hand. In team
mode the roster is the Team's own record and is authoritative; a time-window
guess there reported 111 "uncollected" sessions against a complete six-member
roster, because one member was old enough to widen the window. It is a hint
for explicit mode, not a completeness check.

**Each session is read at its newest log format.** A session migrated to a
newer format keeps its older file beside the new one — `session.v3.jsonl.zstd`
next to `session.v4.jsonl.zstd`. Reading a fixed file name returns the
pre-migration snapshot with no error. The manifest records which version was
read; older sessions legitimately have only v3.

**A live capture is not invalid — it is incomplete, and says so.** The
collector's own session is always live: it is writing the run that collects
it. Treat a live dump as a prefix of the eventual log, and re-collect after
the member settles if completeness matters.

Detection combines signals deliberately. A single stat comparison misses a
member that simply did not write during the microseconds the file was read —
observed while testing this skill, where the collector's own running session
reported itself idle. `written-recently` (modified within two minutes) stands
in for member status, which the Team's durable records do not carry.

## Requirements

Python with a zstd backend: 3.14+ provides `compression.zstd` in the
standard library; otherwise `zstandard` or `pyzstd`. The script reports
which backend it used and exits with an actionable message if none is found.

Session store location comes from `DSH_HOME`, defaulting to `~/.dsh`.
Sessions are grouped by workspace, so the script scans workspaces for the id
rather than assuming which one a member belongs to.

## What this does not do

**This is indexing, not rescue.** The logs persist whether or not this runs.
What it adds is role attribution, a checkpoint boundary, and a copy outside
the harness store.

It performs no filtering, no extraction, and no quality gating, and it is not
built against any particular consumer. The output is the event log as it was
written, split by role; whatever later reads it decides what to keep.
