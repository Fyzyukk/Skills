#!/usr/bin/env python3
"""Stop hook for the interactive root of the Claude Code single loop (stdlib only). TRIAL, not admitted.

Keeps the root session working while the armed loop has a next step the ROOT must take
(start an actor, repair, settle). It lets the session stop when:
  - no loop is armed, or this is not the session that armed it;
  - the loop is done or stopped;
  - an actor is running (wait_optimizer / wait_verifier): a background subagent reports back by itself;
  - it has already blocked MI_LOOP_STOP_MAX_BLOCKS times (default 3) with no new ledger event.
To pause on purpose: `bin/lc stop --reason human_pause --detail "<why>"`.
"""
import json, os, sys

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PTR_DIR = os.environ.get("MI_LOOP_POINTER_DIR") or os.path.join(REPO, "tasks")  # env override: tests only
PTR = os.path.join(PTR_DIR, ".active-loop.json")
OWNER = os.path.join(PTR_DIR, ".active-loop.owner")
COUNT = os.path.join(PTR_DIR, ".active-loop.stop-blocks.json")
sys.path.insert(0, os.path.join(REPO, "agent", "loop", "portable-py"))


def main():
    try:
        ev = json.loads(sys.stdin.read() or "{}")
        if not (os.path.exists(PTR) and os.path.exists(OWNER)): return
        if open(OWNER).read().strip() != ev.get("session_id"): return
        ptr = json.load(open(PTR)); d = os.path.join(ptr["root"], "records", "single-loop", ptr["session"])
        if not os.path.exists(f"{d}/state.json"): return
        import loop_cli
        phase = loop_cli.cur_phase(json.load(open(f"{d}/state.json")))
        if phase in ("done", "stopped", "wait_optimizer", "wait_verifier"): return
        events = sum(1 for _ in open(f"{d}/events.jsonl")) if os.path.exists(f"{d}/events.jsonl") else 0
        c = json.load(open(COUNT)) if os.path.exists(COUNT) else {}
        n = c.get("n", 0) + 1 if c.get("events") == events and c.get("session") == ptr["session"] else 1
        json.dump({"session": ptr["session"], "events": events, "n": n}, open(COUNT, "w"))
        if n > int(os.environ.get("MI_LOOP_STOP_MAX_BLOCKS", "3")): return
        print(json.dumps({"decision": "block", "reason":
                          f"[kernel-loop] loop {ptr['session']} is still running (phase {phase}). Run `bin/lc next` and do what it says "
                          "(see the kernel-loop skill, step table). If you need the human, run `bin/lc stop --reason human_pause --detail \"<why>\"` "
                          "and then report; do not end the turn with a question."}, ensure_ascii=False))
    except Exception as e:  # never trap a session because the hook broke
        print(f"[kernel-loop stop hook] {type(e).__name__}: {e}", file=sys.stderr)


if __name__ == "__main__":
    main(); sys.exit(0)
