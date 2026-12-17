# Pi host and gfx1250 methods — trial, not admitted

Baseline: `bb919a2625140b34497c526cd2f862ddbe7b9fc6`. The request is to use Pi and carry the MI355X→MI455X architecture and MI300 bandwidth reviews into optimization. On that revision `query.py --arch gfx1250 --page 01` exits 2, `mi355-gemm-optimization` models Wave64/MFMA, and the Claude procedure needs an Agent tool and hooks absent in stock Pi. A direct port could silently give a gfx950 skill receipt in a gfx1250 session.

Change: add opt-in Pi project resources, separate `mi455-gemm-optimization` and `mi455-profiling` sources, arch-scoped wiki results and receipts, and a serial Pi host for the existing portable ledger. The Pi host retains two distinct models and per-round notes; no simulated workers, Claude hooks, global install, hardware manipulation, private captures or DSH changes. This supersedes the old *only mi355* description of this checkout, not its gfx950 model or past measurements. The added methods are not the internal `mi450-*` collectors.

Preselected evaluation:

- Reproduce the missing query; require a gfx1250 TDM symptom to reach an ISA-backed page, and reject foreign page/skill receipts. Keep the default 247-page mi355 validation and `LDS bandwidth --json` result unchanged (stdout SHA-256 `37e383c6cce41117d73180a2867a5cc17b531a049e9337044ae71625e0f29da3`).
- Re-derive the 240 VGPR / 27 KiB example, check all lanes of dense fragments, packing, scaling, invalid dimensions, and distinguish absent events from zero. Reject a gfx950 object and check a known gfx1250 assembly/object offline.
- Discover the skills in real Pi without a prompt. Exercise bootstrap, an update, verifier separation, notes binding and rejection paths with synthetic CPU fixtures. Re-run the original wiki, portable, Claude and DSH suites (9/13/3/246).
- Deferred: independent review against the cited ISA, live two-model run and isolated device capture with correctness, baseline and timing protocol approved separately. No benchmark or agent improvement is claimed. Publication is a separate owner decision.

## Local evaluation (2026-12-15)

- Both catalogs validate: 55 gfx1250 and 247 gfx950 sections, no unresolved references. The default query digest is unchanged. The tensor wait symptom resolves to `gemm1250:04-pipeline#3`.
- [Reproduction commands](../../docs/pi-flow.md#5-可重复的无-gpu-检查): wiki 11, gfx1250 tools 10, Pi 6, portable ledger 13, Claude 3, DSH 246 passed. The driver tests use a CLI double and synthetic records, not GPU timings.
- Pi 1.10.0 discovered six project skills in both directories. An additional loopback smoke test with scripted responses exercised real `pi --print` shell tool calls for both role receipts; no remote inference. Offline checks also exercised existing gfx1250 LLVM assembly and an ELF, rejected gfx950 assembly and detected nonzero spill metadata. No raw artifacts are bundled.
- Status remains trial, pending independent review and authorized on-device evaluation.
