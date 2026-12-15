#!/usr/bin/env python3
"""Static checks on a gfx950 code object (.co) or its disassembly (.dis).

What it reports per kernel (ELF function symbol):
  * instruction counts by class
  * hazards: an s_barrier reached while an LDS write / LDS atomic issued by this wave
    has not been waited for with `s_waitcnt lgkmcnt(0)` (a barrier is not a memory fence)
  * every loop (backward branch) that contains MFMAs: MFMA count, memory ops, waits,
    barriers, what sits between consecutive MFMAs, and the things that should not be
    in a K loop (v_accvgpr moves, m0 writes, vmcnt(0))

The scan is linear in address order; it does not follow control flow. Treat a hazard
as a place to read the source, not as proof.

Usage:
  co_inspect.py kernel.co [--symbol REGEX] [--mfma-cycles 32] [--json]
  co_inspect.py kernel.dis ...
"""
import argparse
import collections
import json
import os
import re
import shutil
import subprocess
import sys

OBJDUMP_CANDIDATES = ("llvm-objdump", "/opt/rocm/llvm/bin/llvm-objdump")
SYM_RE = re.compile(r"^([0-9a-fA-F]+) <(.+)>:\s*$")
INS_RE = re.compile(r"^\s+(\S+)\s*(.*?)\s*//\s*([0-9A-Fa-f]+):\s*[0-9A-Fa-f ]+(?:<(.+?)\+0x([0-9a-fA-F]+)>)?\s*$")


def disassemble(path, objdump):
    if path.endswith(".dis") or path.endswith(".s") or path.endswith(".txt"):
        return open(path, encoding="utf-8", errors="replace").read()
    exe = objdump or next((c for c in OBJDUMP_CANDIDATES if shutil.which(c) or os.path.exists(c)), None)
    if not exe:
        sys.exit("llvm-objdump not found; pass --objdump or a .dis file")
    r = subprocess.run([exe, "-d", "--mcpu=gfx950", path], capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit(f"{exe} failed: {r.stderr.strip()}")
    return r.stdout


def classify(mn, ops):
    if mn.startswith("v_mfma"):
        return "MFMA"
    if mn.startswith(("buffer_load", "global_load", "flat_load")):
        return "LDS_DMA" if re.search(r"\blds\b", ops) else "VMEM_LOAD"
    if mn.startswith(("buffer_store", "global_store", "flat_store", "buffer_atomic", "global_atomic", "flat_atomic")):
        return "VMEM_STORE"
    if mn.startswith("ds_bpermute"):
        return "VALU"
    if mn.startswith("ds_read"):
        return "DS_READ"
    if mn.startswith("ds_"):
        return "DS_WRITE"
    if mn == "s_waitcnt":
        return "WAIT"
    if mn == "s_barrier":
        return "BARRIER"
    if mn.startswith("v_accvgpr"):
        return "ACC_MOVE"
    if mn == "s_nop":
        return "NOP"
    if mn.startswith("s_load"):
        return "SMEM"
    if mn.startswith(("s_cbranch", "s_branch")):
        return "BRANCH"
    if mn == "s_endpgm":
        return "END"
    return "SALU" if mn.startswith("s_") else "VALU"


def parse(text):
    funcs = []
    cur = None
    for line in text.splitlines():
        m = SYM_RE.match(line)
        if m:
            cur = {"name": m.group(2), "base": int(m.group(1), 16), "ins": []}
            funcs.append(cur)
            continue
        if cur is None:
            continue
        m = INS_RE.match(line)
        if not m:
            continue
        mn, ops, addr, tsym, toff = m.groups()
        ins = {"mn": mn, "ops": ops, "addr": int(addr, 16), "cls": classify(mn, ops), "target": None}
        if ins["cls"] == "BRANCH" and toff is not None:
            ins["target"] = cur["base"] + int(toff, 16)
        cur["ins"].append(ins)
    return funcs


def hazards(ins):
    """LDS writes / atomics still outstanding when an s_barrier is reached.

    `s_waitcnt lgkmcnt(N)` leaves at most N LGKM operations outstanding and LDS operations
    complete in issue order, so a write followed by at least N later LDS operations is done.
    """
    out = []
    pending = []          # [instruction, LDS ops issued after it]
    for i in ins:
        if i["cls"] in ("DS_READ", "DS_WRITE"):
            for p in pending:
                p[1] += 1
            if i["cls"] == "DS_WRITE":
                pending.append([i, 0])
        elif i["cls"] == "WAIT":
            m = re.search(r"lgkmcnt\((\d+)\)", i["ops"])
            if m:
                n = int(m.group(1))
                pending = [p for p in pending if p[1] < n]
        elif i["cls"] == "BARRIER" and pending:
            out.append({"barrier_addr": hex(i["addr"]),
                        "unwaited": [f"{p[0]['mn']} @{p[0]['addr']:#x}" for p in pending[-4:]],
                        "count": len(pending)})
            pending = []
    return out


def loops(ins):
    idx = {i["addr"]: n for n, i in enumerate(ins)}
    found = {}
    for n, i in enumerate(ins):
        if i["target"] is not None and i["target"] <= i["addr"] and i["target"] in idx:
            start = idx[i["target"]]
            # several back edges to one header: keep the widest body
            if start not in found or n > found[start]:
                found[start] = n
    return sorted(found.items())


def loop_report(ins, start, end, mfma_cycles):
    body = ins[start:end + 1]
    cls = collections.Counter(i["cls"] for i in body)
    n_mfma = cls["MFMA"]
    if not n_mfma:
        return None
    waits = collections.Counter(i["ops"] for i in body if i["cls"] == "WAIT")
    # what sits between consecutive MFMAs
    gap_hist = collections.Counter()
    gap_cls = collections.Counter()
    worst = (0, None)
    last = None
    for n, i in enumerate(body):
        if i["cls"] != "MFMA":
            continue
        if last is not None:
            between = body[last + 1:n]
            k = len(between)
            gap_hist["0" if k == 0 else "1" if k == 1 else "2" if k == 2 else "3" if k == 3 else "4-7" if k < 8 else "8+"] += 1
            for b in between:
                gap_cls[b["cls"]] += 1
            if k > worst[0]:
                worst = (k, hex(body[last]["addr"]))
        last = n
    m0 = sum(1 for i in body if i["mn"].startswith("s_mov") and re.match(r"m0\b", i["ops"]))
    rep = {
        "start": hex(ins[start]["addr"]), "end": hex(ins[end]["addr"]), "instructions": len(body),
        "mfma": n_mfma,
        "lds_dma": cls["LDS_DMA"], "vmem_load": cls["VMEM_LOAD"], "vmem_store": cls["VMEM_STORE"],
        "ds_read": cls["DS_READ"], "ds_write": cls["DS_WRITE"],
        "barrier": cls["BARRIER"], "waitcnt": dict(waits),
        "valu": cls["VALU"], "salu": cls["SALU"], "nop": cls["NOP"],
        "acc_move": cls["ACC_MOVE"], "m0_write": m0,
        "vmcnt0": sum(v for k, v in waits.items() if "vmcnt(0)" in k),
        "non_mfma_per_mfma": round((len(body) - n_mfma) / n_mfma, 2),
        "between_mfma_hist": dict(gap_hist), "between_mfma_classes": dict(gap_cls),
        "longest_run_between_mfma": {"instructions": worst[0], "after_mfma_at": worst[1]},
    }
    if mfma_cycles:
        rep["ideal_cycles_per_trip"] = n_mfma * mfma_cycles
    return rep


TOKEN = {"MFMA": "M", "LDS_DMA": "L", "VMEM_LOAD": "G", "VMEM_STORE": "T", "DS_READ": "D", "DS_WRITE": "X",
         "VALU": "v", "SALU": "s", "NOP": "n", "ACC_MOVE": "a", "SMEM": "k", "BRANCH": "j"}


def sequence(ins, start, end, hide):
    """The loop body as one token per instruction, cut into segments at each s_barrier.

    M MFMA  L buffer_load..lds  D ds_read  X ds_write  G global load  T store  v VALU  s SALU
    n s_nop  a v_accvgpr move  [..] s_waitcnt  | s_barrier.  Runs of M are written M*n.
    """
    segs, cur = [], []
    for i in ins[start:end + 1]:
        c = i["cls"]
        if c == "BARRIER":
            segs.append(cur)
            cur = []
        elif c == "WAIT":
            cur.append("[" + i["ops"].replace("cnt", "").replace(" ", ",") + "]")
        elif TOKEN.get(c, "?") not in hide:
            cur.append(TOKEN.get(c, "?"))
    segs.append(cur)
    out = []
    for seg in segs:
        txt, run = [], 0
        for t in seg + [None]:
            if t == "M":
                run += 1
                continue
            if run:
                txt.append("M" if run == 1 else f"M*{run}")
                run = 0
            if t:
                txt.append(t)
        counts = collections.Counter(seg)
        out.append({"mfma": counts["M"], "ds_read": counts["D"], "lds_dma": counts["L"],
                    "valu": counts["v"], "text": " ".join(txt)})
    return out


def analyse(func, mfma_cycles):
    ins = func["ins"]
    cls = collections.Counter(i["cls"] for i in ins)
    spans = loops(ins)
    lp = []
    for s, e in spans:
        r = loop_report(ins, s, e, mfma_cycles)
        if not r:
            continue
        # innermost = no other MFMA-carrying loop strictly inside this one
        r["_span"] = (s, e)
        r["innermost"] = not any((s2, e2) != (s, e) and s <= s2 and e2 <= e
                                 and any(i["cls"] == "MFMA" for i in ins[s2:e2 + 1]) for s2, e2 in spans)
        lp.append(r)
    lp.sort(key=lambda r: (not r["innermost"], -r["mfma"]))
    return {"symbol": func["name"], "instructions": len(ins), "classes": dict(cls),
            "hazards": hazards(ins), "mfma_loops": lp, "_ins": ins}


def show(rep, top, seq=None):
    c = rep["classes"]
    print(f"== {rep['symbol']}")
    print(f"   {rep['instructions']} instructions | MFMA {c.get('MFMA', 0)}  LDS-DMA {c.get('LDS_DMA', 0)}  "
          f"VMEM load {c.get('VMEM_LOAD', 0)}  VMEM store {c.get('VMEM_STORE', 0)}  DS read {c.get('DS_READ', 0)}  "
          f"DS write {c.get('DS_WRITE', 0)}  waitcnt {c.get('WAIT', 0)}  barrier {c.get('BARRIER', 0)}  "
          f"acc moves {c.get('ACC_MOVE', 0)}")
    if rep["hazards"]:
        for h in rep["hazards"]:
            print(f"   HAZARD s_barrier @{h['barrier_addr']}: {h['count']} LDS write/atomic op(s) not waited for with "
                  f"lgkmcnt(0), e.g. {', '.join(h['unwaited'])}")
    else:
        print("   no barrier reached with an unwaited LDS write")
    if not rep["mfma_loops"]:
        print("   no loop with MFMAs")
    inner = [r for r in rep["mfma_loops"] if r["innermost"]]
    outer = len(rep["mfma_loops"]) - len(inner)
    if outer:
        print(f"   ({outer} enclosing loop(s) with MFMAs not shown; use --json for all)")
    for r in inner[:top]:
        print(f"   loop {r['start']}..{r['end']}: {r['mfma']} MFMA per trip, {r['instructions']} instructions "
              f"({r['non_mfma_per_mfma']} non-MFMA per MFMA)"
              + (f", ideal {r['ideal_cycles_per_trip']} cycles" if "ideal_cycles_per_trip" in r else ""))
        print(f"      memory: LDS-DMA {r['lds_dma']}, DS read {r['ds_read']}, DS write {r['ds_write']}, "
              f"VMEM load {r['vmem_load']}, VMEM store {r['vmem_store']}")
        print(f"      sync:   barrier {r['barrier']}, waitcnt {r['waitcnt']}")
        print(f"      other:  VALU {r['valu']}, SALU {r['salu']}, s_nop {r['nop']}")
        print(f"      between MFMAs (instructions -> gaps): {r['between_mfma_hist']}; classes {r['between_mfma_classes']}")
        print(f"      longest run between two MFMAs: {r['longest_run_between_mfma']}")
        flags = []
        if r["acc_move"]:
            flags.append(f"{r['acc_move']} v_accvgpr move(s) in the loop")
        if r["m0_write"]:
            flags.append(f"{r['m0_write']} m0 write(s) in the loop")
        if r["vmcnt0"]:
            flags.append(f"{r['vmcnt0']} s_waitcnt with vmcnt(0) in the loop")
        print("      flags:  " + ("; ".join(flags) if flags else "none"))
        if seq is not None:
            print("      sequence (segments between barriers; M MFMA, L LDS-DMA, D ds_read, X ds_write, G load, v VALU, n nop, [..] waitcnt):")
            for n, g in enumerate(sequence(rep["_ins"], *r["_span"], hide=seq)):
                print(f"        seg {n}: {g['mfma']} M, {g['ds_read']} D, {g['lds_dma']} L, {g['valu']} v")
                print(f"           {g['text']}")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("path")
    p.add_argument("--symbol", help="only functions matching this regex")
    p.add_argument("--mfma-cycles", type=int, help="pipe cycles per MFMA (fp8 32), to print the ideal cycles per trip")
    p.add_argument("--objdump")
    p.add_argument("--top", type=int, default=3, help="MFMA loops to print per function")
    p.add_argument("--json", action="store_true")
    p.add_argument("--sequence", action="store_true", help="print each loop as an instruction-class sequence")
    p.add_argument("--hide", default="sj", help="token classes to leave out of --sequence (default: SALU, branches)")
    a = p.parse_args()
    funcs = parse(disassemble(a.path, a.objdump))
    if a.symbol:
        funcs = [f for f in funcs if re.search(a.symbol, f["name"])]
    reps = [analyse(f, a.mfma_cycles) for f in funcs]
    if a.json:
        for r in reps:
            r.pop("_ins", None)
            for l in r["mfma_loops"]:
                l.pop("_span", None)
        json.dump(reps, sys.stdout, indent=1)
        print()
    else:
        for r in reps:
            show(r, a.top, a.hide if a.sequence else None)
    sys.exit(1 if any(r["hazards"] for r in reps) else 0)


if __name__ == "__main__":
    main()
