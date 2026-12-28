import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "emitters", "python"))
from icm_monitor import StatusEmitter


class EmitterTest(unittest.TestCase):
    def test_emits_atomic_status_and_issues(self):
        with tempfile.TemporaryDirectory() as tmp:
            status_path = os.path.join(tmp, ".pipeline", "live-status.json")
            em = StatusEmitter(status_path=status_path, target_id="feat-1", pipeline_id="main", total_stages=2)
            em.stage_start("plan")
            em.worker_start("Planner")
            em.worker_done("Planner", "done")
            em.record_issue("plan", "Missing heading fixed", severity="P2", target="PLAN.md", status="fixed")
            em.stage_end("plan", "pass")
            em.event("All done", status="completed")

            with open(status_path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            self.assertEqual(data["schemaVersion"], 2)
            self.assertEqual(data["targetId"], "feat-1")
            self.assertEqual(data["status"], "completed")
            self.assertEqual(data["workersRun"], 1)
            self.assertEqual(data["summary"]["issuesFixedCount"], 1)
            self.assertTrue(os.path.exists(os.path.join(tmp, ".pipeline", "issues-report.md")))


if __name__ == "__main__":
    unittest.main()
