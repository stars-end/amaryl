"""After an answer, hand it to the delivery command; amaryl never contacts an agent itself.

The command (`[delivery] command`, default `answer-deliver`) gets one argument:
the Bead the answer is for, which carries the owning session in its metadata.
For a gate that is the Bead the gate blocks; for any other ask it is the ask
itself. The command runs detached in its own session, so a slow or retrying
delivery never holds up the board, and it keeps running if the board exits.
Its output goes to a log file; the board shows the last line.
"""

from __future__ import annotations

import contextlib
import fcntl
import json
import os
import re
import shlex
import shutil
import subprocess
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator

from .asks import is_gate
from .backend import _bd_json, clean
from .config import BOARD_TOKEN_ENV, BoardConfig

OWNER_SESSION_KEY = "owner_session"
STARTED = "delivery started"
ALREADY_IN_PROGRESS = "delivery already in progress"
# answer-deliver retries an outage for up to an hour (--max-wait 3600).
SEND_WINDOW = timedelta(minutes=65)
DELIVERED = {"delivered", "already_delivered"}
_LEAD_VIA_RE = re.compile(r"^(?:fallback )?lead (?:for )?([A-Za-z0-9._-]+)")
# Delivery commands this board process started, by (state_dir, target), so a running one reads as "sending".
_running: dict[tuple[str, str], subprocess.Popen[bytes]] = {}
# Start-time OSErrors / unavailable errors when metadata cannot be written (or in-process fallback),
# keyed by (state_dir, target) so delivery_status surfaces them instead of silent WAITING.
_start_errors: dict[tuple[str, str], tuple[datetime, str]] = {}


@dataclass
class Delivery:
    ask_id: str
    target: str
    status: str  # started | unavailable | failed
    message: str
    proc: subprocess.Popen[bytes] | None = None
    log_path: Path | None = None

    def as_json(self) -> dict[str, str]:
        return {"target": self.target, "status": self.status, "message": self.message}


def delivery_target(cfg: BoardConfig, issue: dict[str, Any]) -> str:
    """The Bead the answer is for: for a gate, the Bead it blocks (the one with an
    owning session when it blocks several); otherwise the ask itself."""
    iid = str(issue.get("id") or "")
    if cfg.demo or not is_gate(issue):
        return iid
    preloaded = issue.get("_blocked_work")
    raw_deps = (
        preloaded
        if isinstance(preloaded, list)
        else _bd_json(cfg, ["--readonly", "dep", "list", iid, "--direction", "up", "--json"], strict=False)
    )
    blocked = [item for item in raw_deps
               if isinstance(item, dict) and str(item.get("dependency_type") or "blocks") == "blocks" and item.get("id")]
    if len(blocked) > 1:
        for item in blocked:
            if (item.get("metadata") or {}).get(OWNER_SESSION_KEY):
                return str(item["id"])
        for item in blocked:
            if item.get("metadata") is not None:
                continue
            shown = _bd_json(cfg, ["--readonly", "show", str(item["id"]), "--json"], strict=False)
            if shown and (shown[0].get("metadata") or {}).get(OWNER_SESSION_KEY):
                return str(item["id"])
    return str(blocked[0]["id"]) if blocked else iid


def _safe_name(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]", "-", value)[:80] or "bead"


def delivery_log(cfg: BoardConfig, target: str) -> Path:
    return cfg.state_dir / "delivery" / f"{_safe_name(target)}.log"


def delivery_meta(cfg: BoardConfig, target: str) -> Path:
    return cfg.state_dir / "delivery" / f"{_safe_name(target)}.json"


def _delivery_lock_path(cfg: BoardConfig, target: str) -> Path:
    return cfg.state_dir / "delivery" / f"{_safe_name(target)}.lock"


def _ensure_delivery_dir(cfg: BoardConfig) -> Path:
    cfg.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    state_mode = cfg.state_dir.stat().st_mode & 0o777
    if (state_mode & 0o700) != 0o700:
        os.chmod(cfg.state_dir, state_mode | 0o700)
    log_dir = cfg.state_dir / "delivery"
    log_dir.mkdir(exist_ok=True, mode=0o700)
    if (log_dir.stat().st_mode & 0o777) != 0o700:
        os.chmod(log_dir, 0o700)
    return log_dir


@contextlib.contextmanager
def _target_lock(lock_path: Path) -> Iterator[None]:
    old_umask = os.umask(0o177)
    try:
        fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    finally:
        os.umask(old_umask)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


def _proc_start_ticks(pid: int) -> int | None:
    """Read Linux process start time ticks from /proc/<pid>/stat to guard against PID reuse."""
    if pid <= 0:
        return None
    stat_path = Path(f"/proc/{pid}/stat")
    try:
        raw = stat_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    rparen = raw.rfind(") ")
    if rparen < 0:
        return None
    fields = raw[rparen + 2 :].split()
    if len(fields) <= 19:
        return None
    try:
        return int(fields[19])
    except ValueError:
        return None


def _is_pid_alive(pid: int, expected_start_ticks: int | None = None) -> bool:
    if pid <= 0:
        return False
    stat_path = Path(f"/proc/{pid}/stat")
    try:
        raw = stat_path.read_text(encoding="utf-8", errors="replace")
        rparen = raw.rfind(") ")
        if rparen < 0:
            return False
        fields = raw[rparen + 2 :].split()
        if not fields or fields[0] in {"Z", "X"}:
            return False
        if expected_start_ticks is not None:
            if len(fields) <= 19:
                return False
            try:
                if int(fields[19]) != expected_start_ticks:
                    return False
            except ValueError:
                return False
        return True
    except FileNotFoundError:
        if not Path("/proc").exists():
            try:
                os.kill(pid, 0)
                return True
            except ProcessLookupError:
                return False
            except PermissionError:
                return True
        return False
    except OSError:
        return False


def _write_meta(meta_path: Path, payload: dict[str, Any]) -> None:
    tmp_path = meta_path.with_suffix(".json.tmp")
    body = json.dumps(payload, sort_keys=True, separators=(",", ":")) + "\n"
    old_umask = os.umask(0o177)
    try:
        tmp_path.write_text(body, encoding="utf-8")
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, meta_path)
        os.chmod(meta_path, 0o600)
    finally:
        os.umask(old_umask)


def _read_meta(meta_path: Path) -> dict[str, Any]:
    try:
        raw = meta_path.read_text(encoding="utf-8")
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else {}
    except (OSError, UnicodeError, json.JSONDecodeError):
        return {}


def _record_start_error(cfg: BoardConfig, ask_id: str, target: str, status: str, message: str) -> None:
    now = datetime.now(timezone.utc)
    state_key = (str(cfg.state_dir), target)
    _running.pop(state_key, None)
    _start_errors[state_key] = (now, message)
    try:
        _ensure_delivery_dir(cfg)
        _write_meta(
            delivery_meta(cfg, target),
            {
                "ask_id": ask_id,
                "target": target,
                "status": status,
                "message": message,
                "started_at": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "pid": 0,
                "proc_start_ticks": None,
            },
        )
    except OSError:
        pass


def _parse_log_lines_and_result(path: Path) -> tuple[list[str], dict[str, Any]]:
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return [], {}
    lines = [line for line in text.splitlines() if line.strip()]
    result: dict[str, Any] = {}
    for line in reversed(lines):
        if line.lstrip().startswith("{"):
            try:
                parsed = json.loads(line)
                if isinstance(parsed, dict):
                    result = parsed
                    break
            except ValueError:
                continue
    return lines, result


def _is_meta_pid_live(meta: dict[str, Any], *, now: datetime | None = None) -> bool:
    pid_raw = meta.get("pid")
    if not isinstance(pid_raw, int) or isinstance(pid_raw, bool) or pid_raw <= 0:
        return False
    ticks_raw = meta.get("proc_start_ticks")
    ticks = int(ticks_raw) if isinstance(ticks_raw, int) and not isinstance(ticks_raw, bool) else None
    if not _is_pid_alive(pid_raw, ticks):
        return False
    started_at = _parse(str(meta.get("started_at") or ""))
    if started_at is not None:
        cur = now or datetime.now(timezone.utc)
        if cur - started_at >= SEND_WINDOW:
            return False
    return True


def delivery_status(cfg: BoardConfig, targets: list[str], answered_at: str = "") -> dict[str, str]:
    """What became of the latest delivery of an answer, from the delivery command's log/meta.

    state: sending | delivered | queued (the session waits on a permission or form)
    | failed | none (no delivery ran after the answer). `at` is when it started
    (sending) or finished; `lead` is the repo lead it went to, `session` the session id.
    """
    if cfg.demo:
        return {"state": "none", "at": "", "target": "", "lead": "", "session": "", "detail": ""}
    answered = _parse(answered_at)
    now = datetime.now(timezone.utc)
    best: tuple[float, str, Path, dict[str, Any]] | None = None
    best_err: tuple[float, str, datetime, str] | None = None
    state_dir_key = str(cfg.state_dir)
    for target in dict.fromkeys(t for t in targets if t):
        state_key = (state_dir_key, target)
        err = _start_errors.get(state_key)
        meta = _read_meta(delivery_meta(cfg, target))
        if err is not None:
            err_at, err_msg = err
            err_ts = err_at.timestamp()
            if answered is None or err_at >= answered - timedelta(minutes=1):
                if best_err is None or err_ts > best_err[0]:
                    best_err = (err_ts, target, err_at, err_msg)
        meta_status = str(meta.get("status") or "")
        if meta_status in ("unavailable", "failed"):
            meta_at = _parse(str(meta.get("started_at") or "")) or now
            meta_ts = meta_at.timestamp()
            meta_msg = str(meta.get("message") or f"delivery {meta_status}")
            if answered is None or meta_at >= answered - timedelta(minutes=1):
                if best_err is None or meta_ts > best_err[0]:
                    best_err = (meta_ts, target, meta_at, meta_msg)

        path = delivery_log(cfg, target)
        try:
            mtime = path.stat().st_mtime
        except FileNotFoundError:
            if meta_status == "started" and _is_meta_pid_live(meta, now=now):
                started_at = _parse(str(meta.get("started_at") or "")) or now
                if answered is None or started_at >= answered - timedelta(minutes=1):
                    ts = started_at.timestamp()
                    if best is None or ts > best[0]:
                        best = (ts, target, path, meta)
            continue
        except OSError as exc:
            if err is None and meta_status not in ("unavailable", "failed"):
                err_at = now
                err_ts = err_at.timestamp()
                err_msg = f"delivery log unreadable: {clean(str(exc), 120)}"
                if best_err is None or err_ts > best_err[0]:
                    best_err = (err_ts, target, err_at, err_msg)
            continue
        if best is None or mtime > best[0]:
            best = (mtime, target, path, meta)

    out = {"state": "none", "at": "", "target": "", "lead": "", "session": "", "detail": ""}
    if best is not None:
        mtime, target, path, meta = best
        at = datetime.fromtimestamp(mtime, timezone.utc)
        if answered is not None and at < answered - timedelta(minutes=1):
            best = None
    if best_err is not None and (best is None or best_err[0] >= best[0]):
        _, err_target, err_at, err_msg = best_err
        out.update(
            state="failed",
            at=err_at.strftime("%Y-%m-%dT%H:%M:%SZ"),
            target=err_target,
            detail=clean(err_msg, 200),
        )
        return out
    if best is None:
        return out

    mtime, target, path, meta = best
    at = datetime.fromtimestamp(mtime, timezone.utc)
    out.update(target=target, at=at.strftime("%Y-%m-%dT%H:%M:%SZ"))
    proc = _running.get((state_dir_key, target))
    proc_live = (proc is not None and proc.poll() is None) or _is_meta_pid_live(meta, now=now)
    lines, result = _parse_log_lines_and_result(path)

    if not result:
        if proc_live and now - at < SEND_WINDOW:
            out["state"] = "sending"
            if lines:
                out["detail"] = clean(lines[-1], 200)
            return out
        has_recorded_pid = isinstance(meta.get("pid"), int) and not isinstance(meta.get("pid"), bool) and meta["pid"] > 0
        if not has_recorded_pid and not lines and now - at < SEND_WINDOW:
            out["state"] = "sending"
            return out
        out["state"] = "failed"
        out["detail"] = clean(lines[-1] if lines else "no result written", 200)
        return out

    status = str(result.get("status") or "")
    via = str(result.get("via") or "")
    match = _LEAD_VIA_RE.match(via)
    out["lead"] = match.group(1) if match else ""
    out["session"] = str(result.get("session") or "")
    out["detail"] = clean(str(result.get("detail") or (lines[-1] if lines else "no result written")), 200)
    out["state"] = "delivered" if status in DELIVERED else "queued" if status == "blocked" else "failed"
    return out


def _parse(value: str) -> datetime | None:
    try:
        return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc) if value else None
    except ValueError:
        return None


def start_delivery(cfg: BoardConfig, issue: dict[str, Any]) -> Delivery:
    """Start the delivery command for an answered ask and return at once."""
    ask_id = str(issue.get("id") or "")
    try:
        target = delivery_target(cfg, issue)
    except Exception:  # a failed lookup falls back to the ask itself
        target = ask_id
    if cfg.demo:
        return Delivery(ask_id, target, "unavailable", "delivery unavailable (demo mode)")
    try:
        argv = shlex.split(cfg.delivery_command) if cfg.delivery_command else []
    except ValueError:  # unbalanced quotes in [delivery] command
        argv = []
    exe = shutil.which(argv[0]) if argv else None
    if not exe:
        name = argv[0] if argv else "no [delivery] command"
        msg = f"delivery unavailable ({name} not found)"
        _record_start_error(cfg, ask_id, target, "unavailable", msg)
        return Delivery(ask_id, target, "unavailable", msg)
    env = cfg.agent_env(cfg.bd_env())
    env.pop(BOARD_TOKEN_ENV, None)  # the board credential stays with the board
    state_key = (str(cfg.state_dir), target)
    try:
        _ensure_delivery_dir(cfg)
        log_path = delivery_log(cfg, target)
        meta_path = delivery_meta(cfg, target)
        with _target_lock(_delivery_lock_path(cfg, target)):
            existing_proc = _running.get(state_key)
            existing_meta = _read_meta(meta_path)
            existing_live = (existing_proc is not None and existing_proc.poll() is None) or _is_meta_pid_live(existing_meta)
            if existing_live:
                _, result = _parse_log_lines_and_result(log_path)
                if not result:
                    return Delivery(ask_id, target, "started", ALREADY_IN_PROGRESS, existing_proc, log_path)
            old_umask = os.umask(0o177)
            try:
                with open(log_path, "wb") as out:
                    proc = subprocess.Popen(
                        [exe, *argv[1:], target],
                        stdin=subprocess.DEVNULL,
                        stdout=out,
                        stderr=subprocess.STDOUT,
                        start_new_session=True,
                        env=env,
                        cwd=cfg.cwd,
                    )
            finally:
                os.umask(old_umask)
            started_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            ticks = _proc_start_ticks(proc.pid)
            _write_meta(
                meta_path,
                {
                    "ask_id": ask_id,
                    "target": target,
                    "status": "started",
                    "message": STARTED,
                    "started_at": started_at,
                    "pid": proc.pid,
                    "proc_start_ticks": ticks,
                },
            )
    except OSError as exc:
        msg = f"delivery failed to start: {clean(str(exc), 120)}"
        _record_start_error(cfg, ask_id, target, "failed", msg)
        return Delivery(ask_id, target, "failed", msg)
    _start_errors.pop(state_key, None)
    _running[state_key] = proc
    return Delivery(ask_id, target, "started", STARTED, proc, log_path)
