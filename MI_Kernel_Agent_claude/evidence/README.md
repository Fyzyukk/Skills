# evidence/

Measurement and capture records produced by agent runs.

Reserved. Bulk artifacts are not committed — this directory holds the
records that point at them: hashes, locations, retention, and the owner
responsible for each.

| Path | Holds |
|---|---|
| `runs/` | Per-run records: environment, revision, protocol, results |
| `capture-manifests/` | One manifest per capture: hash, location, retention, owner |

A performance claim that cannot be traced to a record here is not a claim.
