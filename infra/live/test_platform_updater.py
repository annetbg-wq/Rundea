import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from platform_updater import API, REPO, REQUIRED, Worker, UpdateError, discover, published_candidate, replace_tag

OLD, NEW, OTHER = "a" * 40, "b" * 40, "c" * 40


def runs(sha=NEW):
    return [dict(head_sha=sha, head_branch="main", event="push",
                 head_repository={"full_name": REPO}, conclusion="success", status="completed",
                 path=".github/workflows/" + name) for name in REQUIRED]


class ReleaseTests(unittest.TestCase):
    def test_all_three_workflows_must_share_verified_main_commit(self):
        self.assertEqual(published_candidate(runs()), NEW)
        for field, value in [("conclusion", "failure"), ("head_sha", OTHER), ("event", "pull_request"),
                             ("head_branch", "feature"), ("head_repository", {"full_name": "other/repo"})]:
            modified = runs()
            modified[0][field] = value
            self.assertIsNone(published_candidate(modified))

    def test_staging_contract_when_present_must_be_green(self):
        sample = runs()
        contract = {**sample[0], "path": ".github/workflows/live-staging-contract.yml"}
        self.assertEqual(published_candidate(sample + [contract]), NEW)
        self.assertIsNone(published_candidate(sample + [{**contract, "conclusion": "failure"}]))
        self.assertIsNone(published_candidate(sample + [{**contract, "status": "in_progress", "conclusion": None}]))
        self.assertIsNone(published_candidate(sample + [{**sample[0], "conclusion": "failure"}]))

    def test_only_forward_update(self):
        fetch = Mock(side_effect=[{"workflow_runs": runs()}, {"status": "ahead", "behind_by": 0}])
        self.assertEqual(discover(OLD, fetch), NEW)
        fetch = Mock(side_effect=[{"workflow_runs": runs()}, {"status": "diverged", "behind_by": 1}])
        self.assertIsNone(discover(OLD, fetch))
        fetch = Mock(return_value={"workflow_runs": runs(OLD)})
        self.assertIsNone(discover(OLD, fetch))
        self.assertEqual(fetch.call_count, 1)

    def test_atomic_env_tag_preserves_other_settings_and_rejects_stale_lease(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "staging.env"
            path.write_text(f"RUNDEA_IMAGE_TAG={OLD}\nOTHER='keep-me'\n")
            path.chmod(0o600)
            replace_tag(path, OLD, NEW)
            self.assertEqual(path.read_text(), f"RUNDEA_IMAGE_TAG={NEW}\nOTHER='keep-me'\n")
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(UpdateError):
                replace_tag(path, OLD, OTHER)


class WorkerTests(unittest.TestCase):
    def make_worker(self, tmp):
        env = Path(tmp) / "staging.env"
        env.write_text(f"RUNDEA_IMAGE_TAG={OLD}\n")
        with patch.dict(os.environ, {"RUNDEA_IMAGE_TAG": OLD}):
            worker = Worker(env, Path(tmp) / "compose.yml", tmp)
        worker.claim = Mock(return_value=True)
        worker.check_release = Mock(return_value=NEW)
        worker.run = Mock(return_value=b"/")
        worker.pull = Mock()
        worker.snapshot = Mock()
        worker.phase = Mock()
        worker.start_pair = Mock()
        worker.verify_running = Mock()
        worker.host_update = Mock()
        worker.retain_successful_checkpoints = Mock()
        return worker

    def job(self):
        return {"id": "89d19ead-dd65-4195-ba12-e6b389899e54", "previous_sha": OLD, "target_sha": NEW,
                "status": "RUNNING", "phase": "PREPARING"}

    @patch("platform_updater.shutil.disk_usage")
    def test_success_pulls_and_snapshots_before_any_switch(self, disk):
        disk.return_value.free = 10 * 1024**3
        with tempfile.TemporaryDirectory() as tmp:
            worker = self.make_worker(tmp)
            order = Mock()
            for name in ("pull", "snapshot", "phase", "start_pair", "verify_running"):
                order.attach_mock(getattr(worker, name), name)
            worker.update(self.job())
            self.assertEqual([x[0] for x in order.mock_calls[:5]], ["pull", "snapshot", "phase", "start_pair", "phase"])
            self.assertEqual(worker.current, NEW)
            worker.phase.assert_called_with(self.job()["id"], "DONE", "SUCCEEDED")

    @patch("platform_updater.shutil.disk_usage")
    def test_failure_after_switch_restores_old_image_and_keeps_db_checkpoint(self, disk):
        disk.return_value.free = 10 * 1024**3
        with tempfile.TemporaryDirectory() as tmp:
            worker = self.make_worker(tmp)
            worker.verify_running.side_effect = [UpdateError("health failed"), None]
            worker.update(self.job())
            self.assertEqual(worker.current, OLD)
            self.assertIn(OLD, worker.env_path.read_text())
            self.assertEqual([c.args for c in worker.start_pair.call_args_list], [(NEW,), (OLD,)])
            self.assertEqual(worker.phase.call_args.args[2], "ROLLED_BACK")

    @patch("platform_updater.shutil.disk_usage")
    def test_preflight_failure_does_not_touch_original(self, disk):
        disk.return_value.free = 1024
        with tempfile.TemporaryDirectory() as tmp:
            worker = self.make_worker(tmp)
            worker.update(self.job())
            worker.start_pair.assert_not_called()
            worker.pull.assert_not_called()
            self.assertEqual(worker.current, OLD)
            self.assertEqual(worker.phase.call_args.args[2], "FAILED")

    def test_interrupted_switch_recovers_previous_revision(self):
        with tempfile.TemporaryDirectory() as tmp:
            worker = self.make_worker(tmp)
            replace_tag(worker.env_path, OLD, NEW)
            worker.current = NEW
            worker.recover({**self.job(), "phase": "VERIFYING"})
            worker.start_pair.assert_called_once_with(OLD)
            self.assertEqual(worker.phase.call_args.args[2], "ROLLED_BACK")

    def test_rollback_failure_requires_operator_recovery(self):
        with tempfile.TemporaryDirectory() as tmp:
            worker = self.make_worker(tmp)
            worker.verify_running.side_effect = UpdateError("health failed")
            worker.recover({**self.job(), "phase": "SWITCHING"})
            self.assertEqual(worker.phase.call_args.args[2], "RECOVERY_REQUIRED")


if __name__ == "__main__":
    unittest.main()
