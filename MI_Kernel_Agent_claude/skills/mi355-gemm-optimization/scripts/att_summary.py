#!/usr/bin/env python3
"""Summarise a rocprofv3 ATT per-instruction CSV (stats_*.csv) for one kernel.

The file has one row per ISA instruction with a hit count and cycle totals summed over the
traced waves. Columns are located by name (case-insensitive substrings: instruction, hit,
latency, stall), so small differences between rocprofv3 versions are tolerated.

Reported:
  * the main loop = the rows that share the hit count of the most-executed MFMA
  * cycles per trip per wave (sum of latency / hits), MFMA per trip, MFMA pipe busy
  * share of loop cycles by instruction class, stall by class
  * the instructions with the largest stall per hit
  * the same split for everything outside the loop (prologue / epilogue / write-back)

Not validated against real rocprofv3 output in the environment this was written in: check
the column mapping it prints on first use.

Usage: att_summary.py stats.csv --mfma-cycles 32 [--top 12] [--json]
"""
import argparse
import collections
import csv
import json
import re
import sys


def cls(text):
    t = text.strip().split()[0] if text.strip() else ""
    if t.startswith("v_mfma"):
        return "MFMA"
    if t.startswith(("buffer_load", "global_load", "flat_load")):
        return "LDS_DMA" if re.search(r"\blds\b", text) else "VMEM_LOAD"
    if t.startswith(("buffer_store", "global_store", "flat_store")):
        return "VMEM_STORE"
    if t.startswith("ds_read"):
        return "DS_READ"
    if t.startswith("ds_") and not t.startswith("ds_bpermute"):
        return "DS_WRITE"
    if t == "s_waitcnt":
        return "WAIT"
    if t == "s_barrier":
        return "BARRIER"
    if t.startswith("v_accvgpr"):
        return "ACC_MOVE"
    if t == "s_nop":
        return "NOP"
    if t.startswith("s_load"):
        return "SMEM"
    if t.startswith("s_"):
        return "SALU"
    return "VALU" if t.startswith("v_") else "OTHER"


def col(header, *needles):
    for n in needles:
        for i, h in enumerate(header):
            if n in h.lower():
                return i
    return None


def split(rows):
    by_cycles = collections.Counter()
    by_stall = collections.Counter()
    for r in rows:
        by_cycles[r["cls"]] += r["lat_per_hit"]
        by_stall[r["cls"]] += r["stall_per_hit"]
    return by_cycles, by_stall


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("csv")
    p.add_argument("--mfma-cycles", type=int, required=True, help="pipe cycles per MFMA (fp8 32)")
    p.add_argument("--top", type=int, default=12)
    p.add_argument("--json", action="store_true")
    a = p.parse_args()

    with open(a.csv, newline="", encoding="utf-8", errors="replace") as f:
        rd = list(csv.reader(f))
    header = [h.strip() for h in rd[0]]
    ci, ch, cl, cs = col(header, "instruction", "isa"), col(header, "hitcount", "hit"), col(header, "latency"), col(header, "stall")
    if None in (ci, ch, cl):
        sys.exit(f"cannot find instruction / hit / latency columns in {header}")
    rows = []
    for r in rd[1:]:
        try:
            hit = float(r[ch])
            lat = float(r[cl])
            stall = float(r[cs]) if cs is not None and r[cs] != "" else 0.0
        except (ValueError, IndexError):
            continue
        if hit <= 0:
            continue
        text = r[ci]
        rows.append({"text": text.strip(), "cls": cls(text), "hit": hit,
                     "lat_per_hit": lat / hit, "stall_per_hit": stall / hit})
    mf = [r for r in rows if r["cls"] == "MFMA"]
    if not mf:
        sys.exit("no MFMA rows found")
    loop_hit = collections.Counter(r["hit"] for r in mf).most_common(1)[0][0]
    loop = [r for r in rows if r["hit"] == loop_hit]
    rest = [r for r in rows if r["hit"] != loop_hit]
    n_mfma = sum(1 for r in loop if r["cls"] == "MFMA")
    cyc = sum(r["lat_per_hit"] for r in loop)
    ideal = n_mfma * a.mfma_cycles
    lc, ls = split(loop)
    rc, rs = split(rest)
    rest_cycles = sum(r["lat_per_hit"] * r["hit"] for r in rest)
    loop_cycles_total = cyc * loop_hit
    out = {
        "columns": {"instruction": header[ci], "hit": header[ch], "latency": header[cl], "stall": header[cs] if cs is not None else None},
        "loop_hit_count": loop_hit, "loop_instructions": len(loop), "mfma_per_trip": n_mfma,
        "cycles_per_trip": round(cyc, 1), "ideal_cycles_per_trip": ideal,
        "mfma_pipe_busy": round(ideal / cyc, 4) if cyc else None,
        "excess_cycles_per_trip": round(cyc - ideal, 1),
        "loop_share_of_all_cycles": round(loop_cycles_total / (loop_cycles_total + rest_cycles), 4) if loop_cycles_total + rest_cycles else None,
        "loop_cycles_by_class": {k: round(v, 1) for k, v in lc.most_common()},
        "loop_stall_by_class": {k: round(v, 1) for k, v in ls.most_common() if v},
        "outside_cycles_by_class": {k: round(sum(r["lat_per_hit"] * r["hit"] for r in rest if r["cls"] == k), 1) for k in rc},
        "top_stall": [{"stall_per_hit": round(r["stall_per_hit"], 1), "latency_per_hit": round(r["lat_per_hit"], 1), "inst": r["text"][:90]}
                      for r in sorted(loop, key=lambda r: -r["stall_per_hit"])[:a.top] if r["stall_per_hit"] > 0],
    }
    if a.json:
        json.dump(out, sys.stdout, indent=1, ensure_ascii=False)
        print()
        return
    print(f"columns used: {out['columns']}")
    print(f"main loop: hit count {loop_hit:.0f}, {len(loop)} instructions, {n_mfma} MFMA per trip")
    print(f"cycles per trip {cyc:.0f}, ideal {ideal} -> MFMA pipe busy {100 * ideal / cyc:.1f} %, excess {cyc - ideal:.0f} cycles")
    print(f"main loop is {100 * out['loop_share_of_all_cycles']:.1f} % of all traced cycles (the rest: prologue, tails, write-back)")
    print("loop cycles by class: " + ", ".join(f"{k} {v:.0f}" for k, v in lc.most_common()))
    print("loop stall  by class: " + ", ".join(f"{k} {v:.0f}" for k, v in ls.most_common() if v))
    print("outside the loop    : " + ", ".join(f"{k} {v:.0f}" for k, v in sorted(out["outside_cycles_by_class"].items(), key=lambda kv: -kv[1])))
    print("largest stall per hit in the loop:")
    for t in out["top_stall"]:
        print(f"   stall {t['stall_per_hit']:7.1f}  latency {t['latency_per_hit']:7.1f}  {t['inst']}")


if __name__ == "__main__":
    main()
