#!/usr/bin/env python3
"""Check a SINGLE archived gfx1250 `rocprofv3-avail -d N list --pmc` catalog. Never runs a collector."""
import argparse
import json
import math
from pathlib import Path
import re

GROUPS = {
    "dispatch": ("SQ_WAVES", "SQ_LEVEL_WAVES", "SPI_RA_LDS_CU_FULL_CSN"),
    "wait": ("SQ_WAIT_ANY", "SQ_WAIT_INST_ANY", "SQ_INST_CYCLES_VALU_WMMA"),
    "queue": ("TX_VMW_READ_SETCONFLICT_STALL", "TX_VMW_LFIFO_STALL", "TX_VMW_LFIFO_STALL_ROW1",
              "TX_VMW_GL1_VMW_BACK_PRESSURE"),
    "l2": ("GL2C_HIT", "GL2C_MISS", "GL2C_TAG_STALL"),
    "traffic": ("FETCH_SIZE", "WRITE_SIZE", "GL2C_EA_RDREQ_DRAM", "GL2C_EA_WRREQ_DRAM"),
}


def unique_keys(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate key; normalize each event only once")
    return obj


def plan(catalog, group, values):
    text = catalog.read_text(encoding="utf-8-sig")
    devices = re.findall(r"(?im)^\s*GPU\s*:\s*(\d+)\s*$", text)
    names = re.findall(r"(?im)^\s*Name\s*:\s*(\S+)\s*$", text)
    sections = re.split(r"(?im)^\s*pmc\s*:", text)
    if len(devices) != 1 or names != ["gfx1250"] or len(sections) != 2:
        raise ValueError("need a single gfx1250 device catalog: GPU, Name, pmc")
    device = int(devices[0])
    available = set(sections[1].split())
    if not available or any(not re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_]*", e) for e in available):
        raise ValueError("empty or unsupported PMC list format")
    observed, dispatch = {}, None
    if values:
        doc = json.loads(values.read_text(encoding="utf-8"), object_pairs_hook=unique_keys)
        if (not isinstance(doc, dict) or doc.get("arch") != "gfx1250" or
                type(doc.get("device")) is not int or doc["device"] != device):
            raise ValueError("values do not match catalog architecture/device")
        dispatch, observed = doc.get("dispatch"), doc.get("values")
        if not isinstance(dispatch, str) or not dispatch.strip() or not isinstance(observed, dict):
            raise ValueError("need a nonempty dispatch string and a values object")
        for key, value in observed.items():
            if key not in available:
                raise ValueError(f"{key} absent from this catalog")
            if type(value) not in (float, int) or not math.isfinite(value) or value < 0:
                raise ValueError(f"invalid {key} value: supply a finite nonnegative number or omit")
    statuses = {}
    for event in GROUPS[group]:
        status = "collected" if event in observed else "defined_not_collected" if event in available else "not_listed"
        statuses[event] = {"status": status, "value": observed.get(event)}
    return {"arch": "gfx1250", "device": device, "dispatch": dispatch, "group": group, "events": statuses,
            "scope": "candidate list only: verify definitions, units, dimensions and pmc-check before collection"}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("catalog", type=Path)
    p.add_argument("--values", type=Path, help="optional normalized single-dispatch JSON; see references/counters.md")
    p.add_argument("--group", choices=GROUPS, required=True)
    p.add_argument("--json", action="store_true")
    a = p.parse_args()
    try:
        result = plan(a.catalog, a.group, a.values)
    except (OSError, ValueError, OverflowError) as exc:
        p.error(str(exc))
    if a.json:
        print(json.dumps(result, indent=2))
    else:
        print(f"gfx1250 device {result['device']}: {result['scope']}")
        for event, info in result["events"].items():
            print(event, info["status"], info["value"] if info["value"] is not None else "-")


if __name__ == "__main__":
    main()
