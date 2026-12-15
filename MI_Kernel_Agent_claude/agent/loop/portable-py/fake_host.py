#!/usr/bin/env python3
"""Deterministic stand-in for an agent host, used by test_loop.py (no model call)."""
import json, os, subprocess, sys
root, sess = os.environ["FAKE_ROOT"], os.environ["MI_LOOP_ACTOR"] and os.environ["FAKE_SESSION"]
prompt = sys.stdin.read()
cli = os.path.join(os.path.dirname(os.path.abspath(__file__)), "loop_cli.py")
def lc(*a):
    r = subprocess.run([sys.executable, cli, "--root", root, "--session", sess, *a], capture_output=True, text=True)
    assert r.stdout, r.stderr; j = json.loads(r.stdout); assert j["ok"], j; return j
role = "verifier" if "# VERIFIER" in prompt else "optimizer"
w = os.path.join(root, "work"); os.makedirs(w, exist_ok=True)
a = os.environ["MI_LOOP_ACTOR"]
if os.environ.get("FAKE_MODE") == "crash_once" and role == "optimizer" and not os.path.exists(f"{w}/crashed"):
    open(f"{w}/crashed", "w").close(); sys.exit(1)
lc("receipt", "--kind", "wiki", "--name", "LDS bandwidth"); lc("receipt", "--kind", "skill", "--name", "kernel-wiki")
if role == "optimizer":
    json.dump({"profile_directions": [{"mechanism": "lds"}, {"mechanism": "hbm"}], "proposals": [{"estimate": 1, "falsifier": "x"}]}, open(f"{w}/{a}.an.json", "w"))
    lc("analyze", "--file", f"{w}/{a}.an.json")
    h = {"kernel_commit": "c-" + a, "code_object_sha256": "sha-" + a, "targets_covered": ["small", "large"]}
    json.dump(h, open(f"{w}/{a}.h.json", "w")); lc("decision", "--topic", "t", "--chosen", "c"); lc("handoff", "--file", f"{w}/{a}.h.json")
else:
    st = json.loads(subprocess.run([sys.executable, cli, "--root", root, "--session", sess, "status"], capture_output=True, text=True).stdout)
    ho = st["round"]["handoff"]; scale = float(os.environ.get("FAKE_SCALE", "0.5")) ** max(st["round"]["n"], 1)
    b = {}
    for t, base in (("small", 1000), ("large", 5000)):
        open(f"{w}/{a}.{t}.log", "w").write(f"avg {base} us\n")
        b[t] = {"native_latency_ns": base, "mono_latency_ns": base * (0.9 if st["round"]["boot"] else scale), "measurement_log": f"{w}/{a}.{t}.log"}
    json.dump({"verifier": a, "code_object_sha256": ho["code_object_sha256"], "hidden_gate": "PASS", "valid": True, "buckets": b}, open(f"{w}/{a}.v.json", "w"))
    lc("verdict", "--file", f"{w}/{a}.v.json")
