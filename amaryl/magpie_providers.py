"""Non-secret Magpie provider config + 24h per-provider traffic rollups.

Magpie providers without an upstream quota or balance API (pay-as-you-go API keys,
tail overflow buckets) never appear in ``quotas.json``, so the quota reader hides
them. This module closes that gap from three sidecar files in the configured
gateway dir:

* ``providers.json`` — the provider list. Only allow-listed non-secret fields are
  copied out (``id``, ``name``, ``preset``, an auth *kind*, ``enabled``). Keys,
  tokens, auth headers, base URLs and account addresses never leave this module.
  ``read_magpie_providers`` is deliberately standalone so a later routing-pools
  card can reuse it.
* ``served.json`` — last-served time per provider, with ``@account`` and ``#key-id``
  suffixes stripped.
* ``usage.jsonl`` — append-only per-call log, read as a bounded tail and rolled up
  into 24h per-provider ``calls`` / ``ok`` / 429s / errors / tokens. A live row is
  ``{"t": "2026-12-22T20:56:58.383923442+01:00", "provider": "...", "in": ..,
  "cache_read": .., "out": .., "status": ..}``: the timestamp key is ``t`` (ISO-8601
  with nanoseconds and any offset) and the token counts are top-level ``in`` /
  ``cache_read`` / ``out``.

Nothing here holds a lock across disk I/O beyond the scan itself (the scan is
capped in bytes and lines) so a multi-MB log never blocks a request for long, and
the result is cached on the file's ``(mtime, size)`` signature.
"""

from __future__ import annotations

import json
import re
import threading
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Mapping

# Never import from `.usage`: `usage` imports `host_status`, which imports from `.usage`.
from .backend import parse_time

PROVIDERS_FILE = "providers.json"
SERVED_FILE = "served.json"
USAGE_FILE = "usage.jsonl"

# Upper bound on one scan of `usage.jsonl`. The live log is ~19 MB; 16 MiB holds far
# more than 24h of traffic, so the rollup is exact in practice while `partial`
# tells the UI when a very chatty day had to be truncated.
USAGE_MAX_SCAN_BYTES = 16 * 1024 * 1024
USAGE_MAX_SCAN_LINES = 120_000
USAGE_CHUNK_BYTES = 1 << 20

_WINDOW = timedelta(hours=24)
_ACCOUNT_TOKEN_RE = re.compile(r"(?i)\b(?:account|acct|api[_-]?key|key|user|email|sub)\s*[:=]?\s+[A-Za-z0-9_.@-]{3,}")
_SECRET_TOKEN_RE = re.compile(r"(?i)\b(?:sk|acct|key|token)[-_][A-Za-z0-9_-]{4,}\b")
_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")

_AUTH_API_KEY_MARKERS = ("key", "token", "bearer")
_AUTH_SUBSCRIPTION_MARKERS = ("oauth", "subscription", "plan", "claude", "codex", "agy", "antigravity")
_DEFAULT_LABELS = {"fireworks-nexus": "Fireworks Nexus", "sail": "Sail"}
_STATUS_KEYS = ("status", "status_code", "statusCode", "code", "http_status")


def _clean_provider_id(raw: Any) -> str:
    """PII-safe provider id, or ``""`` when the value is an address / secret-shaped token."""
    text = str(raw or "").strip()
    if not text or _EMAIL_RE.fullmatch(text) or _SECRET_TOKEN_RE.search(text) or _ACCOUNT_TOKEN_RE.search(text):
        return ""
    # `provider@account@domain` / `provider#key-id` -> `provider`; the account part is never kept.
    for sep in ("@", "#"):
        if sep in text:
            text = text.split(sep, 1)[0].strip()
    if not text or "@" in text:
        return ""
    return re.sub(r"[^A-Za-z0-9._:-]+", "-", text).strip("-")[:64]


def _clean_label(raw: Any, provider_id: str) -> str:
    """Provider display name with emails / secret-shaped tokens removed; falls back to the id."""
    text = str(raw or "").replace("\n", " ").strip()
    if text:
        text = _EMAIL_RE.sub("", text)
        text = _SECRET_TOKEN_RE.sub("", text)
        text = _ACCOUNT_TOKEN_RE.sub("", text).strip()
    if not text or "@" in text:
        return _DEFAULT_LABELS.get(provider_id, provider_id.replace("-", " ").replace("_", " ").title())
    return text[:40]


def _auth_kind(entry: Mapping[str, Any]) -> str:
    """Auth *kind* only (``api_key`` / ``subscription``); the credential itself is never inspected."""
    for key in ("type", "auth", "authtype", "auth_type", "authmode", "auth_mode", "mode", "kind"):
        val = entry.get(key)
        if not isinstance(val, str) or not val.strip():
            continue
        low = val.strip().lower()
        if any(marker in low for marker in _AUTH_API_KEY_MARKERS):
            return "api_key"
        if any(marker in low for marker in _AUTH_SUBSCRIPTION_MARKERS):
            return "subscription"
    if entry.get("oauth") is True or entry.get("auth") is True:
        return "subscription"
    return "api_key"


def _is_enabled(entry: Mapping[str, Any]) -> bool:
    """A provider is on unless it is switched off or hidden; ``off`` / ``hidden`` win over ``enabled``."""
    if entry.get("off") is True or entry.get("hidden") is True:
        return False
    for key in ("enabled", "configured", "active"):
        val = entry.get(key)
        if isinstance(val, bool):
            return val
    return entry.get("disabled") is not True


def _load_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError):
        return None


def read_magpie_providers(gateway_dir: Path | None) -> list[dict[str, Any]]:
    """Read ``providers.json`` and return only allow-listed, non-secret provider metadata.

    A missing or malformed file yields ``[]``. Providers switched off (``off`` /
    ``hidden`` / ``enabled: false``) keep their row with ``enabled=False`` so callers
    decide whether to surface them.
    """
    if gateway_dir is None:
        return []
    raw = _load_json(gateway_dir / PROVIDERS_FILE)
    if isinstance(raw, dict):
        raw = raw.get("providers")
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for entry in raw:
        if not isinstance(entry, Mapping):
            continue
        provider_id = _clean_provider_id(entry.get("id") or entry.get("provider") or entry.get("name"))
        if not provider_id or provider_id in seen:
            continue
        seen.add(provider_id)
        out.append(
            {
                "id": provider_id,
                "label": _clean_label(entry.get("name"), provider_id),
                "preset": re.sub(r"[@#]", "", str(entry.get("preset") or ""))[:40],
                "auth": _auth_kind(entry),
                "enabled": _is_enabled(entry),
            }
        )
    return out


_GROUP_REF_PREFIX = "group/"
_MAX_GROUP_DEPTH = 4  # root group + 4 nested groups; a deeper hop stays as a skipped/depth stub.
_GROUP_HEALTH = frozenset({"locked_out", "resting", "exhausted", "off"})


def _clean_slug(raw: Any, *, default: str = "", limit: int = 24) -> str:
    """Lowercase routing / affinity slug, or ``default`` when empty or unrecognised."""
    if isinstance(raw, bool):
        return "sticky" if raw else default
    text = re.sub(r"[^a-z0-9_-]+", "-", str(raw or "").strip().lower()).strip("-")
    return text[:limit] or default


def _clean_group_note(raw: Any, *, limit: int = 160) -> str:
    """Group note with emails / secret-shaped tokens / address separators removed."""
    text = str(raw or "").replace("\n", " ").strip()
    if not text:
        return ""
    text = _EMAIL_RE.sub("", text)
    text = _SECRET_TOKEN_RE.sub("", text)
    text = _ACCOUNT_TOKEN_RE.sub("", text)
    text = re.sub(r"[@#]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()[:limit]


def _clean_model_ref(raw: Any) -> str:
    """Model part of a ``provider/model`` hop ref, PII-safe and free of ``@`` / ``#`` suffixes."""
    if not isinstance(raw, str):
        return ""
    text = raw.strip()
    if not text or _EMAIL_RE.fullmatch(text) or _SECRET_TOKEN_RE.search(text) or _ACCOUNT_TOKEN_RE.search(text):
        return ""
    for sep in ("@", "#"):
        if sep in text:
            text = text.split(sep, 1)[0].strip()
    text = re.sub(r"[^A-Za-z0-9._:/+-]+", "-", text).strip("-")
    return text[:64]


def _clean_member_ref(raw: Any) -> str:
    """Clean one routing member ref: ``provider``, ``provider/model`` or ``group/<id>``.

    ``@account`` and ``#key-id`` suffixes are stripped, emails and secret-shaped values
    are dropped, and a nested group keeps its ``group/`` prefix.
    """
    if not isinstance(raw, str):
        return ""
    text = raw.strip()
    if not text or _EMAIL_RE.fullmatch(text) or _SECRET_TOKEN_RE.search(text) or _ACCOUNT_TOKEN_RE.search(text):
        return ""
    for sep in ("@", "#"):
        if sep in text:
            text = text.split(sep, 1)[0].strip()
    if not text:
        return ""
    if text.lower().startswith(_GROUP_REF_PREFIX):
        group_id = _clean_provider_id(text[len(_GROUP_REF_PREFIX) :])
        return f"{_GROUP_REF_PREFIX}{group_id}" if group_id else ""
    if "/" in text:
        provider_raw, model_raw = text.split("/", 1)
        provider_id = _clean_provider_id(provider_raw)
        if not provider_id:
            return ""
        model = _clean_model_ref(model_raw)
        return f"{provider_id}/{model}" if model else provider_id
    return _clean_provider_id(text)


def _member_ref_from_entry(entry: Mapping[str, Any]) -> str:
    """Routing member ref from a mapping member (``provider``/``model``, ``ref``, ``member``, ...)."""
    provider_raw = entry.get("provider") or entry.get("provider_id")
    if provider_raw:
        provider_ref = _clean_member_ref(provider_raw)
        if not provider_ref or provider_ref.lower().startswith(_GROUP_REF_PREFIX):
            return provider_ref
        model_raw = entry.get("model") if entry.get("model") is not None else entry.get("served")
        model = _clean_model_ref(model_raw) if model_raw else ""
        if "/" in provider_ref or not model:
            return provider_ref
        return f"{provider_ref}/{model}"
    for key in ("ref", "member", "id", "name"):
        val = entry.get(key)
        if val is not None:
            ref = _clean_member_ref(val)
            if ref:
                return ref
    return ""


def _group_routing(entry: Mapping[str, Any]) -> tuple[str, str]:
    """``(routing, affinity)`` from a group entry across ``routing`` / ``strategy`` / ``stickiness`` variants."""
    routing_raw = entry.get("routing")
    affinity_raw = entry.get("affinity")
    if affinity_raw is None:
        affinity_raw = entry.get("stickiness")
    if isinstance(routing_raw, Mapping):
        inner_affinity = routing_raw.get("affinity")
        if inner_affinity is None:
            inner_affinity = routing_raw.get("stickiness")
        if inner_affinity is not None and affinity_raw is None:
            affinity_raw = inner_affinity
        routing_raw = (
            routing_raw.get("strategy")
            or routing_raw.get("mode")
            or routing_raw.get("type")
            or routing_raw.get("kind")
            or routing_raw.get("name")
        )
    if routing_raw is None or routing_raw == "":
        routing_raw = entry.get("strategy")
    if routing_raw is None or routing_raw == "":
        routing_raw = entry.get("mode")
    return _clean_slug(routing_raw, default="order"), _clean_slug(affinity_raw, default="")


def read_magpie_groups(gateway_dir: Path | None) -> list[dict[str, Any]]:
    """Read ``providers.json`` ``groups`` as routing pools, allow-listing only non-secret fields.

    Copies ``id``, ``name``, ``routing``, ``affinity``, ordered ``members`` and ``note`` only;
    keys, tokens, auth headers, base URLs and account addresses never leave this reader.
    A missing/malformed file or a config without groups yields ``[]``.
    """
    if gateway_dir is None:
        return []
    raw = _load_json(gateway_dir / PROVIDERS_FILE)
    if not isinstance(raw, Mapping):
        return []
    raw_groups = raw.get("groups")
    if isinstance(raw_groups, Mapping):
        items: list[tuple[Any, Any]] = list(raw_groups.items())
    elif isinstance(raw_groups, list):
        items = [(None, entry) for entry in raw_groups]
    else:
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for key, entry in items:
        if not isinstance(entry, Mapping):
            continue
        group_id = _clean_provider_id(entry.get("id") or entry.get("group") or key)
        if not group_id or group_id in seen:
            continue
        raw_members = entry.get("members")
        if not isinstance(raw_members, list):
            continue
        members: list[str] = []
        seen_members: set[str] = set()
        for item in raw_members:
            ref = _member_ref_from_entry(item) if isinstance(item, Mapping) else _clean_member_ref(item)
            if not ref or ref in seen_members:
                continue
            seen_members.add(ref)
            members.append(ref)
        if not members:
            continue
        routing, affinity = _group_routing(entry)
        seen.add(group_id)
        out.append(
            {
                "id": group_id,
                "name": _clean_label(entry.get("name"), group_id),
                "routing": routing,
                "affinity": affinity,
                "members": members,
                "note": _clean_group_note(entry.get("note")),
            }
        )
    return out


def _parse_ts(raw: Any) -> datetime | None:
    """Epoch seconds/milliseconds or ISO-8601 -> aware UTC datetime."""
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
    if not text or text.startswith("1970-01-01"):
        return None
    candidate = text
    try:
        if "." in candidate:
            head, tail = candidate.split(".", 1)
            tz_pos = max(tail.find("Z"), tail.find("+"), tail.find("-"))
            if tz_pos > 6:
                candidate = f"{head}.{tail[:6]}{tail[tz_pos:]}"
        dt = datetime.fromisoformat(candidate.replace("Z", "+00:00"))
        return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return parse_time(text)


def read_magpie_served(gateway_dir: Path | None, *, now: datetime | None = None) -> dict[str, str]:
    """Last-served time per provider from ``served.json`` (ISO-8601 UTC, suffix-free ids)."""
    if gateway_dir is None:
        return {}
    raw = _load_json(gateway_dir / SERVED_FILE)
    if not isinstance(raw, Mapping):
        return {}
    ref_now = now or datetime.now(timezone.utc)
    if ref_now.tzinfo is None:
        ref_now = ref_now.replace(tzinfo=timezone.utc)
    latest: dict[str, datetime] = {}
    for key, val in raw.items():
        provider_id = _clean_provider_id(key)
        if not provider_id:
            continue
        stamp = val.get("at") if isinstance(val, Mapping) else val
        dt = _parse_ts(stamp)
        if dt is None:
            continue
        dt = dt.astimezone(timezone.utc)
        # Several account / key suffixed keys collapse onto one provider id: keep the
        # newest stamp of them all, never whichever key happened to be read last.
        if provider_id not in latest or dt > latest[provider_id]:
            latest[provider_id] = dt
    out: dict[str, str] = {}
    for provider_id, dt in latest.items():
        if dt > ref_now + timedelta(minutes=5):
            dt = ref_now  # clock skew: a future stamp reads as "just now"
        out[provider_id] = dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    return out


def _to_int(raw: Any) -> int:
    if raw is None or isinstance(raw, bool):
        return 0
    if isinstance(raw, (int, float)):
        return max(0, int(raw))
    if isinstance(raw, str):
        try:
            return max(0, int(float(raw)))
        except ValueError:
            return 0
    return 0


def _first_int(src: Mapping[str, Any], *keys: str) -> int:
    for key in keys:
        if src.get(key) is not None:
            return _to_int(src.get(key))
    return 0


def _row_provider(row: Mapping[str, Any]) -> str:
    """Provider id of a usage row across Magpie schema variants (account suffixes stripped)."""
    candidates: list[Any] = [row.get("provider")]
    usage = row.get("usage")
    if isinstance(usage, list):
        candidates.extend(item.get("provider") for item in reversed(usage) if isinstance(item, Mapping))
    elif isinstance(usage, Mapping):
        candidates.append(usage.get("provider"))
    for key in ("tries", "attempts"):
        tries = row.get(key)
        if isinstance(tries, list):
            candidates.extend(
                item.get("provider") or item.get("id") for item in reversed(tries) if isinstance(item, Mapping)
            )
    for cand in candidates:
        pid = _clean_provider_id(cand)
        if pid:
            return pid
    served = str(row.get("served") or row.get("model") or "").strip()
    if "/" in served and not served.lower().startswith("group/"):
        return _clean_provider_id(served.split("/", 1)[0])
    return ""


def _row_tokens(row: Mapping[str, Any]) -> tuple[int, int, int]:
    """``(input, cache_read, output)`` tokens of a usage row across schema variants.

    The live log writes the short keys (``in`` / ``cache_read`` / ``out``) at the top
    level of the row; nested ``usage`` / ``tokens`` objects are older dialects.
    """
    inp = cache = out = 0

    def _add(src: Mapping[str, Any]) -> None:
        nonlocal inp, cache, out
        inp += _first_int(src, "in", "input", "input_tokens", "prompt_tokens")
        out += _first_int(src, "out", "output", "output_tokens", "completion_tokens")
        cache += _first_int(src, "cache_read", "cached", "cached_tokens", "cache_read_tokens", "cache_read_input_tokens")

    usage = row.get("usage")
    if isinstance(usage, list):
        # Failover rows list every attempt; only the entry that actually served (the
        # last one) owns the tokens, so a provider is never credited for another's usage.
        winners = [item for item in usage if isinstance(item, Mapping)]
        if winners:
            _add(winners[-1])
    elif isinstance(usage, Mapping):
        _add(usage)
    tokens = row.get("tokens")
    if isinstance(tokens, Mapping):
        _add(tokens)
    if inp == 0:
        inp = _first_int(row, "in", "input", "input_tokens", "prompt_tokens")
    if cache == 0:
        cache = _first_int(row, "cache_read", "cached", "cache_read_tokens")
    if out == 0:
        out = _first_int(row, "out", "output", "output_tokens", "completion_tokens")
    return inp, cache, out


def _row_status(row: Mapping[str, Any]) -> int:
    """HTTP status of a usage row; ``0`` means "failed without a status" (an error was recorded)."""
    for key in _STATUS_KEYS:
        val = row.get(key)
        if isinstance(val, bool) or val is None:
            continue
        if isinstance(val, (int, float)) and 0 < int(val) < 1000:
            return int(val)
        text = str(val).strip()
        if text.isdigit() and 0 < int(text) < 1000:
            return int(text)
        low = text.lower()
        if low in {"ok", "success"}:
            return 200
        if low in {"error", "failed", "failure", "timeout", "refused"}:
            return 0
        if "429" in low or "rate" in low and "limit" in low:
            return 429
    if row.get("error"):
        return 0
    return 200


def _empty_counts() -> dict[str, int]:
    return {
        "calls": 0,
        "ok": 0,
        "rate_limited_429": 0,
        "errors": 0,
        "input_tokens": 0,
        "cache_read_tokens": 0,
        "output_tokens": 0,
    }


def _provider_label(provider_id: str) -> str:
    return _DEFAULT_LABELS.get(provider_id, provider_id.replace("-", " ").replace("_", " ").title())


class UsageRollupReader:
    """Bounded, mtime-cached reader that rolls Magpie ``usage.jsonl`` up per provider over 24h.

    ``usage.jsonl`` is append-only, so the reader keeps one small aggregate per
    ``(provider, minute)`` and on each call consumes only the bytes appended since
    the previous scan. A scan is capped in bytes and lines and starts from a bounded
    tail on first sight of a file, so a ~19 MB log is never read end to end. Memory
    is bounded by 24h of per-minute buckets (never by file size), and results are
    cached on the file's ``(mtime, size)`` signature: an unchanged file costs two
    ``stat`` calls and nothing else.
    """

    _FINGERPRINT_BYTES = 256

    def __init__(
        self,
        *,
        max_scan_bytes: int = USAGE_MAX_SCAN_BYTES,
        max_scan_lines: int = USAGE_MAX_SCAN_LINES,
    ) -> None:
        self._max_scan_bytes = max(1, int(max_scan_bytes))
        self._max_scan_lines = max(1, int(max_scan_lines))
        self._lock = threading.Lock()
        self._key: tuple[str, int, int] | None = None  # (path, inode, device)
        self._sig: tuple[int, int] | None = None  # (mtime_ns, size) of the last scan
        self._offset = 0
        self._fingerprint = b""
        self._buckets: dict[tuple[str, int], dict[str, int]] = {}  # (provider, minute) -> counts
        self._partial = False  # a scan hit its line cap this call
        self._truncated = False  # the bounded first scan skipped older rows (sticky per file)

    def invalidate(self) -> None:
        with self._lock:
            self._clear_locked()

    def read(self, path: Path | None, *, now: datetime | None = None) -> dict[str, Any]:
        """Return ``{available, window, partial, scanned_bytes, providers}`` for the trailing 24h."""
        out: dict[str, Any] = {
            "available": False,
            "window": "24h",
            "partial": False,
            "scanned_bytes": 0,
            "providers": {},
        }
        if path is None:
            return out
        try:
            st = path.stat()
        except OSError:
            with self._lock:
                if self._key is not None:
                    self._clear_locked()
            return out

        ref_now = now or datetime.now(timezone.utc)
        cutoff_s = (ref_now - _WINDOW).timestamp()
        now_s = ref_now.timestamp()
        with self._lock:
            key = (str(path), st.st_ino, st.st_dev)
            sig = (st.st_mtime_ns, st.st_size)
            scanned = 0
            if self._key == key and self._sig == sig:
                # Unchanged since the last complete scan: nothing to read, just age the rollup.
                out["partial"] = self._truncated
                self._rollup_locked(out, cutoff_s)
                return out
            if self._key != key or st.st_size < self._offset or not self._same_stream_locked(path, st.st_size):
                # Different file, truncated/rotated, or rewritten in place: start over from a bounded tail.
                self._clear_locked()
                self._key = key
                self._offset = max(0, st.st_size - self._max_scan_bytes)
                self._truncated = self._offset > 0
            scanned, partial = self._scan_locked(path, self._offset, now_s, cutoff_s)
            self._offset += scanned
            self._partial = partial or self._truncated
            if not partial:
                self._sig = sig
            self._fingerprint = self._tail_bytes_locked(path, self._offset)
            out["scanned_bytes"] = scanned
            out["partial"] = self._partial
            self._rollup_locked(out, cutoff_s)
        return out

    def _clear_locked(self) -> None:
        self._key = None
        self._sig = None
        self._offset = 0
        self._fingerprint = b""
        self._buckets = {}
        self._partial = False
        self._truncated = False

    def _tail_bytes_locked(self, path: Path, upto: int) -> bytes:
        """Last few bytes ending at ``upto``; used to recognise in-place rewrites."""
        start = max(0, upto - self._FINGERPRINT_BYTES)
        try:
            with path.open("rb") as handle:
                handle.seek(start)
                data = handle.read(upto - start)
        except OSError:
            return b""
        return data[-self._FINGERPRINT_BYTES :]

    def _same_stream_locked(self, path: Path, size: int) -> bool:
        if not self._fingerprint or self._offset > size:
            return False
        return self._tail_bytes_locked(path, self._offset) == self._fingerprint

    def _rollup_locked(self, out: dict[str, Any], cutoff_s: float) -> None:
        cutoff_min = int(cutoff_s // 60)
        providers: dict[str, dict[str, Any]] = {}
        stale: list[tuple[str, int]] = []
        for (pid, minute), counts in self._buckets.items():
            if minute < cutoff_min:
                stale.append((pid, minute))
                continue
            row = providers.get(pid)
            if row is None:
                row = providers[pid] = {"id": pid, "label": _provider_label(pid), **_empty_counts(), "last_minute": minute}
            row["calls"] += counts["calls"]
            row["ok"] += counts["ok"]
            row["rate_limited_429"] += counts["429"]
            row["errors"] += counts["err"]
            row["input_tokens"] += counts["in"]
            row["cache_read_tokens"] += counts["cr"]
            row["output_tokens"] += counts["out"]
            row["last_minute"] = max(row["last_minute"], minute)
        for key in stale:
            del self._buckets[key]
        for pid, row in providers.items():
            minute = row.pop("last_minute")
            row["last_served_at"] = datetime.fromtimestamp(minute * 60, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        out["providers"] = providers
        out["available"] = bool(providers)

    def _scan_locked(self, path: Path, start: int, now_s: float, cutoff_s: float) -> tuple[int, bool]:
        """Consume whole lines from ``start``; returns ``(bytes_consumed, partial)``. Caller holds the lock."""
        budget = self._max_scan_bytes
        consumed = 0
        lines = 0
        partial = False
        leftover = b""
        try:
            size = path.stat().st_size
        except OSError:
            return 0, False
        with path.open("rb") as handle:
            skip_first = False
            if start > 0:
                # A bounded tail may begin mid-line: drop the cut first line, but only
                # when `start` is not already sitting on a line boundary.
                handle.seek(start - 1)
                skip_first = handle.read(1) != b"\n"
            end = min(size, start + budget)
            pos = start  # absolute file offset just past the bytes read so far
            while pos < end:
                chunk = handle.read(min(USAGE_CHUNK_BYTES, end - pos))
                if not chunk:
                    break
                data = leftover + chunk
                base = pos - len(leftover)  # absolute offset of `data[0]`
                pos += len(chunk)
                cut = data.rfind(b"\n")
                if cut < 0:
                    leftover = data
                    continue
                leftover = data[cut + 1 :]
                cursor = 0
                while cursor <= cut:
                    nl = data.find(b"\n", cursor)
                    raw = data[cursor:nl]
                    line_start = base + cursor
                    cursor = nl + 1
                    if skip_first:
                        skip_first = False
                        continue
                    text = raw.strip()
                    if text:
                        lines += 1
                        if lines > self._max_scan_lines:
                            partial = True
                            break
                        self._consume(text, now_s, cutoff_s)
                    consumed = line_start + len(raw) + 1 - start
                if partial:
                    break
            # Whatever is left (a half-written trailing row or rows past the line cap)
            # stays unconsumed and is picked up by the next scan.
        return max(0, consumed), partial

    def _consume(self, text: bytes, now_s: float, cutoff_s: float) -> None:
        try:
            row = json.loads(text)
        except ValueError:
            return
        if not isinstance(row, dict):
            return
        ts = _parse_ts(row.get("t") or row.get("ts") or row.get("at") or row.get("timestamp") or row.get("time"))
        if ts is None:
            return
        ts_s = ts.timestamp()
        if ts_s < cutoff_s or ts_s > now_s + 300:
            return
        provider = _row_provider(row)
        if not provider:
            return
        status = _row_status(row)
        inp, cache, out = _row_tokens(row)
        minute = int(ts_s // 60)
        counts = self._buckets.get((provider, minute))
        if counts is None:
            counts = self._buckets[(provider, minute)] = {"calls": 0, "ok": 0, "429": 0, "err": 0, "in": 0, "cr": 0, "out": 0}
        counts["calls"] += 1
        counts["ok"] += 1 if 200 <= status < 400 else 0
        counts["429"] += 1 if status == 429 else 0
        counts["err"] += 1 if (status == 0 or status >= 400) and status != 429 else 0
        counts["in"] += inp
        counts["cr"] += cache
        counts["out"] += out
