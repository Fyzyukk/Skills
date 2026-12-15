#!/usr/bin/env python3
"""MI350 / MI355X (gfx950) GEMM budget calculator.

Five subcommands:

  perf  : time -> TFLOPS, CSV bw column, share of the model peak at a given SCLK
  tile  : per-K-tile budget of a tile (MFMA count, compute cycles, global / LDS
          demand against the 64 / 256 B/cycle roofs, VMEM density, registers)
  shape : whole-GEMM arithmetic intensity, HBM-level roofline, tiles vs CUs
  fit   : two timings of one tile at different K -> time per K tile and fixed cost per output tile
  bank  : LDS bank histogram of a reader's addresses under a simple bank model

Hardware constants come from references/01-hardware-model.md. MFMA cycle counts
are the LLVM gfx950 scheduling model's (not measured on silicon); --mfma-cycles overrides.
"""
import argparse
import math
import sys

CUS = 256
CU_L1_ROOF = 64          # B/cycle/CU, CU <-> vL1D
LDS_ROOF = 256           # B/cycle/CU, LDS read (MI350)
TA_CYCLES_PER_VMEM = 16  # dwordx4, not coalesced
SOC_BW_TB = 8.0          # TB/s
LDS_LIMIT = 163840       # bytes per workgroup on gfx950
REG_LIMIT = 512          # VGPR + AGPR per wave

# dtype: (bytes per element, MFMA K, MFMA cycles, operand registers per fragment, note)
DTYPES = {
    "fp8": (1.0, 128, 32, 8, "8 passes x 4 cycles, LLVM gfx950 sched model"),
    "fp4": (0.5, 128, 16, 4, "4 passes x 4 cycles, LLVM gfx950 sched model"),
    "bf16": (2.0, 32, 16, 4, "4 passes x 4 cycles, LLVM gfx950 sched model"),
}


def flops_per_cu_cycle(dtype, mfma_cycles):
    _, wk, cyc, _, _ = DTYPES[dtype]
    cyc = mfma_cycles or cyc
    if cyc is None:
        return None
    return 2 * 16 * 16 * wk / cyc * 4


def cmd_perf(a):
    flops = 2.0 * a.m * a.n * a.k * a.batch
    t = a.us * 1e-6
    tflops = flops / t / 1e12
    bw = 2.0 * (a.m * a.k + a.n * a.k + a.m * a.n) * a.batch / t / 1e9
    print(f"TFLOPS            {tflops:10.2f}")
    print(f"bw (CSV column)   {bw:10.2f}")
    per_cu = flops_per_cu_cycle(a.dtype, a.mfma_cycles)
    if per_cu is None:
        print("model peak        n/a (no MFMA cycle count for this dtype; pass --mfma-cycles)")
        return
    pf_per_ghz = CUS * per_cu * 1e9 / 1e15
    print(f"model peak        {pf_per_ghz:10.3f} PF/GHz  ({DTYPES[a.dtype][4]})")
    print(f"SCLK x pipe busy  {tflops / 1e3 / pf_per_ghz:10.3f} GHz  (minimum clock this result needs)")
    if a.sclk_ghz:
        peak = pf_per_ghz * a.sclk_ghz * 1e3
        print(f"peak @ {a.sclk_ghz:.3f} GHz  {peak:10.2f} TFLOPS -> {100 * tflops / peak:5.1f} % of model peak")


def cmd_tile(a):
    b, wk, cyc, regs_per_frag, note = DTYPES[a.dtype]
    cyc = a.mfma_cycles or cyc
    e_m = a.bm / a.tm / 16
    e_n = a.bn / a.tn / 16
    e_k = a.bk / wk
    for name, v in (("B_M/T_M/16", e_m), ("B_N/T_N/16", e_n), ("B_K/W_K", e_k)):
        if v != int(v):
            sys.exit(f"{name} = {v} is not an integer")
    mfma = int(e_m * e_n * e_k)
    a_bytes = a.bm * a.bk * b
    b_bytes = a.bn * a.bk * b
    glob = a_bytes + b_bytes
    vmem = glob / 1024
    lds_read = a.tn * a_bytes + a.tm * b_bytes
    print(f"tile {a.bm}x{a.bn}x{a.bk} {a.dtype}, waves {a.tm}x{a.tn}, MFMA 16x16x{wk}")
    print(f"MFMA / wave / K tile     {mfma}")
    print(f"global bytes / K tile    {glob:.0f}  (A {a_bytes:.0f} + B {b_bytes:.0f})")
    print(f"VMEM (16 B/lane) insts   {vmem:.0f} per workgroup, {vmem / (a.tm * a.tn):.1f} per wave")
    print(f"LDS read bytes / K tile  {lds_read:.0f}")
    print(f"LDS for 2 stages (no pad){2 * glob:9.0f}  (limit {LDS_LIMIT})")
    # one K tile of operands (a wave holds its E_M A fragments and E_N B fragments) + accumulators
    op_regs = (e_m + e_n) * e_k * regs_per_frag
    acc_regs = e_m * e_n * 4
    print(f"registers / wave         ~{int(op_regs + acc_regs)} pinned (operands {int(op_regs)} + accumulators {int(acc_regs)}), limit {REG_LIMIT}")
    if cyc is None:
        print(f"compute cycles           n/a ({note})")
        return
    comp = mfma * cyc
    bw_g = glob / comp
    bw_l = lds_read / comp
    print(f"compute cycles / K tile  {comp}  ({mfma} x {cyc}; {note})")
    print(f"global demand            {bw_g:6.1f} B/cycle  = {100 * bw_g / CU_L1_ROOF:5.1f} % of the {CU_L1_ROOF} B/cycle CU-L1 roof")
    print(f"LDS read demand          {bw_l:6.1f} B/cycle  = {100 * bw_l / LDS_ROOF:5.1f} % of the {LDS_ROOF} B/cycle LDS roof")
    print(f"TA occupancy             {100 * vmem * TA_CYCLES_PER_VMEM / comp:5.1f} %  ({vmem:.0f} insts x {TA_CYCLES_PER_VMEM} cycles)")
    waves = a.tm * a.tn
    cap_vm = comp / TA_CYCLES_PER_VMEM / waves        # TA: one dwordx4 per 16 cycles for the whole CU
    cap_ds = comp / (1024 / (LDS_ROOF / 4))            # a wave's share of the LDS ports: 64 B/cycle -> 16 cycles per b128
    print(f"capacity per wave / K tile: {cap_vm:.0f} global 16 B/lane loads (TA), {cap_ds:.0f} ds_read_b128 (LDS port share)")
    print(f"  used by A+B copies      {vmem / waves:.0f} loads = {100 * vmem / waves / cap_vm:.0f} %   -> spare {cap_vm - vmem / waves:.0f} loads")
    print(f"  used by operand reads   {lds_read / 1024 / waves:.0f} b128  = {100 * lds_read / 1024 / waves / cap_ds:.0f} %   -> spare {cap_ds - lds_read / 1024 / waves:.0f} reads")
    print(f"per MFMA ({cyc} cycles), per wave, sustained: {cyc / (TA_CYCLES_PER_VMEM * waves):.2f} global load, {cyc / 16:.0f} ds_read_b128")
    print(f"  i.e. at most one copy every {TA_CYCLES_PER_VMEM * waves // cyc} MFMA while all {waves} waves copy, and {cyc // 16} read(s) per MFMA")
    print(f"VMEM density             each wave: 1 per {mfma * a.tm * a.tn / vmem:.1f} of its MFMAs; the CU: 1 per {comp / vmem:.0f} cycles")
    if bw_g >= CU_L1_ROOF:
        print("=> memory-bound at the CU: operand traffic >= CU-L1 roof. Use a larger tile if the shape allows; "
              "for small M design for memory instead (B direct to registers, queued ahead)")
    elif bw_g >= 0.75 * CU_L1_ROOF:
        print("=> close to the CU-L1 roof: expect a higher cost per MAC than a larger tile")
    else:
        print("=> bandwidth headroom at the CU; the work is latency hiding and issue density")


def cmd_shape(a):
    b = DTYPES[a.dtype][0]
    flops = 2.0 * a.m * a.n * a.k
    uniq = (a.m * a.k + a.n * a.k) * b + a.m * a.n * a.out_bytes
    ai = flops / uniq
    mem_roof = ai * SOC_BW_TB  # TFLOPS (FLOP/byte x TB/s)
    print(f"unique bytes        {uniq / 2**20:10.1f} MiB")
    print(f"arithmetic intensity{ai:10.1f} FLOP/byte")
    print(f"HBM roofline        {mem_roof:10.1f} TFLOPS at {SOC_BW_TB} TB/s")
    per_cu = flops_per_cu_cycle(a.dtype, a.mfma_cycles)
    if per_cu and a.sclk_ghz:
        peak = CUS * per_cu * a.sclk_ghz * 1e9 / 1e12
        print(f"compute peak        {peak:10.1f} TFLOPS at {a.sclk_ghz} GHz")
        print("=> " + ("memory-bound at the card (stream the larger operand)" if mem_roof < peak else "compute side decides; traffic above HBM must come from L2 / LLC reuse"))
    print("tiles vs CUs:")
    for bm, bn in ((256, 256), (256, 128), (128, 256), (128, 128)):
        tiles = math.ceil(a.m / bm) * math.ceil(a.n / bn)
        pad = (math.ceil(a.m / bm) * bm) * (math.ceil(a.n / bn) * bn) / (a.m * a.n)
        split = next((s for s in (8, 4, 2) if tiles * s <= CUS), 1)
        print(f"  {bm}x{bn}: {tiles:6d} tiles, occupancy {tiles / CUS:6.2f}, padding {pad:5.2f}x, max split-K filling the CUs {split}")


def cmd_fit(a):
    """Two shapes run by the same tile -> time per K tile and fixed time per output tile."""
    pts = []
    for spec in a.shape:
        m, n, k, us = (float(x) for x in spec.split(","))
        tiles = math.ceil(m / a.bm) * math.ceil(n / a.bn)
        rounds = max(1.0, tiles / CUS)            # output tiles each CU runs one after another
        pts.append((k / a.bk, us / rounds, tiles, us))
    (l1, t1, _, _), (l2, t2, _, _) = pts
    if l1 == l2:
        sys.exit("the two shapes need different K")
    t_k = (t1 - t2) / (l1 - l2)
    fixed = t1 - t_k * l1
    for (l, t, tiles, us) in pts:
        print(f"K tiles {l:6.0f}  tiles {tiles:6d}  {us:9.2f} us total  {t:8.3f} us per output tile  fixed share {100 * fixed / t:5.1f} %")
    print(f"time per K tile        {t_k:8.4f} us")
    print(f"fixed per output tile  {fixed:8.3f} us  = {fixed / t_k:5.1f} K tiles (prologue, tails, write-back, launch)")
    cyc = DTYPES[a.dtype][2] if not a.mfma_cycles else a.mfma_cycles
    if cyc:
        wk = DTYPES[a.dtype][1]
        mfma = (a.bm / a.tm / 16) * (a.bn / a.tn / 16) * (a.bk / wk)
        print(f"main loop: {mfma * cyc:.0f} ideal cycles per K tile -> SCLK x pipe busy = {mfma * cyc / t_k / 1e3:.3f} GHz")


def cmd_bank(a):
    env = {"__builtins__": {}}
    addrs = [eval(a.expr, env, {"l": l}) for l in range(64)]
    worst = 0
    for g in range(0, 64, a.group):
        hist = {}
        for l in range(g, g + a.group):
            for byte in range(0, a.width, 4):
                bank = ((addrs[l] + byte) // 4) % a.banks
                hist[bank] = hist.get(bank, 0) + 1
        worst = max(worst, max(hist.values()))
        print(f"lanes {g:2d}..{g + a.group - 1:2d}: banks used {len(hist):3d}/{a.banks}, max accesses per bank {max(hist.values())}")
    print(f"worst {worst}-way  ({'conflict free under this model' if worst == 1 else 'conflicts under this model'}; confirm with SQ_LDS_BANK_CONFLICT)")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("perf")
    for n in ("m", "n", "k"):
        s.add_argument(f"--{n}", type=int, required=True)
    s.add_argument("--us", type=float, required=True)
    s.add_argument("--batch", type=int, default=1)
    s.add_argument("--dtype", choices=DTYPES, default="fp8")
    s.add_argument("--sclk-ghz", type=float)
    s.add_argument("--mfma-cycles", type=int)
    s.set_defaults(fn=cmd_perf)

    s = sub.add_parser("tile")
    s.add_argument("--bm", type=int, required=True)
    s.add_argument("--bn", type=int, required=True)
    s.add_argument("--bk", type=int, required=True, help="elements (fp4: fp4 elements)")
    s.add_argument("--dtype", choices=DTYPES, default="fp8")
    s.add_argument("--tm", type=int, default=2)
    s.add_argument("--tn", type=int, default=2)
    s.add_argument("--mfma-cycles", type=int)
    s.set_defaults(fn=cmd_tile)

    s = sub.add_parser("shape")
    for n in ("m", "n", "k"):
        s.add_argument(f"--{n}", type=int, required=True)
    s.add_argument("--dtype", choices=DTYPES, default="fp8")
    s.add_argument("--out-bytes", type=float, default=2.0)
    s.add_argument("--sclk-ghz", type=float)
    s.add_argument("--mfma-cycles", type=int)
    s.set_defaults(fn=cmd_shape)

    s = sub.add_parser("fit")
    s.add_argument("--bm", type=int, required=True)
    s.add_argument("--bn", type=int, required=True)
    s.add_argument("--bk", type=int, required=True)
    s.add_argument("--dtype", choices=DTYPES, default="fp8")
    s.add_argument("--tm", type=int, default=2)
    s.add_argument("--tn", type=int, default=2)
    s.add_argument("--mfma-cycles", type=int)
    s.add_argument("--shape", action="append", required=True, help="M,N,K,us (give twice, different K)")
    s.set_defaults(fn=cmd_fit)

    s = sub.add_parser("bank")
    s.add_argument("--expr", required=True, help="LDS byte address of lane l, a Python expression in l")
    s.add_argument("--width", type=int, default=16, help="bytes read per lane")
    s.add_argument("--group", type=int, default=8, help="lanes served together")
    s.add_argument("--banks", type=int, default=32, help="4-byte banks")
    s.set_defaults(fn=cmd_bank)

    a = p.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
