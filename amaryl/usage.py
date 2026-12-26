"""Normalized quota/usage & compute telemetry reader for Amaryl.

Covers:
1. Local quota-gateway provider quotas (PII/emails stripped, % left normalized)
2. Antigravity CLI (`agy usage --json`) quota buckets
3. Local host resources (RAM, CPU load, Disk)
4. Colab Compute Units & worker-pool slot utilization + 24h burn
5. Cloudflare Workers / Durable Objects / Workflows monthly usage (GraphQL Analytics API)
6. Sailbox active sandboxes + optional local run/cost telemetry
7. Compact logins health summary (agy, OpenCode, gateway providers)

Thread safety: `_lock` only guards in-memory cache metadata and is NEVER held
across network, subprocess, or disk I/O. Remote APIs use 5-minute SWR caching;
local host/pool telemetry uses 20-second caching.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Mapping

import httpx

from .agy_accounts import read_active_account_id, resolve_active_account, resolve_agy_bin, safe_account_label
from .backend import parse_time, stamp_now
from .config import AgyAccountConfig, BoardConfig, validate_agy_app_data_dir
from .magpie_providers import (
    PROVIDERS_FILE,
    SERVED_FILE,
    USAGE_FILE,
    UsageRollupReader,
    _provider_label,
    read_magpie_groups,
    read_magpie_providers,
    read_magpie_served,
)

def _files_sig(gdir: Path, names: tuple[str, ...]) -> tuple[tuple[int, int], ...]:
    """``((mtime_ns, size), ...)`` per file; ``(-1, -1)`` for a missing file. Cheap cache key, no I/O beyond stat."""
    sig: list[tuple[int, int]] = []
    for name in names:
        try:
            st = (gdir / name).stat()
            sig.append((int(st.st_mtime_ns), int(st.st_size)))
        except OSError:
            sig.append((-1, -1))
    return tuple(sig)


_PROVIDER_META: dict[str, tuple[str, int, bool]] = {
    # provider_id -> (short_label, sort_rank, default_primary_in_compact_view)
    "claude": ("Claude", 10, True),
    "openai": ("OpenAI", 20, True),
    "gemini": ("Gemini", 30, True),
    "codex": ("Codex", 40, False),
    "vercel": ("Vercel", 50, False),
    "copilot": ("Copilot", 60, False),
    "commandcode": ("CommandCode", 70, False),
    "kiro": ("Kiro", 80, False),
    "zcode": ("ZCode", 90, False),
    "fireworks-nexus": ("Fireworks Nexus", 100, False),
}

_WINDOW_LABEL_MAP: dict[str, tuple[str, str]] = {
    "5 hours": ("5h", "5h"),
    "5h": ("5h", "5h"),
    "7 days": ("7d", "7d"),
    "weekly": ("7d", "7d"),
    "month": ("mo", "Mo"),
    "credits": ("cr", "Cr"),
}

_POOL_TAIL_BYTES = 1_048_576
_SAILBOX_ACTIVE_STATES = frozenset({"active", "running", "ready", "booting", "starting"})


def _parse_iso(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.startswith("1970-01-01"):
        return None
    try:
        # Handle fractional seconds >6 digits (Go nanosecond timestamps)
        if "." in text:
            head, tail = text.split(".", 1)
            tz_pos = max(tail.find("Z"), tail.find("+"), tail.find("-"))
            if tz_pos > 6:
                text = f"{head}.{tail[:6]}{tail[tz_pos:]}"
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _parse_any_ts(raw: Any) -> datetime | None:
    """Parse epoch seconds/milliseconds or ISO-8601 strings to UTC datetime."""
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        val = float(raw)
        if val <= 0:
            return None
        if val >= 1_000_000_000_000:
            val /= 1000.0
        try:
            return datetime.fromtimestamp(val, tz=timezone.utc)
        except (OverflowError, OSError, ValueError):
            return None
    text = str(raw).strip()
    if not text:
        return None
    try:
        num = float(text)
    except ValueError:
        num = None
    if num is not None and num > 1_000_000_000:
        return _parse_any_ts(num)
    dt = _parse_iso(text)
    if dt is not None:
        return dt
    return parse_time(text)


def _clean_reset(raw: Any) -> str:
    dt = _parse_iso(raw)
    if dt is None:
        return ""
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _clamp_pct(val: float) -> int:
    return max(0, min(100, int(round(val))))


def _pid_alive(pid: Any) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def _resolve_agy_bin(cfg: BoardConfig) -> str | None:
    return resolve_agy_bin(cfg)


def _resolve_secret(
    *,
    env_names: tuple[str, ...] = (),
    direct_value: str = "",
    file_path: Path | None = None,
    cmd: list[str] | None = None,
) -> str:
    """Resolve an optional secret from env, literal config, 0600 file, or command stdout."""
    for name in env_names:
        val = (os.environ.get(name) or "").strip()
        if val:
            return val
    if (direct_value or "").strip():
        return direct_value.strip()
    if file_path is not None:
        try:
            p = file_path.expanduser()
            if p.is_file():
                text = p.read_text(encoding="utf-8").strip()
                if text:
                    return text
        except OSError:
            pass
    if cmd:
        try:
            proc = subprocess.run(
                cmd,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            if proc.returncode == 0:
                text = (proc.stdout or "").strip()
                if text:
                    return text.splitlines()[0].strip()
        except (OSError, subprocess.SubprocessError):
            pass
    return ""


def _sanitize_error(exc_or_msg: Any, limit: int = 120) -> str:
    text = str(exc_or_msg or "").replace("\n", " ").strip()
    return text[:limit]


_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_ACCOUNT_TOKEN_RE = re.compile(
    r"(?i)\b(?:account|acct|api[_-]?key|key|user|email|sub)\s*[:=]?\s+[A-Za-z0-9_.@-]{3,}"
)
# Standalone secret-shaped tokens (sk-..., acct-..., key-...) that survive the labelled pattern.
_SECRET_TOKEN_RE = re.compile(r"(?i)\b(?:sk|acct|key|token)[-_][A-Za-z0-9_-]{4,}\b")
_SPAN_RE = re.compile(
    r"^\s*(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w|months?|mos?|mo)\s*$",
    re.I,
)
_UNIT_SECONDS = {
    "s": 1.0, "sec": 1.0, "secs": 1.0, "second": 1.0, "seconds": 1.0,
    "m": 60.0, "min": 60.0, "mins": 60.0, "minute": 60.0, "minutes": 60.0,
    "h": 3600.0, "hr": 3600.0, "hrs": 3600.0, "hour": 3600.0, "hours": 3600.0,
    "d": 86400.0, "day": 86400.0, "days": 86400.0,
    "w": 604800.0, "wk": 604800.0, "wks": 604800.0, "week": 604800.0, "weeks": 604800.0,
    "mo": 2592000.0, "mos": 2592000.0, "month": 2592000.0, "months": 2592000.0,
}
_KNOWN_WINDOW_SPANS = {
    "5h": 5 * 3600.0,
    "5 hours": 5 * 3600.0,
    "7d": 7 * 86400.0,
    "7 days": 7 * 86400.0,
    "weekly": 7 * 86400.0,
    "day": 86400.0,
    "daily": 86400.0,
    "month": 30 * 86400.0,
    "monthly": 30 * 86400.0,
}


def _sanitize_public_text(raw: Any, *, limit: int = 120) -> str:
    """Collapse whitespace and strip emails / account-key tokens from free text before it leaves the host."""
    text = str(raw or "").replace("\n", " ").strip()
    text = _EMAIL_RE.sub("[redacted]", text)
    text = _ACCOUNT_TOKEN_RE.sub("[redacted]", text)
    text = _SECRET_TOKEN_RE.sub("[redacted]", text)
    return text[:limit]


def _sanitize_public_identifier(raw: Any, *, limit: int = 64) -> str:
    text = str(raw or "").strip()
    if not text:
        return ""
    text = _EMAIL_RE.sub("", text).strip()
    if "@" in text:
        return ""
    return text[:limit]


def _provider_id_from_notice(raw: Any) -> tuple[str, bool]:
    """Extract a PII-safe provider id from a notice key, stripping `@account` suffixes first.

    Returns `(provider, drop)`. Bare email addresses are dropped; compound keys such as
    `provider@account@domain` collapse to the provider prefix before the first `@`.
    """
    text = str(raw or "").strip()
    if not text:
        return "", False
    if "/" in text:
        text = text.split("/", 1)[0].strip()
    if not text:
        return "", True
    if _EMAIL_RE.fullmatch(text):
        return "", True
    if "@" in text:
        text = text.split("@", 1)[0].strip()
        if not text or _EMAIL_RE.fullmatch(text):
            return "", True
    clean = _sanitize_public_identifier(text, limit=64)
    if not clean:
        return "", True
    return clean, False


def parse_span_seconds(raw: Any) -> float | None:
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        val = float(raw)
        if val <= 0:
            return None
        if val > 1_000_000:
            val /= 1000.0
        return val
    if isinstance(raw, dict):
        for key in ("span", "duration", "seconds", "window", "value"):
            if key in raw:
                parsed = parse_span_seconds(raw.get(key))
                if parsed is not None:
                    return parsed
        return None
    text = str(raw).strip().lower()
    if not text:
        return None
    alias = {"weekly": 7 * 86400.0, "daily": 86400.0, "monthly": 30 * 86400.0}
    if text in alias:
        return alias[text]
    match = _SPAN_RE.match(text)
    if not match:
        return None
    amount = float(match.group(1))
    mult = _UNIT_SECONDS.get(match.group(2).lower())
    if mult is None or amount <= 0:
        return None
    return amount * mult


def _quota_window_span_seconds(
    quota: dict[str, Any],
    raw_windows: list[Any],
    win_index: int,
    window_name: str,
    window: dict[str, Any],
) -> float | None:
    direct = parse_span_seconds(window.get("span"))
    if direct is not None:
        return direct
    candidates: list[tuple[str, Any]] = []
    for source in (window.get("spans"), quota.get("spans")):
        if isinstance(source, list):
            for item in source:
                candidates.append(("", item))
        elif isinstance(source, dict):
            for key, item in source.items():
                candidates.append((str(key), item))
    wname = window_name.strip().lower()
    wid = str(window.get("id") or "").strip().lower()
    positional: list[float | None] = []
    for key, item in candidates:
        name = ""
        span_val: Any = item
        if isinstance(item, dict):
            name = str(item.get("name") or item.get("label") or item.get("id") or item.get("window") or "").strip()
            span_val = item.get("span")
            if span_val is None:
                span_val = item.get("duration")
            if span_val is None:
                span_val = item.get("seconds")
        parsed = parse_span_seconds(span_val)
        positional.append(parsed)
        names = {n.strip().lower() for n in (key, name, wname, wid) if n and n.strip()}
        if parsed is not None and (wname in names or wid in names):
            return parsed
    if len(positional) == len(raw_windows) and 0 <= win_index < len(positional):
        if positional[win_index] is not None:
            return positional[win_index]
    known = _KNOWN_WINDOW_SPANS.get(wname)
    if known is not None:
        return known
    for segment in wname.split("·"):
        seg = segment.strip()
        if seg and seg != wname:
            parsed_segment = parse_span_seconds(seg)
            if parsed_segment is not None:
                return parsed_segment
    return None


def _compute_burn_pace(
    used_pct: float,
    resets_at: datetime | None,
    span_seconds: float | None,
    now: datetime,
) -> float | None:
    if resets_at is None or span_seconds is None or span_seconds <= 0:
        return None
    elapsed_fraction = 1.0 - (resets_at - now).total_seconds() / span_seconds
    if elapsed_fraction <= 0:
        return None
    elapsed_fraction = min(1.0, elapsed_fraction)
    elapsed_pct = elapsed_fraction * 100.0
    if elapsed_pct <= 0:
        return None
    return round(used_pct / elapsed_pct, 2)


def _iter_notice_entries(raw: Any) -> list[tuple[str, dict[str, Any]]]:
    """Normalize list / wrapped / provider-keyed notice files into `(dict_key, entry)` pairs."""
    if isinstance(raw, list):
        return [("", item) for item in raw if isinstance(item, dict)]
    if not isinstance(raw, dict):
        return []
    for wrapper in ("notices", "limits", "lockouts", "items", "entries", "rests"):
        val = raw.get(wrapper)
        if isinstance(val, list):
            return [("", item) for item in val if isinstance(item, dict)]
        if isinstance(val, dict):
            return [(str(k), v) for k, v in val.items() if isinstance(v, dict)]
    entry_keys = ("provider", "provider_id", "key", "model", "why", "reason", "status", "until")
    if any(k in raw for k in entry_keys):
        return [("", raw)]
    return [(str(k), v) for k, v in raw.items() if isinstance(v, dict)]


def _read_limit_notices(gateway_dir: Path, *, now: datetime) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    seen: set[tuple[str, str, str, str, str]] = set()
    for filename in ("limit-notices.json", "rests.json"):
        path = gateway_dir / filename
        if not path.is_file():
            continue
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError):
            continue
        for dict_key, entry in _iter_notice_entries(raw):
            if entry.get("active") is False:
                continue
            status = _sanitize_public_text(
                entry.get("status") if entry.get("status") is not None else entry.get("state"),
                limit=40,
            )
            if status.lower() in {"inactive", "resolved", "cleared", "expired", "ok", "none", "closed"}:
                continue
            until_raw = (
                entry.get("until")
                if entry.get("until") is not None
                else (
                    entry.get("expires_at")
                    if entry.get("expires_at") is not None
                    else (entry.get("expiry") if entry.get("expiry") is not None else entry.get("expires"))
                )
            )
            until_dt = _parse_any_ts(until_raw) if until_raw is not None else None
            if until_dt is not None and until_dt <= now:
                continue
            raw_provider = (
                entry.get("provider")
                or entry.get("provider_id")
                or entry.get("key")
                or dict_key
                or ""
            )
            provider, drop = _provider_id_from_notice(raw_provider)
            if drop:
                continue
            raw_model = str(entry.get("model") or entry.get("served") or "").strip()
            if "@" in raw_model:
                continue
            model = _sanitize_public_identifier(raw_model, limit=80)
            if not provider and not model:
                continue
            why_raw = entry.get("why")
            if why_raw is None:
                why_raw = entry.get("reason")
            if why_raw is None:
                why_raw = entry.get("message")
            if why_raw is None:
                why_raw = entry.get("error")
            if why_raw is None:
                why_raw = "quota lockout"
            why = _sanitize_public_text(why_raw, limit=160)
            if not status:
                code = entry.get("code") if entry.get("code") is not None else entry.get("status_code")
                status = _sanitize_public_text(code, limit=16) if code is not None else "active"
            if until_dt is not None:
                until = until_dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            else:
                until = _sanitize_public_text(until_raw, limit=40) if until_raw is not None else ""
            row = {
                "provider": provider,
                "model": model,
                "why": why,
                "status": status,
                "until": until,
            }
            dedupe_key = (provider, model, why, status, until)
            if dedupe_key in seen:
                continue
            seen.add(dedupe_key)
            out.append(row)
    out.sort(key=lambda item: (item["provider"], item["model"], item["why"]))
    return out


def _as_number(raw: Any) -> float | None:
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        return float(raw)
    if isinstance(raw, str):
        try:
            return float(raw.strip())
        except ValueError:
            return None
    return None


def _format_amount(value: float) -> str:
    if abs(value - round(value)) < 1e-9:
        return str(int(round(value)))
    return f"{value:.4f}".rstrip("0").rstrip(".")


def _clean_provider_balance(raw: Any) -> str:
    if raw is None or isinstance(raw, bool):
        return ""
    if isinstance(raw, (int, float)):
        return f"${float(raw):.2f}"
    return _sanitize_public_text(raw, limit=40)


def _parse_gateway_window(
    quota: dict[str, Any],
    raw_windows: list[Any],
    win_idx: int,
    window: Any,
    ref_now: datetime,
    primary_window_ids: set[str],
) -> dict[str, Any] | None:
    if not isinstance(window, dict) or window.get("text"):
        return None
    wname = str(window.get("name") or "").strip()
    if not wname:
        return None
    lower = wname.lower()
    if "·" in wname:
        base = wname.split("·", 1)[0].strip().lower()
        if base in _WINDOW_LABEL_MAP and _WINDOW_LABEL_MAP[base][0] in primary_window_ids:
            return None
    if lower in _WINDOW_LABEL_MAP:
        wid, wlabel = _WINDOW_LABEL_MAP[lower]
    else:
        wlabel = _sanitize_public_text(wname, limit=40)
        wid = re.sub(r"[^a-z0-9]+", "-", lower).strip("-")[:48] or "window"
    resets_raw = window.get("resetsAt")
    resets_dt = _parse_iso(resets_raw)
    used = _as_number(window.get("used"))
    amount = _as_number(window.get("amount"))
    limit = _as_number(window.get("limit"))
    unit = _sanitize_public_text(window.get("unit"), limit=16) if window.get("unit") is not None else ""
    window_unlimited = bool(window.get("unlimited")) or (
        bool(quota.get("unlimited")) and used is None and not (amount is not None and limit is not None and limit > 0)
    )
    has_amount = amount is not None and limit is not None and limit > 0
    display = ""
    if has_amount:
        explicit_display = window.get("display")
        if isinstance(explicit_display, str) and explicit_display.strip():
            display = _sanitize_public_text(explicit_display, limit=60)
        elif unit.upper() in {"USD", "$"}:
            display = f"${_format_amount(amount)} / ${_format_amount(limit)}"
            if unit and unit != "$":
                display += f" {unit}"
        else:
            display = f"{_format_amount(amount)} / {_format_amount(limit)}"
            if unit:
                display += f" {unit}"
    span_seconds = _quota_window_span_seconds(quota, raw_windows, win_idx, wname, window)
    win_out: dict[str, Any]
    if used is not None:
        used_pct = _clamp_pct(used)
        win_out = {
            "id": wid,
            "label": wlabel,
            "left_pct": 100 - used_pct,
            "used_pct": used_pct,
            "resets_at": _clean_reset(resets_raw),
            "pace": _compute_burn_pace(used_pct, resets_dt, span_seconds, ref_now),
        }
        if has_amount and display:
            win_out["display"] = display
            win_out["amount"] = amount
            win_out["limit"] = limit
            if unit:
                win_out["unit"] = unit
    elif has_amount:
        used_pct = _clamp_pct((amount / limit) * 100.0)
        win_out = {
            "id": wid,
            "label": wlabel,
            "left_pct": 100 - used_pct,
            "used_pct": used_pct,
            "resets_at": _clean_reset(resets_raw),
            "pace": _compute_burn_pace(used_pct, resets_dt, span_seconds, ref_now),
            "display": display,
            "amount": amount,
            "limit": limit,
        }
        if unit:
            win_out["unit"] = unit
    elif window_unlimited:
        win_out = {
            "id": wid,
            "label": wlabel,
            "left_pct": 100,
            "used_pct": 0,
            "resets_at": _clean_reset(resets_raw),
            "pace": None,
            "unlimited": True,
        }
    else:
        return None
    if window_unlimited:
        win_out["unlimited"] = True
    if window.get("display") and isinstance(window.get("display"), str) and "display" not in win_out:
        win_out["display"] = _sanitize_public_text(window["display"], limit=60)
    return win_out


def read_gateway_usage(
    gateway_dir: Path,
    *,
    label: str = "Gateway",
    primary_providers: list[str] | None = None,
    stale_hours: int = 36,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Read active local quota-gateway provider quotas from disk (PII/emails stripped, % left normalized)."""
    clean_label = (label or "Gateway").strip() or "Gateway"
    ref_now = now or datetime.now(timezone.utc)
    if not gateway_dir.is_dir():
        return {
            "available": False,
            "label": clean_label,
            "gateway_alive": False,
            "version": "",
            "providers": [],
            "limit_notices": [],
            "burn_pace": None,
        }

    gateway_alive = False
    version = ""
    gw_path = gateway_dir / "gateway.json"
    if gw_path.is_file():
        try:
            gw = json.loads(gw_path.read_text(encoding="utf-8"))
            if isinstance(gw, dict):
                gateway_alive = _pid_alive(gw.get("pid"))
                version = str(gw.get("version") or "").strip()
        except (OSError, json.JSONDecodeError):
            pass

    limit_notices = _read_limit_notices(gateway_dir, now=ref_now)
    quotas_path = gateway_dir / "quotas.json"
    if not quotas_path.is_file():
        return {
            "available": gateway_alive,
            "label": clean_label,
            "gateway_alive": gateway_alive,
            "version": version,
            "providers": [],
            "limit_notices": limit_notices,
            "burn_pace": None,
        }

    try:
        raw = json.loads(quotas_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {
            "available": False,
            "label": clean_label,
            "gateway_alive": gateway_alive,
            "version": version,
            "providers": [],
            "limit_notices": limit_notices,
            "burn_pace": None,
        }
    if not isinstance(raw, dict):
        return {
            "available": False,
            "label": clean_label,
            "gateway_alive": gateway_alive,
            "version": version,
            "providers": [],
            "limit_notices": limit_notices,
            "burn_pace": None,
        }

    cutoff = ref_now - timedelta(hours=max(1, stale_hours))
    primary_set = {p.strip().lower() for p in (primary_providers or []) if p.strip()}

    # Group every fresh entry per provider so plan + separate prepaid-balance entries merge
    # onto one card (never expose raw email/account identifiers).
    grouped: dict[str, list[dict[str, Any]]] = {}
    for key, entry in raw.items():
        if not isinstance(key, str) or not isinstance(entry, dict):
            continue
        provider_id = _sanitize_public_identifier(key.split("/", 1)[0].strip().lower(), limit=48)
        if not provider_id or provider_id == "antigravity":
            continue
        at_dt = _parse_iso(entry.get("at"))
        if at_dt is None or at_dt < cutoff:
            continue
        quota = entry.get("quota")
        if not isinstance(quota, dict):
            continue
        raw_windows = quota.get("windows")
        if not isinstance(raw_windows, list):
            raw_windows = []
        primary_window_ids: set[str] = set()
        for candidate in raw_windows:
            if not isinstance(candidate, dict):
                continue
            cname = str(candidate.get("name") or "").strip()
            if cname and "·" not in cname and cname.lower() in _WINDOW_LABEL_MAP:
                primary_window_ids.add(_WINDOW_LABEL_MAP[cname.lower()][0])
        windows: list[dict[str, Any]] = []
        seen_window_ids: set[str] = set()
        for win_idx, w in enumerate(raw_windows):
            parsed_window = _parse_gateway_window(quota, raw_windows, win_idx, w, ref_now, primary_window_ids)
            if parsed_window is None:
                continue
            base_id = parsed_window["id"]
            suffix = 2
            while parsed_window["id"] in seen_window_ids:
                parsed_window["id"] = f"{base_id}-{suffix}"
                suffix += 1
            seen_window_ids.add(parsed_window["id"])
            windows.append(parsed_window)
        grouped.setdefault(provider_id, []).append({
            "at": at_dt,
            "windows": windows,
            "name": _sanitize_public_text(quota.get("name"), limit=40) if quota.get("name") else "",
            "plan": _sanitize_public_text(quota.get("plan"), limit=40) if quota.get("plan") else "",
            "balance": _clean_provider_balance(quota.get("balance")),
            "unlimited": bool(quota.get("unlimited")),
        })

    providers_with_ids: list[tuple[str, dict[str, Any]]] = []
    for provider_id, entries in grouped.items():
        entries_sorted = sorted(entries, key=lambda item: item["at"], reverse=True)
        window_entry = next((item for item in entries_sorted if item["windows"]), None)
        if window_entry is None:
            continue
        meta = _PROVIDER_META.get(provider_id)
        if meta:
            provider_label = meta[0]
        else:
            freshest_name = next((item["name"] for item in entries_sorted if item["name"]), "")
            provider_label = freshest_name or provider_id.title()
        if primary_set:
            primary = provider_id in primary_set
        else:
            primary = meta[2] if meta else False
        windows = window_entry["windows"]
        unlimited = any(item["unlimited"] for item in entries_sorted) or all(
            w.get("unlimited") for w in windows
        )
        out_row: dict[str, Any] = {
            "id": provider_id,
            "label": provider_label,
            "primary": primary,
            "updated_at": max(item["at"] for item in entries).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "windows": windows,
        }
        plan = next((item["plan"] for item in entries_sorted if item["plan"]), "")
        balance = next((item["balance"] for item in entries_sorted if item["balance"]), "")
        if plan:
            out_row["plan"] = plan
        if balance:
            out_row["balance"] = balance
        if unlimited:
            out_row["unlimited"] = True
        providers_with_ids.append((provider_id, out_row))

    order_map = {pid: idx for idx, pid in enumerate(primary_providers or [])}
    providers_with_ids.sort(
        key=lambda kv: (
            order_map.get(kv[0], 100 + _PROVIDER_META.get(kv[0], ("", 999, False))[1]),
            kv[0],
        )
    )
    providers = [row for _, row in providers_with_ids]
    paces = [w["pace"] for p in providers for w in p["windows"] if w.get("pace") is not None]
    return {
        "available": bool(providers or gateway_alive),
        "label": clean_label,
        "gateway_alive": gateway_alive,
        "version": version,
        "providers": providers,
        "limit_notices": limit_notices,
        "burn_pace": max(paces) if paces else None,
    }


def _assert_agy_usage_zero_turn(data: Any, cmd: Any) -> None:
    """Reject an `agy usage --json` payload that ran a model turn instead of the local command."""
    if not isinstance(data, dict):
        return
    command_name = cmd.get("name") if isinstance(cmd, dict) else None
    if command_name is not None and str(command_name).strip().lower() != "usage":
        raise ValueError(f"Unexpected agy usage --json command: {str(command_name)[:40]}")
    usage = data.get("usage")
    spent_fields = (
        ("num_turns", data.get("num_turns")),
        ("usage.total_tokens", usage.get("total_tokens") if isinstance(usage, dict) else None),
    )
    for label, value in spent_fields:
        # Only a real number can spend a turn; an absent, null, or non-numeric field is not one.
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            raise ValueError(f"agy usage --json ran a model turn ({label} > 0); usage was not read")


def parse_agy_usage_json(stdout: str) -> dict[str, Any]:
    """Parse `agy usage --json` output into normalized % left groups."""
    data = json.loads(stdout)
    cmd = data.get("command") if isinstance(data, dict) else None
    # SAFETY: `agy usage --json` is a local read. When the CLI echoes its turn accounting, a
    # reply that spent a turn or tokens (or is not the `usage` command) is a model answer, and
    # must never be stored as quota data. Older CLIs omit these fields; that stays accepted.
    _assert_agy_usage_zero_turn(data, cmd)
    payload = cmd.get("data") if isinstance(cmd, dict) else None
    raw_groups = payload.get("groups") if isinstance(payload, dict) else None
    if not isinstance(raw_groups, list):
        raise ValueError("Unexpected agy usage --json structure")

    groups: list[dict[str, Any]] = []
    for grp in raw_groups:
        if not isinstance(grp, dict):
            continue
        raw_name = str(grp.get("name") or "").strip()
        if not raw_name:
            continue
        lower = raw_name.lower()
        if "gemini" in lower:
            gid, label, primary = "gemini", "Gemini", True
        elif "claude" in lower or "gpt" in lower:
            gid, label, primary = "3p", "Claude & GPT", False
        else:
            gid, label, primary = lower[:16], raw_name[:20], False

        buckets = grp.get("buckets") if isinstance(grp.get("buckets"), list) else []
        windows: list[dict[str, Any]] = []
        # Prefer 5h before weekly so short-horizon runway reads first
        order = {"5h": 0, "weekly": 1}
        sorted_buckets = sorted(
            [b for b in buckets if isinstance(b, dict)],
            key=lambda b: order.get(str(b.get("window") or "").lower(), 9),
        )
        for b in sorted_buckets:
            raw_win = str(b.get("window") or "").strip().lower()
            frac = b.get("remaining_fraction")
            if not isinstance(frac, (int, float)):
                continue
            wid, wlabel = _WINDOW_LABEL_MAP.get(raw_win, (raw_win[:12] or "lim", raw_win[:12] or "lim"))
            left_pct = _clamp_pct(float(frac) * 100.0)
            windows.append({
                "id": wid,
                "label": wlabel,
                "left_pct": left_pct,
                "used_pct": 100 - left_pct,
                "resets_at": _clean_reset(b.get("reset_time")),
            })
        if windows:
            groups.append({
                "id": gid,
                "label": label,
                "primary": primary,
                "windows": windows,
            })

    return {
        "available": bool(groups),
        "updated_at": stamp_now(),
        "stale": False,
        "error": "",
        "groups": groups,
    }


def _extract_agy_account_pcts(groups: list[dict[str, Any]]) -> dict[str, int | None]:
    gemini_5h: int | None = None
    gemini_weekly: int | None = None
    claude_5h: int | None = None
    claude_weekly: int | None = None
    for grp in groups:
        if not isinstance(grp, dict):
            continue
        gid = str(grp.get("id") or "").lower()
        windows = grp.get("windows") if isinstance(grp.get("windows"), list) else []
        win_map: dict[str, int] = {}
        for w in windows:
            if isinstance(w, dict) and isinstance(w.get("left_pct"), (int, float)):
                win_map[str(w.get("id") or "").lower()] = int(w["left_pct"])
        if gid == "gemini":
            gemini_5h = win_map.get("5h")
            gemini_weekly = win_map.get("7d")
        elif gid == "3p":
            claude_5h = win_map.get("5h")
            claude_weekly = win_map.get("7d")
    return {
        "gemini_5h_pct": gemini_5h,
        "gemini_weekly_pct": gemini_weekly,
        "claude_5h_pct": claude_5h,
        "claude_weekly_pct": claude_weekly,
    }


def _is_agy_auth_error(err: str) -> bool:
    low = (err or "").lower()
    return any(
        tok in low
        for tok in ("sign in", "not signed", "login", "auth", "token", "expired", "401")
    )


def poll_agy_usage_for_dir(
    agy_bin: str,
    *,
    app_data_dir: str = "",
    timeout: float = 10.0,
) -> dict[str, Any]:
    """Run unmodified `agy usage --json` for a specific ~/.gemini/<app_data_dir> profile.

    Never reads or opens token files directly; for non-default profiles creates an
    ephemeral 0700 temp HOME with symlinks to ~/.gemini/<app_data_dir> and ~/.config.
    """
    clean_dir = (app_data_dir or "").strip()
    if not clean_dir or clean_dir == "antigravity-cli":
        proc = subprocess.run(
            [agy_bin, "usage", "--json"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        if proc.returncode != 0 or not (proc.stdout or "").strip():
            raise RuntimeError((proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()[:160])
        return parse_agy_usage_json(proc.stdout)

    safe_dir = validate_agy_app_data_dir(clean_dir)
    real_home = Path.home()
    source_dir = real_home / ".gemini" / safe_dir
    if not source_dir.is_dir():
        raise RuntimeError("Not signed in (profile directory does not exist)")

    tmp_root = Path(tempfile.mkdtemp(prefix="amaryl-agy-usage-"))
    try:
        os.chmod(tmp_root, 0o700)
        tmp_gemini = tmp_root / ".gemini"
        tmp_gemini.mkdir(mode=0o700)
        os.symlink(source_dir, tmp_gemini / "antigravity-cli")
        real_cfg = real_home / ".config"
        if real_cfg.exists():
            os.symlink(real_cfg, tmp_root / ".config")
        env = dict(os.environ)
        env["HOME"] = str(tmp_root)
        proc = subprocess.run(
            [agy_bin, "usage", "--json"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
            check=False,
        )
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)

    if proc.returncode != 0 or not (proc.stdout or "").strip():
        raise RuntimeError((proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()[:160])
    return parse_agy_usage_json(proc.stdout)


def read_host_resources(
    *,
    label: str = "",
    disk_path: str = "",
    meminfo_path: Path | None = None,
    loadavg_fn: Callable[[], tuple[float, float, float]] | None = None,
    cpu_count_fn: Callable[[], int | None] | None = None,
    disk_usage_fn: Callable[[str | Path], Any] | None = None,
) -> dict[str, Any]:
    """Read local host RAM, CPU load, and disk metrics safely."""
    from . import host_status

    clean_label = (label or "").strip()
    if not clean_label:
        try:
            clean_label = socket.gethostname().split(".", 1)[0].strip()
        except OSError:
            clean_label = ""
    if not clean_label:
        clean_label = "Host"

    mem = host_status.read_memory_info(meminfo_path)
    if mem.get("available") and "used_gb" not in mem:
        mem = {
            **mem,
            "used_gb": round(max(0.0, float(mem.get("total_gb", 0.0)) - float(mem.get("free_gb", 0.0))), 1),
        }

    cores = 1
    try:
        raw_cores = (cpu_count_fn or os.cpu_count)()
        if isinstance(raw_cores, int) and raw_cores > 0:
            cores = raw_cores
    except OSError:
        cores = 1

    cpu: dict[str, Any] = {
        "available": False,
        "load_1m": 0.0,
        "load_5m": 0.0,
        "load_15m": 0.0,
        "cores": cores,
        "used_pct": 0,
    }
    try:
        l1, l5, l15 = (loadavg_fn or os.getloadavg)()
        cpu = {
            "available": True,
            "load_1m": round(float(l1), 2),
            "load_5m": round(float(l5), 2),
            "load_15m": round(float(l15), 2),
            "cores": cores,
            "used_pct": _clamp_pct((float(l1) / max(1, cores)) * 100.0),
        }
    except (OSError, AttributeError, ValueError, TypeError):
        pass

    target_disk = (disk_path or "").strip() or (str(Path.home()) if Path.home().exists() else "/")
    disk: dict[str, Any] = {
        "available": False,
        "path": target_disk,
        "used_gb": 0.0,
        "free_gb": 0.0,
        "total_gb": 0.0,
        "used_pct": 0,
    }
    try:
        du = (disk_usage_fn or shutil.disk_usage)(target_disk)
        total_b = int(getattr(du, "total", 0))
        used_b = int(getattr(du, "used", 0))
        free_b = int(getattr(du, "free", 0))
        if total_b > 0:
            disk = {
                "available": True,
                "path": target_disk,
                "used_gb": round(used_b / (1024**3), 1),
                "free_gb": round(free_b / (1024**3), 1),
                "total_gb": round(total_b / (1024**3), 1),
                "used_pct": _clamp_pct((used_b / total_b) * 100.0),
            }
    except (OSError, ValueError, TypeError):
        pass

    return {
        "available": bool(mem.get("available") or cpu["available"] or disk["available"]),
        "label": clean_label[:48],
        "memory": mem,
        "cpu": cpu,
        "disk": disk,
        "updated_at": stamp_now(),
    }


def _read_jsonl_tail_rows(path: Path, *, max_bytes: int = _POOL_TAIL_BYTES) -> list[dict[str, Any]]:
    try:
        size = path.stat().st_size
        with path.open("rb") as handle:
            if size > max_bytes:
                handle.seek(-max_bytes, os.SEEK_END)
                handle.readline()
            raw = handle.read().decode("utf-8", errors="replace")
    except OSError:
        return []
    rows: deque[dict[str, Any]] = deque(maxlen=4000)
    for line in raw.splitlines():
        text = line.strip()
        if not text:
            continue
        try:
            obj = json.loads(text)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            rows.append(obj)
    return list(rows)


def _pool_sample_occupancy(row: dict[str, Any]) -> float | None:
    """Occupancy fraction (0..1) for a `pool_sample` row, or None when the row carries no ratio."""
    for pct_key in ("occupancy_pct", "util_pct", "used_pct", "utilization"):
        val = row.get(pct_key)
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            return min(1.0, max(0.0, float(val) / (100.0 if float(val) > 1.0 else 1.0)))
    for frac_key in ("occupancy", "util"):
        val = row.get(frac_key)
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            return min(1.0, max(0.0, float(val)))
    used = row.get("active_workers")
    cap = row.get("capacity")
    if used is None:
        used = row.get("workers_active")
    if cap is None:
        cap = row.get("remote_capacity")
    if cap is None:
        cap = row.get("max_workers")
    if isinstance(used, (int, float)) and isinstance(cap, (int, float)) and not isinstance(used, bool) and not isinstance(cap, bool) and cap > 0:
        return min(1.0, max(0.0, float(used) / float(cap)))
    return None


def _overlap_hours(start: datetime, end: datetime, win_start: datetime, win_end: datetime) -> float:
    lo = max(start, win_start)
    hi = min(end, win_end)
    if hi <= lo:
        return 0.0
    return (hi - lo).total_seconds() / 3600.0


def read_colab_usage(
    hosts_path: Path,
    sessions_path: Path | None = None,
    *,
    default_cu_floor: float = 150.0,
    cu_per_hour: float = 2.0,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Read worker-pool `hosts.json` and `sessions.jsonl` for Colab CU, burn_24h, and VM/worker slots."""
    ref_now = now or datetime.now(timezone.utc)
    cutoff = ref_now - timedelta(hours=24)

    hosts_file = hosts_path.expanduser()
    sess_file = (sessions_path or (hosts_file.parent / "sessions.jsonl")).expanduser()
    has_hosts = hosts_file.is_file()
    has_sessions = sess_file.is_file()

    out: dict[str, Any] = {
        "available": False,
        "configured": has_hosts or has_sessions,
        "reason": "" if (has_hosts or has_sessions) else "state_not_found",
        "backend": "",
        "cu_balance": None,
        "cu_floor": round(float(default_cu_floor), 2),
        "burn_24h": None,
        "burn_method": "none",
        "active_hours_24h": 0.0,
        "active_vms": 0,
        "draining_vms": 0,
        "stopped_vms": 0,
        "booting_vms": 0,
        "unreachable_vms": 0,
        "max_vms": 0,
        "remote_active_workers": 0,
        "remote_capacity": 0,
        "draining_active_workers": 0,
        "draining_capacity": 0,
        "max_capacity": 0,
        "updated_at": "",
        "pool_samples_24h": 0,
        "pct_time_high_util": None,
        "pool_saturated_24h": 0,
        "pool_full_24h": 0,
        "allocation_refused_24h": 0,
    }
    if not has_hosts and not has_sessions:
        return out

    payload: dict[str, Any] = {}
    if has_hosts:
        try:
            loaded = json.loads(hosts_file.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                payload = loaded
                out["available"] = True
        except (OSError, UnicodeError, json.JSONDecodeError):
            payload = {}

    active_hours_24h = 0.0
    hosts_updated_dt: datetime | None = None

    if payload:
        out["backend"] = str(payload.get("backend") or "").strip()[:32]
        cu = payload.get("last_cu_balance")
        if isinstance(cu, (int, float)) and not isinstance(cu, bool):
            out["cu_balance"] = round(float(cu), 2)
        floor = payload.get("cu_floor")
        if isinstance(floor, (int, float)) and not isinstance(floor, bool):
            out["cu_floor"] = round(float(floor), 2)
        max_vms = payload.get("max_vms")
        if isinstance(max_vms, int) and not isinstance(max_vms, bool):
            out["max_vms"] = max(0, max_vms)
        max_w_host = payload.get("max_workers_per_host")
        default_cap = max(0, int(max_w_host)) if isinstance(max_w_host, int) and not isinstance(max_w_host, bool) else 0
        hosts_updated_dt = _parse_any_ts(payload.get("updated_at"))
        out["updated_at"] = hosts_updated_dt.strftime("%Y-%m-%dT%H:%M:%SZ") if hosts_updated_dt else ""

        hosts_raw = payload.get("hosts")
        sum_host_caps = 0
        if isinstance(hosts_raw, dict):
            for entry in hosts_raw.values():
                if not isinstance(entry, dict):
                    continue
                state = str(entry.get("state") or "").strip().upper()
                active_w = entry.get("active_workers")
                active_cnt = max(0, int(active_w)) if isinstance(active_w, int) and not isinstance(active_w, bool) else 0
                host_max = entry.get("max_workers")
                cap = max(0, int(host_max)) if isinstance(host_max, int) and not isinstance(host_max, bool) else default_cap
                sum_host_caps += cap

                if state == "ACTIVE":
                    out["active_vms"] += 1
                    out["remote_active_workers"] += active_cnt
                    out["remote_capacity"] += cap
                elif state == "DRAINING":
                    out["draining_vms"] += 1
                    out["draining_active_workers"] += active_cnt
                    out["draining_capacity"] += cap
                elif state == "STOPPED":
                    out["stopped_vms"] += 1
                elif state == "BOOTING":
                    out["booting_vms"] += 1
                elif state == "UNREACHABLE":
                    out["unreachable_vms"] += 1

                if state in {"ACTIVE", "DRAINING"}:
                    born_dt = _parse_any_ts(entry.get("born_at"))
                    if born_dt is not None and born_dt <= ref_now:
                        active_hours_24h += _overlap_hours(born_dt, ref_now, cutoff, ref_now)

        if out["max_vms"] > 0 and default_cap > 0:
            out["max_capacity"] = out["max_vms"] * default_cap
        else:
            out["max_capacity"] = sum_host_caps

    rows = _read_jsonl_tail_rows(sess_file) if has_sessions else []
    if rows:
        out["available"] = True

    cu_samples: list[tuple[datetime, float]] = []
    pool_samples = 0
    pool_high = 0
    pool_saturated = 0
    pool_full = 0
    alloc_refused = 0
    for row in rows:
        ev_dt = _parse_any_ts(row.get("ts") or row.get("at") or row.get("timestamp"))
        if ev_dt is None or ev_dt < cutoff or ev_dt > ref_now:
            continue
        cu_raw = row.get("cu_balance")
        if isinstance(cu_raw, (int, float)) and not isinstance(cu_raw, bool):
            cu_samples.append((ev_dt, float(cu_raw)))
        kind = str(row.get("kind") or row.get("event") or "").strip().lower()
        if kind == "pool_sample":
            pool_samples += 1
            occ = _pool_sample_occupancy(row)
            if occ is not None and occ >= 0.8:
                pool_high += 1
        elif kind == "pool_saturated":
            pool_saturated += 1
            msg = str(row.get("message") or row.get("reason") or row.get("detail") or "").strip().lower()
            if "pool_full" in msg or str(row.get("code") or "").strip().lower() == "pool_full":
                pool_full += 1
        elif kind == "auto_boot_error":
            msg = str(row.get("message") or row.get("error") or row.get("reason") or "")
            if "Allocation refused" in msg:
                alloc_refused += 1
        uptime_raw = row.get("uptime_min")
        if kind == "vm_stop" and isinstance(uptime_raw, (int, float)) and not isinstance(uptime_raw, bool) and uptime_raw > 0:
            start_dt = ev_dt - timedelta(minutes=float(uptime_raw))
            active_hours_24h += _overlap_hours(start_dt, ev_dt, cutoff, ref_now)

    out["pool_samples_24h"] = pool_samples
    out["pct_time_high_util"] = round(100.0 * pool_high / pool_samples, 1) if pool_samples else None
    out["pool_saturated_24h"] = pool_saturated
    out["pool_full_24h"] = pool_full
    out["allocation_refused_24h"] = alloc_refused

    if out["cu_balance"] is not None and hosts_updated_dt is not None and cutoff <= hosts_updated_dt <= ref_now:
        if not cu_samples or hosts_updated_dt > max(t for t, _ in cu_samples):
            cu_samples.append((hosts_updated_dt, float(out["cu_balance"])))

    cu_delta_24h = 0.0
    prev_cu: float | None = None
    for _, val in sorted(cu_samples, key=lambda item: item[0]):
        if prev_cu is not None and val < prev_cu:
            cu_delta_24h += prev_cu - val
        prev_cu = val

    out["active_hours_24h"] = round(active_hours_24h, 2)
    if cu_delta_24h > 0:
        out["burn_24h"] = round(cu_delta_24h, 2)
        out["burn_method"] = "cu_delta"
    elif active_hours_24h > 0:
        out["burn_24h"] = round(active_hours_24h * max(0.1, float(cu_per_hour)), 2)
        out["burn_method"] = "active_hours"
    elif out["available"]:
        out["burn_24h"] = 0.0
        out["burn_method"] = "none"

    if out["available"]:
        out["reason"] = ""
    return out


def _empty_cloudflare_usage(
    cfg: BoardConfig,
    *,
    configured: bool,
    reason: str,
    period_start: str = "",
    period_end: str = "",
    error: str = "",
) -> dict[str, Any]:
    return {
        "available": False,
        "configured": configured,
        "reason": reason,
        "period_start": period_start,
        "period_end": period_end,
        "workers_requests": 0,
        "workers_errors": 0,
        "workers_quota": cfg.usage_cloudflare_workers_monthly_quota,
        "pct_used": 0.0,
        "do_requests": 0,
        "do_quota": cfg.usage_cloudflare_do_monthly_quota,
        "workflows_runs": 0,
        "workflows_quota": cfg.usage_cloudflare_workflows_monthly_quota,
        "updated_at": stamp_now(),
        "cached_at": stamp_now(),
        "stale": False,
        "error": error,
    }


def _sum_int_field(rows: Any, *keys: str) -> int:
    if not isinstance(rows, list):
        return 0
    total = 0
    for row in rows:
        if not isinstance(row, dict):
            continue
        cur: Any = row
        for key in keys:
            cur = cur.get(key) if isinstance(cur, dict) else None
        if isinstance(cur, (int, float)) and not isinstance(cur, bool):
            total += int(round(float(cur)))
    return max(0, total)


def parse_cloudflare_graphql_response(
    payload: dict[str, Any],
    *,
    workers_quota: int = 10_000_000,
    do_quota: int = 1_000_000,
    workflows_quota: int = 0,
    period_start: str = "",
    period_end: str = "",
) -> dict[str, Any]:
    """Parse Cloudflare GraphQL Analytics response for Workers, Durable Objects, and Workflows."""
    if not isinstance(payload, dict):
        raise ValueError("Invalid Cloudflare GraphQL payload")
    data = payload.get("data")
    viewer = data.get("viewer") if isinstance(data, dict) else None
    accounts = viewer.get("accounts") if isinstance(viewer, dict) else None
    errors = payload.get("errors")

    if not isinstance(accounts, list) or not accounts:
        if isinstance(errors, list) and errors:
            first = errors[0] if isinstance(errors[0], dict) else {"message": str(errors[0])}
            raise RuntimeError(_sanitize_error(first.get("message") or "graphql_error"))
        raise RuntimeError("No account data returned")

    acct = accounts[0] if isinstance(accounts[0], dict) else {}
    workers_rows = acct.get("workersInvocationsAdaptive")
    do_rows = acct.get("durableObjectsInvocationsAdaptiveGroups")
    wf_rows = acct.get("workflowsAdaptiveGroups")

    workers_requests = _sum_int_field(workers_rows, "sum", "requests")
    workers_errors = _sum_int_field(workers_rows, "sum", "errors")
    do_requests = _sum_int_field(do_rows, "sum", "requests")
    workflows_runs = _sum_int_field(wf_rows, "count")

    pct_used = round((workers_requests / workers_quota) * 100.0, 2) if workers_quota > 0 else 0.0
    now_iso = stamp_now()
    return {
        "available": True,
        "configured": True,
        "reason": "",
        "period_start": period_start,
        "period_end": period_end,
        "workers_requests": workers_requests,
        "workers_errors": workers_errors,
        "workers_quota": workers_quota,
        "pct_used": pct_used,
        "do_requests": do_requests,
        "do_quota": do_quota,
        "workflows_runs": workflows_runs,
        "workflows_quota": workflows_quota,
        "updated_at": now_iso,
        "cached_at": now_iso,
        "stale": False,
        "error": "",
    }


def _cf_graphql_query(*, start: str, end: str, include_platform: bool) -> str:
    extra = ""
    if include_platform:
        extra = f"""
      durableObjectsInvocationsAdaptiveGroups(limit: 10000, filter: {{ datetime_geq: "{start}", datetime_leq: "{end}" }}) {{
        sum {{
          requests
        }}
      }}
      workflowsAdaptiveGroups(limit: 10000, filter: {{ datetimeHour_geq: "{start}", datetimeHour_leq: "{end}", eventType: "WORKFLOW_START" }}) {{
        count
      }}"""
    return f"""
query AmarylCloudflareUsage($accountTag: String!) {{
  viewer {{
    accounts(filter: {{ accountTag: $accountTag }}) {{
      workersInvocationsAdaptive(limit: 10000, filter: {{ datetime_geq: "{start}", datetime_leq: "{end}" }}) {{
        sum {{
          requests
          errors
        }}
      }}{extra}
    }}
  }}
}}
""".strip()


def fetch_cloudflare_usage(
    cfg: BoardConfig,
    *,
    client: httpx.Client | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Fetch current-month Cloudflare Workers/DO/Workflows usage via GraphQL Analytics API."""
    ref_now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    month_start = ref_now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    period_start = month_start.strftime("%Y-%m-%dT%H:%M:%SZ")
    period_end = ref_now.strftime("%Y-%m-%dT%H:%M:%SZ")

    if not cfg.usage_cloudflare_enabled:
        return _empty_cloudflare_usage(
            cfg, configured=False, reason="disabled", period_start=period_start, period_end=period_end
        )

    token = _resolve_secret(
        env_names=("CLOUDFLARE_API_TOKEN", "AMARYL_CLOUDFLARE_API_TOKEN"),
        file_path=cfg.usage_cloudflare_api_token_file,
        cmd=cfg.usage_cloudflare_token_cmd,
    )
    account_id = _resolve_secret(
        env_names=("CLOUDFLARE_ACCOUNT_ID", "AMARYL_USAGE_CLOUDFLARE_ACCOUNT_ID"),
        direct_value=cfg.usage_cloudflare_account_id,
        file_path=cfg.usage_cloudflare_account_id_file,
        cmd=cfg.usage_cloudflare_account_id_cmd,
    )
    if not token or not account_id:
        return _empty_cloudflare_usage(
            cfg,
            configured=False,
            reason="credentials_not_configured",
            period_start=period_start,
            period_end=period_end,
        )

    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    url = (cfg.usage_cloudflare_graphql_url or "https://api.cloudflare.com/client/v4/graphql").strip()

    def _run_post(http_client: httpx.Client, include_platform: bool) -> httpx.Response:
        return http_client.post(
            url,
            headers=headers,
            json={
                "query": _cf_graphql_query(start=period_start, end=period_end, include_platform=include_platform),
                "variables": {"accountTag": account_id},
            },
            timeout=10.0,
        )

    own_client = client is None
    http_client = client or httpx.Client(timeout=10.0, follow_redirects=False)
    try:
        resp = _run_post(http_client, True)
        if resp.status_code >= 400:
            return _empty_cloudflare_usage(
                cfg,
                configured=True,
                reason=f"http_{resp.status_code}",
                period_start=period_start,
                period_end=period_end,
                error=f"Cloudflare API HTTP {resp.status_code}",
            )
        payload = resp.json()
        try:
            return parse_cloudflare_graphql_response(
                payload,
                workers_quota=cfg.usage_cloudflare_workers_monthly_quota,
                do_quota=cfg.usage_cloudflare_do_monthly_quota,
                workflows_quota=cfg.usage_cloudflare_workflows_monthly_quota,
                period_start=period_start,
                period_end=period_end,
            )
        except RuntimeError:
            # Retry Workers-only dataset in case DO/Workflows datasets are unavailable on the account.
            resp_min = _run_post(http_client, False)
            if resp_min.status_code >= 400:
                return _empty_cloudflare_usage(
                    cfg,
                    configured=True,
                    reason=f"http_{resp_min.status_code}",
                    period_start=period_start,
                    period_end=period_end,
                    error=f"Cloudflare API HTTP {resp_min.status_code}",
                )
            return parse_cloudflare_graphql_response(
                resp_min.json(),
                workers_quota=cfg.usage_cloudflare_workers_monthly_quota,
                do_quota=cfg.usage_cloudflare_do_monthly_quota,
                workflows_quota=cfg.usage_cloudflare_workflows_monthly_quota,
                period_start=period_start,
                period_end=period_end,
            )
    except Exception as exc:
        return _empty_cloudflare_usage(
            cfg,
            configured=True,
            reason="request_failed",
            period_start=period_start,
            period_end=period_end,
            error=_sanitize_error(exc),
        )
    finally:
        if own_client:
            http_client.close()


def read_sailbox_telemetry_file(
    path: Path | None,
    *,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Read optional local Sailbox run/cost telemetry JSON or JSONL file."""
    base: dict[str, Any] = {
        "telemetry_available": False,
        "runs_24h": None,
        "total_runs": None,
        "cost_usd": None,
        "credits_left": None,
    }
    if path is None:
        return base
    p = path.expanduser()
    if not p.is_file():
        return base

    ref_now = now or datetime.now(timezone.utc)
    cutoff = ref_now - timedelta(hours=24)

    if p.suffix.lower() == ".jsonl":
        rows = _read_jsonl_tail_rows(p)
        runs_24h = 0
        total_runs = 0
        cost_sum = 0.0
        has_cost = False
        for row in rows:
            total_runs += 1
            ev_dt = _parse_any_ts(row.get("ts") or row.get("at") or row.get("created_at"))
            if ev_dt is not None and cutoff <= ev_dt <= ref_now:
                runs_24h += 1
            raw_cost = row.get("cost_usd") if "cost_usd" in row else row.get("cost")
            if isinstance(raw_cost, (int, float)) and not isinstance(raw_cost, bool):
                cost_sum += float(raw_cost)
                has_cost = True
        return {
            "telemetry_available": True,
            "runs_24h": runs_24h,
            "total_runs": total_runs,
            "cost_usd": round(cost_sum, 4) if has_cost else None,
            "credits_left": None,
        }

    try:
        loaded = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        return base
    if not isinstance(loaded, dict):
        return base

    def _opt_int(key: str) -> int | None:
        v = loaded.get(key)
        return max(0, int(v)) if isinstance(v, (int, float)) and not isinstance(v, bool) else None

    def _opt_float(key: str) -> float | None:
        v = loaded.get(key)
        return round(float(v), 4) if isinstance(v, (int, float)) and not isinstance(v, bool) else None

    return {
        "telemetry_available": True,
        "runs_24h": _opt_int("runs_24h"),
        "total_runs": _opt_int("total_runs"),
        "cost_usd": _opt_float("cost_usd") if "cost_usd" in loaded else _opt_float("spend_usd"),
        "credits_left": _opt_float("credits_left") if "credits_left" in loaded else _opt_float("balance_usd"),
    }


def parse_sailboxes_response(payload: Any) -> dict[str, Any]:
    """Parse GET /v1/sailboxes JSON into active/total sandbox counts."""
    items: list[Any]
    if isinstance(payload, list):
        items = payload
    elif isinstance(payload, dict):
        raw_list = payload.get("sailboxes") or payload.get("data") or payload.get("items")
        items = raw_list if isinstance(raw_list, list) else []
    else:
        raise ValueError("Unexpected Sailbox response payload")

    active_count = 0
    total_count = 0
    for item in items:
        if not isinstance(item, dict):
            continue
        total_count += 1
        raw_state = str(item.get("status") or item.get("state") or "").strip().lower()
        if not raw_state or raw_state in _SAILBOX_ACTIVE_STATES:
            active_count += 1
    return {"active_count": active_count, "total_count": total_count}


def fetch_sailbox_usage(
    cfg: BoardConfig,
    *,
    client: httpx.Client | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Fetch active Sailbox sandboxes (`GET <base>/v1/sailboxes`) and merge local telemetry."""
    telemetry = read_sailbox_telemetry_file(cfg.usage_sailbox_telemetry_file, now=now)
    now_iso = stamp_now()

    if not cfg.usage_sailbox_enabled:
        return {
            "available": False,
            "configured": False,
            "reason": "disabled",
            "active_count": 0,
            "total_count": 0,
            "max_sandboxes": cfg.usage_sailbox_max_sandboxes,
            **telemetry,
            "updated_at": now_iso,
            "cached_at": now_iso,
            "stale": False,
            "error": "",
        }

    api_key = _resolve_secret(
        env_names=("AMARYL_SAILBOX_API_KEY",),
        file_path=cfg.usage_sailbox_api_key_file,
        cmd=cfg.usage_sailbox_api_key_cmd,
    )
    if not api_key:
        return {
            "available": False,
            "configured": False,
            "reason": "key_not_configured",
            "active_count": 0,
            "total_count": 0,
            "max_sandboxes": cfg.usage_sailbox_max_sandboxes,
            **telemetry,
            "updated_at": now_iso,
            "cached_at": now_iso,
            "stale": False,
            "error": "",
        }

    base = (
        os.environ.get("AMARYL_USAGE_SAILBOX_API_BASE")
        or cfg.usage_sailbox_api_base
        or "https://api.sailbox.dev"
    ).strip().rstrip("/")
    url = f"{base}/v1/sailboxes"
    own_client = client is None
    http_client = client or httpx.Client(timeout=8.0, follow_redirects=False)
    try:
        resp = http_client.get(
            url,
            headers={"Authorization": f"Bearer {api_key}", "Accept": "application/json"},
            timeout=8.0,
        )
        if resp.status_code >= 400:
            return {
                "available": False,
                "configured": True,
                "reason": f"http_{resp.status_code}",
                "active_count": 0,
                "total_count": 0,
                "max_sandboxes": cfg.usage_sailbox_max_sandboxes,
                **telemetry,
                "updated_at": now_iso,
                "cached_at": now_iso,
                "stale": False,
                "error": f"Sailbox API HTTP {resp.status_code}",
            }
        counts = parse_sailboxes_response(resp.json())
        return {
            "available": True,
            "configured": True,
            "reason": "",
            "active_count": counts["active_count"],
            "total_count": counts["total_count"],
            "max_sandboxes": cfg.usage_sailbox_max_sandboxes,
            **telemetry,
            "updated_at": now_iso,
            "cached_at": now_iso,
            "stale": False,
            "error": "",
        }
    except Exception as exc:
        return {
            "available": False,
            "configured": True,
            "reason": "request_failed",
            "active_count": 0,
            "total_count": 0,
            "max_sandboxes": cfg.usage_sailbox_max_sandboxes,
            **telemetry,
            "updated_at": now_iso,
            "cached_at": now_iso,
            "stale": False,
            "error": _sanitize_error(exc),
        }
    finally:
        if own_client:
            http_client.close()


def _login_display_text(raw: Any, *, fallback: str = "", limit: int = 120) -> str:
    """Sanitize a login-row display field so no email address leaves build_logins_summary."""
    text = str(raw or "").replace("\n", " ").strip()
    if not text:
        return fallback
    if "@" in text:
        text = _EMAIL_RE.sub("[redacted]", text)
        text = text.replace("@", "").strip()
    return (text or fallback)[:limit]


def _sanitize_login_row(row: dict[str, Any]) -> dict[str, Any]:
    """Defense in depth at the summary boundary: every emitted row and degraded copy is email-free."""
    clean = dict(row)
    if "@" in str(clean.get("id") or ""):
        clean["id"] = _login_display_text(clean.get("id"), fallback="login", limit=80)
    if "@" in str(clean.get("label") or ""):
        clean["label"] = _login_display_text(clean.get("label"), fallback="", limit=80)
    if "@" in str(clean.get("account") or ""):
        clean["account"] = "active"
    if "@" in str(clean.get("detail") or ""):
        clean["detail"] = _login_display_text(clean.get("detail"), fallback="")
    return clean


def _safe_agy_account_label(raw_account: Any, configured_label: str, fallback: str) -> str:
    if configured_label:
        return configured_label
    raw = str(raw_account or "").strip()
    if raw and "@" not in raw:
        return raw[:80]
    return fallback


def _gateway_login_account_label(raw: Any) -> str:
    text = str(raw or "").strip()
    if not text or "@" in text:
        return "active"
    return text[:40]


def build_logins_summary(
    cfg: BoardConfig,
    *,
    gateway_data: dict[str, Any],
    agy_quota: dict[str, Any],
    agy_login: dict[str, Any],
    opencode_info: dict[str, Any],
    gateway_provider_states: list[dict[str, Any]],
    provider_traffic: list[dict[str, Any]] | None = None,
    now: datetime | None = None,
    active_account_override: str = "",
) -> dict[str, Any]:
    """Compute normalized login health summary (`healthy_count`, `total_count`, `degraded`, `items`)."""
    items: list[dict[str, Any]] = []
    ref_now = now or datetime.now(timezone.utc)
    configured_agy_label = safe_account_label(
        resolve_active_account(cfg, active_account_override=active_account_override)
    )

    if cfg.agy_enabled or cfg.usage_agy_enabled or agy_login.get("account"):
        acct = str(agy_login.get("account") or "").strip()
        accounts = [str(x).strip() for x in (agy_login.get("accounts") or []) if str(x).strip()]
        drift = bool(agy_login.get("drift"))
        agy_err = str(agy_quota.get("error") or "").strip()
        auth_err = bool(agy_quota.get("stale") and any(w in agy_err.lower() for w in ("auth", "login", "token", "expired", "401")))
        if drift:
            account_count = len(accounts) or (1 if acct else 0)
            detail = (
                f"{account_count} agy {'account' if account_count == 1 else 'accounts'} signed in"
                if account_count
                else "Multiple agy accounts signed in"
            )
            items.append({
                "id": "agy",
                "label": "agy",
                "account": _safe_agy_account_label(acct, configured_agy_label, "signed in"),
                "healthy": False,
                "status": "drift",
                "detail": detail,
            })
        elif auth_err:
            items.append({
                "id": "agy",
                "label": "agy",
                "account": _safe_agy_account_label(acct, configured_agy_label, "signed in" if acct else "auth error"),
                "healthy": False,
                "status": "expired",
                "detail": _login_display_text(agy_err, fallback="Authentication error", limit=100),
            })
        elif not acct:
            items.append({
                "id": "agy",
                "label": "agy",
                "account": "not detected",
                "healthy": False,
                "status": "missing",
                "detail": "No active agy login detected",
            })
        else:
            items.append({
                "id": "agy",
                "label": "agy",
                "account": _safe_agy_account_label(acct, configured_agy_label, "signed in"),
                "healthy": True,
                "status": "healthy",
                "detail": "",
            })

    oc_configured = bool((cfg.web_session_server or cfg.web_session_web_url or "").strip())
    if oc_configured or opencode_info.get("reachable"):
        reachable = bool(opencode_info.get("reachable"))
        ver = str(opencode_info.get("version") or "").strip()
        items.append({
            "id": "opencode",
            "label": "OpenCode",
            "account": f"v{ver}" if reachable and ver else ("online" if reachable else "offline"),
            "healthy": reachable,
            "status": "healthy" if reachable else "offline",
            "detail": "" if reachable else "OpenCode server unreachable",
        })

    gw_dir = cfg.resolved_usage_gateway_dir
    gw_pid_dead = bool(gw_dir is not None and (gw_dir / "gateway.json").is_file() and not gateway_data.get("gateway_alive"))
    # Traffic rows are matched on a normalised key so an id (`opencode-go`) meets its
    # display label (`OpenCode Go`); every id *and* label a traffic row is known under is
    # recorded, so the quota loop below can claim it and the traffic loop never re-adds it.
    traffic_by_key: dict[str, dict[str, Any]] = {}
    for row in provider_traffic or []:
        if not isinstance(row, dict):
            continue
        for key in _traffic_keys(row):
            traffic_by_key.setdefault(key, row)
    seen_providers: set[str] = set()

    def _claim_traffic(pname: str) -> dict[str, Any] | None:
        """Mark the quota-backed provider ``pname`` (and any traffic row of its) as emitted; return that row."""
        key = _provider_key(pname)
        seen_providers.add(key)
        traffic_row = traffic_by_key.get(key)
        if traffic_row is not None:
            seen_providers.update(_traffic_keys(traffic_row))
        return traffic_row

    for row in gateway_provider_states:
        pname = str(row.get("provider") or "").strip()
        if not pname or _provider_key(pname) in seen_providers:
            continue
        fresh = bool(row.get("fresh"))
        acct = _gateway_login_account_label(row.get("account"))
        # A quota-backed provider can still be locked out or resting right now: that
        # is the more actionable state than "healthy because its snapshot is fresh".
        # `gateway_provider_states` carries the display label, so match on id or label.
        traffic_row = _claim_traffic(pname)
        if traffic_row is not None and traffic_row.get("status") in {"locked_out", "resting"}:
            items.append(_login_row_for_traffic(traffic_row, now=ref_now))
            continue
        # The row keeps the provider id when its traffic row has one (`opencode-go`, not
        # the label `OpenCode Go`), so both sections always name a provider the same way.
        row_id = str(traffic_row.get("id") or "") if traffic_row is not None else ""
        row_label = str(traffic_row.get("label") or "") if traffic_row is not None else ""
        if gw_pid_dead:
            items.append({
                "id": f"gw:{row_id or pname.lower()}",
                "label": row_label or pname,
                "account": acct,
                "healthy": False,
                "status": "offline",
                "detail": f"{gateway_data.get('label') or 'Gateway'} offline",
            })
        elif not fresh:
            items.append({
                "id": f"gw:{row_id or pname.lower()}",
                "label": row_label or pname,
                "account": acct,
                "healthy": False,
                "status": "expired",
                "detail": "Gateway quota snapshot stale",
            })
        else:
            items.append({
                "id": f"gw:{row_id or pname.lower()}",
                "label": row_label or pname,
                "account": acct,
                "healthy": True,
                "status": "healthy",
                "detail": "",
            })

    # Pay-as-you-go / overflow providers have no quota snapshot, so they only exist here.
    # A traffic row lives under two keys (id and label); emitting it marks both.
    for key, traffic_row in list(traffic_by_key.items()):
        if key in seen_providers:
            continue
        seen_providers.update(_traffic_keys(traffic_row))
        items.append(_login_row_for_traffic(traffic_row, now=ref_now))

    items = [_sanitize_login_row(item) for item in items]
    healthy_count = sum(1 for item in items if item["healthy"])
    degraded = [dict(item) for item in items if not item["healthy"]]
    return {
        "healthy_count": healthy_count,
        "total_count": len(items),
        "degraded": degraded,
        "items": items,
    }


def _traffic_status(
    provider_id: str,
    *,
    lockout_until: str,
    rest_until: str,
    calls_24h: int,
    last_served_at: str,
    now: datetime | None = None,
) -> tuple[str, str]:
    """``(status, status_until)`` for a configured provider: locked_out > resting > healthy > idle.

    A served stamp only counts as activity while it is inside the 24h window.
    """
    if lockout_until:
        return "locked_out", lockout_until
    if rest_until:
        return "resting", rest_until
    served_recently = False
    if last_served_at:
        served_dt = _parse_iso(last_served_at)
        ref = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
        served_recently = served_dt is not None and (ref - served_dt.astimezone(timezone.utc)) <= timedelta(hours=24)
    if calls_24h > 0 or served_recently:
        return "healthy", ""
    return "idle", ""


def _provider_key(provider: Any) -> str:
    """Normalised match key for a provider id or display label: lowercase, no spaces / hyphens / underscores.

    ``providers.json`` ids and the gateway's display labels drift (``opencode-go`` vs
    ``OpenCode Go``, ``fireworks-nexus`` vs ``Fireworks Nexus``), so providers are
    compared on this key rather than on raw strings.
    """
    return re.sub(r"[\s\-_]+", "", str(provider or "").lower())


def _traffic_keys(row: dict[str, Any]) -> set[str]:
    """Every normalised key a traffic row is known under: its provider id and its display label."""
    return {key for key in (_provider_key(row.get("id")), _provider_key(row.get("label"))) if key}


def _active_notice_until(
    notices: list[dict[str, Any]],
    provider_id: str,
    *,
    now: datetime | None = None,
) -> tuple[str, str]:
    """``(lockout_until, rest_until)`` for a provider from already-sanitized notices that are still in force."""
    ref = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    lockout_until = ""
    rest_until = ""
    for notice in notices:
        if _provider_key(notice.get("provider") or "") != _provider_key(provider_id):
            continue
        until = str(notice.get("until") or "")
        # A notice whose end has passed no longer locks or rests anything, even when the
        # file that recorded it has not been rewritten since (time-based expiry).
        until_dt = _parse_iso(until)
        if until_dt is not None and until_dt.astimezone(timezone.utc) <= ref:
            continue
        why = str(notice.get("why") or "").lower()
        if why in {"rest", "resting", "cooldown", "cooling down", "paused", "plan pause"} or "rest" in why:
            rest_until = max(rest_until, until)
        else:
            lockout_until = max(lockout_until, until)
    return lockout_until, rest_until


def build_provider_traffic(
    *,
    providers: list[dict[str, Any]],
    rollup: dict[str, Any],
    served: dict[str, str],
    limit_notices: list[dict[str, Any]],
    configured: bool,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Merge configured providers, served stamps and 24h rollups into one health list.

    Every enabled configured provider appears, plus any provider that carried traffic
    in the last 24h even if it is absent from ``providers.json`` (older Magpie
    versions). A configured provider that is switched off or hidden never appears,
    not even on the strength of earlier calls still inside the 24h window.
    """
    by_id: dict[str, dict[str, Any]] = {}
    disabled: set[str] = set()
    for row in providers:
        pid = str(row.get("id") or "")
        if not pid:
            continue
        if not row.get("enabled"):
            disabled.add(_provider_key(pid))
            continue
        by_id[pid] = {
            "id": pid,
            "label": row.get("label") or pid,
            "preset": row.get("preset") or "",
            "auth": row.get("auth") or "api_key",
            "enabled": True,
            "configured": True,
            **_empty_traffic_counts(),
            "last_served_at": served.get(pid, ""),
            "status": "idle",
            "status_until": "",
        }
    for pid, counts in (rollup.get("providers") or {}).items():
        if _provider_key(pid) in disabled:
            continue
        entry = by_id.get(pid)
        if entry is None:
            entry = by_id[pid] = {
                "id": pid,
                "label": counts.get("label") or pid,
                "preset": "",
                "auth": "api_key",
                "enabled": True,
                "configured": False,
                **_empty_traffic_counts(),
                "last_served_at": served.get(pid, ""),
                "status": "idle",
                "status_until": "",
            }
        for key in _TRAFFIC_COUNT_KEYS:
            entry[key] = int(counts.get(key) or 0)
        # The newest 24h call is the freshest "last served" signal when served.json is older/missing.
        stamp = str(counts.get("last_served_at") or "")
        if stamp and stamp > entry["last_served_at"]:
            entry["last_served_at"] = stamp
    for pid, entry in by_id.items():
        lockout_until, rest_until = _active_notice_until(limit_notices, pid, now=now)
        entry["status"], entry["status_until"] = _traffic_status(
            pid,
            lockout_until=lockout_until,
            rest_until=rest_until,
            calls_24h=entry["calls"],
            last_served_at=entry["last_served_at"],
            now=now,
        )
        if entry["status"] == "idle":
            entry["last_served_at"] = ""  # a stamp older than the window is noise on a 24h card
    items = sorted(by_id.values(), key=lambda row: (-row["calls"], row["id"]))
    return {
        "available": bool(items),
        "configured": configured,
        "window": "24h",
        "partial": bool(rollup.get("partial")),
        "items": items,
    }


_GROUP_REF_PREFIX = "group/"
_MAX_GROUP_DEPTH = 4  # root group + 4 nested groups; a deeper hop stays as a skipped "depth" stub.
_GROUP_HEALTH = frozenset({"locked_out", "resting", "exhausted", "off"})


def _routing_public_text(raw: Any, *, limit: int = 120) -> str:
    """Sanitize free text that leaves the routing-pools builder (defense in depth)."""
    text = _sanitize_public_text(raw, limit=limit * 2)
    text = re.sub(r"[@#]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()[:limit]


def _routing_index(rows: Any) -> dict[str, dict[str, Any]]:
    """Map normalized provider id AND display label -> row; exact ids win over labels."""
    out: dict[str, dict[str, Any]] = {}
    entries = [row for row in (rows or []) if isinstance(row, dict)]
    for row in entries:
        key = _provider_key(row.get("id"))
        if key:
            out.setdefault(key, row)
    for row in entries:
        key = _provider_key(row.get("label"))
        if key:
            out.setdefault(key, row)
    return out


def _routing_provider_state(
    provider_id: str,
    *,
    providers_by_key: Mapping[str, dict[str, Any]],
    gateway_by_key: Mapping[str, dict[str, Any]],
    traffic_by_key: Mapping[str, dict[str, Any]],
    notices: list[dict[str, Any]],
    now: datetime,
) -> dict[str, Any]:
    """Resolve one provider against configured state, quotas, lockouts/rests and 24h traffic."""
    key = _provider_key(provider_id)
    provider_row = providers_by_key.get(key)
    gateway_row = gateway_by_key.get(key)
    traffic_row = traffic_by_key.get(key)
    ref = now.astimezone(timezone.utc) if now.tzinfo is not None else now.replace(tzinfo=timezone.utc)

    label = ""
    for row in (provider_row, gateway_row, traffic_row):
        if row and row.get("label"):
            label = str(row["label"])
            break
    label = _routing_public_text(label or _provider_label(provider_id), limit=60)
    calls = int(traffic_row.get("calls") or 0) if traffic_row else 0

    unlimited = bool(gateway_row.get("unlimited")) if gateway_row else False
    left_pct: int | None = None
    if gateway_row:
        windows = [w for w in (gateway_row.get("windows") or []) if isinstance(w, dict)]
        if windows and all(w.get("unlimited") for w in windows):
            unlimited = True
        values: list[int] = []
        for window in windows:
            if window.get("unlimited"):
                continue
            lp = window.get("left_pct")
            if isinstance(lp, (int, float)) and not isinstance(lp, bool):
                values.append(max(0, min(100, int(lp))))
        if unlimited:
            left_pct = None
        elif values:
            left_pct = min(values)

    lockout_until, rest_until = _active_notice_until(notices, provider_id, now=ref)
    traffic_locked = False
    traffic_resting = False
    if traffic_row:
        traffic_status = str(traffic_row.get("status") or "")
        traffic_until = str(traffic_row.get("status_until") or "")
        until_dt = _parse_iso(traffic_until)
        # A traffic row built for an older clock must not keep a provider locked/resting past its end.
        live = not traffic_until or until_dt is None or until_dt.astimezone(timezone.utc) > ref
        if traffic_status == "locked_out" and live:
            traffic_locked = True
            if traffic_until > lockout_until:
                lockout_until = traffic_until
        elif traffic_status == "resting" and live:
            traffic_resting = True
            if traffic_until > rest_until:
                rest_until = traffic_until

    locked = bool(lockout_until) or traffic_locked
    resting = bool(rest_until) or traffic_resting
    reason = ""
    health = "healthy"
    status_until = ""
    if provider_row is not None and not provider_row.get("enabled", True):
        reason, health = "off", "off"
    elif locked:
        reason, health, status_until = "locked_out", "locked_out", lockout_until
    elif resting:
        reason, health, status_until = "resting", "resting", rest_until
    elif left_pct is not None and left_pct <= 0:
        reason, health = "exhausted", "exhausted"
    elif provider_row is None and gateway_row is None and traffic_row is None:
        reason, health = "off", "off"
    else:
        traffic_status = str(traffic_row.get("status") or "") if traffic_row else ""
        if traffic_status in {"healthy", "idle"}:
            health = traffic_status
        elif traffic_status in {"locked_out", "resting"}:
            health = "healthy"  # the recorded lockout/rest has expired
    return {
        "label": label,
        "health": health,
        "reason": reason,
        "status_until": status_until,
        "left_pct": left_pct,
        "unlimited": unlimited,
        "calls_24h": calls,
    }


def build_routing_pools(
    *,
    groups: list[dict[str, Any]],
    providers: list[dict[str, Any]],
    gateway: dict[str, Any],
    traffic: dict[str, Any],
    now: datetime | None = None,
) -> dict[str, Any]:
    """Resolve ``providers.json`` routing groups into ordered hop chains with the active hop marked.

    Each member is matched against already-computed provider quotas, lockouts/rests and
    24h traffic. Nested ``group/<id>`` members expand recursively (depth-limited, cycle-
    guarded). The first available hop is ``serving``; earlier unavailable hops are
    ``skipped`` with a reason; later hops are ``overflow`` standby (keeping any reason
    when they are also unavailable).
    """
    clean_groups: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for raw in groups or []:
        if not isinstance(raw, dict):
            continue
        group_id = str(raw.get("id") or "").strip()
        if not group_id or group_id in seen_ids:
            continue
        members = [str(m).strip() for m in (raw.get("members") or []) if str(m or "").strip()]
        if not members:
            continue
        seen_ids.add(group_id)
        clean_groups.append(
            {
                "id": group_id,
                "name": _routing_public_text(raw.get("name") or group_id.replace("-", " ").title(), limit=60),
                "routing": str(raw.get("routing") or "order"),
                "affinity": str(raw.get("affinity") or ""),
                "members": members,
                "note": _routing_public_text(raw.get("note"), limit=160),
            }
        )
    if not clean_groups:
        return {"available": False, "configured": False, "groups": []}

    ref_now = now or datetime.now(timezone.utc)
    gateway_map = gateway if isinstance(gateway, dict) else {}
    traffic_map = traffic if isinstance(traffic, dict) else {}
    providers_by_key = _routing_index(providers)
    gateway_by_key = _routing_index(gateway_map.get("providers"))
    traffic_by_key = _routing_index(traffic_map.get("items"))
    notices = [row for row in (gateway_map.get("limit_notices") or []) if isinstance(row, dict)]
    groups_by_key = {_provider_key(group["id"]): group for group in clean_groups}

    def _provider_hop(ref: str) -> tuple[dict[str, Any], bool]:
        provider_id, _, model = ref.partition("/")
        state = _routing_provider_state(
            provider_id,
            providers_by_key=providers_by_key,
            gateway_by_key=gateway_by_key,
            traffic_by_key=traffic_by_key,
            notices=notices,
            now=ref_now,
        )
        label = state["label"]
        if model:
            label = f"{label} · {_routing_public_text(model, limit=64)}"
        hop = {
            "id": ref,
            "kind": "provider",
            "label": label,
            "provider": provider_id,
            "model": model,
            "status": "skipped",
            "reason": state["reason"],
            "health": state["health"],
            "status_until": state["status_until"],
            "left_pct": state["left_pct"],
            "unlimited": state["unlimited"],
            "calls_24h": state["calls_24h"],
            "children": [],
        }
        return hop, state["reason"] == ""

    def _group_stub(ref_gid: str, target: dict[str, Any] | None, reason: str) -> tuple[dict[str, Any], bool]:
        label = target["name"] if target else ref_gid.replace("-", " ").title()
        hop = {
            "id": f"{_GROUP_REF_PREFIX}{target['id'] if target else ref_gid}",
            "kind": "group",
            "label": label,
            "provider": "",
            "model": "",
            "status": "skipped",
            "reason": reason,
            "health": reason if reason in _GROUP_HEALTH else "exhausted",
            "status_until": "",
            "left_pct": None,
            "unlimited": False,
            "calls_24h": 0,
            "children": [],
        }
        return hop, False

    def _resolve_group(
        group: dict[str, Any],
        path: frozenset[str],
        depth: int,
    ) -> tuple[list[dict[str, Any]], bool, str]:
        hops: list[dict[str, Any]] = []
        available: list[bool] = []
        for member in group["members"]:
            if member.lower().startswith(_GROUP_REF_PREFIX):
                ref_gid = member[len(_GROUP_REF_PREFIX) :]
                key = _provider_key(ref_gid)
                target = groups_by_key.get(key)
                canonical = _provider_key(target["id"]) if target else key
                if canonical in path:
                    hop, ok = _group_stub(ref_gid, target, "cycle")
                elif target is None:
                    hop, ok = _group_stub(ref_gid, None, "off")
                elif depth >= _MAX_GROUP_DEPTH:
                    hop, ok = _group_stub(ref_gid, target, "depth")
                else:
                    children, child_ok, child_reason = _resolve_group(target, path | {canonical}, depth + 1)
                    hop = {
                        "id": f"{_GROUP_REF_PREFIX}{target['id']}",
                        "kind": "group",
                        "label": target["name"],
                        "provider": "",
                        "model": "",
                        "status": "overflow",
                        "reason": "" if child_ok else child_reason,
                        "health": "healthy" if child_ok else (child_reason if child_reason in _GROUP_HEALTH else "exhausted"),
                        "status_until": "",
                        "left_pct": None,
                        "unlimited": False,
                        "calls_24h": sum(int(child.get("calls_24h") or 0) for child in children),
                        "children": children,
                    }
                    ok = child_ok
                hops.append(hop)
                available.append(ok)
            else:
                hop, ok = _provider_hop(member)
                hops.append(hop)
                available.append(ok)

        active_idx = next((idx for idx, ok in enumerate(available) if ok), -1)
        for idx, hop in enumerate(hops):
            if idx == active_idx:
                hop["status"] = "serving"
                hop["reason"] = ""
                hop["health"] = "healthy"
                hop["status_until"] = ""
            elif idx > active_idx >= 0:
                hop["status"] = "overflow"
            else:
                hop["status"] = "skipped"
                if not hop["reason"]:
                    hop["reason"] = "exhausted"
                    hop["health"] = "exhausted"
        if active_idx >= 0:
            return hops, True, ""
        first_reason = next((hop["reason"] for hop in hops if hop["reason"]), "exhausted")
        return hops, False, first_reason

    out_groups: list[dict[str, Any]] = []
    for group in clean_groups:
        hops, _ok, _reason = _resolve_group(group, frozenset({_provider_key(group["id"])}), 0)
        active_hop = next((hop["id"] for hop in hops if hop["status"] == "serving"), "")
        out_groups.append(
            {
                "id": group["id"],
                "name": group["name"],
                "routing": group["routing"],
                "affinity": group["affinity"],
                "note": group["note"],
                "active_hop": active_hop,
                "hops": hops,
            }
        )
    return {"available": True, "configured": True, "groups": out_groups}


def _empty_traffic_counts() -> dict[str, int]:
    return {
        "calls": 0,
        "ok": 0,
        "rate_limited_429": 0,
        "errors": 0,
        "input_tokens": 0,
        "cache_read_tokens": 0,
        "output_tokens": 0,
    }


_TRAFFIC_COUNT_KEYS = tuple(_empty_traffic_counts())


def _format_countdown(iso: str, *, now: datetime | None = None) -> str:
    """`1h 12m` / `40m` until an ISO-8601 UTC stamp (empty when already past or unparsable)."""
    dt = _parse_iso(iso)
    if dt is None:
        return ""
    ref = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    secs = int((dt.astimezone(timezone.utc) - ref).total_seconds())
    if secs <= 0:
        return ""
    mins = secs // 60
    if mins < 60:
        return f"{mins}m"
    hrs, mins = divmod(mins, 60)
    if hrs < 48:
        return f"{hrs}h{mins}m" if mins else f"{hrs}h"
    return f"{hrs // 24}d"


def _format_ago(iso: str, *, now: datetime | None = None) -> str:
    """`2m ago` / `3h ago` for an ISO-8601 UTC stamp relative to ``now`` (empty when unparsable)."""
    dt = _parse_iso(iso)
    if dt is None:
        return ""
    ref = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    secs = max(0, int((ref - dt.astimezone(timezone.utc)).total_seconds()))
    if secs < 60:
        return "just now"
    mins = secs // 60
    if mins < 60:
        return f"{mins}m ago"
    hrs = mins // 60
    if hrs < 48:
        return f"{hrs}h ago"
    return f"{hrs // 24}d ago"


def _login_row_for_traffic(entry: dict[str, Any], *, now: datetime | None = None) -> dict[str, Any]:
    """Login-health row for a pay-as-you-go / overflow provider (redacted `api key` labels only)."""
    status = entry["status"]
    auth = "subscription" if entry.get("auth") == "subscription" else "api key"
    last = entry.get("last_served_at") or ""
    if status == "locked_out":
        account = f"{auth} · locked out"
        until = entry.get("status_until") or ""
        countdown = _format_countdown(until, now=now)
        detail = f"active lockout · resets in {countdown}" if countdown else "active lockout"
    elif status == "resting":
        account = f"{auth} · resting"
        until = entry.get("status_until") or ""
        countdown = _format_countdown(until, now=now)
        detail = f"active rest · lifts in {countdown}" if countdown else "active rest"
    elif status == "healthy":
        account = f"{auth} · active"
        ago = _format_ago(last, now=now)
        detail = f"last served {ago}" if ago else "served in the last 24h"
    else:
        account = f"{auth} · idle"
        detail = "no calls in 24h"
    return {
        "id": f"gw:{entry['id']}",
        "label": entry["label"],
        "account": account,
        "healthy": status in {"healthy", "idle"},
        "status": status,
        "detail": detail,
    }


def _demo_capacity(*, now_iso: str | None = None) -> dict[str, Any]:
    """Synthetic 24h Capacity & Concurrency fixture for demo mode."""
    return {
        "window": "24h",
        "available": True,
        "configured": True,
        "files_scanned": 1,
        "providers": [
            {"provider": "claude", "peak_inflight": 5, "rate_limit_429_count": 2, "upstream_error_count": 1, "pace": 0.83},
            {"provider": "openai", "peak_inflight": 3, "rate_limit_429_count": 6, "upstream_error_count": 0, "pace": 1.42},
            {"provider": "gemini", "peak_inflight": 2, "rate_limit_429_count": 0, "upstream_error_count": 0, "pace": 0.66},
        ],
        "lockouts": [
            {
                "provider": "openai",
                "model": "gpt-demo",
                "why": "quota lockout: 429 rate limit",
                "status": "active",
                "until": now_iso or "",
            }
        ],
        "burn_pace": 1.42,
    }


def _demo_provider_traffic(now_dt: datetime) -> dict[str, Any]:
    """Synthetic 24h provider traffic: metered, pay-as-you-go and overflow buckets, through the real merge code."""
    now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    ago = lambda minutes: (now_dt - timedelta(minutes=minutes)).strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731
    providers = [
        {"id": "claude", "label": "Claude", "preset": "claude-pro", "auth": "subscription", "enabled": True},
        {"id": "openai", "label": "OpenAI", "preset": "openai-plus", "auth": "subscription", "enabled": True},
        {"id": "copilot", "label": "Copilot", "preset": "copilot-business", "auth": "subscription", "enabled": True},
        # Pay-as-you-go API key: no upstream quota API, so it never has a percentage bar.
        {"id": "ember-spark", "label": "Ember Spark", "preset": "ember", "auth": "api_key", "enabled": True},
        # Tail overflow bucket: only serves when the primary providers are exhausted or locked out.
        {"id": "harbor-tail", "label": "Harbor Tail", "preset": "harbor", "auth": "api_key", "enabled": True},
        {"id": "quiet-relay", "label": "Quiet Relay", "preset": "quiet", "auth": "api_key", "enabled": True},
    ]
    rollup_providers = {}
    for pid, calls, ok, limited, errors, inp, cache, out, last in (
        ("claude", 812, 799, 9, 4, 4_210_000, 2_900_000, 310_000, ago(1)),
        ("openai", 1_104, 1_081, 21, 2, 5_600_000, 3_100_000, 402_000, ago(0)),
        ("ember-spark", 16_513, 16_402, 97, 14, 88_400_000, 61_200_000, 2_950_000, ago(2)),
        ("harbor-tail", 143, 143, 0, 0, 610_000, 210_000, 44_000, ago(38)),
    ):
        rollup_providers[pid] = {
            "id": pid,
            "label": pid,
            "calls": calls,
            "ok": ok,
            "rate_limited_429": limited,
            "errors": errors,
            "input_tokens": inp,
            "cache_read_tokens": cache,
            "output_tokens": out,
            "last_served_at": last,
        }
    r5h = (now_dt + timedelta(hours=1, minutes=12)).strftime("%Y-%m-%dT%H:%M:%SZ")
    traffic = build_provider_traffic(
        providers=providers,
        rollup={"available": True, "window": "24h", "partial": False, "providers": rollup_providers},
        served={"copilot": ago(4), "quiet-relay": ago(60 * 30)},
        limit_notices=[
            {
                "provider": "ember-spark",
                "model": "ember-large",
                "why": "upstream 429 rate limit",
                "status": "active",
                "until": r5h,
            },
            {
                "provider": "openai",
                "model": "gpt-demo",
                "why": "quota lockout: 429 rate limit",
                "status": "active",
                "until": r5h,
            },
        ],
        configured=True,
        now=now_dt,
    )
    traffic["as_of"] = now_iso
    return traffic


def _demo_routing_pools(
    now_dt: datetime, gateway: dict[str, Any], traffic: dict[str, Any]
) -> dict[str, Any]:
    """Synthetic routing pools exercising nested groups, a lockout and overflow standby hops."""
    providers = [
        {"id": "claude", "label": "Claude", "enabled": True},
        {"id": "openai", "label": "OpenAI", "enabled": True},
        {"id": "copilot", "label": "Copilot", "enabled": True},
        {"id": "ember-spark", "label": "Ember Spark", "enabled": True},
        {"id": "harbor-tail", "label": "Harbor Tail", "enabled": True},
        {"id": "quiet-relay", "label": "Quiet Relay", "enabled": True},
    ]
    groups = [
        {
            "id": "studio-flash",
            "name": "Studio Flash",
            "routing": "order",
            "affinity": "session",
            "members": ["ember-spark", "openai", "harbor-tail", "quiet-relay"],
            "note": "Primary fast lane",
        },
        {
            "id": "studio-lean",
            "name": "Studio Lean",
            "routing": "weight",
            "affinity": "session",
            "members": ["quiet-relay", "copilot"],
            "note": "Cheap overflow lane",
        },
        {
            "id": "studio-worker",
            "name": "Studio Worker",
            "routing": "order",
            "affinity": "session",
            "members": ["group/studio-flash", "group/studio-lean", "harbor-tail"],
            "note": "Nested worker chain",
        },
    ]
    return build_routing_pools(
        groups=groups,
        providers=providers,
        gateway=gateway,
        traffic=traffic,
        now=now_dt,
    )


def _demo_usage_snapshot(gateway_label: str = "Gateway") -> dict[str, Any]:
    from . import rexapi

    now_dt = datetime.now(timezone.utc)
    now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    r5h = (now_dt + timedelta(hours=3, minutes=12)).strftime("%Y-%m-%dT%H:%M:%SZ")
    r7d = (now_dt + timedelta(days=4, hours=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
    month_start = now_dt.replace(day=1, hour=0, minute=0, second=0, microsecond=0).strftime("%Y-%m-%dT%H:%M:%SZ")
    cached_iso = (now_dt - timedelta(minutes=2)).strftime("%Y-%m-%dT%H:%M:%SZ")
    snapshot = {
        "as_of": now_iso,
        "unit": "left",
        "gateway": {
            "available": True,
            "label": gateway_label or "Gateway",
            "gateway_alive": True,
            "version": "0.1.demo",
            "burn_pace": 1.42,
            "limit_notices": [
                {
                    "provider": "openai",
                    "model": "gpt-demo",
                    "why": "quota lockout: 429 rate limit",
                    "status": "active",
                    "until": r5h,
                }
            ],
            "providers": [
                {
                    "id": "claude",
                    "label": "Claude",
                    "primary": True,
                    "updated_at": now_iso,
                    "windows": [
                        {"id": "5h", "label": "5h", "left_pct": 73, "used_pct": 27, "resets_at": r5h, "pace": 0.83},
                        {"id": "7d", "label": "7d", "left_pct": 79, "used_pct": 21, "resets_at": r7d, "pace": 0.58},
                    ],
                },
                {
                    "id": "openai",
                    "label": "OpenAI",
                    "primary": True,
                    "updated_at": now_iso,
                    "windows": [
                        {"id": "5h", "label": "5h", "left_pct": 96, "used_pct": 4, "resets_at": r5h, "pace": 0.21},
                        {"id": "7d", "label": "7d", "left_pct": 22, "used_pct": 78, "resets_at": r7d, "pace": 1.42},
                    ],
                },
                {
                    "id": "gemini",
                    "label": "Gemini",
                    "primary": True,
                    "updated_at": now_iso,
                    "windows": [
                        {"id": "5h", "label": "5h", "left_pct": 79, "used_pct": 21, "resets_at": r5h, "pace": 0.66},
                    ],
                },
                {
                    "id": "codex",
                    "label": "Codex",
                    "primary": False,
                    "updated_at": now_iso,
                    "windows": [
                        {"id": "5h", "label": "5h", "left_pct": 100, "used_pct": 0, "resets_at": r5h, "pace": 0.0},
                        {"id": "7d", "label": "7d", "left_pct": 98, "used_pct": 2, "resets_at": r7d, "pace": 0.11},
                    ],
                },
                {
                    # Unlimited plan: windows carry no percentage bar.
                    "id": "copilot",
                    "label": "Copilot",
                    "primary": False,
                    "updated_at": now_iso,
                    "plan": "Business",
                    "unlimited": True,
                    "windows": [
                        {"id": "chat-requests", "label": "Chat requests", "left_pct": 100, "used_pct": 0, "resets_at": "", "unlimited": True},
                        {"id": "completions", "label": "Completions", "left_pct": 100, "used_pct": 0, "resets_at": "", "unlimited": True},
                    ],
                },
            ],
        },
        "agy": {
            "available": True,
            "updated_at": now_iso,
            "stale": False,
            "error": "",
            "groups": [
                {
                    "id": "gemini",
                    "label": "Gemini",
                    "primary": True,
                    "windows": [
                        {"id": "5h", "label": "5h", "left_pct": 69, "used_pct": 31, "resets_at": r5h},
                        {"id": "7d", "label": "7d", "left_pct": 8, "used_pct": 92, "resets_at": r7d},
                    ],
                },
                {
                    "id": "3p",
                    "label": "Claude & GPT",
                    "primary": False,
                    "windows": [
                        {"id": "5h", "label": "5h", "left_pct": 100, "used_pct": 0, "resets_at": ""},
                        {"id": "7d", "label": "7d", "left_pct": 100, "used_pct": 0, "resets_at": ""},
                    ],
                },
            ],
        },
        "compute": {
            "rex_pairing": rexapi.demo_rex_pairing_status(now_dt),
            "host": {
                "available": True,
                "label": "demo-host",
                "memory": {
                    "available": True,
                    "used_gb": 10.6,
                    "free_gb": 21.4,
                    "total_gb": 32.0,
                    "used_pct": 33,
                },
                "cpu": {
                    "available": True,
                    "load_1m": 1.84,
                    "load_5m": 1.62,
                    "load_15m": 1.41,
                    "cores": 12,
                    "used_pct": 15,
                },
                "disk": {
                    "available": True,
                    "path": "/",
                    "used_gb": 182.4,
                    "free_gb": 297.6,
                    "total_gb": 480.0,
                    "used_pct": 38,
                },
                "updated_at": now_iso,
            },
            "colab": {
                "available": True,
                "configured": True,
                "reason": "",
                "backend": "colab",
                "cu_balance": 1599.58,
                "cu_floor": 100.0,
                "burn_24h": 18.4,
                "burn_method": "cu_delta",
                "active_hours_24h": 4.2,
                "active_vms": 1,
                "draining_vms": 0,
                "stopped_vms": 1,
                "booting_vms": 0,
                "unreachable_vms": 0,
                "max_vms": 3,
                "remote_active_workers": 2,
                "remote_capacity": 4,
                "draining_active_workers": 0,
                "draining_capacity": 0,
                "max_capacity": 12,
                "updated_at": now_iso,
                "pool_samples_24h": 288,
                "pct_time_high_util": 12.5,
                "pool_saturated_24h": 3,
                "pool_full_24h": 1,
                "allocation_refused_24h": 1,
            },
            "cloudflare": {
                "available": True,
                "configured": True,
                "reason": "",
                "period_start": month_start,
                "period_end": now_iso,
                "workers_requests": 1_420_000,
                "workers_errors": 124,
                "workers_quota": 10_000_000,
                "pct_used": 14.2,
                "do_requests": 84_500,
                "do_quota": 1_000_000,
                "workflows_runs": 312,
                "workflows_quota": 0,
                "updated_at": cached_iso,
                "cached_at": cached_iso,
                "stale": False,
                "error": "",
            },
            "sailbox": {
                "available": True,
                "configured": True,
                "reason": "",
                "active_count": 2,
                "total_count": 4,
                "max_sandboxes": 10,
                "telemetry_available": True,
                "runs_24h": 9,
                "total_runs": 142,
                "cost_usd": 3.42,
                "credits_left": 46.58,
                "updated_at": cached_iso,
                "cached_at": cached_iso,
                "stale": False,
                "error": "",
            },
        },
        "logins": _demo_logins(now_dt),
        "capacity": _demo_capacity(now_iso=r5h),
        "provider_traffic": _demo_provider_traffic(now_dt),
    }
    snapshot["routing_pools"] = _demo_routing_pools(now_dt, snapshot["gateway"], snapshot["provider_traffic"])
    return snapshot


def _demo_logins(now_dt: datetime) -> dict[str, Any]:
    """Demo login health: fixed subscription rows plus every provider from the traffic block.

    The traffic block is the single source of truth for lockout / rest / idle state, so
    the demo rows can never drift from what the Pay-as-you-go section renders.
    """
    items: list[dict[str, Any]] = [
        {"id": "agy", "label": "agy", "account": "signed in", "healthy": True, "status": "healthy", "detail": ""},
        {"id": "opencode", "label": "OpenCode", "account": "v2.4.0", "healthy": True, "status": "healthy", "detail": ""},
        {"id": "gw:claude", "label": "Claude", "account": "active", "healthy": True, "status": "healthy", "detail": ""},
    ]
    for entry in _demo_provider_traffic(now_dt)["items"]:
        row = _login_row_for_traffic(entry, now=now_dt)
        if entry["id"] == "claude":
            continue  # already listed above with its subscription account
        if entry["status"] == "healthy" and entry["auth"] == "subscription" and entry["id"] != "copilot":
            row = {**row, "account": "active", "detail": ""}
        items.append(row)
    degraded = [dict(row) for row in items if not row["healthy"]]
    return {
        "healthy_count": len(items) - len(degraded),
        "total_count": len(items),
        "degraded": degraded,
        "items": items,
    }


@dataclass(slots=True)
class _SwrSlot:
    data: dict[str, Any]
    at: float = float("-inf")
    refreshing: bool = False
    done_event: threading.Event | None = None


class UsageTracker:
    """Thread-safe SWR cached collector for LLM quotas, host resources, Colab CU, Cloudflare, Sailbox, and logins."""

    def __init__(
        self,
        cfg: BoardConfig,
        *,
        http_client: httpx.Client | None = None,
        active_account_getter: Callable[[], str] | None = None,
        capacity_getter: Callable[[], dict[str, Any] | None] | None = None,
        now_getter: Callable[[], datetime] | None = None,
    ) -> None:
        self.cfg = cfg
        self._http_client = http_client
        self._active_account_getter = active_account_getter
        # Reuses the EvalsTracker 120s routing cache so routing logs are never scanned twice.
        self._capacity_getter = capacity_getter
        # Test seam for relative labels ("last served 2m ago", lockout countdowns).
        self._now_getter = now_getter
        self._lock = threading.Lock()
        self._gateway_mtime: tuple[float, float] = (-1.0, -1.0)
        self._gateway_cache: dict[str, Any] = {
            "available": False,
            "label": cfg.usage_gateway_label,
            "gateway_alive": False,
            "version": "",
            "providers": [],
            "limit_notices": [],
            "burn_pace": None,
        }
        self._agy_slot = _SwrSlot(
            data={
                "available": False,
                "updated_at": "",
                "stale": False,
                "error": "",
                "groups": [],
                "active_account": "",
                "accounts": [],
            },
        )
        self._local_slot = _SwrSlot(data={})
        self._cf_slot = _SwrSlot(
            data=_empty_cloudflare_usage(cfg, configured=False, reason="not_fetched"),
        )
        # Pay-as-you-go / overflow providers: the parsed sidecar files, cached on their
        # mtimes, plus the bounded usage-log reader. Health is derived per call, not cached.
        self._usage_reader = UsageRollupReader()
        self._sidecar_sig: tuple[tuple[int, int], ...] | None = None  # nothing parsed yet
        self._sidecar_cache: tuple[list[dict[str, Any]], dict[str, str], list[dict[str, Any]]] = ([], {}, [])
        self._sailbox_slot = _SwrSlot(
            data={
                "available": False,
                "configured": False,
                "reason": "not_fetched",
                "active_count": 0,
                "total_count": 0,
                "max_sandboxes": cfg.usage_sailbox_max_sandboxes,
                "telemetry_available": False,
                "runs_24h": None,
                "total_runs": None,
                "cost_usd": None,
                "credits_left": None,
                "updated_at": "",
                "cached_at": "",
                "stale": False,
                "error": "",
            },
        )

    def _get_gateway(self, *, force: bool = False) -> dict[str, Any]:
        gdir = self.cfg.resolved_usage_gateway_dir
        if not self.cfg.usage_gateway_enabled or gdir is None:
            return {
                "available": False,
                "label": self.cfg.usage_gateway_label,
                "gateway_alive": False,
                "version": "",
                "providers": [],
                "limit_notices": [],
                "burn_pace": None,
            }
        q_mtime = 0.0
        g_mtime = 0.0
        n_mtime = 0.0
        r_mtime = 0.0
        try:
            q_mtime = (gdir / "quotas.json").stat().st_mtime
        except OSError:
            pass
        try:
            g_mtime = (gdir / "gateway.json").stat().st_mtime
        except OSError:
            pass
        try:
            n_mtime = (gdir / "limit-notices.json").stat().st_mtime
        except OSError:
            pass
        try:
            r_mtime = (gdir / "rests.json").stat().st_mtime
        except OSError:
            pass
        sig = (q_mtime, g_mtime, n_mtime, r_mtime)
        with self._lock:
            if not force and sig == self._gateway_mtime and self._gateway_mtime != (-1.0, -1.0):
                return dict(self._gateway_cache)
        data = read_gateway_usage(
            gdir,
            label=self.cfg.usage_gateway_label,
            primary_providers=self.cfg.usage_primary_providers,
            stale_hours=self.cfg.usage_stale_hours,
        )
        with self._lock:
            self._gateway_mtime = sig
            self._gateway_cache = data
            return dict(data)

    def _get_swr(
        self,
        slot: _SwrSlot,
        ttl_seconds: float,
        fetch_fn: Callable[[dict[str, Any]], dict[str, Any]],
        *,
        force: bool = False,
    ) -> dict[str, Any]:
        """Execute stale-while-revalidate caching without EVER holding `_lock` across I/O."""
        now_m = time.monotonic()
        wait_event: threading.Event | None = None
        with self._lock:
            has_cached = slot.at != float("-inf")
            fresh = has_cached and (now_m - slot.at) < ttl_seconds
            if not force and fresh:
                return dict(slot.data)
            if slot.refreshing:
                if has_cached:
                    return dict(slot.data)
                wait_event = slot.done_event
            else:
                slot.refreshing = True
                slot.done_event = threading.Event()
                prior_copy = dict(slot.data)
                use_background = has_cached and not force

        if wait_event is not None:
            wait_event.wait(timeout=15.0)
            with self._lock:
                return dict(slot.data)

        def _execute() -> dict[str, Any]:
            try:
                fresh_data = fetch_fn(prior_copy)
                with self._lock:
                    slot.data = fresh_data
                    slot.at = time.monotonic()
                    return dict(slot.data)
            except Exception as exc:
                with self._lock:
                    slot.at = time.monotonic()
                    if slot.data.get("available"):
                        slot.data = {**slot.data, "stale": True, "error": _sanitize_error(exc)}
                    else:
                        slot.data = {**prior_copy, "stale": True, "error": _sanitize_error(exc)}
                    return dict(slot.data)
            finally:
                with self._lock:
                    slot.refreshing = False
                    ev = slot.done_event
                    slot.done_event = None
                    if ev is not None:
                        ev.set()

        if use_background:
            threading.Thread(target=_execute, daemon=True).start()
            return prior_copy
        return _execute()

    def _now(self) -> datetime:
        return self._now_getter() if self._now_getter is not None else datetime.now(timezone.utc)

    def _active_account_id(self) -> str:
        if self._active_account_getter is not None:
            raw = str(self._active_account_getter() or "").strip()
            if raw and raw in self.cfg.agy_accounts:
                return raw
        return read_active_account_id(self.cfg)

    def invalidate_agy(self) -> None:
        """Clear cached Antigravity quota and login status after an account switch."""
        active_id = self._active_account_id()
        with self._lock:
            self._agy_slot.at = float("-inf")
            self._local_slot.at = float("-inf")
            raw_accounts = self._agy_slot.data.get("accounts")
            if self.cfg.agy_accounts and isinstance(raw_accounts, list) and raw_accounts:
                updated_accounts = [
                    {**row, "active": row.get("id") == active_id}
                    for row in raw_accounts
                    if isinstance(row, dict)
                ]
                active_row = next((r for r in updated_accounts if r.get("id") == active_id), None)
                if active_row is not None:
                    self._agy_slot.data = {
                        **self._agy_slot.data,
                        "available": bool(active_row.get("available")),
                        "updated_at": str(active_row.get("updated_at") or ""),
                        "stale": bool(active_row.get("stale")),
                        "error": str(active_row.get("error") or ""),
                        "groups": list(active_row.get("groups") or []),
                        "active_account": active_id,
                        "accounts": updated_accounts,
                    }

    def _empty_agy_account_row(
        self,
        acct: AgyAccountConfig,
        *,
        active_id: str,
        error: str = "",
        signed_in: bool = False,
        stale: bool = False,
    ) -> dict[str, Any]:
        return {
            "id": acct.id,
            "label": acct.label,
            "app_data_dir": acct.app_data_dir,
            "active": acct.id == active_id,
            "available": False,
            "signed_in": signed_in,
            "updated_at": stamp_now() if error else "",
            "stale": stale,
            "error": error,
            "groups": [],
            "gemini_5h_pct": None,
            "gemini_weekly_pct": None,
            "claude_5h_pct": None,
            "claude_weekly_pct": None,
        }

    def _fetch_agy(self, agy_bin: str, prev: dict[str, Any]) -> dict[str, Any]:
        if not self.cfg.agy_accounts:
            try:
                parsed = poll_agy_usage_for_dir(agy_bin, timeout=12.0)
                return {**parsed, "active_account": "", "accounts": []}
            except Exception as exc:
                if prev.get("available"):
                    return {**prev, "stale": True, "error": _sanitize_error(exc, 160), "active_account": "", "accounts": []}
                return {
                    "available": False,
                    "updated_at": stamp_now(),
                    "stale": True,
                    "error": _sanitize_error(exc, 160),
                    "groups": [],
                    "active_account": "",
                    "accounts": [],
                }

        active_id = self._active_account_id()
        prev_by_id = {
            str(a.get("id") or ""): a
            for a in (prev.get("accounts") or [])
            if isinstance(a, dict)
        }
        account_rows: list[dict[str, Any]] = []
        for acct in self.cfg.agy_accounts.values():
            is_active = acct.id == active_id
            try:
                parsed = poll_agy_usage_for_dir(
                    agy_bin,
                    app_data_dir=acct.app_data_dir,
                    timeout=8.0,
                )
                groups = list(parsed.get("groups") or [])
                pcts = _extract_agy_account_pcts(groups)
                account_rows.append({
                    "id": acct.id,
                    "label": acct.label,
                    "app_data_dir": acct.app_data_dir,
                    "active": is_active,
                    "available": bool(parsed.get("available")),
                    "signed_in": bool(parsed.get("available")),
                    "updated_at": str(parsed.get("updated_at") or stamp_now()),
                    "stale": False,
                    "error": "",
                    "groups": groups,
                    **pcts,
                })
            except Exception as exc:
                err_msg = _sanitize_error(exc, 160)
                auth_err = _is_agy_auth_error(err_msg)
                prev_row = prev_by_id.get(acct.id)
                if not auth_err and prev_row and prev_row.get("available"):
                    account_rows.append({
                        **prev_row,
                        "active": is_active,
                        "stale": True,
                        "error": err_msg,
                    })
                else:
                    account_rows.append(
                        self._empty_agy_account_row(
                            acct,
                            active_id=active_id,
                            error=err_msg,
                            signed_in=False,
                            stale=not auth_err,
                        )
                    )

        active_row = next((r for r in account_rows if r["id"] == active_id), account_rows[0])
        return {
            "available": bool(active_row["available"]),
            "updated_at": str(active_row["updated_at"]),
            "stale": bool(active_row["stale"]),
            "error": str(active_row["error"]),
            "groups": list(active_row["groups"]),
            "active_account": active_id,
            "accounts": account_rows,
        }

    def _get_agy(self, *, force: bool = False) -> dict[str, Any]:
        if not self.cfg.usage_agy_enabled:
            active_id = self._active_account_id()
            return {
                "available": False,
                "updated_at": "",
                "stale": False,
                "error": "",
                "groups": [],
                "active_account": active_id,
                "accounts": [
                    self._empty_agy_account_row(acct, active_id=active_id)
                    for acct in self.cfg.agy_accounts.values()
                ],
            }
        agy_bin = _resolve_agy_bin(self.cfg)
        if not agy_bin:
            active_id = self._active_account_id()
            return {
                "available": False,
                "updated_at": "",
                "stale": False,
                "error": "",
                "groups": [],
                "active_account": active_id,
                "accounts": [
                    self._empty_agy_account_row(acct, active_id=active_id, error="agy CLI not found")
                    for acct in self.cfg.agy_accounts.values()
                ],
            }
        ttl = max(60, self.cfg.usage_refresh_seconds)
        return self._get_swr(self._agy_slot, ttl, lambda prev: self._fetch_agy(agy_bin, prev), force=force)

    def _demo_agy_accounts_overlay(self, base_agy: dict[str, Any]) -> dict[str, Any]:
        if not self.cfg.agy_accounts:
            return {**base_agy, "active_account": "", "accounts": []}
        active_id = self._active_account_id()
        now_dt = datetime.now(timezone.utc)
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        r5h = (now_dt + timedelta(hours=3, minutes=12)).strftime("%Y-%m-%dT%H:%M:%SZ")
        r7d = (now_dt + timedelta(days=4, hours=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
        presets = [
            (69, 8, 100, 100),
            (94, 86, 100, 92),
            (52, 40, 80, 75),
        ]
        account_rows: list[dict[str, Any]] = []
        for idx, acct in enumerate(self.cfg.agy_accounts.values()):
            g5h, g7d, c5h, c7d = presets[idx % len(presets)]
            groups = [
                {
                    "id": "gemini",
                    "label": "Gemini",
                    "primary": True,
                    "windows": [
                        {"id": "5h", "label": "5h", "left_pct": g5h, "used_pct": 100 - g5h, "resets_at": r5h},
                        {"id": "7d", "label": "7d", "left_pct": g7d, "used_pct": 100 - g7d, "resets_at": r7d},
                    ],
                },
                {
                    "id": "3p",
                    "label": "Claude & GPT",
                    "primary": False,
                    "windows": [
                        {"id": "5h", "label": "5h", "left_pct": c5h, "used_pct": 100 - c5h, "resets_at": ""},
                        {"id": "7d", "label": "7d", "left_pct": c7d, "used_pct": 100 - c7d, "resets_at": ""},
                    ],
                },
            ]
            account_rows.append({
                "id": acct.id,
                "label": acct.label,
                "app_data_dir": acct.app_data_dir,
                "active": acct.id == active_id,
                "available": True,
                "signed_in": True,
                "updated_at": now_iso,
                "stale": False,
                "error": "",
                "groups": groups,
                **_extract_agy_account_pcts(groups),
            })
        active_row = next((r for r in account_rows if r["id"] == active_id), account_rows[0])
        return {
            "available": True,
            "updated_at": now_iso,
            "stale": False,
            "error": "",
            "groups": list(active_row["groups"]),
            "active_account": active_id,
            "accounts": account_rows,
        }

    def agy_accounts_snapshot(self, *, force: bool = False) -> dict[str, Any]:
        """Return configured Antigravity accounts and cached quota summaries."""
        if self.cfg.demo:
            demo_snap = _demo_usage_snapshot(self.cfg.usage_gateway_label)
            agy_data = self._demo_agy_accounts_overlay(demo_snap["agy"])
            return {
                "ok": True,
                "active_account": agy_data["active_account"],
                "accounts": agy_data["accounts"],
            }
        if not self.cfg.agy_accounts:
            return {"ok": True, "active_account": "", "accounts": []}
        agy_data = self._get_agy(force=force)
        return {
            "ok": True,
            "active_account": str(agy_data.get("active_account") or self._active_account_id()),
            "accounts": list(agy_data.get("accounts") or []),
        }

    def _fetch_local_compute(self, _prev: dict[str, Any]) -> dict[str, Any]:
        from . import host_status, rexapi

        host = read_host_resources(label=self.cfg.usage_host_label, disk_path=self.cfg.usage_disk_path)
        colab = read_colab_usage(
            self.cfg.resolved_usage_pool_hosts_file,
            self.cfg.resolved_usage_pool_sessions_file,
            default_cu_floor=self.cfg.usage_colab_cu_floor,
            cu_per_hour=self.cfg.usage_colab_cu_per_hour,
        )
        active_acct = resolve_active_account(self.cfg, active_account_override=self._active_account_id())
        agy_home = (Path.home() / ".gemini" / active_acct.app_data_dir) if active_acct is not None else None
        agy_login = host_status.read_agy_login(agy_home=agy_home, display_label=safe_account_label(active_acct))
        oc_info = host_status.probe_opencode_info(self.cfg)
        gw_states: list[dict[str, Any]] = []
        gdir = self.cfg.resolved_usage_gateway_dir
        if self.cfg.usage_gateway_enabled and gdir is not None:
            gw_states = host_status.read_gateway_provider_states(gdir, stale_hours=self.cfg.usage_stale_hours)
        return {
            "host": host,
            "colab": colab,
            "rex_pairing": rexapi.rex_pairing_status(self.cfg, now=self._now()),
            "agy_login": agy_login,
            "opencode_info": oc_info,
            "gateway_provider_states": gw_states,
        }

    def _get_local(self, *, force: bool = False) -> dict[str, Any]:
        ttl = max(5, min(60, self.cfg.usage_local_refresh_seconds))
        return self._get_swr(self._local_slot, ttl, self._fetch_local_compute, force=force)

    def _fetch_cloudflare(self, prev: dict[str, Any]) -> dict[str, Any]:
        res = fetch_cloudflare_usage(self.cfg, client=self._http_client)
        if not res.get("available") and res.get("configured") and prev.get("available"):
            return {**prev, "stale": True, "error": res.get("error") or res.get("reason") or "refresh_failed"}
        return res

    def _get_cloudflare(self, *, force: bool = False) -> dict[str, Any]:
        ttl = max(60, min(600, self.cfg.usage_remote_refresh_seconds))
        return self._get_swr(self._cf_slot, ttl, self._fetch_cloudflare, force=force)

    def _fetch_sailbox(self, prev: dict[str, Any]) -> dict[str, Any]:
        res = fetch_sailbox_usage(self.cfg, client=self._http_client)
        if not res.get("available") and res.get("configured") and prev.get("available"):
            return {**prev, "stale": True, "error": res.get("error") or res.get("reason") or "refresh_failed"}
        return res

    def _get_sailbox(self, *, force: bool = False) -> dict[str, Any]:
        ttl = max(60, min(600, self.cfg.usage_remote_refresh_seconds))
        return self._get_swr(self._sailbox_slot, ttl, self._fetch_sailbox, force=force)

    def _load_sidecars(
        self, *, force: bool = False
    ) -> tuple[list[dict[str, Any]], dict[str, str], list[dict[str, Any]]]:
        """Parsed ``providers.json`` (providers + groups) and ``served.json``, cached on their mtimes."""
        gdir = self.cfg.resolved_usage_gateway_dir
        if not self.cfg.usage_gateway_enabled or gdir is None:
            return [], {}, []
        sig = _files_sig(gdir, (PROVIDERS_FILE, SERVED_FILE))
        with self._lock:
            if not force and self._sidecar_sig == sig:
                return self._sidecar_cache
        parsed = (read_magpie_providers(gdir), read_magpie_served(gdir), read_magpie_groups(gdir))
        with self._lock:
            self._sidecar_sig = sig
            self._sidecar_cache = parsed
            return parsed

    def _get_provider_traffic(self, gateway: dict[str, Any], *, force: bool = False) -> dict[str, Any]:
        """Configured providers + 24h traffic + health.

        Only the parsed sidecar files (``providers.json`` / ``served.json``) are cached,
        on their mtimes. Health is *derived* on every call from the current limit
        notices and the current time, so a lockout that expires, or a change to
        ``limit-notices.json`` / ``rests.json``, shows up without any sidecar changing.
        The usage-log rollup keeps its own incremental cache inside ``UsageRollupReader``.
        """
        base: dict[str, Any] = {"available": False, "configured": False, "window": "24h", "partial": False, "items": []}
        gdir = self.cfg.resolved_usage_gateway_dir
        if not self.cfg.usage_gateway_enabled or gdir is None:
            return base
        providers, served, _groups = self._load_sidecars(force=force)
        rollup = self._usage_reader.read(gdir / USAGE_FILE, now=self._now())
        return build_provider_traffic(
            providers=providers,
            rollup=rollup,
            served=served,
            limit_notices=list(gateway.get("limit_notices") or []),
            configured=bool(providers),
            now=self._now(),
        )

    def _get_routing_pools(self, gateway: dict[str, Any], traffic: dict[str, Any]) -> dict[str, Any]:
        """Routing pools resolved against the current gateway quotas and traffic snapshot."""
        providers, _served, groups = self._load_sidecars()
        return build_routing_pools(
            groups=groups,
            providers=providers,
            gateway=gateway,
            traffic=traffic,
            now=self._now(),
        )

    def snapshot(self, *, force: bool = False) -> dict[str, Any]:
        if self.cfg.demo:
            snap = _demo_usage_snapshot(self.cfg.usage_gateway_label)
            if self.cfg.agy_accounts:
                snap["agy"] = self._demo_agy_accounts_overlay(snap["agy"])
            else:
                snap["agy"] = {**snap["agy"], "active_account": "", "accounts": []}
            return snap
        gateway = self._get_gateway(force=force)
        agy = self._get_agy(force=force)
        local = self._get_local(force=force)
        cloudflare = self._get_cloudflare(force=force)
        sailbox = self._get_sailbox(force=force)
        traffic = self._get_provider_traffic(gateway, force=force)
        routing_pools = self._get_routing_pools(gateway, traffic)
        logins = build_logins_summary(
            self.cfg,
            gateway_data=gateway,
            agy_quota=agy,
            agy_login=local.get("agy_login") or {},
            opencode_info=local.get("opencode_info") or {},
            gateway_provider_states=local.get("gateway_provider_states") or [],
            provider_traffic=traffic.get("items") or [],
            now=self._now(),
            active_account_override=self._active_account_id(),
        )
        from . import rexapi

        return {
            "as_of": stamp_now(),
            "unit": "left",
            "gateway": gateway,
            "agy": agy,
            "compute": {
                "host": local["host"],
                "colab": local["colab"],
                "cloudflare": cloudflare,
                "sailbox": sailbox,
                "rex_pairing": local.get("rex_pairing") or rexapi.rex_pairing_status(self.cfg, now=self._now()),
            },
            "logins": logins,
            "capacity": self._get_capacity(),
            "provider_traffic": traffic,
            "routing_pools": routing_pools,
        }

    def _empty_capacity(self) -> dict[str, Any]:
        return {
            "window": "24h",
            "available": False,
            "configured": False,
            "files_scanned": 0,
            "providers": [],
            "lockouts": [],
            "burn_pace": None,
        }

    def _get_capacity(self) -> dict[str, Any]:
        """24h routing capacity summary from the shared evals cache (never rescans routing logs)."""
        base = self._empty_capacity()
        if self.cfg.demo:
            return _demo_capacity(now_iso=None)
        try:
            routing = self._capacity_getter() if self._capacity_getter is not None else None
        except Exception:  # noqa: BLE001 - capacity card must never break the usage snapshot
            routing = None
        if not isinstance(routing, dict):
            return base
        providers = [p for p in (routing.get("providers") or []) if isinstance(p, dict)]
        return {
            "window": "24h",
            "available": bool(providers),
            "configured": bool(routing.get("configured")),
            "files_scanned": int(routing.get("files_scanned") or 0),
            "providers": providers,
            "lockouts": list(self._gateway_cache.get("limit_notices") or []),
            "burn_pace": self._gateway_cache.get("burn_pace"),
        }
