"""CPU-only. The driver uses a temporary CLI double. Real Pi only receives RPC get_commands."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
PORTABLE = REPO / "agent/loop/portable-py"
TEMPLATE = HERE.parent / "templates/loop-config.example.json"
APPROVAL = "MI-G0G1-APPROVED: synthetic-test-only r1, CPU fixture"


class PiFlow(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="cpu pi test ")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.args = ["--root", str(self.root), "--session", "S"]
        self.state = self.root / "records/single-loop/S/state.json"
        self.brief = self.root / "records/brief.md"
        self.brief.parent.mkdir()
        self.brief.write_text("CPU fixture only. No GPU, network or model.")
        self.cfg = json.loads(TEMPLATE.read_text())
        self.cfg.update(objective="cpu fixture", approval_text=APPROVAL, max_rounds=1, max_wall_seconds=240,
                        optimizer_models=[{"provider": "fixture", "model": "optimizer"}],
                        verification_models=[{"provider": "fixture", "model": "verifier"}],
                        targets=[{"bucket": "test", "max_ns": 850}, {"bucket": "guard"}])
        self.cfg["measurement_protocol"].update(aiter_commit="fixture", device="none", tolerance="test")
        double = self.root / "pi"
        shutil.copyfile(HERE / "fake_pi.py", double)
        double.chmod(0o700)
        self.env = {"PATH": f"{self.root}:{os.environ['PATH']}", "HOME": str(self.root), "PYTHONDONTWRITEBYTECODE": "1",
                    "PI_PROVIDER": "parent", "PI_MODEL": "parent", "PI_OFFLINE": "1"}

    def run_cli(self, file, args, env):
        return subprocess.run([sys.executable, "-I", "-B", PORTABLE / file, *self.args, *args],
                              capture_output=True, text=True, timeout=45, env={**self.env, **env})

    def lc(self, *args, ok=True, **env):
        r = self.run_cli("loop_cli.py", args, env)
        self.assertEqual(r.returncode == 0, ok, r.stdout + r.stderr)
        j = json.loads(r.stdout)
        self.assertEqual(j["ok"], ok, j)
        return j

    def init(self, ok=True, approval=APPROVAL, **changes):
        path = self.root / "records/loop-config.json"
        path.write_text(json.dumps({**self.cfg, **changes}))
        return self.lc("init", "--config", str(path), "--approval", approval, ok=ok)

    def drive(self, *args, rc=0):
        r = self.run_cli("loop_driver.py", ["--pi", *args], {})
        self.assertEqual(r.returncode, rc, r.stdout + r.stderr)
        return json.loads(r.stdout) if r.stdout else {}

    def optimizer(self):
        token = self.lc("assign-optimizer", "--actor", "tester", "--model", "fixture/optimizer")["token"]
        return dict(MI_LOOP_ACTOR="tester", MI_LOOP_TOKEN=token, PI_PROVIDER="fixture", PI_MODEL="optimizer")

    def test_guards_and_frozen_brief(self):
        self.init(ok=False, approval="yes")
        self.init(ok=False, arch="mi400")
        self.init(ok=False, arch=None)
        self.init(ok=False, max_workers=1)
        self.init(ok=False, min_skill_receipts=0)
        self.init(ok=False, max_wall_seconds=float("inf"))
        self.init(ok=False, bootstrap=False, functional_latency_ns={"test": 1})
        self.init(ok=False, verification_models=self.cfg["optimizer_models"])
        self.init(ok=False, optimizer_models=[{"provider": "bad", "model": "<placeholder>"}])
        self.init()
        self.brief.write_text("unapproved change")
        self.lc("assign-optimizer", "--actor", "x", "--model", "fixture/optimizer", ok=False)
        self.assertEqual(self.lc("next")["stopped"]["code"], "safety")
        self.assertTrue(self.lc("check")["violations"])

    def test_pinned_receipts_and_identity(self):
        self.init()
        env = self.optimizer()
        self.lc("receipt", "--kind", "wiki", "--name", "TDM", **env)
        again = self.lc("receipt", "--kind", "wiki", "--name", "TDM", **env)
        self.assertTrue(again["repeated"])
        self.assertEqual(again["n"], 1)
        for kind, name in [("skill", "mi355-gemm-optimization"), ("skill", "mi455-profiling"),
                           ("skill", "../skills/mi455-gemm-optimization"), ("wiki", "page:gemm:01-hardware-model")]:
            self.lc("receipt", "--kind", kind, "--name", name, ok=False, **env)
        self.lc("receipt", "--kind", "wiki", "--name", "LDS", "--arch", "gfx950", ok=False, **env)
        self.lc("receipt", "--kind", "skill", "--name", "mi455-gemm-optimization", "--repo", self.root, ok=False, **env)
        self.lc("receipt", "--kind", "wiki", "--name", "TDM", ok=False, **{**env, "PI_MODEL": "wrong"})
        self.lc("register-worker", "--worker", "w", ok=False, **env)
        self.lc("stop", "--reason", "human_pause", ok=False, **env)
        before = self.state.read_bytes()
        self.assertEqual(self.drive("--dry-run")["phase"], "wait_optimizer")
        self.drive(rc=2)
        self.assertEqual(before, self.state.read_bytes())

    def test_iod_receipt_is_scoped_to_gfx1250(self):
        self.init()
        env = self.optimizer()
        page = 'gemm1250:11-iod-aware#3'
        result = self.lc('receipt', '--kind', 'wiki', '--name', 'page:' + page, **env)
        self.assertIn(page, result['content_preview'])
        self.assertEqual(result['n'], 1)
        self.assertEqual(self.lc('check')['violations'], [])

    def test_gfx950_uses_its_own_methods(self):
        self.init(arch="gfx950")
        argv = self.drive("--dry-run")["argv"]
        self.assertTrue(any(x.endswith("/mi355-profiling") for x in argv))
        self.assertFalse(any("mi455" in x for x in argv))
        env = self.optimizer()
        self.lc("receipt", "--kind", "skill", "--name", "mi355-gemm-optimization", **env)
        self.lc("receipt", "--kind", "skill", "--name", "mi455-gemm-optimization", ok=False, **env)
        self.lc('receipt', '--kind', 'wiki', '--name', 'page:gemm1250:11-iod-aware#3', ok=False, **env)

    def test_bootstrap_update_and_audit(self):
        self.init()
        before = self.state.read_bytes()
        self.assertEqual(self.drive("--dry-run")["would_start"], "optimizer")
        self.assertEqual(before, self.state.read_bytes())
        self.assertFalse((self.state.parent / "driver").exists())
        self.drive("--max-steps", "1", rc=4)
        self.assertEqual(self.drive("--dry-run")["would_start"], "verifier")
        self.drive("--max-steps", "1", rc=4)
        self.assertEqual(self.drive("--dry-run")["phase"], "settle")
        self.assertEqual(self.lc("next")["phase"], "settle")
        self.assertEqual(self.drive()["status"], "MET")
        self.assertEqual(self.lc("check")["violations"], [])
        state = json.loads(self.state.read_text())
        self.assertEqual([r["result"]["outcome"] for r in state["rounds"]], ["baseline-established", "new-champion"])
        self.assertEqual(len(state["actors"]), 4)
        for actor in state["actors"].values():
            self.assertEqual(actor["model"], "fixture/" + actor["role"])
            self.assertEqual(len(actor["receipts"]["wiki"]), 2)
            self.assertEqual(actor["receipts"]["skill"][0]["arch"], "gfx1250")
        last = state["rounds"][-1]
        Path(last["verdict"]["buckets"]["guard"]["measurement_log"]).unlink()
        Path(last["handoff"]["code_object_path"]).write_text("changed")
        self.assertEqual(len(self.lc("check")["violations"]), 2)

    def test_settle_refuses_changed_evidence(self):
        self.init()
        self.drive("--max-steps", "2", rc=4)
        rd = self.lc("status")["round"]
        Path(rd["verdict"]["buckets"]["test"]["measurement_log"]).write_text("edited after verdict")
        self.lc("settle", ok=False)
        self.assertIsNone(self.lc("status")["champion"])

    @unittest.skipUnless(shutil.which("pi"), "Pi CLI not installed")
    def test_real_pi_resource_discovery_only(self):
        expected = {"skill:" + Path(p).name for p in json.loads((REPO.parent / "package.json").read_text())["pi"]["skills"]}
        self.assertIn("skill:pi-kernel-loop", expected)
        self.assertIn("skill:mi455-gemm-optimization", expected)
        self.assertIn("skill:mi455-profiling", expected)
        for cwd in (REPO.parent, REPO):
            r = subprocess.run([shutil.which("pi"), "--agent-dir", str(self.root / "empty-agent"), "--offline", "--approve",
                                "--no-extensions", "--no-session", "--mode", "rpc"], input='{"type":"get_commands"}\n',
                               text=True, capture_output=True, timeout=30, cwd=cwd,
                               env={"HOME": str(self.root), "PATH": os.environ["PATH"], "PI_OFFLINE": "1"})
            self.assertEqual(r.returncode, 0, r.stderr)
            data = next(x["data"] for x in map(json.loads, r.stdout.split("\n")[:-1]) if x.get("command") == "get_commands")
            self.assertCountEqual([x["name"] for x in data["commands"] if x["source"] == "skill"], expected)


if __name__ == "__main__":
    unittest.main()
