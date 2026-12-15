import hashlib
import unittest

from iteration_manifest import check_manifest


def digest(data):
    return hashlib.sha256(data).hexdigest()


class IterationManifestTests(unittest.TestCase):
    def setUp(self):
        self.blobs = {
            "raw/iterations/i1/prompt.txt": b"exact delivered optimize prompt",
            "raw/iterations/i1/a.cpp": b"kernel A bytes",
            "raw/iterations/i1/b.cpp": b"kernel B bytes",
            "raw/iterations/i1/build.log": b"compiler failed for B\n",
            "logs/session-collect/C1/child.raw": b"original binary session log",
        }
        kinds = ["prompt", "source-a", "source-b", "build-log", "session-log"]
        artifacts = []
        for (path, data), kind in zip(self.blobs.items(), kinds):
            artifacts.append({"id": kind.replace("-", ""), "kind": kind,
                              "status": "present", "path": path,
                              "sha256": digest(data), "bytes": len(data),
                              **({"liveCapture": False} if kind == "session-log" else {})})
        self.manifest = {"format": 1, "iterationId": "i1", "experimentId": "e1",
                         "checkpointId": "C1", "branchId": "implementor-1/arm1",
                         "ownerSessionId": "implementor-1", "mode": "ab",
                         "state": "COMPLETE", "artifacts": artifacts,
                         "dispatches": [{"sessionId": "implementor-1",
                                         "eventLocator": "session:42/message:3",
                                         "promptArtifact": "prompt",
                                         "rawLogArtifact": "sessionlog",
                                         "deliveredPromptSha256": digest(self.blobs["raw/iterations/i1/prompt.txt"])}]}

    def read(self, path):
        data = self.blobs[path]
        return len(data), digest(data)

    def test_complete_failed_build_still_preserves_both_source_arms(self):
        self.assertEqual(check_manifest(self.manifest, self.read), [])

    def test_mutated_prompt_does_not_match_delivered_bytes(self):
        self.blobs["raw/iterations/i1/prompt.txt"] = b"author summary, not actual prompt"
        self.assertTrue(any("size or SHA-256 mismatch" in s for s in
                            check_manifest(self.manifest, self.read)))

    def test_missing_or_live_child_log_blocks_complete(self):
        self.manifest["artifacts"][-1]["liveCapture"] = True
        self.assertTrue(any("session-log is live" in s for s in
                            check_manifest(self.manifest, self.read)))
        self.manifest["artifacts"][-1]["status"] = "missing"
        self.manifest["artifacts"][-1]["reason"] = "session ID unknown"
        self.manifest["artifacts"][-1]["nextAction"] = "ask Lead to map job"
        self.assertTrue(any("rawLogArtifact" in s for s in
                            check_manifest(self.manifest, self.read)))

    def test_omitted_b_arm_and_traversal_are_rejected(self):
        self.manifest["artifacts"] = [x for x in self.manifest["artifacts"] if x["kind"] != "source-b"]
        self.assertIn("COMPLETE requires present source-b", check_manifest(self.manifest, self.read))
        self.manifest["artifacts"][0]["path"] = "../secret.txt"
        self.assertTrue(any("private task-root relative" in s for s in
                            check_manifest(self.manifest, self.read)))


if __name__ == "__main__":
    unittest.main()
