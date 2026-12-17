#!/usr/bin/env python3
"""Inspect a gfx1250 AMDGPU ELF, LLVM .s or llvm-objdump -d listing offline.

Static instruction counts, not dynamic frequencies, wait proofs or timings. Never
force an arbitrary object through a gfx1250 disassembler. Text needs a target line.
"""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from isa import classify

TARGET = re.compile(r'^\s*(?:\.amdgcn_target\s+|amdhsa\.target:\s*)[^\n]*?\b(gfx[0-9a-f]+)\b', re.M | re.I)
FUNCTION = re.compile(r'^\s*(?:[0-9A-Fa-f]+ <(.+)>:|\.type\s+([^,\s]+)\s*,\s*[@%]function\b)')
INSTRUCTION = re.compile(r'\s*((?:v|s|ds|global|cluster|flat|buffer|tbuffer|scratch|tensor|image)_[a-z0-9_]+)\b', re.I)
FIELDS = ("wavefront_size", "vgpr_count", "sgpr_count", "group_segment_fixed_size",
          "private_segment_fixed_size", "vgpr_spill_count", "sgpr_spill_count")


def llvm(tool, *args):
    r = subprocess.run([tool, *args], capture_output=True, text=True)
    if r.returncode:
        raise ValueError(f"{tool}: {r.stderr.strip()[:500]}")
    return r.stdout


def check_target(text):
    targets = {s.lower() for s in TARGET.findall(text)}
    targets.update(s.lower() for s in re.findall(r'EF_AMDGPU_MACH_AMDGCN_(GFX[0-9A-F]+)\b', text))
    if targets != {"gfx1250"}:
        raise ValueError(f"expected exactly gfx1250, found {sorted(targets) or 'no target'}")
    if re.search(r'(?m)^\s*\.amdhsa_wavefront_size32\s+0\b', text):
        raise ValueError("not Wave32")


def metadata(text):
    """Read only flat kernel-level keys in LLVM's amdhsa.kernels YAML, not argument names."""
    kernels = {}
    for section in re.split(r'(?m)^amdhsa\.kernels:\s*$', text)[1:]:
        section = re.split(r'(?m)^\S', section, maxsplit=1)[0]
        for entry in re.split(r'(?m)^  - (?=\.)', section)[1:]:
            kv = dict(re.findall(r'(?m)^    \.(\w+):[ \t]*([^\n]+)', "    " + entry))
            if "name" in kv:
                name = kv["name"].strip().strip("\"'")
                kernels[name] = {k: int(kv[k]) if k in kv else None for k in FIELDS}
    return kernels


def instructions(text, pattern):
    functions = {}
    current = None
    for lineno, raw in enumerate(text.splitlines(), 1):
        line = raw.split(";", 1)[0].split("//", 1)[0]
        label = FUNCTION.match(line)
        if label:
            name = (label[1] or label[2]).strip('"')
            current = functions.setdefault(name, []) if pattern.search(name) else None
        elif line.lstrip().startswith((".size", ".section", ".amdhsa_kernel", ".amdgpu_metadata")):
            current = None
        elif current is not None and (match := INSTRUCTION.match(line)):
            op = match[1].lower()
            pc = re.search(r'//\s*([a-fA-F0-9]+):', raw)
            current.append(("0x" + pc[1] if pc else f"line:{lineno}", op, classify(op)))
    if not functions or any(not ins for ins in functions.values()):
        raise ValueError("no matching instructions; check --symbol, .type @function or objdump format")
    return functions


def inspect(a):
    path = a.path.resolve()
    raw = path.read_bytes()
    if raw.startswith(b"\x7fELF"):
        meta_text = llvm(a.readobj, "--file-headers", "--notes", str(path))
        check_target(meta_text)
        listing = llvm(a.objdump, "-d", str(path))
    else:
        listing = meta_text = raw.decode("utf-8")
    check_target(listing)
    meta = metadata(meta_text)
    functions = instructions(listing, re.compile(a.symbol))
    reports = []
    for name, ins in functions.items():
        counts = Counter(x[2] for x in ins)
        md = meta.get(name, dict.fromkeys(FIELDS))
        if md["wavefront_size"] not in (None, 32):
            raise ValueError(f"{name}: incompatible wavefront_size")
        errors, review = [], []
        if a.require_wmma and not counts["wmma"]:
            errors.append("required dense WMMA not found")
        if a.require_tdm and not (counts["tdm_load"] or counts["tdm_store"]):
            errors.append("required tensor instruction not found")
        if (counts["tdm_load"] or counts["tdm_store"]) and not counts["s_wait_tensorcnt"]:
            review.append("no local tensor wait: verify completion/arrive protocol and consumers")
        if counts["scratch"] or md["private_segment_fixed_size"]:
            review.append("private storage/scratch in use; not necessarily a spill")
        if counts["s_set_vgpr_msb"]:
            review.append("inspect MSB state and low VGPR placement of scales")
        if (md["group_segment_fixed_size"] or 0) > 327680:
            errors.append("fixed LDS exceeds 320 KiB")
        for key in ("sgpr_spill_count", "vgpr_spill_count"):
            if md[key] != 0:
                (errors if a.check_spills else review).append(f"{key}: {md[key] if md[key] is not None else 'unknown'}")
        report = {"symbol": name, "metadata": md, "counts": dict(counts), "review": review, "errors": errors}
        if a.sequence:
            report["sequence"] = [f"{loc} {op}" for loc, op, kind in ins
                                  if kind not in ("other", "valu_other", "salu_other")]
        reports.append(report)
    return {"arch": "gfx1250", "input_sha256": hashlib.sha256(raw).hexdigest(),
            "scope": "static sites only; no timing or proof of synchronization", "functions": reports}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("path", type=Path)
    p.add_argument("--symbol", default=".", help="regex; checks apply to each matching function")
    p.add_argument("--objdump", default="llvm-objdump")
    p.add_argument("--readobj", default="llvm-readobj")
    p.add_argument("--require-wmma", action="store_true")
    p.add_argument("--require-tdm", action="store_true")
    p.add_argument("--check-spills", action="store_true", help="fail also when spill counts are unavailable")
    p.add_argument("--sequence", action="store_true", help="include selected opcodes with PC or assembly line")
    p.add_argument("--json", action="store_true")
    args = p.parse_args()
    try:
        data = inspect(args)
    except (ValueError, OSError, re.error) as exc:
        p.error(str(exc))
    if args.json:
        print(json.dumps(data, indent=2))
    else:
        print(data["scope"], "\nSHA256:", data["input_sha256"])
        for report in data["functions"]:
            for k, v in report.items():
                print(k, ":", "\n".join(v) if k == "sequence" else v)
    return int(any(f["errors"] for f in data["functions"]))


if __name__ == "__main__":
    raise SystemExit(main())
