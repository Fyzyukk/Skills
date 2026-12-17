#!/usr/bin/env python3
"""Summarize decoded gfx1250 ATT per-instruction CSV for ONE dispatch, with cumulative Latency and optional Stall.

--arch is the operator's assertion, not automatic device detection. Input counters
are kept in their original units. No pipe utilization or main loop inferred.
"""
import argparse
import csv
import json
import math
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from isa import classify


def column(header, *names, required=False):
    matches = [i for i, key in enumerate(header) if re.sub(r'[\s_-]', '', key.lower()) in names]
    if len(matches) > 1 or (required and not matches):
        raise ValueError(f"missing or ambiguous {names} in {header}")
    return matches[0] if matches else None


def number(text, line):
    n = float(text)
    if not math.isfinite(n) or n < 0:
        raise ValueError(f"row {line}: invalid total {text}")
    return n


def summarize(fp, top):
    reader = csv.reader(fp, strict=True)
    header = next(reader, [])
    inst = column(header, "instruction", "isa", required=True)
    hit = column(header, "hits", "hitcount", "hit", required=True)
    latency = column(header, "latency", "totallatency", required=True)
    stall = column(header, "stall", "totalstall")
    pc = column(header, "pc", "address")
    dispatch = column(header, "dispatch", "dispatchid")
    arch = column(header, "arch", "gfx", "architecture")
    dispatches, groups, stalls = set(), {}, []
    for row in reader:
        if not row:
            continue
        line = reader.line_num
        if len(row) != len(header):
            raise ValueError(f"row {line}: column count mismatch")
        if arch is not None and row[arch].strip().lower() != "gfx1250":
            raise ValueError(f"row {line}: not gfx1250")
        if dispatch is not None:
            dispatches.add(row[dispatch].strip())
            if "" in dispatches or len(dispatches) > 1:
                raise ValueError("need a single known dispatch")
        n = int(row[hit])
        if n < 0:
            raise ValueError(f"row {line}: negative hits")
        if n == 0:
            continue
        text = row[inst].strip()
        if not text:
            raise ValueError(f"row {line}: empty instruction")
        kind = classify(text.split()[0])
        lat = number(row[latency], line)
        delay = number(row[stall], line) if stall is not None and row[stall].strip() else None
        d = groups.setdefault(kind, {"rows": 0, "hits": 0, "latency_total": 0, "stall_total": 0})
        d["rows"] += 1
        d["hits"] += n
        d["latency_total"] += lat
        if delay is None:
            d["stall_total"] = None
        else:
            if d["stall_total"] is not None:
                d["stall_total"] += delay
            stalls.append({"instruction": text, "pc": row[pc] if pc is not None else None,
                           "hits": n, "stall_per_hit": delay / n, "row": line})
    if not ("wmma" in groups or "swmmac" in groups):
        raise ValueError("no executed WMMA/SWMMAC: check dispatch, capture, decoder or fallback")
    for d in groups.values():
        d["latency_per_hit"] = d["latency_total"] / d["hits"]
        d["stall_per_hit"] = d["stall_total"] / d["hits"] if d["stall_total"] is not None else None
    return {"arch": "gfx1250", "dispatch": next(iter(dispatches), None),
            "scope": "cumulative input units; not wall time or utilization; null means unavailable",
            "columns": header, "by_class": groups,
            "top_stall": sorted(stalls, key=lambda r: -r["stall_per_hit"])[:top] if stalls else None}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("csv", type=Path)
    p.add_argument("--arch", choices=["gfx1250"], required=True)
    p.add_argument("--top", type=int, default=10)
    p.add_argument("--json", action="store_true")
    a = p.parse_args()
    if a.top <= 0:
        p.error("--top must be positive")
    try:
        with a.csv.open(encoding="utf-8-sig", newline="") as fp:
            report = summarize(fp, a.top)
        if a.json:
            print(json.dumps(report, indent=2, allow_nan=False))
        else:
            print(report["scope"], "\ncolumns:", report["columns"])
            for kind, totals in report["by_class"].items():
                print(kind, totals)
            print("top_stall:", report["top_stall"])
    except (OSError, ValueError, OverflowError, csv.Error) as exc:
        p.error(str(exc))


if __name__ == "__main__":
    main()
