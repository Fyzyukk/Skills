"""CPU-only tests for loop_cli.py / loop_driver.py. Run: python3 agent/loop/portable-py/test_loop.py -v
(from the repo root; uses a fake host, no model call, no GPU)."""
import json, os, subprocess, sys, tempfile, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
WIKI = os.path.isfile(os.path.join(HERE, "..", "..", "..", "skills", "kernel-wiki", "scripts", "query.py"))  # public copy ships without the knowledge base
needs_wiki = unittest.skipUnless(WIKI, "skills/kernel-wiki not present: wiki/skill receipts cannot run")
CLI, DRV = f"{HERE}/loop_cli.py", f"{HERE}/loop_driver.py"
APPROVAL = "MI-G0G1-APPROVED: toy-v1 manifest=abc12345"
CFG = {"objective": "toy", "targets": [{"bucket": "small", "max_ns": 100}, {"bucket": "large"}], "max_rounds": 2, "max_wall_seconds": 600,
       "min_improvement_fraction": 0.01, "bootstrap": {"max_attempts": 2}, "measurement_protocol": {"testGraph": True, "num_iters": 101, "num_warmup": 2, "num_rotate_args": 0},
       "optimizer_models": [{"provider": "p", "model": "A"}, {"provider": "p", "model": "B"}]}

class Base(unittest.TestCase):
    def setUp(s):
        s.d = tempfile.TemporaryDirectory(); s.root = s.d.name; s.cfg = dict(CFG)
    def tearDown(s): s.d.cleanup()
    def lc(s, *a, env=None, ok=True):
        r = subprocess.run([sys.executable, "-I", CLI, "--root", s.root, "--session", "S", *a], capture_output=True, text=True, env={**os.environ, **(env or {})})
        j = json.loads(r.stdout); s.assertEqual(j["ok"], ok, j); return j
    def init(s, **kw):
        s.cfg.update(kw); p = f"{s.root}/cfg.json"; json.dump(s.cfg, open(p, "w")); return s.lc("init", "--config", p, "--approval", APPROVAL)

class T(Base):
    def test_init_guards(s):
        json.dump(s.cfg, open(f"{s.root}/cfg.json", "w"))
        s.assertIn("approval", s.lc("init", "--config", f"{s.root}/cfg.json", "--approval", "yes", ok=False)["error"])
        s.cfg["optimizer_models"] = s.cfg["optimizer_models"][:1]; json.dump(s.cfg, open(f"{s.root}/cfg.json", "w"))
        s.assertIn(">=2", s.lc("init", "--config", f"{s.root}/cfg.json", "--approval", APPROVAL, ok=False)["error"])
    @needs_wiki
    def test_rotation_ids_tokens_verifier(s):
        s.init(); n = s.lc("next"); s.assertEqual((n["phase"], n["model"], n["round"]), ("new_round", "p/A", 0))
        s.lc("assign-optimizer", "--actor", "o1", "--model", "p/B", ok=False)       # wrong model: no silent substitution
        t = s.lc("assign-optimizer", "--actor", "o1", "--model", "p/A")["token"]
        s.lc("assign-optimizer", "--actor", "o1", "--model", "p/A", ok=False)
        s.lc("receipt", "--actor", "o1", "--token", "bad", "--kind", "skill", "--name", "kernel-wiki", ok=False)
        s.lc("receipt", "--actor", "o1", "--token", t, "--kind", "skill", "--name", "kernel-wiki")
        s.lc("handoff", "--actor", "o1", "--token", t, "--file", "/nonexistent", ok=False)  # wiki receipts missing / bad file
        s.lc("finish-actor", "--actor", "o1", "--status", "finished")
        s.assertEqual(s.lc("next")["phase"], "repair_optimizer")
    def test_gate_sealed(s):
        s.init(); t = s.lc("assign-optimizer", "--actor", "o1", "--model", "p/A")["token"]
        g = lambda p, tool="read": s.lc("gate", "--actor", "o1", "--token", t, "--tool", tool, "--path", p)["allow"]
        s.assertFalse(g(f"{s.root}/records/sealed/x")); s.assertFalse(g(f"{s.root}/records/single-loop/S/state.json")); s.assertTrue(g(f"{s.root}/src/a.cu", "write"))
    def test_no_max_ns_is_not_vacuously_met(s):
        s.init(bootstrap=None, targets=[{"bucket": "small"}], functional_latency_ns={"small": 10}); s.cfg.pop("bootstrap")
        s.assertEqual(s.lc("next")["phase"], "new_round")
    def test_deadline_stops(s):
        s.init(max_wall_seconds=1); import time; time.sleep(1.2)
        s.lc("assign-optimizer", "--actor", "o1", "--model", "p/A", ok=False); s.assertEqual(s.lc("next")["phase"], "stopped")
        s.lc("resume", ok=False) if False else None
    def drive(s, mode=None, extra=()):
        hosts = {"models": {m: {"command": [sys.executable, f"{HERE}/fake_host.py"], "env": {"FAKE_ROOT": s.root, "FAKE_SESSION": "S", "FAKE_MODE": mode or ""}, "timeout_s": 120} for m in ("p/A", "p/B")}}
        json.dump(hosts, open(f"{s.root}/hosts.json", "w"))
        r = subprocess.run([sys.executable, "-I", DRV, "--root", s.root, "--session", "S", "--hosts", f"{s.root}/hosts.json", *extra], capture_output=True, text=True)
        return r
    @needs_wiki
    def test_full_bootstrap_loop_via_driver(s):
        s.init(); r = s.drive(); s.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        st = s.lc("status"); s.assertTrue(st["booted"]); s.assertEqual(st["rounds_done"], 2)
        models = [x["opt_model"] for x in json.load(open(f"{s.root}/records/single-loop/S/state.json"))["rounds"]]
        s.assertEqual(models, ["p/A", "p/B", "p/A"])                     # strict alternation
        s.assertEqual(s.lc("check")["violations"], [])
        s.assertIn(json.loads(r.stdout)["status"], ("MET", "BUDGET_EXHAUSTED"))
    @needs_wiki
    def test_driver_repairs_crashed_optimizer_same_actor(s):
        s.init(); r = s.drive("crash_once"); s.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        rd = json.load(open(f"{s.root}/records/single-loop/S/state.json"))["rounds"][0]; s.assertEqual(rd["repairs"], 1)
    def test_dry_run_assigns_nothing(s):
        s.init(); r = s.drive(extra=["--dry-run"]); s.assertEqual(r.returncode, 0); s.assertEqual(s.lc("next")["phase"], "new_round")
    def test_missing_host_model_is_error_not_substitution(s):
        s.init(); json.dump({"models": {}}, open(f"{s.root}/hosts.json", "w"))
        r = subprocess.run([sys.executable, "-I", DRV, "--root", s.root, "--session", "S", "--hosts", f"{s.root}/hosts.json"], capture_output=True, text=True)
        s.assertEqual(r.returncode, 2)
FAN = dict(CFG, flow="claude-fanout", max_rounds=3, targets=[{"bucket": "small"}], functional_latency_ns={"small": 1000}, max_workers=2,
           optimizer_models=[{"provider": "a", "model": "claude"}], verification_models=[{"provider": "b", "model": "gpt"}])
FAN.pop("bootstrap")
NOTES = {"tried": ["x"], "falsified": ["y"], "open_questions": [], "next_candidates": ["z"], "pointers": ["p"]}

class Fan(Base):
    def setUp(s):
        Base.setUp(s); s.cfg = dict(FAN)
    def w(s, name, obj):
        p = f"{s.root}/{name}"; json.dump(obj, open(p, "w")); return p
    def A(s, actor, tok, *a, ok=True): return s.lc(*a[:1], "--actor", actor, "--token", tok, *a[1:], ok=ok)
    def recs(s, actor, tok):
        s.A(actor, tok, "receipt", "--kind", "wiki", "--name", "LDS bandwidth"); s.A(actor, tok, "receipt", "--kind", "skill", "--name", "kernel-wiki")
    def one_round(s, n, notes=NOTES, workers=0, ratio=0.5):
        model = "a/claude"; o = f"o{n}"; t = s.lc("assign-optimizer", "--actor", o, "--model", model)["token"]
        s.recs(o, t); prior = s.lc("prior-notes")["prior"]
        an = {"profile_directions": [{"mechanism": "a"}, {"mechanism": "b"}], "proposals": [{"estimate": 1, "falsifier": "f"}]}
        if prior: an["prior_notes_sha"] = prior["sha"]
        s.A(o, t, "analyze", "--file", s.w(f"an{n}.json", an))
        wt = []
        for i in range(workers): wt.append((f"w{n}{i}", s.A(o, t, "register-worker", "--worker", f"w{n}{i}", "--batch", f"B{n}")["token"]))
        for wid, wtok in wt: s.A(wid, wtok, "worker-result", "--file", s.w(f"{wid}.json", {"summary": "found x"}))
        h = {"kernel_commit": "c", "code_object_sha256": f"sha{n}", "targets_covered": ["small"]}
        if notes is not None: h["round_notes"] = notes
        r = s.A(o, t, "handoff", "--file", s.w(f"h{n}.json", h), ok=notes is not None); s.lc("finish-actor", "--actor", o, "--status", "finished")
        return o, t, r
    def verify(s, n, ratio=0.5):
        v = f"v{n}"; t = s.lc("register-verifier", "--actor", v, "--model", "b/gpt")["token"]; s.recs(v, t)
        log = f"{s.root}/log{n}.txt"; open(log, "w").write("avg\n")
        s.A(v, t, "verdict", "--file", s.w(f"v{n}.json", {"verifier": v, "code_object_sha256": f"sha{n}", "hidden_gate": "PASS", "valid": True,
            "buckets": {"small": {"native_latency_ns": 1000, "mono_latency_ns": 1000 * ratio ** n, "measurement_log": log}}}))
        s.lc("finish-actor", "--actor", v, "--status", "finished"); return s.lc("settle")
    def test_init_rules(s):
        c = dict(FAN, optimizer_models=FAN["optimizer_models"] + [{"provider": "a", "model": "claude2"}]); json.dump(c, open(f"{s.root}/c.json", "w"))
        s.assertIn("one optimizer", s.lc("init", "--config", f"{s.root}/c.json", "--approval", APPROVAL, ok=False)["error"])
        c = dict(FAN, verification_models=[{"provider": "a", "model": "claude"}]); json.dump(c, open(f"{s.root}/c.json", "w"))
        s.assertIn("none may equal", s.lc("init", "--config", f"{s.root}/c.json", "--approval", APPROVAL, ok=False)["error"])
    @needs_wiki
    def test_no_rotation_multi_round_handoff_and_fanout(s):
        s.init()
        s.one_round(1, workers=2); s.assertEqual(s.verify(1)["outcome"], "new-champion")
        # round 2: same model again, must bind to round-1 notes
        t = s.lc("assign-optimizer", "--actor", "o2", "--model", "a/claude")["token"]; s.recs("o2", t)
        p = s.lc("prior-notes")["prior"]; s.assertEqual((p["round"], p["notes"]["tried"]), (1, ["x"]))
        an = {"profile_directions": [{"mechanism": "a"}, {"mechanism": "b"}], "proposals": [{"estimate": 1, "falsifier": "f"}]}
        s.assertIn("prior_notes_sha", s.A("o2", t, "analyze", "--file", s.w("bad.json", an), ok=False)["error"])
        an["prior_notes_sha"] = "0" * 64; s.A("o2", t, "analyze", "--file", s.w("bad2.json", an), ok=False)
        an["prior_notes_sha"] = p["sha"]; s.A("o2", t, "analyze", "--file", s.w("good.json", an))
        s.assertEqual(s.lc("check")["violations"], [])
        fo = s.lc("check")["fanout"]; s.assertEqual(fo["B1"]["workers"], 2)
    @needs_wiki
    def test_worker_limits(s):
        s.init(); o = "o1"; t = s.lc("assign-optimizer", "--actor", o, "--model", "a/claude")["token"]
        w1 = s.A(o, t, "register-worker", "--worker", "w1")["token"]; w2 = s.A(o, t, "register-worker", "--worker", "w2")["token"]
        s.A(o, t, "register-worker", "--worker", "w3", ok=False)                       # max_workers
        s.A("w1", w1, "register-worker", "--worker", "w9", ok=False)                   # no nesting
        s.A("w1", w1, "handoff", "--file", s.w("h.json", {}), ok=False)                # worker cannot hand off
        s.A("w1", w1, "analyze", "--file", s.w("a.json", {}), ok=False)
        s.recs(o, t); an = {"profile_directions": [{"mechanism": "a"}, {"mechanism": "b"}], "proposals": [{"estimate": 1, "falsifier": "f"}]}
        s.A(o, t, "analyze", "--file", s.w("an.json", an))
        h = {"kernel_commit": "c", "code_object_sha256": "s", "targets_covered": ["small"], "round_notes": NOTES}
        s.assertIn("workers still running", s.A(o, t, "handoff", "--file", s.w("h2.json", h), ok=False)["error"])
        s.A("w1", w1, "worker-result", "--file", s.w("r.json", {"summary": "ok"})); s.A(o, t, "worker-abandon", "--worker", "w2", "--reason", "dead")
        s.A(o, t, "handoff", "--file", s.w("h3.json", h))
    @needs_wiki
    def test_handoff_needs_notes(s):
        s.init(); _, _, r = s.one_round(1, notes=None); s.assertIn("round_notes", r["error"])
        s.lc("reopen-actor", "--actor", "o1")  # same actor can repair

if __name__ == "__main__": unittest.main()
