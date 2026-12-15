"""CPU-only tests for the Claude Code flow: bin/lc, the record templates, and the two hooks.
No model call, no GPU. Run: python3 skills/kernel-loop/tests/test_claude_flow.py -v

What this proves: the template files are accepted by the ledger through a bootstrap round and a
fan-out round, and the hook scripts decide as documented for synthetic hook input.
What it does not prove: that Claude Code sends that input (agent_type, session_id) - see docs/claude-code-flow.md.
"""
import hashlib, json, os, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
TPL = os.path.join(HERE, "..", "templates")
LC, GATE, STOP = f"{REPO}/bin/lc", f"{REPO}/.claude/hooks/loop_gate.py", f"{REPO}/.claude/hooks/loop_stop.py"
APPROVAL = "MI-G0G1-APPROVED: toy-gemm cfg=rev1 brief=rev1"


def tpl(name): return json.load(open(os.path.join(TPL, name), encoding="utf-8"))


class Flow(unittest.TestCase):
    def setUp(s):
        s.d = tempfile.TemporaryDirectory(); s.root = os.path.join(s.d.name, "task"); os.makedirs(f"{s.root}/records/evidence")
        s.env = {**os.environ, "MI_LOOP_POINTER_DIR": s.d.name}
        cfg = tpl("loop-config.example.json")
        cfg.update(objective="toy", approval_text=APPROVAL, max_rounds=1,
                   optimizer_models=[{"provider": "anthropic", "model": "fable"}], verification_models=[{"provider": "anthropic", "model": "sonnet"}],
                   targets=[{"bucket": "b1", "max_ns": 500}, {"bucket": "guard"}])
        s.cfgp = f"{s.root}/records/loop-config.json"; json.dump(cfg, open(s.cfgp, "w"))

    def tearDown(s): s.d.cleanup()

    def lc(s, *a, ok=True):
        r = subprocess.run([sys.executable, LC, *a], capture_output=True, text=True, env=s.env)
        j = json.loads(r.stdout); s.assertEqual(j["ok"], ok, j); return j

    def act(s, who, tok, cmd, *a, ok=True): return s.lc(cmd, "--actor", who, "--token", tok, *a, ok=ok)

    def put(s, name, obj):
        p = f"{s.root}/records/evidence/{name}"; json.dump(obj, open(p, "w"), ensure_ascii=False); return p

    def hook(s, script, ev):
        r = subprocess.run([sys.executable, script], input=json.dumps(ev), capture_output=True, text=True, env=s.env)
        s.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout) if r.stdout.strip() else None

    def gate(s, tool, who=None, **ti):
        ev = {"hook_event_name": "PreToolUse", "session_id": "sess-root", "cwd": REPO, "tool_name": tool, "tool_input": ti}
        if who: ev["agent_type"] = who
        out = s.hook(GATE, ev)
        return not out or out["hookSpecificOutput"]["permissionDecision"] != "deny"

    def stop(s, session="sess-root"): return bool(s.hook(STOP, {"hook_event_name": "Stop", "session_id": session}))

    def receipts(s, who, tok, skill):
        s.act(who, tok, "receipt", "--kind", "skill", "--name", skill)
        s.act(who, tok, "receipt", "--kind", "wiki", "--name", "symptom: ds_read_b128 普遍慢")
        s.act(who, tok, "receipt", "--kind", "wiki", "--name", "page: 02 §1.4")
        s.act(who, tok, "receipt", "--kind", "wiki", "--name", "LDS", "--arch", "mi400", ok=False)   # loop is pinned to mi355

    def optimizer_round(s, n, workers=0):
        nx = s.lc("next"); s.assertEqual(nx["model"], "anthropic/fable")
        o = f"r{n}-opt"; t = s.lc("assign-optimizer", "--actor", o, "--model", nx["model"])["token"]
        s.receipts(o, t, "mi355-gemm-optimization")
        if n > 0:
            an = tpl("analysis.example.json"); prior = s.lc("prior-notes")["prior"]; an["prior_notes_sha"] = prior["sha"]
            s.act(o, t, "analyze", "--file", s.put(f"an{n}.json", an))
        for i in range(workers):
            w = f"r{n}-w{i}"; wt = s.act(o, t, "register-worker", "--worker", w, "--batch", f"r{n}", "--direction", "d")["token"]
            s.receipts(w, wt, "mi355-gemm-optimization")
            s.act(w, wt, "worker-result", "--file", s.put(f"{w}.json", tpl("worker-result.example.json")))
        h = tpl("handoff.example.json"); h.update(kernel_commit=f"c{n}", code_object_sha256=f"sha{n}", targets_covered=["b1", "guard"])
        s.act(o, t, "handoff", "--file", s.put(f"h{n}.json", h))
        return o

    def verifier_round(s, n, ns):
        nx = s.lc("next"); s.assertEqual((nx["phase"], nx["model"]), ("start_verifier", "anthropic/sonnet"))
        v = f"r{n}-ver"; t = s.lc("register-verifier", "--actor", v, "--model", nx["model"])["token"]
        s.receipts(v, t, "mi355-profiling")
        vd = tpl("verdict.example.json"); vd.update(verifier=v, code_object_sha256=f"sha{n}", buckets={})
        for b in ("b1", "guard"):
            log = f"{s.root}/records/evidence/r{n}.{b}.log"; open(log, "w").write("avg\n")
            vd["buckets"][b] = {"native_latency_ns": 1000, "mono_latency_ns": ns, "measurement_log": log}
        s.act(v, t, "verdict", "--file", s.put(f"v{n}.json", vd))
        s.lc("finish-actor", "--actor", v, "--status", "finished")

    def test_templates_drive_a_bootstrap_and_a_fanout_round_and_hooks_decide_by_role(s):
        sealed, ledger, src = f"{s.root}/records/sealed/t.py", f"{s.root}/records/single-loop/S/state.json", f"{REPO}/csrc/k.cc"  # src: a path outside /tmp, never created
        s.assertTrue(s.gate("Read", "kernel-optimizer", file_path=sealed))            # nothing armed: the hook is inert
        s.lc("next", ok=False)
        s.lc("arm", "--root", s.root, "--session", "S")
        s.assertTrue(s.gate("Bash", command=f"bin/lc arm --root {s.root} --session S"))  # root arming: owner recorded
        s.lc("init", "--config", s.cfgp, "--approval", APPROVAL)
        s.assertTrue(s.stop())                                                         # root owes a step (new_round)
        s.assertFalse(s.stop("another-session"))

        o = s.optimizer_round(0)                                                       # bootstrap: no analyze, no workers
        s.assertEqual(s.lc("next")["phase"], "wait_optimizer"); s.assertFalse(s.stop())  # an actor is running: root may wait
        s.lc("finish-actor", "--actor", o, "--status", "finished")

        s.assertFalse(s.gate("Read", "kernel-optimizer", file_path=sealed)); s.assertFalse(s.gate("Grep", path=f"{s.root}/records/sealed"))
        s.assertTrue(s.gate("Read", "kernel-verifier", file_path=sealed)); s.assertTrue(s.gate("Write", "kernel-verifier", file_path=sealed))
        s.assertFalse(s.gate("Write", file_path=ledger)); s.assertFalse(s.gate("Read", "kernel-worker", file_path=ledger)); s.assertTrue(s.gate("Read", file_path=ledger))
        s.assertFalse(s.gate("Write", "kernel-verifier", file_path=src)); s.assertTrue(s.gate("Write", "kernel-optimizer", file_path=src))
        s.assertTrue(s.gate("Write", "kernel-verifier", file_path=f"{s.root}/records/evidence/v.json"))
        s.assertFalse(s.gate("Write", "kernel-optimizer", file_path=f"{s.root}/records/loop-config.json"))
        s.assertFalse(s.gate("Bash", "kernel-optimizer", command=f"cat {s.root}/records/sealed/t.py")); s.assertTrue(s.gate("Bash", "kernel-verifier", command="ls records/sealed"))
        s.assertFalse(s.gate("Bash", "kernel-optimizer", command="cat tasks/x/records/single-loop/S/state.json")); s.assertTrue(s.gate("Bash", "kernel-optimizer", command="bin/lc status"))
        s.assertFalse(s.gate("AskUserQuestion", questions=[]))

        s.verifier_round(0, 900); s.assertEqual(s.lc("settle")["outcome"], "baseline-established")
        o = s.optimizer_round(1, workers=2); s.lc("finish-actor", "--actor", o, "--status", "finished")
        s.assertEqual([s.stop() for _ in range(4)], [True, True, True, False])         # block cap without ledger progress
        s.verifier_round(1, 400); st = s.lc("settle"); s.assertEqual(st["outcome"], "new-champion")
        nx = s.lc("next"); s.assertEqual((nx["phase"], nx["status"]), ("done", "MET"))
        ck = s.lc("check"); s.assertEqual(ck["violations"], []); s.assertEqual(ck["fanout"]["r1"]["workers"], 2)
        s.assertFalse(s.stop()); s.assertTrue(s.gate("AskUserQuestion", questions=[]))  # loop over: the session is free again
        s.assertEqual(s.lc("where")["next"]["phase"], "done")

    def test_arm_refuses_to_replace_a_running_loop(s):
        s.lc("arm", "--root", s.root, "--session", "S"); s.lc("init", "--config", s.cfgp, "--approval", APPROVAL)
        other = os.path.join(s.d.name, "task2"); os.makedirs(other)
        s.assertIn("another loop", s.lc("arm", "--root", other, "--session", "T", ok=False)["error"])
        s.lc("stop", "--reason", "human_pause"); s.lc("arm", "--root", other, "--session", "T")

    def test_gate_fails_closed_on_protected_paths_when_state_is_unreadable(s):
        s.lc("arm", "--root", s.root, "--session", "S"); os.makedirs(f"{s.root}/records/single-loop/S"); open(f"{s.root}/records/single-loop/S/state.json", "w").write("{broken")
        ev = {"tool_name": "Read", "tool_input": {"file_path": f"{s.root}/records/sealed/t.py"}, "agent_type": "kernel-optimizer"}
        r = subprocess.run([sys.executable, GATE], input=json.dumps(ev), capture_output=True, text=True, env=s.env); s.assertEqual(r.returncode, 2)
        ev["tool_input"]["file_path"] = f"{s.root}/src/k.cc"
        r = subprocess.run([sys.executable, GATE], input=json.dumps(ev), capture_output=True, text=True, env=s.env); s.assertEqual(r.returncode, 0)


if __name__ == "__main__":
    unittest.main()
