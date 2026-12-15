# Phase-1 corpus and cross-task knowledge — DRAFT

Phase 1 can end as a self-contained kernel-generation corpus run. aiter
integration is optional, not the definition of success. At intake, the human
selects the Phase-1 deliverable(s): a verified prototype, a private corpus,
or both. The Planner makes each selected outcome a checkable part of the
approved goal and checkpoint list. Phase 2 has a separate later authorization
and is never inferred from a Phase-1 completion.

## The Collector has two different operations

**Capture (lossless).** At agreed checkpoint boundaries and after members
settle, the Corpus Collector invokes `skills/session-collect` in whole-Team
mode. Its hash-verified `raw_output` is the original session file; its parsed
`output` JSONL is a **derived index**, not byte-identical source. The roster
covers Lead/persistent teammates (including superseded sessions), **not
necessarily ephemeral Implementor child sessions**. For a complete kernel
iteration, Collector additionally enumerates every childSessionId from the
[Implementor iteration manifests](../method/iteration-evidence.md), collects
those raw child logs explicitly into separate private directories and binds
each log SHA to its delivered prompt/source snapshot and event range. Collector
must not read logs into a model and paraphrase or re-emit them as a replacement.
Live captures are marked incomplete and recollected after settlement; its
own live log may require a later out-of-band collection. Raw logs, captures,
binaries and bulk code artifacts stay in approved private storage with hash,
location, retention, classification and backup owner; they do not enter Git.

**Completeness handshake.** At every checkpoint, Implementor gives Collector
its own iteration ID list (from its tasks and branch records) and each `manifest.json` path/hash,
including build failures, invalid trials and any
[bring-up triage](../policies/bring-up-and-triage.md) request/record; Lead independently supplies its
branch roster. Collector audits `expected/present/missing/live/excluded-with-
reason` per iteration and confirms that every delivered optimization prompt,
raw parent/child session, A/B source/header/flags/build log and code-object
pointer required by that iteration resolves to a private path plus SHA-256.
The Collector never silently counts a missing child log or overwritten source
as a complete training trajectory: mark `INCOMPLETE`, preserve partial evidence,
and ask Implementor/Lead to repair the handoff or record irrecoverability.
The frozen manifest hash/completeness and withheld held-out IDs enter the
single checkpoint review and distinct human corpus admission. See the
[iteration evidence contract](../method/iteration-evidence.md).

**Curate (derived, reviewable).** From frozen task artifacts and separately
preserved logs, the same Collector may produce *new*, clearly labelled
training examples and cross-task technique cards. This is a distinct step,
not an alteration of the raw copy or an automatic truth label. Deterministic
extraction should preserve code and tool output byte-for-byte where those
bytes are used; any model-generated synopsis is marked as commentary with
source locators and never substitutes for the underlying evidence. The
Collector owns the curated index and candidate cards, not the kernel,
acceptance tests, numeric measurement, or approval.

## Reclaim expired intermediate log space after one checkpoint is processed

`PROCESSED` is a **Collector checkpoint-local storage state**, not `MET`, G5,
private-corpus admission or a model's judgment. Collector may mark it only
after reconciling all Implementor iteration IDs with the task board and branch records,
checking delivered prompt/A/B kernel source/build/parent+child raw log hashes
and live/omitted cases, writing a frozen derived corpus/iteration inventory,
and recording source-retention/backup ownership. The session capture itself
must not be actively written; each targeted Implementor session must be
settled, `status: ok`, non-live and parseable. Lead acknowledges the list of
completed iteration/child IDs and any exceptions in a versioned receipt.

After that handshake, an explicitly approved policy may **prune only expired
intermediate copies**: initially the *derived, reserialized* `output` JSONL
views from `skills/session-collect`, which can be recreated from their verified
compressed/raw `raw_output`. Use the dry-run prune helper (`skills/session-collect/scripts/prune.py` — internal, not published)
with a Collector receipt bound to exact capture/derived-corpus manifest hashes;
review its file/byte plan, then run the separate `--apply` action with the
same plan digest and a new private audit file. Verify the retained raw copy's
byte size and SHA **again** before unlinking each exact derived file. No
recursive deletion or wildcard clean. A stale manifest, changed bytes,
symlink/hardlink, outside-task-root path, live/unknown session, missing raw
backup, unacknowledged corpus reference or invalid receipt blocks cleanup.
The tombstone records removed path, original SHA/size, replacement raw
path/SHA, checkpoint, owner, policy and reason; keep the audit and all
iteration manifests for the approved retention window rather than deleting
them as intermediate logs.

**Never** run this helper against the original DSH session store, the only
`raw_output`, Implementor prompt/kernel source/build evidence, Evidence Owner
captures, held-out data or any file required for review/approval. Removing
one of those needs a *separate* exact retention/backup decision and a verified
replacement; it is not implied by `PROCESSED`. This is task-root-local
reclamation, not permission to delete another tenant's logs or to weaken
corpus completeness. If the Collector or Lead cannot prove a copy is redundant,
leave it and report expected reclaimable bytes without deleting it.

## A useful training example

Each example has a stable ID and private source pointers. It records at least:

- Input: task intent, frozen semantics/reference/tolerances, workload bucket,
  target architecture, environment, baseline, and applicable knowledge version.
- Attempt: role/session and experiment IDs, parent candidate, source/patch and
  code-object hashes, hypothesis, controlled change, build and actual tool
  outputs; link the original trajectory instead of reconstructing one.
- Feedback: correctness verdict, benchmark protocol and distribution,
  profiler observability limits, independent reviews, Lead decision, and
  whether the claim was measured, inferred, invalid, or still open.
- Scope: applicability to architecture/dtype/shape/toolchain, confounders,
  invalidation conditions, and evidence location/hash/retention owner.
- Label: `verified-positive`, `verified-negative`, or `inconclusive` with a
  reason. Failed or neutral experiments are valuable examples; an invalid
  measurement is **not** a negative performance result. Unknown is not zero.

Never assert a model's answer is ground truth merely because it is in a
session log. Freeze the data-selection rule and keep evaluation/held-out cases
out of training inputs to avoid leakage. Deduplicate near-identical attempts,
record a versioned corpus manifest with included/excluded IDs and reasons,
and preserve the original data classification and provider restrictions.
The exact schema, split and storage destination require human approval in the
run config; this page specifies the minimum contract, not an implemented
exporter.

## Cross-task optimization primitives and concrete kernel zoo

The intended consumer is a future agent generating or improving Opus/HIP
kernels. A completed A/B experiment supplies an **optimization primitive**:
`<arch, kernel/semantic variant, symptom + predeclared PMC, A→B transformation,
compiled ASM delta, correctness, measured result and confidence, failure modes>`.
Preserve the A-without and B-with **concrete runnable implementation**, its
exact compiler/ISA/code-object identity, test fixture and PR provenance;
a model's verbal lesson cannot substitute for code. If B is slower, unchanged
in compiled form, unsafe, unexercised or out of scope, record that state as
an explicit negative/inconclusive primitive with its reason, not a spurious
positive or a universal rule.

The aiter source inventory (`knowledge/aiter-kernel-zoo/` — internal, not published)
organizes the starting upstream kernel families and PR links; it is a
**source discovery index**, not an already ported Opus zoo. Each future Opus
kernel × architecture × semantic variant must obtain independent correctness,
architecture-specific ASM diagnostics, relevant PMC and benchmark evidence
before promotion into the zoo. Existing Opus kernels are inventoried for reuse,
not blindly rewritten. The Collector maintains links from accepted primitives
to their exact Opus sources and samples, while the Architect checks technical
transfer across shapes or families.

A card is a conditional recipe, not a universal speedup: observed symptom,
hypothesis, intervention, controlled comparison, numerical and performance
outcome, applicability and counterexamples, source IDs/hashes, confidence,
and the next test to distinguish alternative explanations. The Collector
extracts and maintains candidates and the private cross-task index; the
Architect checks technical interpretation; Independent Evidence Owner's
**separate correctness and measurement records** support numeric claims,
while the one Checkpoint Reviewer challenges formal interpretation, label
scope and the proposed corpus checkpoint exit. Admission to `skills/kernel-wiki/`
follows the separate improvement
loop and cannot be self-certified by the Collector. Rejected or superseded
cards stay discoverable with their reasons.

## Admission and independent Phase-1 exit

Corpus admission is a distinct decision from G5 prototype acceptance and
from any Phase-2 integration authorization. The Collector supplies the exact
manifest revision/hash, completeness and live-capture flags, sample/label
counts including rejects, source provenance, data classification, retention,
and excluded/held-out data. **Sequence:** pre-review freeze of an explicitly
labelled parent/child capture and iteration inventory → one Reviewer review →
separate human admission of that exact manifest. After Reviewer/Collector
sessions settle, a new append-only capture may add their logs, but cannot
retroactively change an admitted manifest or relabel missing attempts; a
changed selection/claim gets a new proposal/review/admission. The same
Checkpoint Reviewer who handles the corpus `PROPOSED_MET` independently
samples labels, checks source hashes,
selection bias and unsupported claims; do not launch another redundant
corpus-reviewer role. The human authorizes admission
to the named **private** corpus and its permitted downstream use. A `G5`
prototype decision does not by itself admit a corpus, and corpus admission
does not turn a failed kernel into an accepted prototype.

A Phase-1 corpus run may finish after corpus admission even if no candidate
was faster, provided its preapproved objective allows correctly labelled
negative/inconclusive examples. In that case report `NO_IMPROVEMENT_STOP`
for the kernel objective if applicable, **not** a performance success.
Conversely, a prototype-only run can finish at G5 without building a
corpus. When both deliverables were selected, Phase 1 is complete only when
both are independently accepted or the human revises the scope. Phase 2 may
start later only with an additional human authorization bound to the exact
G5 prototype, integration destination and scope; if there is no accepted
prototype, corpus admission supplies no integration authority.
