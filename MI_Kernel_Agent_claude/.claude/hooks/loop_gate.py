#!/usr/bin/env python3
"""PreToolUse hook for the Claude Code single loop (stdlib only). TRIAL, not admitted.

Does nothing unless a loop is armed (tasks/.active-loop.json, written by `bin/lc arm`).
While one is armed it refuses, by the role of the calling agent (hook input `agent_type`:
absent = the root session, otherwise the name of the .claude/agents/ definition):

  ledger   <root>/records/single-loop/**   no file-tool writes by anyone (only bin/lc writes it);
                                           no reads or shell access by optimizer / worker / verifier
  sealed   cfg.sealed_paths                verifier only (read and write)
  frozen   cfg.readonly_paths              nobody writes
  verifier                                 file-tool writes only under <root>/records/ or /tmp
  AskUserQuestion                          refused while the loop is running (log a decision instead)

It also remembers which Claude session armed the loop, for the Stop hook.

Limits: shell commands are matched as text, so a rewritten path (variables, base64) passes; a tool
the host does not route through hooks is not seen; agent_type is what the host reports.
"""
import json, os, re, sys

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PTR_DIR = os.environ.get("MI_LOOP_POINTER_DIR") or os.path.join(REPO, "tasks")  # env override: tests only
PTR = os.path.join(PTR_DIR, ".active-loop.json")
OWNER = os.path.join(PTR_DIR, ".active-loop.owner")
ACTORS = ("kernel-optimizer", "kernel-worker", "kernel-verifier")
WRITE_TOOLS = ("Write", "Edit", "MultiEdit", "NotebookEdit")
READ_TOOLS = ("Read", "Grep", "Glob")


def deny(reason):
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                             "permissionDecisionReason": "[kernel-loop gate] " + reason}}, ensure_ascii=False))
    sys.exit(0)


def under(path, base):
    path, base = os.path.realpath(path), os.path.realpath(base)
    return path == base or path.startswith(base.rstrip("/") + "/")


def decide(ev):
    if not os.path.exists(PTR): return
    ptr = json.load(open(PTR)); root, sess = ptr["root"], ptr["session"]
    tool, ti, who = ev.get("tool_name", ""), ev.get("tool_input") or {}, ev.get("agent_type") or "root"
    cmd = ti.get("command", "") if tool == "Bash" else ""
    if who == "root" and tool == "Bash" and re.search(r"\blc\s+(arm|init)\b", cmd) and ev.get("session_id"):
        open(OWNER, "w").write(ev["session_id"])  # the Stop hook only holds the session that drives the loop
    sp = os.path.join(root, "records", "single-loop", sess, "state.json")
    if not os.path.exists(sp): return
    st = json.load(open(sp)); cfg = st["cfg"]
    ledger = os.path.join(root, "records", "single-loop")
    sealed = [os.path.join(root, p) for p in cfg.get("sealed_paths", ["records/sealed"])]
    frozen = [os.path.join(root, p) for p in cfg.get("readonly_paths", [])]

    if tool == "AskUserQuestion":
        sys.path.insert(0, os.path.join(REPO, "agent", "loop", "portable-py"))
        import loop_cli
        if loop_cli.cur_phase(st) not in ("done", "stopped"):
            deny("the loop is running: do not ask the human. Choose, and record it with `bin/lc decision --topic T --chosen C --options \"a|b\" --why W`. "
                 "A real human checkpoint (permission, safety, budget) is `bin/lc stop --reason <code> --detail <why>` by the root.")
        return

    path = ti.get("file_path") or ti.get("notebook_path") or ti.get("path") or ""
    if tool in WRITE_TOOLS + READ_TOOLS and path:
        path = path if os.path.isabs(path) else os.path.join(ev.get("cwd") or REPO, path)
        write = tool in WRITE_TOOLS
        if under(path, ledger) and (write or who in ACTORS):
            deny("records/single-loop/** is the ledger: only `bin/lc` writes it" + ("" if write else ", and actors do not read it (use `bin/lc prior-notes` / `status`)"))
        if any(under(path, s) for s in sealed) and who != "kernel-verifier":
            deny("sealed path: the hidden gate set belongs to this round's verifier only")
        if write and any(under(path, f) or os.path.realpath(path).startswith(os.path.realpath(f)) for f in frozen):
            deny("frozen / read-only path (changing the acceptance contract needs a new human approval)")
        if write and who == "kernel-verifier" and not (under(path, os.path.join(root, "records")) or under(path, "/tmp")):
            deny("the verifier does not edit code: write evidence under <task root>/records/ only")
        return

    if tool == "Bash" and cmd:
        seg_sealed = [os.path.relpath(s, root) for s in sealed]
        if who != "kernel-verifier" and any(s.rstrip("/") in cmd for s in seg_sealed):
            deny("shell command names a sealed path: verifier only")
        if who in ACTORS and "records/single-loop" in cmd:
            deny("shell command names the ledger directory: use `bin/lc` commands instead")


def main():
    raw = sys.stdin.read()
    try:
        ev = json.loads(raw)
        if os.environ.get("MI_LOOP_GATE_DEBUG"):  # what does this host actually send? one line per call
            with open(os.environ["MI_LOOP_GATE_DEBUG"], "a") as f:
                f.write(json.dumps({k: ev.get(k) for k in ("hook_event_name", "tool_name", "agent_type", "agent_id", "session_id")}) + "\n")
        decide(ev)
    except SystemExit:
        raise
    except Exception as e:  # a broken hook must not open the sealed set or the ledger; everything else passes
        if "records/sealed" in raw or "records/single-loop" in raw:
            print(f"[kernel-loop gate] hook error ({type(e).__name__}: {e}); refusing a call that names a protected path", file=sys.stderr)
            sys.exit(2)
    sys.exit(0)


if __name__ == "__main__":
    main()
