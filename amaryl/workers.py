"""Pluggable `[workers]` adapter contract and built-in adapters for Amaryl.

Defines a thin 3-verb JSON stdin/stdout contract (`launch`, `status`, `stop`) so
Amaryl can dispatch and observe workers without embedding a fleet scheduler:

- `local` (default): isolated git worktrees + stock `bd` + local runner command.
- `command`: external subprocess executables exchanging JSON on stdin/stdout
  (e.g., an organization's custom worker-pool launcher shim).
"""

from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import urllib.error
import urllib.request
import uuid
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Protocol, Sequence

from .config import BoardConfig, DEFAULT_TIMEZONE, resolved_agent_browser

VALID_WORKER_ADAPTERS: frozenset[str] = frozenset({"local", "command", "colab"})
VALID_WORKER_STATES: frozenset[str] = frozenset({"running", "done", "failed", "stalled"})
_SAFE_SLUG_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _sanitized_env(timezone: str = DEFAULT_TIMEZONE, browser: str = "") -> dict[str, str]:
    """Subprocess env with interactive founder write tokens stripped.

    TZ is the founder's clock, not the host VM's, so a spawned agent's notion of
    "now" matches what the founder sees. BROWSER is likewise the founder's when one
    is configured: `browser` is a `[board] browser` value, handed to the worker only
    when that program is installed, so a URL the worker opens lands on the founder's
    device and never on a BROWSER that names nothing.
    """
    env = dict(os.environ)
    env.pop("BDX_BOARD_TOKEN", None)
    env["TZ"] = (timezone or DEFAULT_TIMEZONE).strip() or DEFAULT_TIMEZONE
    found = resolved_agent_browser(browser)
    if found:
        env["BROWSER"] = found
    return env


def _safe_slug(value: str) -> str:
    cleaned = _SAFE_SLUG_RE.sub("-", (value or "").strip()).strip("-.")
    return cleaned or "work"


@dataclass(frozen=True, slots=True)
class WorkerLaunchRequest:
    bead_id: str
    repo: str
    prompt: str
    verify: str | None = None

    def to_payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "bead_id": self.bead_id,
            "repo": self.repo,
            "prompt": self.prompt,
        }
        if self.verify:
            payload["verify"] = self.verify
        return payload


@dataclass(frozen=True, slots=True)
class WorkerLaunchResult:
    ok: bool
    session_id: str = ""
    worktree: str = ""
    remote: bool = False
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        out = asdict(self)
        if out["error"] is None:
            out.pop("error")
        return out


@dataclass(frozen=True, slots=True)
class WorkerStatusItem:
    session_id: str
    bead_id: str
    state: str
    pr_url: str | None = None

    def to_dict(self) -> dict[str, Any]:
        out = asdict(self)
        if out["pr_url"] is None:
            out.pop("pr_url")
        return out


@dataclass(frozen=True, slots=True)
class WorkerStopResult:
    ok: bool
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        out = asdict(self)
        if out["error"] is None:
            out.pop("error")
        return out


class WorkerAdapter(Protocol):
    """Minimal 3-verb contract every Amaryl worker adapter implements."""

    def launch(self, req: WorkerLaunchRequest) -> WorkerLaunchResult: ...
    def status(self) -> list[WorkerStatusItem]: ...
    def stop(self, session_id: str) -> WorkerStopResult: ...


def validate_launch_payload(data: Any) -> WorkerLaunchResult:
    """Validate a raw JSON object from a `launch` adapter response fail-closed."""
    if not isinstance(data, dict):
        return WorkerLaunchResult(ok=False, error="adapter launch response must be a JSON object")
    ok = bool(data.get("ok"))
    session_id = str(data.get("session_id") or "").strip()
    worktree = str(data.get("worktree") or "").strip()
    remote = bool(data.get("remote", False))
    error = str(data.get("error")).strip() if data.get("error") is not None else None
    if ok and (not session_id or not worktree):
        return WorkerLaunchResult(
            ok=False,
            error="adapter launch returned ok=true without required session_id and worktree",
        )
    if not ok and not error:
        error = "adapter launch failed without error detail"
    return WorkerLaunchResult(
        ok=ok,
        session_id=session_id,
        worktree=worktree,
        remote=remote,
        error=error if not ok else None,
    )


def validate_status_payload(data: Any) -> list[WorkerStatusItem]:
    """Validate a raw JSON list from a `status` adapter response."""
    if not isinstance(data, list):
        raise ValueError("adapter status response must be a JSON list")
    items: list[WorkerStatusItem] = []
    for raw in data:
        if not isinstance(raw, dict):
            raise ValueError("adapter status entry must be a JSON object")
        session_id = str(raw.get("session_id") or "").strip()
        bead_id = str(raw.get("bead_id") or "").strip()
        state = str(raw.get("state") or "").strip().lower()
        if not session_id or not bead_id:
            raise ValueError("adapter status entry requires non-empty session_id and bead_id")
        if state not in VALID_WORKER_STATES:
            raise ValueError(f"invalid worker state {state!r}; expected one of {sorted(VALID_WORKER_STATES)}")
        pr_url_raw = raw.get("pr_url")
        pr_url = str(pr_url_raw).strip() if pr_url_raw else None
        items.append(WorkerStatusItem(session_id=session_id, bead_id=bead_id, state=state, pr_url=pr_url))
    return items


def validate_stop_payload(data: Any) -> WorkerStopResult:
    """Validate a raw JSON object from a `stop` adapter response."""
    if not isinstance(data, dict):
        return WorkerStopResult(ok=False, error="adapter stop response must be a JSON object")
    ok = bool(data.get("ok"))
    error = str(data.get("error")).strip() if data.get("error") is not None else None
    if not ok and not error:
        error = "adapter stop failed without error detail"
    return WorkerStopResult(ok=ok, error=None if ok else error)


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    try:
        stat_text = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
        rparen = stat_text.rfind(")")
        if rparen != -1 and stat_text[rparen + 2 : rparen + 3] == "Z":
            return False
    except OSError:
        pass
    return True


class LocalWorktreeWorkerAdapter:
    """Built-in stock adapter: isolated git worktrees + local runner process."""

    def __init__(
        self,
        *,
        base_dir: Path,
        state_file: Path,
        max_parallel: int = 2,
        runner_cmd: Sequence[str] | None = None,
        timezone: str = DEFAULT_TIMEZONE,
        browser: str = "",
    ) -> None:
        self.timezone = timezone
        self.browser = browser
        self.base_dir = base_dir.expanduser()
        self.state_file = state_file.expanduser()
        self.max_parallel = max(1, int(max_parallel))
        self.runner_cmd = [str(x) for x in (runner_cmd or []) if str(x).strip()]

    def _load_records(self) -> dict[str, dict[str, Any]]:
        if not self.state_file.is_file():
            return {}
        try:
            raw = json.loads(self.state_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {}
        return raw if isinstance(raw, dict) else {}

    def _save_records(self, records: dict[str, dict[str, Any]]) -> None:
        self.state_file.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.state_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(records, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, self.state_file)

    def _refresh_state(self, records: dict[str, dict[str, Any]]) -> bool:
        changed = False
        for rec in records.values():
            if rec.get("state") != "running":
                continue
            pid = int(rec.get("pid") or 0)
            if pid > 0 and not _pid_alive(pid):
                exit_file = Path(str(rec.get("exit_file") or ""))
                code: int | None = None
                if exit_file.is_file():
                    try:
                        code = int(exit_file.read_text(encoding="utf-8").strip())
                    except (OSError, ValueError):
                        code = None
                rec["state"] = "done" if code == 0 else "failed"
                rec["updated_at"] = _utc_now_iso()
                changed = True
        return changed

    def _resolve_repo_path(self, repo: str) -> Path | None:
        cand = Path(repo).expanduser()
        if cand.is_dir() and (cand / ".git").exists():
            return cand.resolve()
        return None

    def launch(self, req: WorkerLaunchRequest) -> WorkerLaunchResult:
        bead_id = (req.bead_id or "").strip()
        repo_raw = (req.repo or "").strip()
        prompt = (req.prompt or "").strip()
        if not bead_id:
            return WorkerLaunchResult(ok=False, error="bead_id is required")
        if not repo_raw:
            return WorkerLaunchResult(ok=False, error="repo path is required")
        if not prompt:
            return WorkerLaunchResult(ok=False, error="prompt is required")

        repo_path = self._resolve_repo_path(repo_raw)
        if repo_path is None:
            return WorkerLaunchResult(ok=False, error=f"repo is not a local git repository: {repo_raw}")

        records = self._load_records()
        if self._refresh_state(records):
            self._save_records(records)
        running_count = sum(1 for r in records.values() if r.get("state") == "running")
        if running_count >= self.max_parallel:
            return WorkerLaunchResult(
                ok=False,
                error=f"local worker capacity reached ({running_count}/{self.max_parallel} running)",
            )

        session_id = f"local-{uuid.uuid4().hex[:10]}"
        wt_dir = self.base_dir / _safe_slug(bead_id) / repo_path.name
        branch_name = f"amaryl/{_safe_slug(bead_id)}-{session_id[-6:]}"
        wt_dir.parent.mkdir(parents=True, exist_ok=True)

        if not (wt_dir / ".git").exists():
            proc = subprocess.run(
                ["git", "-C", str(repo_path), "worktree", "add", "-b", branch_name, str(wt_dir), "HEAD"],
                capture_output=True,
                text=True,
                env=_sanitized_env(self.timezone, self.browser),
                check=False,
            )
            if proc.returncode != 0:
                err = (proc.stderr or proc.stdout).strip() or f"git worktree add exited {proc.returncode}"
                return WorkerLaunchResult(ok=False, error=err)

        log_dir = self.state_file.parent / "local-worker-logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        log_file = log_dir / f"{session_id}.log"
        exit_file = log_dir / f"{session_id}.exit"

        cmd = list(self.runner_cmd) if self.runner_cmd else ["opencode", "run", prompt]
        if self.runner_cmd:
            cmd = [
                tok.replace("{prompt}", prompt)
                .replace("{bead_id}", bead_id)
                .replace("{worktree}", str(wt_dir))
                .replace("{verify}", req.verify or "")
                for tok in cmd
            ]

        env = _sanitized_env(self.timezone, self.browser)
        env["AMARYL_BEAD_ID"] = bead_id
        env["AMARYL_WORKTREE"] = str(wt_dir)
        env["AMARYL_PROMPT"] = prompt
        if req.verify:
            env["AMARYL_VERIFY"] = req.verify

        try:
            with log_file.open("ab") as lf:
                child = subprocess.Popen(
                    cmd,
                    cwd=str(wt_dir),
                    stdout=lf,
                    stderr=subprocess.STDOUT,
                    env=env,
                    start_new_session=True,
                )
        except OSError as exc:
            return WorkerLaunchResult(ok=False, error=f"failed to start local worker command: {exc}")

        records[session_id] = {
            "session_id": session_id,
            "bead_id": bead_id,
            "repo": str(repo_path),
            "worktree": str(wt_dir),
            "pid": child.pid,
            "state": "running",
            "remote": False,
            "log_file": str(log_file),
            "exit_file": str(exit_file),
            "created_at": _utc_now_iso(),
            "updated_at": _utc_now_iso(),
        }
        self._save_records(records)
        return WorkerLaunchResult(
            ok=True,
            session_id=session_id,
            worktree=str(wt_dir),
            remote=False,
        )

    def status(self) -> list[WorkerStatusItem]:
        records = self._load_records()
        if self._refresh_state(records):
            self._save_records(records)
        out: list[WorkerStatusItem] = []
        for sid, rec in sorted(records.items()):
            state = str(rec.get("state") or "failed")
            if state not in VALID_WORKER_STATES:
                state = "failed"
            out.append(
                WorkerStatusItem(
                    session_id=sid,
                    bead_id=str(rec.get("bead_id") or ""),
                    state=state,
                    pr_url=str(rec["pr_url"]) if rec.get("pr_url") else None,
                )
            )
        return out

    def stop(self, session_id: str) -> WorkerStopResult:
        sid = (session_id or "").strip()
        if not sid:
            return WorkerStopResult(ok=False, error="session_id is required")
        records = self._load_records()
        rec = records.get(sid)
        if not rec:
            return WorkerStopResult(ok=False, error=f"unknown worker session: {sid}")
        pid = int(rec.get("pid") or 0)
        if pid > 0 and _pid_alive(pid):
            try:
                os.killpg(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            except OSError:
                try:
                    os.kill(pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
        rec["state"] = "done"
        rec["updated_at"] = _utc_now_iso()
        self._save_records(records)
        return WorkerStopResult(ok=True)


class CommandWorkerAdapter:
    """External subprocess adapter implementing the 3-verb JSON stdin/stdout contract."""

    def __init__(
        self,
        *,
        launch_cmd: Sequence[str],
        status_cmd: Sequence[str],
        stop_cmd: Sequence[str],
        timeout_seconds: float = 30.0,
        timezone: str = DEFAULT_TIMEZONE,
        browser: str = "",
    ) -> None:
        self.timezone = timezone
        self.browser = browser
        self.launch_cmd = [str(x) for x in launch_cmd if str(x).strip()]
        self.status_cmd = [str(x) for x in status_cmd if str(x).strip()]
        self.stop_cmd = [str(x) for x in stop_cmd if str(x).strip()]
        self.timeout_seconds = max(1.0, float(timeout_seconds))

    def _run_json(self, cmd: list[str], payload: dict[str, Any]) -> tuple[bool, Any, str]:
        if not cmd:
            return False, None, "worker command is not configured"
        try:
            proc = subprocess.run(
                cmd,
                input=json.dumps(payload),
                capture_output=True,
                text=True,
                timeout=self.timeout_seconds,
                env=_sanitized_env(self.timezone, self.browser),
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            return False, None, f"worker adapter command failed: {exc}"
        stdout = (proc.stdout or "").strip()
        if not stdout:
            err = (proc.stderr or "").strip() or f"adapter exited {proc.returncode} with empty stdout"
            return False, None, err
        try:
            parsed = json.loads(stdout)
        except json.JSONDecodeError as exc:
            return False, None, f"adapter returned invalid JSON: {exc}"
        if proc.returncode != 0 and isinstance(parsed, dict) and parsed.get("ok") is False:
            return True, parsed, ""
        if proc.returncode != 0:
            err = (proc.stderr or stdout).strip()[:240]
            return False, parsed, f"adapter exited {proc.returncode}: {err}"
        return True, parsed, ""

    def launch(self, req: WorkerLaunchRequest) -> WorkerLaunchResult:
        if not (req.bead_id or "").strip():
            return WorkerLaunchResult(ok=False, error="bead_id is required")
        if not (req.repo or "").strip():
            return WorkerLaunchResult(ok=False, error="repo is required")
        if not (req.prompt or "").strip():
            return WorkerLaunchResult(ok=False, error="prompt is required")
        ok, data, err = self._run_json(self.launch_cmd, req.to_payload())
        if not ok:
            return WorkerLaunchResult(ok=False, error=err)
        return validate_launch_payload(data)

    def status(self) -> list[WorkerStatusItem]:
        ok, data, err = self._run_json(self.status_cmd, {})
        if not ok:
            raise RuntimeError(err)
        return validate_status_payload(data)

    def stop(self, session_id: str) -> WorkerStopResult:
        sid = (session_id or "").strip()
        if not sid:
            return WorkerStopResult(ok=False, error="session_id is required")
        ok, data, err = self._run_json(self.stop_cmd, {"session_id": sid})
        if not ok:
            return WorkerStopResult(ok=False, error=err)
        return validate_stop_payload(data)


class ColabWorkerAdapter:
    """Thin, stateless, opt-in BYO-Colab starter adapter (single authenticated endpoint).

    Enforces ADR-AMARYL-OSS-ADAPTER-ARCHITECTURE guardrails by construction:
      - Zero VM lifecycle, multi-VM pooling, lease, stall, or rescue logic.
      - Authenticated endpoint only (Bearer token loaded from token_file or token_env;
        never unauthenticated, never bundled credentials).
      - Concurrency bounded solely by `max_parallel` against live `/workers/status`.
    """

    def __init__(
        self,
        *,
        endpoint_url: str,
        token_file: Path | None = None,
        token_env: str = "AMARYL_COLAB_TOKEN",
        max_parallel: int = 2,
        timeout_seconds: float = 30.0,
    ) -> None:
        self.endpoint_url = (endpoint_url or "").strip().rstrip("/")
        self.token_file = token_file.expanduser() if token_file is not None else None
        self.token_env = (token_env or "AMARYL_COLAB_TOKEN").strip() or "AMARYL_COLAB_TOKEN"
        self.max_parallel = max(1, int(max_parallel))
        self.timeout_seconds = max(1.0, float(timeout_seconds))

    def _resolve_token(self) -> str:
        if self.token_file is not None and self.token_file.is_file():
            try:
                tok = self.token_file.read_text(encoding="utf-8").strip()
                if tok:
                    return tok
            except OSError:
                pass
        return (os.environ.get(self.token_env) or "").strip()

    def _request_json(
        self,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
    ) -> tuple[bool, Any, str]:
        if not self.endpoint_url:
            return False, None, "colab endpoint_url is not configured"
        if not self.endpoint_url.startswith(("https://", "http://127.0.0.1", "http://localhost")):
            return False, None, "colab endpoint_url must use https:// (or loopback http:// for local tests)"
        token = self._resolve_token()
        if not token:
            return False, None, f"colab adapter requires auth token via token_file or {self.token_env}"
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/json",
        }
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(
            f"{self.endpoint_url}{path}",
            data=data,
            headers=headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_seconds) as resp:
                raw = resp.read().decode("utf-8", errors="replace").strip()
                return True, json.loads(raw or "{}"), ""
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace").strip()
            try:
                parsed = json.loads(body) if body else {}
            except json.JSONDecodeError:
                parsed = {}
            if isinstance(parsed, dict) and parsed.get("ok") is False and parsed.get("error"):
                return True, parsed, ""
            return False, parsed, f"colab endpoint returned HTTP {exc.code}: {body[:200]}"
        except (urllib.error.URLError, OSError, json.JSONDecodeError) as exc:
            return False, None, f"colab endpoint request failed: {exc}"

    def launch(self, req: WorkerLaunchRequest) -> WorkerLaunchResult:
        if not (req.bead_id or "").strip():
            return WorkerLaunchResult(ok=False, error="bead_id is required")
        if not (req.repo or "").strip():
            return WorkerLaunchResult(ok=False, error="repo is required")
        if not (req.prompt or "").strip():
            return WorkerLaunchResult(ok=False, error="prompt is required")
        try:
            current = self.status()
        except RuntimeError as exc:
            return WorkerLaunchResult(ok=False, error=str(exc))
        running = sum(1 for item in current if item.state == "running")
        if running >= self.max_parallel:
            return WorkerLaunchResult(
                ok=False,
                error=f"colab worker capacity reached ({running}/{self.max_parallel} running)",
            )
        ok, data, err = self._request_json("POST", "/workers/launch", req.to_payload())
        if not ok:
            return WorkerLaunchResult(ok=False, error=err)
        if isinstance(data, dict) and "remote" not in data:
            data = {**data, "remote": True}
        return validate_launch_payload(data)

    def status(self) -> list[WorkerStatusItem]:
        ok, data, err = self._request_json("GET", "/workers/status")
        if not ok:
            raise RuntimeError(err)
        return validate_status_payload(data)

    def stop(self, session_id: str) -> WorkerStopResult:
        sid = (session_id or "").strip()
        if not sid:
            return WorkerStopResult(ok=False, error="session_id is required")
        ok, data, err = self._request_json("POST", "/workers/stop", {"session_id": sid})
        if not ok:
            return WorkerStopResult(ok=False, error=err)
        return validate_stop_payload(data)


def resolve_worker_adapter(cfg: BoardConfig) -> WorkerAdapter:
    """Build the configured WorkerAdapter from BoardConfig."""
    kind = (cfg.workers_adapter or "local").strip().lower()
    if kind == "local":
        base_dir = cfg.workers_local_base_dir or (cfg.state_dir / "worktrees")
        return LocalWorktreeWorkerAdapter(
            base_dir=base_dir,
            state_file=cfg.state_dir / "local-workers.json",
            max_parallel=cfg.workers_local_max_parallel,
            runner_cmd=cfg.workers_local_runner_cmd,
            timezone=cfg.founder_timezone,
            browser=cfg.browser,
        )
    if kind == "command":
        return CommandWorkerAdapter(
            launch_cmd=cfg.workers_command_launch_cmd,
            status_cmd=cfg.workers_command_status_cmd,
            stop_cmd=cfg.workers_command_stop_cmd,
            timezone=cfg.founder_timezone,
            browser=cfg.browser,
        )
    if kind == "colab":
        return ColabWorkerAdapter(
            endpoint_url=cfg.workers_colab_endpoint_url,
            token_file=cfg.workers_colab_token_file,
            token_env=cfg.workers_colab_token_env,
            max_parallel=cfg.workers_colab_max_parallel,
        )
    raise ValueError(f"Unsupported workers adapter {kind!r}; expected one of: local, command, colab")
