"""Generic atomic live-status.json emitter and auto-launcher for icm-monitor."""
import json
import os
import socket
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone
from .issues import resolve_stage_issues, upsert_issue, write_issues_report


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _parse_iso(ts):
    if not ts:
        return None
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        return None


def _elapsed_sec(start_iso, end_iso):
    s = _parse_iso(start_iso)
    e = _parse_iso(end_iso)
    if not s or not e:
        return 0
    return max(0, round((e - s).total_seconds()))


def _is_icm_monitor(port, repo_root):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=0.4) as resp:
            if resp.status != 200:
                return False
            data = json.loads(resp.read().decode("utf-8"))
            if data.get("service") != "icm-monitor":
                return False
            return os.path.realpath(data.get("repoRoot") or "") == os.path.realpath(repo_root)
    except Exception:
        return False


def ensure_monitor_running(
    *,
    repo_root=".",
    pipeline_id="default",
    target_id="default",
    command=None,
    port=4173,
    log_fn=None,
):
    """Auto-start icm-monitor on a free port (127.0.0.1) and open the browser if enabled."""
    abs_root = os.path.abspath(repo_root)
    cmd = list(command or ["icm-monitor"])
    chosen_port = None
    for candidate in range(port, port + 10):
        if _is_icm_monitor(candidate, abs_root):
            chosen_port = candidate
            break
        occupied = False
        try:
            with socket.create_connection(("127.0.0.1", candidate), timeout=0.25):
                occupied = True
        except OSError:
            occupied = False
        if occupied:
            continue
        try:
            subprocess.Popen(
                cmd + ["--root", abs_root, "--port", str(candidate), "--pipeline", pipeline_id, "--target", target_id, "--no-open"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
                close_fds=True,
            )
        except OSError as exc:
            if log_fn:
                log_fn(f"Warning: could not auto-start icm-monitor: {exc}")
            return None
        for _ in range(15):
            if _is_icm_monitor(candidate, abs_root):
                chosen_port = candidate
                break
            time.sleep(0.1)
        if chosen_port is not None:
            break

    if chosen_port is None:
        return None

    url = f"http://127.0.0.1:{chosen_port}/?pipeline={pipeline_id}&target={target_id}"
    if sys.platform == "darwin" and os.environ.get("ICM_NO_OPEN") != "1":
        try:
            subprocess.Popen(["open", url], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True)
        except OSError:
            pass
    if log_fn:
        log_fn(f"Live monitor: {url}")
    return url


class StatusEmitter:
    """Atomically writes live-status.json (schemaVersion 2) for icm-monitor."""

    def __init__(
        self,
        *,
        status_path,
        target_id="default",
        pipeline_id="default",
        total_stages=None,
        issues_report_path=None,
        check_pattern="{stage}-check.md",
        max_tokens=None,
        tokens_fn=None,
    ):
        self.path = status_path
        self.state_dir = os.path.dirname(status_path) or "."
        self.target_id = target_id
        self.pipeline_id = pipeline_id
        self.total_stages = total_stages
        self.issues_report_path = issues_report_path or os.path.join(self.state_dir, "issues-report.md")
        self.check_pattern = check_pattern
        self._tokens_fn = tokens_fn
        now = now_iso()

        prior_started_at = now
        prior_paused_sec = 0
        prior_metrics = []
        prior_events = []
        prior_workers = 0
        prior_issues = []
        if os.path.exists(self.path):
            try:
                with open(self.path, "r", encoding="utf-8") as fh:
                    prev = json.load(fh)
                prior_started_at = prev.get("startedAt") or now
                prior_paused_sec = int(prev.get("pausedDurationSec") or 0)
                if prev.get("status") == "paused" and prev.get("pausedAt"):
                    prior_paused_sec += _elapsed_sec(prev["pausedAt"], now)
                if isinstance(prev.get("stageMetrics"), list):
                    prior_metrics = [m for m in prev["stageMetrics"] if isinstance(m, dict) and m.get("stage")]
                if isinstance(prev.get("events"), list):
                    prior_events = prev["events"][-30:]
                if isinstance(prev.get("issues"), list):
                    prior_issues = [i for i in prev["issues"] if isinstance(i, dict) and i.get("summary")]
                prior_workers = int(prev.get("workersRun") or 0)
            except (OSError, ValueError, TypeError):
                pass

        self._workers_total = prior_workers
        self.state = {
            "schemaVersion": 2,
            "pipelineId": pipeline_id,
            "targetId": target_id,
            "status": "running",
            "currentStage": None,
            "activeStages": [],
            "startedAt": prior_started_at,
            "updatedAt": now,
            "finishedAt": None,
            "pausedAt": None,
            "pausedDurationSec": prior_paused_sec,
            "maxTokens": max_tokens,
            "workersRun": self._workers_total,
            "tokensSnapshot": None,
            "message": "Initializing pipeline...",
            "workers": [],
            "stageMetrics": prior_metrics,
            "events": prior_events,
            "issues": prior_issues,
            "proposal": None,
            "summary": None,
        }

    def _flush(self):
        self.state["updatedAt"] = now_iso()
        self.state["workersRun"] = self._workers_total
        if self._tokens_fn:
            try:
                raw = self._tokens_fn()
                if isinstance(raw, dict):
                    total = raw.get("total_tokens")
                    if total is None:
                        parts = [raw.get("input_tokens"), raw.get("output_tokens"), raw.get("cache_read_tokens")]
                        total = sum(int(p) for p in parts if p is not None) if any(p is not None for p in parts) else None
                    if total is not None:
                        self.state["tokensSnapshot"] = {
                            "total": int(total),
                            "breakdown": {
                                "input": int(raw.get("input_tokens") or 0),
                                "output": int(raw.get("output_tokens") or 0),
                                "cacheRead": int(raw.get("cache_read_tokens") or 0),
                            },
                        }
                elif raw is not None:
                    self.state["tokensSnapshot"] = {"total": int(raw), "breakdown": None}
            except Exception:
                pass
        os.makedirs(self.state_dir, exist_ok=True)
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(self.state, fh, indent=2)
        os.replace(tmp, self.path)

    def _check_passed(self, stage):
        p = os.path.join(self.state_dir, self.check_pattern.replace("{stage}", stage))
        if not os.path.exists(p):
            return False
        try:
            with open(p, "r", encoding="utf-8") as fh:
                return fh.readline().strip().lower().startswith("pass")
        except OSError:
            return False

    def stage_start(self, stage):
        if stage not in self.state["activeStages"]:
            self.state["activeStages"].append(stage)
        prior_sec = 0
        attempts = 1
        for m in self.state["stageMetrics"]:
            if m["stage"] == stage and m.get("durationSec"):
                prior_sec += int(m["durationSec"])
                attempts = int(m.get("attempts") or 1) + 1
        self.state["stageMetrics"] = [m for m in self.state["stageMetrics"] if m["stage"] != stage]
        self.state["stageMetrics"].append({
            "stage": stage,
            "startedAt": now_iso(),
            "endedAt": None,
            "durationSec": prior_sec or None,
            "priorDurationSec": prior_sec,
            "attempts": attempts,
            "status": "running",
        })
        self.event(f"Starting {stage}", status="running", stage=stage)

    def stage_end(self, stage, status="pass"):
        now = now_iso()
        if stage in self.state["activeStages"]:
            self.state["activeStages"].remove(stage)
        for m in reversed(self.state["stageMetrics"]):
            if m["stage"] == stage:
                m["endedAt"] = now
                prior_sec = int(m.get("priorDurationSec") or 0)
                m["durationSec"] = prior_sec + _elapsed_sec(m["startedAt"], now)
                m["status"] = status
                break
        if status == "pass":
            resolve_stage_issues(self.state["issues"], stage, at=now)
            write_issues_report(self.issues_report_path, self.target_id, self.state["issues"])
        self._flush()

    def stage_skipped(self, stage):
        now = now_iso()
        prior_pass = self._check_passed(stage)
        self.state["stageMetrics"] = [m for m in self.state["stageMetrics"] if m["stage"] != stage]
        self.state["stageMetrics"].append({
            "stage": stage,
            "startedAt": now,
            "endedAt": now,
            "durationSec": None if prior_pass else 0,
            "status": "prior" if prior_pass else "skipped",
        })
        resolve_stage_issues(self.state["issues"], stage, at=now)
        write_issues_report(self.issues_report_path, self.target_id, self.state["issues"])
        self._flush()

    def worker_start(self, name, stage=None):
        self._workers_total += 1
        self.state["workers"] = [w for w in self.state["workers"] if w["name"] != name]
        self.state["workers"].append({"name": name, "stage": stage or self.state["currentStage"] or "", "status": "running", "startedAt": now_iso()})
        self._flush()

    def worker_done(self, name, status="done"):
        for w in self.state["workers"]:
            if w["name"] == name:
                w["status"] = status
                w["endedAt"] = now_iso()
        self._flush()

    def record_issue(self, stage, summary, *, severity="error", target="", status="fixed", key=None):
        upsert_issue(self.state["issues"], stage=stage, summary=summary, severity=severity, target=target, status=status, key=key, at=now_iso())
        write_issues_report(self.issues_report_path, self.target_id, self.state["issues"])
        self._flush()

    def set_proposal(self, proposal):
        self.state["proposal"] = proposal
        self._flush()

    def _build_summary(self, outcome, next_action):
        finished = self.state.get("finishedAt") or now_iso()
        total_sec = _elapsed_sec(self.state["startedAt"], finished)
        paused_sec = int(self.state.get("pausedDurationSec") or 0)
        passed = sum(1 for m in self.state["stageMetrics"] if m.get("status") in ("pass", "warn", "prior", "skipped"))
        fixed = [i for i in self.state["issues"] if i.get("status") == "fixed"]
        snap = self.state.get("tokensSnapshot") or {}
        return {
            "outcome": outcome,
            "totalDurationSec": total_sec,
            "pausedDurationSec": paused_sec,
            "activeDurationSec": max(0, total_sec - paused_sec),
            "completedStagesCount": passed,
            "totalStages": self.total_stages if self.total_stages is not None else len(self.state["stageMetrics"]),
            "workersRun": self._workers_total,
            "totalTokens": snap.get("total"),
            "tokenBreakdown": snap.get("breakdown"),
            "maxTokens": self.state["maxTokens"],
            "issuesFixedCount": len(fixed),
            "nextAction": next_action,
            "proposal": self.state.get("proposal"),
            "stageMetrics": self.state["stageMetrics"],
        }

    def event(self, message, *, status=None, stage=None):
        now = now_iso()
        if status is not None:
            self.state["status"] = status
        if stage is not None:
            self.state["currentStage"] = stage
        self.state["message"] = message
        self.state["events"].append({"at": now, "stage": stage or self.state["currentStage"] or "", "message": message})
        self.state["events"] = self.state["events"][-40:]
        if status == "paused":
            self.state["pausedAt"] = now
        elif status == "running":
            self.state["pausedAt"] = None
        elif status in ("completed", "failed"):
            self.state["finishedAt"] = now
            self.state["activeStages"] = []
            self.state["summary"] = self._build_summary(status, message)
        self._flush()
