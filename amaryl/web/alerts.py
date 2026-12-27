"""Soft amber operational blocker alerts store (`$XDG_STATE_HOME/dx-alerts`).

Local sandboxed agents drop atomic JSON files into `<alerts_dir>/<safe_key>.json`
without needing `board-token` or `web.sock`. Authenticated founders or local tools
with the board token can also raise, resolve, or delete alerts over HTTP.
"""

from __future__ import annotations

import json
import os
import re
import tempfile
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from ..backend import parse_time, stamp_now, utc_now, validate_bead_id
from ..config import BoardConfig
from ..demo_data import load_demo_raw

SAFE_ALERT_KEY_SUB_RE = re.compile(r"[^A-Za-z0-9._-]+")
VALID_SEVERITIES = frozenset({"warn", "info", "error"})
# `critical` is the push-notification escalation level; store it as `error` rather than
# downgrading it to a routine `warn` notice.
SEVERITY_ALIASES = {"critical": "error"}
MAX_KEY_LEN = 256
MAX_SAFE_KEY_LEN = 120
MAX_TTL_SECONDS = 30 * 86400
MAX_PUSHED_HISTORY = 256


def _clean_line(value: Any, limit: int = 400) -> str:
    return " ".join(str(value or "").split())[:limit]


def normalize_alert_severity(value: Any) -> str:
    """Map accepted severities onto the stored set without downgrading `critical`."""
    raw = str(value or "warn").strip().lower()
    mapped = SEVERITY_ALIASES.get(raw, raw)
    return mapped if mapped in VALID_SEVERITIES else "warn"


def safe_alert_key(key: Any) -> str:
    """Validate an alert key and convert it to a traversal-safe filename stem."""
    if not isinstance(key, str):
        raise ValueError("Alert key must be a string.")
    raw = key.strip()
    if not raw or len(raw) > MAX_KEY_LEN:
        raise ValueError("Invalid alert key.")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        raise ValueError("Invalid alert key.")
    if raw in {".", ".."} or raw.startswith(("/", "\\")) or "\\" in raw or ".." in raw:
        raise ValueError("Invalid alert key.")
    safe = SAFE_ALERT_KEY_SUB_RE.sub("_", raw).strip("._-")[:MAX_SAFE_KEY_LEN].strip("._-")
    if not safe or safe in {".", ".."} or ".." in safe:
        raise ValueError("Invalid alert key.")
    return safe


def extract_closed_bead_ids(board_snapshot: dict[str, Any] | None) -> set[str]:
    """Return Bead IDs explicitly confirmed `closed` in a board snapshot."""
    if not isinstance(board_snapshot, dict):
        return set()
    closed_ids: set[str] = set()
    for row in board_snapshot.get("closed") or []:
        if isinstance(row, dict) and row.get("id"):
            closed_ids.add(str(row["id"]))
    for row in board_snapshot.get("all_issues") or []:
        if isinstance(row, dict) and row.get("id") and str(row.get("status") or "").strip().lower() == "closed":
            closed_ids.add(str(row["id"]))
    return closed_ids


def _normalize_record(
    raw: Any,
    *,
    default_ttl_seconds: int = 86400,
) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    raw_version = raw.get("version", 1)
    if isinstance(raw_version, bool) or not isinstance(raw_version, int) or raw_version != 1:
        return None
    try:
        key_raw = str(raw.get("key") or "").strip()
        safe_alert_key(key_raw)
    except ValueError:
        return None

    summary = _clean_line(raw.get("summary"), 400)
    if not summary:
        return None

    raw_sev = str(raw.get("severity") or "warn").strip().lower()
    severity = normalize_alert_severity(raw_sev)

    raw_status = str(raw.get("status") or "active").strip().lower()
    status = "resolved" if raw_status == "resolved" else "active"

    raw_bead = str(raw.get("bead") or "").strip()
    bead = ""
    if raw_bead:
        try:
            bead = validate_bead_id(raw_bead)
        except ValueError:
            bead = ""

    raw_ttl = raw.get("ttl_seconds")
    if raw_ttl is None:
        ttl_seconds = max(1, int(default_ttl_seconds))
    elif isinstance(raw_ttl, bool):
        return None
    else:
        try:
            ttl_seconds = int(raw_ttl)
        except (TypeError, ValueError):
            return None
        if ttl_seconds <= 0:
            return None

    updated_dt = parse_time(raw.get("updated_at")) or parse_time(raw.get("created_at"))
    if updated_dt is None:
        return None
    created_dt = parse_time(raw.get("created_at")) or updated_dt

    resolved_at: str | None = None
    if status == "resolved":
        res_dt = parse_time(raw.get("resolved_at")) or updated_dt
        resolved_at = res_dt.strftime("%Y-%m-%dT%H:%M:%SZ")

    return {
        "version": 1,
        "key": key_raw,
        "severity": severity,
        "status": status,
        "source": _clean_line(raw.get("source"), 120),
        "repo": _clean_line(raw.get("repo"), 120),
        "bead": bead,
        "summary": summary,
        "action": _clean_line(raw.get("action"), 400),
        "created_at": created_dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "updated_at": updated_dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "resolved_at": resolved_at,
        "ttl_seconds": ttl_seconds,
    }


def _is_expired(record: dict[str, Any], now: datetime) -> bool:
    updated_dt = parse_time(record.get("updated_at")) or parse_time(record.get("created_at"))
    if updated_dt is None:
        return True
    ttl = int(record.get("ttl_seconds") or 86400)
    if ttl <= 0:
        return True
    return now > updated_dt + timedelta(seconds=ttl)


def _atomic_write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    payload = json.dumps(data, indent=2, sort_keys=True) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.stem[:20]}-", suffix=".tmp", dir=str(path.parent))
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
        os.replace(tmp_name, path)
        os.chmod(path, 0o600)
    except BaseException:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
        raise


class AlertPushTracker:
    """Deduplicates best-effort Web Push alerts by `(key, created_at)`."""

    def __init__(self, state_file: Path | None = None) -> None:
        self._state_file = state_file
        self._lock = threading.Lock()
        self._loaded = False
        self._history: list[tuple[str, str]] = []
        self._seen: set[tuple[str, str]] = set()

    def _ensure_loaded_locked(self) -> None:
        if self._loaded:
            return
        self._loaded = True
        if self._state_file is None or not self._state_file.is_file():
            return
        try:
            raw = json.loads(self._state_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return
        rows = raw.get("pushed") if isinstance(raw, dict) else raw
        if not isinstance(rows, list):
            return
        for entry in rows[-MAX_PUSHED_HISTORY:]:
            if (
                isinstance(entry, (list, tuple))
                and len(entry) == 2
                and isinstance(entry[0], str)
                and isinstance(entry[1], str)
                and entry[0]
                and entry[1]
            ):
                pair = (entry[0], entry[1])
                if pair not in self._seen:
                    self._seen.add(pair)
                    self._history.append(pair)

    def _save_locked(self) -> None:
        if self._state_file is None:
            return
        try:
            _atomic_write_json(
                self._state_file,
                {"pushed": [[k, ts] for k, ts in self._history[-MAX_PUSHED_HISTORY:]]},
            )
        except OSError:
            pass

    def seed(self, alerts: list[dict[str, Any]]) -> None:
        with self._lock:
            self._ensure_loaded_locked()
            for alert in alerts:
                k = str(alert.get("key") or "")
                c = str(alert.get("created_at") or "")
                if k and c:
                    pair = (k, c)
                    if pair not in self._seen:
                        self._seen.add(pair)
                        self._history.append(pair)
            if len(self._history) > MAX_PUSHED_HISTORY:
                self._history = self._history[-MAX_PUSHED_HISTORY:]
                self._seen = set(self._history)

    def clear_key(self, key: str) -> None:
        with self._lock:
            self._ensure_loaded_locked()
            kept = [pair for pair in self._history if pair[0] != key]
            if len(kept) != len(self._history):
                self._history = kept
                self._seen = set(kept)
                self._save_locked()

    def prune_inactive(self, active_keys: set[str]) -> None:
        with self._lock:
            self._ensure_loaded_locked()
            kept = [pair for pair in self._history if pair[0] in active_keys]
            if len(kept) != len(self._history):
                self._history = kept
                self._seen = set(kept)
                self._save_locked()

    def claim_unpushed(self, alerts: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Mark newly active `(key, created_at)` identities as pushed and return them."""
        with self._lock:
            self._ensure_loaded_locked()
            unpushed: list[dict[str, Any]] = []
            for alert in alerts:
                if alert.get("status") != "active":
                    continue
                k = str(alert.get("key") or "")
                c = str(alert.get("created_at") or "")
                if not k or not c:
                    continue
                pair = (k, c)
                if pair in self._seen:
                    continue
                self._seen.add(pair)
                self._history.append(pair)
                unpushed.append(dict(alert))
            if unpushed:
                if len(self._history) > MAX_PUSHED_HISTORY:
                    self._history = self._history[-MAX_PUSHED_HISTORY:]
                    self._seen = set(self._history)
                self._save_locked()
            return unpushed


class AlertStore:
    """Mtime/dir-stat cached file-dropbox (or in-memory demo) alert store."""

    def __init__(
        self,
        alerts_dir: Path | None,
        *,
        default_ttl_seconds: int = 86400,
        demo: bool = False,
        initial_alerts: list[dict[str, Any]] | None = None,
        push_tracker: AlertPushTracker | None = None,
    ) -> None:
        self.alerts_dir = alerts_dir
        self.default_ttl_seconds = max(1, int(default_ttl_seconds))
        self.demo = bool(demo)
        self.push_tracker = push_tracker or AlertPushTracker(None)
        self._lock = threading.Lock()
        self._cache_sig: tuple[int, tuple[tuple[str, int, int, int], ...]] | None = None
        self._records_cache: dict[str, tuple[Path | None, dict[str, Any]]] = {}
        if alerts_dir is None:
            seeded: list[dict[str, Any]] = []
            for raw in initial_alerts or []:
                norm = _normalize_record(raw, default_ttl_seconds=self.default_ttl_seconds)
                if norm is not None:
                    self._records_cache[norm["key"]] = (None, norm)
                    seeded.append(norm)
            if self.demo and seeded:
                self.push_tracker.seed(seeded)

    @classmethod
    def from_config(cls, cfg: BoardConfig) -> "AlertStore":
        if cfg.demo:
            raw_alerts = load_demo_raw().get("alerts") or []
            return cls(
                None,
                default_ttl_seconds=cfg.alerts_default_ttl_seconds,
                demo=True,
                initial_alerts=raw_alerts,
                push_tracker=AlertPushTracker(None),
            )
        state_file = cfg.state_dir / "pushed-alerts.json"
        return cls(
            cfg.resolved_alerts_dir,
            default_ttl_seconds=cfg.alerts_default_ttl_seconds,
            demo=False,
            push_tracker=AlertPushTracker(state_file),
        )

    def _safe_file_path(self, key: str) -> Path:
        assert self.alerts_dir is not None
        safe_key = safe_alert_key(key)
        base = self.alerts_dir.resolve()
        candidate = (base / f"{safe_key}.json").resolve()
        if candidate.parent != base:
            raise ValueError("Invalid alert key path.")
        return candidate

    def _load_records_locked(self) -> dict[str, tuple[Path | None, dict[str, Any]]]:
        if self.alerts_dir is None:
            return dict(self._records_cache)
        if not self.alerts_dir.is_dir():
            self._cache_sig = None
            self._records_cache = {}
            return {}
        try:
            dir_stat = self.alerts_dir.stat()
            entries: list[tuple[str, int, int, int, Path]] = []
            with os.scandir(self.alerts_dir) as it:
                for entry in it:
                    name = entry.name
                    if name.startswith(".") or not name.endswith(".json"):
                        continue
                    try:
                        if not entry.is_file(follow_symlinks=False):
                            continue
                        st = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    entries.append((name, st.st_mtime_ns, st.st_size, st.st_ino, Path(entry.path)))
        except OSError:
            self._cache_sig = None
            self._records_cache = {}
            return {}

        entries.sort(key=lambda item: item[0])
        sig = (
            dir_stat.st_mtime_ns,
            tuple((name, mtime, size, ino) for name, mtime, size, ino, _ in entries),
        )
        if self._cache_sig == sig:
            return dict(self._records_cache)

        loaded: dict[str, tuple[Path | None, dict[str, Any]]] = {}
        for _, _, _, _, path in entries:
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                continue
            norm = _normalize_record(raw, default_ttl_seconds=self.default_ttl_seconds)
            if norm is None:
                continue
            k = norm["key"]
            prev = loaded.get(k)
            if prev is None or (norm["updated_at"], norm["created_at"]) >= (
                prev[1]["updated_at"],
                prev[1]["created_at"],
            ):
                loaded[k] = (path, norm)

        self._cache_sig = sig
        self._records_cache = loaded
        return dict(loaded)

    def _resolve_locked(
        self,
        key: str,
        *,
        reason: str = "",
        now: datetime | None = None,
    ) -> tuple[dict[str, Any] | None, bool]:
        safe_alert_key(key)
        now_dt = now or utc_now()
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        records = self._load_records_locked()

        found = records.get(key)
        target_path: Path | None = None
        record: dict[str, Any] | None = None
        if found is not None:
            target_path, record = found
        elif self.alerts_dir is not None:
            candidate = self._safe_file_path(key)
            if candidate.is_file():
                try:
                    raw = json.loads(candidate.read_text(encoding="utf-8"))
                    norm = _normalize_record(raw, default_ttl_seconds=self.default_ttl_seconds)
                    if norm is not None:
                        target_path = candidate
                        record = norm
                except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                    pass

        if record is None:
            return None, False

        was_active = record["status"] == "active" and not _is_expired(record, now_dt)
        if record["status"] == "resolved":
            return dict(record), False

        updated = dict(record)
        updated["status"] = "resolved"
        updated["resolved_at"] = now_iso
        updated["updated_at"] = now_iso
        clean_reason = _clean_line(reason, 200)
        if clean_reason:
            updated["resolve_reason"] = clean_reason

        if self.alerts_dir is None:
            self._records_cache[updated["key"]] = (None, updated)
        else:
            write_path = target_path or self._safe_file_path(updated["key"])
            _atomic_write_json(write_path, updated)
            self._cache_sig = None

        self.push_tracker.clear_key(updated["key"])
        return dict(updated), was_active

    def raise_alert_with_status(
        self,
        *,
        key: str,
        summary: str,
        action: str = "",
        source: str = "",
        repo: str = "",
        bead: str = "",
        severity: str = "warn",
        ttl_seconds: int | None = None,
        now: datetime | None = None,
    ) -> tuple[dict[str, Any], bool]:
        clean_key = key.strip() if isinstance(key, str) else ""
        safe_alert_key(clean_key)
        clean_summary = _clean_line(summary, 400)
        if not clean_summary:
            raise ValueError("Alert summary cannot be empty.")

        sev_raw = str(severity or "warn").strip().lower()
        sev_raw = SEVERITY_ALIASES.get(sev_raw, sev_raw)
        if sev_raw not in VALID_SEVERITIES:
            raise ValueError(f"Invalid alert severity: {severity!r}")

        clean_bead = str(bead or "").strip()
        if clean_bead:
            clean_bead = validate_bead_id(clean_bead)

        if ttl_seconds is None:
            ttl = self.default_ttl_seconds
        elif isinstance(ttl_seconds, bool) or not isinstance(ttl_seconds, int) or ttl_seconds <= 0 or ttl_seconds > MAX_TTL_SECONDS:
            raise ValueError("ttl_seconds must be a positive integer within 30 days.")
        else:
            ttl = ttl_seconds

        now_dt = now or utc_now()
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")

        with self._lock:
            records = self._load_records_locked()
            existing_entry = records.get(clean_key)
            existing = existing_entry[1] if existing_entry else None
            if existing is not None and existing["status"] == "active" and not _is_expired(existing, now_dt):
                created_at = existing["created_at"]
                created = False
            else:
                created_at = now_iso
                created = True

            record = {
                "version": 1,
                "key": clean_key,
                "severity": sev_raw,
                "status": "active",
                "source": _clean_line(source, 120),
                "repo": _clean_line(repo, 120),
                "bead": clean_bead,
                "summary": clean_summary,
                "action": _clean_line(action, 400),
                "created_at": created_at,
                "updated_at": now_iso,
                "resolved_at": None,
                "ttl_seconds": ttl,
            }

            if self.alerts_dir is None:
                self._records_cache[clean_key] = (None, record)
            else:
                write_path = (existing_entry[0] if existing_entry and existing_entry[0] else None) or self._safe_file_path(clean_key)
                _atomic_write_json(write_path, record)
                self._cache_sig = None

            return dict(record), created

    def raise_alert(
        self,
        *,
        key: str,
        summary: str,
        action: str = "",
        source: str = "",
        repo: str = "",
        bead: str = "",
        severity: str = "warn",
        ttl_seconds: int | None = None,
        now: datetime | None = None,
    ) -> dict[str, Any]:
        record, _ = self.raise_alert_with_status(
            key=key,
            summary=summary,
            action=action,
            source=source,
            repo=repo,
            bead=bead,
            severity=severity,
            ttl_seconds=ttl_seconds,
            now=now,
        )
        return record

    def resolve_alert(
        self,
        key: str,
        reason: str = "",
        *,
        now: datetime | None = None,
    ) -> tuple[dict[str, Any] | None, bool]:
        with self._lock:
            return self._resolve_locked(key, reason=reason, now=now)

    def delete_alert(self, key: str) -> bool:
        safe_alert_key(key)
        clean_key = key.strip()
        with self._lock:
            records = self._load_records_locked()
            found = records.get(clean_key)
            if self.alerts_dir is None:
                existed = self._records_cache.pop(clean_key, None) is not None
                if existed:
                    self.push_tracker.clear_key(clean_key)
                return existed

            target = found[0] if found and found[0] is not None else self._safe_file_path(clean_key)
            base = self.alerts_dir.resolve()
            resolved = target.resolve()
            if resolved.parent != base:
                raise ValueError("Invalid alert key path.")
            existed = resolved.is_file()
            if existed:
                resolved.unlink()
            self._cache_sig = None
            if existed:
                self.push_tracker.clear_key(clean_key)
            return existed

    def reconcile_closed_beads(
        self,
        closed_bead_ids: set[str],
        *,
        now: datetime | None = None,
    ) -> list[str]:
        """Auto-resolve active alerts whose `bead` ID is confirmed closed."""
        if not closed_bead_ids:
            return []
        now_dt = now or utc_now()
        resolved_keys: list[str] = []
        with self._lock:
            records = self._load_records_locked()
            for key, (_, rec) in list(records.items()):
                bead = rec.get("bead") or ""
                if rec.get("status") == "active" and bead and bead in closed_bead_ids:
                    _, changed = self._resolve_locked(key, reason="bead_closed", now=now_dt)
                    if changed:
                        resolved_keys.append(key)
        return resolved_keys

    def list_active(
        self,
        *,
        closed_bead_ids: set[str] | None = None,
        now: datetime | None = None,
    ) -> list[dict[str, Any]]:
        now_dt = now or utc_now()
        with self._lock:
            records = self._load_records_locked()
            if closed_bead_ids:
                for key, (_, rec) in list(records.items()):
                    bead = rec.get("bead") or ""
                    if rec.get("status") == "active" and bead and bead in closed_bead_ids:
                        self._resolve_locked(key, reason="bead_closed", now=now_dt)
                records = self._load_records_locked()

            active: list[dict[str, Any]] = []
            for _, rec in records.values():
                if rec.get("status") != "active":
                    continue
                if _is_expired(rec, now_dt):
                    continue
                active.append(dict(rec))

        def _sort_key(row: dict[str, Any]) -> tuple[float, float, str]:
            u = parse_time(row.get("updated_at")) or datetime.min.replace(tzinfo=timezone.utc)
            c = parse_time(row.get("created_at")) or datetime.min.replace(tzinfo=timezone.utc)
            return (u.timestamp(), c.timestamp(), str(row.get("key") or ""))

        active.sort(key=_sort_key, reverse=True)
        return active


DEGRADED_SOURCE_PATIENCE_SECONDS = 20.0
DEGRADED_SOURCE_ALERT_PREFIX = "degraded-source"


def _iso_utc(value: datetime) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class DegradedSourceTracker:
    """Patience-gated health state for a source whose reads can fail transiently.

    A single failed read leaves the source `pending`; it only becomes `degraded`
    (and emits a warning) once failures persist for `patience_seconds`. The last
    healthy observation is preserved so stale data keeps an honest `last_seen_at`
    timestamp instead of looking fresh.
    """

    def __init__(self, patience_seconds: float = DEGRADED_SOURCE_PATIENCE_SECONDS) -> None:
        self.patience_seconds = max(0.0, float(patience_seconds))
        self._lock = threading.Lock()
        self._sources: dict[str, dict[str, Any]] = {}

    def observe(
        self,
        source: str,
        *,
        ok: bool,
        reason: str = "",
        detail: str = "",
        now: datetime | None = None,
        last_seen_at: str | None = None,
    ) -> dict[str, Any]:
        name = _clean_line(source, 80) or "source"
        now_dt = now or utc_now()
        if now_dt.tzinfo is None:
            now_dt = now_dt.replace(tzinfo=timezone.utc)
        now_iso = _iso_utc(now_dt)
        with self._lock:
            entry = self._sources.get(name) or {
                "last_seen_at": None,
                "first_failure_dt": None,
                "reason": "",
                "detail": "",
            }
            if ok:
                seen_iso = last_seen_at or now_iso
                seen_dt = parse_time(seen_iso) or now_dt
                entry = {
                    "last_seen_at": seen_iso,
                    "last_seen_dt": seen_dt,
                    "first_failure_dt": None,
                    "reason": "",
                    "detail": "",
                }
                state = "ok"
                degraded = False
                first_failure_at = None
                degraded_since = None
                reason_out = ""
                detail_out = ""
            else:
                first_dt = entry.get("first_failure_dt") or now_dt
                entry["first_failure_dt"] = first_dt
                entry["reason"] = _clean_line(reason, 120)
                entry["detail"] = _clean_line(detail, 240)
                elapsed = max(0.0, (now_dt - first_dt).total_seconds())
                degraded = elapsed >= self.patience_seconds
                state = "degraded" if degraded else "pending"
                first_failure_at = _iso_utc(first_dt)
                degraded_since = first_failure_at if degraded else None
                reason_out = entry["reason"]
                detail_out = entry["detail"]
            self._sources[name] = entry
            last_seen_iso = entry.get("last_seen_at")
            warning = ""
            if degraded:
                why_bits = [bit for bit in dict.fromkeys((reason_out, detail_out)) if bit]
                why = f": {', '.join(why_bits)}" if why_bits else ""
                if last_seen_iso:
                    warning = f"{name} source is degraded{why}; showing last-seen data from {last_seen_iso}."
                else:
                    warning = f"{name} source is degraded{why}; live state is unknown."
            return {
                "source": name,
                "state": state,
                "degraded": degraded,
                "pending": state == "pending",
                "reason": reason_out,
                "detail": detail_out,
                "last_seen_at": last_seen_iso,
                "first_failure_at": first_failure_at,
                "degraded_since": degraded_since,
                "observed_at": now_iso,
                "warning": warning,
            }

    def reset(self, source: str | None = None) -> None:
        with self._lock:
            if source is None:
                self._sources.clear()
            else:
                self._sources.pop(_clean_line(source, 80) or "source", None)


def degraded_source_alert_key(source: str) -> str:
    return f"{DEGRADED_SOURCE_ALERT_PREFIX}:{safe_alert_key(source)}"


def sync_degraded_source_alert(
    store: "AlertStore",
    state: dict[str, Any],
    *,
    summary: str = "",
    now: datetime | None = None,
) -> dict[str, Any] | None:
    """Raise a soft alert for a degraded source; resolve it when the source recovers."""
    source = str(state.get("source") or "source")
    key = degraded_source_alert_key(source)
    if state.get("degraded"):
        why_bits = [
            bit
            for bit in dict.fromkeys(
                (str(state.get("reason") or ""), str(state.get("detail") or ""))
            )
            if bit
        ]
        detail = ", ".join(why_bits) or "unreachable"
        return store.raise_alert(
            key=key,
            summary=summary or f"{source} source is blind: {detail}",
            action="Check the source probe. Last-seen data is stale until it recovers.",
            source=DEGRADED_SOURCE_ALERT_PREFIX,
            severity="warn",
            now=now,
        )
    if state.get("state") == "ok":
        store.resolve_alert(key, reason="source_recovered", now=now)
    return None


def format_alert_push_payload(alert: dict[str, Any]) -> dict[str, str]:
    """Build the `/api/push/send` JSON payload for a newly active soft alert."""
    source = str(alert.get("source") or alert.get("repo") or "Amaryl").strip() or "Amaryl"
    summary = str(alert.get("summary") or "Operational blocker detected").strip()
    action = str(alert.get("action") or "").strip()
    body = (f"{summary} — {action}" if action else summary)[:1000] or "Operational blocker detected"
    tag_key = safe_alert_key(str(alert.get("key") or "alert"))
    raw_sev = str(alert.get("severity") or "warn").strip().lower()
    push_severity = "critical" if raw_sev in ("critical", "error") else "warning"
    return {
        "title": f"Blocker: {source}"[:120],
        "body": body,
        "url": "/#/home",
        "tag": f"amaryl:alert:{tag_key}"[:120],
        "severity": push_severity,
        "urgency": "high",
    }
