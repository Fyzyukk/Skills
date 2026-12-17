#!/usr/bin/env python3
"""Trace one FP4 B half-tile in the conditional MI450 model (references/11-iod-aware.md).

One M tile, BN=512, BK=128, 64 clusters of 1x4 WGs, no split-K. CPU only.
No HIP, allocation, scale ABI, hardware locality check or performance estimate.
"""
import argparse
import json


BLOCK = 16 * 1024
CLUSTERS = 64


def home(offset):
    """Only under the figure's physical continuity, alignment and partition assumptions."""
    return sum((offset >> bit) & 1 for bit in (14, 17, 20, 23, 26)) % 2


def first_u(c, phi):
    x = (c + phi) & 7
    return (c & ~7) | ((x & 3) << 1) | (x >> 2)


def b_offset(nt, half, kt, steps):
    """Byte offset for a valid logical half-block. The executing WG is not an input."""
    lu = (nt // 8) * 4 + nt % 4
    q = lu * (2 * steps) + 4 * (kt // 2) + 2 * half + kt % 2
    side = ((nt >> 2) ^ (q >> 2) ^ (q >> 5) ^ (q >> 8) ^ (q >> 11)) & 1
    return (2 * q + side) * BLOCK


def trace(n, k, u, rank, half, kt, phi):
    if n <= 0 or n % 2048 or k < 256 or k & (k - 1):
        raise ValueError('need N a positive multiple of 2048 and K a power of two >= 256')
    if not (0 <= u < n // 2048 and 0 <= kt < k // 128):
        raise ValueError('need 0 <= u < N/2048 and 0 <= kt < K/128')
    if not (0 <= rank < 4 and 0 <= half < 2 and 0 <= phi < 8):
        raise ValueError('need rank 0..3, half 0..1 and phi 0..7')
    padded_n = ((n + 4095) // 4096) * 4096
    capacity = max(128 << 20, padded_n * k // 2)
    if capacity >= 1 << 64:
        raise ValueError('B view size exceeds uint64')

    nt = 4 * u + rank
    off = b_offset(nt, half, kt, k // 128)
    starts = [first_u(c, phi) for c in range(CLUSTERS)]
    # Hold the logical output fixed, find its producer before and after remapping.
    original = u % CLUSTERS
    remapped = starts.index(original)
    aid_before = ((original + phi) & 7) >> 2
    aid_after = ((remapped + phi) & 7) >> 2
    groups = [home((32 * nt + 16 * half + g) * (8 * k) + 1024 * kt) for g in range(16)]
    return {
        'scope': 'MI450 SPX/NPS1 figure model, aligned contiguous physical bases; FP4 B only, not measured',
        'n': n, 'k': k, 'u': u, 'rank': rank, 'half': half, 'kt': kt, 'phi': phi,
        'nt': nt, 'output_columns_inclusive': [512 * nt, 512 * (nt + 1) - 1],
        'min_b_view_bytes': capacity, 'b_offset_bytes': off, 'home': home(off),
        'cluster_before': original, 'cluster_after': remapped, 'persistent_pass': u // CLUSTERS,
        'modeled_remote_bytes': {
            'ordinary': 1024 * sum(h != aid_before for h in groups),
            'placed': BLOCK if home(off) != aid_before else 0,
            'placed_and_remapped': BLOCK if home(off) != aid_after else 0,
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('n', 'k', 'u', 'rank', 'half', 'kt', 'phi'):
        parser.add_argument('--' + arg, type=int, required=True)
    parser.add_argument('--json', action='store_true')
    args = vars(parser.parse_args())
    as_json = args.pop('json')
    try:
        result = trace(**args)
    except ValueError as exc:
        parser.error(str(exc))
    if as_json:
        print(json.dumps(result, indent=2))
    else:
        for key, value in result.items():
            print(f'{key:28} {value}')


if __name__ == '__main__':
    main()
