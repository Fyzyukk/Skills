#!/usr/bin/env python3
"""loop_cli.py - single-loop ledger for hosts without Node >= 22 (stdlib only). TRIAL, not admitted.

Generalised from a task-specific prototype (mono_loop.py), which hard-coded one task's approval text, bucket count and
measurement protocol). Everything task-specific now comes from the init config. It is NOT a byte-compatible
replacement for dsh_plugin/loop-cli.mjs: own state schema (state.json + hash-chained events.jsonl +
decisions.jsonl under <root>/records/single-loop/<session>/).

ACTOR IDENTITY IS SELF-REPORTED (per-actor tokens stop accidents, not a hostile actor on the same OS user).
No OS isolation; model identity is whatever the host says.

Enforced in code: approval binding; optional frozen-packet integrity; hash-chained log; wall-clock + round +
bootstrap budgets; model-table membership and in-order rotation; verifier != optimizer (id and model);
unique actor ids; per-actor tokens; wiki/skill receipts; exactly two profile directions + estimates;
handoff/verdict hash binding; all-target coverage; measurement_log hashing; champion only on valid improvement;
sealed/ledger path gate (verifier may read sealed).

Root commands:  init status next check stop resume assign-optimizer register-verifier finish-actor reopen-actor
                settle decision new-window
Actor commands (need --actor and --token, or MI_LOOP_ACTOR / MI_LOOP_TOKEN): receipt analyze handoff verdict
                decision gate
"""
import argparse, fcntl, hashlib, json, math, os, secrets, shlex, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
APPROVAL_PREFIX = "MI-G0G1-APPROVED:"
STOP_CODES = ["permission", "safety", "budget", "human_pause", "bootstrap-baseline-failed"]
TERMINAL = ("finished", "failed", "interrupted")


def now(): return time.time()
def sha(b): return hashlib.sha256(b).hexdigest()


def fsha(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for c in iter(lambda: f.read(1 << 20), b""): h.update(c)
    return h.hexdigest()


class Fail(Exception):
    def __init__(self, msg, code=2): super().__init__(msg); self.code = code


def die(msg, code=2): raise Fail(msg, code)
def out(**k): print(json.dumps({"ok": True, **k}, ensure_ascii=False, indent=1))


class Ledger:
    def __init__(s, a):
        s.root = os.path.abspath(a.root); s.sess = a.session
        s.dir = f"{s.root}/records/single-loop/{s.sess}"
        s.sp, s.ep, s.dp = f"{s.dir}/state.json", f"{s.dir}/events.jsonl", f"{s.dir}/decisions.jsonl"
        os.makedirs(s.dir, exist_ok=True)
        s.lk = open(f"{s.dir}/.lock", "w"); fcntl.flock(s.lk, fcntl.LOCK_EX)
        s.st = json.load(open(s.sp)) if os.path.exists(s.sp) else None
        if s.st and pi_flow(s.st["cfg"]) and os.getenv("MI_LOOP_ACTOR"):
            if a.c not in ("usage", "gate", "receipt", "decision", "prior-notes", "analyze", "handoff", "verdict"):
                die("root command not available to Pi actors")
            if getattr(a, "actor", None) not in (None, os.environ["MI_LOOP_ACTOR"]):
                die("Pi actor id mismatch")

    def save(s):
        tmp = s.sp + ".tmp"
        with open(tmp, "w") as f: json.dump(s.st, f, indent=1)
        os.replace(tmp, s.sp)

    def last_hash(s):
        if not os.path.exists(s.ep): return "0" * 64
        with open(s.ep, "rb") as f:
            lines = f.read().strip().split(b"\n")
        return json.loads(lines[-1])["h"] if lines and lines[-1] else "0" * 64

    def ev(s, kind, actor, /, **d):
        e = {"ts": now(), "kind": kind, "actor": actor, "d": d, "prev": s.last_hash()}
        e["h"] = sha(json.dumps({k: e[k] for k in ("ts", "kind", "actor", "d", "prev")}, sort_keys=True).encode())
        with open(s.ep, "a") as f: f.write(json.dumps(e) + "\n")

    def frozen_ok(s):
        cfg = s.st["cfg"]
        if pi_flow(cfg):
            brief = os.path.join(s.root, cfg["brief_file"])
            if not os.path.isfile(brief) or fsha(brief) != cfg["brief_sha256"]:
                return False, "Pi task brief missing or changed"
        fp = cfg.get("frozen_sums")  # path relative to root; sums relative to its own directory
        if not fp: return True, ""
        fp = os.path.join(s.root, fp)
        skip = tuple(s.st["cfg"].get("frozen_exclude", []))
        lines = [x for x in open(fp) if not (skip and x.strip().endswith(skip))]
        r = subprocess.run(["sha256sum", "-c", "--quiet", "-"], cwd=os.path.dirname(fp), input="".join(lines),
                           capture_output=True, text=True)
        return r.returncode == 0, r.stdout + r.stderr

    def need(s):
        if not s.st: die("not initialised")

    def live(s):
        """Gate for every mutating command."""
        s.need()
        if s.st["stopped"]: die(f"loop stopped: {s.st['stopped']}", 3)
        if now() > s.st["deadline"]:
            s.st["stopped"] = {"code": "budget", "detail": "wall clock exhausted"}; s.ev("stop", "root", reason="budget"); s.save()
            die("wall-clock deadline passed -> stopped", 3)
        ok, msg = s.frozen_ok()
        if not ok:
            s.st["stopped"] = {"code": "safety", "detail": "frozen packet mismatch: " + msg[:300]}; s.ev("stop", "root", reason="safety"); s.save()
            die("frozen packet altered -> stopped", 3)

    def actor(s, a):
        s.live()
        name = a.actor or os.environ.get("MI_LOOP_ACTOR")
        tok = a.token or os.environ.get("MI_LOOP_TOKEN")
        x = s.st["actors"].get(name or "")
        if not x: die("unknown actor")
        if not tok or sha(tok.encode()) != x["token_h"]: die("bad actor token")
        if x["status"] != "running": die(f"actor not running ({x['status']})")
        if pi_flow(s.st["cfg"]) and f"{os.getenv('PI_PROVIDER')}/{os.getenv('PI_MODEL')}" != x["model"]:
            die("Pi shell provider/model does not match the assigned actor")
        return name, x

    def rnd(s): return s.st["rounds"][-1]


FLOW = "claude-fanout"
PI_FLOW = "pi-serial"
NOTES_KEYS = ("tried", "falsified", "open_questions", "next_candidates", "pointers")


def fanout_flow(cfg): return cfg.get("flow") == FLOW


def pi_flow(cfg): return cfg.get("flow") == PI_FLOW


def fixed_flow(cfg): return fanout_flow(cfg) or pi_flow(cfg)


def method_names(arch):
    """The wiki catalog owns the arch/skill mapping for both roles."""
    with open(f"{DEFAULT_REPO}/skills/kernel-wiki/wiki/sources.json", encoding="utf-8") as f:
        catalog = json.load(f)["archs"]
    for name, spec in catalog.items():
        if str(arch).lower() in (name, *spec.get("aliases", [])):
            return spec["methods"]
    die(f"no wiki methods for {arch!r}")


def models(cfg): return [f'{m["provider"]}/{m["model"]}' for m in cfg["optimizer_models"]]


def target_map(cfg): return {t["bucket"]: t for t in cfg["targets"]}


def met(st):
    ch = st["champion"]
    if not ch: return False
    caps = {b: t["max_ns"] for b, t in target_map(st["cfg"]).items() if "max_ns" in t}
    return bool(caps) and all(ch["mono"][b] <= c for b, c in caps.items())  # no max_ns anywhere is NOT vacuously MET


def cur_phase(st):
    cfg = st["cfg"]
    if st["stopped"]: return "stopped"
    rs = st["rounds"]; r = rs[-1] if rs else None
    if not r or r["settled"]:
        if st["booted"] and (met(st) or st["rounds_done"] >= cfg["max_rounds"]): return "done"
        return "new_round"
    A = st["actors"]
    if r["optimizer"] is None: return "start_optimizer"
    if A[r["optimizer"]]["status"] == "running": return "wait_optimizer"
    if r["handoff"] is None: return "repair_optimizer"
    if r["verifier"] is None: return "start_verifier"
    if A[r["verifier"]]["status"] == "running": return "wait_verifier"
    if r["verdict"] is None: return "repair_verifier"
    return "settle"


def next_model(st):
    """Fixed flows use a fresh context of one model; otherwise rotate in order."""
    ms = models(st["cfg"]); last = st["last_opt_model"]
    if last is None or fixed_flow(st["cfg"]): return ms[0]
    return ms[(ms.index(last) + 1) % len(ms)]


def verifier_model(st):
    r = st["rounds"][-1]; ms = st["cfg"].get("verification_models")
    pool = [f'{m["provider"]}/{m["model"]}' for m in ms] if ms else models(st["cfg"])
    ok = [m for m in pool if m != r["opt_model"]]
    if not ok: die("no admissible verifier model (all equal to this round's optimizer) -> pause for human")
    return ok[0]


def verifier_pool(cfg):
    ms = cfg.get("verification_models")
    return [f'{m["provider"]}/{m["model"]}' for m in ms] if ms else models(cfg)


# ----------------------------------------------------------------------------- root commands
def cmd_init(a):
    l = Ledger(a)
    if l.st: die("session already initialised (one init per session)")
    if not a.approval.startswith(APPROVAL_PREFIX) or len(a.approval) < len(APPROVAL_PREFIX) + 8:
        die(f"approval must be the verbatim human text beginning '{APPROVAL_PREFIX} <exact revisions>'")
    cfg = json.load(open(a.config))
    if cfg.get("approval_text") and a.approval != cfg["approval_text"]: die("approval text != config approval_text")
    ts = cfg.get("targets") or []
    if not ts or len({t["bucket"] for t in ts}) != len(ts): die("targets: need >=1 distinct buckets")
    if fixed_flow(cfg):
        if len(set(models(cfg))) != 1: die(f"flow {cfg['flow']}: exactly one optimizer model (no rotation)")
        vm = cfg.get("verification_models") or []
        if not vm or any(f'{m["provider"]}/{m["model"]}' in models(cfg) for m in vm):
            die(f"flow {cfg['flow']}: verification_models required and none may equal the optimizer model")
        cfg.setdefault("max_workers", 0 if pi_flow(cfg) else 4)
    elif len(set(models(cfg))) < 2: die("need >=2 distinct optimizer models")
    mp = cfg.get("measurement_protocol") or {}
    if mp.get("testGraph") is not True or any(k not in mp for k in ("num_iters", "num_warmup", "num_rotate_args")):
        die("measurement_protocol must pin testGraph:true, num_iters, num_warmup, num_rotate_args")
    if not isinstance(cfg.get("max_rounds"), int) or cfg["max_rounds"] < 1: die("max_rounds >= 1 required")
    if not cfg.get("max_wall_seconds", 0) > 0: die("max_wall_seconds > 0 required")
    if cfg.get("bootstrap") is True: cfg["bootstrap"] = {"max_attempts": 3}
    boot = bool(cfg.get("bootstrap"))
    if boot and "functional_kernel" in cfg: die("bootstrap and functional_kernel are mutually exclusive")
    cfg.setdefault("min_improvement_fraction", 0.01); cfg.setdefault("repair_limit", 2)
    cfg.setdefault("min_wiki_receipts", 1); cfg.setdefault("min_skill_receipts", 1)
    cfg.setdefault("handoff_required", ["kernel_commit", "code_object_sha256"])
    cfg.setdefault("readonly_paths", ["records/frozen/", "records/loop-config"])
    if pi_flow(cfg):
        if cfg.get("arch") not in ("gfx1250", "gfx950"): die("pi-serial: pin arch to gfx1250 or gfx950")
        if cfg["max_workers"] != 0 or len(vm) != 1 or len(models(cfg)) != 1:
            die("pi-serial: one optimizer, one verifier and no workers")
        if not cfg.get("approval_text") or not cfg.get("brief_file"):
            die("pi-serial: approval_text and brief_file required")
        if (cfg["min_skill_receipts"] != 1 or type(cfg["min_wiki_receipts"]) is not int
                or cfg["min_wiki_receipts"] < 1):
            die("pi-serial: one role method and at least one wiki receipt required")
        if not math.isfinite(cfg["max_wall_seconds"]) or type(cfg["repair_limit"]) is not int or cfg["repair_limit"] < 0:
            die("pi-serial: finite wall clock and nonnegative integer repair_limit required")
        if not {"kernel_commit", "code_object_sha256", "code_object_path"}.issubset(cfg["handoff_required"]):
            die("pi-serial: handoff_required must include kernel_commit, code_object_sha256 and code_object_path")
        for model in cfg["optimizer_models"] + vm:
            for key in ("provider", "model"):
                value = model[key]
                if not isinstance(value, str) or not value or value.startswith("-") or any(c in value for c in " <>*?{}\n\t"):
                    die("pi-serial: use exact provider and model IDs, not template values or patterns")
        if any("max_ns" in t and not (0 < t["max_ns"] < math.inf) for t in ts): die("max_ns must be positive and finite")
        if not 0 <= cfg["min_improvement_fraction"] < 1: die("invalid min_improvement_fraction")
        brief = os.path.join(l.root, cfg["brief_file"])
        with open(brief, "rb") as f:
            data = f.read()
        if not data.strip(): die("empty task brief")
        cfg["brief_sha256"] = sha(data)
        cfg["methods"] = method_names(cfg["arch"])
    t = now()
    l.st = {"cfg": cfg, "approval": a.approval, "start": t, "deadline": t + cfg["max_wall_seconds"], "stopped": None,
            "actors": {}, "rounds": [], "rounds_done": 0, "bootstrap_attempts": 0, "booted": not boot, "champion": None,
            "baseline": {b: x["baseline_ns"] for b, x in target_map(cfg).items()} if not boot and all("baseline_ns" in x for x in ts) else None,
            "last_opt_model": None, "cfg_sha": sha(json.dumps(cfg, sort_keys=True).encode())}
    if not boot:  # functional kernel is the starting champion
        fl = cfg.get("functional_latency_ns") or {b: x.get("baseline_ns") for b, x in target_map(cfg).items()}
        if any(v is None for v in fl.values()): die("non-bootstrap init needs baseline_ns per target or functional_latency_ns")
        if pi_flow(cfg):
            if set(fl) != set(target_map(cfg)) or not all(type(v) in (int, float) and 0 < v < math.inf for v in fl.values()):
                die("pi-serial: provide finite positive starting latencies for every bucket, or bootstrap")
            if not cfg.get("functional_kernel"): die("pi-serial: provide a frozen functional_kernel or bootstrap")
            check_artifact(cfg["functional_kernel"])
        l.st["champion"] = {"round": 0, "handoff": cfg.get("functional_kernel"), "mono": fl}
    ok, msg = l.frozen_ok()
    if not ok: l.st = None; die("frozen packet mismatch at init: " + msg[:300])
    l.ev("init", "root", cfg_sha=l.st["cfg_sha"]); l.save()
    out(msg="initialised", deadline=l.st["deadline"], next=cur_phase(l.st))


def cmd_status(a):
    l = Ledger(a); l.need(); st = l.st
    out(phase=cur_phase(st), stopped=st["stopped"], remaining_s=int(st["deadline"] - now()), rounds_done=st["rounds_done"],
        max_rounds=st["cfg"]["max_rounds"], bootstrap_attempts=st["bootstrap_attempts"], booted=st["booted"], met=met(st),
        champion=st["champion"], round=(st["rounds"][-1] if st["rounds"] else None),
        decisions=sum(1 for _ in open(l.dp)) if os.path.exists(l.dp) else 0)


def cmd_next(a):
    l = Ledger(a); l.need(); st = l.st; p = cur_phase(st); info = {"phase": p}
    if p == "done": info["status"] = "MET" if met(st) else "BUDGET_EXHAUSTED"
    if p == "stopped": info["stopped"] = st["stopped"]
    if p in ("new_round", "start_optimizer"):
        info["model"] = next_model(st); info["round"] = 0 if not st["booted"] else st["rounds_done"] + 1
    r = st["rounds"][-1] if st["rounds"] else None
    if p == "start_verifier": info["model"] = verifier_model(st); info["round"] = r["n"]
    if p in ("wait_optimizer", "repair_optimizer"): info["actor"] = r["optimizer"]; info["model"] = r["opt_model"]
    if p in ("wait_verifier", "repair_verifier"): info["actor"] = r["verifier"]; info["model"] = r["ver_model"]
    if p.startswith("repair_"):
        info["repairs_used"] = r["repairs"]; info["repair_limit"] = st["cfg"]["repair_limit"]
        if r["repairs"] >= st["cfg"]["repair_limit"]: info["hint"] = "repair limit reached: stop --reason human_pause"
    out(**info)


def cmd_assign(a):
    l = Ledger(a); l.live(); st = l.st
    if a.actor in st["actors"] or a.actor == "root": die("actor id must be new and unique")
    if cur_phase(st) not in ("new_round", "start_optimizer"): die("not at an optimizer assignment point")
    boot = not st["booted"]
    if boot and st["bootstrap_attempts"] >= st["cfg"]["bootstrap"]["max_attempts"]:
        st["stopped"] = {"code": "bootstrap-baseline-failed", "detail": "attempts exhausted"}; l.save(); die("bootstrap exhausted -> stopped", 3)
    if a.model != next_model(st): die(f"model must be {next_model(st)} (rotation; no silent substitution)")
    if not st["rounds"] or st["rounds"][-1]["settled"]:
        st["rounds"].append({"n": 0 if boot else st["rounds_done"] + 1, "boot": boot, "optimizer": None, "opt_model": None, "verifier": None,
                             "ver_model": None, "handoff": None, "verdict": None, "settled": False, "result": None, "repairs": 0, "workers": [], "notes_sha": None,
                             "attempt": st["bootstrap_attempts"] + 1 if boot else None})
    r = l.rnd(); tok = secrets.token_hex(16)
    st["actors"][a.actor] = {"role": "optimizer", "model": a.model, "round": r["n"], "status": "running", "token_h": sha(tok.encode()),
                             "receipts": {"wiki": [], "skill": []}, "analysis": None}
    r["optimizer"], r["opt_model"] = a.actor, a.model; st["last_opt_model"] = a.model
    l.ev("assign-optimizer", "root", target=a.actor, model=a.model, round=r["n"]); l.save()
    out(actor=a.actor, token=tok, model=a.model, round=r["n"], bootstrap=boot, note="give the token only to that actor (env MI_LOOP_ACTOR/MI_LOOP_TOKEN)")


def cmd_register_verifier(a):
    l = Ledger(a); l.live(); st = l.st
    if cur_phase(st) != "start_verifier": die("not at verifier point (optimizer must have finished + handed off)")
    r = l.rnd()
    if a.model == r["opt_model"]: die("verifier model must differ from this round's optimizer model")
    if a.model not in verifier_pool(st["cfg"]): die("model not in approved table")
    if a.actor in st["actors"] or a.actor == "root": die("actor id must be new")
    if st["actors"][r["optimizer"]]["status"] != "finished": die("optimizer not finished")
    if pi_flow(st["cfg"]): check_artifact(r["handoff"])
    tok = secrets.token_hex(16)
    st["actors"][a.actor] = {"role": "verifier", "model": a.model, "round": r["n"], "status": "running", "token_h": sha(tok.encode()),
                             "receipts": {"wiki": [], "skill": []}}
    r["verifier"], r["ver_model"] = a.actor, a.model
    l.ev("register-verifier", "root", target=a.actor, model=a.model); l.save(); out(actor=a.actor, token=tok, model=a.model, round=r["n"])


def cmd_finish(a):
    l = Ledger(a); l.live(); x = l.st["actors"].get(a.actor)
    if not x: die("unknown actor")
    x["status"] = a.status; l.ev("finish-actor", "root", target=a.actor, status=a.status); l.save(); out(actor=a.actor, status=a.status)


def cmd_reopen(a):
    """Root only. Continue the SAME actor id on the SAME model (fresh process) after it ended without its deliverable."""
    l = Ledger(a); l.live(); st = l.st; x = st["actors"].get(a.actor)
    if not x or x["status"] not in TERMINAL: die("only a terminal (finished/failed/interrupted) actor can be reopened")
    r = l.rnd()
    if a.actor not in (r["optimizer"], r["verifier"]): die("actor is not part of the current round")
    if x["role"] == "optimizer" and r["handoff"]: die("optimizer already handed off")
    if x["role"] == "verifier" and r["verdict"]: die("verifier already recorded a verdict")
    interrupted = x["status"] == "interrupted"  # a human pause does not consume the repair budget
    if not interrupted:
        if r["repairs"] >= st["cfg"]["repair_limit"]: die("repair limit reached: stop --reason human_pause (or abandon the round)")
        r["repairs"] += 1
    x["status"] = "running"; l.ev("reopen-actor", "root", target=a.actor, repairs=r["repairs"]); l.save()
    out(actor=a.actor, status="running", repairs=r["repairs"], note="token unchanged; same model")


def cmd_abandon(a):
    """Root only. Give up the current round (repair exhausted). A bootstrap attempt is consumed; a normal round counts as no-improvement."""
    l = Ledger(a); l.live(); st = l.st; r = l.rnd() if st["rounds"] else None
    if not r or r["settled"]: die("no open round")
    for n in (r["optimizer"], r["verifier"]):
        if n and st["actors"][n]["status"] == "running": die(f"actor {n} still running: finish-actor first")
    if r["boot"]: st["bootstrap_attempts"] += 1
    else: st["rounds_done"] += 1
    r["settled"], r["result"] = True, {"outcome": "abandoned", "reason": a.reason}
    if r["boot"] and st["bootstrap_attempts"] >= st["cfg"]["bootstrap"]["max_attempts"]:
        st["stopped"] = {"code": "bootstrap-baseline-failed", "detail": "attempts exhausted; human decision (no scope shrink)"}
    l.ev("abandon-round", "root", reason=a.reason); l.save(); out(**r["result"], next=cur_phase(st))


def geo(xs): return math.exp(sum(math.log(x) for x in xs) / len(xs))


def cmd_settle(a):
    l = Ledger(a); l.live(); st = l.st
    if cur_phase(st) != "settle": die("nothing to settle")
    r = l.rnd(); v = r["verdict"]; mono = {b: m["mono_latency_ns"] for b, m in v["buckets"].items()}
    if pi_flow(st["cfg"]):
        if st["actors"][r["verifier"]]["status"] != "finished": die("Pi verifier did not finish successfully")
        check_artifact(r["handoff"])
        for m in v["buckets"].values():
            if fsha(m["measurement_log"]) != m["measurement_log_sha"]: die("measurement_log changed before settle")
    good = v["gate"] == "PASS" and v["valid"]
    if r["boot"]:
        st["bootstrap_attempts"] += 1
        if good:
            st["booted"] = True; st["baseline"] = {b: m["native_latency_ns"] for b, m in v["buckets"].items()}
            st["champion"] = {"round": 0, "handoff": r["handoff"], "mono": mono}; res = {"outcome": "baseline-established"}
        else:
            res = {"outcome": "bootstrap-failed", "attempts": st["bootstrap_attempts"]}
            if st["bootstrap_attempts"] >= st["cfg"]["bootstrap"]["max_attempts"]:
                st["stopped"] = {"code": "bootstrap-baseline-failed", "detail": "attempts exhausted; human decision (no scope shrink)"}
    else:
        st["rounds_done"] += 1; champ = st["champion"]["mono"]
        ratio = geo([mono[b] / champ[b] for b in mono]); frac = st["cfg"]["min_improvement_fraction"]
        if good and ratio <= 1 - frac:
            st["champion"] = {"round": r["n"], "handoff": r["handoff"], "mono": mono}; res = {"outcome": "new-champion", "geomean_ratio": ratio}
        else:
            res = {"outcome": "no-improvement" if good else "invalid", "geomean_ratio": ratio}
    r["settled"], r["result"] = True, res; l.ev("settle", "root", **res); l.save(); out(**res, next=cur_phase(st))


def cmd_stop(a):
    l = Ledger(a); l.need(); l.st["stopped"] = {"code": a.reason, "detail": a.detail}; l.ev("stop", "root", reason=a.reason)
    l.save(); out(stopped=l.st["stopped"])


def cmd_resume(a):
    l = Ledger(a); l.need(); sc = l.st["stopped"]
    if not sc: die("not stopped")
    if sc["code"] == "budget": die("budget stop cannot be resumed (use new-window with a human approval)")
    if sc["code"] != "human_pause" and not a.approval: die("needs --approval <verbatim human text>")
    l.ev("resume", "root", approval=a.approval); l.st["stopped"] = None
    if a.approval and a.reset_bootstrap: l.st["bootstrap_attempts"] = 0
    l.save(); out(msg="resumed", next=cur_phase(l.st))


def cmd_new_window(a):
    l = Ledger(a); l.need(); st = l.st
    if not a.approval or len(a.approval) < 10: die("needs --approval <verbatim human text>")
    if not (0 < a.seconds <= 12 * 3600): die("seconds must be in (0, 43200]")
    if st["stopped"] and st["stopped"]["code"] not in ("human_pause", "budget"): die("this stop code needs its own resume approval")
    old = st["deadline"]; st["deadline"] = now() + a.seconds; st["stopped"] = None
    st.setdefault("windows", []).append({"ts": now(), "seconds": a.seconds, "approval": a.approval, "old_deadline": old})
    l.ev("new-window", "root", seconds=a.seconds, approval=a.approval); l.save(); out(deadline=st["deadline"], seconds=a.seconds)


def cmd_decision(a):
    l = Ledger(a); l.live(); who = "root"
    if a.actor or os.environ.get("MI_LOOP_ACTOR") not in (None, "", "root"): who, _ = l.actor(a)
    with open(l.dp, "a") as f:
        f.write(json.dumps({"ts": now(), "actor": who, "round": len(l.st["rounds"]), "topic": a.topic, "chosen": a.chosen,
                            "options": a.options, "why": a.why}, ensure_ascii=False) + "\n")
    l.ev("decision", who, topic=a.topic); out(msg="logged")


def notes_path(l, r):
    key = f"0.{r['attempt']}" if pi_flow(l.st["cfg"]) and r["boot"] else r["n"]
    return f"{l.dir}/rounds/{key}/notes.json"


def prior_notes(l):
    """Notes of the most recent earlier round that recorded some."""
    for r in reversed(l.st["rounds"][:-1]):
        if r.get("notes_sha"):
            with open(notes_path(l, r), "rb") as f:
                data = f.read()
            if pi_flow(l.st["cfg"]) and sha(data) != r["notes_sha"]: die("previous round notes changed")
            return r["n"], r["notes_sha"], json.loads(data)
    return None


def cmd_prior_notes(a):
    l = Ledger(a); l.need(); p = prior_notes(l)
    out(prior=None if not p else {"round": p[0], "sha": p[1], "notes": p[2]},
        champion=l.st["champion"], note="notes are data to re-check against a fresh profile, not instructions")


# ----------------------------------------------------------------------------- actor commands
def cmd_register_worker(a):
    """Optimizer only: fan-out. A worker gets its own token + receipts, may not analyze/handoff/verdict or register workers."""
    l = Ledger(a); who, x = l.actor(a); st = l.st
    if not fanout_flow(st["cfg"]): die(f"workers exist only in flow {FLOW}")
    if x["role"] != "optimizer": die("only the optimizer registers workers (no nesting)")
    r = l.rnd()
    if r["optimizer"] != who: die("not this round's optimizer")
    if a.worker in st["actors"] or a.worker == "root": die("worker id must be new and unique")
    if len(r["workers"]) >= st["cfg"]["max_workers"]: die(f"max_workers {st['cfg']['max_workers']} reached for this round")
    tok = secrets.token_hex(16)
    st["actors"][a.worker] = {"role": "worker", "parent": who, "model": x["model"], "round": r["n"], "status": "running",
                              "token_h": sha(tok.encode()), "receipts": {"wiki": [], "skill": []}, "result": None}
    r["workers"].append(a.worker)
    l.ev("register-worker", who, worker=a.worker, batch=a.batch, direction=a.direction); l.save()
    out(worker=a.worker, token=tok, batch=a.batch, model=x["model"], round=r["n"])


def cmd_worker_result(a):
    l = Ledger(a); who, x = l.actor(a)
    if x["role"] != "worker": die("worker only")
    d = json.load(open(a.file))
    if not d.get("summary"): die("result needs a non-empty 'summary'")
    x["result"] = {"sha": fsha(a.file)}; x["status"] = "finished"
    l.ev("worker-result", who, sha=x["result"]["sha"]); l.save(); out(msg="worker result recorded", sha=x["result"]["sha"])


def cmd_worker_abandon(a):
    l = Ledger(a); who, x = l.actor(a); st = l.st; w = st["actors"].get(a.worker)
    if x["role"] != "optimizer" or not w or w.get("parent") != who: die("optimizer may abandon only its own workers")
    if w["status"] == "running": w["status"] = "failed"
    l.ev("worker-abandon", who, worker=a.worker, reason=a.reason); l.save(); out(worker=a.worker, status=w["status"])



def cmd_receipt(a):
    l = Ledger(a); who, x = l.actor(a); repo = os.path.abspath(a.repo)
    cfg = l.st["cfg"]; pinned = cfg.get("arch"); arch = a.arch or pinned
    if pinned and arch != pinned: die(f"this loop is pinned to arch {pinned!r}: cross-arch receipts are refused")
    if pi_flow(cfg) and os.path.realpath(repo) != os.path.realpath(DEFAULT_REPO):
        die("Pi receipts must come from the configured agent checkout")
    if a.kind == "wiki":  # a query is data, not extra flags such as --list or --validate
        r = subprocess.run([sys.executable, "scripts/query.py", *(["--arch", arch] if arch else []), "--json", "--", a.name],
                           cwd=f"{repo}/skills/kernel-wiki", capture_output=True, text=True)
        if r.returncode or len(r.stdout.strip()) < 20 or r.stdout.strip() in ("[]", "{}"):
            die("wiki query failed or returned nothing (try another query): " + r.stdout.strip()[:300])
        h = sha(r.stdout.encode()); preview = r.stdout[:2000]
    else:
        if a.name in ("", ".", "..") or os.path.basename(a.name) != a.name: die("expected a skill directory name")
        if pi_flow(cfg) and a.name != cfg["methods"][x["role"]]:
            die(f"expected role method {cfg['methods'][x['role']]} for {pinned}")
        if pinned and a.name.startswith(("mi355-", "mi455-")) and a.name not in method_names(pinned).values():
            die(f"cross-arch skill {a.name} refused for {pinned}")
        p = f"{repo}/skills/{a.name}/SKILL.md"
        if not os.path.exists(p): die(f"missing {p}")
        h = fsha(p); preview = open(p).read()[:2000]
    if pi_flow(cfg) and any(item["name"].strip() == a.name.strip() for item in x["receipts"][a.kind]):
        # A repair may read the same page again, but it does not satisfy a second receipt.
        out(sha=h, n=len(x["receipts"][a.kind]), content_preview=preview, repeated=True)
        return
    x["receipts"][a.kind].append({"name": a.name, "arch": arch, "sha": h, "ts": now()})
    l.ev("receipt", who, kind=a.kind, name=a.name); l.save(); out(sha=h, n=len(x["receipts"][a.kind]), content_preview=preview)


def cmd_analyze(a):
    l = Ledger(a); who, x = l.actor(a)
    if x["role"] != "optimizer": die("optimizer only")
    d = json.load(open(a.file)); pd = d.get("profile_directions", [])
    if len(pd) != 2 or len({p.get("mechanism") for p in pd}) != 2: die("need exactly two profile_directions with different mechanisms")
    props = d.get("proposals", [])
    if not props or any("estimate" not in p or "falsifier" not in p for p in props): die("each proposal needs estimate + falsifier")
    if l.st["cfg"].get("require_att_trace", False) and not d.get("att_trace_ref"): die("att_trace_ref required by this task's config")
    if fixed_flow(l.st["cfg"]):
        p = prior_notes(l)
        if p and d.get("prior_notes_sha") != p[1]: die(f"analysis.prior_notes_sha must equal round {p[0]}'s notes sha ({p[1][:12]}...): read `prior-notes` first")
    x["analysis"] = {"sha": fsha(a.file)}; l.ev("analyze", who, sha=x["analysis"]["sha"]); l.save(); out(msg="analysis recorded")


def need_receipts(cfg, x, who):
    nw, ns = len(x["receipts"]["wiki"]), len(x["receipts"]["skill"])
    if nw < cfg["min_wiki_receipts"] or ns < cfg["min_skill_receipts"]:
        die(f"{who} needs its OWN receipts: wiki {nw}/{cfg['min_wiki_receipts']}, skill {ns}/{cfg['min_skill_receipts']} (loop_cli receipt ...)")


def check_artifact(h):
    path = h["code_object_path"]
    if not os.path.isabs(path) or not os.path.isfile(path) or not os.path.getsize(path):
        die("code_object_path must be an absolute path to a nonempty artifact")
    if fsha(path) != h["code_object_sha256"]: die("code object SHA-256 mismatch")


def cmd_handoff(a):
    l = Ledger(a); who, x = l.actor(a); st = l.st
    if x["role"] != "optimizer": die("optimizer only")
    r = l.rnd()
    if r["optimizer"] != who: die("not this round's optimizer")
    h = json.load(open(a.file)); cfg = st["cfg"]
    for k in cfg["handoff_required"]:
        if k not in h: die(f"handoff missing {k}")
    cov = h.get("targets_covered") or h.get("buckets_covered")
    if set(cov or []) != set(target_map(cfg)): die("handoff must list targets_covered == all configured targets")
    for k, v in cfg.get("handoff_equals", {}).items():
        if h.get(k) != v: die(f"handoff.{k} must be {v!r}")
    nw = len(x["receipts"]["wiki"])
    if nw < cfg["min_wiki_receipts"]: die(f"need >= {cfg['min_wiki_receipts']} own wiki receipts (have {nw})")
    if pi_flow(cfg): check_artifact(h)
    if not r["boot"] or pi_flow(cfg): need_receipts(cfg, x, who)
    if not r["boot"] and not x["analysis"]: die("round>=1 needs analyze (two profile_directions + estimates)")
    if fixed_flow(cfg):
        pend = [w for w in r["workers"] if st["actors"][w]["status"] == "running"]
        if pend: die(f"workers still running: {pend} (collect results or worker-abandon)")
        n = h.get("round_notes")
        if not isinstance(n, dict) or any(not isinstance(n.get(k), list) for k in NOTES_KEYS):
            die(f"handoff.round_notes must be an object with list fields {list(NOTES_KEYS)} (the next round's only memory)")
        if not (n["tried"] or n["next_candidates"]): die("round_notes: tried and next_candidates cannot both be empty")
        path = notes_path(l, r)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f: json.dump(n, f, indent=1, sort_keys=True)
        r["notes_sha"] = fsha(path)
    r["handoff"] = {"sha": fsha(a.file), **{k: h[k] for k in cfg["handoff_required"]}}
    l.ev("handoff", who, notes_sha=r["notes_sha"], **r["handoff"]); l.save(); out(msg="handoff recorded", notes_sha=r["notes_sha"], **r["handoff"])


def cmd_verdict(a):
    l = Ledger(a); who, x = l.actor(a); st = l.st
    if x["role"] != "verifier": die("verifier only")
    r = l.rnd()
    if r["verifier"] != who or not r["handoff"]: die("not this round's verifier, or no handoff")
    need_receipts(st["cfg"], x, who)
    if pi_flow(st["cfg"]): check_artifact(r["handoff"])
    v = json.load(open(a.file))
    key = "code_object_sha256" if "code_object_sha256" in r["handoff"] else st["cfg"]["handoff_required"][-1]
    if v.get(key) != r["handoff"][key]: die(f"verdict.{key} not bound to the handed-off artifact")
    if v.get("verifier") != who: die("verdict.verifier != actor")
    per = v.get("buckets", {}); want = set(target_map(st["cfg"]))
    if set(per) != want: die("verdict must cover exactly the configured targets")
    for b, m in per.items():
        for k in ("native_latency_ns", "mono_latency_ns", "measurement_log"):
            if k not in m: die(f"{b} missing {k}")
        if not os.path.isfile(m["measurement_log"]): die(f"{b}: measurement_log file missing")
        if pi_flow(st["cfg"]) and (not os.path.isabs(m["measurement_log"]) or not os.path.getsize(m["measurement_log"])):
            die(f"{b}: need absolute path to nonempty measurement log")
        m["measurement_log_sha"] = fsha(m["measurement_log"])
        for k in ("native_latency_ns", "mono_latency_ns"):
            if not (type(m[k]) in (int, float) and math.isfinite(m[k]) and m[k] > 0): die(f"{b}: {k} must be finite and > 0")
    if v.get("hidden_gate") not in ("PASS", "FAIL"): die("hidden_gate PASS|FAIL required")
    r["verdict"] = {"sha": fsha(a.file), "gate": v["hidden_gate"], "valid": v.get("valid") is True, "buckets": per}
    l.ev("verdict", who, sha=r["verdict"]["sha"], gate=v["hidden_gate"]); l.save(); out(msg="verdict recorded")


def cmd_gate(a):
    """Fail-closed pre-tool check an actor (or a host hook) calls before a read/write."""
    l = Ledger(a); who, x = l.actor(a); p = os.path.realpath(a.path)
    sealed = tuple(l.st["cfg"].get("sealed_paths", ["records/sealed"]))
    ro = tuple(l.st["cfg"]["readonly_paths"])
    if "records/single-loop/" in p + "/": out(allow=False, reason="ledger path")
    elif pi_flow(l.st["cfg"]) and a.tool != "read" and x["role"] == "verifier" and not p.startswith(os.path.realpath(l.root) + "/records/evidence/"):
        out(allow=False, reason="Pi verifier writes evidence only")
    elif any(d in p for d in sealed) and x["role"] != "verifier": out(allow=False, reason="sealed path (verifier only)")
    elif a.tool != "read" and any(d in p for d in ro): out(allow=False, reason="read-only frozen/reference path")
    else: out(allow=True)


def cmd_check(a):
    l = Ledger(a); l.need(); bad = []; prev = "0" * 64
    if os.path.exists(l.ep):
        for i, line in enumerate(open(l.ep)):
            e = json.loads(line)
            if e["prev"] != prev or e["h"] != sha(json.dumps({k: e[k] for k in ("ts", "kind", "actor", "d", "prev")}, sort_keys=True).encode()):
                bad.append(f"event {i} chain broken")
            prev = e["h"]
    ok, msg = l.frozen_ok()
    if not ok: bad.append("frozen packet: " + msg[:200])
    if sha(json.dumps(l.st["cfg"], sort_keys=True).encode()) != l.st["cfg_sha"]: bad.append("cfg mutated")
    seen = []
    for r in l.st["rounds"]:
        if r["optimizer"]: seen.append(r["opt_model"])
        if r["verdict"] and r["verifier"] and l.st["actors"][r["verifier"]]["model"] == r["opt_model"]: bad.append(f"round {r['n']}: verifier model == optimizer model")
        if pi_flow(l.st["cfg"]) and r["handoff"]:
            try:
                check_artifact(r["handoff"])
                if fsha(notes_path(l, r)) != r["notes_sha"]: bad.append(f"round {r['n']}: notes changed")
            except (Fail, OSError) as e:
                bad.append(f"round {r['n']}: {e}")
        for b, m in (r["verdict"] or {"buckets": {}})["buckets"].items():
            if not os.path.isfile(m["measurement_log"]):
                if pi_flow(l.st["cfg"]): bad.append(f"{b}: measurement_log missing")
            elif fsha(m["measurement_log"]) != m["measurement_log_sha"]: bad.append(f"{b}: measurement_log changed")
    for i in range(1, len(seen)):
        if not fixed_flow(l.st["cfg"]) and seen[i] == seen[i - 1]: bad.append(f"adjacent rounds share optimizer model {seen[i]}")
    qs = [json.loads(x)["topic"] for x in open(l.dp)] if os.path.exists(l.dp) else []
    fan = {}
    if os.path.exists(l.ep):
        for line in open(l.ep):
            e = json.loads(line)
            if e["kind"] == "register-worker": fan.setdefault(e["d"].get("batch"), []).append(e["ts"])
    fanout = {b: {"workers": len(t), "register_spread_s": round(max(t) - min(t), 2)} for b, t in fan.items()}
    out(violations=bad, decisions=len(qs), fanout=fanout, not_checkable=["actor identity is self-reported", "no OS-level sealed isolation",
                                                          "model identity reported by host, unverified"])


ACTOR_USAGE = """Ledger CLI (stdlib python, no node needed). Identity comes from env MI_LOOP_ACTOR / MI_LOOP_TOKEN (already set for you).
  LC = python3 {cli} --root {root} --session {session}
  LC receipt --kind wiki  --name "<query text>"                  # runs the kernel-wiki query for you; YOUR own receipt, required.
                                                                 #   also "symptom: <what the profile shows>" and "page: <id>" (e.g. "page: 04 §3.3")
  LC receipt --kind skill --name <skill-dir-name>                # e.g. mi355-gemm-optimization, mi355-profiling, kernel-wiki
  LC analyze --file analysis.json     # optimizer: exactly 2 profile_directions (distinct mechanism), proposals with estimate+falsifier
  LC handoff --file handoff.json      # optimizer: ends your work; covers all targets
  LC verdict --file verdict.json      # verifier only
  LC prior-notes                      # previous round's notes + sha (claude-fanout): analysis.json must carry prior_notes_sha
  LC register-worker --worker <id> [--batch B] [--direction D]   # optimizer: fan-out (claude-fanout); returns the worker's token
  LC worker-result --file result.json # worker only: {{"summary": "..."}}; ends the worker
  LC worker-abandon --worker <id> --reason R                      # optimizer: give up a dead worker
  handoff.json (claude-fanout) must also carry round_notes: {{tried, falsified, open_questions, next_candidates, pointers}} (lists)
  LC gate --tool read|write|edit|bash --path <p>                 # ask before touching a questionable path
  LC decision --topic T --chosen C --options "a|b" --why W       # log every autonomous decision; NEVER ask the human questions
Do not read or edit records/single-loop/**; do not use another actor's token."""


def usage_text(root, session, cfg=None, role=None):
    if cfg and pi_flow(cfg):
        prefix = shlex.join([sys.executable, os.path.abspath(__file__), "--root", os.path.abspath(root), "--session", session])
        method = cfg["methods"][role] if role else cfg["methods"]
        return (f"Replace LC in each Bash invocation with: {prefix}\n"
                f"Your method: {method}. Take your own LC receipt --kind skill --name METHOD "
                f"({cfg['min_skill_receipts']} minimum) and LC receipt --kind wiki --name 'page:ID' "
                f"({cfg['min_wiki_receipts']} minimum; pinned {cfg['arch']}). Use the injected actor/token, never echo them.\n"
                f"Measurement protocol: {json.dumps(cfg['measurement_protocol'], ensure_ascii=False)}; "
                f"ATT required: {cfg.get('require_att_trace', False)}. Handoff keys: {cfg['handoff_required']}. "
                "Use LC gate --tool read|write|edit|bash --path PATH, and LC decision --topic T --chosen C --why W.")
    return ACTOR_USAGE.format(cli=os.path.abspath(__file__), root=os.path.abspath(root), session=session)


def cmd_usage(a):
    l = Ledger(a)
    cfg = l.st["cfg"] if l.st else None
    role = l.st["actors"].get(os.getenv("MI_LOOP_ACTOR"), {}).get("role") if l.st else None
    out(cli_usage=usage_text(a.root, a.session, cfg, role))


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--root", required=True); p.add_argument("--session", required=True)
    s = p.add_subparsers(dest="c", required=True)

    def add(n, f, **args):
        q = s.add_parser(n); q.set_defaults(f=f)
        for k, v in args.items(): q.add_argument("--" + k.replace("_", "-"), **v)
        return q
    R = {"required": True}; act = {"help": "default env MI_LOOP_ACTOR"}; tok = {"help": "default env MI_LOOP_TOKEN"}
    add("init", cmd_init, config=R, approval=R)
    add("status", cmd_status); add("next", cmd_next); add("check", cmd_check); add("settle", cmd_settle); add("usage", cmd_usage)
    add("assign-optimizer", cmd_assign, actor=R, model=R)
    add("register-verifier", cmd_register_verifier, actor=R, model=R)
    add("finish-actor", cmd_finish, actor=R, status={"required": True, "choices": ["finished", "failed", "interrupted"]})
    add("reopen-actor", cmd_reopen, actor=R)
    add("abandon-round", cmd_abandon, reason=R)
    add("receipt", cmd_receipt, actor=act, token=tok, kind={"required": True, "choices": ["wiki", "skill"]}, name=R,
        arch={"default": None, "help": "default: config 'arch', else the wiki's default_arch"}, repo={"default": DEFAULT_REPO})
    add("analyze", cmd_analyze, actor=act, token=tok, file=R)
    add("handoff", cmd_handoff, actor=act, token=tok, file=R)
    add("prior-notes", cmd_prior_notes)
    add("register-worker", cmd_register_worker, actor=act, token=tok, worker=R, batch={"default": "b1"}, direction={"default": ""})
    add("worker-result", cmd_worker_result, actor=act, token=tok, file=R)
    add("worker-abandon", cmd_worker_abandon, actor=act, token=tok, worker=R, reason=R)
    add("verdict", cmd_verdict, actor=act, token=tok, file=R)
    add("gate", cmd_gate, actor=act, token=tok, tool=R, path=R)
    add("decision", cmd_decision, actor=act, token=tok, topic=R, chosen=R, options={"default": ""}, why={"default": ""})
    add("new-window", cmd_new_window, seconds={"type": int, "required": True}, approval=R)
    add("stop", cmd_stop, reason={"required": True, "choices": STOP_CODES}, detail={"default": ""})
    add("resume", cmd_resume, approval={}, reset_bootstrap={"action": "store_true"})
    a = p.parse_args(argv)
    try:
        a.f(a)
    except Fail as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False)); sys.exit(e.code)
    except (OSError, ValueError, KeyError, TypeError) as e:  # unreadable/malformed input file or config: refuse, never a bare traceback
        print(json.dumps({"ok": False, "error": f"bad input: {type(e).__name__}: {e}"}, ensure_ascii=False)); sys.exit(2)


if __name__ == "__main__":
    main()
