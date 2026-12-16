"""Local-only, non-PII UI usage telemetry for Amaryl.

This module never performs network calls. Events are validated against fixed
enums and allowlisted fields only (no free text, URLs, query strings, session
titles, or repository / lead identifiers are ever accepted) and stored in a
SQLite database under the Amaryl state directory. Capture can be disabled
process-wide with ``AMARYL_UI_TELEMETRY=0``.
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

RETENTION_DAYS = 90
DB_FILENAME = "ui-telemetry.sqlite3"
KILL_SWITCH_ENV = "AMARYL_UI_TELEMETRY"
MAX_BATCH_EVENTS = 200
MAX_BODY_BYTES = 256 * 1024

EVENT_TYPES = frozenset({
    "view_enter",
    "view_exit",
    "pane_focus",
    "badge_seen",
    "action",
    "layout",
})

ROUTES = frozenset({"home", "needs", "issues", "fleet", "session"})
SUBTABS = frozenset({
    "overview",
    "ask",
    "active",
    "focus",
    "triage",
    "all",
    "activity",
    "usage",
    "evals",
    "single",
    "split",
})
SOURCES = frozenset({"initial", "nav", "keyboard", "palette", "button", "back", "hash"})
PANE_SLOTS = frozenset({"left", "right", "single", "slot3", "slot4"})
TARGET_KINDS = frozenset({"agy", "opencode_lead", "worker"})
ACTION_NAMES = frozenset({
    "answer",
    "deliver",
    "intent",
    "park",
    "defer",
    "dismiss",
    "bead_action",
    "resolve_alert",
    "review",
    "nudge",
    "pair_launch",
    "restart_opencode",
    "open_session",
    "toggle_feed",
    "toggle_pin",
    "sync",
    "refresh",
    "search",
    "help",
    "palette",
    "discuss_agy",
    "settle_agy",
    "snooze_agy",
    "mute_lead",
    "dismiss_feed",
})
ACTION_PHASES = frozenset({"start", "ok", "error"})
LAYOUT_MODES = frozenset({"phone", "compact", "wide", "ultra"})

FIELDS_BY_TYPE: dict[str, frozenset[str]] = {
    "view_enter": frozenset({"route", "subtab", "active_ms", "source"}),
    "view_exit": frozenset({"route", "subtab", "active_ms", "source"}),
    "pane_focus": frozenset({"slot", "target_kind", "active_ms"}),
    "badge_seen": frozenset({"route", "subtab", "count", "ms_visible"}),
    "action": frozenset({"name", "phase", "latency_ms"}),
    "layout": frozenset({"mode", "feed_docked", "tiles"}),
}

ROUTE_POLICY: list[dict[str, Any]] = [
    {
        "id": "needs",
        "route": "needs",
        "subtab": "overview",
        "label": "Needs",
        "threshold_days": 0,
        "require_signal": True,
    },
    {
        "id": "issues",
        "route": "issues",
        "subtab": "triage",
        "label": "Issues",
        "threshold_days": 3,
        "require_signal": True,
    },
    {
        "id": "evals",
        "route": "fleet",
        "subtab": "evals",
        "label": "Evals",
        "threshold_days": 7,
        "require_signal": False,
    },
]


class UiTelemetryError(ValueError):
    """Raised when a telemetry payload fails allowlist validation."""


def _env_enabled() -> bool:
    raw = os.environ.get(KILL_SWITCH_ENV)
    if raw is None:
        return True
    return raw.strip().lower() not in {"0", "false", "no", "off", "disabled"}


def telemetry_enabled(cfg: Any) -> bool:
    """Capture is off in demo mode and when the kill switch is set."""
    if bool(getattr(cfg, "demo", False)):
        return False
    return _env_enabled()


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(now: datetime) -> str:
    return now.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _day(now: datetime) -> str:
    return now.astimezone(timezone.utc).strftime("%Y-%m-%d")


def _enum(event: dict[str, Any], key: str, allowed: frozenset[str]) -> str:
    value = event.get(key)
    if not isinstance(value, str) or value not in allowed:
        raise UiTelemetryError(f"Invalid {key}")
    return value


def _int(event: dict[str, Any], key: str, *, minimum: int, maximum: int) -> int:
    value = event.get(key)
    if isinstance(value, bool) or not isinstance(value, int):
        raise UiTelemetryError(f"{key} must be an integer")
    if value < minimum or value > maximum:
        raise UiTelemetryError(f"{key} is out of range")
    return value


def validate_event(raw: Any, index: int = 0) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise UiTelemetryError(f"Event {index} must be an object")
    event_type = raw.get("type")
    if not isinstance(event_type, str) or event_type not in EVENT_TYPES:
        raise UiTelemetryError(f"Event {index} has an unknown type")
    allowed = set(FIELDS_BY_TYPE[event_type])
    unknown = set(raw) - {"type"} - allowed
    if unknown:
        raise UiTelemetryError(f"Event {index} has unknown field(s)")
    required = FIELDS_BY_TYPE[event_type]
    missing = required - set(raw)
    if missing:
        raise UiTelemetryError(f"Event {index} is missing required field(s)")

    out: dict[str, Any] = {"type": event_type}

    if event_type in {"view_enter", "view_exit"}:
        out["route"] = _enum(raw, "route", ROUTES)
        out["subtab"] = _enum(raw, "subtab", SUBTABS)
        out["source"] = _enum(raw, "source", SOURCES)
        out["active_ms"] = _int(raw, "active_ms", minimum=0, maximum=86_400_000)
    elif event_type == "pane_focus":
        out["slot"] = _enum(raw, "slot", PANE_SLOTS)
        out["target_kind"] = _enum(raw, "target_kind", TARGET_KINDS)
        out["active_ms"] = _int(raw, "active_ms", minimum=0, maximum=86_400_000)
    elif event_type == "badge_seen":
        out["route"] = _enum(raw, "route", ROUTES)
        out["subtab"] = _enum(raw, "subtab", SUBTABS)
        out["count"] = _int(raw, "count", minimum=0, maximum=100_000)
        out["ms_visible"] = _int(raw, "ms_visible", minimum=1000, maximum=86_400_000)
    elif event_type == "action":
        out["name"] = _enum(raw, "name", ACTION_NAMES)
        out["phase"] = _enum(raw, "phase", ACTION_PHASES)
        out["latency_ms"] = _int(raw, "latency_ms", minimum=0, maximum=3_600_000)
    elif event_type == "layout":
        out["mode"] = _enum(raw, "mode", LAYOUT_MODES)
        feed_docked = raw.get("feed_docked")
        if not isinstance(feed_docked, bool):
            raise UiTelemetryError("feed_docked must be a boolean")
        out["feed_docked"] = feed_docked
        out["tiles"] = _int(raw, "tiles", minimum=0, maximum=12)
    return out


def parse_events_payload(raw: bytes | str | Any) -> list[dict[str, Any]]:
    if isinstance(raw, (bytes, bytearray)):
        if len(raw) > MAX_BODY_BYTES:
            raise UiTelemetryError("Payload is too large")
        try:
            raw = raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise UiTelemetryError("Payload must be UTF-8 JSON") from exc
    if isinstance(raw, str):
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise UiTelemetryError("Payload must be valid JSON") from exc
    else:
        data = raw
    if isinstance(data, list):
        events = data
    elif isinstance(data, dict):
        unknown = set(data) - {"events"}
        if unknown:
            raise UiTelemetryError("Payload has unknown field(s)")
        events = data.get("events")
        if not isinstance(events, list):
            raise UiTelemetryError("events must be a list")
    else:
        raise UiTelemetryError("Payload must be an events object or list")
    if len(events) > MAX_BATCH_EVENTS:
        raise UiTelemetryError("Too many events in one batch")
    return [validate_event(event, index) for index, event in enumerate(events)]


_COLUMNS = (
    "received_at",
    "day",
    "type",
    "route",
    "subtab",
    "source",
    "active_ms",
    "slot",
    "target_kind",
    "count",
    "ms_visible",
    "name",
    "phase",
    "latency_ms",
    "mode",
    "feed_docked",
    "tiles",
)


class UiTelemetryStore:
    """SQLite store for validated UI telemetry events."""

    def __init__(self, state_dir: Path, *, demo: bool = False) -> None:
        self.state_dir = Path(state_dir)
        self.db_path = self.state_dir / DB_FILENAME
        self.demo = bool(demo)
        self._lock = threading.RLock()

    def is_enabled(self) -> bool:
        if self.demo:
            return False
        return _env_enabled()

    def _connect(self) -> sqlite3.Connection:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self._create_private_file()
        conn = sqlite3.connect(str(self.db_path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS ui_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                received_at TEXT NOT NULL,
                day TEXT NOT NULL,
                type TEXT NOT NULL,
                route TEXT,
                subtab TEXT,
                source TEXT,
                active_ms INTEGER,
                slot TEXT,
                target_kind TEXT,
                count INTEGER,
                ms_visible INTEGER,
                name TEXT,
                phase TEXT,
                latency_ms INTEGER,
                mode TEXT,
                feed_docked INTEGER,
                tiles INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_ui_events_day ON ui_events(day);
            CREATE VIEW IF NOT EXISTS view_daily AS
                SELECT
                    day,
                    route,
                    subtab,
                    SUM(CASE WHEN type = 'view_exit' THEN COALESCE(active_ms, 0) ELSE 0 END) AS active_ms,
                    SUM(CASE WHEN type = 'view_enter' THEN 1 ELSE 0 END) AS visits,
                    COUNT(*) AS events,
                    MAX(received_at) AS last_seen_at
                FROM ui_events
                WHERE route IS NOT NULL
                GROUP BY day, route, subtab;
            """
        )
        return conn

    def _create_private_file(self) -> None:
        """Create the DB file 0600 *before* SQLite opens it, so it is never world-readable.

        ``O_EXCL`` keeps this a no-op for an existing file; the mode argument is
        applied at creation and is not masked by the process umask for owner
        bits, so no later chmod window exists.
        """
        try:
            fd = os.open(self.db_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            return
        except OSError:
            # Fall through and let sqlite3.connect surface the real error.
            return
        os.close(fd)

    @staticmethod
    def _prune_conn(conn: sqlite3.Connection, now: datetime) -> int:
        cutoff = (now.astimezone(timezone.utc).date() - timedelta(days=RETENTION_DAYS)).isoformat()
        cur = conn.execute("DELETE FROM ui_events WHERE day < ?", (cutoff,))
        return int(cur.rowcount or 0)

    def record(self, events: list[dict[str, Any]], *, now: datetime | None = None) -> int:
        if not self.is_enabled() or not events:
            return 0
        now_dt = now or _utc_now()
        received_at = _iso(now_dt)
        day = _day(now_dt)
        rows = []
        for event in events:
            rows.append(tuple(
                received_at if col == "received_at" else day if col == "day" else event.get(col)
                for col in _COLUMNS
            ))
        placeholders = ",".join("?" for _ in _COLUMNS)
        sql = f"INSERT INTO ui_events ({','.join(_COLUMNS)}) VALUES ({placeholders})"
        with self._lock:
            conn = self._connect()
            try:
                self._prune_conn(conn, now_dt)
                conn.executemany(sql, rows)
                conn.commit()
                return len(rows)
            finally:
                conn.close()

    def prune(self, *, now: datetime | None = None) -> int:
        if self.demo or not self.db_path.exists():
            return 0
        with self._lock:
            conn = self._connect()
            try:
                deleted = self._prune_conn(conn, now or _utc_now())
                conn.commit()
                return deleted
            finally:
                conn.close()

    def rollup(self, *, now: datetime | None = None) -> dict[str, Any]:
        now_dt = now or _utc_now()
        if self.demo or not self.is_enabled() or not self.db_path.exists():
            return {
                "generated_at": _iso(now_dt),
                "retention_days": RETENTION_DAYS,
                "route_policy": ROUTE_POLICY,
                "daily": [],
            }
        with self._lock:
            conn = self._connect()
            try:
                self._prune_conn(conn, now_dt)
                conn.commit()
                rows = conn.execute(
                    """
                    SELECT day, route, subtab, active_ms, visits, events, last_seen_at
                    FROM view_daily
                    ORDER BY day DESC, route ASC, subtab ASC
                    """
                ).fetchall()
                return {
                    "generated_at": _iso(now_dt),
                    "retention_days": RETENTION_DAYS,
                    "route_policy": ROUTE_POLICY,
                    "daily": [dict(row) for row in rows],
                }
            finally:
                conn.close()

    def export_data(self, *, now: datetime | None = None) -> dict[str, Any]:
        now_dt = now or _utc_now()
        base: dict[str, Any] = {
            "version": 1,
            "exported_at": _iso(now_dt),
            "retention_days": RETENTION_DAYS,
            "route_policy": ROUTE_POLICY,
            "events": [],
            "view_daily": [],
        }
        if self.demo or not self.db_path.exists():
            return base
        with self._lock:
            conn = self._connect()
            try:
                self._prune_conn(conn, now_dt)
                conn.commit()
                event_rows = conn.execute("SELECT * FROM ui_events ORDER BY id ASC").fetchall()
                daily_rows = conn.execute(
                    """
                    SELECT day, route, subtab, active_ms, visits, events, last_seen_at
                    FROM view_daily
                    ORDER BY day DESC, route ASC, subtab ASC
                    """
                ).fetchall()
                events = []
                for row in event_rows:
                    record = {k: row[k] for k in ("day", "type", *_COLUMNS[3:]) if row[k] is not None and k != "type"}
                    record["type"] = row["type"]
                    if row["day"] is not None:
                        record["day"] = row["day"]
                    record["received_at"] = row["received_at"]
                    if record.get("feed_docked") is not None:
                        record["feed_docked"] = bool(record["feed_docked"])
                    events.append(record)
                base["events"] = events
                base["view_daily"] = [dict(row) for row in daily_rows]
                return base
            finally:
                conn.close()

    def last_visit_by_route(self) -> dict[tuple[str, str], str]:
        """Latest day each (route, subtab) was viewed, per ``view_daily``."""
        if self.demo or not self.db_path.exists():
            return {}
        with self._lock:
            conn = self._connect()
            try:
                rows = conn.execute(
                    "SELECT route, subtab, MAX(day) AS day FROM view_daily WHERE visits > 0 GROUP BY route, subtab"
                ).fetchall()
                return {(r["route"], r["subtab"]): r["day"] for r in rows}
            finally:
                conn.close()

    def latest_signal_by_route(self) -> dict[tuple[str, str], dict[str, Any]]:
        """Most recent non-zero badge count seen per (route, subtab), and its day."""
        if self.demo or not self.db_path.exists():
            return {}
        with self._lock:
            conn = self._connect()
            try:
                rows = conn.execute(
                    """
                    SELECT route, subtab, day, count, received_at
                    FROM ui_events
                    WHERE type = 'badge_seen' AND count > 0
                    ORDER BY received_at ASC
                    """
                ).fetchall()
                out: dict[tuple[str, str], dict[str, Any]] = {}
                for r in rows:
                    out[(r["route"], r["subtab"])] = {"day": r["day"], "count": int(r["count"])}
                return out
            finally:
                conn.close()

    def first_event_day(self) -> str | None:
        """Day telemetry first recorded anything; the clock for never-visited routes."""
        if self.demo or not self.db_path.exists():
            return None
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute("SELECT MIN(day) AS day FROM ui_events").fetchone()
                return row["day"] if row else None
            finally:
                conn.close()

    def overdue_routes(self, *, now: datetime | None = None) -> list[dict[str, Any]]:
        """Declarative route policy + daily rollup -> routes that are overdue or stale-unread.

        A route is *overdue* when a signal (non-zero badge) exists today and the
        route was not visited today (``threshold_days`` = 0), and *stale-unread*
        when it has not been visited for ``threshold_days`` or longer. A route
        that has never been visited only counts once telemetry itself is that old,
        so a fresh install is not nudged on day one.
        """
        now_dt = (now or _utc_now()).astimezone(timezone.utc)
        today = _day(now_dt)
        visits = self.last_visit_by_route()
        signals = self.latest_signal_by_route()
        first_day = self.first_event_day()
        first_age = (
            (now_dt.date() - datetime.strptime(first_day, "%Y-%m-%d").date()).days if first_day else None
        )
        out: list[dict[str, Any]] = []
        for policy in ROUTE_POLICY:
            key = (policy["route"], policy["subtab"])
            last = visits.get(key)
            signal = signals.get(key)
            threshold = int(policy["threshold_days"])
            reason: str | None = None
            if threshold == 0:
                if signal and signal["day"] == today and last != today:
                    reason = "overdue"
            elif last is None:
                if signal or (not policy["require_signal"] and first_age is not None and first_age >= threshold):
                    reason = "stale_unread"
            else:
                age = (now_dt.date() - datetime.strptime(last, "%Y-%m-%d").date()).days
                if age >= threshold:
                    reason = "stale_unread"
            if reason is None:
                continue
            out.append(
                {
                    "id": policy["id"],
                    "route": policy["route"],
                    "subtab": policy["subtab"],
                    "label": policy["label"],
                    "reason": reason,
                    "last_visit": last,
                    "days_since_visit": (
                        (now_dt.date() - datetime.strptime(last, "%Y-%m-%d").date()).days
                        if last
                        else first_age
                    ),
                    "signal_count": int(signal["count"]) if signal else 0,
                    "threshold_days": threshold,
                }
            )
        return out

    def wipe(self) -> int:
        if self.demo or not self.db_path.exists():
            return 0
        with self._lock:
            conn = self._connect()
            try:
                cur = conn.execute("DELETE FROM ui_events")
                deleted = int(cur.rowcount or 0)
                conn.execute("DELETE FROM sqlite_sequence WHERE name = 'ui_events'")
                conn.commit()
                conn.execute("VACUUM")
                return deleted
            finally:
                conn.close()
