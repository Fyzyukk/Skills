#!/usr/bin/env python3
"""Deterministic CLI double. CPU-only synthetic records, NOT kernel or model evidence."""
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys

args = sys.argv[1:]
brief = sys.stdin.read()
role = "optimizer" if brief.startswith("# OPTIMIZER") else "verifier"
actor = os.environ["MI_LOOP_ACTOR"]
assert os.environ["MI_LOOP_TOKEN"] not in brief
assert "PI_PROVIDER" not in os.environ and "PI_MODEL" not in os.environ
assert "Agent tool" not in brief and "claude-fanout" not in brief
assert "--no-session" in args and "--print" in args and "--no-approve" in args
assert "--no-skills" in args and "--no-extensions" in args
assert any(p.endswith(f"/roles/{role}.md") and Path(p).is_file() for p in args)
assert ("edit" in args[args.index("--tools") + 1].split(",")) == (role == "optimizer")
os.environ["PI_PROVIDER"] = args[args.index("--provider") + 1]
os.environ["PI_MODEL"] = args[args.index("--model") + 1]
assert os.environ["PI_MODEL"] == role
lc_cmd = shlex.split(re.search(r"Replace LC in each Bash invocation with: (.+)", brief)[1])


def lc(*command, ok=True):
    run = subprocess.run(lc_cmd + list(command), text=True, capture_output=True, timeout=10)
    data = json.loads(run.stdout)
    assert (run.returncode == 0) == ok and data["ok"] == ok, data
    return data


def save(name, data):
    path = evidence / name
    path.write_text(json.dumps(data))
    return str(path)


root = Path.cwd()
evidence = root / "records/evidence" / actor
evidence.mkdir(parents=True, exist_ok=True)
rd = int(re.search(r"\(round (\d+),", brief)[1])
assert "Target: gfx1250" in brief
assert not any("mi355-" in path for path in args)
method = "mi455-gemm-optimization" if role == "optimizer" else "mi455-profiling"
assert f"Your method: {method}." in brief
lc("receipt", "--kind", "skill", "--name", method)
queries = ["gemm1250:04-pipeline#4", "gemm1250:03-wmma-layout#2"] if role == "optimizer" else [
    "profiling1250:measurement#1", "profiling1250:counters#1"]
for q in queries:
    reply = lc("receipt", "--kind", "wiki", "--name", "page:" + q)
    assert q in reply["content_preview"]
lc("settle", ok=False)
if role == "optimizer":
    assert not lc("gate", "--tool", "read", "--path", "records/sealed/tests")['allow']
    if rd:
        prior = lc("prior-notes")["prior"]
        assert prior["sha"] in brief
        analysis = {"profile_directions": [{"mechanism": "TDM"}, {"mechanism": "DS"}],
                    "proposals": [{"estimate": 0.1, "falsifier": "synthetic only"}]}
        lc("analyze", "--file", save("missing-notes.json", analysis), ok=False)
        analysis["prior_notes_sha"] = prior["sha"]
        lc("analyze", "--file", save("analysis.json", analysis))
    artifact = evidence / "synthetic-object.txt"
    artifact.write_text("not a real binary: " + actor)
    h = {"kernel_commit": "synthetic", "code_object_path": str(artifact),
         "code_object_sha256": hashlib.sha256(artifact.read_bytes()).hexdigest(),
         "targets_covered": ["test", "guard"],
         "round_notes": {"tried": ["fixture"], "falsified": [], "open_questions": [], "next_candidates": [], "pointers": []}}
    lc("handoff", "--file", save("handoff.json", h))
else:
    assert not lc("gate", "--tool", "write", "--path", "src/impl.hip")["allow"]
    assert lc("gate", "--tool", "write", "--path", str(evidence / "verdict.json"))["allow"]
    h = json.loads(brief.split("Handoff to verify: ")[-1])
    sha = hashlib.sha256(Path(h["code_object_path"]).read_bytes()).hexdigest()
    assert sha == h["code_object_sha256"]
    v = {"verifier": actor, "code_object_sha256": sha, "valid": True, "hidden_gate": "PASS", "buckets": {}}
    for b in ("test", "guard"):
        v["buckets"][b] = {"native_latency_ns": 1000, "mono_latency_ns": 900 if not rd else 800,
                           "measurement_log": save(b + ".json", {"fixture": True})}
    lc("verdict", "--file", save("bad.json", {**v, "code_object_sha256": "wrong"}), ok=False)
    lc("verdict", "--file", save("verdict.json", v))
