"""CPU-only tests for scripts/query.py. Run: python3 skills/kernel-wiki/tests/test_query.py -v"""
import json, os, subprocess, sys, unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def q(*args):
    r = subprocess.run([sys.executable, "-I", "scripts/query.py", *args], cwd=ROOT, capture_output=True, text=True)
    return r.returncode, (json.loads(r.stdout) if r.stdout.strip().startswith("{") else r.stdout)


class T(unittest.TestCase):
    def test_validate_clean(s):
        rc, d = q("--validate")
        s.assertEqual((rc, d["errors"], d["unresolved_references"]), (0, [], []), d)
        s.assertGreater(d["pages"], 100)

    def test_ledger_call_shape(s):
        """Exactly what loop_cli.py runs; the ledger refuses rc != 0, short output, [] and {}."""
        rc, d = q("LDS bandwidth", "--arch", "mi355", "--json")
        s.assertEqual(rc, 0); s.assertEqual(d["arch"], "mi355")
        top = d["results"][0]
        s.assertEqual(top["id"], "gemm:01-hardware-model#2")
        s.assertIn("256 B/cycle/CU", top["text"])
        for k in ("id", "title", "path", "lines", "confidence", "score", "text"): s.assertIn(k, top)
        s.assertTrue(os.path.isfile(os.path.join(ROOT, "..", top["path"])))

    def test_english_query_reaches_chinese_page(s):
        rc, d = q("stop condition", "--json")
        s.assertEqual(d["results"][0]["id"], "gemm:09-optimization-loop#7")

    def test_arch_alias_and_cross_arch_refusal(s):
        s.assertEqual(q("LDS", "--arch", "gfx950", "--json")[1]["arch"], "mi355")
        rc, d = q("LDS", "--arch", "mi400", "--json")
        s.assertEqual(rc, 2); s.assertFalse(d["ok"]); s.assertIn("Cross-arch", d["error"])

    def test_gfx1250_arch_and_tables(s):
        for alias in ("mi455", "MI455X", "mi450", "mi450x", "gfx1250", "CDNA5"):
            rc, d = q("--arch", alias, "--validate")
            s.assertEqual((rc, d["arch"], d["errors"], d["unresolved_references"]), (0, "mi455", [], []))
            s.assertGreaterEqual(d["pages"], 50)
        rc, d = q("--arch", "gfx1250", "symptom: TDM 后 s_wait_tensorcnt 等待大", "--json")
        s.assertEqual(rc, 0)
        s.assertEqual(d["results"][0]["see"], ["gemm1250:04-pipeline#3"])
        s.assertIn("本 wave", d["pages"][0]["text"])
        rc, d = q("--arch", "gfx1250", "page:profiling1250:counters#1", "--json")
        s.assertEqual(rc, 0)
        s.assertIn("SQ_INST_CYCLES_VALU_WMMA", d["results"][0]["text"])
        s.assertIn("候选", d["results"][0]["confidence"]["caveats"])

    def test_dense_and_iod_reading_routes(s):
        for text, chapter in [('普通 OPUS GEMM', '09-opus-dense-gemm'), ('dense GEMM', '09-opus-dense-gemm'),
                              ('Grouped GEMM', '06-opus-grouped'), ('persistent', '10-cluster-persistent'),
                              ('IOD-aware', '11-iod-aware'), ('remote requests', '12-iod-validation')]:
            with s.subTest(text=text):
                rc, d = q('--arch', 'gfx1250', text, '--top', '1', '--json')
                s.assertEqual(rc, 0)
                s.assertTrue(d['results'][0]['id'].startswith('gemm1250:' + chapter + '#'), d)
                s.assertEqual(q('--arch', 'gfx950', '--page', 'gemm1250:' + chapter, '--json')[0], 1)

    def test_dense_and_iod_symptom_refs(s):
        for symptom, ref in [('普通 OPUS GEMM 预排后 B 读错列', '09-opus-dense-gemm#4'),
                             ('Cluster 组播流量不降', '10-cluster-persistent#2'),
                             ('Persistent 第二轮漏块', '10-cluster-persistent#3'),
                             ('Persistent 尾轮很空', '10-cluster-persistent#7'),
                             ('Split-K 归约后结果错误', '10-cluster-persistent#8'),
                             ('IOD remap 尾部漏列', '11-iod-aware#3'),
                             ('IOD pack 后 B-scale 字节错位', '11-iod-aware#4'),
                             ('IOD 远端请求占比不降', '12-iod-validation#3'),
                             ('IOD 远端减少但延迟不降', '12-iod-validation#4')]:
            with s.subTest(symptom=symptom):
                rc, d = q('--arch', 'mi450', '--symptom', symptom, '--top', '1', '--json')
                s.assertEqual(rc, 0)
                s.assertEqual(d['pages'][0]['id'], 'gemm1250:' + ref)

    def test_no_cross_arch_pages_or_synonyms(s):
        for arch, page in [("gfx950", "gemm1250:01-hardware-model"), ("gfx1250", "gemm:01-hardware-model")]:
            s.assertEqual(q("--arch", arch, "--page", page, "--json")[0], 1)
        s.assertEqual(q("--arch", "gfx950", "TDM", "--json")[0], 1)
        s.assertEqual(q("--arch", "gfx1250", "TDM", "--json")[1]["results"][0]["id"], "gemm1250:04-pipeline#1")
        s.assertEqual(q("--arch", "gfx1251", "--list")[0], 2)

    def test_nothing_found_is_an_error_not_an_empty_answer(s):
        rc, d = q("zzqqxxnotaword", "--json")
        s.assertEqual(rc, 1); s.assertFalse(d["ok"])

    def test_page_forms(s):
        ids = lambda *a: [r["id"] for r in q(*a, "--json")[1]["results"]]
        want = ["gemm:04-pipeline-scheduling#3.3"]
        s.assertEqual(ids("page: 04 §3.3"), want)
        s.assertEqual(ids("page:04#3.3"), want)
        s.assertEqual(ids("--page", "gemm:04-pipeline-scheduling#3.3"), want)
        s.assertEqual(len(ids("page:04#3")), 6)                       # a parent section brings 3.1 .. 3.5 with it
        rc, d = q("--page", "05", "--json")
        s.assertEqual(d["results"][0]["id"], "gemm:05-lds-bank-conflict#0"); s.assertGreater(len(d["sections"]), 5)
        s.assertEqual(q("page:99#1", "--json")[0], 1)

    def test_symptom_lookup_resolves_references(s):
        rc, d = q("symptom: ds_read_b128 普遍慢", "--json")
        s.assertEqual(rc, 0)
        s.assertIn("bank conflict", d["results"][0]["cause"])
        s.assertIn("gemm:05-lds-bank-conflict#0", d["results"][0]["see"])
        s.assertTrue(d["pages"])
        rc, d = q("--symptom", "barrier 前没等 LDS", "--json")
        s.assertIn("gemm:04-pipeline-scheduling#7", [x for r in d["results"] for x in r["see"]])

    def test_caveats_surface(s):
        rc, d = q("page:05#2.1", "--json")
        s.assertIn("推断", d["results"][0]["confidence"]["caveats"])

    def test_fenced_hash_lines_are_not_headings(s):
        rc, out = q("--list")
        s.assertNotIn("默认只 trace", out)


if __name__ == "__main__":
    unittest.main()
