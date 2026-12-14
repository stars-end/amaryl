"""Persistent 0600 SQLite store for ACP nudge idempotency, cooldowns, and FIFO queue.

Replaces volatile in-memory maps in ``AgyAcpManager`` so cross-agent nudges,
per-(bead_id, target, kind) idempotency/cooldowns, and busy-target deferred
nudges survive ``amaryl-acp`` daemon restarts.
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

IDEMPOTENCY_TTL_SECONDS = 86_400.0
DEFAULT_BEAD_COOLDOWN_SECONDS = 900.0  # 15 minutes per (bead_id, target, kind)
DEFAULT_PENDING_NUDGE_TTL_SECONDS = 4 * 3600.0  # 4 hours
MAX_DRAIN_BATCH = 20


@dataclass(slots=True)
class QueuedNudge:
    id: int
    target: str
    text: str
    source: str
    bead_id: str
    kind: str
    idempotency_key: str
    images: list[dict[str, str]]
    enqueued_at: float
    expires_at: float
    status: str = "queued"

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "target": self.target,
            "text": self.text,
            "source": self.source,
            "bead_id": self.bead_id,
            "kind": self.kind,
            "idempotency_key": self.idempotency_key,
            "enqueued_at": self.enqueued_at,
            "expires_at": self.expires_at,
            "status": self.status,
        }


def _chmod_0600_if_exists(path: Path) -> None:
    try:
        if path.exists():
            os.chmod(path, 0o600)
    except OSError:
        pass


class AcpQueueStore:
    """Lightweight 0600 SQLite store for ACP idempotency, cooldowns, and FIFO nudges."""

    def __init__(self, db_path: Path | None) -> None:
        self._db_path = db_path
        self._lock = threading.Lock()
        self._conn = self._open(db_path)
        self._init_schema()

    def _open(self, db_path: Path | None) -> sqlite3.Connection:
        if db_path is None:
            conn = sqlite3.connect(":memory:", check_same_thread=False)
            conn.row_factory = sqlite3.Row
            return conn
        db_path.parent.mkdir(parents=True, exist_ok=True)
        old_umask = os.umask(0o177)
        try:
            conn = sqlite3.connect(str(db_path), timeout=5.0, check_same_thread=False)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.execute("PRAGMA busy_timeout=5000")
        finally:
            os.umask(old_umask)
        self._enforce_permissions()
        return conn

    def _enforce_permissions(self) -> None:
        if self._db_path is None:
            return
        _chmod_0600_if_exists(self._db_path)
        _chmod_0600_if_exists(Path(f"{self._db_path}-wal"))
        _chmod_0600_if_exists(Path(f"{self._db_path}-shm"))

    def _init_schema(self) -> None:
        with self._lock, self._conn:
            self._conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS idempotency_seen (
                    target TEXT NOT NULL,
                    idempotency_key TEXT NOT NULL,
                    bead_id TEXT NOT NULL DEFAULT '',
                    kind TEXT NOT NULL DEFAULT '',
                    source TEXT NOT NULL DEFAULT '',
                    seen_at REAL NOT NULL,
                    PRIMARY KEY (target, idempotency_key)
                );

                CREATE TABLE IF NOT EXISTS cooldowns (
                    target TEXT NOT NULL,
                    bead_id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    last_at REAL NOT NULL,
                    PRIMARY KEY (target, bead_id, kind)
                );

                CREATE TABLE IF NOT EXISTS pending_nudges (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    target TEXT NOT NULL,
                    text TEXT NOT NULL,
                    source TEXT NOT NULL DEFAULT 'review-ping',
                    bead_id TEXT NOT NULL DEFAULT '',
                    kind TEXT NOT NULL DEFAULT '',
                    idempotency_key TEXT NOT NULL DEFAULT '',
                    images_json TEXT NOT NULL DEFAULT '[]',
                    enqueued_at REAL NOT NULL,
                    expires_at REAL NOT NULL,
                    status TEXT NOT NULL DEFAULT 'queued'
                );

                CREATE INDEX IF NOT EXISTS idx_pending_nudges_target_status_id
                    ON pending_nudges (target, status, id);
                """
            )
        self._enforce_permissions()

    def close(self) -> None:
        with self._lock:
            try:
                self._conn.close()
            except sqlite3.Error:
                pass

    @staticmethod
    def _effective_idempotency_key(
        idempotency_key: str,
        bead_id: str,
        kind: str,
    ) -> str:
        return (idempotency_key or "").strip()

    @staticmethod
    def _cooldown_scope(bead_id: str, kind: str, source: str) -> tuple[str, str]:
        clean_bead = (bead_id or "").strip()
        clean_kind = (kind or "").strip()
        clean_source = (source or "web").strip() or "web"
        if clean_bead:
            return (clean_bead, clean_kind or clean_source)
        return ("", clean_kind or clean_source)

    def check_idempotency(
        self,
        target: str,
        idempotency_key: str,
        *,
        now: float | None = None,
        ttl_seconds: float = IDEMPOTENCY_TTL_SECONDS,
    ) -> bool:
        key = (idempotency_key or "").strip()
        if not key:
            return False
        ts = time.time() if now is None else float(now)
        with self._lock:
            row = self._conn.execute(
                "SELECT seen_at FROM idempotency_seen WHERE target = ? AND idempotency_key = ?",
                (target, key),
            ).fetchone()
            if row is None:
                return False
            return (ts - float(row["seen_at"])) < ttl_seconds

    def check_cooldown(
        self,
        target: str,
        *,
        bead_id: str = "",
        kind: str = "",
        source: str = "web",
        cooldown_seconds: float = 0.0,
        now: float | None = None,
    ) -> int:
        """Return remaining retry_after seconds (>0) if cooldown is active, else 0."""
        if cooldown_seconds <= 0:
            return 0
        scope_bead, scope_kind = self._cooldown_scope(bead_id, kind, source)
        ts = time.time() if now is None else float(now)
        with self._lock:
            row = self._conn.execute(
                "SELECT last_at FROM cooldowns WHERE target = ? AND bead_id = ? AND kind = ?",
                (target, scope_bead, scope_kind),
            ).fetchone()
            if row is None:
                return 0
            elapsed = ts - float(row["last_at"])
            if elapsed < cooldown_seconds:
                return max(1, int(cooldown_seconds - elapsed + 0.999))
            return 0

    def record_dispatch(
        self,
        target: str,
        *,
        idempotency_key: str = "",
        bead_id: str = "",
        kind: str = "",
        source: str = "web",
        now: float | None = None,
    ) -> None:
        ts = time.time() if now is None else float(now)
        key = (idempotency_key or "").strip()
        clean_bead = (bead_id or "").strip()
        clean_kind = (kind or "").strip()
        clean_source = (source or "web").strip() or "web"
        scope_bead, scope_kind = self._cooldown_scope(clean_bead, clean_kind, clean_source)
        cutoff = ts - IDEMPOTENCY_TTL_SECONDS
        with self._lock, self._conn:
            if key:
                self._conn.execute(
                    """
                    INSERT INTO idempotency_seen (target, idempotency_key, bead_id, kind, source, seen_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(target, idempotency_key) DO UPDATE SET
                        bead_id = excluded.bead_id,
                        kind = excluded.kind,
                        source = excluded.source,
                        seen_at = excluded.seen_at
                    """,
                    (target, key, clean_bead, clean_kind, clean_source, ts),
                )
                self._conn.execute(
                    "DELETE FROM idempotency_seen WHERE seen_at < ?",
                    (cutoff,),
                )
            self._conn.execute(
                """
                INSERT INTO cooldowns (target, bead_id, kind, last_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(target, bead_id, kind) DO UPDATE SET
                    last_at = excluded.last_at
                """,
                (target, scope_bead, scope_kind, ts),
            )
        self._enforce_permissions()

    def enqueue_nudge(
        self,
        target: str,
        text: str,
        *,
        source: str = "review-ping",
        bead_id: str = "",
        kind: str = "",
        idempotency_key: str = "",
        images: list[dict[str, str]] | None = None,
        cooldown_seconds: float = 0.0,
        ttl_seconds: float = DEFAULT_PENDING_NUDGE_TTL_SECONDS,
        now: float | None = None,
    ) -> tuple[str, int, int]:
        """Atomically check dedupe/cooldown and enqueue a FIFO nudge.

        Returns ``(outcome, queue_id_or_retry_after, queue_depth)`` where
        ``outcome`` is one of ``"queued"``, ``"deduped"``, or ``"cooldown"``.
        """
        ts = time.time() if now is None else float(now)
        key = (idempotency_key or "").strip()
        clean_bead = (bead_id or "").strip()
        clean_kind = (kind or "").strip()
        clean_source = (source or "review-ping").strip() or "review-ping"
        scope_bead, scope_kind = self._cooldown_scope(clean_bead, clean_kind, clean_source)
        expires_at = ts + max(60.0, float(ttl_seconds))
        images_json = json.dumps(images or [], separators=(",", ":"))

        with self._lock, self._conn:
            if key:
                row = self._conn.execute(
                    "SELECT seen_at FROM idempotency_seen WHERE target = ? AND idempotency_key = ?",
                    (target, key),
                ).fetchone()
                if row is not None and (ts - float(row["seen_at"])) < IDEMPOTENCY_TTL_SECONDS:
                    depth = self._count_queued_unlocked(target, ts)
                    return ("deduped", 0, depth)

            if cooldown_seconds > 0:
                cd_row = self._conn.execute(
                    "SELECT last_at FROM cooldowns WHERE target = ? AND bead_id = ? AND kind = ?",
                    (target, scope_bead, scope_kind),
                ).fetchone()
                if cd_row is not None:
                    elapsed = ts - float(cd_row["last_at"])
                    if elapsed < cooldown_seconds:
                        retry_after = max(1, int(cooldown_seconds - elapsed + 0.999))
                        depth = self._count_queued_unlocked(target, ts)
                        return ("cooldown", retry_after, depth)

            cur = self._conn.execute(
                """
                INSERT INTO pending_nudges
                    (target, text, source, bead_id, kind, idempotency_key, images_json, enqueued_at, expires_at, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued')
                """,
                (target, text, clean_source, clean_bead, clean_kind, key, images_json, ts, expires_at),
            )
            queue_id = int(cur.lastrowid or 0)
            if key:
                self._conn.execute(
                    """
                    INSERT INTO idempotency_seen (target, idempotency_key, bead_id, kind, source, seen_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(target, idempotency_key) DO UPDATE SET
                        bead_id = excluded.bead_id,
                        kind = excluded.kind,
                        source = excluded.source,
                        seen_at = excluded.seen_at
                    """,
                    (target, key, clean_bead, clean_kind, clean_source, ts),
                )
            self._conn.execute(
                """
                INSERT INTO cooldowns (target, bead_id, kind, last_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(target, bead_id, kind) DO UPDATE SET
                    last_at = excluded.last_at
                """,
                (target, scope_bead, scope_kind, ts),
            )
            depth = self._count_queued_unlocked(target, ts)
        self._enforce_permissions()
        return ("queued", queue_id, depth)

    def _count_queued_unlocked(self, target: str, now: float) -> int:
        row = self._conn.execute(
            "SELECT COUNT(*) AS cnt FROM pending_nudges WHERE target = ? AND status = 'queued' AND expires_at >= ?",
            (target, now),
        ).fetchone()
        return int(row["cnt"]) if row is not None else 0

    def list_pending(self, target: str | None = None, *, now: float | None = None) -> list[QueuedNudge]:
        ts = time.time() if now is None else float(now)
        with self._lock:
            if target is not None:
                rows = self._conn.execute(
                    """
                    SELECT id, target, text, source, bead_id, kind, idempotency_key,
                           images_json, enqueued_at, expires_at, status
                    FROM pending_nudges
                    WHERE target = ? AND status = 'queued' AND expires_at >= ?
                    ORDER BY id ASC
                    """,
                    (target, ts),
                ).fetchall()
            else:
                rows = self._conn.execute(
                    """
                    SELECT id, target, text, source, bead_id, kind, idempotency_key,
                           images_json, enqueued_at, expires_at, status
                    FROM pending_nudges
                    WHERE status = 'queued' AND expires_at >= ?
                    ORDER BY id ASC
                    """,
                    (ts,),
                ).fetchall()
        return [self._row_to_nudge(r) for r in rows]

    def targets_with_pending(self, *, now: float | None = None) -> list[str]:
        ts = time.time() if now is None else float(now)
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT DISTINCT target
                FROM pending_nudges
                WHERE status = 'queued' AND expires_at >= ?
                ORDER BY target ASC
                """,
                (ts,),
            ).fetchall()
        return [str(r["target"]) for r in rows]

    def count_pending(self, target: str, *, now: float | None = None) -> int:
        ts = time.time() if now is None else float(now)
        with self._lock:
            return self._count_queued_unlocked(target, ts)

    def claim_fifo_batch(
        self,
        target: str,
        *,
        limit: int = MAX_DRAIN_BATCH,
        now: float | None = None,
    ) -> list[QueuedNudge]:
        """Atomically expire stale rows and claim up to ``limit`` FIFO queued nudges."""
        ts = time.time() if now is None else float(now)
        with self._lock, self._conn:
            self._conn.execute(
                "UPDATE pending_nudges SET status = 'expired' WHERE target = ? AND status = 'queued' AND expires_at < ?",
                (target, ts),
            )
            rows = self._conn.execute(
                """
                SELECT id, target, text, source, bead_id, kind, idempotency_key,
                       images_json, enqueued_at, expires_at, status
                FROM pending_nudges
                WHERE target = ? AND status = 'queued'
                ORDER BY id ASC
                LIMIT ?
                """,
                (target, max(1, int(limit))),
            ).fetchall()
            if not rows:
                return []
            ids = [int(r["id"]) for r in rows]
            placeholders = ",".join("?" for _ in ids)
            self._conn.execute(
                f"UPDATE pending_nudges SET status = 'draining' WHERE id IN ({placeholders})",
                ids,
            )
        return [self._row_to_nudge(r, status_override="draining") for r in rows]

    def mark_delivered(self, nudge_ids: list[int]) -> None:
        if not nudge_ids:
            return
        placeholders = ",".join("?" for _ in nudge_ids)
        with self._lock, self._conn:
            self._conn.execute(
                f"UPDATE pending_nudges SET status = 'delivered' WHERE id IN ({placeholders})",
                nudge_ids,
            )

    def requeue(self, nudge_ids: list[int]) -> None:
        if not nudge_ids:
            return
        placeholders = ",".join("?" for _ in nudge_ids)
        with self._lock, self._conn:
            self._conn.execute(
                f"UPDATE pending_nudges SET status = 'queued' WHERE id IN ({placeholders})",
                nudge_ids,
            )

    def recover_draining(self) -> int:
        """Reset any interrupted ``draining`` rows back to ``queued`` on startup."""
        with self._lock, self._conn:
            cur = self._conn.execute(
                "UPDATE pending_nudges SET status = 'queued' WHERE status = 'draining'"
            )
            return int(cur.rowcount or 0)

    @staticmethod
    def _row_to_nudge(row: sqlite3.Row, *, status_override: str | None = None) -> QueuedNudge:
        try:
            raw_imgs = json.loads(str(row["images_json"] or "[]"))
            imgs = [i for i in raw_imgs if isinstance(i, dict)] if isinstance(raw_imgs, list) else []
        except json.JSONDecodeError:
            imgs = []
        return QueuedNudge(
            id=int(row["id"]),
            target=str(row["target"]),
            text=str(row["text"]),
            source=str(row["source"]),
            bead_id=str(row["bead_id"]),
            kind=str(row["kind"]),
            idempotency_key=str(row["idempotency_key"]),
            images=imgs,
            enqueued_at=float(row["enqueued_at"]),
            expires_at=float(row["expires_at"]),
            status=status_override or str(row["status"]),
        )


def _epoch_iso(raw: Any) -> str:
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return ""
    if val <= 0:
        return ""
    from datetime import datetime, timezone

    try:
        return datetime.fromtimestamp(val, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (OverflowError, OSError, ValueError):
        return ""


def read_acp_queue_activity(
    db_path: Path | None,
    *,
    limit: int = 30,
    now: float | None = None,
) -> dict[str, Any]:
    """Read pending nudges, recent dispatches, and active cooldowns read-only from SQLite."""
    empty: dict[str, Any] = {
        "pending": [],
        "recent_dispatches": [],
        "active_cooldowns": [],
    }
    if db_path is None:
        return empty
    expanded = db_path.expanduser()
    if not expanded.is_file():
        return empty
    ts = time.time() if now is None else float(now)
    cap = max(1, min(100, int(limit)))
    try:
        conn = sqlite3.connect(f"file:{expanded}?mode=ro", uri=True, timeout=1.5)
        conn.row_factory = sqlite3.Row
    except sqlite3.Error:
        try:
            conn = sqlite3.connect(str(expanded), timeout=1.5)
            conn.row_factory = sqlite3.Row
        except sqlite3.Error:
            return empty
    try:
        tables = {
            str(r["name"])
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        pending: list[dict[str, Any]] = []
        recent_dispatches: list[dict[str, Any]] = []
        active_cooldowns: list[dict[str, Any]] = []

        if "pending_nudges" in tables:
            rows = conn.execute(
                """
                SELECT id, target, source, bead_id, kind, enqueued_at, expires_at, status, text
                FROM pending_nudges
                WHERE status IN ('queued', 'draining') AND expires_at >= ?
                ORDER BY id ASC
                LIMIT ?
                """,
                (ts, cap),
            ).fetchall()
            for r in rows:
                pending.append({
                    "id": int(r["id"]),
                    "target": str(r["target"] or ""),
                    "source": str(r["source"] or ""),
                    "bead_id": str(r["bead_id"] or ""),
                    "kind": str(r["kind"] or ""),
                    "status": str(r["status"] or "queued"),
                    "enqueued_at": _epoch_iso(r["enqueued_at"]),
                    "expires_at": _epoch_iso(r["expires_at"]),
                    "preview": " ".join(str(r["text"] or "").split())[:140],
                })
            # Also include recently processed nudges without text/secrets
            hist_rows = conn.execute(
                """
                SELECT id, target, source, bead_id, kind, enqueued_at, status
                FROM pending_nudges
                WHERE status IN ('delivered', 'expired')
                ORDER BY id DESC
                LIMIT ?
                """,
                (cap,),
            ).fetchall()
            for r in hist_rows:
                recent_dispatches.append({
                    "id": f"nudge:{int(r['id'])}",
                    "target": str(r["target"] or ""),
                    "source": str(r["source"] or ""),
                    "bead_id": str(r["bead_id"] or ""),
                    "kind": str(r["kind"] or str(r["status"] or "")),
                    "status": str(r["status"] or ""),
                    "at": _epoch_iso(r["enqueued_at"]),
                })

        if "idempotency_seen" in tables:
            seen_rows = conn.execute(
                """
                SELECT target, idempotency_key, bead_id, kind, source, seen_at
                FROM idempotency_seen
                ORDER BY seen_at DESC
                LIMIT ?
                """,
                (cap,),
            ).fetchall()
            for idx, r in enumerate(seen_rows):
                recent_dispatches.append({
                    "id": f"dispatch:{r['target']}:{r['idempotency_key']}:{idx}",
                    "target": str(r["target"] or ""),
                    "source": str(r["source"] or ""),
                    "bead_id": str(r["bead_id"] or ""),
                    "kind": str(r["kind"] or "dispatch"),
                    "status": "dispatched",
                    "at": _epoch_iso(r["seen_at"]),
                })

        if "cooldowns" in tables:
            cd_rows = conn.execute(
                """
                SELECT target, bead_id, kind, last_at
                FROM cooldowns
                WHERE last_at >= ?
                ORDER BY last_at DESC
                LIMIT ?
                """,
                (ts - DEFAULT_BEAD_COOLDOWN_SECONDS, cap),
            ).fetchall()
            for r in cd_rows:
                remaining = max(0, int(DEFAULT_BEAD_COOLDOWN_SECONDS - (ts - float(r["last_at"]))))
                if remaining <= 0:
                    continue
                active_cooldowns.append({
                    "target": str(r["target"] or ""),
                    "bead_id": str(r["bead_id"] or ""),
                    "kind": str(r["kind"] or ""),
                    "last_at": _epoch_iso(r["last_at"]),
                    "retry_after": remaining,
                })

        recent_dispatches.sort(key=lambda item: item.get("at") or "", reverse=True)
        return {
            "pending": pending,
            "recent_dispatches": recent_dispatches[:cap],
            "active_cooldowns": active_cooldowns,
        }
    except sqlite3.Error:
        return empty
    finally:
        try:
            conn.close()
        except sqlite3.Error:
            pass
