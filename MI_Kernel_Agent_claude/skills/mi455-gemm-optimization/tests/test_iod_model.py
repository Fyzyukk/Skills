"""Offline checks against the MI450 example; not evidence of physical placement."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import iod_model as model


class IODModel(unittest.TestCase):
    def test_rotation_coverage(self):
        for phi in range(8):
            for count in (1, 3, 5, 6, 8, 10, 63, 64, 65, 66, 257, 512):
                seen = []
                for c in range(64):
                    for u in range(model.first_u(c, phi), count, 64):
                        self.assertEqual(u % 2, ((c + phi) % 8) // 4)
                        seen.append(u)
                self.assertEqual(sorted(seen), list(range(count)))

    def test_addresses_and_odd_padding(self):
        for count, steps in ((1, 2), (5, 64), (6, 64), (65, 4)):
            slots = set()
            for nt in range(4 * count):
                for half in range(2):
                    for kt in range(steps):
                        off = model.b_offset(nt, half, kt, steps)
                        self.assertEqual(off % 16384, 0)
                        self.assertNotIn(off, slots)
                        slots.add(off)
                        for addr in (off, off + 16383):
                            side = ((addr >> 14) ^ (addr >> 17) ^ (addr >> 20) ^ (addr >> 23) ^ (addr >> 26)) & 1
                            self.assertEqual(side, (nt // 4) % 2)
                            self.assertEqual(model.home(addr), side)
            limit = ((count + 1) // 2) * 16 * steps
            self.assertLess(max(slots), limit * 16384)
            self.assertEqual(limit - len(slots), (count % 2) * 8 * steps)
            self.assertTrue(all(model.home(i * 16384) == 1 for i in range(limit) if i * 16384 not in slots))

    def test_trace_examples(self):
        d = model.trace(12288, 8192, 1, 0, 0, 1, 0)
        self.assertEqual((d['cluster_before'], d['cluster_after'], d['nt']), (1, 4, 4))
        self.assertEqual(d['output_columns_inclusive'], [2048, 2559])
        self.assertEqual(d['modeled_remote_bytes'], dict(ordinary=8192, placed=16384, placed_and_remapped=0))
        for kt, offsets_kib in ((1, [32, 48]), (2, [144, 128])):
            self.assertEqual([model.b_offset(nt, 0, kt, 64) // 1024 for nt in (0, 4)], offsets_kib)

    def test_above_4gib(self):
        d = model.trace(1048576, 16384, 511, 3, 1, 127, 7)
        self.assertGreater(d['b_offset_bytes'], 1 << 32)
        self.assertEqual(d['b_offset_bytes'] + 16384, 1 << 33)
        self.assertEqual(d['persistent_pass'], 7)
        self.assertEqual(d['modeled_remote_bytes']['placed_and_remapped'], 0)

    def test_reject_bad_inputs(self):
        valid = dict(n=12288, k=8192, u=1, rank=0, half=0, kt=1, phi=0)
        for key, val in [('n', 0), ('n', 2049), ('k', 128), ('k', 768), ('u', 6), ('u', -1),
                         ('rank', 4), ('half', 2), ('kt', 64), ('phi', 8), ('n', 1 << 62)]:
            with self.subTest(key=key, val=val), self.assertRaises(ValueError):
                model.trace(**{**valid, key: val})


if __name__ == '__main__':
    unittest.main()
