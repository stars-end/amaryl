"""Fleet -> Shipping Speed: read-only reader for the pre-computed shipping snapshot.

The snapshot is written by an external periodic collector into
``$XDG_STATE_HOME/dx-shipping-speed/latest.json`` (plus one rollup row per UTC
hour in ``history.jsonl``). This module never computes anything itself: it reads
those two files, caches them by ``(mtime, size)`` so a warm call is a dict lookup,
and reports a clear "not available" state instead of raising when the collector
has not run yet or wrote something unreadable.

Contract: ``schema_version: 1``. Missing numeric fields are ``null`` and pass
through as ``null`` (never silently zero).
"""

from __future__ import annotations

from collections import deque
from datetime import datetime, timezone
import json
import math
import os
import threading
import time
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 1
WINDOWS = ("24h", "72h", "7d")
WINDOW_SECONDS = {"24h": 24 * 3600, "72h": 72 * 3600, "7d": 7 * 24 * 3600}
PRIMITIVES = ("waterfall", "ci_burn", "queue_capacity", "friction", "control_plane")

# History keys whose window aggregate is a peak (max) rather than a mean,
# mirroring the collector's ``PEAK_METRIC_SUFFIXES`` so both agree on the same
# number. The tail after the last ``.`` is the metric name.
PEAK_METRIC_SUFFIXES = frozenset(
    {
        "oldest_open_pr_age_s",
        "stale_in_progress",
        "parked_in_progress",
        "thrash_top_score",
        "thrash_red_incidents",
        "daemons_unhealthy",
        "max_restarts_24h",
        "max_rss_mb",
        "unit_fail_pct_max",
        "unit_duration_p90_max_s",
        "amaryl_p95_ms",
        "worker_tool_errors",
        "worker_tdd_exits",
        "anomalies",
        "synthetic_wakes",
        "queued_while_busy",
        "worker_launches",
        "pool_saturated_events",
        "pool_full_events",
        "slot_busy_events",
    }
)
_MAX_HISTORY_BYTES = 2 * 1024 * 1024


# Explicit unit for every metric the shipping collector can report, keyed by
# the snapshot's metric name (or rule-only definition where the reason carries
# no standalone metric). Reason rules are formatted in this unit, so a count is
# never rendered as minutes (no suffix guessing).
METRIC_UNITS: dict[str, str] = {
    # waterfall
    "ttm_p50_s": "seconds",
    "ttm_p90_s": "seconds",
    "first_pass_clean_pct": "ratio",
    "clean_dirty_penalty_s": "seconds",
    "merged_count": "count",
    # ci_burn
    "gross_usd_per_day": "usd_per_day",
    "std_minutes": "minutes",
    "slim_minutes": "minutes",
    "runner_minutes": "minutes",
    "sampled_runs": "count",
    "repos_covered": "count",
    "repos_total": "count",
    # queue_capacity
    "ready_p0": "count",
    "ready_p1": "count",
    "active_workers": "count",
    "free_slots": "count",
    "zero_worker_pct": "percent",
    "oldest_open_pr_age_s": "seconds",
    "stale_in_progress": "count",
    "pool_saturated_events": "count",
    "pool_full_events": "count",
    "local_needs_busy_events": "count",
    # friction
    "blocked_pct": "percent",
    "queued_while_busy": "count",
    "synthetic_wakes": "count",
    "worker_tool_errors": "count",
    "anomalies": "count",
    "thrash_top_score": "score",
    # control_plane
    "unit_fail_pct_max": "percent",
    "unit_duration_p90_max_s": "seconds",
    "daemons_unhealthy": "count",
    "operator_stopped_units": "count",
    "max_restarts_24h": "count",
    "max_rss_mb": "megabytes",
    "amaryl_p95_ms": "milliseconds",
    # rule-only definitions without a standalone snapshot metric
    "friction_backfilling": "percent",
    "source_unavailable": "count",
    "no_ci_runs": "count",
    "no_queue_samples": "count",
    "no_friction_samples": "count",
    "no_control_samples": "count",
    "deadline_timeout": "count",
    "collector_error": "count",
}

# Every rule id emitted by the live dx-shipping-speed collector, keyed by its
# stem (rule id without the trailing ``_warn`` / ``_red`` qualifier), mapped to
# the metric definition whose unit formats it. All real rules are listed
# explicitly so none falls through to the unknown-rule default. Legacy spellings
# are kept for snapshots written before the collector was renamed.
RULE_METRIC_KEYS: dict[str, str] = {
    # every live collector rule
    "amaryl_p95_ms": "amaryl_p95_ms",
    "anomalies": "anomalies",
    "blocked_pct": "blocked_pct",
    "ci_burn_repo_unavailable": "repos_total",
    "ci_burn_usd_per_day": "gross_usd_per_day",
    "clean_dirty_penalty": "clean_dirty_penalty_s",
    "collector_error": "collector_error",
    "daemons_unhealthy": "daemons_unhealthy",
    "deadline_timeout": "deadline_timeout",
    "first_pass_clean_below": "first_pass_clean_pct",
    "friction_backfilling": "friction_backfilling",
    "insufficient_merged_samples": "merged_count",
    "max_restarts_24h": "max_restarts_24h",
    "max_rss_mb": "max_rss_mb",
    "no_ci_runs": "no_ci_runs",
    "no_control_samples": "no_control_samples",
    "no_friction_samples": "no_friction_samples",
    "no_queue_samples": "no_queue_samples",
    "oldest_open_pr_age": "oldest_open_pr_age_s",
    "pool_saturated": "pool_saturated_events",
    "pool_full": "pool_full_events",
    "local_needs_busy": "local_needs_busy_events",
    "queued_while_busy": "queued_while_busy",
    "source_unavailable": "source_unavailable",
    "stale_in_progress": "stale_in_progress",
    "thrash_top_score": "thrash_top_score",
    "ttm_p90": "ttm_p90_s",
    "unit_fail_pct_max": "unit_fail_pct_max",
    "worker_tool_errors": "worker_tool_errors",
    "zero_worker_pct": "zero_worker_pct",
    # legacy/older fixture spellings and metrics that are not thresholds today
    "clean_dirty_penalty_s": "clean_dirty_penalty_s",
    "first_pass_clean": "first_pass_clean_pct",
    "oldest_open_pr_age_s": "oldest_open_pr_age_s",
    "ttm_p50": "ttm_p50_s",
    "ttm_p50_s": "ttm_p50_s",
    "ttm_p90_s": "ttm_p90_s",
    "unit_duration_p90_max": "unit_duration_p90_max_s",
    "unit_duration_p90_max_s": "unit_duration_p90_max_s",
}


def metric_unit_for_rule(rule: str) -> str:
    """Unit of a status reason's metric; unknown rules default to a plain number."""
    stem = rule.rsplit("_", 1)[0] if rule.endswith(("_warn", "_red")) else rule
    key = RULE_METRIC_KEYS.get(stem, stem)
    return METRIC_UNITS.get(key, "count")


def annotate_reason_units(snapshot: dict[str, Any]) -> dict[str, Any]:
    """Attach the metric's unit to every status_reason in a snapshot, once."""
    primitives = snapshot.get("primitives")
    if not isinstance(primitives, dict):
        return snapshot
    for primitive in primitives.values():
        if not isinstance(primitive, dict):
            continue
        reasons = primitive.get("status_reasons")
        if not isinstance(reasons, list):
            continue
        for reason in reasons:
            if not isinstance(reason, dict) or "unit" in reason:
                continue
            rule = reason.get("rule")
            if isinstance(rule, str) and rule:
                reason["unit"] = metric_unit_for_rule(rule)
    return snapshot


def default_state_dir() -> Path:
    """``$XDG_STATE_HOME/dx-shipping-speed``, else ``~/.local/state/dx-shipping-speed``."""
    xdg = (os.environ.get("XDG_STATE_HOME") or "").strip()
    base = Path(xdg).expanduser() if xdg else Path.home() / ".local/state"
    return base / "dx-shipping-speed"


def _is_peak(key: str) -> bool:
    return key.rsplit(".", 1)[-1] in PEAK_METRIC_SUFFIXES


def _finite(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if math.isfinite(value) else None


def _parse_iso(value: Any) -> float | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc).timestamp()
    return dt.timestamp()


def _valid_snapshot(data: Any) -> bool:
    return isinstance(data, dict) and isinstance(data.get("primitives"), dict) and isinstance(data.get("windows", {}), dict)


class ShippingSpeedReader:
    """Reads ``latest.json`` + ``history.jsonl`` once per file change.

    ``snapshot(window)`` is synchronous and cheap enough to call on the event
    loop: a warm call is two ``stat`` calls plus dict work (<5 ms). There are no
    network calls and no database reads.
    """

    def __init__(self, state_dir: Path | str, *, demo_snapshot: dict[str, Any] | None = None) -> None:
        self.state_dir = Path(state_dir)
        self.demo_snapshot = annotate_reason_units(demo_snapshot) if demo_snapshot is not None else None
        self._lock = threading.Lock()
        self._cache: tuple[tuple[int, int], dict[str, Any]] | None = None
        self._history_cache: tuple[tuple[int, int], list[dict[str, Any]]] | None = None
        self.reads = 0

    # -- files -------------------------------------------------------------------

    @property
    def cache_info(self) -> dict[str, Any]:
        """What is cached right now (for tests and diagnostics); never the file contents."""
        with self._lock:
            return {
                "latest": self._cache[0] if self._cache else None,
                "history_rows": len(self._history_cache[1]) if self._history_cache else 0,
                "reads": self.reads,
            }

    def _stamp(self, path: Path) -> tuple[int, int] | None:
        try:
            st = path.stat()
        except OSError:
            return None
        return (st.st_mtime_ns, st.st_size)

    def _read_latest(self) -> tuple[dict[str, Any] | None, str | None]:
        """Return ``(snapshot, None)`` or ``(None, reason)``; cached by (mtime, size)."""
        path = self.state_dir / "latest.json"
        stamp = self._stamp(path)
        if stamp is None:
            with self._lock:
                self._cache = None
            return None, "missing"
        with self._lock:
            cached = self._cache
        if cached is not None and cached[0] == stamp:
            return cached[1], None
        self.reads += 1
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, ValueError):
            return None, "corrupt"
        if not _valid_snapshot(data):
            return None, "corrupt"
        if data.get("schema_version") != SCHEMA_VERSION:
            return None, "unsupported_schema"
        annotate_reason_units(data)
        with self._lock:
            self._cache = (stamp, data)
        return data, None

    def _read_history(self) -> list[dict[str, Any]]:
        path = self.state_dir / "history.jsonl"
        stamp = self._stamp(path)
        if stamp is None:
            return []
        with self._lock:
            cached = self._history_cache
        if cached is not None and cached[0] == stamp:
            return cached[1]
        self.reads += 1
        rows: list[dict[str, Any]] = []
        try:
            with path.open("rb") as handle:
                handle.seek(max(0, stamp[1] - _MAX_HISTORY_BYTES))
                if handle.tell() > 0:
                    handle.readline()  # drop the partial first line
                for line in handle:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        row = json.loads(line)
                    except ValueError:
                        continue  # a torn last line must not sink the whole history
                    ts = row.get("ts") if isinstance(row, dict) else None
                    if isinstance(ts, (int, float)) and not isinstance(ts, bool):
                        rows.append(row)
        except OSError:
            return rows
        with self._lock:
            self._history_cache = (stamp, rows)
        return rows

    # -- windows -----------------------------------------------------------------

    def _rollup_from_history(self, now_ts: float, window: str) -> dict[str, Any] | None:
        span = WINDOW_SECONDS[window]
        rows = self._read_history()
        if not rows:
            return None
        # Mirror the collector's window bounds exactly: both the current and the
        # adjacent prior window are half-open ``(lo, hi]``, and the current window's
        # upper bound is ``now + 3600`` so an hour-stamped row just ahead of
        # ``now`` still lands in the current window.
        cur_from, cur_to = now_ts - span, now_ts + 3600
        prev_from, prev_to = now_ts - 2 * span, now_ts - span

        def bucket(rows_in: list[dict[str, Any]]) -> tuple[dict[str, float], dict[str, dict[str, int]], int]:
            values: dict[str, list[float]] = {}
            counts: dict[str, dict[str, int]] = {}
            for row in rows_in:
                statuses = row.get("statuses")
                if isinstance(statuses, dict):
                    for prim, status in statuses.items():
                        buckets = counts.setdefault(str(prim), {"ok": 0, "warn": 0, "red": 0, "unknown": 0})
                        label = str(status)
                        buckets[label if label in buckets else "unknown"] += 1
                metrics = row.get("metrics")
                if not isinstance(metrics, dict):
                    continue
                for key, value in metrics.items():
                    v = _finite(value)
                    if v is not None:
                        values.setdefault(str(key), []).append(v)
            out: dict[str, float] = {}
            for key, vals in sorted(values.items()):
                agg = max(vals) if _is_peak(key) else (sum(vals) / len(vals))
                out[key] = round(agg, 4)
            return out, counts, len(rows_in)

        cur_rows = [r for r in rows if cur_from < float(r["ts"]) <= cur_to]
        prev_rows = [r for r in rows if prev_from < float(r["ts"]) <= prev_to]
        cur_metrics, cur_counts, n_cur = bucket(cur_rows)
        if n_cur == 0:
            return None
        prev_metrics, _, n_prev = bucket(prev_rows)
        delta = {
            key: round(cur_metrics[key] - prev_metrics[key], 4)
            for key in sorted(set(cur_metrics) & set(prev_metrics))
        }
        return {
            "samples": n_cur,
            "from": _iso(cur_from),
            "to": _iso(cur_to),
            "status_counts": cur_counts,
            "metrics": cur_metrics,
            "prior": {"samples": n_prev, "metrics": prev_metrics} if n_prev else {},
            "delta": delta,
            "source": "history",
        }

    def snapshot(self, window: str = "24h", *, now_ts: float | None = None) -> dict[str, Any]:
        if window not in WINDOWS:
            raise ValueError(f"window must be one of {', '.join(WINDOWS)}")
        if self.demo_snapshot is not None:
            snap = self.demo_snapshot
            reason = None
        else:
            snap, reason = self._read_latest()
        if snap is None:
            return {"available": False, "reason": reason, "window": window, "snapshot": None, "window_rollup": None}
        rollup = None
        windows = snap.get("windows") if isinstance(snap.get("windows"), dict) else {}
        candidate = windows.get(window)
        if isinstance(candidate, dict):
            rollup = candidate
        else:
            now = now_ts if now_ts is not None else (_parse_iso(snap.get("generated_at")) or time.time())
            try:
                rollup = self._rollup_from_history(now, window)
            except Exception:  # history is best-effort; the snapshot alone is still useful
                rollup = None
        return {"available": True, "reason": None, "window": window, "snapshot": snap, "window_rollup": rollup}


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class ApiLatencyStats:
    """Bounded in-memory per-route ``/api/*`` latency (p50/p95/max) for ``/api/health``."""

    def __init__(self, *, routes: int = 64, samples: int = 200) -> None:
        self._routes: dict[str, deque[float]] = {}
        self._capacity = max(2, int(samples))
        self._max_routes = max(1, int(routes))
        self._lock = threading.Lock()

    def record(self, route: str, seconds: float) -> None:
        if not route.startswith("/api/") or route == "/api/events":
            return
        value = _finite(seconds)
        if value is None:
            return
        with self._lock:
            bucket = self._routes.get(route)
            if bucket is None:
                if len(self._routes) >= self._max_routes:
                    # drop the route with the fewest samples; it is the least informative
                    smallest = min(self._routes, key=lambda k: len(self._routes[k]))
                    del self._routes[smallest]
                bucket = self._routes.get(route)
            if bucket is None:
                bucket = deque(maxlen=self._capacity)
                self._routes[route] = bucket
            bucket.append(value * 1000.0)

    def snapshot(self) -> dict[str, float]:
        with self._lock:
            return {route: self._p95(values) for route, values in sorted(self._routes.items())}

    def overview(self) -> dict[str, Any]:
        """The worst route p95 in ms, or ``None`` before the first request."""
        with self._lock:
            routes = {route: self._p95(values) for route, values in sorted(self._routes.items())}
        return {
            "routes": len(routes),
            "max_p95_ms": max(routes.values(), default=None),
        }

    @staticmethod
    def _p95(values: deque[float]) -> float:
        if not values:
            return 0.0
        ordered = sorted(values)
        idx = max(0, math.ceil(0.95 * len(ordered)) - 1)
        return round(ordered[idx], 2)


def load_demo_snapshot() -> dict[str, Any]:
    """The synthetic ``schema_version: 1`` fixture served in ``--demo`` mode."""
    from importlib import resources

    raw = resources.files("amaryl.fixtures").joinpath("demo_shipping_speed.json").read_text(encoding="utf-8")
    return annotate_reason_units(json.loads(raw))
