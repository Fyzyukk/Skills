# Single-source GEMM skills and gfx1250 OPUS / IOD references — local trial

## Baseline and gap

The pre-change Pi workspace (base `bb919a2`, `Skills-Pi-gfx1250.tar.gz`, SHA-256 `d77934f54b9679b47d6cc94b5d1d5a988f70ee5933372c9b43a0695b4df0d0de`) matches the 244 files/links checked before this change. The top-level MI355 copy differs from the packaged method only in `03-trace-analysis.md`: its barrier citation points to `04` §6, while the rule is in §7. MI455 already uses a relative link. On gfx1250, Wiki pages 09–12 are absent (55 sections); `symptom: IOD 远端请求占比不降` incorrectly surfaces the small-M/short-K row. The owner's MI450 walkthroughs are pinned in `08-sources.md`.

## Proposed change and limits

Use the in-agent MI355 directory through a relative link, as for MI455. Add gfx1250 references 09–12, a CPU address example, symptom routes and Pi reading guidance. Preserve the grouped/MoE checklist, method routing, approval controls and gfx950 content. This supersedes the assumption that edits in the outer MI355 tree are isolated. The two alias paths require a symlink-capable checkout; copy the canonical directory for a standalone export. Old queries' hashes are historical, not reusable as new receipts. Neither the placement model nor the phase candidate is a hardware guarantee; do not transfer them across partitions or report a performance gain.

## Evaluation selected before editing

- Retain exactly six Pi skills; verify both aliases resolve to their packaged sources in the workspace and extracted snapshot. No extra copies or global installation.
- Require the four new pages, Chinese/English search and symptom lookups, explicit architecture separation and a real ledger receipt under the CPU fixture. Keep the gfx950 247 sections and default `LDS bandwidth --json` digest `37e383c6cce41117d73180a2867a5cc17b531a049e9337044ae71625e0f29da3`, plus the existing tensor-wait route. Require no unresolved Wiki references on either target.
- Check the example against the source figures and an independent physical-bit calculation, eight rotations, partial groups, multiple persistent passes, odd-pair padding, >4 GiB offsets and rejected inputs. Run the offline Wiki, tool and host regressions. No GPU task or inference is authorized by this change.
- Admission deferred until independent review. Real dispatch, allocation, counters and performance require a separate approved experiment. No Skills publication is implied.

## Offline evaluation (2026-12-17)

- Both indexes validate without unresolved references: 80 sections on gfx1250, 247 on gfx950. The default query digest above is unchanged. The Pi discovery check found the six project skills from both entry points.
- Python suites: Wiki 13, gfx1250 tools 10, IOD model 5, Pi 7, portable ledger 13 and Claude 3 passed. The ledger and Claude tests emitted resource warnings. The DSH suite passed 246 tests.
- The walkthroughs at `355_1_trans@060d297` distinguish logical A/Wᵀ slices, persistent rounds and Split-K reduction. The added Wiki tests cover the tail-round and Split-K diagnostic routes. These checks do not establish GPU performance or production readiness.
