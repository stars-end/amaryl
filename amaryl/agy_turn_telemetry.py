"""Content-free, rotating JSONL telemetry for agy ACP turns.

Each agy turn ends with a ``session/prompt`` result whose ``stopReason`` was
previously dropped on the floor, and plan / tool / usage updates that were only
reflected in the UI transcript. This module keeps a small append-only record of
*how* turns ended so stalled-turn handling can be tuned from real data.

Privacy contract (enforced here, not by callers):

* Only allowlisted vocabulary is ever written: stop reasons, tool *kinds* and
  statuses, plan step counts, usage counters, timings. Prompt text, tool titles,
  tool arguments, diffs, agent replies and errors never reach this module's
  output because every free-form string is either dropped or reduced to a hash.
* The store is its own file, never the ACP queue database.
* Writes run on a daemon thread through a bounded queue, so a slow or unwritable
  path can never block, slow down or abort a turn.

Wire format: one JSON object per line, ``{"ts": ..., "v": 1, ...fields}``.
Rotation keeps at most ``backups`` rotated segments plus the live file; segments
older than ``ttl_seconds`` are deleted.
"""

from __future__ import annotations

import hashlib
import json
import os
import queue
import re
import stat
import threading
import time
from pathlib import Path
from typing import Any

TELEMETRY_VERSION = 1
TELEMETRY_MAX_BYTES = 1_000_000
TELEMETRY_BACKUPS = 3
TELEMETRY_TTL_SECONDS = 14 * 24 * 3600
QUEUE_MAX_ITEMS = 256
FAILURES_BEFORE_DISABLE = 25

# ACP stop reasons plus the ones this manager synthesises for turns that never
# returned normally. Anything else is recorded as "other".
KNOWN_STOP_REASONS = frozenset(
    {
        "end_turn",
        "max_tokens",
        "max_turn_requests",
        "max_turns",
        "cancelled",
        "canceled",
        "refusal",
        "error",
        "timeout",
        "cancelled_locally",
        "reconciled",
        "other",
    }
)
# ACP tool kinds. Tool titles ("pytest -q", file paths...) are content and are never recorded.
KNOWN_TOOL_KINDS = frozenset({"read", "edit", "search", "execute", "think", "fetch", "plan", "other"})
KNOWN_TOOL_STATUSES = frozenset(
    {
        "pending",
        "queued",
        "in_progress",
        "running",
        "streaming",
        "started",
        "completed",
        "complete",
        "failed",
        "error",
        "cancelled",
        "rejected",
        "interrupted",
        "other",
    }
)
PLAN_UPDATE_KINDS = frozenset({"plan_update", "update_plan", "plan"})
_PLAN_ITEM_KEYS = ("entries", "steps", "plan", "items", "content")
_PLAN_STATUS_KEYS = ("status", "state")
_TOKEN_RE = re.compile(r"[^A-Za-z0-9_.:-]")
_STOP_REASON_MAX_CHARS = 32
PRUNE_INTERVAL_SECONDS = 3600.0


def vocab(value: Any, allowed: frozenset[str], fallback: str) -> str:
    raw = str(value or "").strip().lower()[:_STOP_REASON_MAX_CHARS]
    return raw if raw in allowed else fallback


def content_hash(value: Any) -> str:
    return hashlib.sha256(str(value or "").encode("utf-8", "replace")).hexdigest()[:16]


def count(value: Any) -> int:
    try:
        n = int(value or 0)
    except (TypeError, ValueError):
        return 0
    return max(0, n)


def usage_update(upd: dict[str, Any]) -> dict[str, int]:
    """Usage is numeric window counters (used/size); free-form fields are ignored."""
    out: dict[str, int] = {}
    for key in ("used", "size"):
        if isinstance(upd.get(key), (int, float)) and not isinstance(upd.get(key), bool):
            out[key] = count(upd[key])
    # Some servers ship per-model cost maps; keep only the numeric leaf sums.
    cost = upd.get("cost")
    if isinstance(cost, dict):
        for model, val in cost.items():
            if isinstance(val, dict) and isinstance(val.get("cost"), (int, float)):
                name = _TOKEN_RE.sub("", str(model))[:32] or "other"
                out[f"cost_{name}"] = count(val["cost"])
    return out


def sanitize_plan(upd: dict[str, Any]) -> dict[str, Any] | None:
    """Reduce a plan update to counts.

    Accepts ``{"plan": [{"description": ..., "status": "pending"}]}`` and the
    common ``entries`` / ``steps`` spellings. Descriptions are dropped; only the
    step count and a status tally survive.
    """
    items: Any = None
    for key in _PLAN_ITEM_KEYS:
        val = upd.get(key)
        if isinstance(val, list) and val and isinstance(val[0], dict):
            items = val
            break
    if items is None:
        return None
    tally: dict[str, int] = {}
    for item in items:
        status = "other"
        for key in _PLAN_STATUS_KEYS:
            if item.get(key):
                status = vocab(item[key], KNOWN_TOOL_STATUSES, "other")
                break
        tally[status] = tally.get(status, 0) + 1
    return {"plan_steps": len(items), "plan_status": dict(sorted(tally.items()))}


class TurnTelemetryStore:
    """Bounded, best-effort rotating JSONL writer for turn telemetry."""

    def __init__(
        self,
        path: Path | str | None,
        *,
        forbidden_path: Path | str | None = None,
        max_bytes: int = TELEMETRY_MAX_BYTES,
        backups: int = TELEMETRY_BACKUPS,
        ttl_seconds: float = TELEMETRY_TTL_SECONDS,
    ) -> None:
        self._path = Path(path) if path else None
        if self._path is not None and (
            os.path.basename(str(forbidden_path or "")) not in ("", ".")
            and self._path.name == os.path.basename(str(forbidden_path))
        ):
            # Never share a name with the ACP queue database.
            self._path = None
        if self._path is not None and self._path.suffix.lower() in (".sqlite", ".sqlite3", ".db"):
            self._path = None
        self._max_bytes = max(1024, int(max_bytes))
        self._backups = max(1, int(backups))
        self._ttl = max(0.0, float(ttl_seconds))
        self._queue: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=QUEUE_MAX_ITEMS)
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._disabled = self._path is None
        self._failures = 0
        self._last_prune = time.time()
        self._closed = False

    @property
    def path(self) -> Path | None:
        return self._path

    @property
    def enabled(self) -> bool:
        return not self._disabled

    def record(self, event: dict[str, Any]) -> None:
        """Enqueue one event. Never raises, never blocks, drops when the queue is full."""
        if self._disabled or self._closed:
            return
        try:
            self._queue.put_nowait(dict(event))
        except queue.Full:
            pass
        except Exception:
            return
        with self._lock:
            if self._thread is None:
                self._thread = threading.Thread(
                    target=self._run, name="agy-turn-telemetry", daemon=True
                )
                self._thread.start()

    def flush(self, timeout: float = 2.0) -> None:
        """Block until queued events are written (or failed). Tests and shutdown only."""
        deadline = time.monotonic() + max(0.0, timeout)
        while time.monotonic() < deadline:
            with self._lock:
                pending = self._queue.unfinished_tasks
            if pending == 0:
                return
            if self._disabled and not self._closed:
                return
            time.sleep(0.01)

    def close(self, timeout: float = 2.0) -> None:
        """Stop accepting events, drain what is queued, then stop the writer thread."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
        try:
            self._queue.put_nowait(None)
        except queue.Full:
            pass
        thread = self._thread
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=max(0.0, timeout))

    # --- writer thread ---

    def _run(self) -> None:
        while True:
            try:
                item = self._queue.get()
            except Exception:
                continue
            if item is None:
                self._queue.task_done()
                return  # everything queued ahead of the sentinel has been written
            try:
                self._write(item)
            except Exception:
                with self._lock:
                    self._failures += 1
                    if self._failures >= FAILURES_BEFORE_DISABLE:
                        self._disabled = True
            else:
                with self._lock:
                    self._failures = 0
            finally:
                self._queue.task_done()

    def _write(self, event: dict[str, Any]) -> None:
        path = self._path
        if path is None or self._disabled:
            return
        line = (json.dumps(event, ensure_ascii=True, separators=(",", ":"), default=str) + "\n").encode()
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.prune()
        if self._size(path) >= self._max_bytes:
            self._rotate(path)
        fd = os.open(path, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600)
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                return
            try:
                os.fchmod(fd, 0o600)
            except OSError:
                pass
            os.write(fd, line)
        finally:
            os.close(fd)

    @staticmethod
    def _size(path: Path) -> int:
        try:
            return path.stat().st_size
        except OSError:
            return 0

    def _rotate(self, path: Path) -> None:
        # Shift .1 -> .2 -> ... -> .backups, dropping whatever falls off the end, then live -> .1.
        for idx in range(self._backups, 0, -1):
            src = path.with_name(f"{path.name}.{idx}")
            if not src.exists():
                continue
            if idx == self._backups:
                src.unlink()
                continue
            os.replace(src, path.with_name(f"{path.name}.{idx + 1}"))
        os.replace(path, path.with_name(f"{path.name}.1"))
        self.prune()

    def prune(self, force: bool = False) -> None:
        """Delete rotated segments older than the TTL; runs at most hourly unless forced."""
        if self._path is None:
            return
        now = time.time()
        if not force and now - self._last_prune < PRUNE_INTERVAL_SECONDS:
            return
        self._last_prune = now
        cutoff = now - self._ttl
        pattern = re.compile(rf"{re.escape(self._path.name)}\.\d+")
        for cand in self._path.parent.glob(f"{self._path.name}.*"):
            if not pattern.fullmatch(cand.name):
                continue
            try:
                if cand.stat().st_mtime < cutoff:
                    cand.unlink()
            except OSError:
                pass
        # A live file whose newest line is wholly stale is deleted too.
        if self._ttl > 0 and self._size(self._path) > 0 and self._path.stat().st_mtime < cutoff:
            try:
                self._path.unlink()
            except OSError:
                pass

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass
