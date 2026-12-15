#!/usr/bin/env python3
"""CPU-only verifier for private Implementor per-iteration prompt/log/source manifests.

This does not construct prompts, discover missing child sessions, inspect a
binary, authorize a GPU job or assign correctness/performance labels. The
Collector compares expected iteration IDs with Lead + role ledgers separately.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
from pathlib import Path

IDENT = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
SHA = re.compile(r"^[a-f0-9]{64}$")
KINDS = {"prompt", "source-a", "source-b", "header", "config", "build-log",
         "session-log", "asm", "code-object", "other-tool-log"}


def _relative(name: object) -> bool:
    return (isinstance(name, str) and not name.startswith(("/", "\\"))
            and "\\" not in name and ":" not in name
            and all(part not in ("", ".", "..") for part in name.split("/")))


def check_manifest(manifest: object, read_blob) -> list[str]:
    """Return deterministic errors, where read_blob(relpath) yields (size,sha)."""
    bad = []
    if not isinstance(manifest, dict) or manifest.get("format") != 1:
        return ["format must be 1"]
    for name in ("iterationId", "experimentId", "checkpointId", "ownerSessionId"):
        if not IDENT.fullmatch(str(manifest.get(name, ""))):
            bad.append(f"{name} requires a safe immutable ID")
    if not isinstance(manifest.get("branchId"), str) or "/" not in manifest["branchId"]:
        bad.append("branchId must name the owner/child branch")
    if manifest.get("mode") not in ("ab", "single"):
        bad.append("mode must be ab or single")
    if manifest.get("state") not in ("COMPLETE", "INCOMPLETE"):
        bad.append("state must be COMPLETE or INCOMPLETE")
    artifacts = manifest.get("artifacts")
    if not isinstance(artifacts, list):
        return bad + ["artifacts must be a list"]
    found = {}
    by_kind = {kind: [] for kind in KINDS}
    paths = set()
    for index, item in enumerate(artifacts):
        tag = f"artifact[{index}]"
        if not isinstance(item, dict) or not IDENT.fullmatch(str(item.get("id", ""))):
            bad.append(f"{tag} lacks a safe ID")
            continue
        key = item["id"]
        if key in found:
            bad.append(f"duplicate artifact ID {key}")
            continue
        found[key] = item
        kind = item.get("kind")
        if kind not in KINDS:
            bad.append(f"{key}: unknown kind")
            continue
        by_kind[kind].append(item)
        status = item.get("status")
        if status == "missing":
            if not item.get("reason") or not item.get("nextAction"):
                bad.append(f"{key}: missing requires reason and nextAction")
            continue
        if status != "present":
            bad.append(f"{key}: status must be present or missing")
            continue
        path = item.get("path")
        if not _relative(path) or not (path.startswith("raw/") or path.startswith("logs/")):
            bad.append(f"{key}: path must be a private task-root relative raw/ or logs/ file")
            continue
        if path in paths:
            bad.append(f"{key}: duplicate file path {path}")
        paths.add(path)
        if not isinstance(item.get("bytes"), int) or item["bytes"] < 0 or not SHA.fullmatch(str(item.get("sha256", ""))):
            bad.append(f"{key}: invalid size/SHA-256")
            continue
        try:
            size, digest = read_blob(path)
        except (OSError, ValueError):
            bad.append(f"{key}: file not found or outside private task root")
            continue
        if (size, digest) != (item["bytes"], item["sha256"]):
            bad.append(f"{key}: file size or SHA-256 mismatch")
        if kind == "session-log" and item.get("liveCapture") is not False:
            bad.append(f"{key}: session-log is live or lacks explicit settled flag")
    dispatches = manifest.get("dispatches")
    if not isinstance(dispatches, list) or not dispatches:
        bad.append("at least one delivered prompt/session dispatch is required")
    else:
        sessions = set()
        for index, item in enumerate(dispatches):
            tag = f"dispatch[{index}]"
            if not isinstance(item, dict) or not IDENT.fullmatch(str(item.get("sessionId", ""))):
                bad.append(f"{tag}: child/parent session ID missing")
                continue
            if item["sessionId"] in sessions:
                bad.append(f"{tag}: duplicate session ID")
            sessions.add(item["sessionId"])
            if not item.get("eventLocator") or not item.get("deliveredPromptSha256"):
                bad.append(f"{tag}: original event locator/delivered prompt commitment missing")
            for field, kind in (("promptArtifact", "prompt"), ("rawLogArtifact", "session-log")):
                ref = found.get(item.get(field))
                if not ref or ref.get("kind") != kind or ref.get("status") != "present":
                    bad.append(f"{tag}: {field} must reference a present {kind}")
            ref = found.get(item.get("promptArtifact"))
            if ref and ref.get("sha256") != item.get("deliveredPromptSha256"):
                bad.append(f"{tag}: delivered prompt hash differs from archived prompt")
    required = ["prompt", "source-b", "build-log", "session-log"]
    if manifest.get("mode") == "ab":
        required.append("source-a")
    if manifest.get("state") == "COMPLETE":
        for kind in required:
            if not any(item.get("status") == "present" for item in by_kind[kind]):
                bad.append(f"COMPLETE requires present {kind}")
        if any(item.get("status") == "missing" for item in artifacts if isinstance(item, dict)):
            bad.append("COMPLETE cannot contain missing required or optional declared artifacts")
    return bad


def _disk_reader(root: Path):
    root = root.resolve(strict=True)

    def read(relative_path: str):
        path = (root / relative_path).resolve(strict=True)
        if path == root or root not in path.parents or not path.is_file():
            raise ValueError("unsafe path")
        digest = hashlib.sha256()
        size = 0
        with path.open("rb") as stream:
            while block := stream.read(1024 * 1024):
                size += len(block)
                digest.update(block)
        return size, digest.hexdigest()

    return read


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--task-root", required=True, help="approved absolute private task root")
    parser.add_argument("--manifest", required=True, help="private task-root relative JSON manifest")
    args = parser.parse_args()
    root = Path(args.task_root)
    if not root.is_absolute() or not _relative(args.manifest):
        parser.error("--task-root must be absolute and --manifest relative with no traversal")
    reader = _disk_reader(root)
    try:
        path = (root / args.manifest).resolve(strict=True)
        if root.resolve(strict=True) not in path.parents or path.stat().st_size > 2_000_000:
            raise ValueError("manifest outside root or too large")
        manifest = json.loads(path.read_text("utf-8"))
    except (OSError, ValueError):
        parser.error("manifest missing, unsafe, too large or invalid JSON")
    errors = check_manifest(manifest, reader)
    print(json.dumps({"iterationId": manifest.get("iterationId"), "status": "VALID" if not errors else "INCOMPLETE_OR_INVALID", "errors": errors}, ensure_ascii=False))
    return bool(errors)


if __name__ == "__main__":
    raise SystemExit(main())
