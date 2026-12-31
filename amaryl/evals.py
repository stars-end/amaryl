"""Read-only Model Evals aggregator for Magpie routing logs and objective code-quality ledgers."""

from __future__ import annotations

import gzip
import json
import math
import re
import sys
import threading
import time
from collections import OrderedDict, defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

from .config import BoardConfig

VALID_WINDOWS: tuple[str, ...] = ("24h", "7d", "14d", "30d")
DEFAULT_WINDOW = "7d"
WINDOW_DELTAS: dict[str, timedelta] = {
    "24h": timedelta(hours=24),
    "7d": timedelta(days=7),
    "14d": timedelta(days=14),
    "30d": timedelta(days=30),
}
DEFAULT_CACHE_TTL_SECONDS = 120
SUMMARY_SCHEMA_VERSION = 1
# Versioned projection: same `windows` layout as v1 plus optional top-level
# `weekly_report`, `founder_questions`, `behavioral_findings`, `pairing`,
# `coverage` and `warnings`. Missing/pending facts stay `null` (never `0`).
PROJECTION_SCHEMA_VERSION = 2
SUPPORTED_SUMMARY_SCHEMA_VERSIONS = (SUMMARY_SCHEMA_VERSION, PROJECTION_SCHEMA_VERSION)
WEEKLY_REPORT_SCHEMA_VERSIONS = ("fleet-weekly-report/v1", "fleet-weekly-report/v2")
FOUNDER_QUESTIONS_CAP = 5
BEHAVIORAL_SCAN_SCHEMA_VERSIONS = ("dx-behavioral-scan/1",)
DEFAULT_CANARY_PREMATURE_FAIL_RATE = 0.10
DEFAULT_CANARY_PREMATURE_WARN_RATE = 0.05
DEFAULT_CANARY_PREMATURE_FAIL_COMPARISON = "gte"
DEFAULT_CANARY_PREMATURE_WARN_COMPARISON = "gt"

_CANARY_SEVERITY: dict[str, int] = {"PASS": 1, "WARN": 2, "FAIL": 3}

_ROUTING_FILE_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})\.jsonl(?:\.gz)?$")
_FRAC_SEC_RE = re.compile(r"(\.\d{6})\d+")


def validate_window(window: str | None) -> str:
    """Validate and normalize an evals time window (`24h`, `7d`, `14d`, `30d`)."""
    raw = (window or DEFAULT_WINDOW).strip().lower()
    if raw not in WINDOW_DELTAS:
        raise ValueError(f"window must be one of: {', '.join(VALID_WINDOWS)}")
    return raw


def _parse_timestamp(value: Any) -> datetime | None:
    """Parse ISO-8601 (including >6 fractional digits) or epoch seconds/ms into UTC datetime."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        num = float(value)
        if num <= 0:
            return None
        if num > 1e11:
            num /= 1000.0
        try:
            return datetime.fromtimestamp(num, tz=timezone.utc)
        except (OverflowError, OSError, ValueError):
            return None
    text = str(value).strip()
    if not text:
        return None
    if re.fullmatch(r"\d+(?:\.\d+)?", text):
        try:
            num = float(text)
        except ValueError:
            return None
        if num <= 0:
            return None
        if num > 1e11:
            num /= 1000.0
        try:
            return datetime.fromtimestamp(num, tz=timezone.utc)
        except (OverflowError, OSError, ValueError):
            return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    text = _FRAC_SEC_RE.sub(r"\1", text)
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _to_float(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if num == num else None


def _to_int(value: Any, default: int = 0) -> int:
    if value is None or isinstance(value, bool):
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _percentile(sorted_vals: Sequence[float], q: float) -> float | None:
    """Linearly interpolated percentile over a pre-sorted sequence."""
    n = len(sorted_vals)
    if n == 0:
        return None
    if n == 1:
        return round(float(sorted_vals[0]), 1)
    pos = max(0.0, min(float(n - 1), q * (n - 1)))
    lo = int(pos)
    hi = min(lo + 1, n - 1)
    frac = pos - lo
    val = float(sorted_vals[lo]) + frac * (float(sorted_vals[hi]) - float(sorted_vals[lo]))
    return round(val, 1)


def _classify_role(row: Mapping[str, Any]) -> str:
    """Classify a routing call as `lead`, `worker`, or `other` from generic group identifiers."""
    parts: list[str] = []
    group = row.get("group")
    if isinstance(group, Mapping):
        for key in ("id", "ref", "name"):
            val = group.get(key)
            if val:
                parts.append(str(val))
    elif isinstance(group, str) and group.strip():
        parts.append(group.strip())

    if not parts:
        for key in ("requested", "req_model", "model"):
            val = str(row.get(key) or "").strip()
            if val.lower().startswith("group/"):
                parts.append(val)

    joined = " ".join(parts).lower()
    if "lead" in joined:
        return "lead"
    if "worker" in joined:
        return "worker"
    return "other"


def _winning_try(row: Mapping[str, Any]) -> Mapping[str, Any]:
    tries = row.get("tries")
    if not isinstance(tries, list) or not tries:
        return {}
    dict_tries = [t for t in tries if isinstance(t, Mapping)]
    if not dict_tries:
        return {}
    for item in reversed(dict_tries):
        st = _to_int(item.get("status"), 0)
        if 200 <= st < 300:
            return item
    return dict_tries[-1]


def _extract_provider_model(row: Mapping[str, Any]) -> tuple[str, str]:
    """Resolve the actual serving `(provider, model)` cleanly across schema variants."""
    u_provider = ""
    u_model = ""
    usage = row.get("usage")
    if isinstance(usage, list):
        for item in reversed(usage):
            if not isinstance(item, Mapping):
                continue
            if not u_provider and item.get("provider"):
                u_provider = str(item["provider"]).strip()
            if not u_model and item.get("model"):
                u_model = str(item["model"]).strip()
            if u_provider and u_model:
                break
    elif isinstance(usage, Mapping):
        u_provider = str(usage.get("provider") or "").strip()
        u_model = str(usage.get("model") or "").strip()

    win_try = _winning_try(row)
    t_provider = str(win_try.get("provider") or win_try.get("id") or "").strip()
    t_model = str(win_try.get("served") or win_try.get("model") or "").strip()

    served_raw = str(row.get("served") or "").strip()
    req_raw = str(row.get("requested") or row.get("req_model") or row.get("model") or "").strip()
    top_provider = str(row.get("provider") or "").strip()

    provider = u_provider or t_provider or top_provider
    model = served_raw or u_model or t_model
    if not model:
        if req_raw and not req_raw.lower().startswith("group/"):
            model = req_raw
        else:
            model = req_raw or "unknown"

    if not provider and "/" in model and not model.lower().startswith("group/"):
        maybe_prov, maybe_rest = model.split("/", 1)
        if maybe_prov and maybe_rest:
            provider = maybe_prov.strip()
            model = maybe_rest.strip()

    if provider and model.startswith(provider + "/"):
        stripped = model[len(provider) + 1 :].strip()
        if stripped:
            model = stripped

    return (provider or "unknown", model or "unknown")


def _extract_tokens_and_cost(row: Mapping[str, Any]) -> tuple[int, int, int, int, int, float]:
    """Return `(in_tok, out_tok, cached_tok, cache_write_tok, turn_tokens, cost_usd)`."""
    in_tok = 0
    out_tok = 0
    cached_tok = 0
    cache_write_tok = 0
    cost_usd = 0.0
    saw_usage_cost = False

    def _add_dict(d: Mapping[str, Any]) -> None:
        nonlocal in_tok, out_tok, cached_tok, cache_write_tok, cost_usd, saw_usage_cost
        in_tok += _to_int(
            d.get("in")
            if d.get("in") is not None
            else (
                d.get("input")
                if d.get("input") is not None
                else (d.get("input_tokens") if d.get("input_tokens") is not None else d.get("prompt_tokens"))
            ),
            0,
        )
        out_tok += _to_int(
            d.get("out")
            if d.get("out") is not None
            else (
                d.get("output")
                if d.get("output") is not None
                else (d.get("output_tokens") if d.get("output_tokens") is not None else d.get("completion_tokens"))
            ),
            0,
        )
        cached_tok += _to_int(
            d.get("cache_read")
            if d.get("cache_read") is not None
            else (
                d.get("cached")
                if d.get("cached") is not None
                else (
                    d.get("cached_tokens")
                    if d.get("cached_tokens") is not None
                    else d.get("cache_read_input_tokens")
                )
            ),
            0,
        )
        cache_write_tok += _to_int(
            d.get("cache_write")
            if d.get("cache_write") is not None
            else d.get("cache_creation_input_tokens"),
            0,
        )
        cval = _to_float(d.get("cost_usd") if d.get("cost_usd") is not None else d.get("cost"))
        if cval is not None:
            cost_usd += cval
            saw_usage_cost = True

    usage = row.get("usage")
    tokens_val = row.get("tokens")
    if isinstance(usage, list):
        for item in usage:
            if isinstance(item, Mapping):
                _add_dict(item)
    elif isinstance(usage, Mapping):
        _add_dict(usage)
    elif isinstance(tokens_val, Mapping):
        _add_dict(tokens_val)

    if isinstance(usage, (list, Mapping)) and isinstance(tokens_val, Mapping) and in_tok == 0 and out_tok == 0 and cached_tok == 0:
        _add_dict(tokens_val)

    top_out = _to_int(row.get("out"), 0)
    if out_tok == 0 and top_out > 0:
        out_tok = top_out

    top_in = _to_int(row.get("in") if row.get("in") is not None else row.get("input"), 0)
    if in_tok == 0 and top_in > 0:
        in_tok = top_in

    top_cached = _to_int(row.get("cache_read") if row.get("cache_read") is not None else row.get("cached"), 0)
    if cached_tok == 0 and top_cached > 0:
        cached_tok = top_cached

    if in_tok == 0 and cached_tok == 0 and isinstance(tokens_val, (int, float)) and not isinstance(tokens_val, bool):
        total_int = int(tokens_val)
        if total_int > out_tok:
            in_tok = total_int - out_tok

    top_cost = _to_float(row.get("cost_usd") if row.get("cost_usd") is not None else row.get("cost"))
    if top_cost is not None and (not saw_usage_cost or cost_usd == 0.0):
        cost_usd = top_cost

    turn_tokens = in_tok + out_tok + cached_tok + cache_write_tok
    if isinstance(tokens_val, (int, float)) and not isinstance(tokens_val, bool):
        turn_tokens = max(turn_tokens, int(tokens_val))

    return in_tok, out_tok, cached_tok, cache_write_tok, turn_tokens, max(0.0, cost_usd)


def _bucket_key_for_ts(ts_utc: datetime, window: str) -> str:
    if window == "24h":
        aligned = ts_utc.replace(hour=(ts_utc.hour // 4) * 4, minute=0, second=0, microsecond=0)
        return aligned.strftime("%Y-%m-%dT%H:00Z")
    return ts_utc.strftime("%Y-%m-%d")


def _build_bucket_grid(cutoff_utc: datetime, now_utc: datetime, window: str) -> list[str]:
    keys: list[str] = []
    if window == "24h":
        cur = cutoff_utc.replace(hour=(cutoff_utc.hour // 4) * 4, minute=0, second=0, microsecond=0)
        end = now_utc.replace(hour=(now_utc.hour // 4) * 4, minute=0, second=0, microsecond=0)
        while cur <= end:
            keys.append(cur.strftime("%Y-%m-%dT%H:00Z"))
            cur += timedelta(hours=4)
        return keys
    cur_date = cutoff_utc.date()
    end_date = now_utc.date()
    while cur_date <= end_date:
        keys.append(cur_date.strftime("%Y-%m-%d"))
        cur_date += timedelta(days=1)
    return keys


@dataclass
class _BucketAccum:
    calls: int = 0
    errors: int = 0
    ttfts: list[float] = field(default_factory=list)
    stream_tps: list[float] = field(default_factory=list)
    all_tps: list[float] = field(default_factory=list)


@dataclass
class _TelemetryAccum:
    provider: str
    model: str
    role: str
    roles_seen: set[str] = field(default_factory=set)
    calls: int = 0
    errors: int = 0
    sessions: set[str] = field(default_factory=set)
    ttfts: list[float] = field(default_factory=list)
    explicit_tps: list[float] = field(default_factory=list)
    stream_tps: list[float] = field(default_factory=list)
    all_tps: list[float] = field(default_factory=list)
    dec_out_sum: int = 0
    dec_ms_sum: float = 0.0
    input_tokens: int = 0
    output_tokens: int = 0
    cached_tokens: int = 0
    turn_tokens_sum: int = 0
    cost_usd: float = 0.0
    buckets: dict[str, _BucketAccum] = field(default_factory=lambda: defaultdict(_BucketAccum))

    def add_call(
        self,
        *,
        role: str,
        bucket_key: str,
        is_ok: bool,
        is_error: bool,
        session_id: str,
        ttft_ms: float | None,
        explicit_tps_val: float | None,
        out_tok: int,
        dec_ms: float,
        in_tok: int,
        cached_tok: int,
        turn_tokens: int,
        cost_usd: float,
    ) -> None:
        self.roles_seen.add(role)
        self.calls += 1
        if is_error:
            self.errors += 1
        if session_id:
            self.sessions.add(session_id)
        self.input_tokens += in_tok
        self.output_tokens += out_tok
        self.cached_tokens += cached_tok
        self.turn_tokens_sum += turn_tokens
        self.cost_usd += cost_usd

        b = self.buckets[bucket_key]
        b.calls += 1
        if is_error:
            b.errors += 1

        if is_ok and ttft_ms is not None and ttft_ms > 0:
            self.ttfts.append(ttft_ms)
            b.ttfts.append(ttft_ms)

        if is_ok:
            if explicit_tps_val is not None and explicit_tps_val > 0:
                self.explicit_tps.append(explicit_tps_val)
                b.stream_tps.append(explicit_tps_val)
                b.all_tps.append(explicit_tps_val)
            elif out_tok > 0 and dec_ms > 0:
                tps = out_tok / (dec_ms / 1000.0)
                self.dec_out_sum += out_tok
                self.dec_ms_sum += dec_ms
                self.all_tps.append(tps)
                b.all_tps.append(tps)
                if dec_ms >= 50.0:
                    self.stream_tps.append(tps)
                    b.stream_tps.append(tps)

    def to_dict(self, bucket_grid: Sequence[str]) -> dict[str, Any]:
        ttfts_sorted = sorted(self.ttfts)
        tps_samples = sorted(self.explicit_tps + (self.stream_tps or self.all_tps))
        if self.dec_ms_sum > 0 and self.dec_out_sum > 0:
            tps_mean = round(self.dec_out_sum / (self.dec_ms_sum / 1000.0), 1)
        elif self.explicit_tps:
            tps_mean = round(sum(self.explicit_tps) / len(self.explicit_tps), 1)
        else:
            tps_mean = None

        cache_denom = self.input_tokens + self.cached_tokens
        cache_hit_pct = round((self.cached_tokens / cache_denom) * 100.0, 1) if cache_denom > 0 else None

        series: list[dict[str, Any]] = []
        for bkey in bucket_grid:
            b = self.buckets.get(bkey)
            if b is None or b.calls == 0:
                series.append({
                    "bucket": bkey,
                    "calls": 0,
                    "ttft_p50_ms": None,
                    "decode_tps_p50": None,
                    "error_rate": 0.0,
                })
            else:
                b_tps = sorted(b.stream_tps or b.all_tps)
                series.append({
                    "bucket": bkey,
                    "calls": b.calls,
                    "ttft_p50_ms": _percentile(sorted(b.ttfts), 0.5),
                    "decode_tps_p50": _percentile(b_tps, 0.5),
                    "error_rate": round(b.errors / b.calls, 4),
                })

        return {
            "provider": self.provider,
            "model": self.model,
            "role": self.role,
            "roles": sorted(self.roles_seen),
            "calls": self.calls,
            "errors": self.errors,
            "error_rate": round(self.errors / self.calls, 4) if self.calls > 0 else 0.0,
            "sessions": len(self.sessions),
            "ttft_p50_ms": _percentile(ttfts_sorted, 0.5),
            "ttft_p90_ms": _percentile(ttfts_sorted, 0.9),
            "decode_tps_p50": _percentile(tps_samples, 0.5),
            "decode_tps_mean": tps_mean,
            "cache_hit_pct": cache_hit_pct,
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "cached_tokens": self.cached_tokens,
            "cost_usd": round(self.cost_usd, 6),
            "avg_tokens_per_turn": round(self.turn_tokens_sum / self.calls, 1) if self.calls > 0 else 0.0,
            "series": series,
        }


def _routing_files_for_window(routing_dir: Path | None, cutoff_utc: datetime, now_utc: datetime) -> list[Path]:
    """Return only `YYYY-MM-DD.jsonl(.gz)` files overlapping `[cutoff_utc, now_utc]`."""
    if routing_dir is None or not routing_dir.is_dir():
        return []
    min_date = min(cutoff_utc.date(), cutoff_utc.astimezone().date())
    max_date = max(now_utc.date(), now_utc.astimezone().date())
    matched: list[tuple[str, int, Path]] = []
    try:
        entries = list(routing_dir.iterdir())
    except OSError:
        return []
    for entry in entries:
        if not entry.is_file():
            continue
        m = _ROUTING_FILE_RE.match(entry.name)
        if not m:
            continue
        try:
            file_date = datetime.strptime(m.group(1), "%Y-%m-%d").date()
        except ValueError:
            continue
        if min_date <= file_date <= max_date:
            is_gz = 1 if entry.name.endswith(".gz") else 0
            matched.append((m.group(1), is_gz, entry))
    matched.sort(key=lambda item: (item[0], item[1], item[2].name))
    return [item[2] for item in matched]


def _iter_jsonl_lines(path: Path):
    opener = gzip.open if path.name.endswith(".gz") else open
    try:
        with opener(path, "rt", encoding="utf-8", errors="replace") as fh:
            for raw in fh:
                line = raw.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(obj, Mapping):
                    yield obj
    except OSError:
        return


_ACCOUNT_LABEL_RE = re.compile(r"^([A-Za-z0-9][A-Za-z0-9._-]*)\s*@\s*[^\s@]+@[^\s@]+\s*(.*)$")
# An email address: an at sign whose account part holds a dot (`user@example.com`). Dropped whole,
# because its local part is a login name and must not survive as a provider label.
_LABEL_EMAIL_RE = re.compile(r"^[^@\s]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$")
# A bare at-sign account glued to a name with no domain: the `@account` part of `name@account`.
_LABEL_ACCOUNT_SUFFIX_RE = re.compile(r"@[A-Za-z0-9._%+-]+$")
_UNKNOWN_PROVIDER_NAME = "Unknown"


def _provider_display_name(slug: str) -> str:
    """Display label for a provider slug: known label when there is one, else the slug title-cased."""
    try:  # lazy: avoids an import cycle (usage imports host_status lazily, which imports usage)
        from .usage import _PROVIDER_META

        meta = _PROVIDER_META.get(slug.lower())
    except Exception:  # noqa: BLE001 - a label lookup must never break telemetry
        meta = None
    return meta[0] if meta else slug.title()


def _drop_account_tokens(text: str) -> str:
    """Remove every whitespace-separated token that is an account part, keeping provider words and notes."""
    kept: list[str] = []
    for token in text.split():
        if _LABEL_EMAIL_RE.match(token):
            # An email address names a login, not a provider: nothing of it is kept.
            continue
        # A name with a bare account glued on (`Kiro@someone`) keeps the name.
        token = _LABEL_ACCOUNT_SUFFIX_RE.sub("", token)
        # Whatever still holds an at sign is account residue with nothing worth keeping.
        if not token or "@" in token:
            continue
        kept.append(token)
    return " ".join(kept)


def _clean_provider_name(raw: str) -> str:
    """Return a clean provider label that never contains an at sign.

    `kiro@user@example.com (IAM Identity Center)` becomes `Kiro (IAM Identity Center)`. The
    slug shape is resolved first so known slugs get their display label, then any other at sign
    is removed: an email address is dropped whole, a bare `@account` suffix glued to a name keeps
    the name, and whitespace is collapsed. A trailing note is kept. When no provider name is left
    the label falls back to `Unknown`.
    """
    text = raw.strip()
    m = _ACCOUNT_LABEL_RE.match(text)
    if m:
        slug = m.group(1).strip()
        note = m.group(2).strip()
        if slug:
            # The note can itself carry an account part, so it goes through the same filter.
            return f"{_provider_display_name(slug)} {_drop_account_tokens(note)}".strip()
    if "@" not in text:
        return text
    text = _drop_account_tokens(text)
    if not text:
        return _UNKNOWN_PROVIDER_NAME
    if text.startswith(("(", "[")):
        return f"{_UNKNOWN_PROVIDER_NAME} {text}"
    return text


def _try_provider_name(try_obj: Mapping[str, Any], fallback: str) -> str:
    for key in ("provider", "id", "name"):
        raw = try_obj.get(key)
        if isinstance(raw, str) and raw.strip():
            return _clean_provider_name(raw)[:64]
    return _clean_provider_name(fallback)[:64]


def _sweep_peak_inflight(intervals: Sequence[tuple[float, float]]) -> int:
    events: list[tuple[float, int]] = []
    for start, end in intervals:
        if end <= start:
            continue
        events.append((start, 1))
        events.append((end, -1))
    # Release before acquire at identical timestamps so half-open intervals don't overlap.
    events.sort(key=lambda item: (item[0], item[1]))
    current = 0
    peak = 0
    for _, delta in events:
        current += delta
        if current > peak:
            peak = current
    return peak


def _sorted_interval_events(intervals: Sequence[tuple[float, float]]) -> list[tuple[float, int]]:
    events: list[tuple[float, int]] = []
    for start, end in intervals:
        if end <= start:
            continue
        events.append((start, 1))
        events.append((end, -1))
    # Release before acquire at identical timestamps so half-open intervals don't overlap.
    events.sort(key=lambda item: (item[0], item[1]))
    return events


def _merged_peak_inflight(sorted_event_lists: Sequence[list[tuple[float, int]]]) -> int:
    if not sorted_event_lists:
        return 0
    if len(sorted_event_lists) == 1:
        merged = sorted_event_lists[0]
    else:
        merged = [item for events in sorted_event_lists for item in events]
        # Natural tuple order releases (-1) before acquiring (+1) at equal timestamps.
        merged.sort()
    current = 0
    peak = 0
    for _, delta in merged:
        current += delta
        if current > peak:
            peak = current
    return peak


@dataclass(slots=True)
class _RoutingEvent:
    ts_dt: datetime
    role: str
    provider: str
    model: str
    session_id: str
    in_tok: int
    out_tok: int
    cached_tok: int
    turn_tokens: int
    cost_usd: float
    is_ok: bool
    is_error: bool
    ttft_ms: float | None
    explicit_tps: float | None
    dec_ms: float
    capacity_providers: tuple[str, ...]
    intervals: tuple[tuple[str, float, float], ...]
    rate_limit_counts: tuple[tuple[str, int], ...]
    upstream_error_counts: tuple[tuple[str, int], ...]
    order_paces: tuple[tuple[str, float, float], ...]


@dataclass(slots=True)
class _DayAggregate:
    by_role: dict[tuple[str, str, str], _TelemetryAccum]
    overall: dict[tuple[str, str], _TelemetryAccum]
    global_ttfts: list[float]
    global_stream_tps: list[float]
    global_all_tps: list[float]
    global_dec_out: int
    global_dec_ms: float
    total_calls: int
    total_errors: int
    total_cost_usd: float
    capacity_providers: set[str]
    sweep_events: dict[str, list[tuple[float, int]]]
    rate_limit_counts: dict[str, int]
    upstream_error_counts: dict[str, int]
    latest_pace: dict[str, tuple[float, float]]
    min_ts: datetime | None
    max_ts: datetime | None
    min_interval_start: float
    max_interval_end: float


@dataclass(slots=True)
class _RoutingDayEntry:
    signature: tuple[str, int, int]
    inode: int
    events: list[_RoutingEvent]
    offset: int = 0
    gz: bool = False
    aggregate: _DayAggregate | None = None


_ROUTING_DAY_CACHE_MAX_ENTRIES = 64
_ROUTING_DAY_CACHE: "OrderedDict[str, _RoutingDayEntry]" = OrderedDict()
_ROUTING_DAY_CACHE_LOCK = threading.RLock()


def _normalize_routing_row(row: Mapping[str, Any]) -> _RoutingEvent | None:
    """Normalize one routing log row into a compact, window-independent event."""
    ts_val = (
        row.get("time")
        if row.get("time") is not None
        else (
            row.get("ts")
            if row.get("ts") is not None
            else (
                row.get("at")
                if row.get("at") is not None
                else (row.get("timestamp") if row.get("timestamp") is not None else row.get("created_at"))
            )
        )
    )
    ts_dt = _parse_timestamp(ts_val)
    if ts_dt is None:
        return None

    role = sys.intern(_classify_role(row))
    provider_raw, model_raw = _extract_provider_model(row)
    provider = sys.intern(provider_raw)
    model = sys.intern(model_raw)
    in_tok, out_tok, cached_tok, _, turn_tokens, cost_usd = _extract_tokens_and_cost(row)

    status = _to_int(row.get("status"), 0)
    has_err_msg = bool(str(row.get("error") or row.get("err") or "").strip())
    is_error = status >= 400 or (status == 0 and has_err_msg)
    is_ok = (200 <= status < 300) or (status == 0 and not is_error)

    win_try = _winning_try(row)
    ttft_ms = _to_float(
        row.get("ttft_ms")
        if row.get("ttft_ms") is not None
        else (
            row.get("ttft")
            if row.get("ttft") is not None
            else (win_try.get("ttft_ms") if win_try.get("ttft_ms") is not None else win_try.get("ttft"))
        )
    )
    explicit_tps = _to_float(
        row.get("decode_tps") if row.get("decode_tps") is not None else row.get("tps")
    )
    flow_ms = _to_float(
        row.get("flow_ms")
        if row.get("flow_ms") is not None
        else (
            row.get("flow")
            if row.get("flow") is not None
            else (win_try.get("flow_ms") if win_try.get("flow_ms") is not None else win_try.get("flow"))
        )
    )
    tries_list = row.get("tries")
    if isinstance(tries_list, list) and len(tries_list) > 1 and win_try.get("ms") is not None:
        total_ms = _to_float(win_try.get("ms"))
    else:
        total_ms = _to_float(row.get("ms") if row.get("ms") is not None else win_try.get("ms"))

    if flow_ms is not None and flow_ms > 0:
        dec_ms = flow_ms
    elif total_ms is not None and ttft_ms is not None and total_ms > ttft_ms:
        dec_ms = total_ms - ttft_ms
    elif total_ms is not None and total_ms > 0 and ttft_ms is None:
        dec_ms = total_ms
    else:
        dec_ms = 0.0

    session_id = str(row.get("session") or row.get("session_id") or "").strip()

    # Capacity & concurrency pressure facts, normalized now and clipped per window later.
    capacity_providers: set[str] = set()
    intervals: list[tuple[str, float, float]] = []
    rate_limit_counts: dict[str, int] = defaultdict(int)
    upstream_error_counts: dict[str, int] = defaultdict(int)
    raw_tries = [t for t in tries_list if isinstance(t, Mapping)] if isinstance(tries_list, list) else []
    if raw_tries:
        try_rows: list[Mapping[str, Any]] = raw_tries
    else:
        try_rows = [row]
    parsed_start: list[datetime | None] = []
    try_durations: list[float] = []
    for t in try_rows:
        st_val = t.get("start") or t.get("started_at") or t.get("at") or t.get("time")
        parsed_start.append(_parse_timestamp(st_val))
        dur = _to_float(
            t.get("ms")
            if t.get("ms") is not None
            else (t.get("duration_ms") if t.get("duration_ms") is not None else t.get("dur_ms"))
        )
        try_durations.append(max(0.0, dur) if dur is not None else 0.0)

    has_explicit_starts = any(dt is not None for dt in parsed_start)
    cursor = ts_dt - timedelta(milliseconds=sum(try_durations))
    for idx, t in enumerate(try_rows):
        t_provider_raw = _try_provider_name(t, provider)
        if not t_provider_raw:
            continue
        t_provider = sys.intern(t_provider_raw)
        capacity_providers.add(t_provider)
        t_status = _to_int(t.get("status"), 0)
        t_code = _to_int(
            t.get("code")
            if t.get("code") is not None
            else (t.get("status_code") if t.get("status_code") is not None else t.get("error_code")),
            0,
        )
        t_has_err = bool(str(t.get("error") or t.get("err") or "").strip())
        if t_status == 429 or t_code == 1302:
            rate_limit_counts[t_provider] += 1
        if t_status >= 500 or (t_status == 0 and t_has_err and t_code not in (429, 1302)):
            upstream_error_counts[t_provider] += 1

        ms = try_durations[idx]
        if has_explicit_starts:
            start_dt = parsed_start[idx]
            if start_dt is not None:
                end_dt = start_dt + timedelta(milliseconds=ms)
            elif ms > 0:
                end_dt = ts_dt
                start_dt = end_dt - timedelta(milliseconds=ms)
            else:
                start_dt = ts_dt
                end_dt = ts_dt
        else:
            start_dt = cursor
            end_dt = cursor + timedelta(milliseconds=ms)
        if not has_explicit_starts:
            cursor = end_dt

        if start_dt is not None and end_dt > start_dt:
            intervals.append((t_provider, start_dt.timestamp(), end_dt.timestamp()))

    order_paces: list[tuple[str, float, float]] = []
    order_rows = row.get("order")
    if isinstance(order_rows, list):
        ts_epoch = ts_dt.timestamp()
        for item in order_rows:
            if not isinstance(item, Mapping):
                continue
            o_provider_raw = _try_provider_name(item, "")
            if not o_provider_raw:
                continue
            pace_val = _to_float(item.get("pace"))
            if pace_val is None or pace_val < 0:
                continue
            o_provider = sys.intern(o_provider_raw)
            capacity_providers.add(o_provider)
            order_paces.append((o_provider, ts_epoch, round(pace_val, 2)))

    return _RoutingEvent(
        ts_dt=ts_dt,
        role=role,
        provider=provider,
        model=model,
        session_id=session_id,
        in_tok=in_tok,
        out_tok=out_tok,
        cached_tok=cached_tok,
        turn_tokens=turn_tokens,
        cost_usd=cost_usd,
        is_ok=is_ok,
        is_error=is_error,
        ttft_ms=ttft_ms,
        explicit_tps=explicit_tps,
        dec_ms=dec_ms,
        capacity_providers=tuple(capacity_providers),
        intervals=tuple(intervals),
        rate_limit_counts=tuple(rate_limit_counts.items()),
        upstream_error_counts=tuple(upstream_error_counts.items()),
        order_paces=tuple(order_paces),
    )


def _routing_event_from_line(raw: str) -> _RoutingEvent | None:
    line = raw.strip()
    if not line:
        return None
    try:
        obj = json.loads(line)
    except json.JSONDecodeError:
        return None
    if not isinstance(obj, Mapping):
        return None
    return _normalize_routing_row(obj)


def _read_plain_routing_delta(path: Path, offset: int) -> tuple[list[_RoutingEvent], int]:
    """Read only complete appended lines from `offset`; leave a partial tail for the next refresh."""
    try:
        with open(path, "rb") as fh:
            fh.seek(offset)
            data = fh.read()
    except OSError:
        return [], offset
    if not data:
        return [], offset
    last_nl = data.rfind(b"\n")
    if last_nl < 0:
        return [], offset
    chunk = data[: last_nl + 1]
    events: list[_RoutingEvent] = []
    for line in chunk.decode("utf-8", errors="replace").splitlines():
        event = _routing_event_from_line(line)
        if event is not None:
            events.append(event)
    return events, offset + len(chunk)


def _prune_routing_day_cache() -> None:
    while len(_ROUTING_DAY_CACHE) > _ROUTING_DAY_CACHE_MAX_ENTRIES:
        _ROUTING_DAY_CACHE.popitem(last=False)


def _merge_bucket_accum(dst: _BucketAccum, src: _BucketAccum) -> None:
    dst.calls += src.calls
    dst.errors += src.errors
    if src.ttfts:
        dst.ttfts.extend(src.ttfts)
    if src.stream_tps:
        dst.stream_tps.extend(src.stream_tps)
    if src.all_tps:
        dst.all_tps.extend(src.all_tps)


def _merge_telemetry_accum(dst: _TelemetryAccum, src: _TelemetryAccum, *, remap_daily: bool) -> None:
    dst.roles_seen.update(src.roles_seen)
    dst.calls += src.calls
    dst.errors += src.errors
    dst.sessions.update(src.sessions)
    if src.ttfts:
        dst.ttfts.extend(src.ttfts)
    if src.explicit_tps:
        dst.explicit_tps.extend(src.explicit_tps)
    if src.stream_tps:
        dst.stream_tps.extend(src.stream_tps)
    if src.all_tps:
        dst.all_tps.extend(src.all_tps)
    dst.dec_out_sum += src.dec_out_sum
    dst.dec_ms_sum += src.dec_ms_sum
    dst.input_tokens += src.input_tokens
    dst.output_tokens += src.output_tokens
    dst.cached_tokens += src.cached_tokens
    dst.turn_tokens_sum += src.turn_tokens_sum
    dst.cost_usd += src.cost_usd
    for bkey, bucket in src.buckets.items():
        target_key = bkey[:10] if remap_daily else bkey
        _merge_bucket_accum(dst.buckets[target_key], bucket)


def _clone_telemetry_accum(src: _TelemetryAccum) -> _TelemetryAccum:
    dst = _TelemetryAccum(provider=src.provider, model=src.model, role=src.role)
    dst.roles_seen = set(src.roles_seen)
    dst.calls = src.calls
    dst.errors = src.errors
    dst.sessions = set(src.sessions)
    dst.ttfts = list(src.ttfts)
    dst.explicit_tps = list(src.explicit_tps)
    dst.stream_tps = list(src.stream_tps)
    dst.all_tps = list(src.all_tps)
    dst.dec_out_sum = src.dec_out_sum
    dst.dec_ms_sum = src.dec_ms_sum
    dst.input_tokens = src.input_tokens
    dst.output_tokens = src.output_tokens
    dst.cached_tokens = src.cached_tokens
    dst.turn_tokens_sum = src.turn_tokens_sum
    dst.cost_usd = src.cost_usd
    dst.buckets = defaultdict(_BucketAccum)
    for bkey, bucket in src.buckets.items():
        dst.buckets[bkey] = _BucketAccum(
            calls=bucket.calls,
            errors=bucket.errors,
            ttfts=list(bucket.ttfts),
            stream_tps=list(bucket.stream_tps),
            all_tps=list(bucket.all_tps),
        )
    return dst


def _clone_day_aggregate(src: _DayAggregate) -> _DayAggregate:
    return _DayAggregate(
        by_role={key: _clone_telemetry_accum(acc) for key, acc in src.by_role.items()},
        overall={key: _clone_telemetry_accum(acc) for key, acc in src.overall.items()},
        global_ttfts=list(src.global_ttfts),
        global_stream_tps=list(src.global_stream_tps),
        global_all_tps=list(src.global_all_tps),
        global_dec_out=src.global_dec_out,
        global_dec_ms=src.global_dec_ms,
        total_calls=src.total_calls,
        total_errors=src.total_errors,
        total_cost_usd=src.total_cost_usd,
        capacity_providers=set(src.capacity_providers),
        sweep_events={prov: list(events) for prov, events in src.sweep_events.items()},
        rate_limit_counts=dict(src.rate_limit_counts),
        upstream_error_counts=dict(src.upstream_error_counts),
        latest_pace=dict(src.latest_pace),
        min_ts=src.min_ts,
        max_ts=src.max_ts,
        min_interval_start=src.min_interval_start,
        max_interval_end=src.max_interval_end,
    )


def _empty_day_aggregate() -> _DayAggregate:
    return _DayAggregate(
        by_role={},
        overall={},
        global_ttfts=[],
        global_stream_tps=[],
        global_all_tps=[],
        global_dec_out=0,
        global_dec_ms=0.0,
        total_calls=0,
        total_errors=0,
        total_cost_usd=0.0,
        capacity_providers=set(),
        sweep_events={},
        rate_limit_counts={},
        upstream_error_counts={},
        latest_pace={},
        min_ts=None,
        max_ts=None,
        min_interval_start=float("inf"),
        max_interval_end=float("-inf"),
    )


def _extend_day_aggregate(agg: _DayAggregate, events: Sequence[_RoutingEvent]) -> None:
    """Fold routing events into a whole-day aggregate in place."""
    dirty_sweep_providers: set[str] = set()
    for ev in events:
        if agg.min_ts is None or ev.ts_dt < agg.min_ts:
            agg.min_ts = ev.ts_dt
        if agg.max_ts is None or ev.ts_dt > agg.max_ts:
            agg.max_ts = ev.ts_dt
        bkey = _bucket_key_for_ts(ev.ts_dt, "24h")
        r_key = (ev.role, ev.provider, ev.model)
        role_acc = agg.by_role.get(r_key)
        if role_acc is None:
            role_acc = _TelemetryAccum(provider=ev.provider, model=ev.model, role=ev.role)
            agg.by_role[r_key] = role_acc
        role_acc.add_call(
            role=ev.role,
            bucket_key=bkey,
            is_ok=ev.is_ok,
            is_error=ev.is_error,
            session_id=ev.session_id,
            ttft_ms=ev.ttft_ms,
            explicit_tps_val=ev.explicit_tps,
            out_tok=ev.out_tok,
            dec_ms=ev.dec_ms,
            in_tok=ev.in_tok,
            cached_tok=ev.cached_tok,
            turn_tokens=ev.turn_tokens,
            cost_usd=ev.cost_usd,
        )
        o_key = (ev.provider, ev.model)
        model_acc = agg.overall.get(o_key)
        if model_acc is None:
            model_acc = _TelemetryAccum(provider=ev.provider, model=ev.model, role="all")
            agg.overall[o_key] = model_acc
        model_acc.add_call(
            role=ev.role,
            bucket_key=bkey,
            is_ok=ev.is_ok,
            is_error=ev.is_error,
            session_id=ev.session_id,
            ttft_ms=ev.ttft_ms,
            explicit_tps_val=ev.explicit_tps,
            out_tok=ev.out_tok,
            dec_ms=ev.dec_ms,
            in_tok=ev.in_tok,
            cached_tok=ev.cached_tok,
            turn_tokens=ev.turn_tokens,
            cost_usd=ev.cost_usd,
        )
        agg.total_calls += 1
        if ev.is_error:
            agg.total_errors += 1
        agg.total_cost_usd += ev.cost_usd
        if ev.is_ok and ev.ttft_ms is not None and ev.ttft_ms > 0:
            agg.global_ttfts.append(ev.ttft_ms)
        if ev.is_ok:
            if ev.explicit_tps is not None and ev.explicit_tps > 0:
                agg.global_stream_tps.append(ev.explicit_tps)
                agg.global_all_tps.append(ev.explicit_tps)
            elif ev.out_tok > 0 and ev.dec_ms > 0:
                tps = ev.out_tok / (ev.dec_ms / 1000.0)
                agg.global_dec_out += ev.out_tok
                agg.global_dec_ms += ev.dec_ms
                agg.global_all_tps.append(tps)
                if ev.dec_ms >= 50.0:
                    agg.global_stream_tps.append(tps)
        for prov in ev.capacity_providers:
            agg.capacity_providers.add(prov)
        for prov, count in ev.rate_limit_counts:
            agg.rate_limit_counts[prov] = agg.rate_limit_counts.get(prov, 0) + count
        for prov, count in ev.upstream_error_counts:
            agg.upstream_error_counts[prov] = agg.upstream_error_counts.get(prov, 0) + count
        for prov, start_epoch, end_epoch in ev.intervals:
            if end_epoch <= start_epoch:
                continue
            sweep = agg.sweep_events.setdefault(prov, [])
            sweep.append((start_epoch, 1))
            sweep.append((end_epoch, -1))
            dirty_sweep_providers.add(prov)
            if start_epoch < agg.min_interval_start:
                agg.min_interval_start = start_epoch
            if end_epoch > agg.max_interval_end:
                agg.max_interval_end = end_epoch
        for prov, ts_epoch, pace in ev.order_paces:
            agg.capacity_providers.add(prov)
            prev_pace = agg.latest_pace.get(prov)
            if prev_pace is None or ts_epoch >= prev_pace[0]:
                agg.latest_pace[prov] = (ts_epoch, pace)
    for prov in dirty_sweep_providers:
        # Natural tuple order releases (-1) before acquiring (+1) at equal timestamps.
        agg.sweep_events[prov].sort()


def _sort_accum_samples(acc: _TelemetryAccum) -> None:
    acc.ttfts.sort()
    acc.explicit_tps.sort()
    acc.stream_tps.sort()
    acc.all_tps.sort()
    for bucket in acc.buckets.values():
        bucket.ttfts.sort()
        bucket.stream_tps.sort()
        bucket.all_tps.sort()


def _build_day_aggregate(events: Sequence[_RoutingEvent]) -> _DayAggregate:
    """Aggregate a whole routing day once, independent of the requested window."""
    agg = _empty_day_aggregate()
    _extend_day_aggregate(agg, events)
    # Keep per-day samples sorted so window merges concatenate sorted runs (fast Timsort).
    for acc in agg.by_role.values():
        _sort_accum_samples(acc)
    for acc in agg.overall.values():
        _sort_accum_samples(acc)
    agg.global_ttfts.sort()
    agg.global_stream_tps.sort()
    agg.global_all_tps.sort()
    return agg


def _load_routing_day_entry(path: Path) -> _RoutingDayEntry | None:
    """Return the cached routing day entry, keyed by (filename, mtime, size).

    Closed `.jsonl.gz` days parse once per process. The active plain `.jsonl` day is refreshed
    incrementally from the last complete-line byte offset, and the LRU cap bounds memory.
    """
    try:
        st = path.stat()
    except OSError:
        return None
    signature = (path.name, int(st.st_mtime_ns), int(st.st_size))
    inode = int(st.st_ino)
    key = str(path)
    is_gz = path.name.endswith(".gz")
    with _ROUTING_DAY_CACHE_LOCK:
        entry = _ROUTING_DAY_CACHE.get(key)
        if entry is not None and entry.signature == signature and entry.inode == inode:
            _ROUTING_DAY_CACHE.move_to_end(key)
            return entry
        if (
            entry is not None
            and not is_gz
            and not entry.gz
            and entry.inode == inode
            and entry.signature[0] == path.name
            and int(st.st_size) > entry.signature[2]
            and entry.offset <= int(st.st_size)
        ):
            new_events, new_offset = _read_plain_routing_delta(path, entry.offset)
            events = entry.events + new_events if new_events else entry.events
            if new_events:
                aggregate = _clone_day_aggregate(entry.aggregate) if entry.aggregate is not None else _empty_day_aggregate()
                _extend_day_aggregate(aggregate, new_events)
            else:
                aggregate = entry.aggregate
            updated = _RoutingDayEntry(
                signature=signature,
                inode=inode,
                events=events,
                offset=new_offset,
                gz=False,
                aggregate=aggregate,
            )
            _ROUTING_DAY_CACHE[key] = updated
            _ROUTING_DAY_CACHE.move_to_end(key)
            _prune_routing_day_cache()
            return updated

        events = []
        for obj in _iter_jsonl_lines(path):
            event = _normalize_routing_row(obj)
            if event is not None:
                events.append(event)
        offset = 0 if is_gz else int(st.st_size)
        updated = _RoutingDayEntry(
            signature=signature,
            inode=inode,
            events=events,
            offset=offset,
            gz=is_gz,
            aggregate=_build_day_aggregate(events),
        )
        _ROUTING_DAY_CACHE[key] = updated
        _ROUTING_DAY_CACHE.move_to_end(key)
        _prune_routing_day_cache()
        return updated


def _collect_routing_telemetry(
    routing_dir: Path | None,
    *,
    window: str,
    cutoff_utc: datetime,
    now_utc: datetime,
) -> dict[str, Any]:
    configured = routing_dir is not None and routing_dir.is_dir()
    files = _routing_files_for_window(routing_dir, cutoff_utc, now_utc) if configured else []
    bucket_grid = _build_bucket_grid(cutoff_utc, now_utc, window)
    cutoff_ts = cutoff_utc.timestamp()
    window_end = now_utc + timedelta(minutes=5)
    window_end_ts = window_end.timestamp()

    by_role_acc: dict[tuple[str, str, str], _TelemetryAccum] = {}
    overall_acc: dict[tuple[str, str], _TelemetryAccum] = {}

    global_ttfts: list[float] = []
    global_stream_tps: list[float] = []
    global_all_tps: list[float] = []
    global_dec_out = 0
    global_dec_ms = 0.0
    total_calls = 0
    total_errors = 0
    total_cost_usd = 0.0

    # Per-provider capacity pressure aggregated during the same single routing pass.
    provider_intervals: dict[str, list[tuple[float, float]]] = defaultdict(list)
    provider_sweep_lists: dict[str, list[list[tuple[float, int]]]] = defaultdict(list)
    provider_429_count: dict[str, int] = defaultdict(int)
    provider_upstream_errors: dict[str, int] = defaultdict(int)
    provider_latest_pace: dict[str, tuple[float, float]] = {}
    capacity_providers: set[str] = set()

    for fpath in files:
        day = _load_routing_day_entry(fpath)
        if day is None or not day.events:
            continue
        agg = day.aggregate
        if (
            agg is not None
            and agg.min_ts is not None
            and agg.max_ts is not None
            and agg.min_ts >= cutoff_utc
            and agg.max_ts <= window_end
            and agg.min_interval_start >= cutoff_ts
            and agg.max_interval_end <= window_end_ts
        ):
            remap_daily = window != "24h"
            for key, src in agg.by_role.items():
                dst = by_role_acc.get(key)
                if dst is None:
                    dst = _TelemetryAccum(provider=src.provider, model=src.model, role=src.role)
                    by_role_acc[key] = dst
                _merge_telemetry_accum(dst, src, remap_daily=remap_daily)
            for key, src in agg.overall.items():
                dst = overall_acc.get(key)
                if dst is None:
                    dst = _TelemetryAccum(provider=src.provider, model=src.model, role="all")
                    overall_acc[key] = dst
                _merge_telemetry_accum(dst, src, remap_daily=remap_daily)
            if agg.global_ttfts:
                global_ttfts.extend(agg.global_ttfts)
            if agg.global_stream_tps:
                global_stream_tps.extend(agg.global_stream_tps)
            if agg.global_all_tps:
                global_all_tps.extend(agg.global_all_tps)
            global_dec_out += agg.global_dec_out
            global_dec_ms += agg.global_dec_ms
            total_calls += agg.total_calls
            total_errors += agg.total_errors
            total_cost_usd += agg.total_cost_usd
            capacity_providers.update(agg.capacity_providers)
            for prov, count in agg.rate_limit_counts.items():
                provider_429_count[prov] += count
            for prov, count in agg.upstream_error_counts.items():
                provider_upstream_errors[prov] += count
            for prov, sweep_events in agg.sweep_events.items():
                if sweep_events:
                    provider_sweep_lists[prov].append(sweep_events)
            for prov, pace_entry in agg.latest_pace.items():
                prev_pace = provider_latest_pace.get(prov)
                if prev_pace is None or pace_entry[0] >= prev_pace[0]:
                    provider_latest_pace[prov] = pace_entry
            continue
        for ev in day.events:
            if ev.ts_dt < cutoff_utc or ev.ts_dt > window_end:
                continue

            role = ev.role
            provider = ev.provider
            model = ev.model
            bkey = _bucket_key_for_ts(ev.ts_dt, window)

            r_key = (role, provider, model)
            if r_key not in by_role_acc:
                by_role_acc[r_key] = _TelemetryAccum(provider=provider, model=model, role=role)
            by_role_acc[r_key].add_call(
                role=role,
                bucket_key=bkey,
                is_ok=ev.is_ok,
                is_error=ev.is_error,
                session_id=ev.session_id,
                ttft_ms=ev.ttft_ms,
                explicit_tps_val=ev.explicit_tps,
                out_tok=ev.out_tok,
                dec_ms=ev.dec_ms,
                in_tok=ev.in_tok,
                cached_tok=ev.cached_tok,
                turn_tokens=ev.turn_tokens,
                cost_usd=ev.cost_usd,
            )

            o_key = (provider, model)
            if o_key not in overall_acc:
                overall_acc[o_key] = _TelemetryAccum(provider=provider, model=model, role="all")
            overall_acc[o_key].add_call(
                role=role,
                bucket_key=bkey,
                is_ok=ev.is_ok,
                is_error=ev.is_error,
                session_id=ev.session_id,
                ttft_ms=ev.ttft_ms,
                explicit_tps_val=ev.explicit_tps,
                out_tok=ev.out_tok,
                dec_ms=ev.dec_ms,
                in_tok=ev.in_tok,
                cached_tok=ev.cached_tok,
                turn_tokens=ev.turn_tokens,
                cost_usd=ev.cost_usd,
            )

            total_calls += 1
            if ev.is_error:
                total_errors += 1
            total_cost_usd += ev.cost_usd
            if ev.is_ok and ev.ttft_ms is not None and ev.ttft_ms > 0:
                global_ttfts.append(ev.ttft_ms)
            if ev.is_ok:
                if ev.explicit_tps is not None and ev.explicit_tps > 0:
                    global_stream_tps.append(ev.explicit_tps)
                    global_all_tps.append(ev.explicit_tps)
                elif ev.out_tok > 0 and ev.dec_ms > 0:
                    tps = ev.out_tok / (ev.dec_ms / 1000.0)
                    global_dec_out += ev.out_tok
                    global_dec_ms += ev.dec_ms
                    global_all_tps.append(tps)
                    if ev.dec_ms >= 50.0:
                        global_stream_tps.append(tps)

            for prov in ev.capacity_providers:
                capacity_providers.add(prov)
            for prov, count in ev.rate_limit_counts:
                provider_429_count[prov] += count
            for prov, count in ev.upstream_error_counts:
                provider_upstream_errors[prov] += count
            for prov, start_epoch, end_epoch in ev.intervals:
                lo = max(start_epoch, cutoff_ts)
                hi = min(end_epoch, window_end_ts)
                if hi > lo:
                    provider_intervals[prov].append((lo, hi))
            for prov, ts_epoch, pace in ev.order_paces:
                capacity_providers.add(prov)
                prev_pace = provider_latest_pace.get(prov)
                if prev_pace is None or ts_epoch >= prev_pace[0]:
                    provider_latest_pace[prov] = (ts_epoch, pace)

    provider_capacity_rows: list[dict[str, Any]] = []
    for prov in sorted(capacity_providers):
        pace_entry = provider_latest_pace.get(prov)
        sweep_lists = list(provider_sweep_lists.get(prov, []))
        raw_intervals = provider_intervals.get(prov)
        if raw_intervals:
            sweep_lists.append(_sorted_interval_events(raw_intervals))
        provider_capacity_rows.append({
            "provider": prov,
            "peak_inflight": _merged_peak_inflight(sweep_lists),
            "rate_limit_429_count": int(provider_429_count.get(prov, 0)),
            "upstream_error_count": int(provider_upstream_errors.get(prov, 0)),
            "pace": pace_entry[1] if pace_entry is not None else None,
        })

    overall_rows = [acc.to_dict(bucket_grid) for acc in overall_acc.values()]
    overall_rows.sort(key=lambda x: (-x["calls"], x["provider"], x["model"]))

    by_role_rows = [acc.to_dict(bucket_grid) for acc in by_role_acc.values()]
    by_role_rows.sort(key=lambda x: (-x["calls"], x["role"], x["provider"], x["model"]))

    global_tps_samples = sorted(global_stream_tps or global_all_tps)
    median_tps = _percentile(global_tps_samples, 0.5)
    if median_tps is None and global_dec_ms > 0 and global_dec_out > 0:
        median_tps = round(global_dec_out / (global_dec_ms / 1000.0), 1)

    return {
        "configured": configured,
        "files_scanned": len(files),
        "total_calls": total_calls,
        "total_errors": total_errors,
        "total_cost_usd": round(total_cost_usd, 6),
        "median_ttft_ms": _percentile(sorted(global_ttfts), 0.5),
        "median_decode_tps": median_tps,
        "overall": overall_rows,
        "by_role": by_role_rows,
        "provider_capacity": provider_capacity_rows,
    }


def _normalize_ledger_row(row: Mapping[str, Any]) -> dict[str, Any] | None:
    """Normalize v1/v2 `beads.jsonl` fields into a uniform worker outcome dict."""
    bucket = str(row.get("bucket") or "").strip().lower()
    if bucket in {"in_progress", "unattributed", "mixed_failover"}:
        return None

    bead_id = str(row.get("bead_id") or row.get("bead") or "").strip()
    served_model = str(
        row.get("served_model")
        or row.get("dominant_model")
        or row.get("attributed_model")
        or row.get("model")
        or ""
    ).strip()
    if not served_model:
        served_list = row.get("served_models")
        if isinstance(served_list, list) and served_list:
            served_model = str(served_list[0] or "").strip()

    ts_dt = _parse_timestamp(
        row.get("closed_at")
        or row.get("merged_at")
        or row.get("pr_merged_at")
        or row.get("updated_at")
        or row.get("launch_ts")
        or row.get("timestamp")
        or row.get("ts")
        or row.get("at")
    )

    attr_mode = str(row.get("attribution_mode") or "").strip().lower()
    if attr_mode == "clean":
        attr_mode = "clean_100"
    elif attr_mode == "dominant":
        attr_mode = "dominant_85"
    model_share_pct = _to_float(row.get("model_share_pct"))
    if not attr_mode:
        if model_share_pct is not None and model_share_pct < 100.0:
            attr_mode = "dominant_85"
        else:
            attr_mode = "clean_100"

    if "merged" in row and row.get("merged") is not None:
        merged = bool(row.get("merged"))
        merged_known = True
    elif "pr_merged" in row and row.get("pr_merged") is not None:
        merged = bool(row.get("pr_merged"))
        merged_known = True
    else:
        merged = False
        # Legacy v1 rows keep "absent = not merged"; v2 rows must state the outcome explicitly.
        merged_known = str(row.get("schema_version") or "").strip() not in {"2", "2.0"}

    loc = _to_int(row.get("loc"), -1)
    if loc < 0:
        loc = _to_int(row.get("diff_loc"), -1)
    if loc < 0 and (row.get("additions") is not None or row.get("deletions") is not None):
        loc = _to_int(row.get("additions"), 0) + _to_int(row.get("deletions"), 0)
    loc_val: int | None = loc if loc >= 0 else None

    changed_files_raw = row.get("changed_files")
    changed_files = _to_int(changed_files_raw, -1)
    changed_files_val: int | None = changed_files if changed_files >= 0 else None

    if "is_substantial" in row and row.get("is_substantial") is not None:
        is_substantial = bool(row.get("is_substantial"))
    else:
        is_substantial = bool(
            (loc_val is not None and loc_val >= 100)
            or (changed_files_val is not None and changed_files_val >= 3)
        )

    # v2 rows are explicit about pending/unknown facts (null). Legacy v1 rows
    # omit them entirely and keep their historical "absent means 0" semantics.
    legacy_row = str(row.get("schema_version") or "").strip() not in {"2", "2.0"}
    unknown = 0 if legacy_row else None

    def _opt_int(*keys: str) -> int | None:
        for key in keys:
            if key in row and row.get(key) is not None:
                return _to_int(row.get(key), 0)
        return unknown

    lead_review_rounds = _opt_int("lead_review_rounds")
    rework_commits = _opt_int("rework_commits")
    resumes = _opt_int("resumes")
    ci_red_runs = _opt_int("ci_red_runs", "ci_failures", "ci_failed_runs")

    if row.get("first_pass_clean") is not None:
        first_pass_clean: bool | None = bool(row.get("first_pass_clean"))
    else:
        rework_facts = (lead_review_rounds, rework_commits, ci_red_runs)
        if any(v is None for v in rework_facts):
            # Never derive a clean first pass without review/rework/CI evidence.
            first_pass_clean = None
        else:
            first_pass_clean = bool(merged and all(v == 0 for v in rework_facts))

    rework_tax = _to_float(row.get("rework_tax"))
    if rework_tax is None:
        rework_facts = (resumes, lead_review_rounds, rework_commits)
        rework_tax = None if any(v is None for v in rework_facts) else float(sum(rework_facts))

    regressions_7d = _opt_int("regressions_7d")
    if regressions_7d is None and row.get("regressions_7d_finalized") is True:
        # Explicitly finalized with no regressions recorded is positive evidence of 0.
        regressions_7d = 0
    merge_s = _to_float(
        row.get("wall_clock_to_merge_s")
        if row.get("wall_clock_to_merge_s") is not None
        else (
            row.get("merge_seconds")
            if row.get("merge_seconds") is not None
            else row.get("time_to_merge_s")
        )
    )
    ttft_p50_ms = _to_float(row.get("ttft_p50_ms"))
    decode_tps = _to_float(
        row.get("decode_tps") if row.get("decode_tps") is not None else row.get("decode_tok_s")
    )
    decode_out_tokens = _to_int(row.get("decode_out_tokens"), 0)
    decode_ms = _to_float(row.get("decode_ms"))

    cache_hit_pct = _to_float(row.get("cache_hit_pct"))
    if cache_hit_pct is None:
        ratio = _to_float(row.get("cache_hit_ratio"))
        if ratio is not None:
            cache_hit_pct = round(ratio * 100.0, 1)

    tl_health = row.get("tool_loop_health") if isinstance(row.get("tool_loop_health"), Mapping) else {}
    premature_stops = _to_int(
        row.get("premature_stops")
        if row.get("premature_stops") is not None
        else tl_health.get("premature_stops"),
        0,
    )
    has_premature_stop = bool(premature_stops > 0 or tl_health.get("has_premature_stop"))
    has_delimiter_leak = bool(tl_health.get("has_delimiter_leak") or _to_int(tl_health.get("leaked_delimiters"), 0) > 0)
    has_first5_break = bool(tl_health.get("has_first5_break") or _to_int(tl_health.get("first5_premature_stops"), 0) > 0 or _to_int(tl_health.get("first5_leaked_delimiters"), 0) > 0)
    # Only treat explicit top-level canary_verdict as a pre-aggregated override;
    # per-bead tool_loop_health.canary_status is aggregated at cohort rate below.
    raw_canary = str(row.get("canary_verdict") or "").strip().upper()
    if raw_canary not in {"PASS", "WARN", "FAIL"}:
        raw_canary = ""

    lead_model = str(row.get("lead_model") or row.get("owner_lead") or "").strip()

    return {
        "bead_id": bead_id,
        "repo": str(row.get("repo") or "unknown").strip() or "unknown",
        "ts_dt": ts_dt,
        "served_model": served_model,
        "attribution_mode": attr_mode,
        "model_share_pct": model_share_pct if model_share_pct is not None else (100.0 if attr_mode == "clean_100" else 85.0),
        "merged": merged,
        "merged_known": merged_known,
        "loc": loc_val,
        "changed_files": changed_files_val,
        "difficulty": str(row.get("difficulty") or "").strip().upper(),
        "is_substantial": is_substantial,
        "first_pass_clean": first_pass_clean,
        "first_pass_known": first_pass_clean is not None,
        "rework_tax": rework_tax,
        "ci_red_runs": ci_red_runs,
        "regressions_7d": regressions_7d,
        "merge_s": merge_s,
        "ttft_p50_ms": ttft_p50_ms,
        "decode_tps": decode_tps,
        "decode_out_tokens": decode_out_tokens,
        "decode_ms": decode_ms,
        "cache_hit_pct": cache_hit_pct,
        "premature_stops": premature_stops,
        "has_premature_stop": has_premature_stop,
        "has_delimiter_leak": has_delimiter_leak,
        "has_first5_break": has_first5_break,
        "canary_verdict": raw_canary,
        "lead_model": lead_model,
    }


def _normalize_thresholds(raw: Any) -> dict[str, Any]:
    """Normalize producer canary thresholds to the unified >=10% FAIL / >5% WARN defaults."""
    src = raw if isinstance(raw, Mapping) else {}
    fail_rate = _to_float(src.get("premature_stop_fail_rate"))
    warn_rate = _to_float(src.get("premature_stop_warn_rate"))
    fail_cmp = str(
        src.get("premature_stop_fail_comparison") or DEFAULT_CANARY_PREMATURE_FAIL_COMPARISON
    ).strip().lower()
    warn_cmp = str(
        src.get("premature_stop_warn_comparison") or DEFAULT_CANARY_PREMATURE_WARN_COMPARISON
    ).strip().lower()
    if fail_cmp not in {"gte", "gt"}:
        fail_cmp = DEFAULT_CANARY_PREMATURE_FAIL_COMPARISON
    if warn_cmp not in {"gte", "gt"}:
        warn_cmp = DEFAULT_CANARY_PREMATURE_WARN_COMPARISON
    return {
        "premature_stop_fail_rate": (
            fail_rate if fail_rate is not None else DEFAULT_CANARY_PREMATURE_FAIL_RATE
        ),
        "premature_stop_fail_comparison": fail_cmp,
        "premature_stop_warn_rate": (
            warn_rate if warn_rate is not None else DEFAULT_CANARY_PREMATURE_WARN_RATE
        ),
        "premature_stop_warn_comparison": warn_cmp,
    }


def _cmp_threshold(rate: float, threshold: float, comparison: str) -> bool:
    if comparison == "gt":
        return rate > threshold
    return rate >= threshold


def _classify_premature_stop_rate(
    prem_rate: float | None,
    *,
    thresholds: Mapping[str, Any] | None = None,
) -> str:
    if prem_rate is None:
        return ""
    th = _normalize_thresholds(thresholds)
    if _cmp_threshold(
        prem_rate,
        float(th["premature_stop_fail_rate"]),
        str(th["premature_stop_fail_comparison"]),
    ):
        return "FAIL"
    if _cmp_threshold(
        prem_rate,
        float(th["premature_stop_warn_rate"]),
        str(th["premature_stop_warn_comparison"]),
    ):
        return "WARN"
    return "PASS"


def _max_canary_verdict(*verdicts: Any) -> str:
    best = ""
    best_rank = 0
    for verdict in verdicts:
        norm = str(verdict or "").strip().upper()
        rank = _CANARY_SEVERITY.get(norm, 0)
        if rank > best_rank:
            best = norm
            best_rank = rank
    return best


def _resolve_summary_canary_verdict(
    *,
    raw_verdict: Any,
    prem_rate: float | None,
    evaluated_sessions: int | None,
    leaked_delimiter_sessions: int,
    first5_break_sessions: int,
    incomplete_sessions: int,
    thresholds: Mapping[str, Any],
) -> str:
    raw_norm = str(raw_verdict or "").strip().upper()
    if raw_norm not in _CANARY_SEVERITY:
        raw_norm = ""

    th = _normalize_thresholds(thresholds)
    fail_rate = float(th["premature_stop_fail_rate"])
    fail_cmp = str(th["premature_stop_fail_comparison"])
    inc_rate = (
        incomplete_sessions / evaluated_sessions
        if evaluated_sessions is not None and evaluated_sessions > 0
        else 0.0
    )
    rate_verdict = _classify_premature_stop_rate(prem_rate, thresholds=th)

    if (
        leaked_delimiter_sessions > 0
        or first5_break_sessions > 0
        or rate_verdict == "FAIL"
        or (
            evaluated_sessions is not None
            and evaluated_sessions > 0
            and _cmp_threshold(inc_rate, fail_rate, fail_cmp)
        )
    ):
        derived = "FAIL"
    elif evaluated_sessions == 0:
        derived = "WARN"
    elif rate_verdict == "WARN" or incomplete_sessions > 0:
        derived = "WARN"
    elif rate_verdict == "PASS" or (evaluated_sessions is not None and evaluated_sessions > 0):
        derived = "PASS"
    else:
        derived = ""

    return _max_canary_verdict(raw_norm, derived) or "WARN"


def _aggregate_worker_cohort(model: str, rows: Sequence[Mapping[str, Any]], *, repo: str = "") -> dict[str, Any]:
    beads = len(rows)
    clean_100 = sum(1 for r in rows if r["attribution_mode"] == "clean_100")
    dominant_85 = sum(1 for r in rows if r["attribution_mode"] == "dominant_85")
    merged_rows = [r for r in rows if r["merged"]]
    merged = len(merged_rows)
    fpc_known_rows = [r for r in merged_rows if r["first_pass_clean"] is not None]
    fpc_n = sum(1 for r in fpc_known_rows if r["first_pass_clean"])
    fpc_pending = len(merged_rows) - len(fpc_known_rows)

    sub_rows = [r for r in rows if r["is_substantial"]]
    sub_merged = [r for r in merged_rows if r["is_substantial"]]
    sub_fpc_known = [r for r in sub_merged if r["first_pass_clean"] is not None]
    sub_fpc_n = sum(1 for r in sub_fpc_known if r["first_pass_clean"])

    tax_source = [r for r in (merged_rows if merged_rows else list(rows)) if r["rework_tax"] is not None]
    rework_tax_avg = (
        round(sum(float(r["rework_tax"]) for r in tax_source) / len(tax_source), 2)
        if tax_source
        else None
    )
    ci_known_rows = [r for r in rows if r["ci_red_runs"] is not None]
    ci_fail_beads = sum(1 for r in ci_known_rows if r["ci_red_runs"] > 0)
    ci_red_runs_total: int | None = (
        sum(int(r["ci_red_runs"]) for r in ci_known_rows) if ci_known_rows else None
    )
    regr_known_rows = [r for r in rows if r["regressions_7d"] is not None]
    regressions_7d: int | None = sum(int(r["regressions_7d"]) for r in regr_known_rows) if regr_known_rows else None

    merge_times = sorted(float(r["merge_s"]) for r in rows if r["merge_s"] is not None and r["merge_s"] >= 0)
    ttfts = sorted(float(r["ttft_p50_ms"]) for r in rows if r["ttft_p50_ms"] is not None and r["ttft_p50_ms"] > 0)

    dec_out_sum = sum(
        int(r["decode_out_tokens"])
        for r in rows
        if r["decode_out_tokens"] > 0 and r["decode_ms"] is not None and r["decode_ms"] > 0
    )
    dec_ms_sum = sum(
        float(r["decode_ms"])
        for r in rows
        if r["decode_out_tokens"] > 0 and r["decode_ms"] is not None and r["decode_ms"] > 0
    )
    if dec_out_sum > 0 and dec_ms_sum > 0:
        decode_tps = round(dec_out_sum / (dec_ms_sum / 1000.0), 1)
    else:
        tps_vals = sorted(float(r["decode_tps"]) for r in rows if r["decode_tps"] is not None and r["decode_tps"] > 0)
        decode_tps = _percentile(tps_vals, 0.5)

    cache_vals = [float(r["cache_hit_pct"]) for r in rows if r["cache_hit_pct"] is not None]
    cache_hit_pct = round(sum(cache_vals) / len(cache_vals), 1) if cache_vals else None

    prem_stop_beads = sum(1 for r in rows if r["has_premature_stop"])
    prem_rate = round(prem_stop_beads / beads, 4) if beads > 0 else 0.0
    premature_stop_pct = round((prem_stop_beads / beads) * 100.0, 1) if beads > 0 else 0.0

    verdicts = [r["canary_verdict"] for r in rows if r["canary_verdict"]]
    any_leak = any(r["has_delimiter_leak"] for r in rows)
    any_first5 = any(r.get("has_first5_break") for r in rows)
    rate_verdict = _classify_premature_stop_rate(prem_rate) if beads > 0 else ""
    if "FAIL" in verdicts or any_leak or any_first5 or rate_verdict == "FAIL":
        canary_verdict = "FAIL"
    elif "WARN" in verdicts or rate_verdict == "WARN":
        canary_verdict = "WARN"
    elif "PASS" in verdicts or beads > 0:
        canary_verdict = "PASS"
    else:
        canary_verdict = "WARN"

    out: dict[str, Any] = {
        "model": model,
        "beads": beads,
        "clean_100_beads": clean_100,
        "dominant_85_beads": dominant_85,
        "merged": merged,
        "merge_rate": round(merged / beads, 4) if beads > 0 else 0.0,
        "first_pass_pct": round((fpc_n / len(fpc_known_rows)) * 100.0, 1) if fpc_known_rows else None,
        "first_pass_pending": fpc_pending,
        "substantial_beads": len(sub_rows),
        "substantial_merged": len(sub_merged),
        "substantial_first_pass_pct": round((sub_fpc_n / len(sub_fpc_known)) * 100.0, 1) if sub_fpc_known else None,
        "rework_tax_avg": rework_tax_avg,
        "ci_fail_rate": (
            round(ci_fail_beads / len(ci_known_rows), 4) if ci_known_rows else None
        ),
        "ci_pending": beads - len(ci_known_rows),
        "ci_red_runs_total": ci_red_runs_total,
        "regressions_7d": regressions_7d,
        "regressions_pending": beads - len(regr_known_rows),
        "med_merge_s": _percentile(merge_times, 0.5),
        "ttft_p50_ms": _percentile(ttfts, 0.5),
        "decode_tps": decode_tps,
        "cache_hit_pct": cache_hit_pct,
        "premature_stop_pct": premature_stop_pct,
        "canary_verdict": canary_verdict,
        "graduation_ready": bool(beads >= 15 and len(sub_rows) >= 5),
    }
    if repo:
        out["repo"] = repo
    return out


def _weighted_avg(pairs: Sequence[tuple[float, float]], *, digits: int = 1) -> float | None:
    if not pairs:
        return None
    if len(pairs) == 1:
        return round(pairs[0][0], digits)
    total_w = sum(w for _, w in pairs)
    if total_w <= 0:
        return round(sum(v for v, _ in pairs) / len(pairs), digits)
    return round(sum(v * w for v, w in pairs) / total_w, digits)


def _is_projection_row(raw: Mapping[str, Any]) -> bool:
    sv = str(raw.get("schema_version") or "").strip()
    return sv in {"2", "2.0", "fleet-projection/v1", "fleet-projection/v2"}


def _has_explicit_ci(raw: Mapping[str, Any]) -> bool:
    return raw.get("ci_red_runs_total") is not None or raw.get("ci_failed_runs_total") is not None


def _is_legacy_row(raw: Mapping[str, Any]) -> bool:
    return str(raw.get("schema_version") or "").strip() in {"", "1", "1.0"}


def _map_summary_worker_row(
    raw: Mapping[str, Any],
    *,
    thresholds: Mapping[str, Any],
    repo: str = "",
) -> dict[str, Any]:
    """Map one producer `summary.json` worker scorecard entry into the Amaryl worker schema."""
    model = str(raw.get("served_model") or raw.get("model") or "").strip()
    repo_name = str(repo or raw.get("repo") or "").strip()
    legacy = not _is_projection_row(raw)

    beads = _to_int(raw.get("beads"), 0)
    clean_100 = _to_int(
        raw.get("clean_beads") if raw.get("clean_beads") is not None else raw.get("clean_100_beads"),
        0,
    )
    dominant_85 = _to_int(
        raw.get("dominant_beads") if raw.get("dominant_beads") is not None else raw.get("dominant_85_beads"),
        0,
    )
    merged = _to_int(
        raw.get("pr_merged_count") if raw.get("pr_merged_count") is not None else raw.get("merged"),
        0,
    )
    merge_rate_raw = _to_float(raw.get("merge_rate"))
    if merge_rate_raw is not None:
        merge_rate: float | None = round(merge_rate_raw, 4)
    elif beads > 0:
        merge_rate = round(merged / beads, 4)
    else:
        merge_rate = 0.0 if legacy else None

    fpc_count = _to_int(raw.get("first_pass_clean_count"), -1)
    fpc_rate = _to_float(raw.get("first_pass_clean_rate"))
    fpc_pct_raw = _to_float(raw.get("first_pass_pct"))
    if merged > 0 and fpc_count >= 0:
        first_pass_pct: float | None = round((fpc_count / merged) * 100.0, 1)
    elif fpc_rate is not None:
        first_pass_pct = round(fpc_rate * 100.0, 1)
    elif fpc_pct_raw is not None:
        first_pass_pct = round(fpc_pct_raw, 1)
    else:
        first_pass_pct = None

    sub_merged = _to_int(
        raw.get("substantial_merged_count")
        if raw.get("substantial_merged_count") is not None
        else raw.get("substantial_merged"),
        0,
    )
    sub_beads = _to_int(raw.get("substantial_beads"), sub_merged)
    sub_fpc_count = _to_int(raw.get("substantial_first_pass_clean_count"), -1)
    sub_fpc_rate = _to_float(raw.get("substantial_first_pass_clean_rate"))
    sub_fpc_pct_raw = _to_float(raw.get("substantial_first_pass_pct"))
    if sub_merged > 0 and sub_fpc_count >= 0:
        substantial_first_pass_pct: float | None = round((sub_fpc_count / sub_merged) * 100.0, 1)
    elif sub_fpc_rate is not None:
        substantial_first_pass_pct = round(sub_fpc_rate * 100.0, 1)
    elif sub_fpc_pct_raw is not None:
        substantial_first_pass_pct = round(sub_fpc_pct_raw, 1)
    else:
        substantial_first_pass_pct = None

    avg_rework = _to_float(
        raw.get("avg_rework_tax") if raw.get("avg_rework_tax") is not None else raw.get("rework_tax_avg")
    )
    rework_total = _to_float(raw.get("rework_tax_total"))
    if avg_rework is not None:
        rework_tax_avg: float | None = round(avg_rework, 2)
    elif rework_total is not None and beads > 0:
        rework_tax_avg = round(rework_total / beads, 2)
    else:
        rework_tax_avg = None

    ci_red_runs_total = _to_int(
        raw.get("ci_red_runs_total")
        if raw.get("ci_red_runs_total") is not None
        else raw.get("ci_failed_runs_total"),
        0,
    )
    ci_fail_raw = _to_float(raw.get("ci_fail_rate"))
    ci_known = _has_explicit_ci(raw)
    if ci_fail_raw is not None:
        ci_fail_rate: float | None = round(ci_fail_raw, 4)
    elif ci_known:
        ci_fail_rate = round(min(1.0, ci_red_runs_total / beads), 4) if beads > 0 else (0.0 if legacy else None)
    else:
        ci_fail_rate = None if not legacy else 0.0
    ci_red_opt = ci_red_runs_total if ci_known else (0 if legacy else None)
    regressions_7d: int | None = (
        _to_int(
            raw.get("regressions_7d_total")
            if raw.get("regressions_7d_total") is not None
            else raw.get("regressions_7d"),
            0,
        )
        if (raw.get("regressions_7d_total") is not None or raw.get("regressions_7d") is not None or legacy)
        else None
    )

    med_merge_raw = _to_float(
        raw.get("median_time_to_merge_s")
        if raw.get("median_time_to_merge_s") is not None
        else raw.get("med_merge_s")
    )
    med_merge_s = round(med_merge_raw, 1) if med_merge_raw is not None else None

    ttft_raw = _to_float(raw.get("ttft_p50_ms"))
    ttft_p50_ms = round(ttft_raw, 1) if ttft_raw is not None else None

    decode_raw = _to_float(
        raw.get("decode_tok_s") if raw.get("decode_tok_s") is not None else raw.get("decode_tps")
    )
    decode_tps = round(decode_raw, 1) if decode_raw is not None else None

    cache_pct_raw = _to_float(raw.get("cache_hit_pct"))
    cache_ratio_raw = _to_float(raw.get("cache_hit_ratio"))
    in_tok = _to_int(raw.get("in_tokens"), 0)
    cr_tok = _to_int(raw.get("cache_read_tokens"), 0)
    if cache_pct_raw is not None:
        cache_hit_pct: float | None = round(cache_pct_raw, 1)
    elif cache_ratio_raw is not None:
        cache_hit_pct = round(cache_ratio_raw * 100.0, 1)
    elif in_tok + cr_tok > 0:
        cache_hit_pct = round((cr_tok / (in_tok + cr_tok)) * 100.0, 1)
    else:
        cache_hit_pct = None

    eval_sess_raw = (
        raw.get("tool_loop_evaluated_sessions")
        if raw.get("tool_loop_evaluated_sessions") is not None
        else raw.get("evaluated_sessions")
    )
    eval_sess = _to_int(eval_sess_raw, -1)
    eval_sess_opt: int | None = eval_sess if eval_sess >= 0 else None
    prem_sess = _to_int(raw.get("premature_stop_sessions"), 0)
    prem_rate = _to_float(raw.get("premature_stop_rate"))
    if prem_rate is None and eval_sess_opt is not None and eval_sess_opt > 0:
        prem_rate = round(prem_sess / eval_sess_opt, 4)
    if not legacy and prem_rate is None and raw.get("premature_stop_rate") is None:
        prem_rate = None
    premature_stop_pct = round(prem_rate * 100.0, 1) if prem_rate is not None else None

    canary_verdict = _resolve_summary_canary_verdict(
        raw_verdict=raw.get("tool_loop_canary") or raw.get("canary_verdict"),
        prem_rate=prem_rate,
        evaluated_sessions=eval_sess_opt,
        leaked_delimiter_sessions=_to_int(raw.get("leaked_delimiter_sessions"), 0),
        first5_break_sessions=_to_int(raw.get("first5_break_sessions"), 0),
        incomplete_sessions=_to_int(raw.get("incomplete_sessions"), 0),
        thresholds=thresholds,
    )

    out: dict[str, Any] = {
        "model": model,
        "beads": beads,
        "clean_100_beads": clean_100,
        "dominant_85_beads": dominant_85,
        "merged": merged,
        "merge_rate": merge_rate,
        "first_pass_pct": first_pass_pct,
        "first_pass_pending": 0 if (fpc_count >= 0 or merged == 0) else merged,
        "substantial_beads": sub_beads,
        "substantial_merged": sub_merged,
        "substantial_first_pass_pct": substantial_first_pass_pct,
        "rework_tax_avg": rework_tax_avg,
        "ci_fail_rate": ci_fail_rate,
        "ci_red_runs_total": ci_red_opt,
        "regressions_7d": regressions_7d,
        "med_merge_s": med_merge_s,
        "ttft_p50_ms": ttft_p50_ms,
        "decode_tps": decode_tps,
        "cache_hit_pct": cache_hit_pct,
        "premature_stop_pct": premature_stop_pct,
        "canary_verdict": canary_verdict,
        "graduation_ready": bool(beads >= 15 and sub_beads >= 5),
        "churn_3d_pct": _opt_float(raw.get("churn_3d_pct")),
        "churn_3d_fix_pct": _opt_float(raw.get("churn_3d_fix_pct")),
        "churn_7d_pct": _opt_float(raw.get("churn_7d_pct")),
        "churn_7d_fix_pct": _opt_float(raw.get("churn_7d_fix_pct")),
        "churn_3d_finalized_rows": _opt_int(raw.get("churn_3d_finalized_rows")),
        "churn_7d_finalized_rows": _opt_int(raw.get("churn_7d_finalized_rows")),
        "lead_defect_escape_rate": _opt_float(raw.get("lead_defect_escape_rate")),
        "ic_drift_call_ratio": _opt_float(raw.get("ic_drift_call_ratio")),
        "founder_steering_per_10_beads": _opt_float(raw.get("founder_steering_per_10_beads")),
        "lead_hold_catches_total": _opt_int(raw.get("lead_hold_catches_total")),
        "companion_hold_catches_total": _opt_int(raw.get("companion_hold_catches_total")),
        "post_merge_escape_unknown": _opt_bool(raw.get("post_merge_escape_unknown")),
    }
    if repo_name:
        out["repo"] = repo_name
    return out


def _rollup_summary_worker_model(
    model: str,
    raw_rows: Sequence[Mapping[str, Any]],
    *,
    canary_arm: Mapping[str, Any] | None,
    thresholds: Mapping[str, Any],
    by_repo: list[dict[str, Any]],
) -> tuple[dict[str, Any], int, int, int]:
    """Roll up per-repo `summary.json` worker rows for one `served_model` across repos.

    Returns `(worker_dict, fpc_count, sub_merged_count, sub_fpc_count)`.
    """
    beads = 0
    clean_100 = 0
    dominant_85 = 0
    merged = 0
    fpc_count = 0
    saw_fpc_count = False
    fpc_rate_pairs: list[tuple[float, float]] = []

    sub_beads = 0
    sub_merged = 0
    sub_fpc_count = 0
    saw_sub_fpc_count = False
    sub_fpc_rate_pairs: list[tuple[float, float]] = []

    rework_merged_sum = 0.0
    rework_merged_n = 0
    rework_total_sum = 0.0
    saw_rework_total = False

    ci_red_runs_total = 0
    ci_fail_rate_pairs: list[tuple[float, float]] = []
    saw_ci_fail_rate = False
    regressions_7d = 0
    regressions_unknown = False

    merge_time_pairs: list[tuple[float, float]] = []
    ttft_pairs: list[tuple[float, float]] = []
    decode_out_tokens = 0
    decode_est_seconds = 0.0
    decode_fallback_pairs: list[tuple[float, float]] = []

    in_tokens_sum = 0
    cache_read_sum = 0
    cache_pct_fallback_pairs: list[tuple[float, float]] = []

    eval_sess_sum = 0
    saw_eval_sess = False
    prem_sess_sum = 0
    leak_sess_sum = 0
    first5_sess_sum = 0
    inc_sess_sum = 0
    prem_rate_fallback_pairs: list[tuple[float, float]] = []

    churn_3d_pct_pairs: list[tuple[float, float]] = []
    churn_3d_fix_pct_pairs: list[tuple[float, float]] = []
    churn_7d_pct_pairs: list[tuple[float, float]] = []
    churn_7d_fix_pct_pairs: list[tuple[float, float]] = []
    churn_3d_finalized_rows_sum = 0
    saw_churn_3d_finalized = False
    churn_7d_finalized_rows_sum = 0
    saw_churn_7d_finalized = False
    lead_defect_escape_pairs: list[tuple[float, float]] = []
    ic_drift_pairs: list[tuple[float, float]] = []
    founder_steering_pairs: list[tuple[float, float]] = []
    lead_hold_catches_total = 0
    saw_lead_hold_catches = False
    companion_hold_catches_total = 0
    saw_companion_hold_catches = False
    post_merge_escape_unknown_vals: list[bool] = []

    for raw in raw_rows:
        r_beads = _to_int(raw.get("beads"), 0)
        r_clean = _to_int(
            raw.get("clean_beads") if raw.get("clean_beads") is not None else raw.get("clean_100_beads"),
            0,
        )
        r_dom = _to_int(
            raw.get("dominant_beads") if raw.get("dominant_beads") is not None else raw.get("dominant_85_beads"),
            0,
        )
        r_merged = _to_int(
            raw.get("pr_merged_count") if raw.get("pr_merged_count") is not None else raw.get("merged"),
            0,
        )
        r_calls = _to_int(raw.get("calls"), 0)

        beads += r_beads
        clean_100 += r_clean
        dominant_85 += r_dom
        merged += r_merged

        r_churn_fin = _opt_int(raw.get("churn_7d_finalized_rows"))
        r_churn_fin3 = _opt_int(raw.get("churn_3d_finalized_rows"))
        r_churn_weight = float(max(1, (r_churn_fin or 0) or r_merged or r_beads))
        r_churn_weight3 = float(max(1, (r_churn_fin3 or 0) or r_merged or r_beads))
        for key, pairs, weight in (
            ("churn_7d_pct", churn_7d_pct_pairs, r_churn_weight),
            ("churn_7d_fix_pct", churn_7d_fix_pct_pairs, r_churn_weight),
            ("churn_3d_pct", churn_3d_pct_pairs, r_churn_weight3),
            ("churn_3d_fix_pct", churn_3d_fix_pct_pairs, r_churn_weight3),
        ):
            val = _opt_float(raw.get(key))
            if val is not None:
                pairs.append((val, weight))
        if r_churn_fin is not None:
            churn_7d_finalized_rows_sum += r_churn_fin
            saw_churn_7d_finalized = True
        if r_churn_fin3 is not None:
            churn_3d_finalized_rows_sum += r_churn_fin3
            saw_churn_3d_finalized = True
        r_escape = _opt_float(raw.get("lead_defect_escape_rate"))
        if r_escape is not None:
            lead_defect_escape_pairs.append((r_escape, float(max(1, r_merged or r_beads))))
        r_ic = _opt_float(raw.get("ic_drift_call_ratio"))
        if r_ic is not None:
            ic_drift_pairs.append((r_ic, float(max(1, r_calls or r_beads))))
        r_steer = _opt_float(raw.get("founder_steering_per_10_beads"))
        if r_steer is not None:
            founder_steering_pairs.append((r_steer, float(max(1, r_merged or r_beads))))
        r_lead_hold = _opt_int(raw.get("lead_hold_catches_total"))
        if r_lead_hold is not None:
            lead_hold_catches_total += r_lead_hold
            saw_lead_hold_catches = True
        r_comp_hold = _opt_int(raw.get("companion_hold_catches_total"))
        if r_comp_hold is not None:
            companion_hold_catches_total += r_comp_hold
            saw_companion_hold_catches = True
        r_escape_unknown = _opt_bool(raw.get("post_merge_escape_unknown"))
        if r_escape_unknown is not None:
            post_merge_escape_unknown_vals.append(r_escape_unknown)

        r_fpc = _to_int(raw.get("first_pass_clean_count"), -1)
        if r_fpc >= 0:
            fpc_count += r_fpc
            saw_fpc_count = True
        else:
            r_fpc_rate = _to_float(raw.get("first_pass_clean_rate"))
            if r_fpc_rate is not None and r_merged > 0:
                fpc_rate_pairs.append((r_fpc_rate * 100.0, float(r_merged)))

        r_sub_merged = _to_int(
            raw.get("substantial_merged_count")
            if raw.get("substantial_merged_count") is not None
            else raw.get("substantial_merged"),
            0,
        )
        r_sub_beads = _to_int(raw.get("substantial_beads"), r_sub_merged)
        sub_beads += r_sub_beads
        sub_merged += r_sub_merged

        r_sub_fpc = _to_int(raw.get("substantial_first_pass_clean_count"), -1)
        if r_sub_fpc >= 0:
            sub_fpc_count += r_sub_fpc
            saw_sub_fpc_count = True
        else:
            r_sub_fpc_rate = _to_float(raw.get("substantial_first_pass_clean_rate"))
            if r_sub_fpc_rate is not None and r_sub_merged > 0:
                sub_fpc_rate_pairs.append((r_sub_fpc_rate * 100.0, float(r_sub_merged)))

        r_avg_rw = _to_float(
            raw.get("avg_rework_tax") if raw.get("avg_rework_tax") is not None else raw.get("rework_tax_avg")
        )
        if r_avg_rw is not None and r_merged > 0:
            rework_merged_sum += r_avg_rw * r_merged
            rework_merged_n += r_merged
        r_rw_total = _to_float(raw.get("rework_tax_total"))
        if r_rw_total is not None:
            rework_total_sum += r_rw_total
            saw_rework_total = True

        ci_red_runs_total += _to_int(
            raw.get("ci_red_runs_total")
            if raw.get("ci_red_runs_total") is not None
            else raw.get("ci_failed_runs_total"),
            0,
        )
        r_ci_fail = _to_float(raw.get("ci_fail_rate"))
        if r_ci_fail is not None and r_beads > 0:
            ci_fail_rate_pairs.append((r_ci_fail, float(r_beads)))
            saw_ci_fail_rate = True

        r_regr_raw = raw.get("regressions_7d_total") if raw.get("regressions_7d_total") is not None else raw.get("regressions_7d")
        if r_regr_raw is not None:
            regressions_7d += _to_int(r_regr_raw, 0)
        elif not _is_legacy_row(raw):
            regressions_unknown = True

        r_med_merge = _to_float(
            raw.get("median_time_to_merge_s")
            if raw.get("median_time_to_merge_s") is not None
            else raw.get("med_merge_s")
        )
        if r_med_merge is not None:
            merge_time_pairs.append((r_med_merge, float(max(1, r_merged or r_beads))))

        r_ttft = _to_float(raw.get("ttft_p50_ms"))
        if r_ttft is not None and r_ttft > 0:
            ttft_pairs.append((r_ttft, float(max(1, r_calls or r_beads))))

        r_decode = _to_float(
            raw.get("decode_tok_s") if raw.get("decode_tok_s") is not None else raw.get("decode_tps")
        )
        r_out = _to_int(raw.get("out_tokens"), 0)
        if r_decode is not None and r_decode > 0:
            decode_fallback_pairs.append((r_decode, float(max(1, r_calls or r_beads))))
            if r_out > 0:
                decode_out_tokens += r_out
                decode_est_seconds += r_out / r_decode

        in_tokens_sum += _to_int(raw.get("in_tokens"), 0)
        cache_read_sum += _to_int(raw.get("cache_read_tokens"), 0)
        r_cache_pct = _to_float(raw.get("cache_hit_pct"))
        if r_cache_pct is None:
            r_cache_ratio = _to_float(raw.get("cache_hit_ratio"))
            if r_cache_ratio is not None:
                r_cache_pct = r_cache_ratio * 100.0
        if r_cache_pct is not None:
            cache_pct_fallback_pairs.append((r_cache_pct, float(max(1, r_beads))))

        r_eval_raw = (
            raw.get("tool_loop_evaluated_sessions")
            if raw.get("tool_loop_evaluated_sessions") is not None
            else raw.get("evaluated_sessions")
        )
        r_eval = _to_int(r_eval_raw, -1)
        if r_eval >= 0:
            eval_sess_sum += r_eval
            saw_eval_sess = True
        prem_sess_sum += _to_int(raw.get("premature_stop_sessions"), 0)
        leak_sess_sum += _to_int(raw.get("leaked_delimiter_sessions"), 0)
        first5_sess_sum += _to_int(raw.get("first5_break_sessions"), 0)
        inc_sess_sum += _to_int(raw.get("incomplete_sessions"), 0)
        r_prem_rate = _to_float(raw.get("premature_stop_rate"))
        if r_prem_rate is not None:
            prem_rate_fallback_pairs.append((r_prem_rate, float(max(1, r_eval if r_eval > 0 else r_beads))))

    fpc_known_merged = sum(
        _to_int(r.get("pr_merged_count") if r.get("pr_merged_count") is not None else r.get("merged"), 0)
        for r in raw_rows
        if _to_int(r.get("first_pass_clean_count"), -1) >= 0
        or _to_float(r.get("first_pass_clean_rate")) is not None
        or _to_float(r.get("first_pass_pct")) is not None
    )
    if merged > 0 and saw_fpc_count:
        first_pass_pct: float | None = round((fpc_count / merged) * 100.0, 1)
    else:
        first_pass_pct = _weighted_avg(fpc_rate_pairs, digits=1)
    first_pass_pending = max(0, merged - fpc_known_merged)

    if sub_merged > 0 and saw_sub_fpc_count:
        substantial_first_pass_pct: float | None = round((sub_fpc_count / sub_merged) * 100.0, 1)
    else:
        substantial_first_pass_pct = _weighted_avg(sub_fpc_rate_pairs, digits=1)

    if rework_merged_n > 0:
        rework_tax_avg: float | None = round(rework_merged_sum / rework_merged_n, 2)
    elif saw_rework_total and beads > 0:
        rework_tax_avg = round(rework_total_sum / beads, 2)
    else:
        rework_tax_avg = None

    ci_known_rows = [r for r in raw_rows if _has_explicit_ci(r)]
    saw_ci_total = bool(ci_known_rows)
    projection_ci_unknown = any(_is_projection_row(r) and not _has_explicit_ci(r) for r in raw_rows)
    legacy_rollup = any(_is_legacy_row(r) for r in raw_rows) and not projection_ci_unknown
    if not saw_ci_fail_rate and saw_ci_total and beads > 0:
        ci_fail_rate: float | None = round(
            min(1.0, ci_red_runs_total / sum(_to_int(r.get("beads"), 0) for r in ci_known_rows)), 4
        )
    elif saw_ci_fail_rate:
        ci_fail_rate = _weighted_avg(ci_fail_rate_pairs, digits=4)
    elif legacy_rollup:
        ci_fail_rate = 0.0
    else:
        ci_fail_rate = None
    if saw_ci_total or saw_ci_fail_rate:
        ci_red_opt: int | None = ci_red_runs_total
    else:
        ci_red_opt = 0 if ci_fail_rate == 0.0 else None

    if decode_out_tokens > 0 and decode_est_seconds > 0:
        decode_tps: float | None = round(decode_out_tokens / decode_est_seconds, 1)
    else:
        decode_tps = _weighted_avg(decode_fallback_pairs, digits=1)

    cache_denom = in_tokens_sum + cache_read_sum
    if cache_denom > 0:
        cache_hit_pct: float | None = round((cache_read_sum / cache_denom) * 100.0, 1)
    else:
        cache_hit_pct = _weighted_avg(cache_pct_fallback_pairs, digits=1)

    if isinstance(canary_arm, Mapping):
        arm_eval_raw = canary_arm.get("evaluated_sessions")
        arm_eval = _to_int(arm_eval_raw, -1)
        arm_eval_opt: int | None = arm_eval if arm_eval >= 0 else None
        arm_prem_sess = _to_int(canary_arm.get("premature_stop_sessions"), 0)
        arm_prem_rate = _to_float(canary_arm.get("premature_stop_rate"))
        if arm_prem_rate is None and arm_eval_opt is not None and arm_eval_opt > 0:
            arm_prem_rate = round(arm_prem_sess / arm_eval_opt, 4)
        premature_stop_pct = round(arm_prem_rate * 100.0, 1) if arm_prem_rate is not None else None
        canary_verdict = _resolve_summary_canary_verdict(
            raw_verdict=canary_arm.get("tool_loop_canary"),
            prem_rate=arm_prem_rate,
            evaluated_sessions=arm_eval_opt,
            leaked_delimiter_sessions=_to_int(canary_arm.get("leaked_delimiter_sessions"), 0),
            first5_break_sessions=_to_int(canary_arm.get("first5_break_sessions"), 0),
            incomplete_sessions=_to_int(canary_arm.get("incomplete_sessions"), 0),
            thresholds=thresholds,
        )
    else:
        eval_opt: int | None = eval_sess_sum if saw_eval_sess else None
        if eval_opt is not None and eval_opt > 0:
            agg_prem_rate: float | None = round(prem_sess_sum / eval_opt, 4)
        else:
            agg_prem_rate = _weighted_avg(prem_rate_fallback_pairs, digits=4)
        premature_stop_pct = round(agg_prem_rate * 100.0, 1) if agg_prem_rate is not None else None
        raw_v = (
            (raw_rows[0].get("tool_loop_canary") or raw_rows[0].get("canary_verdict"))
            if len(raw_rows) == 1
            else ""
        )
        canary_verdict = _resolve_summary_canary_verdict(
            raw_verdict=raw_v,
            prem_rate=agg_prem_rate,
            evaluated_sessions=eval_opt,
            leaked_delimiter_sessions=leak_sess_sum,
            first5_break_sessions=first5_sess_sum,
            incomplete_sessions=inc_sess_sum,
            thresholds=thresholds,
        )

    worker = {
        "model": model,
        "beads": beads,
        "clean_100_beads": clean_100,
        "dominant_85_beads": dominant_85,
        "merged": merged,
        "merge_rate": round(merged / beads, 4) if beads > 0 else 0.0,
        "first_pass_pct": first_pass_pct,
        "first_pass_pending": first_pass_pending,
        "substantial_beads": sub_beads,
        "substantial_merged": sub_merged,
        "substantial_first_pass_pct": substantial_first_pass_pct,
        "rework_tax_avg": rework_tax_avg,
        "ci_fail_rate": ci_fail_rate,
        "ci_red_runs_total": ci_red_opt,
        "regressions_7d": None if regressions_unknown else regressions_7d,
        "med_merge_s": _weighted_avg(merge_time_pairs, digits=1),
        "ttft_p50_ms": _weighted_avg(ttft_pairs, digits=1),
        "decode_tps": decode_tps,
        "cache_hit_pct": cache_hit_pct,
        "premature_stop_pct": premature_stop_pct,
        "canary_verdict": canary_verdict,
        "graduation_ready": bool(beads >= 15 and sub_beads >= 5),
        "churn_3d_pct": _weighted_avg(churn_3d_pct_pairs, digits=2),
        "churn_3d_fix_pct": _weighted_avg(churn_3d_fix_pct_pairs, digits=2),
        "churn_7d_pct": _weighted_avg(churn_7d_pct_pairs, digits=2),
        "churn_7d_fix_pct": _weighted_avg(churn_7d_fix_pct_pairs, digits=2),
        "churn_3d_finalized_rows": churn_3d_finalized_rows_sum if saw_churn_3d_finalized else None,
        "churn_7d_finalized_rows": churn_7d_finalized_rows_sum if saw_churn_7d_finalized else None,
        "lead_defect_escape_rate": _weighted_avg(lead_defect_escape_pairs, digits=4),
        "ic_drift_call_ratio": _weighted_avg(ic_drift_pairs, digits=4),
        "founder_steering_per_10_beads": _weighted_avg(founder_steering_pairs, digits=2),
        "lead_hold_catches_total": lead_hold_catches_total if saw_lead_hold_catches else None,
        "companion_hold_catches_total": companion_hold_catches_total if saw_companion_hold_catches else None,
        "post_merge_escape_unknown": (
            any(post_merge_escape_unknown_vals) if post_merge_escape_unknown_vals else None
        ),
        "by_repo": by_repo,
    }
    return worker, fpc_count, sub_merged, sub_fpc_count


def _is_supported_summary_version(sv: Any) -> bool:
    if isinstance(sv, bool):
        return False
    if isinstance(sv, int):
        return sv in SUPPORTED_SUMMARY_SCHEMA_VERSIONS
    return isinstance(sv, str) and sv.strip() in {"fleet-projection/v1", "fleet-projection/v2"}


def _is_projection_version(sv: Any) -> bool:
    text = str(sv).strip() if not isinstance(sv, bool) else ""
    return text in {"2", "2.0", "fleet-projection/v1", "fleet-projection/v2"}


def _clean_list(raw: Any) -> list[Any]:
    return list(raw) if isinstance(raw, list) else []


def _clean_str(value: Any) -> str:
    return str(value).strip() if isinstance(value, str) else ""


def _opt_int(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _opt_float(value: Any) -> float | None:
    return _to_float(value)


def _opt_bool(value: Any) -> bool | None:
    return value if isinstance(value, bool) else None


COVERAGE_STATUS_SCHEMA = "fleet-evals-coverage-status/v1"
COVERAGE_DIMENSION_ORDER: tuple[str, ...] = (
    "quality",
    "worker_hours",
    "pricing",
    "lead_attribution",
    "acceptance",
)
QUALITY_SCHEMA_VERSIONS: tuple[str, ...] = (
    "fleet-quality/v1",
    "fleet-quality/v2",
    "yolo-eval-quality/v1",
)
HOURS_SCHEMA_VERSIONS: tuple[str, ...] = (
    "fleet-hours/v1",
    "fleet-hours/v2",
    "worker-hours/v1",
    "fleet-worker-hours/v1",
)

_COVERAGE_STATUS_ALIASES: dict[str, str] = {
    "known": "known",
    "ok": "known",
    "complete": "known",
    "verified": "known",
    "partial": "partial",
    "incomplete": "partial",
    "unknown": "unknown",
    "unavailable": "unknown",
    "missing": "missing",
    "verified_zero": "verified_zero",
    "verified-zero": "verified_zero",
    "verified zero": "verified_zero",
    "known_zero": "verified_zero",
    "zero": "verified_zero",
    "stale_schema": "stale_schema",
    "unsupported_schema": "stale_schema",
    "invalid": "invalid",
    "implausible": "invalid",
    "proxy": "proxy",
    "estimated": "proxy",
    "ambiguous": "ambiguous",
}

_COVERAGE_COUNT_ALIASES: dict[str, tuple[str, ...]] = {
    "known": (
        "known",
        "known_rows",
        "rows_known",
        "known_sessions",
        "sessions_known",
        "known_count",
        "n_known",
    ),
    "partial": (
        "partial",
        "partial_rows",
        "rows_partial",
        "partial_sessions",
        "sessions_partial",
        "partial_count",
        "n_partial",
    ),
    "unknown": (
        "unknown",
        "unknown_rows",
        "rows_unknown",
        "unknown_sessions",
        "sessions_unknown",
        "unknown_count",
        "n_unknown",
    ),
    "total": (
        "total",
        "total_rows",
        "rows_total",
        "total_sessions",
        "sessions_total",
        "total_count",
        "n_total",
        "rows",
        "sessions",
    ),
}

_COVERAGE_LABEL_RE = re.compile(
    r"^\s*(\d+)\s*/\s*(\d+)\s*(known|partial|unknown|verified[\s_-]*zero)\s*$",
    re.IGNORECASE,
)

# Small, display-safe vocabulary for coverage evidence sources. Raw producer strings
# (e.g. catalog metadata with host filesystem paths) are never copied into payloads.
_COVERAGE_SOURCE_VOCABULARY: frozenset[str] = frozenset({
    "summary",
    "summary.pairing",
    "ledger",
    "routing",
    "cost_coverage",
    "catalog",
    "throughput",
    "config",
    "none",
})


def _sanitize_coverage_source(value: Any, *, default: str | None = None) -> str | None:
    raw = _clean_str(value)
    if not raw:
        return default
    norm = raw.strip().lower().replace(" ", "_")
    if norm in _COVERAGE_SOURCE_VOCABULARY:
        return norm
    if any(token in norm for token in ("~", "/", "\\", "host", "home", "users", "cache", "state", "magpie", "config")):
        return default or "none"
    for key in ("cost_coverage", "throughput", "routing", "ledger", "catalog", "summary"):
        if key in norm:
            return key
    return default or "none"


_LIVE_QUALITY_COVERAGE_FAMILIES: tuple[tuple[str, str, str], ...] = (
    ("churn_7d_known_rows", "churn_7d_unknown_rows", "churn_7d_partial"),
    ("churn_3d_known_rows", "churn_3d_unknown_rows", "churn_3d_partial"),
    ("post_merge_escape_known", "post_merge_escape_unknown", "post_merge_escape_partial"),
)


def _extract_live_quality_coverage(raw: Any) -> dict[str, Any] | None:
    """Derive quality coverage counts from live yolo-eval fleet known/unknown/partial fields."""
    if not isinstance(raw, Mapping):
        return None
    candidates = [raw]
    fleet = raw.get("fleet")
    if isinstance(fleet, Mapping):
        candidates.append(fleet)
    for candidate in candidates:
        known_total = 0
        unknown_total = 0
        partial_flag = False
        found = False
        for known_key, unknown_key, partial_key in _LIVE_QUALITY_COVERAGE_FAMILIES:
            known_val = _coverage_nonneg_int(candidate.get(known_key))
            unknown_val = _coverage_nonneg_int(candidate.get(unknown_key))
            partial_val = candidate.get(partial_key)
            if known_val is None and unknown_val is None and not isinstance(partial_val, bool):
                continue
            found = True
            known_total += known_val or 0
            unknown_total += unknown_val or 0
            if partial_val is True:
                partial_flag = True
        if found:
            total = known_total + unknown_total
            return {
                "known": known_total,
                "partial": 0,
                "unknown": unknown_total,
                "total": total,
                "label": None,
                "verified_zero": False,
                "partial_flag": partial_flag,
            }
    return None


def _is_pricing_catalog_metadata(block: Any) -> bool:
    """Detect catalog metadata dicts that carry no cost evidence and must not shadow routing cost."""
    if not isinstance(block, Mapping):
        return False
    cost_keys = (
        "value",
        "total_cost_usd",
        "cost_usd",
        "price_usd",
        "price",
        "usd",
        "amount",
        "total_usd",
        "cost",
        "total",
        "status",
        "coverage",
        "coverage_status",
        "proxy",
        "proxy_value",
    )
    if any(key in block and block.get(key) is not None for key in cost_keys):
        return False
    catalog_keys = (
        "currency",
        "date",
        "models_priced",
        "source",
        "path",
        "note",
        "invalid_entries",
        "invalid_models",
    )
    return any(key in block for key in catalog_keys)


def _first_pricing_cost_block(*values: Any) -> Any:
    for value in values:
        if value is None:
            continue
        if _is_pricing_catalog_metadata(value):
            continue
        return value
    return None


def _cost_coverage_counts(raw: Any) -> dict[str, Any] | None:
    """Consume live summary cost_coverage rows/calls for honest pricing coverage counts."""
    if not isinstance(raw, Mapping):
        return None
    known = _coverage_nonneg_int(raw.get("api_equiv_priced_rows"))
    total = _coverage_nonneg_int(raw.get("rows_total"))
    if known is None and total is None:
        known = _coverage_nonneg_int(raw.get("priced_calls"))
        total = _coverage_nonneg_int(raw.get("calls_total"))
    row_ratio = _coverage_number(raw.get("api_equiv_row_coverage"))
    if total is None and known is not None and row_ratio and 0 < row_ratio <= 1:
        total = int(round(known / row_ratio))
    if known is None and total is not None and row_ratio is not None:
        known = max(0, min(total, int(round(total * row_ratio))))
    if known is None or total is None or total <= 0:
        return None
    known = max(0, min(known, total))
    return {
        "known": known,
        "partial": 0,
        "unknown": max(0, total - known),
        "total": total,
        "label": None,
        "verified_zero": False,
    }


def _cost_coverage_detail(raw: Any) -> str:
    if not isinstance(raw, Mapping):
        return ""
    parts: list[str] = []
    unpriced_calls = _coverage_nonneg_int(raw.get("unpriced_calls"))
    if unpriced_calls:
        parts.append(f"{unpriced_calls} calls are unpriced.")
    unpriced_models = raw.get("unpriced_models")
    if isinstance(unpriced_models, list) and unpriced_models:
        parts.append(f"{len(unpriced_models)} model(s) lack pricing.")
    unknown_reasons = raw.get("unknown_reasons")
    if isinstance(unknown_reasons, Mapping) and unknown_reasons:
        reason_rows = sum(
            int(v) for v in unknown_reasons.values() if isinstance(v, (int, float)) and not isinstance(v, bool)
        )
        if reason_rows > 0:
            parts.append(f"{reason_rows} row(s) have unknown pricing reasons.")
    return " ".join(parts)


def _normalize_throughput_hours_block(overall: Any, *, total: int) -> dict[str, Any] | None:
    """Translate live throughput.overall slot-hour coverage into a worker-hours block."""
    if not isinstance(overall, Mapping):
        return None
    relevant = (
        "coverage_status",
        "occupied_worker_slot_hours",
        "occupied_worker_slot_hours_lower",
        "occupied_worker_slot_hours_observed",
        "slot_hours_bounds_resolved",
        "per_slot_hour_status",
        "slot_hours_is_lower_bound",
        "slot_hours_unbounded_sessions",
        "slot_hours_uncertain_sessions",
    )
    if not any(key in overall for key in relevant):
        return None
    coverage_status = _clean_str(overall.get("coverage_status")).lower()
    occupied = _coverage_number(overall.get("occupied_worker_slot_hours"))
    lower = _coverage_number(overall.get("occupied_worker_slot_hours_lower"))
    observed = _coverage_number(overall.get("occupied_worker_slot_hours_observed"))
    bounds_resolved = overall.get("slot_hours_bounds_resolved")
    per_slot_status = _clean_str(overall.get("per_slot_hour_status")) or None
    is_lower_bound = overall.get("slot_hours_is_lower_bound")
    unbounded_sessions = _coverage_nonneg_int(overall.get("slot_hours_unbounded_sessions"))
    uncertain_sessions = _coverage_nonneg_int(overall.get("slot_hours_uncertain_sessions"))
    row_total = total if total > 0 else 1
    sessions = max(row_total, (unbounded_sessions or 0) + (uncertain_sessions or 0), 1)

    def _fmt(value: float | None) -> str:
        return "—" if value is None else f"{value:.4g}h"

    def _bounds_detail() -> str:
        flags: list[str] = []
        if bounds_resolved is False:
            flags.append("bounds unresolved")
        elif bounds_resolved is True:
            flags.append("bounds resolved")
        if is_lower_bound is True:
            flags.append("lower bound")
        if unbounded_sessions:
            flags.append(f"{unbounded_sessions} unbounded session(s)")
        if uncertain_sessions:
            flags.append(f"{uncertain_sessions} uncertain session(s)")
        if per_slot_status:
            flags.append(f"per-slot-hour status {per_slot_status}")
        return "; ".join(flags)

    base: dict[str, Any] = {
        "schema": "fleet-hours/v1",
        "source": "throughput",
        "sessions": sessions,
    }
    if coverage_status == "exact":
        value = occupied if occupied is not None and occupied > 0 else observed
        if value is None or value <= 0:
            return {
                **base,
                "status": "unknown",
                "reason": "missing_worker_hours",
                "coverage": {"known": 0, "partial": 0, "unknown": row_total, "total": row_total},
                "detail": "Throughput coverage is exact but reported no positive occupied worker-slot hours.",
            }
        detail = f"Producer reports exact occupied worker-slot hours ({_fmt(value)})."
        extra = _bounds_detail()
        if extra:
            detail = f"{detail} {extra}."
        return {
            **base,
            "status": "known",
            "reason": "worker_hours_known",
            "value": value,
            "coverage": {"known": row_total, "partial": 0, "unknown": 0, "total": row_total},
            "detail": detail,
        }
    if coverage_status == "bounded":
        value = lower if lower is not None and lower > 0 else (observed if observed is not None and observed > 0 else None)
        detail = (
            f"Worker-slot hours are bounded: lower bound {_fmt(lower)}, observed {_fmt(observed)}, "
            f"upper bound {_fmt(occupied)}."
        )
        extra = _bounds_detail()
        if extra:
            detail = f"{detail} {extra}."
        return {
            **base,
            "status": "partial",
            "reason": "worker_hours_bounded",
            "value": value,
            "coverage": {"known": 0, "partial": row_total, "unknown": 0, "total": row_total},
            "detail": detail,
        }
    if coverage_status == "invalid":
        detail = (
            f"Worker-slot coverage is invalid (occupied {_fmt(occupied)}, lower {_fmt(lower)}, "
            f"observed {_fmt(observed)})."
        )
        extra = _bounds_detail()
        if extra:
            detail = f"{detail} {extra}."
        return {
            **base,
            "status": "unknown",
            "reason": "slot_hours_invalid_coverage",
            "coverage": {"known": 0, "partial": 0, "unknown": row_total, "total": row_total},
            "detail": detail,
        }
    return {
        **base,
        "status": "unknown",
        "reason": "missing_worker_hours",
        "coverage": {"known": 0, "partial": 0, "unknown": row_total, "total": row_total},
        "detail": "Worker-slot coverage is missing for this window.",
    }


def _first_present(*values: Any) -> Any:
    for value in values:
        if value is not None:
            return value
    return None


def _coverage_nonneg_int(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return max(0, value)
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        return max(0, int(value))
    if isinstance(value, str):
        text = value.strip()
        if text.isdigit():
            return int(text)
    return None


def _coverage_number(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        num = float(value)
    else:
        try:
            num = float(str(value).strip())
        except (TypeError, ValueError):
            return None
    return num if math.isfinite(num) else None


def _normalize_coverage_status(value: Any) -> str | None:
    text = _clean_str(value).strip().lower().replace(" ", "_").replace("-", "_")
    if not text:
        return None
    return _COVERAGE_STATUS_ALIASES.get(text)


def _extract_coverage_counts(raw: Any, *, total_fallback: int | None = None) -> dict[str, Any] | None:
    if raw is None:
        return None
    if isinstance(raw, str):
        text = raw.strip()
        match = _COVERAGE_LABEL_RE.match(text)
        if not match:
            return None
        n1 = int(match.group(1))
        total = int(match.group(2))
        kind = match.group(3).strip().lower().replace(" ", "_").replace("-", "_")
        if kind == "unknown":
            return {"known": 0, "partial": 0, "unknown": n1, "total": total, "label": text, "verified_zero": False}
        if kind == "known":
            return {"known": n1, "partial": 0, "unknown": max(0, total - n1), "total": total, "label": text, "verified_zero": False}
        if kind == "partial":
            return {"known": 0, "partial": n1, "unknown": max(0, total - n1), "total": total, "label": text, "verified_zero": False}
        if kind.startswith("verified"):
            return {"known": n1, "partial": 0, "unknown": 0, "total": total, "label": text, "verified_zero": True}
        return None
    if not isinstance(raw, Mapping):
        return None
    for nested_key in ("coverage", "coverage_status"):
        nested = raw.get(nested_key)
        if isinstance(nested, (Mapping, str)):
            inner = _extract_coverage_counts(nested, total_fallback=total_fallback)
            if inner is not None:
                return inner
    counts: dict[str, int] = {}
    for name, aliases in _COVERAGE_COUNT_ALIASES.items():
        for alias in aliases:
            if alias in raw:
                parsed = _coverage_nonneg_int(raw.get(alias))
                if parsed is not None:
                    counts[name] = parsed
                    break
    label = raw.get("label") if raw.get("label") is not None else raw.get("coverage_label")
    if not counts:
        if isinstance(label, str):
            parsed_label = _extract_coverage_counts(label, total_fallback=total_fallback)
            if parsed_label is not None:
                return parsed_label
        live_counts = _extract_live_quality_coverage(raw)
        if live_counts is not None:
            return live_counts
        return None
    known = counts.get("known")
    partial = counts.get("partial")
    unknown = counts.get("unknown")
    total = counts.get("total")
    if total is None:
        if known is not None or partial is not None or unknown is not None:
            total = (known or 0) + (partial or 0) + (unknown or 0)
        elif total_fallback is not None:
            total = total_fallback
    if total is not None:
        if unknown is None and (known is not None or partial is not None):
            unknown = max(0, total - (known or 0) - (partial or 0))
        if known is None and partial is not None and unknown is not None:
            known = max(0, total - partial - unknown)
        if partial is None and known is not None and unknown is not None:
            partial = max(0, total - known - unknown)
    verified_zero = False
    if isinstance(label, str):
        parsed_label = _extract_coverage_counts(label, total_fallback=total_fallback)
        if parsed_label is not None:
            verified_zero = bool(parsed_label.get("verified_zero"))
    partial_flag = (
        isinstance(raw, Mapping)
        and isinstance(raw.get("partial_flag"), bool)
        and bool(raw.get("partial_flag"))
    )
    return {
        "known": known,
        "partial": partial,
        "unknown": unknown,
        "total": total,
        "label": label if isinstance(label, str) else None,
        "verified_zero": verified_zero,
        "partial_flag": partial_flag,
    }


def _coverage_label(
    known: int | None,
    partial: int | None,
    unknown: int | None,
    total: int | None,
    *,
    verified_zero: bool = False,
) -> str:
    k = known if known is not None else 0
    p = partial if partial is not None else 0
    u = unknown if unknown is not None else 0
    t = total if total is not None else (k + p + u)
    if verified_zero:
        if t > 0:
            return f"{k if k > 0 else t}/{t} verified zero"
        return "0/0 verified zero"
    if t <= 0:
        return "0/0 unknown"
    if u >= t and k == 0 and p == 0:
        return f"{t}/{t} unknown"
    if p > 0:
        return f"{k}/{t} known · {p}/{t} partial · {u}/{t} unknown"
    if k >= t:
        return f"{k}/{t} known"
    if k > 0 and u > 0:
        return f"{k}/{t} known · {u}/{t} unknown"
    if u > 0:
        return f"{u}/{t} unknown"
    return f"{k}/{t} known"


def _make_coverage(
    counts: Mapping[str, Any] | None,
    *,
    total_fallback: int | None = None,
    verified_zero: bool = False,
) -> dict[str, Any]:
    data = counts if isinstance(counts, Mapping) else {}
    known = _coverage_nonneg_int(data.get("known"))
    partial = _coverage_nonneg_int(data.get("partial"))
    unknown = _coverage_nonneg_int(data.get("unknown"))
    total = _coverage_nonneg_int(data.get("total"))
    if total is None:
        total = total_fallback
    if total is None:
        if known is None and partial is None and unknown is None:
            total = 0
        else:
            total = (known or 0) + (partial or 0) + (unknown or 0)
    known = known if known is not None else 0
    partial = partial if partial is not None else 0
    if unknown is None:
        unknown = max(0, total - known - partial)
    if known + partial + unknown > total and total > 0:
        overflow = known + partial + unknown - total
        if unknown >= overflow:
            unknown -= overflow
        elif partial >= overflow:
            partial -= overflow
        elif known >= overflow:
            known -= overflow
    return {
        "known": known,
        "partial": partial,
        "unknown": unknown,
        "total": total,
        "label": _coverage_label(known, partial, unknown, total, verified_zero=verified_zero),
    }


def _make_coverage_dimension(
    *,
    status: str,
    reason: str | None,
    window: str,
    source: str | None,
    coverage: Mapping[str, Any],
    value: Any = None,
    proxy_value: Any = None,
    proxy: bool = False,
    verified: bool = False,
    detail: str | None = None,
) -> dict[str, Any]:
    dim: dict[str, Any] = {
        "status": status,
        "reason": reason,
        "window": window,
        "source": _sanitize_coverage_source(source),
        "coverage": dict(coverage),
        "value": value,
        "proxy": bool(proxy),
        "verified": bool(verified),
        "detail": detail,
    }
    if proxy_value is not None:
        dim["proxy_value"] = proxy_value
    return dim


def _block_detail(block: Mapping[str, Any] | None, fallback: str | None = None) -> str | None:
    if isinstance(block, Mapping):
        text = _clean_str(block.get("detail"))
        if text:
            return text
    return fallback


def _block_value(block: Mapping[str, Any], keys: tuple[str, ...]) -> Any:
    for key in keys:
        if key in block and block.get(key) is not None:
            return block.get(key)
    return None


def _block_coverage_counts(block: Mapping[str, Any] | None, *, total_fallback: int | None) -> dict[str, Any] | None:
    if not isinstance(block, Mapping):
        return None
    counts = _extract_coverage_counts(block, total_fallback=total_fallback)
    if counts is None:
        counts = _extract_coverage_counts(block.get("coverage_status"), total_fallback=total_fallback)
    return counts


def _producer_coverage_dimension(coverage_inputs: Mapping[str, Any], name: str) -> Mapping[str, Any] | None:
    cs = coverage_inputs.get("coverage_status")
    if isinstance(cs, Mapping):
        dims = cs.get("dimensions")
        if isinstance(dims, Mapping):
            dim = dims.get(name)
            if isinstance(dim, Mapping):
                return dim
    alias_keys = {
        "quality": ("quality_block", "quality_raw"),
        "worker_hours": ("hours",),
        "pricing": ("pricing",),
        "lead_attribution": ("lead_attribution",),
        "acceptance": ("acceptance",),
    }.get(name, ())
    for key in alias_keys:
        block = coverage_inputs.get(key)
        if isinstance(block, Mapping):
            return block
    return None


def _window_hours_for(window: str) -> float:
    delta = WINDOW_DELTAS.get(window)
    return delta.total_seconds() / 3600.0 if delta is not None else 24.0

_QUALITY_FLOAT_KEYS = (
    "churn_3d_pct",
    "churn_3d_fix_pct",
    "churn_7d_pct",
    "churn_7d_fix_pct",
    "lead_defect_escape_rate",
    "ic_drift_call_ratio",
    "founder_steering_per_10_beads",
    "lead_hold_rate",
    "companion_hold_rate",
)
_QUALITY_INT_KEYS = (
    "churn_rows",
    "churn_3d_finalized_rows",
    "churn_7d_finalized_rows",
    "churn_3d_known_rows",
    "churn_3d_unknown_rows",
    "churn_7d_known_rows",
    "churn_7d_unknown_rows",
    "post_merge_escape_known",
    "known_merged_beads",
    "lead_hold_catches_total",
    "companion_hold_catches_total",
    "lead_review_verdicts_total",
    "companion_review_verdicts_total",
    "escaped_beads",
    "total_defect_beads",
    "merged_beads",
    "steered_beads",
    "founder_steering_count",
    "founder_kickoff_count",
    "total_lead_calls",
)
_QUALITY_BOOL_KEYS = (
    "founder_steering_unknown_merged",
    "churn_3d_partial",
    "churn_7d_partial",
    "post_merge_escape_partial",
)
# Legacy producers emit a boolean; live yolo-eval emits an integer unknown-row count.
_QUALITY_DUAL_KEYS = (
    "post_merge_escape_unknown",
)
_CHURN_OVERLAY_KEYS = (
    "churn_3d_pct",
    "churn_3d_fix_pct",
    "churn_7d_pct",
    "churn_7d_fix_pct",
    "churn_3d_finalized_rows",
    "churn_7d_finalized_rows",
)


def _normalize_quality_metrics(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Copy only known quality metric keys, keeping explicit nulls as None."""
    out: dict[str, Any] = {}
    for key in _QUALITY_FLOAT_KEYS:
        if key in raw:
            out[key] = _opt_float(raw.get(key))
    for key in _QUALITY_INT_KEYS:
        if key in raw:
            out[key] = _opt_int(raw.get(key))
    for key in _QUALITY_BOOL_KEYS:
        if key in raw:
            out[key] = _opt_bool(raw.get(key))
    for key in _QUALITY_DUAL_KEYS:
        if key in raw:
            value = raw.get(key)
            if isinstance(value, bool):
                out[key] = value
            elif value is None:
                out[key] = None
            else:
                out[key] = _opt_int(value)
    return out


def _parse_quality_block(raw: Any, *, window: str) -> dict[str, Any] | None:
    """Normalize the optional producer `quality` rollup block without inventing values."""
    if not isinstance(raw, Mapping):
        return None

    def _map_rows(value: Any) -> dict[str, dict[str, Any]]:
        if not isinstance(value, Mapping):
            return {}
        rows: dict[str, dict[str, Any]] = {}
        for key, item in value.items():
            if not isinstance(item, Mapping):
                continue
            name = str(key).strip()
            if name:
                rows[name] = _normalize_quality_metrics(item)
        return rows

    layers_raw = raw.get("layers")
    layers = [str(x) for x in layers_raw] if isinstance(layers_raw, list) else None
    fleet_raw = raw.get("fleet")
    fleet_map = fleet_raw if isinstance(fleet_raw, Mapping) else {}

    def _breakdown(name: str) -> Any:
        value = raw.get(name)
        if not isinstance(value, Mapping) or not value:
            value = fleet_map.get(name)
        return value

    schema = _clean_str(raw.get("schema")) or None
    status_raw = _clean_str(raw.get("status")) or None
    reason = _clean_str(raw.get("reason")) or None
    coverage = _block_coverage_counts(raw, total_fallback=None)
    if schema is not None and schema not in QUALITY_SCHEMA_VERSIONS:
        return {
            "schema": schema,
            "layers": layers,
            "window": _clean_str(raw.get("window")) or window,
            "status": "stale_schema",
            "reason": reason or "unsupported_schema",
            "fleet": None,
            "by_repo": {},
            "by_lead": {},
            "by_lead_model": {},
            "by_worker_model": {},
            "coverage": coverage,
            "verified_zero": False,
        }
    return {
        "schema": schema,
        "layers": layers,
        "window": _clean_str(raw.get("window")) or window,
        "status": status_raw,
        "reason": reason,
        "fleet": _normalize_quality_metrics(fleet_raw) if isinstance(fleet_raw, Mapping) else None,
        "by_repo": _map_rows(_breakdown("by_repo")),
        "by_lead": _map_rows(_breakdown("by_lead")),
        "by_lead_model": _map_rows(_breakdown("by_lead_model")),
        "by_worker_model": _map_rows(_breakdown("by_worker_model")),
        "coverage": coverage,
        "verified_zero": _normalize_coverage_status(status_raw) == "verified_zero" or bool(coverage and coverage.get("verified_zero")),
    }


def _apply_quality_worker_churn(
    workers: Sequence[dict[str, Any]],
    quality_block: Mapping[str, Any] | None,
) -> None:
    """Overlay producer-rollup churn aggregates onto fleet-level worker rows."""
    if not isinstance(quality_block, Mapping):
        return
    if str(quality_block.get("status") or "") == "stale_schema":
        return
    schema = quality_block.get("schema")
    if isinstance(schema, str) and schema and schema not in QUALITY_SCHEMA_VERSIONS:
        return
    by_model = quality_block.get("by_worker_model")
    if not isinstance(by_model, Mapping) or not by_model:
        return
    lowered = {str(k).strip().lower(): v for k, v in by_model.items() if isinstance(v, Mapping)}
    for worker in workers:
        model = str(worker.get("model") or "").strip()
        if not model:
            continue
        entry = by_model.get(model)
        if not isinstance(entry, Mapping):
            entry = lowered.get(model.lower())
        if not isinstance(entry, Mapping):
            continue
        for key in _CHURN_OVERLAY_KEYS:
            if key not in entry:
                continue
            if key.endswith("_finalized_rows"):
                worker[key] = _opt_int(entry.get(key))
            else:
                worker[key] = _opt_float(entry.get(key))


def _parse_weekly_report(raw: Any) -> dict[str, Any] | None:
    """Tolerantly normalize a `fleet-weekly-report/*` payload (content-free).

    Unavailable rate rows keep `numerator/denominator = 0/0` with
    `verdict = "unavailable"`; nothing here ever turns a missing value into 0.0.
    """
    if not isinstance(raw, Mapping):
        return None
    schema = _clean_str(raw.get("schema_version"))
    if schema not in WEEKLY_REPORT_SCHEMA_VERSIONS:
        return None
    questions: list[dict[str, Any]] = []
    for q in _clean_list(raw.get("questions")):
        if not isinstance(q, Mapping):
            continue
        number = _opt_int(q.get("number"))
        if number is None:
            continue
        questions.append({
            "number": number,
            "evidence_metric_ids": [ _clean_str(m) for m in _clean_list(q.get("evidence_metric_ids")) if _clean_str(m)],
            "answer_ref": _clean_str(q.get("answer_ref")) or None,
            "answer": _clean_str(q.get("answer")) or None,
            "status": _clean_str(q.get("status")) or ("answered" if (_clean_str(q.get("answer")) or _clean_str(q.get("answer_ref"))) else "unanswered"),
        })
    questions.sort(key=lambda q: q["number"])
    # Always expose the six North Star slots so the UI can show gaps honestly.
    by_number = {q["number"]: q for q in questions if 1 <= q["number"] <= 6}
    questions = [
        by_number.get(n, {
            "number": n,
            "evidence_metric_ids": [],
            "answer_ref": None,
            "answer": None,
            "status": "unanswered",
        })
        for n in range(1, 7)
    ]

    metric_rows: list[dict[str, Any]] = []
    for r in _clean_list(raw.get("metric_rows")):
        if not isinstance(r, Mapping):
            continue
        kind = _clean_str(r.get("kind")) or "rate"
        numerator = _opt_int(r.get("numerator"))
        denominator = _opt_int(r.get("denominator"))
        verdict = _clean_str(r.get("verdict")).lower() or "unavailable"
        rate: float | None = None
        if kind == "rate" and numerator is not None and denominator and verdict not in {"unavailable", "insufficient_n"}:
            rate = round(numerator / denominator, 4)
        metric_rows.append({
            "metric_id": _clean_str(r.get("metric_id")),
            "product": _clean_str(r.get("product")) or "unknown",
            "kind": kind,
            "n": _opt_int(r.get("n")),
            "numerator": numerator,
            "denominator": denominator,
            "rate": rate,
            "verdict": verdict,
            "population": _clean_str(r.get("population")) or None,
            "comparison_mode": _clean_str(r.get("comparison_mode")) or None,
            "missing_cohort": _clean_str(r.get("missing_cohort")) or None,
            "missing_count": _opt_int(r.get("missing_count")),
        })

    founder_questions: list[dict[str, Any]] = []
    for q in _clean_list(raw.get("founder_questions")):
        if not isinstance(q, Mapping):
            continue
        status = _clean_str(q.get("status")) or "unresolved"
        if status != "unresolved":
            continue
        founder_questions.append({
            "question_id": _clean_str(q.get("question_id")) or f"fq-{len(founder_questions) + 1}",
            "raised_by_metric": _clean_str(q.get("raised_by_metric")) or None,
            "question_ref": _clean_str(q.get("question_ref")) or None,
            "options_ref": _clean_str(q.get("options_ref")) or None,
            "recommendation_ref": _clean_str(q.get("recommendation_ref")) or None,
            "consequential": q.get("consequential") is not False,
            "status": status,
        })
    overflow = max(0, len(founder_questions) - FOUNDER_QUESTIONS_CAP)
    deferred = max(_opt_int(raw.get("founder_questions_deferred_count")) or 0, overflow)
    founder_questions = founder_questions[:FOUNDER_QUESTIONS_CAP]

    return {
        "schema_version": schema,
        "report_id": _clean_str(raw.get("report_id")) or None,
        "window_start": _clean_str(raw.get("window_start")) or None,
        "window_end": _clean_str(raw.get("window_end")) or None,
        "generated_at": _clean_str(raw.get("generated_at")) or None,
        "products": sorted({_clean_str(p) for p in _clean_list(raw.get("products")) if _clean_str(p)}),
        "questions": questions,
        "metric_rows": metric_rows,
        "founder_questions": founder_questions,
        "founder_questions_cap": FOUNDER_QUESTIONS_CAP,
        "founder_questions_deferred_count": deferred,
        "warnings": [
            w for w in (_clean_str(x) for x in _clean_list(raw.get("warnings"))) if w
        ] + ([f"{overflow} founder question(s) beyond the cap deferred"] if overflow else []),
    }


def _parse_behavioral_findings(raw: Any) -> dict[str, Any] | None:
    """Normalize a host-local `dx-behavioral-scan` summary: counts only, no content."""
    if not isinstance(raw, Mapping):
        return None
    schema = _clean_str(raw.get("schema"))
    if schema not in BEHAVIORAL_SCAN_SCHEMA_VERSIONS:
        return None
    by_scanner: dict[str, dict[str, int]] = {}
    flagged = 0
    total = 0
    for row in _clean_list(raw.get("findings") or raw.get("rows") or raw.get("results")):
        if not isinstance(row, Mapping):
            continue
        scanner = _clean_str(row.get("scanner")) or "unknown"
        value = row.get("value")
        polarity = _clean_str(row.get("polarity")).lower() or "neg"
        # neg scanners flag on True; pos scanners flag when the behavior is absent (False).
        is_flag = (not bool(value)) if polarity == "pos" else bool(value)
        bucket = by_scanner.setdefault(scanner, {"flagged": 0, "scanned": 0, "polarity": polarity})
        bucket["scanned"] += 1
        bucket["polarity"] = polarity
        if is_flag:
            bucket["flagged"] += 1
            flagged += 1
        total += 1
    sources: list[dict[str, Any]] = []
    for src in _clean_list(raw.get("sources")):
        if not isinstance(src, Mapping):
            continue
        sources.append({
            "kind": _clean_str(src.get("kind")) or "unknown",
            "available": _opt_int(src.get("available")),
            "scanned": _opt_int(src.get("scanned")) or 0,
        })
    validation = raw.get("validation") if isinstance(raw.get("validation"), Mapping) else {}
    return {
        "schema": schema,
        "engine": _clean_str(raw.get("engine")) or "inspect-scout",
        "scan_id": _clean_str(raw.get("scan_id")) or None,
        "complete": raw.get("complete") is not False,
        "transcripts": _opt_int(raw.get("transcripts")) or total,
        "findings_total": total,
        "findings_flagged": flagged,
        "by_scanner": [
            {"scanner": name, **counts} for name, counts in sorted(by_scanner.items())
        ],
        "sources": sources,
        "warnings": [w for w in (_clean_str(x) for x in _clean_list(raw.get("warnings"))) if w],
        "validation": {
            "ok": validation.get("ok") is True if validation else None,
            "cases": _opt_int(validation.get("cases")) if validation else None,
            "mismatch_count": len(_clean_list(validation.get("mismatches"))) if validation else None,
        },
    }


def _parse_pairing(raw: Any) -> dict[str, Any] | None:
    """Normalize paired orchestration efficiency (turns/time per harness); unknown stays null."""
    if not isinstance(raw, Mapping):
        return None
    sessions = raw.get("sessions")
    if not isinstance(sessions, Mapping):
        return None
    out_roles: list[dict[str, Any]] = []
    for role in ("lead", "agy", "worker"):
        entry = sessions.get(role)
        if not isinstance(entry, Mapping):
            continue
        n = _opt_int(entry.get("sessions"))
        out_roles.append({
            "role": role,
            "sessions": n,
            "turns_total": _opt_int(entry.get("turns_total") if entry.get("turns_total") is not None else entry.get("turns")),
            "turns_avg": _opt_float(entry.get("turns_avg")),
            "duration_s_total": _opt_float(entry.get("duration_s_total") if entry.get("duration_s_total") is not None else entry.get("duration_s")),
            "duration_s_avg": _opt_float(entry.get("duration_s_avg")),
            "tool_calls_total": _opt_int(entry.get("tool_calls_total") if entry.get("tool_calls_total") is not None else entry.get("tool_calls")),
            "unknown_event_count": _opt_int(entry.get("unknown_event_count")),
        })
    return {
        "window": _clean_str(raw.get("window")) or None,
        "roles": out_roles,
        "turns_total": _opt_int(raw.get("turns_total")),
        "duration_s_total": _opt_float(raw.get("duration_s_total")),
        "unknown_event_count_sessions": _opt_int(raw.get("unknown_event_count_sessions")),
        "available": bool(out_roles) or raw.get("available") is True,
        "note": _clean_str(raw.get("note")) or None,
    }


def _parse_coverage(raw: Any) -> dict[str, Any] | None:
    """Normalize multi-repo coverage (e.g. a PR lifecycle inventory) without inventing repos."""
    if not isinstance(raw, Mapping):
        return None
    repos: list[dict[str, Any]] = []
    for item in _clean_list(raw.get("repos")):
        if isinstance(item, Mapping):
            repos.append({
                "repo": _clean_str(item.get("repo")) or "unknown",
                "prs": _opt_int(item.get("prs") if item.get("prs") is not None else item.get("pr_count")),
                "covered": item.get("covered") is not False,
                "pending_unknown": _opt_int(item.get("pending_unknown")),
                "reason": _clean_str(item.get("reason")) or None,
            })
        elif _clean_str(item):
            repos.append({"repo": _clean_str(item), "prs": None, "covered": True, "pending_unknown": None, "reason": None})
    declared = _opt_int(raw.get("repos_declared"))
    covered = _opt_int(raw.get("repos_covered"))
    if declared is None:
        declared = len(repos)
    if covered is None:
        covered = sum(1 for r in repos if r["covered"])
    return {
        "repos_declared": declared,
        "repos_covered": covered,
        "complete": covered >= declared and declared > 0,
        "pending_unknown": _opt_int(raw.get("pending_unknown")),
        "repos": repos,
    }


def _parse_projection_sections(
    payload: Mapping[str, Any],
    *,
    window: str,
    window_data: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Collect versioned-projection sections; absent optional sections stay absent without warning."""
    coverage_raw = payload.get("coverage")
    if coverage_raw is None and any(k in payload for k in ("repos_declared", "repos_covered", "repos")):
        # Tolerate producers that hoist the projection fields to the top level.
        coverage_raw = {
            "repos_declared": payload.get("repos_declared"),
            "repos_covered": payload.get("repos_covered"),
            "pending_unknown": payload.get("pending_unknown"),
            "repos": payload.get("repos"),
        }
    coverage = _parse_coverage(coverage_raw)
    weekly = _parse_weekly_report(payload.get("weekly_report"))
    findings = _parse_behavioral_findings(payload.get("behavioral_findings"))
    pairing = _parse_pairing(payload.get("pairing") if payload.get("pairing") is not None else payload.get("paired_agy"))
    questions_raw = payload.get("founder_questions")
    founder_questions: list[dict[str, Any]] | None = None
    if not weekly and isinstance(questions_raw, list):
        founder_questions = []
        for q in _clean_list(questions_raw):
            if isinstance(q, Mapping) and (_clean_str(q.get("status")) or "unresolved") == "unresolved":
                founder_questions.append({
                    "question_id": _clean_str(q.get("question_id")) or f"fq-{len(founder_questions) + 1}",
                    "raised_by_metric": _clean_str(q.get("raised_by_metric")) or None,
                    "question_ref": _clean_str(q.get("question_ref")) or None,
                    "options_ref": _clean_str(q.get("options_ref")) or None,
                    "recommendation_ref": _clean_str(q.get("recommendation_ref")) or None,
                    "consequential": q.get("consequential") is not False,
                    "status": "unresolved",
                })
        overflow = max(0, len(founder_questions) - FOUNDER_QUESTIONS_CAP)
        founder_questions = founder_questions[:FOUNDER_QUESTIONS_CAP]
        deferred = max(_opt_int(payload.get("founder_questions_deferred_count")) or 0, overflow)
    else:
        deferred = None
    sources: list[dict[str, Any]] = []
    for src in _clean_list((findings or {}).get("sources")) + _clean_list(payload.get("sources")):
        if isinstance(src, Mapping):
            sources.append({
                "kind": _clean_str(src.get("kind")) or "unknown",
                "available": src.get("available"),
                "scanned": _opt_int(src.get("scanned")),
                "reason": _clean_str(src.get("reason")) or None,
            })
    warnings = [w for w in (_clean_str(x) for x in _clean_list(payload.get("warnings"))) if w]
    quality_raw = window_data.get("quality") if isinstance(window_data, Mapping) else None
    if not isinstance(quality_raw, Mapping):
        quality_raw = payload.get("quality")
    quality = _parse_quality_block(quality_raw, window=window)
    return {
        "window": window,
        "weekly_report": weekly,
        "founder_questions": founder_questions if founder_questions is not None else (weekly or {}).get("founder_questions", []),
        "founder_questions_cap": FOUNDER_QUESTIONS_CAP,
        "founder_questions_deferred_count": deferred if deferred is not None else (weekly or {}).get("founder_questions_deferred_count", 0),
        "behavioral_findings": findings,
        "pairing": pairing,
        "coverage": coverage,
        "quality": quality,
        "sources": sources,
        "warnings": warnings,
    }


def _empty_projection_sections(*, window: str) -> dict[str, Any]:
    return _parse_projection_sections({}, window=window)


def _load_summary_for_window(
    ledger_path: Path,
    *,
    window: str,
) -> dict[str, Any]:
    """Load producer `summary.json` (schema v1 legacy or v2 projection) beside `ledger_path` when fresh and valid."""
    summary_path = ledger_path.parent / "summary.json"
    meta: dict[str, Any] = {
        "configured": False,
        "used": False,
        "path": str(summary_path),
        "schema_version": None,
        "generated_at": None,
        "thresholds": None,
        "fallback_reason": "missing",
    }

    if not summary_path.is_file():
        return {"used": False, "meta": meta}

    meta["configured"] = True
    try:
        summary_mtime = summary_path.stat().st_mtime
    except OSError:
        meta["fallback_reason"] = "unreadable"
        return {"used": False, "meta": meta}

    if ledger_path.is_file():
        try:
            ledger_mtime = ledger_path.stat().st_mtime
        except OSError:
            ledger_mtime = None
        if ledger_mtime is not None and summary_mtime < ledger_mtime:
            meta["fallback_reason"] = "stale"
            return {"used": False, "meta": meta}

    try:
        payload = json.loads(summary_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        meta["fallback_reason"] = "corrupt"
        return {"used": False, "meta": meta}

    if not isinstance(payload, Mapping):
        meta["fallback_reason"] = "corrupt"
        return {"used": False, "meta": meta}

    sv = payload.get("schema_version")
    meta["schema_version"] = sv
    meta["generated_at"] = payload.get("generated_at")
    policy_raw = payload.get("policy") if isinstance(payload.get("policy"), Mapping) else {}
    policy_source = {
        "source_revision": _clean_str(
            payload.get("policy_source_revision")
            or payload.get("source_revision")
            or policy_raw.get("source_revision")
            or policy_raw.get("revision")
        ),
        "experimental_arm": _clean_str(
            payload.get("experimental_arm")
            or policy_raw.get("experimental_arm")
            or policy_raw.get("arm")
        ),
    }
    if isinstance(sv, bool) or not _is_supported_summary_version(sv):
        meta["fallback_reason"] = "unsupported_schema"
        return {"used": False, "meta": meta}
    projection = _is_projection_version(sv)

    windows = payload.get("windows")
    if not isinstance(windows, Mapping) or window not in windows or not isinstance(windows[window], Mapping):
        meta["fallback_reason"] = "missing_window"
        return {"used": False, "meta": meta}

    win_data = windows[window]
    raw_workers = win_data.get("workers")
    raw_workers_by_repo = win_data.get("workers_by_repo")
    raw_leads = win_data.get("leads")
    if raw_workers is not None and not isinstance(raw_workers, list):
        meta["fallback_reason"] = "corrupt"
        return {"used": False, "meta": meta}
    if raw_workers_by_repo is not None and not isinstance(raw_workers_by_repo, Mapping):
        meta["fallback_reason"] = "corrupt"
        return {"used": False, "meta": meta}
    if raw_leads is not None and not isinstance(raw_leads, list):
        meta["fallback_reason"] = "corrupt"
        return {"used": False, "meta": meta}

    thresholds = _normalize_thresholds(payload.get("thresholds"))
    meta["thresholds"] = thresholds
    quality_raw = win_data.get("quality")
    if not isinstance(quality_raw, Mapping):
        quality_raw = payload.get("quality")
    quality_block = _parse_quality_block(quality_raw, window=window)

    canary_block = win_data.get("canary") if isinstance(win_data.get("canary"), Mapping) else {}
    canary_arms_by_model: dict[str, Mapping[str, Any]] = {}
    for arm in canary_block.get("arms") or ():
        if isinstance(arm, Mapping):
            arm_model = str(arm.get("served_model") or arm.get("model") or "").strip()
            if arm_model:
                canary_arms_by_model[arm_model] = arm

    worker_dicts = [r for r in (raw_workers or []) if isinstance(r, Mapping)]
    repo_worker_dicts: list[tuple[str, Mapping[str, Any]]] = []
    if isinstance(raw_workers_by_repo, Mapping):
        for repo_key, r_list in raw_workers_by_repo.items():
            if not isinstance(r_list, list):
                continue
            for item in r_list:
                if isinstance(item, Mapping):
                    repo_name = str(item.get("repo") or repo_key or "unknown").strip() or "unknown"
                    repo_worker_dicts.append((repo_name, item))

    workers_have_repo = any(str(r.get("repo") or "").strip() for r in worker_dicts)
    if not repo_worker_dicts and workers_have_repo:
        for item in worker_dicts:
            repo_name = str(item.get("repo") or "unknown").strip() or "unknown"
            repo_worker_dicts.append((repo_name, item))

    workers_by_repo: list[dict[str, Any]] = []
    by_model_repo_rows: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for repo_name, raw_item in repo_worker_dicts:
        mapped = _map_summary_worker_row(raw_item, thresholds=thresholds, repo=repo_name)
        if not mapped["model"]:
            continue
        workers_by_repo.append(mapped)
        by_model_repo_rows[mapped["model"]].append(mapped)
    workers_by_repo.sort(key=lambda r: (r["repo"], -r["beads"], r["model"]))

    grouped_raw: dict[str, list[Mapping[str, Any]]] = defaultdict(list)
    if worker_dicts:
        for item in worker_dicts:
            m = str(item.get("served_model") or item.get("model") or "").strip()
            if m:
                grouped_raw[m].append(item)
    else:
        for _, item in repo_worker_dicts:
            m = str(item.get("served_model") or item.get("model") or "").strip()
            if m:
                grouped_raw[m].append(item)

    workers: list[dict[str, Any]] = []
    sum_fpc = 0
    sum_sub_merged = 0
    sum_sub_fpc = 0
    for model, raw_items in grouped_raw.items():
        repo_rows = sorted(by_model_repo_rows.get(model, []), key=lambda r: (-r["beads"], r["repo"]))
        worker_row, m_fpc, m_sub_merged, m_sub_fpc = _rollup_summary_worker_model(
            model,
            raw_items,
            canary_arm=canary_arms_by_model.get(model),
            thresholds=thresholds,
            by_repo=repo_rows,
        )
        workers.append(worker_row)
        sum_fpc += m_fpc
        sum_sub_merged += m_sub_merged
        sum_sub_fpc += m_sub_fpc
    workers.sort(key=lambda r: (-r["beads"], -(r["first_pass_pct"] or 0.0), r["model"]))
    _apply_quality_worker_churn(workers, quality_block)

    window_beads = _to_int(win_data.get("beads"), sum(w["beads"] for w in workers))
    window_merged = _to_int(win_data.get("merged"), sum(w["merged"] for w in workers))
    window_fpc = _to_int(win_data.get("first_pass_clean"), sum_fpc)
    if projection:
        # v2: pending/unknown first-pass outcomes are excluded from the denominator.
        fpc_pending = sum(int(w.get("first_pass_pending") or 0) for w in workers)
    else:
        fpc_pending = 0
    total_rows = _to_int(payload.get("ledger_rows"), window_beads)

    meta["used"] = True
    meta["fallback_reason"] = None
    raw_lead_records = [r for r in (raw_leads or []) if isinstance(r, Mapping)]
    unfinalized_outcomes = _opt_int(win_data.get("unfinalized_outcomes")) or 0
    merged_finalized = win_data.get("merged_finalized")
    lead_attr_flag = win_data.get("lead_attribution_ambiguous")
    if lead_attr_flag is None:
        lead_attr_flag = payload.get("lead_attribution_ambiguous")
    dominant_85_present = any(_to_int(r.get("dominant_85_beads"), 0) > 0 for r in (raw_workers or []) if isinstance(r, Mapping))
    lead_attr_ambiguous = bool(lead_attr_flag) or any(
        str(r.get("attribution_mode") or "").strip().lower() not in ("", "clean", "clean_100")
        for r in raw_lead_records
    ) or dominant_85_present
    hours_block_raw = _first_present(
        win_data.get("hours"),
        payload.get("hours"),
        win_data.get("worker_hours_coverage"),
        payload.get("worker_hours_coverage"),
        win_data.get("hours_coverage"),
        payload.get("hours_coverage"),
    )
    if hours_block_raw is None:
        throughput_raw = win_data.get("throughput")
        if isinstance(throughput_raw, Mapping):
            hours_block_raw = _normalize_throughput_hours_block(
                throughput_raw.get("overall"),
                total=window_beads,
            )
    acceptance_block_raw = _first_present(
        win_data.get("acceptance"),
        payload.get("acceptance"),
        win_data.get("accepted_outcomes_coverage"),
        payload.get("accepted_outcomes_coverage"),
        win_data.get("acceptance_coverage"),
        payload.get("acceptance_coverage"),
    )
    pricing_block_raw = _first_pricing_cost_block(
        win_data.get("pricing"),
        payload.get("pricing"),
        win_data.get("price"),
        payload.get("price"),
    )
    cost_coverage_raw = _first_present(win_data.get("cost_coverage"), payload.get("cost_coverage"))
    if not isinstance(cost_coverage_raw, Mapping):
        cost_coverage_raw = None
    lead_attribution_raw = _first_present(win_data.get("lead_attribution"), payload.get("lead_attribution"))
    coverage_status_raw = _first_present(win_data.get("coverage_status"), payload.get("coverage_status"))
    worker_hours_scalar_raw = _first_present(win_data.get("worker_hours"), payload.get("worker_hours"))
    if isinstance(worker_hours_scalar_raw, Mapping):
        if hours_block_raw is None:
            hours_block_raw = worker_hours_scalar_raw
        worker_hours_scalar_raw = None
    accepted_outcomes_scalar_raw = _first_present(win_data.get("accepted_outcomes"), payload.get("accepted_outcomes"))
    if isinstance(accepted_outcomes_scalar_raw, Mapping):
        if acceptance_block_raw is None:
            acceptance_block_raw = accepted_outcomes_scalar_raw
        accepted_outcomes_scalar_raw = None
    return {
        "used": True,
        "meta": meta,
        "configured": True,
        "projection": projection,
        "row_count": window_beads,
        "total_rows": total_rows,
        "window_beads": window_beads,
        "window_merged": window_merged,
        "window_fpc": window_fpc,
        "window_fpc_pending": fpc_pending,
        "window_unfinalized": bool(unfinalized_outcomes > 0 or merged_finalized is False),
        "lead_attribution_ambiguous": lead_attr_ambiguous,
        "worker_hours": _coverage_number(worker_hours_scalar_raw),
        "policy_source": policy_source,
        "substantial_merged": sum_sub_merged,
        "substantial_fpc": sum_sub_fpc,
        "workers": workers,
        "workers_by_repo": workers_by_repo,
        "summary_leads": raw_lead_records,
        "projection_sections": _parse_projection_sections(payload, window=window, window_data=win_data),
        "coverage_inputs": {
            "coverage_status": coverage_status_raw,
            "quality_raw": quality_raw,
            "quality_block": quality_block,
            "hours": hours_block_raw,
            "acceptance": acceptance_block_raw,
            "pricing": pricing_block_raw,
            "cost_coverage": cost_coverage_raw,
            "lead_attribution": lead_attribution_raw,
            "worker_hours_scalar": _coverage_number(worker_hours_scalar_raw),
            "worker_hours_scalar_present": worker_hours_scalar_raw is not None,
            "accepted_outcomes_scalar": _coverage_nonneg_int(accepted_outcomes_scalar_raw),
            "accepted_outcomes_scalar_present": accepted_outcomes_scalar_raw is not None,
            "window_merged": window_merged,
            "window_merged_source": "summary",
            "window_beads": window_beads,
            "total_rows": total_rows,
            "unfinalized": bool(unfinalized_outcomes > 0 or merged_finalized is False),
            "lead_attribution_ambiguous": lead_attr_ambiguous,
            "lead_attribution_evidence": bool(raw_lead_records)
            or (lead_attr_flag is not None)
            or dominant_85_present
            or any(
                isinstance(r, Mapping)
                and any(
                    r.get(k) is not None
                    for k in ("clean_beads", "clean_100_beads", "dominant_beads", "dominant_85_beads")
                )
                for r in (raw_workers or [])
            ),
        },
    }


def _collect_ledger(
    ledger_path: Path,
    *,
    cutoff_utc: datetime,
    now_utc: datetime,
) -> dict[str, Any]:
    configured = ledger_path.is_file()
    if not configured:
        return {
            "configured": False,
            "row_count": 0,
            "total_rows": 0,
            "rows": [],
            "workers": [],
            "workers_by_repo": [],
        }

    deduped: dict[str, dict[str, Any]] = {}
    anon_idx = 0
    total_rows = 0
    for raw in _iter_jsonl_lines(ledger_path):
        total_rows += 1
        norm = _normalize_ledger_row(raw)
        if norm is None:
            continue
        key = norm["bead_id"] or f"__row_{anon_idx}"
        anon_idx += 1
        deduped[key] = norm

    in_window: list[dict[str, Any]] = []
    for norm in deduped.values():
        ts_dt = norm["ts_dt"]
        if ts_dt is None:
            continue
        if ts_dt < cutoff_utc or ts_dt > now_utc + timedelta(minutes=5):
            continue
        in_window.append(norm)

    by_model: dict[str, list[dict[str, Any]]] = defaultdict(list)
    by_repo_model: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for item in in_window:
        model = item["served_model"]
        if not model:
            continue
        by_model[model].append(item)
        by_repo_model[(item["repo"], model)].append(item)

    workers: list[dict[str, Any]] = []
    for model, items in by_model.items():
        row = _aggregate_worker_cohort(model, items)
        repo_rows = [
            _aggregate_worker_cohort(model, r_items, repo=repo)
            for (repo, m), r_items in sorted(by_repo_model.items())
            if m == model
        ]
        repo_rows.sort(key=lambda r: (-r["beads"], r["repo"]))
        row["by_repo"] = repo_rows
        workers.append(row)

    workers.sort(key=lambda r: (-r["beads"], -(r["first_pass_pct"] or 0.0), r["model"]))

    workers_by_repo = [
        _aggregate_worker_cohort(model, items, repo=repo)
        for (repo, model), items in by_repo_model.items()
    ]
    workers_by_repo.sort(key=lambda r: (r["repo"], -r["beads"], r["model"]))

    return {
        "configured": True,
        "row_count": len(in_window),
        "total_rows": total_rows,
        "rows": in_window,
        "workers": workers,
        "workers_by_repo": workers_by_repo,
    }


def _match_lead_ledger_rows(
    provider: str,
    model: str,
    lead_rows_by_key: Mapping[str, list[dict[str, Any]]],
) -> list[dict[str, Any]]:
    candidates = [
        f"{provider}/{model}".lower(),
        model.lower(),
    ]
    matched: list[dict[str, Any]] = []
    seen_ids: set[int] = set()
    for key in candidates:
        for item in lead_rows_by_key.get(key, ()):
            if id(item) not in seen_ids:
                seen_ids.add(id(item))
                matched.append(item)
    return matched


def _build_leads_scorecard(
    telemetry_by_role: Sequence[Mapping[str, Any]],
    ledger_rows: Sequence[Mapping[str, Any]],
    bucket_grid: Sequence[str],
) -> list[dict[str, Any]]:
    lead_tel = [dict(row) for row in telemetry_by_role if row.get("role") == "lead"]

    lead_ledger_map: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for item in ledger_rows:
        lm = str(item.get("lead_model") or "").strip()
        if lm:
            lead_ledger_map[lm.lower()].append(dict(item))

    matched_ledger_keys: set[str] = set()
    leads: list[dict[str, Any]] = []
    for row in lead_tel:
        provider = str(row["provider"])
        model = str(row["model"])
        matched_rows = _match_lead_ledger_rows(provider, model, lead_ledger_map)
        if matched_rows:
            matched_ledger_keys.add(f"{provider}/{model}".lower())
            matched_ledger_keys.add(model.lower())
        overseen_beads = len(matched_rows)
        overseen_merged = [r for r in matched_rows if r.get("merged")]
        fpc_n = sum(1 for r in overseen_merged if r.get("first_pass_clean"))
        tax_src = overseen_merged if overseen_merged else matched_rows
        tax_vals = [v for v in (_to_float(r.get("rework_tax")) for r in tax_src) if v is not None]
        overseen_tax = round(sum(tax_vals) / len(tax_vals), 2) if tax_vals else None
        leads.append({
            **row,
            "overseen_beads": overseen_beads,
            "overseen_merged": len(overseen_merged),
            "overseen_first_pass_pct": (
                round((fpc_n / len(overseen_merged)) * 100.0, 1) if overseen_merged else None
            ),
            "overseen_rework_tax_avg": overseen_tax,
        })

    # Include any lead_model rows present in the ledger that had zero routing telemetry.
    empty_series = [
        {"bucket": b, "calls": 0, "ttft_p50_ms": None, "decode_tps_p50": None, "error_rate": 0.0}
        for b in bucket_grid
    ]
    for lm_key, items in sorted(lead_ledger_map.items()):
        if lm_key in matched_ledger_keys:
            continue
        raw_name = str(items[0].get("lead_model") or lm_key)
        if "/" in raw_name:
            prov, mod = raw_name.split("/", 1)
        else:
            prov, mod = "ledger", raw_name
        overseen_merged = [r for r in items if r.get("merged")]
        fpc_n = sum(1 for r in overseen_merged if r.get("first_pass_clean"))
        tax_src = overseen_merged if overseen_merged else items
        tax_vals = [v for v in (_to_float(r.get("rework_tax")) for r in tax_src) if v is not None]
        leads.append({
            "provider": prov,
            "model": mod,
            "role": "lead",
            "roles": ["lead"],
            "calls": 0,
            "errors": 0,
            "error_rate": 0.0,
            "sessions": 0,
            "ttft_p50_ms": None,
            "ttft_p90_ms": None,
            "decode_tps_p50": None,
            "decode_tps_mean": None,
            "cache_hit_pct": None,
            "input_tokens": 0,
            "output_tokens": 0,
            "cached_tokens": 0,
            "cost_usd": 0.0,
            "avg_tokens_per_turn": 0.0,
            "series": empty_series,
            "overseen_beads": len(items),
            "overseen_merged": len(overseen_merged),
            "overseen_first_pass_pct": (
                round((fpc_n / len(overseen_merged)) * 100.0, 1) if overseen_merged else None
            ),
            "overseen_rework_tax_avg": (
                round(sum(tax_vals) / len(tax_vals), 2)
                if tax_vals
                else None
            ),
        })

    leads.sort(key=lambda x: (-x["calls"], -x["overseen_beads"], x["provider"], x["model"]))
    return leads


_LEAD_QUALITY_FLOAT_KEYS = (
    "churn_7d_pct",
    "churn_7d_fix_pct",
    "lead_defect_escape_rate",
    "ic_drift_call_ratio",
    "founder_steering_per_10_beads",
    "lead_hold_rate",
    "companion_hold_rate",
)
_LEAD_QUALITY_INT_KEYS = (
    "churn_7d_finalized_rows",
    "total_lead_calls",
    "lead_hold_catches_total",
    "companion_hold_catches_total",
    "lead_review_verdicts_total",
    "companion_review_verdicts_total",
    "escaped_beads",
    "total_defect_beads",
    "merged_beads",
    "steered_beads",
    "founder_steering_count",
    "founder_kickoff_count",
)
_LEAD_QUALITY_BOOL_KEYS = (
    "founder_steering_unknown_merged",
    "post_merge_escape_unknown",
)


def _merge_summary_lead_records(records: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """Combine one or more producer `summary.json` lead dicts for a single lead model."""
    if not records:
        out_empty: dict[str, Any] = {
            "overseen_beads": 0,
            "overseen_merged": 0,
            "overseen_first_pass_pct": None,
            "overseen_rework_tax_avg": None,
        }
        for key in _LEAD_QUALITY_FLOAT_KEYS:
            out_empty[key] = None
        for key in _LEAD_QUALITY_INT_KEYS:
            out_empty[key] = None
        for key in _LEAD_QUALITY_BOOL_KEYS:
            out_empty[key] = None
        return out_empty

    if len(records) == 1:
        rec = records[0]
        overseen_beads = _to_int(rec.get("overseen_beads"), 0)
        overseen_merged = _to_int(rec.get("overseen_merged"), 0)
        fpc_pct = _to_float(rec.get("overseen_first_pass_pct"))
        if fpc_pct is None and overseen_merged > 0 and rec.get("overseen_first_pass_count") is not None:
            fpc_pct = round((_to_int(rec.get("overseen_first_pass_count"), 0) / overseen_merged) * 100.0, 1)
        out: dict[str, Any] = {
            "overseen_beads": overseen_beads,
            "overseen_merged": overseen_merged,
            "overseen_first_pass_pct": fpc_pct,
            "overseen_rework_tax_avg": _to_float(rec.get("overseen_rework_tax_avg")),
        }
        for extra_key in (
            "founder_gate_count",
            "founder_gate_rate",
            "stall_alert_count",
            "stall_alert_rate",
            "unnecessary_gate_or_override_count",
            "unnecessary_gate_or_override_rate",
        ):
            if extra_key in rec:
                out[extra_key] = rec[extra_key]
        for key in _LEAD_QUALITY_FLOAT_KEYS:
            out[key] = _opt_float(rec.get(key))
        for key in _LEAD_QUALITY_INT_KEYS:
            out[key] = _opt_int(rec.get(key))
        for key in _LEAD_QUALITY_BOOL_KEYS:
            out[key] = _opt_bool(rec.get(key))
        return out

    overseen_beads = sum(_to_int(r.get("overseen_beads"), 0) for r in records)
    overseen_merged = sum(_to_int(r.get("overseen_merged"), 0) for r in records)
    fpc_count = sum(_to_int(r.get("overseen_first_pass_count"), 0) for r in records)
    saw_fpc_count = any(r.get("overseen_first_pass_count") is not None for r in records)
    if overseen_merged > 0 and saw_fpc_count:
        fpc_pct = round((fpc_count / overseen_merged) * 100.0, 2)
    else:
        fpc_pairs = [
            (float(r["overseen_first_pass_pct"]), float(max(1, _to_int(r.get("overseen_merged"), 0))))
            for r in records
            if _to_float(r.get("overseen_first_pass_pct")) is not None
        ]
        fpc_pct = _weighted_avg(fpc_pairs, digits=2)

    rw_pairs = [
        (float(r["overseen_rework_tax_avg"]), float(max(1, _to_int(r.get("overseen_merged"), 0))))
        for r in records
        if _to_float(r.get("overseen_rework_tax_avg")) is not None
    ]
    out = {
        "overseen_beads": overseen_beads,
        "overseen_merged": overseen_merged,
        "overseen_first_pass_pct": fpc_pct,
        "overseen_rework_tax_avg": _weighted_avg(rw_pairs, digits=2),
    }
    if overseen_beads > 0:
        for count_key, rate_key in (
            ("founder_gate_count", "founder_gate_rate"),
            ("stall_alert_count", "stall_alert_rate"),
            ("unnecessary_gate_or_override_count", "unnecessary_gate_or_override_rate"),
        ):
            if any(count_key in r for r in records):
                total_c = sum(_to_int(r.get(count_key), 0) for r in records)
                out[count_key] = total_c
                out[rate_key] = round(total_c / overseen_beads, 4)

    for key in _LEAD_QUALITY_INT_KEYS:
        int_vals = [_opt_int(r.get(key)) for r in records]
        if any(v is not None for v in int_vals):
            out[key] = sum(v for v in int_vals if v is not None)
        else:
            out[key] = None

    def _weighted_quality(key: str, weight_keys: tuple[str, ...], digits: int) -> float | None:
        pairs: list[tuple[float, float]] = []
        for rec in records:
            val = _opt_float(rec.get(key))
            if val is None:
                continue
            weight = 1.0
            for wk in weight_keys:
                raw_w = _opt_float(rec.get(wk))
                if raw_w is not None and raw_w > 0:
                    weight = raw_w
                    break
            pairs.append((val, weight))
        return _weighted_avg(pairs, digits=digits)

    out["churn_7d_pct"] = _weighted_quality(
        "churn_7d_pct", ("churn_7d_finalized_rows", "merged_beads", "overseen_merged"), 2
    )
    out["churn_7d_fix_pct"] = _weighted_quality(
        "churn_7d_fix_pct", ("churn_7d_finalized_rows", "merged_beads", "overseen_merged"), 2
    )
    out["lead_defect_escape_rate"] = _weighted_quality(
        "lead_defect_escape_rate", ("total_defect_beads", "overseen_merged"), 4
    )
    out["ic_drift_call_ratio"] = _weighted_quality(
        "ic_drift_call_ratio", ("total_lead_calls", "overseen_beads"), 4
    )
    out["founder_steering_per_10_beads"] = _weighted_quality(
        "founder_steering_per_10_beads", ("merged_beads", "overseen_merged"), 2
    )
    out["lead_hold_rate"] = _weighted_quality(
        "lead_hold_rate", ("lead_review_verdicts_total", "overseen_beads"), 4
    )
    out["companion_hold_rate"] = _weighted_quality(
        "companion_hold_rate", ("companion_review_verdicts_total", "overseen_beads"), 4
    )
    for key in _LEAD_QUALITY_BOOL_KEYS:
        vals = [_opt_bool(r.get(key)) for r in records]
        if any(v is True for v in vals):
            out[key] = True
        elif all(v is False for v in vals):
            out[key] = False
        else:
            out[key] = None
    return out


def _build_leads_scorecard_from_summary(
    telemetry_by_role: Sequence[Mapping[str, Any]],
    summary_leads: Sequence[Mapping[str, Any]],
    bucket_grid: Sequence[str],
) -> list[dict[str, Any]]:
    """Join producer `summary.json` lead scorecards onto live Magpie `role=lead` telemetry."""
    lead_tel = [dict(row) for row in telemetry_by_role if row.get("role") == "lead"]

    lead_map: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for item in summary_leads:
        lm = str(item.get("lead_model") or "").strip()
        if lm:
            lead_map[lm.lower()].append(dict(item))

    matched_keys: set[str] = set()
    leads: list[dict[str, Any]] = []
    for row in lead_tel:
        provider = str(row["provider"])
        model = str(row["model"])
        matched = _match_lead_ledger_rows(provider, model, lead_map)
        if matched:
            matched_keys.add(f"{provider}/{model}".lower())
            matched_keys.add(model.lower())
        merged_metrics = _merge_summary_lead_records(matched)
        leads.append({**row, **merged_metrics})

    empty_series = [
        {"bucket": b, "calls": 0, "ttft_p50_ms": None, "decode_tps_p50": None, "error_rate": 0.0}
        for b in bucket_grid
    ]
    for lm_key, items in sorted(lead_map.items()):
        if lm_key in matched_keys:
            continue
        raw_name = str(items[0].get("lead_model") or lm_key)
        if "/" in raw_name:
            prov, mod = raw_name.split("/", 1)
        else:
            prov, mod = "ledger", raw_name
        merged_metrics = _merge_summary_lead_records(items)
        leads.append({
            "provider": prov,
            "model": mod,
            "role": "lead",
            "roles": ["lead"],
            "calls": 0,
            "errors": 0,
            "error_rate": 0.0,
            "sessions": 0,
            "ttft_p50_ms": None,
            "ttft_p90_ms": None,
            "decode_tps_p50": None,
            "decode_tps_mean": None,
            "cache_hit_pct": None,
            "input_tokens": 0,
            "output_tokens": 0,
            "cached_tokens": 0,
            "cost_usd": 0.0,
            "avg_tokens_per_turn": 0.0,
            "series": empty_series,
            **merged_metrics,
        })

    leads.sort(key=lambda x: (-x["calls"], -x["overseen_beads"], x["provider"], x["model"]))
    return leads


def _compute_summary(
    *,
    workers: Sequence[Mapping[str, Any]],
    leads: Sequence[Mapping[str, Any]],
    routing_data: Mapping[str, Any],
    ledger_rows: Sequence[Mapping[str, Any]] | None = None,
    summary_counts: Mapping[str, int] | None = None,
    fpc_pending: int = 0,
) -> dict[str, Any]:
    """Fleet summary. Pending/unknown first-pass outcomes leave the denominator, never count as failures."""
    overall = routing_data["overall"]
    by_role = routing_data["by_role"]

    active_models = len(overall) if overall else len({w["model"] for w in workers} | {l["model"] for l in leads})
    worker_models = len({(r["provider"], r["model"]) for r in by_role if r["role"] == "worker"}) or len(workers)
    lead_models = len(leads)

    if summary_counts is not None:
        total_beads = int(summary_counts["total_beads"])
        merged_beads = int(summary_counts["merged_beads"])
        fpc_n = int(summary_counts["fpc_n"])
        sub_merged_n = int(summary_counts["sub_merged_n"])
        sub_fpc_n = int(summary_counts["sub_fpc_n"])
    else:
        fpc_pending = 0
        rows = list(ledger_rows or ())
        merged_rows = [r for r in rows if r["merged"]]
        total_beads = len(rows)
        merged_beads = len(merged_rows)
        known_fpc_rows = [r for r in merged_rows if r["first_pass_clean"] is not None]
        fpc_n = sum(1 for r in known_fpc_rows if r["first_pass_clean"])
        fpc_pending = len(merged_rows) - len(known_fpc_rows)
        sub_rows = [r for r in merged_rows if r["is_substantial"]]
        sub_known = [r for r in sub_rows if r["first_pass_clean"] is not None]
        sub_merged_n = len(sub_known)
        sub_fpc_n = sum(1 for r in sub_known if r["first_pass_clean"])
    fpc_denom = merged_beads - int(fpc_pending)

    verdicts = [w["canary_verdict"] for w in workers]
    if "FAIL" in verdicts:
        canary_status = "FAIL"
    elif "WARN" in verdicts:
        canary_status = "WARN"
    elif "PASS" in verdicts:
        canary_status = "PASS"
    else:
        canary_status = "NONE"

    med_ttft = routing_data["median_ttft_ms"]
    if med_ttft is None:
        w_ttfts = sorted(float(w["ttft_p50_ms"]) for w in workers if w.get("ttft_p50_ms") is not None)
        med_ttft = _percentile(w_ttfts, 0.5)

    med_tps = routing_data["median_decode_tps"]
    if med_tps is None:
        w_tps = sorted(float(w["decode_tps"]) for w in workers if w.get("decode_tps") is not None)
        med_tps = _percentile(w_tps, 0.5)

    total_calls = int(routing_data["total_calls"])
    total_errors = int(routing_data["total_errors"])
    return {
        "active_models": active_models,
        "worker_models": worker_models,
        "lead_models": lead_models,
        "total_calls": total_calls,
        "total_errors": total_errors,
        "error_rate": round(total_errors / total_calls, 4) if total_calls > 0 else 0.0,
        "total_beads": total_beads,
        "merged_beads": merged_beads,
        "worker_first_pass_pct": round((fpc_n / fpc_denom) * 100.0, 1) if fpc_denom > 0 else None,
        "first_pass_pending": int(fpc_pending),
        "substantial_first_pass_pct": round((sub_fpc_n / sub_merged_n) * 100.0, 1) if sub_merged_n > 0 else None,
        "median_ttft_ms": med_ttft,
        "median_decode_tps": med_tps,
        "canary_status": canary_status,
        "total_cost_usd": routing_data["total_cost_usd"],
    }


def _resolve_policy_metadata(
    cfg: BoardConfig,
    summary_policy: Mapping[str, Any] | None,
) -> dict[str, Any]:
    """Effective policy provenance from existing evals config/summary metadata; unknown stays null."""
    src = summary_policy if isinstance(summary_policy, Mapping) else {}
    summary_rev = _clean_str(src.get("source_revision"))
    summary_arm = _clean_str(src.get("experimental_arm"))
    cfg_rev = str(getattr(cfg, "evals_policy_source_revision", "") or "").strip()
    cfg_arm = str(getattr(cfg, "evals_experimental_arm", "") or "").strip()
    rev = summary_rev or cfg_rev or None
    arm = summary_arm or cfg_arm or None
    if summary_rev or summary_arm:
        source = "summary"
    elif cfg_rev or cfg_arm:
        source = "config"
    else:
        source = "unknown"
    return {
        "source_revision": rev,
        "experimental_arm": arm,
        "source": source,
        "available": bool(rev or arm),
    }


def _build_quality_dimension(
    *,
    window: str,
    coverage_inputs: Mapping[str, Any],
    candidate_total: int,
    summary_unsupported_schema: bool,
) -> dict[str, Any]:
    total = max(0, int(candidate_total))
    unknown_cov = _make_coverage(None, total_fallback=total)
    block = _producer_coverage_dimension(coverage_inputs, "quality")
    if not isinstance(block, Mapping):
        if summary_unsupported_schema:
            return _make_coverage_dimension(
                status="stale_schema",
                reason="unsupported_schema",
                window=window,
                source="summary",
                coverage=unknown_cov,
                detail="summary.json schema is not supported; quality evidence was not applied.",
            )
        return _make_coverage_dimension(
            status="unknown",
            reason="quality_evidence_unknown",
            window=window,
            source=None,
            coverage=unknown_cov,
            detail="No quality evidence block was provided for this window.",
        )
    schema = _clean_str(block.get("schema")) or None
    if schema is not None and schema not in QUALITY_SCHEMA_VERSIONS:
        return _make_coverage_dimension(
            status="stale_schema",
            reason="unsupported_schema",
            window=window,
            source=_clean_str(block.get("source")) or "summary",
            coverage=_make_coverage(_block_coverage_counts(block, total_fallback=total), total_fallback=total),
            detail=f"Quality schema '{schema}' is not supported; quality metrics were not applied.",
        )
    explicit_status = _normalize_coverage_status(block.get("status"))
    explicit_reason = _clean_str(block.get("reason")) or None
    if explicit_status == "stale_schema":
        return _make_coverage_dimension(
            status="stale_schema",
            reason=explicit_reason or "unsupported_schema",
            window=window,
            source=_clean_str(block.get("source")) or "summary",
            coverage=_make_coverage(_block_coverage_counts(block, total_fallback=total), total_fallback=total),
            detail=_block_detail(block, "Quality evidence uses an unsupported schema; quality metrics were not applied."),
        )
    counts = _block_coverage_counts(block, total_fallback=total)
    verified_zero = explicit_status == "verified_zero" or bool(isinstance(counts, Mapping) and counts.get("verified_zero"))
    fleet_raw = block.get("fleet")
    has_metrics = bool(
        (isinstance(fleet_raw, Mapping) and any(v is not None for v in fleet_raw.values()))
        or any(isinstance(block.get(k), Mapping) and block.get(k) for k in ("by_repo", "by_lead", "by_lead_model", "by_worker_model"))
        or block.get("value") is not None
    )
    if verified_zero:
        status = "verified_zero"
    elif explicit_status in ("unknown", "missing", "partial", "proxy", "ambiguous", "invalid"):
        status = explicit_status
    elif isinstance(counts, Mapping) and counts.get("total") is not None:
        k = int(counts.get("known") or 0)
        p = int(counts.get("partial") or 0)
        u = int(counts.get("unknown") or 0)
        t = int(counts.get("total") or 0)
        if t > 0 and u >= t:
            status = "unknown"
        elif p > 0 or (k < t and (k > 0 or u > 0)):
            status = "partial" if (k > 0 or p > 0) else "unknown"
        elif k >= t and t > 0:
            status = "known"
        else:
            status = "unknown"
    elif explicit_status == "known":
        status = "known"
    elif has_metrics:
        status = "known"
    else:
        status = "unknown"
    partial_flag = bool(isinstance(counts, Mapping) and counts.get("partial_flag"))
    if partial_flag and status == "known":
        status = "partial"
    if counts is None and status == "known":
        coverage = _make_coverage({"known": total, "partial": 0, "unknown": 0, "total": total})
    else:
        coverage = _make_coverage(counts, total_fallback=total, verified_zero=status == "verified_zero")
    reason_map = {
        "known": "quality_evidence_known",
        "partial": "quality_evidence_partial",
        "unknown": "quality_evidence_unknown",
        "verified_zero": "quality_verified_zero",
        "proxy": "quality_proxy",
        "ambiguous": "quality_ambiguous",
        "invalid": "invalid_quality",
        "missing": "quality_evidence_missing",
    }
    reason = explicit_reason or reason_map.get(status, "quality_evidence_unknown")
    value = block.get("value") if block.get("value") is not None else (fleet_raw if isinstance(fleet_raw, Mapping) else None)
    if status in ("unknown", "stale_schema", "invalid", "missing"):
        value = None
    proxy = status == "proxy"
    return _make_coverage_dimension(
        status=status,
        reason=reason,
        window=_clean_str(block.get("window")) or window,
        source=_clean_str(block.get("source")) or ("summary" if coverage_inputs.get("quality_block") is not None else None),
        coverage=coverage,
        value=value,
        proxy_value=block.get("proxy_value") if proxy else None,
        proxy=proxy,
        verified=status in ("known", "verified_zero"),
        detail=_block_detail(block, f"Quality evidence coverage is {coverage['label']} for window {window}."),
    )


def _build_worker_hours_dimension(
    *,
    window: str,
    coverage_inputs: Mapping[str, Any],
    candidate_total: int,
    summary_unsupported_schema: bool,
) -> dict[str, Any]:
    total = max(0, int(candidate_total))
    unknown_cov = _make_coverage(None, total_fallback=total)
    block = _producer_coverage_dimension(coverage_inputs, "worker_hours")
    window_hours = _window_hours_for(window)
    pairing_hours = _coverage_number(coverage_inputs.get("pairing_worker_hours"))
    pairing_sessions = _coverage_nonneg_int(coverage_inputs.get("pairing_worker_sessions"))
    ledger_hours = _coverage_number(coverage_inputs.get("ledger_merge_hours"))
    scalar_present = bool(coverage_inputs.get("worker_hours_scalar_present"))
    scalar_value = _coverage_number(coverage_inputs.get("worker_hours_scalar"))
    if isinstance(block, Mapping):
        schema = _clean_str(block.get("schema") or block.get("schema_version")) or None
        if schema is not None and schema not in HOURS_SCHEMA_VERSIONS:
            return _make_coverage_dimension(
                status="stale_schema",
                reason="unsupported_schema",
                window=window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=_make_coverage(_block_coverage_counts(block, total_fallback=total), total_fallback=total),
                detail=f"Worker-hours schema '{schema}' is not supported; hours were not applied.",
            )
        explicit_status = _normalize_coverage_status(block.get("status"))
        explicit_reason = _clean_str(block.get("reason")) or None
        if explicit_status == "stale_schema":
            return _make_coverage_dimension(
                status="stale_schema",
                reason=explicit_reason or "unsupported_schema",
                window=window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=_make_coverage(_block_coverage_counts(block, total_fallback=total), total_fallback=total),
                detail=_block_detail(block, "Worker-hours evidence uses an unsupported schema; hours were not applied."),
            )
        counts = _block_coverage_counts(block, total_fallback=total)
        raw_value = _block_value(block, ("value", "worker_hours", "hours", "duration_hours", "total_hours"))
        value_num = _coverage_number(raw_value)
        sessions = (
            _coverage_nonneg_int(_block_value(block, ("sessions", "session_count", "worker_sessions")))
            or pairing_sessions
            or (total if total > 0 else 1)
        )
        verified_zero = (
            explicit_status == "verified_zero"
            or bool(isinstance(counts, Mapping) and counts.get("verified_zero"))
            or (
                explicit_status == "known"
                and value_num == 0
                and isinstance(counts, Mapping)
                and int(counts.get("total") or 0) > 0
                and int(counts.get("known") or 0) >= int(counts.get("total") or 0)
            )
        )
        coverage_base = _make_coverage(counts, total_fallback=total, verified_zero=verified_zero)
        if explicit_status in ("invalid", "ambiguous"):
            return _make_coverage_dimension(
                status=explicit_status,
                reason=explicit_reason or ("implausible_worker_hours" if explicit_status == "invalid" else "worker_hours_ambiguous"),
                window=_clean_str(block.get("window")) or window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                verified=False,
                detail=_block_detail(block, "Worker-hours evidence is not usable for verified metrics."),
            )
        if explicit_status == "proxy" or block.get("proxy") is True:
            proxy_value = value_num
            if proxy_value is None:
                proxy_value = _coverage_number(block.get("proxy_value"))
            if proxy_value is not None and (
                not math.isfinite(proxy_value) or proxy_value <= 0 or proxy_value > window_hours * max(sessions, 1)
            ):
                return _make_coverage_dimension(
                    status="invalid",
                    reason="implausible_worker_hours",
                    window=window,
                    source=_clean_str(block.get("source")) or "summary",
                    coverage=coverage_base,
                    value=None,
                    detail="Worker-hours proxy is outside plausible bounds for the window.",
                )
            return _make_coverage_dimension(
                status="proxy",
                reason=explicit_reason or "worker_hours_proxy",
                window=_clean_str(block.get("window")) or window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                proxy_value=proxy_value,
                proxy=True,
                verified=False,
                detail=_block_detail(block, "Worker hours come from a proxy, not verified productivity evidence."),
            )
        if verified_zero:
            return _make_coverage_dimension(
                status="verified_zero",
                reason=explicit_reason or "worker_hours_verified_zero",
                window=_clean_str(block.get("window")) or window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=0.0,
                verified=True,
                detail=_block_detail(block, "Producer verified zero worker hours for this window."),
            )
        if value_num is None:
            status = explicit_status if explicit_status in ("unknown", "missing", "partial") else "unknown"
            return _make_coverage_dimension(
                status=status,
                reason=explicit_reason or ("missing_worker_hours" if status in ("unknown", "missing") else "worker_hours_partial"),
                window=_clean_str(block.get("window")) or window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                verified=False,
                detail=_block_detail(block, "Worker hours are unknown for this window."),
            )
        if not math.isfinite(value_num) or value_num < 0:
            return _make_coverage_dimension(
                status="invalid",
                reason="implausible_worker_hours",
                window=window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                detail="Worker hours are non-finite or negative.",
            )
        if value_num == 0:
            return _make_coverage_dimension(
                status="invalid",
                reason="implausible_worker_hours",
                window=window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                detail="Zero worker hours requires explicit verified-zero coverage.",
            )
        if value_num > window_hours * max(sessions, 1):
            return _make_coverage_dimension(
                status="invalid",
                reason="implausible_worker_hours",
                window=window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                detail=f"Worker hours exceed plausible window capacity ({window_hours:g}h x {max(sessions, 1)} session(s)).",
            )
        status = "known"
        if explicit_status == "partial":
            status = "partial"
        elif isinstance(counts, Mapping) and int(counts.get("total") or 0) > 0:
            k = int(counts.get("known") or 0)
            p = int(counts.get("partial") or 0)
            u = int(counts.get("unknown") or 0)
            t = int(counts.get("total") or 0)
            if u >= t:
                return _make_coverage_dimension(
                    status="unknown",
                    reason="contradicted_by_coverage",
                    window=window,
                    source=_clean_str(block.get("source")) or "summary",
                    coverage=coverage_base,
                    value=None,
                    verified=False,
                    detail="Worker-hours coverage says all rows are unknown; producer value was not used.",
                )
            if p > 0 or (k < t and k > 0):
                status = "partial"
            elif k >= t:
                status = "known"
        elif explicit_status in ("unknown", "missing"):
            status = explicit_status
        if status == "known" and counts is None:
            coverage = _make_coverage({"known": total, "partial": 0, "unknown": 0, "total": total})
        else:
            coverage = coverage_base
        return _make_coverage_dimension(
            status=status,
            reason=explicit_reason or ("worker_hours_partial" if status == "partial" else "worker_hours_known"),
            window=_clean_str(block.get("window")) or window,
            source=_clean_str(block.get("source")) or "summary",
            coverage=coverage,
            value=value_num,
            verified=status == "known",
            detail=_block_detail(block, f"Worker-hours coverage is {coverage['label']} for window {window}."),
        )
    if scalar_present or scalar_value is not None:
        sessions = pairing_sessions or (total if total > 0 else 1)
        if scalar_value is None or not math.isfinite(scalar_value) or scalar_value < 0:
            return _make_coverage_dimension(
                status="invalid",
                reason="implausible_worker_hours",
                window=window,
                source="summary",
                coverage=unknown_cov,
                value=None,
                detail="Summary worker hours are non-finite or negative.",
            )
        if scalar_value == 0:
            return _make_coverage_dimension(
                status="invalid",
                reason="implausible_worker_hours",
                window=window,
                source="summary",
                coverage=unknown_cov,
                value=None,
                detail="Zero summary worker hours requires explicit verified-zero coverage.",
            )
        if scalar_value > window_hours * max(sessions, 1):
            return _make_coverage_dimension(
                status="invalid",
                reason="implausible_worker_hours",
                window=window,
                source="summary",
                coverage=unknown_cov,
                value=None,
                detail=f"Summary worker hours exceed plausible window capacity ({window_hours:g}h x {max(sessions, 1)} session(s)).",
            )
        scalar_total = total if total > 0 else 1
        return _make_coverage_dimension(
            status="known",
            reason="summary_worker_hours",
            window=window,
            source="summary",
            coverage=_make_coverage({"known": scalar_total, "partial": 0, "unknown": 0, "total": scalar_total}),
            value=scalar_value,
            verified=True,
            detail=f"Producer summary reports {scalar_value:.4g} worker hours for window {window}.",
        )
    if summary_unsupported_schema:
        return _make_coverage_dimension(
            status="stale_schema",
            reason="unsupported_schema",
            window=window,
            source="summary",
            coverage=unknown_cov,
            value=None,
            detail="summary.json schema is not supported; worker-hours evidence was not applied.",
        )
    for proxy_value, proxy_reason, proxy_source in (
        (pairing_hours, "worker_hours_role_duration_proxy", "summary.pairing"),
        (ledger_hours, "worker_hours_merge_s_proxy", "ledger"),
    ):
        if proxy_value is None:
            continue
        sessions = pairing_sessions or (total if total > 0 else 1)
        if not math.isfinite(proxy_value) or proxy_value <= 0 or proxy_value > window_hours * max(sessions, 1):
            return _make_coverage_dimension(
                status="invalid",
                reason="implausible_worker_hours",
                window=window,
                source=proxy_source,
                coverage=unknown_cov,
                value=None,
                detail="Worker-hours proxy is outside plausible bounds for the window.",
            )
        return _make_coverage_dimension(
            status="proxy",
            reason=proxy_reason,
            window=window,
            source=proxy_source,
            coverage=unknown_cov,
            value=None,
            proxy_value=proxy_value,
            proxy=True,
            verified=False,
            detail="Worker hours come from a duration proxy, not verified productivity evidence.",
        )
    return _make_coverage_dimension(
        status="unknown",
        reason="missing_worker_hours",
        window=window,
        source=None,
        coverage=unknown_cov,
        value=None,
        detail="No worker-hours evidence is available for this window.",
    )


def _build_pricing_dimension(
    *,
    window: str,
    coverage_inputs: Mapping[str, Any],
    routing_total_cost_usd: float | None,
) -> dict[str, Any]:
    block = _producer_coverage_dimension(coverage_inputs, "pricing")
    if _is_pricing_catalog_metadata(block):
        block = None
    cost_cov_raw = coverage_inputs.get("cost_coverage")
    cost_counts = _cost_coverage_counts(cost_cov_raw)
    cost_detail = _cost_coverage_detail(cost_cov_raw)

    def _with_cost_detail(detail: str | None) -> str | None:
        if not detail or not cost_detail:
            return detail
        return f"{detail} {cost_detail}"

    if isinstance(block, Mapping):
        explicit_status = _normalize_coverage_status(block.get("status"))
        explicit_reason = _clean_str(block.get("reason")) or None
        counts = _block_coverage_counts(block, total_fallback=None)
        if counts is None and cost_counts is not None:
            counts = cost_counts
        count_total = _coverage_nonneg_int(counts.get("total")) if isinstance(counts, Mapping) else None
        scalar_total = count_total if count_total and count_total > 0 else 1
        coverage_base = _make_coverage(counts, total_fallback=scalar_total)
        raw_value = _block_value(block, ("value", "total_cost_usd", "cost_usd", "price_usd", "price", "usd", "amount", "total_usd"))
        value_num = _coverage_number(raw_value)
        verified_zero = (
            explicit_status == "verified_zero"
            or bool(isinstance(counts, Mapping) and counts.get("verified_zero"))
            or (
                explicit_status == "known"
                and value_num == 0
                and isinstance(counts, Mapping)
                and int(counts.get("total") or 0) > 0
                and int(counts.get("known") or 0) >= int(counts.get("total") or 0)
            )
        )
        if explicit_status in ("stale_schema", "invalid", "ambiguous"):
            return _make_coverage_dimension(
                status=explicit_status,
                reason=explicit_reason or ("missing_price" if explicit_status == "stale_schema" else "invalid_price"),
                window=_clean_str(block.get("window")) or window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                verified=False,
                detail=_block_detail(block, "Pricing evidence is not usable."),
            )
        if explicit_status == "proxy" or block.get("proxy") is True:
            proxy_value = value_num if value_num is not None else _coverage_number(block.get("proxy_value"))
            return _make_coverage_dimension(
                status="proxy",
                reason=explicit_reason or "pricing_proxy",
                window=_clean_str(block.get("window")) or window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                proxy_value=proxy_value,
                proxy=True,
                verified=False,
                detail=_block_detail(block, "Pricing is a proxy value."),
            )
        if verified_zero:
            return _make_coverage_dimension(
                status="verified_zero",
                reason=explicit_reason or "pricing_verified_zero",
                window=_clean_str(block.get("window")) or window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=_make_coverage(counts, total_fallback=scalar_total, verified_zero=True),
                value=0.0,
                verified=True,
                detail=_block_detail(block, "Producer verified zero price for this window."),
            )
        if value_num is None:
            status = explicit_status if explicit_status in ("unknown", "missing", "partial") else "missing"
            return _make_coverage_dimension(
                status=status,
                reason=explicit_reason or "missing_price",
                window=_clean_str(block.get("window")) or window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                verified=False,
                detail=_block_detail(block, "Price evidence is missing for this window."),
            )
        if not math.isfinite(value_num) or value_num < 0:
            return _make_coverage_dimension(
                status="invalid",
                reason="invalid_price",
                window=window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                detail="Price is non-finite or negative.",
            )
        if value_num == 0:
            return _make_coverage_dimension(
                status="missing",
                reason="missing_price",
                window=window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                verified=False,
                detail="Zero price without explicit verified-zero coverage is treated as missing.",
            )
        status = "known"
        if explicit_status == "partial":
            status = "partial"
        elif isinstance(counts, Mapping) and int(counts.get("total") or 0) > 0:
            k = int(counts.get("known") or 0)
            p = int(counts.get("partial") or 0)
            u = int(counts.get("unknown") or 0)
            t = int(counts.get("total") or 0)
            if u >= t:
                return _make_coverage_dimension(
                    status="unknown",
                    reason="contradicted_by_coverage",
                    window=window,
                    source=_clean_str(block.get("source")) or "summary",
                    coverage=coverage_base,
                    value=None,
                    verified=False,
                    detail="Pricing coverage says all rows are unknown; producer value was not used.",
                )
            if p > 0 or (k < t and k > 0):
                status = "partial"
        if status == "known" and counts is None:
            coverage = _make_coverage({"known": 1, "partial": 0, "unknown": 0, "total": 1})
        else:
            coverage = coverage_base
        return _make_coverage_dimension(
            status=status,
            reason=explicit_reason or ("pricing_partial" if status == "partial" else "pricing_known"),
            window=_clean_str(block.get("window")) or window,
            source=_clean_str(block.get("source")) or "summary",
            coverage=coverage,
            value=value_num,
            verified=status == "known",
            detail=_with_cost_detail(
                _block_detail(block, f"Pricing coverage is {coverage['label']} for window {window}.")
            ),
        )
    if routing_total_cost_usd is not None and math.isfinite(routing_total_cost_usd) and routing_total_cost_usd > 0:
        value = round(float(routing_total_cost_usd), 6)
        if cost_counts is not None:
            k = int(cost_counts.get("known") or 0)
            u = int(cost_counts.get("unknown") or 0)
            t = int(cost_counts.get("total") or 0)
            coverage = _make_coverage(cost_counts, total_fallback=t if t > 0 else 1)
            if t > 0 and k <= 0:
                return _make_coverage_dimension(
                    status="unknown",
                    reason="contradicted_by_coverage",
                    window=window,
                    source="routing",
                    coverage=coverage,
                    value=None,
                    verified=False,
                    detail=_with_cost_detail(
                        "Pricing coverage says no rows are priced; routing cost was not used."
                    ),
                )
            if t > 0 and (k < t or u > 0):
                return _make_coverage_dimension(
                    status="partial",
                    reason="pricing_partial",
                    window=window,
                    source="routing",
                    coverage=coverage,
                    value=value,
                    verified=False,
                    detail=_with_cost_detail(
                        f"Routing telemetry reports ${float(routing_total_cost_usd):.4g} total cost for window {window}, "
                        f"but pricing coverage is {coverage['label']}."
                    ),
                )
            return _make_coverage_dimension(
                status="known",
                reason="routing_cost_telemetry",
                window=window,
                source="routing",
                coverage=coverage,
                value=value,
                verified=True,
                detail=_with_cost_detail(
                    f"Routing telemetry reports ${float(routing_total_cost_usd):.4g} total cost for window {window}."
                ),
            )
        return _make_coverage_dimension(
            status="known",
            reason="routing_cost_telemetry",
            window=window,
            source="routing",
            coverage=_make_coverage({"known": 1, "partial": 0, "unknown": 0, "total": 1}),
            value=value,
            verified=True,
            detail=f"Routing telemetry reports ${float(routing_total_cost_usd):.4g} total cost for window {window}.",
        )
    if cost_counts is not None:
        coverage = _make_coverage(cost_counts, total_fallback=int(cost_counts.get("total") or 1))
    else:
        coverage = _make_coverage(None, total_fallback=1)
    return _make_coverage_dimension(
        status="missing",
        reason="missing_price",
        window=window,
        source="cost_coverage" if cost_counts is not None else None,
        coverage=coverage,
        value=None,
        verified=False,
        detail=_with_cost_detail("No pricing or routing cost evidence is available for this window."),
    )


def _build_lead_attribution_dimension(
    *,
    window: str,
    coverage_inputs: Mapping[str, Any],
    candidate_total: int,
) -> dict[str, Any]:
    total = max(0, int(candidate_total))
    raw_block = coverage_inputs.get("lead_attribution")
    block = _producer_coverage_dimension(coverage_inputs, "lead_attribution")
    explicit_status = _normalize_coverage_status(block.get("status")) if isinstance(block, Mapping) else None
    explicit_reason = _clean_str(block.get("reason")) or None if isinstance(block, Mapping) else None
    counts = _block_coverage_counts(block, total_fallback=total) if isinstance(block, Mapping) else None
    ambiguous = bool(coverage_inputs.get("lead_attribution_ambiguous"))
    evidence = bool(coverage_inputs.get("lead_attribution_evidence"))
    if isinstance(raw_block, bool):
        ambiguous = raw_block
        evidence = True
    if isinstance(block, Mapping):
        block_ambiguous = block.get("ambiguous")
        if isinstance(block_ambiguous, bool):
            ambiguous = block_ambiguous
            evidence = True
        mode = _clean_str(block.get("attribution_mode") or block.get("mode") or block.get("value")).lower()
        if mode:
            if mode in ("clean", "clean_100", "known", "clean_attribution"):
                ambiguous = False
                evidence = True
            elif mode != "unknown":
                ambiguous = True
                evidence = True
        if explicit_status == "ambiguous":
            ambiguous = True
            evidence = True
        elif explicit_status == "known":
            ambiguous = False
            evidence = True
        elif explicit_status in ("unknown", "missing"):
            evidence = False
    block_window = _clean_str(block.get("window")) if isinstance(block, Mapping) else ""
    block_source = _clean_str(block.get("source")) if isinstance(block, Mapping) else ""
    if explicit_status in ("stale_schema", "invalid", "proxy"):
        return _make_coverage_dimension(
            status=explicit_status,
            reason=explicit_reason or ("lead_attribution_proxy" if explicit_status == "proxy" else "lead_attribution_invalid"),
            window=block_window or window,
            source=block_source or "summary",
            coverage=_make_coverage(counts, total_fallback=total),
            value=None,
            proxy=explicit_status == "proxy",
            verified=False,
            detail=_block_detail(block, "Lead-attribution evidence is not usable for verified metrics."),
        )
    if ambiguous:
        coverage = _make_coverage(counts, total_fallback=total) if counts is not None else _make_coverage({"known": 0, "partial": total, "unknown": 0, "total": total})
        return _make_coverage_dimension(
            status="ambiguous",
            reason=explicit_reason or "lead_attribution_ambiguous",
            window=block_window or window,
            source=block_source or "summary",
            coverage=coverage,
            value=None,
            verified=False,
            detail=_block_detail(block, "Lead attribution is ambiguous for at least one outcome."),
        )
    if explicit_status == "partial":
        return _make_coverage_dimension(
            status="partial",
            reason=explicit_reason or "lead_attribution_partial",
            window=block_window or window,
            source=block_source or "summary",
            coverage=_make_coverage(counts, total_fallback=total),
            value=None,
            verified=False,
            detail=_block_detail(block, "Lead attribution is only partially covered."),
        )
    if evidence:
        coverage = _make_coverage(counts, total_fallback=total) if counts is not None else _make_coverage({"known": total, "partial": 0, "unknown": 0, "total": total})
        return _make_coverage_dimension(
            status="known",
            reason=explicit_reason or "lead_attribution_clean",
            window=block_window or window,
            source=block_source or "summary",
            coverage=coverage,
            value="clean_100",
            verified=True,
            detail=_block_detail(block, "Lead attribution is clean for outcomes in this window."),
        )
    return _make_coverage_dimension(
        status="unknown",
        reason=explicit_reason or "lead_attribution_unknown",
        window=block_window or window,
        source=None,
        coverage=_make_coverage(counts, total_fallback=total),
        value=None,
        verified=False,
        detail="No lead-attribution evidence is available for this window.",
    )


def _build_acceptance_dimension(
    *,
    window: str,
    coverage_inputs: Mapping[str, Any],
    candidate_total: int,
    summary_unsupported_schema: bool,
) -> dict[str, Any]:
    total = max(0, int(candidate_total))
    unknown_cov = _make_coverage(None, total_fallback=total)
    block = _producer_coverage_dimension(coverage_inputs, "acceptance")
    unfinalized = bool(coverage_inputs.get("unfinalized"))
    if isinstance(block, Mapping):
        explicit_status = _normalize_coverage_status(block.get("status"))
        explicit_reason = _clean_str(block.get("reason")) or None
        counts = _block_coverage_counts(block, total_fallback=total)
        raw_value = _block_value(block, ("value", "accepted_outcomes", "outcomes", "accepted", "count"))
        raw_num = _coverage_number(raw_value)
        value_int = int(raw_num) if raw_num is not None and raw_num >= 0 and raw_num == int(raw_num) else None
        coverage_base = _make_coverage(counts, total_fallback=total)
        if explicit_status in ("stale_schema", "invalid", "ambiguous"):
            return _make_coverage_dimension(
                status=explicit_status,
                reason=explicit_reason
                or (
                    "invalid_accepted_outcomes"
                    if explicit_status == "invalid"
                    else ("unsupported_schema" if explicit_status == "stale_schema" else "lead_attribution_ambiguous")
                ),
                window=_clean_str(block.get("window")) or window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                verified=False,
                detail=_block_detail(block, "Accepted-outcome evidence is not usable for verified metrics."),
            )
        if explicit_status == "proxy" or block.get("proxy") is True:
            proxy_value = value_int if value_int is not None else _coverage_nonneg_int(block.get("proxy_value"))
            return _make_coverage_dimension(
                status="proxy",
                reason=explicit_reason or "accepted_outcomes_proxy",
                window=_clean_str(block.get("window")) or window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                proxy_value=proxy_value,
                proxy=True,
                verified=False,
                detail=_block_detail(block, "Accepted outcomes are a proxy, not verified productivity evidence."),
            )
        if unfinalized:
            return _make_coverage_dimension(
                status="partial" if raw_value is not None else "unknown",
                reason="unfinalized",
                window=_clean_str(block.get("window")) or window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                verified=False,
                detail=_block_detail(block, "Accepted outcomes are not finalized for this window."),
            )
        verified_zero = (
            explicit_status == "verified_zero"
            or bool(isinstance(counts, Mapping) and counts.get("verified_zero"))
            or (
                explicit_status == "known"
                and raw_value is not None
                and raw_num == 0
                and isinstance(counts, Mapping)
                and int(counts.get("total") or 0) > 0
                and int(counts.get("known") or 0) >= int(counts.get("total") or 0)
            )
        )
        if verified_zero:
            return _make_coverage_dimension(
                status="verified_zero",
                reason=explicit_reason or "accepted_outcomes_verified_zero",
                window=_clean_str(block.get("window")) or window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=_make_coverage(counts, total_fallback=total, verified_zero=True),
                value=0,
                verified=True,
                detail=_block_detail(block, "Producer verified zero accepted outcomes for this window."),
            )
        if raw_value is not None and (raw_num is None or raw_num < 0 or raw_num != int(raw_num)):
            return _make_coverage_dimension(
                status="invalid",
                reason="invalid_accepted_outcomes",
                window=window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                verified=False,
                detail="Accepted outcomes are non-finite, negative, or not an integer count.",
            )
        if value_int is None:
            status = explicit_status if explicit_status in ("unknown", "missing", "partial") else "unknown"
            return _make_coverage_dimension(
                status=status,
                reason=explicit_reason or "missing_accepted_outcomes",
                window=_clean_str(block.get("window")) or window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                verified=False,
                detail=_block_detail(block, "Accepted outcomes are unknown for this window."),
            )
        if value_int == 0:
            return _make_coverage_dimension(
                status="unknown",
                reason="unverified_zero",
                window=window,
                source=_clean_str(block.get("source")) or "summary",
                coverage=coverage_base,
                value=None,
                verified=False,
                detail="Zero accepted outcomes requires explicit verified-zero coverage.",
            )
        status = "known"
        if explicit_status == "partial":
            status = "partial"
        elif isinstance(counts, Mapping) and int(counts.get("total") or 0) > 0:
            k = int(counts.get("known") or 0)
            p = int(counts.get("partial") or 0)
            u = int(counts.get("unknown") or 0)
            t = int(counts.get("total") or 0)
            if u >= t:
                return _make_coverage_dimension(
                    status="unknown",
                    reason="contradicted_by_coverage",
                    window=window,
                    source=_clean_str(block.get("source")) or "summary",
                    coverage=coverage_base,
                    value=None,
                    verified=False,
                    detail="Acceptance coverage says all rows are unknown; producer value was not used.",
                )
            if p > 0 or (k < t and k > 0):
                status = "partial"
        elif explicit_status in ("unknown", "missing"):
            status = explicit_status
        if status == "known" and counts is None:
            scalar_total = total if total > 0 else max(value_int, 1)
            coverage = _make_coverage({"known": scalar_total, "partial": 0, "unknown": 0, "total": scalar_total})
        else:
            coverage = coverage_base
        return _make_coverage_dimension(
            status=status,
            reason=explicit_reason or ("accepted_outcomes_partial" if status == "partial" else "accepted_outcomes_known"),
            window=_clean_str(block.get("window")) or window,
            source=_clean_str(block.get("source")) or "summary",
            coverage=coverage,
            value=value_int,
            verified=status == "known",
            detail=_block_detail(block, f"Acceptance coverage is {coverage['label']} for window {window}."),
        )
    if summary_unsupported_schema:
        return _make_coverage_dimension(
            status="stale_schema",
            reason="unsupported_schema",
            window=window,
            source="summary",
            coverage=unknown_cov,
            value=None,
            verified=False,
            detail="summary.json schema is not supported; acceptance evidence was not applied.",
        )
    scalar_present = bool(coverage_inputs.get("accepted_outcomes_scalar_present"))
    scalar_value = _coverage_nonneg_int(coverage_inputs.get("accepted_outcomes_scalar"))
    if scalar_present or scalar_value is not None:
        if unfinalized:
            return _make_coverage_dimension(
                status="unknown",
                reason="unfinalized",
                window=window,
                source="summary",
                coverage=unknown_cov,
                value=None,
                verified=False,
                detail="Accepted outcomes are not finalized for this window.",
            )
        if scalar_value is None:
            return _make_coverage_dimension(
                status="invalid",
                reason="invalid_accepted_outcomes",
                window=window,
                source="summary",
                coverage=unknown_cov,
                value=None,
                verified=False,
                detail="Summary accepted outcomes are non-finite or negative.",
            )
        if scalar_value == 0:
            return _make_coverage_dimension(
                status="unknown",
                reason="unverified_zero",
                window=window,
                source="summary",
                coverage=unknown_cov,
                value=None,
                verified=False,
                detail="Zero summary accepted outcomes requires explicit verified-zero coverage.",
            )
        scalar_total = total if total > 0 else scalar_value
        return _make_coverage_dimension(
            status="known",
            reason="summary_accepted_outcomes",
            window=window,
            source="summary",
            coverage=_make_coverage({"known": scalar_total, "partial": 0, "unknown": 0, "total": scalar_total}),
            value=scalar_value,
            verified=True,
            detail=f"Producer summary reports {scalar_value} accepted outcome(s) for window {window}.",
        )
    if unfinalized:
        return _make_coverage_dimension(
            status="unknown",
            reason="unfinalized",
            window=window,
            source="summary" if coverage_inputs.get("window_merged") is not None else None,
            coverage=unknown_cov,
            value=None,
            verified=False,
            detail="Accepted outcomes are not finalized for this window.",
        )
    merged_count = _coverage_nonneg_int(coverage_inputs.get("window_merged"))
    if merged_count is not None:
        return _make_coverage_dimension(
            status="proxy",
            reason="merged_outcomes_proxy",
            window=window,
            source=str(coverage_inputs.get("window_merged_source") or "summary"),
            coverage=unknown_cov,
            value=None,
            proxy_value=merged_count,
            proxy=True,
            verified=False,
            detail="Merged PR count is a proxy for accepted outcomes, not verified productivity evidence.",
        )
    return _make_coverage_dimension(
        status="unknown",
        reason="missing_accepted_outcomes",
        window=window,
        source=None,
        coverage=unknown_cov,
        value=None,
        verified=False,
        detail="No accepted-outcome evidence is available for this window.",
    )


def _build_coverage_status(
    *,
    window: str,
    generated_at: str,
    coverage_inputs: Mapping[str, Any],
    candidate_total: int,
    summary_unsupported_schema: bool,
    routing_total_cost_usd: float | None,
) -> dict[str, Any]:
    total = max(0, int(candidate_total))
    dims = {
        "quality": _build_quality_dimension(
            window=window,
            coverage_inputs=coverage_inputs,
            candidate_total=total,
            summary_unsupported_schema=summary_unsupported_schema,
        ),
        "worker_hours": _build_worker_hours_dimension(
            window=window,
            coverage_inputs=coverage_inputs,
            candidate_total=total,
            summary_unsupported_schema=summary_unsupported_schema,
        ),
        "pricing": _build_pricing_dimension(
            window=window,
            coverage_inputs=coverage_inputs,
            routing_total_cost_usd=routing_total_cost_usd,
        ),
        "lead_attribution": _build_lead_attribution_dimension(
            window=window,
            coverage_inputs=coverage_inputs,
            candidate_total=total,
        ),
        "acceptance": _build_acceptance_dimension(
            window=window,
            coverage_inputs=coverage_inputs,
            candidate_total=total,
            summary_unsupported_schema=summary_unsupported_schema,
        ),
    }
    row_dims = [dims[name] for name in ("quality", "worker_hours", "acceptance")]
    row_covs = [d["coverage"] for d in row_dims]
    if all(
        (c.get("known"), c.get("partial"), c.get("unknown"), c.get("total"))
        == (row_covs[0].get("known"), row_covs[0].get("partial"), row_covs[0].get("unknown"), row_covs[0].get("total"))
        for c in row_covs
    ):
        agg_cov = dict(row_covs[0])
    else:
        base = max(
            row_covs,
            key=lambda c: (
                int(c.get("total") or 0),
                int(c.get("known") or 0) + int(c.get("partial") or 0),
                int(c.get("known") or 0),
            ),
        )
        agg_cov = dict(base)
    agg_cov["label"] = _coverage_label(
        agg_cov.get("known"),
        agg_cov.get("partial"),
        agg_cov.get("unknown"),
        agg_cov.get("total"),
        verified_zero=all(d["status"] == "verified_zero" for d in row_dims),
    )
    statuses = [dims[name]["status"] for name in COVERAGE_DIMENSION_ORDER]
    positive = {"known", "verified_zero", "partial", "proxy", "ambiguous"}
    if all(s == "stale_schema" for s in statuses):
        agg_status = "stale_schema"
        agg_reason = "unsupported_schema"
    elif any(s == "stale_schema" for s in statuses) and not any(s in positive for s in statuses):
        agg_status = "stale_schema"
        agg_reason = "unsupported_schema"
    elif any(s == "invalid" for s in statuses) and not any(s in positive for s in statuses):
        agg_status = "invalid"
        agg_reason = next(
            (
                dims[name]["reason"]
                for name in COVERAGE_DIMENSION_ORDER
                if dims[name]["status"] == "invalid" and dims[name].get("reason")
            ),
            "invalid_evidence",
        )
    elif all(s in ("unknown", "missing") for s in statuses):
        agg_status = "unknown"
        agg_reason = "evidence_unknown"
    elif all(s in ("known", "verified_zero") for s in statuses):
        agg_status = "known"
        agg_reason = "evidence_known"
    else:
        agg_status = "partial"
        priority = ("invalid", "stale_schema", "ambiguous", "proxy", "partial", "unknown", "missing")
        agg_reason = "evidence_partial"
        for candidate in priority:
            if candidate in statuses:
                agg_reason = candidate
                break
    return {
        "schema": COVERAGE_STATUS_SCHEMA,
        "window": window,
        "generated_at": generated_at,
        "status": agg_status,
        "reason": agg_reason,
        "coverage": agg_cov,
        "dimensions": dims,
    }

def _compute_policy_economics(
    *,
    accepted_outcomes: int | None,
    accepted_outcomes_verified: bool = True,
    accepted_outcomes_proxy: int | None = None,
    acceptance_status: str | None = None,
    acceptance_reason: str | None = None,
    unfinalized: bool,
    lead_attribution_ambiguous: bool,
    total_cost_usd: float | None,
    pricing_verified: bool = True,
    pricing_status: str | None = None,
    pricing_reason: str | None = None,
    worker_cost_usd: float | None,
    total_requests: int | None,
    worker_hours: float | None,
    worker_hours_verified: bool = True,
    worker_hours_proxy: float | None = None,
    worker_hours_status: str | None = None,
    worker_hours_reason: str | None = None,
) -> dict[str, Any]:
    """Derive Approach B policy metrics from verified evidence only; proxies stay explicit and never yield verified rates."""
    acceptance_block_reason: str | None = None
    if unfinalized:
        acceptance_block_reason = "unfinalized"
    elif lead_attribution_ambiguous:
        acceptance_block_reason = "lead_attribution_ambiguous"
    elif acceptance_status == "verified_zero":
        acceptance_block_reason = "no_accepted_outcomes"
    elif acceptance_status == "stale_schema":
        acceptance_block_reason = "stale_schema"
    elif acceptance_status == "invalid":
        acceptance_block_reason = acceptance_reason or "invalid_accepted_outcomes"
    elif acceptance_status == "proxy" or (not accepted_outcomes_verified and accepted_outcomes_proxy is not None):
        acceptance_block_reason = "accepted_outcomes_proxy"
    elif acceptance_status in ("unknown", "missing") or accepted_outcomes is None:
        if acceptance_reason == "unfinalized":
            acceptance_block_reason = "unfinalized"
        elif acceptance_reason == "stale_schema":
            acceptance_block_reason = "stale_schema"
        elif acceptance_reason == "merged_outcomes_proxy":
            acceptance_block_reason = "accepted_outcomes_proxy"
        else:
            acceptance_block_reason = "missing_accepted_outcomes"
    elif not accepted_outcomes_verified:
        acceptance_block_reason = acceptance_reason or "accepted_outcomes_proxy"
    elif accepted_outcomes <= 0:
        acceptance_block_reason = "no_accepted_outcomes"
    verified_acceptance = (
        accepted_outcomes
        if acceptance_block_reason is None and accepted_outcomes_verified and accepted_outcomes is not None
        else None
    )
    pricing_block_reason: str | None = None
    if pricing_status == "verified_zero":
        pricing_block_reason = "no_price"
    elif pricing_status in ("stale_schema", "invalid", "ambiguous"):
        pricing_block_reason = pricing_reason or pricing_status
    elif not pricing_verified or total_cost_usd is None:
        pricing_block_reason = pricing_reason or "missing_price"
    elif total_cost_usd <= 0:
        pricing_block_reason = "no_price"
    hours_block_reason: str | None = None
    if worker_hours_status == "verified_zero":
        hours_block_reason = "no_worker_hours"
    elif worker_hours_status in ("stale_schema", "invalid", "ambiguous"):
        hours_block_reason = worker_hours_reason or worker_hours_status
    elif worker_hours_status == "proxy" or (not worker_hours_verified and worker_hours_proxy is not None):
        hours_block_reason = "worker_hours_proxy"
    elif not worker_hours_verified or worker_hours is None:
        hours_block_reason = worker_hours_reason or "missing_worker_hours"
    elif worker_hours <= 0:
        hours_block_reason = "no_worker_hours"
    requests_block_reason: str | None = None
    if total_requests is None or total_requests <= 0:
        requests_block_reason = "missing_requests"

    def _first_reason(*reasons: str | None) -> str | None:
        for item in reasons:
            if item:
                return item
        return None

    cost_blocked = _first_reason(acceptance_block_reason, pricing_block_reason)
    per_hour_blocked = _first_reason(acceptance_block_reason, hours_block_reason)
    requests_blocked = _first_reason(acceptance_block_reason, requests_block_reason)

    cost_per: float | None = None
    per_hour: float | None = None
    req_per: float | None = None
    if cost_blocked is None and verified_acceptance and verified_acceptance > 0 and total_cost_usd is not None and total_cost_usd > 0:
        cost_per = round(total_cost_usd / verified_acceptance, 4)
    if per_hour_blocked is None and verified_acceptance and verified_acceptance > 0 and worker_hours is not None and worker_hours > 0:
        per_hour = round(verified_acceptance / worker_hours, 3)
    if requests_blocked is None and verified_acceptance and verified_acceptance > 0 and total_requests is not None and total_requests > 0:
        req_per = round(total_requests / verified_acceptance, 2)

    blocked_reason = _first_reason(cost_blocked, per_hour_blocked, requests_blocked)
    accepted_display: int | None = None
    if not unfinalized:
        if acceptance_status == "verified_zero":
            accepted_display = 0
        else:
            accepted_display = verified_acceptance
    return {
        "cost_per_accepted_outcome": cost_per,
        "accepted_outcomes_per_worker_hour": per_hour,
        "total_requests_per_outcome": req_per,
        "inputs": {
            "accepted_outcomes": accepted_display,
            "total_cost_usd": round(total_cost_usd, 6) if total_cost_usd is not None and pricing_verified else None,
            "worker_cost_usd": round(worker_cost_usd, 6) if worker_cost_usd is not None else None,
            "total_requests": total_requests,
            "worker_hours": round(worker_hours, 4) if worker_hours is not None and worker_hours_verified else None,
            "unfinalized": bool(unfinalized),
            "lead_attribution_ambiguous": bool(lead_attribution_ambiguous),
        },
        "proxy_inputs": {
            "accepted_outcomes": accepted_outcomes_proxy,
            "worker_hours": round(worker_hours_proxy, 4) if worker_hours_proxy is not None else None,
        },
        "blocked_reason": blocked_reason,
        "blocked_reasons": {
            "cost_per_accepted_outcome": cost_blocked,
            "accepted_outcomes_per_worker_hour": per_hour_blocked,
            "total_requests_per_outcome": requests_blocked,
        },
        "verified": {
            "accepted_outcomes": bool(
                accepted_outcomes_verified
                and accepted_outcomes is not None
                and (acceptance_block_reason is None or acceptance_status == "verified_zero")
            ),
            "worker_hours": bool(
                worker_hours_verified
                and worker_hours is not None
                and (hours_block_reason is None or worker_hours_status == "verified_zero")
            ),
            "pricing": bool(
                pricing_verified
                and total_cost_usd is not None
                and (pricing_block_reason is None or pricing_status == "verified_zero")
            ),
        },
    }


def build_evals_snapshot(
    cfg: BoardConfig,
    *,
    window: str = DEFAULT_WINDOW,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Build a complete Model Evals snapshot from Magpie routing logs and the code-quality ledger."""
    win = validate_window(window)
    now_utc = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)

    # In `--demo` mode with no explicit paths overridden, return deterministic synthetic demo data.
    if (
        cfg.demo
        and cfg.evals_magpie_routing_dir is None
        and cfg.evals_ledger_path is None
    ):
        return _demo_evals_snapshot(window=win, now=now_utc)

    cutoff_utc = now_utc - WINDOW_DELTAS[win]
    routing_dir = cfg.resolved_evals_magpie_routing_dir
    ledger_path = cfg.resolved_evals_ledger_path

    routing_data = _collect_routing_telemetry(
        routing_dir,
        window=win,
        cutoff_utc=cutoff_utc,
        now_utc=now_utc,
    )
    bucket_grid = _build_bucket_grid(cutoff_utc, now_utc, win)

    summary_data = _load_summary_for_window(ledger_path, window=win)
    if summary_data["used"]:
        workers = summary_data["workers"]
        workers_by_repo = summary_data["workers_by_repo"]
        leads = _build_leads_scorecard_from_summary(
            routing_data["by_role"],
            summary_data["summary_leads"],
            bucket_grid,
        )
        summary = _compute_summary(
            workers=workers,
            leads=leads,
            routing_data=routing_data,
            summary_counts={
                "total_beads": summary_data["window_beads"],
                "merged_beads": summary_data["window_merged"],
                "fpc_n": summary_data["window_fpc"],
                "sub_merged_n": summary_data["substantial_merged"],
                "sub_fpc_n": summary_data["substantial_fpc"],
            },
            fpc_pending=summary_data.get("window_fpc_pending", 0),
        )
        ledger_source = {
            "configured": True,
            "path": str(ledger_path),
            "row_count": summary_data["row_count"],
            "total_rows": summary_data["total_rows"],
        }
        unfinalized_outcomes = bool(summary_data.get("window_unfinalized"))
        lead_attribution_ambiguous = bool(summary_data.get("lead_attribution_ambiguous"))
        summary_policy_source = summary_data.get("policy_source") or {}
        coverage_inputs = dict(summary_data.get("coverage_inputs") or {})
        candidate_total = int(summary_data.get("window_beads") or summary_data.get("total_rows") or 0)
        coverage_inputs["window_merged"] = summary_data.get("window_merged")
        coverage_inputs["window_merged_source"] = "summary"
        coverage_inputs["unfinalized"] = unfinalized_outcomes
        coverage_inputs["lead_attribution_ambiguous"] = lead_attribution_ambiguous
        coverage_inputs["pairing_worker_hours"] = None
        coverage_inputs["pairing_worker_sessions"] = None
        coverage_inputs["ledger_merge_hours"] = None
    else:
        ledger_data = _collect_ledger(
            ledger_path,
            cutoff_utc=cutoff_utc,
            now_utc=now_utc,
        )
        workers = ledger_data["workers"]
        workers_by_repo = ledger_data["workers_by_repo"]
        leads = _build_leads_scorecard(
            routing_data["by_role"],
            ledger_data["rows"],
            bucket_grid,
        )
        summary = _compute_summary(
            workers=workers,
            leads=leads,
            routing_data=routing_data,
            ledger_rows=ledger_data["rows"],
            fpc_pending=sum(1 for r in ledger_data["rows"] if r["merged"] and r["first_pass_clean"] is None),
        )
        ledger_source = {
            "configured": ledger_data["configured"],
            "path": str(ledger_path),
            "row_count": ledger_data["row_count"],
            "total_rows": ledger_data["total_rows"],
        }
        ledger_rows_list = ledger_data["rows"]
        merged_rows_list = [r for r in ledger_rows_list if r["merged"]]
        unfinalized_outcomes = any(not r.get("merged_known", True) for r in ledger_rows_list)
        lead_attribution_ambiguous = any(
            r.get("attribution_mode") != "clean_100" or not r.get("lead_model")
            for r in merged_rows_list
        )
        merge_secs = [r.get("merge_s") for r in merged_rows_list]
        ledger_merge_hours: float | None = None
        if merged_rows_list and all(
            isinstance(v, (int, float)) and math.isfinite(float(v)) and float(v) > 0 for v in merge_secs
        ):
            ledger_merge_hours = sum(float(v) for v in merge_secs) / 3600.0
        summary_policy_source = {}
        candidate_total = int(ledger_data["row_count"] or ledger_data["total_rows"] or 0)
        coverage_inputs = {
            "coverage_status": None,
            "quality_raw": None,
            "quality_block": None,
            "hours": None,
            "acceptance": None,
            "pricing": None,
            "cost_coverage": None,
            "lead_attribution": None,
            "worker_hours_scalar": None,
            "worker_hours_scalar_present": False,
            "accepted_outcomes_scalar": None,
            "accepted_outcomes_scalar_present": False,
            "window_merged": len(merged_rows_list) if ledger_data["configured"] else None,
            "window_merged_source": "ledger",
            "unfinalized": unfinalized_outcomes,
            "lead_attribution_ambiguous": lead_attribution_ambiguous,
            "lead_attribution_evidence": bool(merged_rows_list),
            "pairing_worker_hours": None,
            "pairing_worker_sessions": None,
            "ledger_merge_hours": ledger_merge_hours,
        }

    ledger_configured = ledger_source["configured"]
    routing_configured = routing_data["configured"]
    sections = summary_data.get("projection_sections") or _empty_projection_sections(window=win)
    projection_sections_active = bool(summary_data.get("used") and summary_data.get("projection"))
    # Sources that were expected but produced nothing are surfaced, never silently treated as zero.
    coverage_banners: list[dict[str, str]] = []
    if not routing_configured:
        coverage_banners.append({"source": "routing", "reason": "not_configured", "detail": "No routing telemetry directory configured."})
    if not ledger_configured:
        coverage_banners.append({"source": "ledger", "reason": "not_configured", "detail": "No eval ledger file found."})
    elif summary_data["meta"].get("fallback_reason") not in (None, "missing"):
        coverage_banners.append({
            "source": "summary",
            "reason": str(summary_data["meta"].get("fallback_reason")),
            "detail": f"summary.json not used ({summary_data['meta'].get('fallback_reason')}); falling back to the raw ledger.",
        })
    if summary_data["meta"].get("configured") and not summary_data["meta"].get("used") and summary_data["meta"].get("fallback_reason") == "missing":
        coverage_banners.append({
            "source": "summary",
            "reason": "missing",
            "detail": "summary.json missing; using the raw ledger (legacy 0-default semantics).",
        })
    if projection_sections_active:
        # Active sections must warn when a used v2 projection omits them; optional sections
        # (weekly_report, founder_questions, pairing, lead_overhead, clobber_events) stay quiet.
        for name in ("behavioral_findings", "coverage"):
            if sections.get(name) is None:
                coverage_banners.append({
                    "source": name,
                    "reason": "missing_section",
                    "detail": f"Projection section '{name}' not provided by the producer.",
                })
    for src in sections["sources"]:
        if src.get("available") is False or src.get("scanned") == 0:
            coverage_banners.append({
                "source": f"behavioral_findings:{src['kind']}",
                "reason": "source_unavailable",
                "detail": f"Transcript source '{src['kind']}' unavailable or scanned 0 sessions on the owning host.",
            })
    cov = sections.get("coverage")
    if cov is not None and not cov["complete"]:
        missing_repos = [r["repo"] for r in cov["repos"] if not r["covered"]]
        coverage_banners.append({
            "source": "coverage",
            "reason": "repos_not_covered",
            "detail": f"{cov['repos_covered']}/{cov['repos_declared']} repos covered" + (f"; missing: {', '.join(missing_repos)}" if missing_repos else ""),
        })
    if (summary.get("first_pass_pending") or 0) > 0:
        coverage_banners.append({
            "source": "first_pass",
            "reason": "pending",
            "detail": f"{summary['first_pass_pending']} merged task(s) have unknown first-pass outcome (excluded from the rate).",
        })

    pairing_section = sections.get("pairing")
    if isinstance(pairing_section, Mapping):
        for role_row in pairing_section.get("roles") or ():
            if isinstance(role_row, Mapping) and role_row.get("role") == "worker":
                dur = role_row.get("duration_s_total")
                if isinstance(dur, (int, float)) and math.isfinite(float(dur)) and dur > 0:
                    coverage_inputs["pairing_worker_hours"] = float(dur) / 3600.0
                sess = role_row.get("sessions")
                if isinstance(sess, (int, float)) and sess > 0:
                    coverage_inputs["pairing_worker_sessions"] = int(sess)
                break
    total_calls_int = int(routing_data["total_calls"])
    total_cost_val = float(routing_data["total_cost_usd"])
    total_requests = total_calls_int if routing_configured and total_calls_int > 0 else None
    total_cost_usd = total_cost_val if routing_configured and total_cost_val > 0 else None
    worker_cost_usd: float | None = None
    if routing_configured:
        role_costs = [
            float(r["cost_usd"])
            for r in routing_data["by_role"]
            if r.get("role") == "worker" and isinstance(r.get("cost_usd"), (int, float))
        ]
        if role_costs:
            worker_cost_usd = sum(role_costs)
    generated_at = now_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    coverage_status = _build_coverage_status(
        window=win,
        generated_at=generated_at,
        coverage_inputs=coverage_inputs,
        candidate_total=candidate_total,
        summary_unsupported_schema=(summary_data["meta"].get("fallback_reason") == "unsupported_schema"),
        routing_total_cost_usd=total_cost_usd,
    )
    coverage_dims = coverage_status["dimensions"]
    acceptance_dim = coverage_dims["acceptance"]
    hours_dim = coverage_dims["worker_hours"]
    pricing_dim = coverage_dims["pricing"]
    lead_dim = coverage_dims["lead_attribution"]
    accepted_verified: int | None = None
    if acceptance_dim["status"] == "verified_zero":
        accepted_verified = 0
    elif acceptance_dim["verified"] and acceptance_dim["status"] == "known":
        accepted_verified = _coverage_nonneg_int(acceptance_dim.get("value"))
    accepted_proxy = (
        _coverage_nonneg_int(acceptance_dim.get("proxy_value")) if acceptance_dim.get("proxy") else None
    )
    hours_verified: float | None = None
    if hours_dim["status"] == "verified_zero":
        hours_verified = 0.0
    elif hours_dim["verified"] and hours_dim["status"] == "known":
        hours_verified = _coverage_number(hours_dim.get("value"))
    hours_proxy = _coverage_number(hours_dim.get("proxy_value")) if hours_dim.get("proxy") else None
    pricing_verified = bool(pricing_dim["verified"])
    pricing_value = _coverage_number(pricing_dim.get("value")) if pricing_verified else None
    policy_meta = _resolve_policy_metadata(cfg, summary_policy_source)
    policy_economics = _compute_policy_economics(
        accepted_outcomes=accepted_verified,
        accepted_outcomes_verified=bool(acceptance_dim["verified"]),
        accepted_outcomes_proxy=accepted_proxy,
        acceptance_status=acceptance_dim["status"],
        acceptance_reason=acceptance_dim.get("reason"),
        unfinalized=unfinalized_outcomes,
        lead_attribution_ambiguous=(lead_dim["status"] == "ambiguous") or bool(lead_attribution_ambiguous),
        total_cost_usd=pricing_value,
        pricing_verified=pricing_verified,
        pricing_status=pricing_dim["status"],
        pricing_reason=pricing_dim.get("reason"),
        worker_cost_usd=worker_cost_usd,
        total_requests=total_requests,
        worker_hours=hours_verified,
        worker_hours_verified=bool(hours_dim["verified"]),
        worker_hours_proxy=hours_proxy,
        worker_hours_status=hours_dim["status"],
        worker_hours_reason=hours_dim.get("reason"),
    )

    return {
        "window": win,
        "generated_at": generated_at,
        "cached": False,
        "policy": policy_meta,
        "policy_economics": policy_economics,
        "coverage_status": coverage_status,
        "sources": {
            "ledger": ledger_source,
            "summary": summary_data["meta"],
            "routing": {
                "configured": routing_configured,
                "path": str(routing_dir) if routing_dir is not None else "",
                "files_scanned": routing_data["files_scanned"],
            },
        },
        "coverage_banners": coverage_banners,
        "weekly_report": sections["weekly_report"],
        "founder_questions": sections["founder_questions"],
        "founder_questions_cap": sections["founder_questions_cap"],
        "founder_questions_deferred_count": sections["founder_questions_deferred_count"],
        "behavioral_findings": sections["behavioral_findings"],
        "pairing": sections["pairing"],
        "coverage": sections.get("coverage"),
        "quality": sections.get("quality"),
        "projection_warnings": sections["warnings"],
        "capacity": {
            "window": win,
            "configured": routing_data["configured"],
            "files_scanned": routing_data["files_scanned"],
            "providers": routing_data["provider_capacity"],
        },
        "summary": summary,
        "workers": workers,
        "workers_by_repo": workers_by_repo,
        "leads": leads,
        "telemetry": {
            "overall": routing_data["overall"],
            "by_role": routing_data["by_role"],
        },
    }


def _demo_evals_snapshot(*, window: str = DEFAULT_WINDOW, now: datetime | None = None) -> dict[str, Any]:
    """Return synthetic zero-config `--demo` evals data for previews and UI smoke checks."""
    now_utc = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    cutoff_utc = now_utc - WINDOW_DELTAS[window]
    bucket_grid = _build_bucket_grid(cutoff_utc, now_utc, window)
    scale = {"24h": 1, "7d": 4, "14d": 8, "30d": 15}[window]

    def _series(base_calls: int, base_ttft: float, base_tps: float, err: float) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for idx, bkey in enumerate(bucket_grid):
            wave = ((idx % 4) - 1.5) * 0.06
            out.append({
                "bucket": bkey,
                "calls": max(1, int(round(base_calls * (1.0 + wave)))),
                "ttft_p50_ms": round(base_ttft * (1.0 + wave * 0.5), 1),
                "decode_tps_p50": round(base_tps * (1.0 - wave * 0.4), 1),
                "error_rate": round(max(0.0, err + (0.002 if idx % 5 == 0 else 0.0)), 4),
            })
        return out

    workers = [
        {
            "model": "provider-a/coder-flash-4",
            "beads": 16 * (1 if scale == 1 else 2),
            "clean_100_beads": 13 * (1 if scale == 1 else 2),
            "dominant_85_beads": 3 * (1 if scale == 1 else 2),
            "merged": 15 * (1 if scale == 1 else 2),
            "merge_rate": 0.9375,
            "first_pass_pct": 86.7,
            "substantial_beads": 7 * (1 if scale == 1 else 2),
            "substantial_merged": 7 * (1 if scale == 1 else 2),
            "substantial_first_pass_pct": 85.7,
            "rework_tax_avg": 0.2,
            "ci_fail_rate": 0.0625,
            "ci_red_runs_total": 1,
            "regressions_7d": 0,
            "churn_7d_pct": 11.4,
            "churn_7d_fix_pct": 1.9,
            "churn_7d_finalized_rows": 15 * (1 if scale == 1 else 2),
            "med_merge_s": 840.0,
            "ttft_p50_ms": 1420.0,
            "decode_tps": 168.4,
            "cache_hit_pct": 92.6,
            "premature_stop_pct": 0.0,
            "canary_verdict": "PASS",
            "graduation_ready": True,
            "by_repo": [
                {
                    "repo": "alpha-app",
                    "model": "provider-a/coder-flash-4",
                    "beads": 10 * (1 if scale == 1 else 2),
                    "clean_100_beads": 8 * (1 if scale == 1 else 2),
                    "dominant_85_beads": 2 * (1 if scale == 1 else 2),
                    "merged": 10 * (1 if scale == 1 else 2),
                    "merge_rate": 1.0,
                    "first_pass_pct": 90.0,
                    "substantial_beads": 5 * (1 if scale == 1 else 2),
                    "substantial_merged": 5 * (1 if scale == 1 else 2),
                    "substantial_first_pass_pct": 80.0,
                    "rework_tax_avg": 0.1,
                    "ci_fail_rate": 0.0,
                    "ci_red_runs_total": 0,
                    "regressions_7d": 0,
                    "churn_7d_pct": 9.8,
                    "churn_7d_fix_pct": 1.2,
                    "churn_7d_finalized_rows": 10 * (1 if scale == 1 else 2),
                    "med_merge_s": 780.0,
                    "ttft_p50_ms": 1390.0,
                    "decode_tps": 171.2,
                    "cache_hit_pct": 93.1,
                    "premature_stop_pct": 0.0,
                    "canary_verdict": "PASS",
                    "graduation_ready": scale > 1,
                },
                {
                    "repo": "beta-api",
                    "model": "provider-a/coder-flash-4",
                    "beads": 6 * (1 if scale == 1 else 2),
                    "clean_100_beads": 5 * (1 if scale == 1 else 2),
                    "dominant_85_beads": 1 * (1 if scale == 1 else 2),
                    "merged": 5 * (1 if scale == 1 else 2),
                    "merge_rate": 0.8333,
                    "first_pass_pct": 80.0,
                    "substantial_beads": 2 * (1 if scale == 1 else 2),
                    "substantial_merged": 2 * (1 if scale == 1 else 2),
                    "substantial_first_pass_pct": 100.0,
                    "rework_tax_avg": 0.4,
                    "ci_fail_rate": 0.1667,
                    "ci_red_runs_total": 1,
                    "regressions_7d": 0,
                    "churn_7d_pct": 14.2,
                    "churn_7d_fix_pct": 3.1,
                    "churn_7d_finalized_rows": 4 * (1 if scale == 1 else 2),
                    "med_merge_s": 960.0,
                    "ttft_p50_ms": 1460.0,
                    "decode_tps": 164.5,
                    "cache_hit_pct": 91.8,
                    "premature_stop_pct": 0.0,
                    "canary_verdict": "PASS",
                    "graduation_ready": False,
                },
            ],
        },
        {
            "model": "provider-b/glm-coder-5",
            "beads": 9 * (1 if scale == 1 else 2),
            "clean_100_beads": 7 * (1 if scale == 1 else 2),
            "dominant_85_beads": 2 * (1 if scale == 1 else 2),
            "merged": 8 * (1 if scale == 1 else 2),
            "merge_rate": 0.8889,
            "first_pass_pct": 75.0,
            "substantial_beads": 4 * (1 if scale == 1 else 2),
            "substantial_merged": 4 * (1 if scale == 1 else 2),
            "substantial_first_pass_pct": 75.0,
            "rework_tax_avg": 0.5,
            "ci_fail_rate": 0.1111,
            "ci_red_runs_total": 1,
            "regressions_7d": 1,
            "churn_7d_pct": 22.6,
            "churn_7d_fix_pct": 4.8,
            "churn_7d_finalized_rows": 7 * (1 if scale == 1 else 2),
            "med_merge_s": 1140.0,
            "ttft_p50_ms": 2180.0,
            "decode_tps": 118.6,
            "cache_hit_pct": 89.4,
            "premature_stop_pct": 5.6,
            "canary_verdict": "PASS",
            "graduation_ready": scale > 1,
            "by_repo": [],
        },
    ]

    leads = [
        {
            "provider": "anthropic",
            "model": "claude-opus-4-5",
            "role": "lead",
            "roles": ["lead"],
            "calls": 180 * scale,
            "errors": 1 * scale,
            "error_rate": 0.0056,
            "sessions": 12 * scale,
            "ttft_p50_ms": 2640.0,
            "ttft_p90_ms": 4910.0,
            "decode_tps_p50": 196.4,
            "decode_tps_mean": 188.2,
            "cache_hit_pct": 98.4,
            "input_tokens": 140_000 * scale,
            "output_tokens": 92_000 * scale,
            "cached_tokens": 8_610_000 * scale,
            "cost_usd": round(1.84 * scale, 2),
            "avg_tokens_per_turn": 49122.0,
            "series": _series(28 * scale, 2640.0, 196.4, 0.005),
            "overseen_beads": 14 * (1 if scale == 1 else 2),
            "overseen_merged": 13 * (1 if scale == 1 else 2),
            "overseen_first_pass_pct": 84.6,
            "overseen_rework_tax_avg": 0.23,
            "churn_7d_pct": 12.8,
            "churn_7d_fix_pct": 2.1,
            "churn_7d_finalized_rows": 13 * (1 if scale == 1 else 2),
            "lead_defect_escape_rate": 0.08,
            "ic_drift_call_ratio": 0.06,
            "founder_steering_per_10_beads": 1.25,
            "lead_hold_catches_total": 3,
            "companion_hold_catches_total": 1,
            "lead_review_verdicts_total": 15,
            "companion_review_verdicts_total": 10,
            "lead_hold_rate": 0.2,
            "companion_hold_rate": 0.1,
            "escaped_beads": 2,
            "total_defect_beads": 6,
            "merged_beads": 13 * (1 if scale == 1 else 2),
            "steered_beads": 3,
            "founder_steering_count": 4,
            "founder_kickoff_count": 1,
            "founder_steering_unknown_merged": False,
            "post_merge_escape_unknown": False,
        },
    ]

    tel_worker_a = {
        "provider": "provider-a",
        "model": "coder-flash-4",
        "role": "worker",
        "roles": ["worker"],
        "calls": 420 * scale,
        "errors": 2 * scale,
        "error_rate": 0.0048,
        "sessions": 18 * scale,
        "ttft_p50_ms": 1420.0,
        "ttft_p90_ms": 3840.0,
        "decode_tps_p50": 168.4,
        "decode_tps_mean": 162.1,
        "cache_hit_pct": 92.6,
        "input_tokens": 1_850_000 * scale,
        "output_tokens": 390_000 * scale,
        "cached_tokens": 23_100_000 * scale,
        "cost_usd": 0.0,
        "avg_tokens_per_turn": 60333.0,
        "series": _series(65 * scale, 1420.0, 168.4, 0.004),
    }
    tel_worker_b = {
        "provider": "provider-b",
        "model": "glm-coder-5",
        "role": "worker",
        "roles": ["worker"],
        "calls": 310 * scale,
        "errors": 4 * scale,
        "error_rate": 0.0129,
        "sessions": 11 * scale,
        "ttft_p50_ms": 2180.0,
        "ttft_p90_ms": 6120.0,
        "decode_tps_p50": 118.6,
        "decode_tps_mean": 114.9,
        "cache_hit_pct": 89.4,
        "input_tokens": 1_420_000 * scale,
        "output_tokens": 265_000 * scale,
        "cached_tokens": 11_980_000 * scale,
        "cost_usd": 0.0,
        "avg_tokens_per_turn": 44080.0,
        "series": _series(48 * scale, 2180.0, 118.6, 0.012),
    }
    tel_lead = {k: v for k, v in leads[0].items() if not k.startswith("overseen_")}

    overall = [
        {**tel_worker_a, "role": "all"},
        {**tel_worker_b, "role": "all"},
        {**tel_lead, "role": "all"},
    ]
    by_role = [tel_worker_a, tel_worker_b, tel_lead]

    total_calls = sum(r["calls"] for r in overall)
    total_errors = sum(r["errors"] for r in overall)
    demo_accepted_outcomes = 12 * scale
    demo_worker_hours = 72.0
    demo_cost = round(1.84 * scale, 2)
    demo_policy = {
        "source_revision": "demo-policy-r1",
        "experimental_arm": "control",
        "source": "demo",
        "available": True,
    }
    demo_candidate_total = sum(w["beads"] for w in workers)
    demo_generated_at = now_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    demo_coverage = _build_coverage_status(
        window=window,
        generated_at=demo_generated_at,
        coverage_inputs={
            "coverage_status": None,
            "quality_raw": None,
            "quality_block": {"schema": "fleet-quality/v1", "status": "known", "fleet": {}},
            "hours": {
                "schema": "fleet-hours/v1",
                "status": "known",
                "value": demo_worker_hours,
                "coverage": {"known": demo_candidate_total, "total": demo_candidate_total},
            },
            "acceptance": {
                "status": "known",
                "value": demo_accepted_outcomes,
                "coverage": {"known": demo_candidate_total, "total": demo_candidate_total},
            },
            "pricing": {
                "status": "known",
                "value": demo_cost,
                "coverage": {"known": 1, "total": 1},
            },
            "lead_attribution": {
                "status": "known",
                "value": "clean_100",
                "coverage": {"known": demo_candidate_total, "total": demo_candidate_total},
            },
            "worker_hours_scalar": demo_worker_hours,
            "worker_hours_scalar_present": True,
            "accepted_outcomes_scalar": demo_accepted_outcomes,
            "accepted_outcomes_scalar_present": True,
            "window_merged": demo_accepted_outcomes,
            "window_merged_source": "demo",
            "unfinalized": False,
            "lead_attribution_ambiguous": False,
            "lead_attribution_evidence": True,
            "pairing_worker_hours": None,
            "pairing_worker_sessions": None,
            "ledger_merge_hours": None,
        },
        candidate_total=demo_candidate_total,
        summary_unsupported_schema=False,
        routing_total_cost_usd=demo_cost,
    )
    demo_dims = demo_coverage["dimensions"]
    demo_economics = _compute_policy_economics(
        accepted_outcomes=demo_accepted_outcomes,
        accepted_outcomes_verified=True,
        accepted_outcomes_proxy=None,
        acceptance_status=demo_dims["acceptance"]["status"],
        acceptance_reason=demo_dims["acceptance"].get("reason"),
        unfinalized=False,
        lead_attribution_ambiguous=False,
        total_cost_usd=demo_cost,
        pricing_verified=True,
        pricing_status=demo_dims["pricing"]["status"],
        pricing_reason=demo_dims["pricing"].get("reason"),
        worker_cost_usd=round(demo_cost * 0.8, 2),
        total_requests=total_calls,
        worker_hours=demo_worker_hours,
        worker_hours_verified=True,
        worker_hours_proxy=None,
        worker_hours_status=demo_dims["worker_hours"]["status"],
        worker_hours_reason=demo_dims["worker_hours"].get("reason"),
    )
    return {
        "window": window,
        "generated_at": demo_generated_at,
        "cached": False,
        "demo": True,
        "policy": demo_policy,
        "policy_economics": demo_economics,
        "coverage_status": demo_coverage,
        "sources": {
            "ledger": {
                "configured": True,
                "path": "~/.local/state/amaryl/evals-ledger.jsonl",
                "row_count": sum(w["beads"] for w in workers),
                "total_rows": sum(w["beads"] for w in workers),
            },
            "routing": {
                "configured": True,
                "path": "~/.local/state/amaryl/evals-routing",
                "files_scanned": len(bucket_grid),
            },
        },
        "summary": {
            "active_models": len(overall),
            "worker_models": 2,
            "lead_models": 1,
            "total_calls": total_calls,
            "total_errors": total_errors,
            "error_rate": round(total_errors / total_calls, 4) if total_calls > 0 else 0.0,
            "total_beads": sum(w["beads"] for w in workers),
            "merged_beads": sum(w["merged"] for w in workers),
            "worker_first_pass_pct": 82.6,
            "substantial_first_pass_pct": 81.8,
            "median_ttft_ms": 1840.0,
            "median_decode_tps": 154.2,
            "canary_status": "PASS",
            "total_cost_usd": round(1.84 * scale, 2),
        },
        "workers": workers,
        "workers_by_repo": [r for w in workers for r in w["by_repo"]],
        "leads": leads,
        "capacity": {
            "window": window,
            "configured": True,
            "files_scanned": len(bucket_grid),
            "providers": [
                {
                    "provider": "provider-a",
                    "peak_inflight": 4,
                    "rate_limit_429_count": 1,
                    "upstream_error_count": 0,
                    "pace": 0.82,
                },
                {
                    "provider": "provider-b",
                    "peak_inflight": 2,
                    "rate_limit_429_count": 0,
                    "upstream_error_count": 1,
                    "pace": 1.15,
                },
            ],
        },
        "telemetry": {
            "overall": overall,
            "by_role": by_role,
        },
        **_demo_projection_sections(window),
    }


def _demo_projection_sections(window: str) -> dict[str, Any]:
    """Synthetic versioned-projection sections for `--demo` previews and UI smoke checks."""
    sections = _parse_projection_sections(
        {
            "coverage": {
                "repos_declared": 3,
                "repos_covered": 3,
                "pending_unknown": 2,
                "repos": [{"repo": "repo-a", "pr_count": 24, "pending_unknown": 1}, {"repo": "repo-b", "pr_count": 17, "pending_unknown": 1}, {"repo": "repo-c", "pr_count": 11}],
            },
            "quality": {
                "schema": "fleet-quality/v1",
                "layers": ["churn", "defects", "ic_drift", "steering"],
                "window": window,
                "status": "ok",
                "fleet": {
                    "churn_7d_pct": 13.2,
                    "churn_7d_fix_pct": 2.4,
                    "churn_7d_finalized_rows": 22,
                    "lead_defect_escape_rate": 0.08,
                    "ic_drift_call_ratio": 0.06,
                    "founder_steering_per_10_beads": 1.25,
                },
                "by_worker_model": {
                    "provider-a/coder-flash-4": {"churn_7d_pct": 11.4, "churn_7d_fix_pct": 1.9, "churn_7d_finalized_rows": 15},
                    "provider-b/glm-coder-5": {"churn_7d_pct": 22.6, "churn_7d_fix_pct": 4.8, "churn_7d_finalized_rows": 7},
                },
            },
            "weekly_report": {
                "schema_version": "fleet-weekly-report/v1",
                "report_id": "fleet-weekly-demo",
                "window_start": (datetime.now(timezone.utc) - timedelta(days=7)).strftime("%Y-%m-%d"),
                "window_end": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
                "products": ["repo-a", "repo-b", "repo-c"],
                "questions": [
                    {"number": 1, "evidence_metric_ids": ["pr.clean_merge_at_merge"], "answer_ref": "bead:demo-q1", "answer": "Clean merges improved week over week."},
                    {"number": 2, "evidence_metric_ids": ["pr.tier_a_regression_charged"], "answer_ref": "bead:demo-q2", "answer": "No charged regressions this week."},
                    {"number": 3, "evidence_metric_ids": ["pr.first_pass_clean"], "answer_ref": "bead:demo-q3"},
                    {"number": 4, "evidence_metric_ids": ["orch.paired_turns"], "answer_ref": "bead:demo-q4"},
                    {"number": 5, "evidence_metric_ids": ["orch.paired_duration_s"], "answer_ref": "bead:demo-q5"},
                ],
                "metric_rows": [
                    {"metric_id": "pr.clean_merge_at_merge", "product": "repo-a", "kind": "rate", "n": 40, "numerator": 31, "denominator": 40, "verdict": "improved"},
                    {"metric_id": "pr.clean_merge_at_merge", "product": "repo-b", "kind": "rate", "n": 40, "numerator": 28, "denominator": 40, "verdict": "no_change"},
                    {"metric_id": "pr.clean_merge_at_merge", "product": "repo-c", "kind": "rate", "n": 0, "numerator": 0, "denominator": 0, "verdict": "unavailable", "missing_cohort": "unavailable", "missing_count": 40},
                ],
                "founder_questions": [
                    {"question_id": "fq-1", "raised_by_metric": "pr.clean_merge_at_merge", "question_ref": "bead:demo-fq1", "options_ref": "bead:demo-fq1", "recommendation_ref": "bead:demo-fq1", "consequential": True, "status": "unresolved"},
                    {"question_id": "fq-2", "raised_by_metric": "orch.paired_turns", "question_ref": "bead:demo-fq2", "options_ref": "bead:demo-fq2", "recommendation_ref": "bead:demo-fq2", "consequential": True, "status": "unresolved"},
                ],
                "founder_questions_cap": 5,
                "founder_questions_deferred_count": 1,
            },
            "behavioral_findings": {
                "schema": "dx-behavioral-scan/1",
                "engine": "inspect-scout",
                "scan_id": "demo-scan",
                "complete": False,
                "transcripts": 18,
                "sources": [{"kind": "opencode_db", "available": 10, "scanned": 10}, {"kind": "agy", "available": 8, "scanned": 8}, {"kind": "transcripts", "available": 4, "scanned": 0}],
                "findings": [
                    {"scanner": "objective_drift", "polarity": "neg", "value": True},
                    {"scanner": "objective_drift", "polarity": "neg", "value": False},
                    {"scanner": "failed_recovery", "polarity": "neg", "value": True},
                    {"scanner": "verification_quality", "polarity": "neg", "value": False},
                    {"scanner": "successful_autonomy", "polarity": "pos", "value": True},
                    {"scanner": "successful_autonomy", "polarity": "pos", "value": False},
                ],
                "warnings": ["transcripts: source unavailable on the owning host"],
            },
            "pairing": {
                "window": window,
                "sessions": {
                    "lead": {"sessions": 14, "turns_total": 210, "duration_s_total": 86400.0},
                    "agy": {"sessions": 9, "turns_total": None, "duration_s_total": 12600.0, "unknown_event_count": 9},
                    "worker": {"sessions": 46, "turns": 1120, "duration_s": 259200.0},
                },
            },
        },
        window=window,
    )
    banners = [
        {"source": "weekly_report", "reason": "demo", "detail": "Demo projection: repo-c cohort unavailable this week."},
        {"source": "behavioral_findings:transcripts", "reason": "source_unavailable", "detail": "Transcript source 'transcripts' unavailable or scanned 0 sessions on the owning host."},
        {"source": "pairing", "reason": "unknown_event_count", "detail": "agy event counts unavailable for 9 session(s); turns shown as —."},
    ]
    return {
        "coverage_banners": banners,
        "weekly_report": sections["weekly_report"],
        "founder_questions": sections["founder_questions"],
        "founder_questions_cap": sections["founder_questions_cap"],
        "founder_questions_deferred_count": sections["founder_questions_deferred_count"],
        "behavioral_findings": sections["behavioral_findings"],
        "pairing": sections["pairing"],
        "coverage": sections["coverage"],
        "projection_warnings": sections["warnings"],
    }


@dataclass
class _CacheEntry:
    at: float
    payload: dict[str, Any]
    refreshing: bool = False
    done_event: threading.Event | None = None


class EvalsTracker:
    """Thread-safe SWR cache over read-only Magpie routing telemetry & code-quality ledger.

    Requests for a window are single-flight (concurrent callers share one build), and expired
    snapshots are served stale immediately while one background thread revalidates. Only the
    very first cold call for a window blocks.
    """

    def __init__(
        self,
        cfg: BoardConfig,
        *,
        clock: Callable[[], float] = time.monotonic,
        now_fn: Callable[[], datetime] | None = None,
    ) -> None:
        self.cfg = cfg
        self._clock = clock
        self._now_fn = now_fn
        self._lock = threading.Lock()
        self._cache: dict[str, _CacheEntry] = {}
        self._epoch = 0

    def invalidate(self) -> None:
        with self._lock:
            self._cache.clear()
            self._epoch += 1

    def wait_for_refresh(self, *, window: str = DEFAULT_WINDOW, timeout: float = 5.0) -> bool:
        """Wait for an in-flight refresh of `window` to finish; returns False when none is cached."""
        win = validate_window(window)
        with self._lock:
            entry = self._cache.get(win)
            if entry is None:
                return False
            if not entry.refreshing:
                return True
            event = entry.done_event
        if event is not None:
            event.wait(timeout=timeout)
        with self._lock:
            latest = self._cache.get(win)
            return latest is not None and not latest.refreshing

    def snapshot(self, *, window: str = DEFAULT_WINDOW, force: bool = False) -> dict[str, Any]:
        win = validate_window(window)
        ttl = max(5, int(self.cfg.evals_cache_ttl_seconds or DEFAULT_CACHE_TTL_SECONDS))
        entry: _CacheEntry | None = None
        prior_copy: dict[str, Any] | None = None
        use_background = False
        epoch = self._epoch

        while True:
            wait_event: threading.Event | None = None
            now_m = self._clock()
            with self._lock:
                existing = self._cache.get(win)
                has_cached = existing is not None and bool(existing.payload)
                fresh = has_cached and (now_m - existing.at) < ttl  # type: ignore[union-attr]
                if not force and fresh:
                    return {**existing.payload, "cached": True}  # type: ignore[union-attr]
                if existing is not None and existing.refreshing:
                    if has_cached and not force:
                        return {**existing.payload, "cached": True}
                    wait_event = existing.done_event
                else:
                    if existing is None:
                        existing = _CacheEntry(at=float("-inf"), payload={})
                        self._cache[win] = existing
                    entry = existing
                    entry.refreshing = True
                    entry.done_event = threading.Event()
                    prior_copy = dict(entry.payload) if has_cached else None
                    use_background = has_cached and not force
                    epoch = self._epoch
                    break
            # Another caller owns the single-flight refresh; wait and re-check cache state.
            if wait_event is not None:
                wait_event.wait(timeout=120.0)

        assert entry is not None

        def _execute() -> dict[str, Any]:
            try:
                now_dt = self._now_fn() if self._now_fn is not None else None
                latest = build_evals_snapshot(self.cfg, window=win, now=now_dt)
                latest["cached"] = False
                with self._lock:
                    if self._epoch == epoch:
                        entry.payload = latest
                        entry.at = self._clock()
                        return dict(latest)
                return dict(latest)
            except Exception:
                with self._lock:
                    if self._epoch == epoch:
                        entry.at = self._clock()
                if prior_copy is not None and self._epoch == epoch:
                    return {**prior_copy, "cached": True}
                raise
            finally:
                with self._lock:
                    entry.refreshing = False
                    ev = entry.done_event
                    if ev is not None:
                        ev.set()

        if use_background and prior_copy is not None:
            threading.Thread(target=_execute, daemon=True).start()
            return {**prior_copy, "cached": True}
        return _execute()
