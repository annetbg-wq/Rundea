import os
import io
import tarfile
import hashlib
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from platform_updater import API, REPO, REQUIRED, Worker, UpdateError, discover, published_candidate, replace_tag, platform_history_chain, bounded_worker_script, stage_worker_upgrade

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

    def test_history_chain_fails_closed_on_ambiguity_or_cycle(self):
        self.assertEqual(platform_history_chain(NEW, [f"{OLD}|{NEW}", f"{OTHER}|{OLD}"]), [NEW, OLD, OTHER])
        self.assertEqual(platform_history_chain(NEW, [f"{OLD}|{NEW}", f"{OTHER}|{NEW}"]), [])
        self.assertEqual(platform_history_chain(NEW, [f"{OLD}|{NEW}", f"{NEW}|{OLD}"]), [])
        self.assertEqual(platform_history_chain(NEW, ["invalid"]), [])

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
        worker.retain_successful_platform_images = Mock(return_value=0)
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
            worker.retain_successful_platform_images.assert_called_once_with()

    @patch("platform_updater.shutil.disk_usage")
    def test_failure_after_switch_restores_old_image_and_keeps_db_checkpoint(self, disk):
        disk.return_value.free = 10 * 1024**3
        with tempfile.TemporaryDirectory() as tmp:
            worker = self.make_worker(tmp)
            worker.verify_running.side_effect = [UpdateError("health failed"), None]
            worker.update(self.job())
            self.assertEqual(worker.current, OLD)
            worker.retain_successful_platform_images.assert_not_called()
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



    def test_platform_retention_protects_current_predecessors_unknown_and_references(self):
        with tempfile.TemporaryDirectory() as tmp:
            worker = self.make_worker(tmp)
            # Use the real retention method, not a mocked worker dependency.
            worker.current = NEW
            worker.host_status = Mock(return_value={"current_sha": NEW, "available_sha": OTHER})
            worker.active_job = Mock(return_value=None)
            first, second, old, referenced, unlabeled = ("d"*40, "e"*40, "f"*40, "1"*40, "2"*40)
            worker.sql = Mock(return_value="\n".join([
                f"{first}|{NEW}", f"{second}|{first}", f"{old}|{second}",
                f"{referenced}|{old}", f"{unlabeled}|{referenced}", f"{OTHER}|{unlabeled}"]))
            registry = "ghcr.io/annetbg-wq"
            tags = {}
            for index, revision in enumerate([NEW, first, second, old, referenced, unlabeled, OTHER]):
                for role_index, role in enumerate(("api", "web")):
                    tag = f"{registry}/rundea-{role}:{revision}"
                    tags[tag] = (f"sha256:{index*2+role_index+1:064x}", revision if revision != unlabeled else "")
            unknown_tag = f"{registry}/rundea-api:{'9'*40}"
            tags[unknown_tag] = ("sha256:"+"9"*64, "9"*40)
            tags["node:22-alpine"] = ("sha256:"+"8"*64, "")
            active_ids = {"api":"a"*64, "web":"b"*64}
            refs = {active_ids[role]: tags[f"{registry}/rundea-{role}:{NEW}"][0] for role in active_ids}
            refs["c"*64] = tags[f"{registry}/rundea-api:{referenced}"][0]
            refs["d"*64] = tags[f"{registry}/rundea-web:{referenced}"][0]
            removed = []
            def docker(args, **kwargs):
                if args[:3] == ["docker", "image", "inspect"]:
                    actual, revision = tags[args[-1]]
                    return f"{actual}|{revision}".encode()
                if args[:3] == ["docker", "image", "ls"]:
                    return "\n".join(f"{tag}|{data[0]}" for tag,data in tags.items()).encode()
                if args[:3] == ["docker", "ps", "-aq"]:
                    return "\n".join(refs).encode()
                if args[:3] == ["docker", "inspect", "--type"]:
                    if "Health" in args[5]:
                        return f"{refs[args[-1]]}|healthy".encode()
                    return "\n".join(refs[value] for value in args[6:]).encode()
                if args[:3] == ["docker", "image", "rm"]:
                    self.assertEqual(len(args), 4)
                    removed.append(args[-1])
                    return b""
                if args == worker.compose + ["ps", "-q", args[-1]]:
                    return active_ids[args[-1]].encode()
                raise AssertionError(args)
            worker.run = Mock(side_effect=docker)
            self.assertEqual(Worker.retain_successful_platform_images(worker), 2)
            self.assertEqual(set(removed), {f"{registry}/rundea-api:{old}", f"{registry}/rundea-web:{old}"})
            # A missing/invalid protected image stops cleanup before any removal.
            tag = f"{registry}/rundea-web:{second}"
            tags[tag] = (tags[tag][0], "")
            removed.clear()
            self.assertEqual(Worker.retain_successful_platform_images(worker), 0)
            self.assertEqual(removed, [])
            # A queued or running platform update also prevents retention.
            worker.active_job.return_value = {"status":"QUEUED"}
            self.assertEqual(Worker.retain_successful_platform_images(worker), 0)
            self.assertEqual(removed, [])

    @patch("platform_updater.shutil.disk_usage")
    def test_retention_failure_does_not_roll_back_successful_update(self, disk):
        disk.return_value.free = 10 * 1024**3
        with tempfile.TemporaryDirectory() as tmp:
            worker = self.make_worker(tmp)
            worker.retain_successful_platform_images.side_effect = UpdateError("inventory unavailable")
            worker.update(self.job())
            self.assertEqual(worker.current, NEW)
            worker.phase.assert_called_with(self.job()["id"], "DONE", "SUCCEEDED")
            worker.retain_successful_platform_images.assert_called_once_with()



class WorkerBundleTests(unittest.TestCase):
    def archive(self, name, payload, typeflag=tarfile.REGTYPE):
        out = io.BytesIO()
        with tarfile.open(fileobj=out, mode="w") as tar:
            header = tarfile.TarInfo(name)
            header.type = typeflag
            header.size = len(payload) if typeflag == tarfile.REGTYPE else 0
            tar.addfile(header, io.BytesIO(payload))
        return out.getvalue()

    def test_worker_bundle_exact_file_and_syntax(self):
        code = b"print('ok')\n"
        self.assertEqual(bounded_worker_script(self.archive("platform_updater.py", code)), code)
        for name, kind in [("../platform_updater.py", tarfile.REGTYPE), ("platform_updater.py", tarfile.SYMTYPE)]:
            with self.assertRaises(UpdateError):
                bounded_worker_script(self.archive(name, b"", kind))
        with self.assertRaises(SyntaxError):
            bounded_worker_script(self.archive("platform_updater.py", b"def broken("))

    def test_stage_preserves_previous_and_pending_hash(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "platform_updater.py"
            target.write_bytes(b"previous")
            with patch("platform_updater.secure_worker_path", return_value=True):
                self.assertTrue(stage_worker_upgrade(target, b"new"))
                self.assertEqual(target.read_bytes(), b"new")
                self.assertEqual(target.with_name("platform_updater.py.previous").read_bytes(), b"previous")
                self.assertEqual(target.with_name(".pending-worker").read_text().strip(), hashlib.sha256(b"new").hexdigest())
                self.assertFalse(stage_worker_upgrade(target, b"new"))

if __name__ == "__main__":
    unittest.main()
