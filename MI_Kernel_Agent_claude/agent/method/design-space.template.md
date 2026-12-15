# Design-space round <round> — <objective, one line>

<!--
Copy to records/design-space/<round>/design-space.md (the round directory named
in the ideation task). The mi-kernel-team plugin parses this file when the
Architect completes the ideation task:
  - one "### F<n>: <name> | axis: <axis> | status: <STATUS>" heading per
    CONSIDERED family (rejected ones count and must stay listed);
  - STATUS is SKETCHED, REJECTED or NEEDS-DIAGNOSIS;
  - at least the round's minimum number of families and distinct axes;
  - "## Ranking" and "## Red-team" sections;
  - at least the minimum number of subagents started during the round.
Sketches are screening material, NOT D1–D3 cards: the selected ones are
promoted to full cards by a design task (mi_candidate_pipeline sketch: <round>/F<n>).
-->

- Round / checkpoint: `<round>` / `<checkpoint id + SHA>`
- Inputs used: baseline `<id/hash>`; ATT/PMC `<hash or "none yet">`; spec `<revision>`
- Buckets × gfx in scope: `<…>`
- Subagents started (one per family + red-team): `<child ids>`

## Considered families

### F1: <short name> | axis: <memory-access-layout|tiling-blocking|pipelining-overlap|instruction-selection|fusion-epilogue|algorithmic-reformulation|work-decomposition|occupancy-resources|synchronization|launch-dispatch|other> | status: SKETCHED

- Mechanism: what changes and why it should help.
- D2-lite forecast per bucket × gfx: Δbytes, ΔFLOP/IOP, ΔVGPR/AGPR/SGPR, ΔLDS, occupancy limiter (formula or range; unknown stays unknown).
- Expected effect range and on which buckets; where it should NOT help.
- Prerequisites / equivalence risk (D1 concern in one line) / arch-specific constraints (wiki page ids).
- Promote / kill signal: the ATT/PMC or unprofiled observation that would promote or eliminate it.
- Kill criterion and rough cost (design / implementation / GPU).
- Sketch file: `sketch-F1.md` (by subagent `<id>`).

### F2: <short name> | axis: <…> | status: REJECTED

- Why rejected (evidence, wiki conflict, spec constraint or dominated by Fk) — rejected families are evidence of breadth, not filler.

### F3: <short name> | axis: <…> | status: NEEDS-DIAGNOSIS

- Which trace/counter decides it; requested via the Lead from the Evidence Owner (smallest discriminating capture).

## Ranking

| Rank | Family | Expected gain × confidence | Cost | Information value | Recommend as candidate? |
|---|---|---|---|---|---|
| 1 | F1 | | | | yes |

Families that can be combined later (only after each is measured alone): `<…>`.

## Red-team

The red-team subagent's strongest argument against the current favourite and
against the ranking; what evidence would flip the order; Architect's response.
