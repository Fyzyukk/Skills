#!/usr/bin/env python3
"""List raw builtins / inline asm in an OPUS kernel source and say what to do with each.

  replace : opus.hpp has a wrapper with the same meaning; use it
  keep    : no opus wrapper (or the wrapper cannot be used here); needs a short comment saying why

The wrapper table below was checked against csrc/include/opus/opus.hpp of the PR branches.
opus.hpp moves; pass --opus <path> to re-check that every wrapper named here still exists.

Usage: opus_raw_audit.py <pipeline.cuh> [more ...] [--opus csrc/include/opus/opus.hpp] [--lines]
"""
import argparse
import collections
import re
import sys

REPLACE = {
    "__builtin_amdgcn_s_barrier": ("opus::sync_threads()", "sync_threads"),
    "__builtin_amdgcn_workitem_id_x": ("opus::thread_id_x()", "thread_id_x"),
    "__builtin_amdgcn_workitem_id_y": ("opus::thread_id_y()", "thread_id_y"),
    "__builtin_amdgcn_workitem_id_z": ("opus::thread_id_z()", "thread_id_z"),
    "__builtin_amdgcn_workgroup_id_x": ("opus::block_id_x()", "block_id_x"),
    "__builtin_amdgcn_workgroup_id_y": ("opus::block_id_y()", "block_id_y"),
    "__builtin_amdgcn_workgroup_id_z": ("opus::block_id_z()", "block_id_z"),
    "__builtin_amdgcn_workgroup_size_x": ("opus::block_size_x()", "block_size_x"),
    "__builtin_amdgcn_grid_size_x": ("opus::grid_size_x()", "grid_size_x"),
    "__builtin_amdgcn_s_waitcnt": ("opus::s_waitcnt_vmcnt / s_waitcnt_lgkmcnt / s_waitcnt", "s_waitcnt_vmcnt"),
    "__builtin_amdgcn_ds_bpermute": ("opus::shfl(value, src_lane)", "shfl"),
    "__builtin_amdgcn_mov_dpp": ("opus::mov_dpp(x, number<dpp>{})", "mov_dpp"),
    "__builtin_amdgcn_update_dpp": ("opus::upd_dpp(old, x, number<dpp>{})", "upd_dpp"),
    "__builtin_amdgcn_make_buffer_rsrc": ("opus::make_gmem(ptr, bytes) / make_buffer_rsrc", "make_gmem"),
    "__builtin_amdgcn_mfma": ("opus::make_mfma / make_tiled_mma + operator()", "make_tiled_mma"),
    "__builtin_convertvector": ("opus::cast<T>(v)", "cast"),
}
KEEP = {
    "__builtin_amdgcn_sched_group_barrier": "no wrapper: fixes the MFMA / memory interleave",
    "__builtin_amdgcn_sched_barrier": "no wrapper: closes a scheduling region",
    "[[clang::amdgpu_pin_agpr": "no wrapper: register pinning (pin toolchain)",
    "[[clang::amdgpu_pin_vgpr": "no wrapper: register pinning (pin toolchain)",
    "__builtin_amdgcn_ds_read_tr16": "opus tr_load is inline asm: its result cannot be pinned or scheduled",
    "__builtin_amdgcn_ds_read_tr8": "opus tr_load is inline asm: its result cannot be pinned or scheduled",
    "__builtin_amdgcn_readfirstlane": "no public wrapper: keeps a wave-uniform value in an SGPR",
    "__builtin_amdgcn_readlane": "no wrapper",
    "__builtin_amdgcn_ballot_w64": "no wrapper",
    "__builtin_amdgcn_perm": "no wrapper: byte permute (scale transpose)",
    "__builtin_amdgcn_permlane16_swap": "no wrapper",
    "__builtin_amdgcn_permlane32_swap": "no wrapper",
    "__builtin_amdgcn_mbcnt_lo": "opus::lane_id() exists; keep the raw form only when the mask must be opaque (recomputed lane id)",
    "__builtin_amdgcn_mbcnt_hi": "opus::lane_id() exists; keep the raw form only when the mask must be opaque (recomputed lane id)",
    "__builtin_amdgcn_fence": "no wrapper: cross-workgroup ordering",
    "__builtin_amdgcn_s_sleep": "no wrapper",
    "__builtin_amdgcn_s_setprio": "no wrapper",
    "__hip_atomic_": "no opus wrapper for scoped LDS / global atomics",
    "asm volatile": "inline asm: state what it pins or hides from the optimizer",
    "__builtin_bit_cast": "plain C++ builtin (fine)",
    "__builtin_shufflevector": "plain clang builtin (fine)",
    "__builtin_trap": "plain builtin (fine)",
    "__builtin_ctzll": "plain builtin (fine)",
    "__builtin_assume": "plain builtin (fine)",
}
TOKEN = re.compile(r"__builtin_[A-Za-z0-9_]+|__hip_atomic_[a-z_]+|asm volatile|\[\[clang::amdgpu_[a-z_]+")


def lookup(tok, table):
    for k, v in table.items():
        if tok.startswith(k):
            return k, v
    return None, None


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("files", nargs="+")
    p.add_argument("--opus", help="opus.hpp to verify the wrapper names against")
    p.add_argument("--lines", action="store_true", help="print file:line for every 'replace' site")
    a = p.parse_args()
    if a.opus:
        text = open(a.opus, encoding="utf-8", errors="replace").read()
        missing = sorted({w for _, w in REPLACE.values() if not re.search(r"\b" + w + r"\b", text)})
        print(f"wrapper check against {a.opus}: " + ("all present" if not missing else "MISSING " + ", ".join(missing)))
    total_replace = 0
    for path in a.files:
        counts = collections.Counter()
        sites = collections.defaultdict(list)
        for n, line in enumerate(open(path, encoding="utf-8", errors="replace"), 1):
            code = line.split("//")[0]
            for tok in TOKEN.findall(code):
                counts[tok] += 1
                sites[tok].append(n)
        print(f"== {path}")
        rep, keep, unknown = [], [], []
        for tok, c in counts.most_common():
            k, v = lookup(tok, REPLACE)
            if k:
                rep.append((tok, c, v[0]))
                continue
            k, v = lookup(tok, KEEP)
            (keep if k else unknown).append((tok, c, v or "not in the table: check opus.hpp for a wrapper"))
        for title, rows in (("replace", rep), ("keep", keep), ("check", unknown)):
            for tok, c, note in rows:
                where = f"  lines {', '.join(map(str, sites[tok][:12]))}{' ...' if len(sites[tok]) > 12 else ''}" if a.lines and title != "keep" else ""
                print(f"   {title:7s} {c:3d} x {tok:42s} {note}{where}")
        total_replace += sum(c for _, c, _ in rep)
        if not rep:
            print("   nothing to replace")
    sys.exit(1 if total_replace else 0)


if __name__ == "__main__":
    main()
