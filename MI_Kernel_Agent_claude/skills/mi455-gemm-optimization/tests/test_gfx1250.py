"""CPU regressions for the gfx1250 tools. Fixtures below are synthetic, never GPU evidence."""
from collections import Counter
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
PMC = SCRIPTS.parents[1] / "mi455-profiling/scripts/pmc_plan.py"
sys.path.insert(0, str(SCRIPTS))
import gemm_roofline as model


class TestTools(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.data = Path(tmp.name) / "input"

    def cli(self, script, *args, rc=0):
        p = subprocess.run([sys.executable, "-I", "-B", SCRIPTS / script, *args, "--json"],
                           text=True, capture_output=True, timeout=10)
        self.assertEqual(p.returncode, rc, p.stdout + p.stderr)
        self.assertNotIn("Traceback", p.stderr)
        return json.loads(p.stdout) if rc != 2 else p.stderr

    def budget(self, spec, rc=0):
        return self.cli("gemm_roofline.py", *spec.split(), rc=rc)

    def test_work_group_upper_bounds(self):
        r = self.budget("resident --threads 256 --vgpr 240 --lds-bytes 27648")
        self.assertEqual((r["waves_per_wg"], r["waves_per_simd_by_vgpr_and_slots"]), (8, 4))
        self.assertEqual((r["lds_alloc_bytes"], r["wg_limits"]["lds"]), (28 * 1024, 11))
        self.assertEqual((r["wg_per_wgp_upper"], r["waves_per_wgp_upper"]), (2, 16))
        self.assertEqual(model.resident(256, 160, 27648)["wg_per_wgp_upper"], 3)
        self.assertEqual(model.resident(256, 161, 27648)["wg_per_wgp_upper"], 2)
        self.assertEqual(model.resident(32, 1, 0)["wg_per_wgp_upper"], 64)
        self.assertEqual(model.resident(33, 1, 0)["wg_per_wgp_upper"], 32)
        self.assertEqual(model.resident(256, 1024, 0)["wg_per_wgp_upper"], 0)
        self.budget("resident --threads 1025 --vgpr 240 --lds-bytes 0", rc=2)
        self.budget("resident --threads 128 --vgpr 0 --lds-bytes 0", rc=2)
        self.budget("resident --threads 128 --vgpr 128 --lds-bytes 327681", rc=1)

    def test_tile_vs_producer_and_padding(self):
        spec = "tile --dtype bf16 --bm 128 --bn 128 --bk 64 --tm 2 --tn 4 --stages 2"
        t = self.budget(spec)
        self.assertEqual(t["threads_per_wg"], 256)
        self.assertEqual(t["wmma_per_compute_wave_per_k_tile"], 16)
        self.assertEqual(t["fp32_acc_per_compute_lane"], 64)
        self.assertEqual(t["stage_bytes"], 32768)
        self.assertEqual(t["lds_payload_read_bytes_per_k_tile"], 98304)
        self.assertIsNone(t["wg_limits"]["vgpr"])
        p = self.budget(spec + " --producer-waves 1 --pad-bytes 16 --extra-lds 8 --vgpr 240")
        self.assertEqual((p["threads_per_wg"], p["fp32_acc_per_compute_lane"]), (288, 64))
        self.assertEqual(p["lds_alloc_bytes"], 74 * 1024)
        self.assertEqual(p["wg_per_wgp_upper"], 1)
        self.budget(spec + " --vgpr 63", rc=2)
        self.budget(spec.replace("--bk 64", "--bk 63"), rc=2)
        self.budget(spec.replace("--stages 2", "--stages 11"), rc=1)

    def test_scale_packing_and_traffic_basis(self):
        spec = "shape --dtype mxfp4 --m 1 --n 2 --k 33 --read-c --us 1"
        shape = self.budget(spec)
        self.assertEqual((shape["a_bytes"], shape["b_bytes"], shape["scale_bytes"]), (17, 34, 6))
        self.assertEqual(shape["single_pass_bytes"], 65)
        self.assertIsNone(shape["lower_roof"])
        self.assertAlmostEqual(shape["timed_tflops"], 132 / 1e6)
        shape = self.budget(spec + " --scale-group 16 --hbm-bytes 132 --sku mi455x")
        self.assertEqual(shape["scale_bytes"], 9)
        self.assertEqual((shape["flop_per_byte"], shape["roof_tflops"]), (1, 23.3))
        self.assertAlmostEqual(self.budget("shape --dtype fp8 --m 1 --n 2 --k 33 --sku mi455x")["ridge_flop_per_byte"], 20100 / 23.3)
        self.assertEqual(model.payload("mxfp6", 2, 3, 5, 16)["a_bytes"], 8)
        self.budget(spec + " --peak-tflops 123", rc=2)
        self.budget(spec.replace("--us 1", "--us NaN"), rc=2)
        self.budget(spec.replace("mxfp4", "bf16") + " --scale-group 16", rc=2)
        tile = self.budget("tile --dtype mxfp4 --wmma-m 32 --bm 32 --bn 16 --bk 128 --tm 1 --tn 1 --stages 1 --scale-in-lds")
        self.assertEqual((tile["scale_bytes"], tile["stage_bytes"]), (192, 3264))

    def test_lane_19_and_fp8_vs_mx(self):
        d = self.budget("lane --dtype bf16 --lane 19")
        self.assertEqual(d["ab_k_ranges_inclusive"], [[8, 15], [24, 31]])
        self.assertEqual((d["cd_col"], d["cd_fp32_rows"]), (3, list(range(8, 16))))
        self.assertEqual(self.budget("lane --dtype fp8 --lane 19")["ab_k_ranges_inclusive"][0], [8, 15])
        self.assertEqual(self.budget("lane --dtype mxfp8 --lane 19")["ab_k_ranges_inclusive"][0], [16, 31])
        self.budget("lane --dtype fp8 --lane 32", rc=2)
        self.budget("lane --dtype fp8 --lane 0 --wmma-m 32", rc=2)
        self.budget("lane --dtype mxfp8 --lane 0 --wmma-k 64", rc=2)

    def test_complete_dense_fragments(self):
        cases = [(d, 16, vals[1]) for d, vals in model.FORMATS.items()] + [("fp8", 16, 64), ("mxfp4", 32, 128)]
        for dtype, m, k in cases:
            with self.subTest(dtype=dtype, m=m, k=k):
                a, b, d = Counter(), Counter(), Counter()
                for i in range(32):
                    frag = model.lane(SimpleNamespace(dtype=dtype, wmma_m=m, wmma_k=k, lane=i))
                    for start, end in frag["ab_k_ranges_inclusive"]:
                        for j in range(start, end + 1):
                            for r in frag["a_rows"]:
                                a[r, j] += 1
                            b[j, frag["b_col"]] += 1
                    for r in frag["cd_fp32_rows"]:
                        d[r, frag["cd_col"]] += 1
                for matrix, rows, cols in [(a, m, k), (b, k, 16), (d, m, 16)]:
                    self.assertEqual(matrix, Counter((r, c) for r in range(rows) for c in range(cols)))

    def test_bank_counts_distinct_addresses(self):
        spec = "bank --group 8 --width 16 --stride-bytes "
        self.assertEqual(self.budget(spec + "128")["groups"][0]["most_distinct_words_in_one_bank"], 4)
        self.assertEqual(self.budget(spec + "144")["groups"][0]["most_distinct_words_in_one_bank"], 1)
        self.assertEqual(self.budget(spec + "0")["groups"][0]["repeated_words"], 28)
        self.budget("bank --group 8 --width 16 --addresses 0,4", rc=2)

    def test_assembly_metadata_and_symbol_selection(self):
        text = '''.amdgcn_target "amdgcn-amd-amdhsa--gfx1250"
.type main,@function
main:
  tensor_load_to_lds s[8:11], s[0:7]
  s_wait_tensorcnt 0
  s_barrier_signal -1
  s_barrier_wait -1
  ds_load_tr16_b128 v[0:3], v4
  s_wait_dscnt 0
  v_wmma_f32_16x16x32_bf16 v[16:23], v[0:7], v[8:15], 0
  s_endpgm
.size main, .Lend-main
.type copy,@function
copy:
  global_load_async_to_lds_b128 v1, v[2:3], off
  s_wait_asynccnt 0
  s_endpgm
.size copy, .Lend-copy
amdhsa.kernels:
  - .args:
      - .name: ptr
    .name: main
    .vgpr_count: 54
    .vgpr_spill_count: 0
    .sgpr_spill_count: 0
    .wavefront_size: 32
...
'''
        self.data.write_text(text)
        args = ["co_inspect.py", self.data, "--symbol", "^main$", "--check-spills", "--require-wmma", "--require-tdm"]
        d = self.cli(*args)["functions"][0]
        self.assertEqual(d["metadata"]["vgpr_count"], 54)
        for op in ("tdm_load", "s_wait_tensorcnt", "s_barrier_signal", "s_barrier_wait", "wmma", "ds_load_tr"):
            self.assertEqual(d["counts"][op], 1)
        self.assertNotIn("async_load", d["counts"])
        self.assertEqual(self.cli("co_inspect.py", self.data)["functions"][1]["counts"]["async_load"], 1)
        self.data.write_text(text.replace(".vgpr_spill_count: 0", ".vgpr_spill_count: 192"))
        self.assertIn("vgpr_spill_count: 192", self.cli(*args, rc=1)["functions"][0]["errors"])
        for bad in (text.replace("gfx1250", "gfx950"), text.replace("size: 32", "size: 64"), text.replace("v_wmma", "v_mfma")):
            self.data.write_text(bad)
            self.cli(*args, rc=2)

    def test_objdump_requires_target_and_spill_evidence(self):
        listing = "0000000000000200 <f>:\n  v_wmma_f32_16x16x32_f16 v[0:7], ... // 000000000200: 01234567\n"
        self.data.write_text(listing)
        self.cli("co_inspect.py", self.data, rc=2)
        self.data.write_text('.amdgcn_target "amdgpu-amd-amdhsa-unknown-gfx1250"\n' + listing)
        d = self.cli("co_inspect.py", self.data, "--check-spills", "--sequence", rc=1)["functions"][0]
        self.assertIsNone(d["metadata"]["vgpr_spill_count"])
        self.assertTrue(d["sequence"][0].startswith("0x000000000200"))

    def test_att_missing_not_zero_and_negative_cases(self):
        text = ("Dispatch_ID,Arch,Instruction,Hitcount,Latency,Stall\n"
                "7,gfx1250,v_wmma_f32_16x16x32_bf16,4,20,0\n"
                "7,gfx1250,s_wait_tensorcnt 0,4,40,16\n"
                "7,gfx1250,ds_load_b128,8,90,\n")
        self.data.write_text(text)
        args = ["att_summary.py", self.data, "--arch", "gfx1250"]
        d = self.cli(*args)
        self.assertEqual(d["by_class"]["wmma"]["stall_per_hit"], 0)
        self.assertIsNone(d["by_class"]["ds_load"]["stall_per_hit"])
        self.assertEqual(d["top_stall"][0]["stall_per_hit"], 4)
        for bad in (text.replace("7,gfx1250,ds", "8,gfx1250,ds"), text.replace("gfx1250", "gfx950"),
                    text.replace(",20,0", ",NaN,0"), text.replace("v_wmma", "v_mfma"), "", "Instruction,Hit,Latency\ns_nop,1,10\n"):
            self.data.write_text(bad)
            self.cli(*args, rc=2)

    def test_catalog_and_values(self):
        text = "GPU : 0\nName : gfx1250\npmc :\nSQ_WAIT_ANY SQ_WAIT_INST_ANY\n"
        self.data.write_text(text)
        values = self.data.with_suffix(".json")
        sample = {"arch": "gfx1250", "device": 0, "dispatch": "demo", "values": {"SQ_WAIT_ANY": 0}}
        values.write_text(json.dumps(sample))
        args = [PMC, self.data, "--values", values, "--group", "wait"]
        d = self.cli(*args)["events"]
        self.assertEqual(d["SQ_WAIT_ANY"], {"status": "collected", "value": 0})
        self.assertEqual(d["SQ_WAIT_INST_ANY"]["status"], "defined_not_collected")
        self.assertEqual(d["SQ_INST_CYCLES_VALU_WMMA"]["status"], "not_listed")
        for invalid in ({"device": 1}, {"arch": "gfx950"}, {"values": {"X": 1}}, {"values": {"SQ_WAIT_ANY": None}}):
            values.write_text(json.dumps({**sample, **invalid}))
            self.cli(*args, rc=2)
        self.data.write_text(text + text)
        self.cli(PMC, self.data, "--group", "wait", rc=2)


if __name__ == "__main__":
    unittest.main()
