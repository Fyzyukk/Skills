# evidence/runs/

Per-run records: environment, revision, protocol, results.

```
<run-id>/
  checkpoints/<checkpoint-id>.md   ← attempted, effect, ruled out, evidence, next
```

Checkpoint records are what a resumed round reads before acting, because the
goal re-injects the objective and nothing else. Their contract is in
[../../agent/loop/checkpoints.md](../../agent/loop/checkpoints.md).

Bulk artifacts are not committed here — record the hash, location, retention,
and owner, and keep the artifact in private storage.
