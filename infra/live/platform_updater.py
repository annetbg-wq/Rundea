#!/usr/bin/env python3
"""Host-only platform release worker. No listener, arbitrary commands or Docker socket in API."""
import json
import hashlib
import io
import tarfile
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

REPO = "annetbg-wq/Rundea"
API = f"https://api.github.com/repos/{REPO}"
REGISTRY = "ghcr.io/annetbg-wq"
PUBLIC_HEALTH = "https://rundea.bachopus.com/health"
REQUIRED = {"ci.yml", "node-acceptance.yml", "live-runtime-image.yml"}
OPTIONAL_CONTRACT = "live-staging-contract.yml"
SHA = re.compile(r"[0-9a-f]{40}\Z")
ACTIVE = """EXISTS(SELECT 1 FROM deployments WHERE status IN ('QUEUED','BUILDING','DEPLOYING','HEALTHCHECK'))
 OR EXISTS(SELECT 1 FROM build_jobs WHERE status IN ('QUEUED','CLAIMED','BUILDING'))
 OR EXISTS(SELECT 1 FROM runtime_actions WHERE status='RUNNING')
 OR EXISTS(SELECT 1 FROM node_maintenance_actions WHERE status='RUNNING')
 OR EXISTS(SELECT 1 FROM node_qualifications WHERE status='RUNNING')
 OR EXISTS(SELECT 1 FROM node_ingress_reconciliations WHERE status='RUNNING')
 OR EXISTS(SELECT 1 FROM node_host_actions WHERE status IN ('RUNNING','REBOOT_REQUESTED') OR (status='UNKNOWN' AND acknowledged_at IS NULL))"""


class UpdateError(Exception):
    pass


def valid_sha(value):
    return isinstance(value, str) and SHA.fullmatch(value) is not None


def get_json(url):
    request = urllib.request.Request(url, headers={
        "User-Agent": "Rundea-Platform-Updater/1",
        "Accept": "application/vnd.github+json" if url.startswith(API) else "application/json",
    })
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.loads(response.read(8 * 1024 * 1024 + 1))


def published_candidate(runs):
    """Only successful main-push runs from the canonical repository, same commit."""
    checks = {}
    candidates = []
    contract_seen = set()
    blocked = set()
    for run in runs:
        sha = run.get("head_sha")
        path = run.get("path", "").split("@", 1)[0]
        if (not valid_sha(sha) or run.get("head_branch") != "main"
                or run.get("event") != "push"
                or (run.get("head_repository") or {}).get("full_name", "").lower() != REPO.lower()
                or not path.startswith(".github/workflows/")):
            continue
        name = path.rsplit("/", 1)[-1]
        if name == OPTIONAL_CONTRACT:
            contract_seen.add(sha)
        elif name not in REQUIRED:
            continue
        if run.get("conclusion") != "success" or run.get("status") != "completed":
            blocked.add(sha)
            continue
        checks.setdefault(sha, set()).add(name)
        if name == "live-runtime-image.yml":
            candidates.append(sha)
    return next((sha for sha in candidates if sha not in blocked
                 and REQUIRED.issubset(checks[sha])
                 and (sha not in contract_seen or OPTIONAL_CONTRACT in checks[sha])), None)


def discover(current, fetch=get_json):
    if not valid_sha(current):
        raise UpdateError("Installed platform SHA is invalid")
    data = fetch(f"{API}/actions/runs?branch=main&event=push&per_page=50")
    candidate = published_candidate(data.get("workflow_runs", []))
    if not candidate or candidate == current:
        return None
    comparison = fetch(f"{API}/compare/{current}...{candidate}")
    if comparison.get("status") != "ahead" or comparison.get("behind_by") != 0:
        return None
    return candidate


def replace_tag(path, expected, target):
    if not valid_sha(expected) or not valid_sha(target):
        raise UpdateError("Invalid image tag")
    original = path.read_text()
    pattern = re.compile(r"^RUNDEA_IMAGE_TAG=([^\r\n]*)$", re.M)
    matches = list(pattern.finditer(original))
    if len(matches) != 1 or matches[0].group(1) != expected:
        raise UpdateError("Protected environment changed outside updater")
    updated = pattern.sub(f"RUNDEA_IMAGE_TAG={target}", original)
    st = path.stat()
    fd, filename = tempfile.mkstemp(prefix=".platform-env-", dir=path.parent)
    try:
        with os.fdopen(fd, "w") as handle:
            os.fchmod(handle.fileno(), st.st_mode & 0o777)
            os.fchown(handle.fileno(), st.st_uid, st.st_gid)
            handle.write(updated)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(filename, path)
    finally:
        if os.path.exists(filename):
            os.unlink(filename)



def platform_history_chain(current, rows):
    """Follow only the unambiguous chain of successful local switches."""
    if not valid_sha(current):
        return []
    previous_by_target = {}
    for row in rows:
        previous, separator, target = row.partition("|")
        if separator != "|" or not valid_sha(previous) or not valid_sha(target) or previous == target:
            return []
        if target in previous_by_target and previous_by_target[target] != previous:
            return []
        previous_by_target[target] = previous
    chain = [current]
    while chain[-1] in previous_by_target:
        previous = previous_by_target[chain[-1]]
        if previous in chain:
            return []
        chain.append(previous)
    return chain

def bounded_worker_script(archive):
    if len(archive) > 512 * 1024:
        raise UpdateError("Updater bundle exceeds bound")
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:") as tar:
        members = tar.getmembers()
        if len(members) != 1 or members[0].name != "platform_updater.py" or not members[0].isreg() or not 0 < members[0].size <= 128 * 1024:
            raise UpdateError("Invalid immutable updater archive")
        data = tar.extractfile(members[0]).read(128 * 1024 + 1)
        if len(data) != members[0].size:
            raise UpdateError("Invalid updater script length")
    compile(data, "platform_updater.py", "exec")
    return data


def atomic_worker_file(path, data):
    fd, filename = tempfile.mkstemp(prefix=".worker-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            os.fchmod(handle.fileno(), 0o600)
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(filename, path)
    finally:
        if os.path.exists(filename):
            os.unlink(filename)


def secure_worker_path(path, directory=False):
    import stat
    st = path.lstat()
    return st.st_uid == 0 and not st.st_mode & 0o22 and (stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode))


def stage_worker_upgrade(path, data):
    # This is called only under the existing root-owned flock, after the
    # canonical platform release has passed verification. The stable runner
    # rolls back to .previous if the first invocation of the new worker fails.
    if not secure_worker_path(path.parent, True) or not secure_worker_path(path):
        raise UpdateError("Insecure installed worker path")
    previous = path.read_bytes()
    if len(previous) > 128 * 1024:
        raise UpdateError("Previous worker exceeds bound")
    if previous == data:
        return False
    atomic_worker_file(path.with_name("platform_updater.py.previous"), previous)
    atomic_worker_file(path.with_name(".pending-worker"), (hashlib.sha256(data).hexdigest() + "\n").encode())
    atomic_worker_file(path, data)
    return True

class Worker:
    def __init__(self, env_path, compose_path, state_dir):
        self.env_path = Path(env_path)
        self.compose = ["docker", "compose", "-f", str(compose_path)]
        self.state = Path(state_dir)
        self.current = os.environ.get("RUNDEA_IMAGE_TAG", "")
        if not valid_sha(self.current):
            raise UpdateError("Installed platform SHA is invalid")

    def run(self, args, *, tag=None, input_data=None, stdout=subprocess.PIPE, timeout=180):
        env = dict(os.environ)
        env["RUNDEA_IMAGE_TAG"] = tag or self.current
        try:
            return subprocess.run(args, input=input_data, stdout=stdout, stderr=subprocess.PIPE,
                                  env=env, timeout=timeout, check=True).stdout
        except (subprocess.SubprocessError, OSError) as exc:
            # Never publish Docker/DB stderr (can include sensitive configuration).
            raise UpdateError(f"{args[0]} operation failed or timed out") from exc

    def sql(self, query, **values):
        args = self.compose + ["exec", "-T", "postgres", "psql", "-X", "-Atq",
                                 "-v", "ON_ERROR_STOP=1", "-U", "rundea", "-d", "rundea"]
        for key, value in values.items():
            args += ["-v", f"{key}={value}"]
        result = self.run(args, input_data=query.encode(), timeout=35)
        return result.decode().strip()

    def host_status(self):
        return json.loads(self.sql("SELECT row_to_json(h) FROM platform_update_host h WHERE singleton;"))

    def active_job(self):
        result = self.sql("""SELECT row_to_json(j) FROM platform_update_jobs j
          WHERE status IN ('QUEUED','RUNNING','RECOVERY_REQUIRED') ORDER BY created_at LIMIT 1;""")
        return json.loads(result) if result else None

    def host_update(self, current, candidate=None, error=None, *, checked=False):
        if not checked:
            self.sql("UPDATE platform_update_host SET last_seen_at=now() WHERE singleton;")
            return
        self.sql("""UPDATE platform_update_host SET current_sha=:'current',
          available_sha=NULLIF(:'candidate',''), check_error=NULLIF(:'error',''),
          checked_at=now(),last_seen_at=now() WHERE singleton;""",
                 current=current, candidate=candidate or "", error=error or "")

    def image_is_running(self, service, sha):
        ids = self.run(self.compose + ["ps", "-q", service], tag=sha).decode().split()
        if len(ids) != 1 or not re.fullmatch(r"[0-9a-f]{12,64}", ids[0]):
            return False
        value = self.run(["docker", "inspect", "--format",
                          "{{.Config.Image}}|{{.State.Health.Status}}", ids[0]]).decode().strip()
        return value == f"{REGISTRY}/rundea-{service}:{sha}|healthy"

    def verify_running(self, sha):
        if not all(self.image_is_running(service, sha) for service in ("api", "web")):
            raise UpdateError("Running API/Web do not match the expected healthy platform revision")
        # The ingress health cache can lag behind a successful container start.
        deadline = time.monotonic() + 60
        while True:
            try:
                if get_json(PUBLIC_HEALTH).get("ok") is True:
                    return
            except Exception:
                pass
            if time.monotonic() >= deadline:
                raise UpdateError("Public HTTPS health check failed")
            time.sleep(3)

    def check_release(self):
        self.verify_running(self.current)
        return discover(self.current)

    def claim(self, job_id):
        return self.sql(f"""BEGIN; SET LOCAL lock_timeout='10s';
          SELECT pg_advisory_xact_lock(72616370125::bigint);
          UPDATE platform_update_jobs SET status='RUNNING',phase='PREPARING',updated_at=now()
          WHERE id=:'job'::uuid AND status='QUEUED' AND NOT ({ACTIVE}) RETURNING id;
          COMMIT;""", job=job_id).strip() == job_id

    def phase(self, job_id, phase, status="RUNNING", error=""):
        self.sql("""UPDATE platform_update_jobs SET status=:'status',phase=:'phase',
          error=NULLIF(:'error',''),updated_at=now() WHERE id=:'job'::uuid;""",
                 job=job_id, phase=phase, status=status, error=error)
        self.host_update(self.current)

    def snapshot(self, job_id):
        backup = self.state / "backups" / job_id
        backup.mkdir(parents=True, mode=0o700, exist_ok=False)
        shutil.copy2(self.env_path, backup / "staging.env")
        os.chmod(backup / "staging.env", 0o600)
        dump = backup / "database.dump"
        with dump.open("xb") as output:
            os.chmod(dump, 0o600)
            self.run(self.compose + ["exec", "-T", "postgres", "pg_dump", "-U", "rundea",
                                     "-d", "rundea", "-Fc"], stdout=output, timeout=600)
        if dump.stat().st_size == 0:
            raise UpdateError("Database checkpoint is empty")
        # Import no data: pg_restore --list verifies the custom-format archive.
        with dump.open("rb") as source:
            result = subprocess.run(self.compose + ["exec", "-T", "postgres", "pg_restore", "--list"],
                                    stdin=source, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                                    timeout=120, check=False)
        if result.returncode:
            raise UpdateError("Database checkpoint validation failed")

    def pull(self, target):
        self.run(self.compose + ["pull", "api", "web"], tag=target, timeout=900)
        for service in ("api", "web"):
            label = self.run(["docker", "image", "inspect", "--format",
                              '{{index .Config.Labels "org.opencontainers.image.revision"}}',
                              f"{REGISTRY}/rundea-{service}:{target}"]).decode().strip()
            if label != target:
                raise UpdateError("Published image revision label does not match the requested commit")

    def start_pair(self, sha):
        for service in ("api", "web"):
            self.run(self.compose + ["up", "-d", "--no-deps", "--wait", "--wait-timeout", "180", service],
                     tag=sha, timeout=240)

    def rollback(self, job):
        previous, target = job["previous_sha"], job["target_sha"]
        self.phase(job["id"], "ROLLBACK")
        if self.current == target:
            replace_tag(self.env_path, target, previous)
            self.current = previous
        elif self.current != previous:
            raise UpdateError("Unexpected platform revision; manual recovery required")
        self.start_pair(previous)
        self.verify_running(previous)
        self.host_update(previous, checked=True, error="Update rolled back; inspect checkpoint before retry")
        self.phase(job["id"], "DONE", "ROLLED_BACK", "New platform failed; previous API/Web restored. Database checkpoint retained.")

    def recover(self, job):
        if job["phase"] == "PREPARING":
            self.phase(job["id"], "DONE", "FAILED", "Updater interrupted before switching images")
            return
        try:
            self.rollback(job)
        except Exception:
            self.phase(job["id"], "ROLLBACK", "RECOVERY_REQUIRED",
                       "Automatic image rollback could not be verified. Database checkpoint retained; operator recovery required.")

    def retain_successful_checkpoints(self):
        # Only our own successfully completed jobs; never prune Docker or
        # backups of failed/recovered operations.
        ids = self.sql("""SELECT id FROM platform_update_jobs WHERE status='SUCCEEDED'
          ORDER BY created_at DESC OFFSET 3;""").splitlines()
        for job_id in ids:
            try:
                if str(uuid.UUID(job_id)) == job_id:
                    candidate = self.state / "backups" / job_id
                    if candidate.is_dir() and not candidate.is_symlink():
                        shutil.rmtree(candidate)
            except (ValueError, OSError):
                pass


    def retain_successful_platform_images(self):
        # Run under the host worker's flock, only after a verified successful
        # switch. Never prune by age alone, delete external images or force rm.
        host = self.host_status()
        if host.get("current_sha") != self.current or self.active_job():
            return 0
        available = host.get("available_sha")
        if available is not None and not valid_sha(available):
            return 0
        chain = platform_history_chain(self.current, self.sql("""
          SELECT previous_sha || '|' || target_sha FROM platform_update_jobs
          WHERE status='SUCCEEDED' ORDER BY created_at DESC,id DESC LIMIT 128;
        """).splitlines())
        if len(chain) < 4:
            return 0
        protected = set(chain[:3])
        if available:
            protected.add(available)
        image_id = re.compile(r"sha256:[0-9a-f]{64}\Z")
        tag_pattern = re.compile(re.escape(REGISTRY) + r"/rundea-(api|web):([0-9a-f]{40})\Z")
        metadata_format = '{{.Id}}|{{index .Config.Labels "org.opencontainers.image.revision"}}'

        def identity(tag, revision):
            try:
                value = self.run(["docker", "image", "inspect", "--format", metadata_format,
                                  tag]).decode().strip()
            except UpdateError:
                return None
            actual, separator, label = value.partition("|")
            return actual if separator and image_id.fullmatch(actual) and label == revision else None

        def references():
            ids = self.run(["docker", "ps", "-aq", "--no-trunc"]).decode().split()
            if len(ids) > 1024 or any(not re.fullmatch(r"[0-9a-f]{64}", value) for value in ids):
                raise UpdateError("Incomplete container reference inventory")
            if not ids:
                return set()
            refs = self.run(["docker", "inspect", "--type", "container", "--format",
                             "{{.Image}}", *ids]).decode().splitlines()
            if len(refs) != len(ids) or any(not image_id.fullmatch(value) for value in refs):
                raise UpdateError("Incomplete container reference inventory")
            return set(refs)

        # Both images of all three rollback revisions must still exist and
        # carry the exact revision label. Confirm the healthy running pair
        # actually uses the current image IDs, not merely the expected tags.
        protected_ids = set()
        for revision in chain[:3]:
            for service in ("api", "web"):
                tag = f"{REGISTRY}/rundea-{service}:{revision}"
                actual = identity(tag, revision)
                if not actual:
                    return 0
                protected_ids.add(actual)
                if revision == self.current:
                    ids = self.run(self.compose + ["ps", "-q", service]).decode().split()
                    if len(ids) != 1 or not re.fullmatch(r"[0-9a-f]{12,64}", ids[0]):
                        return 0
                    running = self.run(["docker", "inspect", "--type", "container", "--format",
                                        "{{.Image}}|{{.State.Health.Status}}", ids[0]]).decode().strip()
                    if running != f"{actual}|healthy":
                        return 0

        # Listing is bounded and exact; don't inspect/remove untagged layers,
        # failed/pending/unknown releases, base images or application artifacts.
        old = set(chain[3:]) - protected
        listing = self.run(["docker", "image", "ls", "--no-trunc", "--format",
                            "{{.Repository}}:{{.Tag}}|{{.ID}}"]).decode().splitlines()
        if len(listing) > 1024:
            return 0
        candidates = []
        seen = set()
        for row in listing:
            tag, sep, actual = row.partition("|")
            match = tag_pattern.fullmatch(tag)
            if not match or match[2] not in old:
                continue
            if not sep or not image_id.fullmatch(actual) or tag in seen:
                return 0
            seen.add(tag)
            if actual not in protected_ids and identity(tag, match[2]) == actual:
                candidates.append((tag, actual, match[2]))

        removed = 0
        for tag, actual, revision in candidates[:64]:
            # Recheck all running and stopped containers before each removal;
            # do not remove by image ID, force, or prune volumes/build cache.
            if actual in references() or identity(tag, revision) != actual:
                continue
            try:
                self.run(["docker", "image", "rm", tag])
                removed += 1
            except UpdateError:
                # Docker may reject a concurrent reference. Do not retry
                # with --force and do not roll back a healthy platform.
                continue
        return removed


    def sync_verified_worker(self, target):
        installed = Path("/usr/local/lib/rundea-platform-updater/platform_updater.py")
        # Test/development scripts and noncanonical installations never modify
        # system files. The installed wrapper must already support rollback.
        if Path(__file__).resolve() != installed or not valid_sha(target):
            return False
        if not secure_worker_path(installed.parent, True) or not secure_worker_path(installed):
            raise UpdateError("Insecure installed worker")
        runner = installed.with_name("RUN_PLATFORM_UPDATER.sh")
        if not secure_worker_path(runner) or b".pending-worker" not in runner.read_bytes():
            raise UpdateError("Upgrade stable worker runner via Agent first")
        tag = f"{REGISTRY}/rundea-api:{target}"
        value = self.run(["docker", "image", "inspect", "--format",
                          '{{.Id}}|{{index .Config.Labels "org.opencontainers.image.revision"}}', tag]).decode().strip()
        identity, sep, revision = value.partition("|")
        if not sep or not re.fullmatch(r"sha256:[0-9a-f]{64}", identity) or revision != target:
            raise UpdateError("Canonical API image identity not verified")
        ids = self.run(self.compose + ["ps", "-q", "api"], tag=target).decode().split()
        if len(ids) != 1 or not re.fullmatch(r"[0-9a-f]{12,64}", ids[0]):
            raise UpdateError("Canonical API container not found")
        running = self.run(["docker", "inspect", "--format", "{{.Image}}|{{.State.Health.Status}}", ids[0]]).decode().strip()
        if running != identity + "|healthy":
            raise UpdateError("Canonical API is not healthy at exact image identity")
        isolated = self.run(["docker", "create", "--network", "none", "--read-only", "--entrypoint", "/bin/false", identity]).decode().strip()
        if not re.fullmatch(r"[0-9a-f]{64}", isolated):
            raise UpdateError("Invalid isolated updater container")
        try:
            data = bounded_worker_script(self.run(["docker", "cp", isolated + ":/app/infra/live/platform_updater.py", "-"]))
        finally:
            try:
                self.run(["docker", "container", "rm", isolated])
            except UpdateError:
                pass
        return stage_worker_upgrade(installed, data)

    def update(self, job):
        job_id = str(uuid.UUID(job["id"]))
        previous, target = job["previous_sha"], job["target_sha"]
        if not valid_sha(previous) or not valid_sha(target) or previous == target:
            self.phase(job_id, "DONE", "FAILED", "Invalid update request")
            return
        if not self.claim(job_id):
            return
        switched = False
        try:
            if previous != self.current or self.check_release() != target:
                raise UpdateError("Release changed or is no longer a verified forward update")
            docker_root = self.run(["docker", "info", "--format", "{{.DockerRootDir}}"]).decode().strip()
            if min(shutil.disk_usage(docker_root).free, shutil.disk_usage(self.state).free) < 3 * 1024**3:
                raise UpdateError("Insufficient disk space (3 GiB minimum)")
            self.pull(target)
            if min(shutil.disk_usage(docker_root).free, shutil.disk_usage(self.state).free) < 2 * 1024**3:
                raise UpdateError("Insufficient disk space after image pull (2 GiB minimum)")
            self.snapshot(job_id)
            self.phase(job_id, "SWITCHING")
            switched = True
            replace_tag(self.env_path, previous, target)
            self.current = target
            self.start_pair(target)
            self.phase(job_id, "VERIFYING")
            self.verify_running(target)
            self.host_update(target, checked=True)
            self.phase(job_id, "DONE", "SUCCEEDED")
        except Exception as exc:
            if switched:
                self.recover({**job, "phase": "SWITCHING"})
            else:
                message = str(exc) if isinstance(exc, UpdateError) else "Preflight or checkpoint failed"
                self.phase(job_id, "DONE", "FAILED", message)
        else:
            try:
                self.retain_successful_checkpoints()
            except Exception:
                pass
            try:
                self.sync_verified_worker(target)
            except Exception:
                print("Platform worker upgrade deferred; current worker preserved", file=sys.stderr)
            try:
                removed = self.retain_successful_platform_images()
                if removed:
                    print(f"Platform retention removed {removed} verified historical image tags", file=sys.stderr)
            except Exception:
                print("Platform image retention deferred; no forced removal was attempted", file=sys.stderr)

    def tick(self, retry_recovery=False):
        self.host_update(self.current)
        job = self.active_job()
        if job:
            if job["status"] == "RECOVERY_REQUIRED":
                if retry_recovery:
                    self.recover(job)
                return
            if job["status"] == "RUNNING":
                self.recover(job)
                return
            age = datetime.now(timezone.utc) - datetime.fromisoformat(job["created_at"])
            if age.total_seconds() > 1800:
                self.phase(job["id"], "DONE", "FAILED", "Update request expired while waiting for an idle platform")
                return
            self.update(job)
            return
        host = self.host_status()
        last = host.get("checked_at")
        if host.get("current_sha") == self.current and last:
            age = datetime.now(timezone.utc) - datetime.fromisoformat(last)
            if age.total_seconds() < 600:
                return
        try:
            self.host_update(self.current, self.check_release(), checked=True)
        except Exception as exc:
            message = str(exc) if isinstance(exc, UpdateError) else "Release check unavailable; retry later"
            self.host_update(self.current, error=message, checked=True)


if __name__ == "__main__":
    if len(sys.argv) not in (4, 5) or (len(sys.argv) == 5 and sys.argv[4] != "--retry-recovery"):
        sys.exit("usage: platform_updater.py ENV_FILE COMPOSE_FILE STATE_DIRECTORY [--retry-recovery]")
    try:
        Worker(*sys.argv[1:4]).tick(retry_recovery=len(sys.argv) == 5)
    except Exception:
        # The durable database job is recovered on the next timer activation.
        sys.exit("Platform updater could not complete this tick; see host status or retry.")
