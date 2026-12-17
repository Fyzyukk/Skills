#!/usr/bin/env python3
"""Offline gfx1250 dense GEMM models, not measurements. See references/02-budget.md and 03-wmma-layout.md."""
import argparse
import json
import math

WAVE = 32
SIMDS = 4
SLOTS = 16
LDS = 320 * 1024
# bits, default instruction K, contiguous K values per lane segment, rounded P5 dense TFLOP/s
FORMATS = {
    "fp16": (16, 32, 8, 5000), "bf16": (16, 32, 8, 5000),
    "fp8": (8, 128, 8, 20100), "mxfp8": (8, 128, 16, 20100),
    "mxfp6": (6, 128, 32, 20100), "mxfp4": (4, 128, 32, 40300),
}


def ceildiv(n, d):
    return (n + d - 1) // d


def positive(text):
    n = int(text)
    if n <= 0:
        raise argparse.ArgumentTypeError("expected a positive integer")
    return n


def nonnegative(text):
    n = int(text)
    if n < 0:
        raise argparse.ArgumentTypeError("expected a non-negative integer")
    return n


def rate(text):
    n = float(text)
    if not math.isfinite(n) or n <= 0:
        raise argparse.ArgumentTypeError("expected a finite value > 0")
    return n


def payload(dtype, m, n, k, group):
    """Per-row byte packing; each operand has its own K-scale vector for every M/N row."""
    row = ceildiv(k * FORMATS[dtype][0], 8)
    if dtype.startswith("mx"):
        group = group or 32
    elif group is not None:
        raise ValueError("--scale-group is only for MX formats")
    return {"a_bytes": m * row, "b_bytes": n * row, "scale_group": group,
            "scale_bytes": (m + n) * ceildiv(k, group) if group else 0}


def shape(a):
    p = payload(a.dtype, a.m, a.n, a.k, a.scale_group)
    output = a.m * a.n * a.out_bytes * (1 + a.read_c)
    ideal = p["a_bytes"] + p["b_bytes"] + p["scale_bytes"] + output
    flops = 2 * a.m * a.n * a.k
    ai = flops / (a.hbm_bytes or ideal)
    peak, bw = a.peak_tflops, a.hbm_tbs
    if a.sku:
        if peak or bw:
            raise ValueError("use either --sku mi455x or a pair of explicit peaks, not both")
        peak, bw = FORMATS[a.dtype][3], 23.3
    if (peak is None) != (bw is None):
        raise ValueError("provide both --peak-tflops and --hbm-tbs for the same partition")
    roof = min(peak, ai * bw) if peak else None
    tf = flops / (a.us * 1e6) if a.us else None
    return {**p, "output_io_bytes": output, "single_pass_bytes": ideal, "flop": flops,
            "traffic_basis": "user_hbm_bytes" if a.hbm_bytes else "single_pass_model",
            "hbm_bytes": a.hbm_bytes, "flop_per_byte": ai, "sku": a.sku,
            "peak_tflops": peak, "hbm_tbs": bw, "ridge_flop_per_byte": peak / bw if peak else None,
            "roof_tflops": roof, "lower_roof": ("HBM" if ai * bw < peak else "compute") if peak else None,
            "timed_tflops": tf, "fraction_of_peak": tf / peak if tf and peak else None}


def resident(threads, vgpr, lds_bytes):
    if not 1 <= threads <= 1024:
        raise ValueError("threads per WG must be 1..1024")
    if vgpr is not None and not 1 <= vgpr <= 1024:
        raise ValueError("VGPR per lane must be 1..1024")
    w = ceildiv(threads, WAVE)
    r = ceildiv(vgpr, 16) * 16 if vgpr else None
    lds = ceildiv(lds_bytes, 2048) * 2048
    by_simd = min(SLOTS, 1024 // r) if r else None
    limits = {"wave_slots": SIMDS * SLOTS // w, "multiwave_groups": 32 if w > 1 else None,
              "vgpr": SIMDS * by_simd // w if r else None, "lds": LDS // lds if lds else None}
    groups = min(v for v in limits.values() if v is not None)
    return {"threads_per_wg": threads, "waves_per_wg": w, "vgpr_alloc_per_lane": r,
            "waves_per_simd_by_vgpr_and_slots": by_simd, "lds_alloc_bytes": lds,
            "wg_limits": limits, "wg_per_wgp_upper": groups, "waves_per_wgp_upper": groups * w,
            "limiting_resources": [k for k, v in limits.items() if v == groups],
            "scope": "static upper bound; excludes placement, named barriers and runtime limits" +
                     ("; VGPR unknown" if r is None else "")}


def instruction(a):
    wk = a.wmma_k or FORMATS[a.dtype][1]
    if a.wmma_m == 32 and a.dtype != "mxfp4":
        raise ValueError("32x16x128 is the pure MXFP4 path")
    if wk != FORMATS[a.dtype][1] and not (a.dtype == "fp8" and wk == 64):
        raise ValueError("unsupported instruction K for this dtype")
    return a.wmma_m, 16, wk


def tile(a):
    wm, wn, wk = instruction(a)
    if a.bm % (a.tm * wm) or a.bn % (a.tn * wn) or a.bk % wk:
        raise ValueError("BM/(TM*WM), BN/(TN*WN), BK/WK must all be integral")
    p = payload(a.dtype, a.bm, a.bn, a.bk, a.scale_group)
    if a.scale_in_lds and not p["scale_bytes"]:
        raise ValueError("--scale-in-lds requires MX inputs")
    data = p["a_bytes"] + p["b_bytes"]
    stage = data + (p["scale_bytes"] if a.scale_in_lds else 0) + (a.bm + a.bn) * a.pad_bytes
    lds = stage * a.stages + a.extra_lds
    compute = a.tm * a.tn
    threads = (compute + a.producer_waves) * WAVE
    acc = a.bm * a.bn // (compute * WAVE)
    if a.vgpr and a.vgpr < acc:
        raise ValueError("VGPR below full live FP32 accumulator count; use resident for segmented tiles")
    bounds = resident(threads, a.vgpr, lds)
    return {**p, "wmma_mnk": [wm, wn, wk], "compute_waves": compute, "producer_waves": a.producer_waves,
            "wmma_per_compute_wave_per_k_tile": (a.bm // (a.tm * wm)) * (a.bn // (a.tn * wn)) * (a.bk // wk),
            "fp32_acc_per_compute_lane": acc, "input_bytes_per_k_tile": data + p["scale_bytes"],
            "lds_payload_read_bytes_per_k_tile": p["a_bytes"] * a.tn + p["b_bytes"] * a.tm,
            "stage_bytes": stage, "stages": a.stages, "lds_requested_bytes": lds, **bounds}


def lane(a):
    if a.lane >= WAVE:
        raise ValueError("lane must be 0..31")
    wm, _, wk = instruction(a)
    bits, _, span, _ = FORMATS[a.dtype]
    g, r = divmod(a.lane, 16)
    starts = range(g * span, wk, 2 * span)
    rows = [b + 8 * g + i for b in range(0, wm, 16) for i in range(8)]
    return {"lane": a.lane, "wmma_mnk": [wm, 16, wk], "a_rows": list(range(r, wm, 16)), "b_col": r,
            "ab_k_ranges_inclusive": [[x, x + span - 1] for x in starts],
            "a_data_vgpr": wm * wk * bits // (WAVE * 32), "b_data_vgpr": 16 * wk * bits // (WAVE * 32),
            "cd_fp32_rows": rows, "cd_col": r, "scope": "standard non-swapped dense data; no scale VGPRs"}


def bank(a):
    if a.addresses is not None:
        addresses = [int(x, 0) for x in a.addresses.split(",")]
    else:
        addresses = [i * a.stride_bytes for i in range(WAVE)]
    if len(addresses) != WAVE or any(x < 0 or x % 4 for x in addresses):
        raise ValueError("need 32 non-negative DWORD-aligned byte addresses")
    groups = []
    for i in range(0, WAVE, a.group):
        words = {}
        for base in addresses[i:i+a.group]:
            for offset in range(0, a.width, 4):
                addr = base + offset
                words.setdefault((addr // 4) % 64, set()).add(addr)
        groups.append({"first_lane": i, "banks_used": len(words),
                       "most_distinct_words_in_one_bank": max(map(len, words.values())),
                       "repeated_words": a.group * (a.width // 4) - sum(map(len, words.values()))})
    return {"scope": "linear 64 x 4 B model, hypothetical service groups; not a conflict or latency measurement",
            "lanes_per_group": a.group, "groups": groups}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    parsers = {name: sub.add_parser(name) for name in ("shape", "tile", "resident", "lane", "bank")}
    for name, p in parsers.items():
        p.add_argument("--json", action="store_true")
        if name in ("tile", "shape", "lane"):
            p.add_argument("--dtype", choices=FORMATS, required=True)
        if name in ("tile", "lane"):
            p.add_argument("--wmma-m", type=int, choices=(16, 32), default=16)
            p.add_argument("--wmma-k", type=int, choices=(32, 64, 128))
        if name in ("tile", "shape"):
            p.add_argument("--scale-group", type=int, choices=(16, 32), help="MX only; default 32")
            for dim in ("m", "n", "k"):
                p.add_argument(("--b" if name == "tile" else "--") + dim, type=positive, required=True)
    p = parsers["shape"]
    p.add_argument("--out-bytes", type=positive, default=2)
    p.add_argument("--read-c", action="store_true", help="include one C read at the output precision")
    p.add_argument("--sku", choices=("mi455x",), help="opt in to the full-board product-page peaks")
    p.add_argument("--peak-tflops", type=rate)
    p.add_argument("--hbm-tbs", type=rate)
    p.add_argument("--hbm-bytes", type=positive, help="calibrated bytes for this dispatch")
    p.add_argument("--us", type=rate, help="unprofiled latency in microseconds")
    p = parsers["tile"]
    for flag in ("--tm", "--tn", "--stages"):
        p.add_argument(flag, type=positive, required=True)
    p.add_argument("--vgpr", type=positive, help="compiled VGPR per lane, not an accumulator estimate")
    p.add_argument("--producer-waves", type=nonnegative, default=0)
    p.add_argument("--extra-lds", type=nonnegative, default=0, help="extra bytes per WG, not per stage")
    p.add_argument("--pad-bytes", type=nonnegative, default=0, help="pad after each A and B row in bytes")
    p.add_argument("--scale-in-lds", action="store_true")
    p = parsers["resident"]
    p.add_argument("--threads", type=positive, required=True)
    p.add_argument("--vgpr", type=positive, required=True)
    p.add_argument("--lds-bytes", type=nonnegative, required=True, help="fixed plus dynamic per WG")
    parsers["lane"].add_argument("--lane", type=nonnegative, required=True)
    p = parsers["bank"]
    inp = p.add_mutually_exclusive_group(required=True)
    inp.add_argument("--stride-bytes", type=nonnegative)
    inp.add_argument("--addresses", help="32 comma-separated byte addresses, decimal or 0x hex")
    p.add_argument("--width", type=int, required=True, choices=(4, 8, 12, 16))
    p.add_argument("--group", type=int, required=True, choices=(1, 2, 4, 8, 16, 32))
    a = parser.parse_args()
    try:
        result = {"shape": shape, "tile": tile, "resident": lambda x: resident(x.threads, x.vgpr, x.lds_bytes),
                  "lane": lane, "bank": bank}[a.command](a)
    except (ValueError, OverflowError) as e:
        parser.error(str(e))
    res = {"arch": "gfx1250", "model": a.command, **({"dtype": a.dtype} if hasattr(a, "dtype") else {}), **result}
    errors = []
    if res.get("wg_per_wgp_upper") == 0:
        errors.append("no WG fits the modeled limits")
    if res.get("fp32_acc_per_compute_lane", 0) > 1024:
        errors.append("full live FP32 accumulators exceed 1024 VGPRs per lane")
    if errors:
        res["errors"] = errors
    if a.json:
        print(json.dumps(res, indent=2, allow_nan=False))
    else:
        for key, value in res.items():
            print(f"{key:38} {value if value is not None else 'n/a'}")
    return int(bool(errors))


if __name__ == "__main__":
    raise SystemExit(main())
