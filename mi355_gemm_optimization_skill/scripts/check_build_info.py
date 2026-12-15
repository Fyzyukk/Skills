#!/usr/bin/env python3
"""Resource gate for pre-compiled gfx950 kernels: reads build_info.json (any of the layouts
build_co.py writes) and checks every kernel record against the hard limits.

  spills      vgpr_spill_count == 0, sgpr_spill_count == 0 (and no private segment)
  LDS         group_segment_fixed_size <= 163840 (160 KiB per workgroup on gfx950)
  registers   vgpr_count <= 512 (VGPR + AGPR)
  occupancy   waves per SIMD = floor(512 / vgpr_count rounded up to 8), workgroups per CU by LDS

Exit status 1 if any kernel fails a gate (SGPR spills are a warning unless --strict).

Usage: check_build_info.py <build_info.json> [more.json ...] [--strict] [--all]
"""
import argparse
import json
import sys

LDS_LIMIT = 163840
REG_LIMIT = 512


def records(x, name=None):
    if isinstance(x, dict):
        if "vgpr_count" in x:
            yield x.get("symbol") or x.get("name") or x.get("kernel") or name or "?", x
        for k, v in x.items():
            yield from records(v, k)
    elif isinstance(x, list):
        for v in x:
            yield from records(v, name)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("files", nargs="+")
    p.add_argument("--strict", action="store_true", help="SGPR spills fail too")
    p.add_argument("--all", action="store_true", help="print every kernel, not only the ones with findings")
    a = p.parse_args()
    failed = 0
    for path in a.files:
        recs = list(records(json.load(open(path))))
        bad = warn = 0
        rows = []
        for name, r in recs:
            vg = r.get("vgpr_count") or 0
            lds = r.get("group_segment_fixed_size") or 0
            vsp = r.get("vgpr_spill_count") or 0
            ssp = r.get("sgpr_spill_count") or 0
            priv = r.get("private_segment_fixed_size") or 0
            fails, warns = [], []
            if vsp:
                fails.append(f"{vsp} VGPR spill(s)")
            if priv:
                fails.append(f"private segment {priv} B (scratch)")
            if lds > LDS_LIMIT:
                fails.append(f"LDS {lds} > {LDS_LIMIT}")
            if vg > REG_LIMIT:
                fails.append(f"vgpr_count {vg} > {REG_LIMIT}")
            if ssp:
                (fails if a.strict else warns).append(f"{ssp} SGPR spill(s)")
            waves_per_simd = REG_LIMIT // max(8, -(-vg // 8) * 8) if vg else 0
            wg_per_cu = LDS_LIMIT // lds if lds else 0
            bad += bool(fails)
            warn += bool(warns)
            if fails or warns or a.all:
                rows.append(f"  {'FAIL' if fails else 'warn' if warns else 'ok  '} {name[-78:]:78s} vgpr {vg:3d} sgpr {r.get('sgpr_count', 0):3d} "
                            f"LDS {lds:6d} | waves/SIMD {waves_per_simd} WG/CU by LDS {wg_per_cu} | {'; '.join(fails + warns)}")
        print(f"{path}: {len(recs)} kernel records, {bad} failing, {warn} with warnings")
        print("\n".join(rows))
        failed += bad
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
