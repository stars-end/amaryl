"""Native OpenCode V2 HTTP + coalesced SSE client and payload normalizer.

Drives Amaryl's zero-iframe native OpenCode conversation pane across both the
local OpenCode server (:4096) and allowlisted remote worker-pool hosts
(:4101–:4103), with strict SSRF validation and O_NOFOLLOW password_ref checks.
"""

from __future__ import annotations

import asyncio
from collections import OrderedDict
from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import time
from typing import Any, AsyncIterator
from urllib.parse import quote, urlsplit

import httpx

from .backend import stamp_now
from .config import BoardConfig
from .widgets import attach_widgets
from .opencode_client import (
    TtlCache,
    basic_auth_headers,
    loopback_opencode_base,
    normalize_loopback_origin,
    validate_password_file,
)
from .session_identity import (
    POOL_HOST_NAME_RE,
    SESSION_ID_RE,
    StrategyIsolationError,
    read_worker_pool_hosts,
    resolve_pool_host_password_file,
    resolve_target_kind,
    strategy_destination_session_id,
)
from .async_utils import await_or_shutdown

PERM_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
ALLOWED_PERMISSION_DECISIONS = frozenset({"once", "always", "reject"})


def normalize_opencode_prompt_id(raw: str) -> str:
    """Normalize a prompt idempotency key to the OpenCode V2 `msg_` schema.

    Empty ids stay empty (omitted from payloads). Ids that already carry the
    `msg_` prefix are preserved verbatim. Any other valid id is prefixed once
    so the mapping stays deterministic and 1:1 for idempotency.
    """
    clean = str(raw or "").strip()
    if not clean:
        return ""
    if not PERM_ID_RE.fullmatch(clean):
        raise OpenCodeBadRequestError("Invalid OpenCode prompt id.")
    if clean.startswith("msg_"):
        return clean
    candidate = f"msg_{clean}"
    if not PERM_ID_RE.fullmatch(candidate):
        raise OpenCodeBadRequestError("Invalid OpenCode prompt id.")
    return candidate


DEFAULT_MESSAGE_LIMIT = 50
MAX_MESSAGE_LIMIT = 200
TOOL_INPUT_MAX_CHARS = 800
TOOL_OUTPUT_MAX_CHARS = 1800
TOOL_DIFF_TEXT_MAX_CHARS = 4000
TOOL_MAX_DIFFS = 3
TRUNCATION_MARKER = "… [truncated]"
DELTA_COALESCE_SECONDS = 0.045
SSE_HEARTBEAT_SECONDS = 25.0
# OpenCode keeps idle HTTP connections for 60 seconds; match that so pooled
# REST connections are reused instead of re-handshaking on every poll.
OPENCODE_KEEPALIVE_SECONDS = 60.0
OPENCODE_MAX_CONNECTIONS = 32
OPENCODE_MAX_KEEPALIVE_CONNECTIONS = 8
OPENCODE_CATALOG_RESOURCES = frozenset({
    "config",
    "model",
    "provider",
    "agent",
    "skill",
    "project",
    "location",
})
OPENCODE_CATALOG_TTL_SECONDS = 30.0
OPENCODE_CATALOG_MAX_ENTRIES = 32
_UNSUPPORTED_PERM_CACHE: TtlCache[str, bool] = TtlCache(ttl_seconds=600.0)


class OpenCodeBadRequestError(ValueError):
    """Raised when session_id, perm_id, decision, or prompt params are invalid."""


class OpenCodeSecurityError(PermissionError):
    """Raised when server target or password_ref fails SSRF / O_NOFOLLOW policy."""


class OpenCodeNotFoundError(KeyError):
    """Raised when an allowlisted pool host or upstream session is not found."""


class OpenCodeUnavailableError(RuntimeError):
    """Raised when the OpenCode server is unconfigured or unreachable."""


class OpenCodeUpstreamError(RuntimeError):
    """Raised on upstream OpenCode HTTP failures without exposing secrets."""

    def __init__(self, message: str, *, status_code: int = 502) -> None:
        super().__init__(message)
        self.status_code = int(status_code)


@dataclass(frozen=True)
class OpenCodeTarget:
    upstream_base: str
    password_file: Path | None
    server_key: str
    demo: bool = False
    kind: str = "execution"
    # Inline Basic-auth password from OpenCode's shared service.json descriptor.
    # Never logged or serialized; file-backed targets keep using password_file.
    password: str | None = field(default=None, repr=False)
    service_json: Path | None = field(default=None, repr=False)

    @property
    def is_strategy(self) -> bool:
        return self.kind == "strategy"

    def auth_headers(self, *, base_headers: dict[str, str] | None = None) -> dict[str, str]:
        """Build request headers for this target (file or inline service.json auth)."""
        return basic_auth_headers(
            self.password_file,
            password=self.password,
            base_headers=base_headers,
        )


def validate_session_id(session_id: str) -> str:
    clean = (session_id or "").strip()
    if not SESSION_ID_RE.fullmatch(clean):
        raise OpenCodeBadRequestError("Invalid OpenCode session_id.")
    return clean


def validate_perm_id(perm_id: str) -> str:
    clean = (perm_id or "").strip()
    if not PERM_ID_RE.fullmatch(clean):
        raise OpenCodeBadRequestError("Invalid OpenCode permission id.")
    return clean


def _truncate(text: str, max_chars: int) -> str:
    if not text or len(text) <= max_chars:
        return text
    if max_chars <= len(TRUNCATION_MARKER):
        return text[:max_chars]
    return text[: max_chars - len(TRUNCATION_MARKER)].rstrip() + TRUNCATION_MARKER


def _ms_to_iso(raw: Any) -> str:
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return ""
    if val <= 0:
        return ""
    sec = val / 1000.0 if val >= 1_000_000_000_000 else val
    try:
        return datetime.fromtimestamp(sec, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (OverflowError, OSError, ValueError):
        return ""


def _format_model(raw: Any) -> str:
    if isinstance(raw, str):
        return raw.strip()
    if isinstance(raw, dict):
        model_id = str(raw.get("id") or raw.get("modelID") or "").strip()
        provider_id = str(raw.get("providerID") or raw.get("provider") or "").strip()
        if provider_id and model_id and "/" not in model_id:
            return f"{provider_id}/{model_id}"
        return model_id or provider_id
    return ""


def _normalize_tokens(raw: Any, *, context_limit: Any = None) -> dict[str, Any]:
    if not isinstance(raw, dict):
        out: dict[str, Any] = {
            "used": 0,
            "input": 0,
            "output": 0,
            "reasoning": 0,
            "cache": {"read": 0, "write": 0},
        }
        if isinstance(context_limit, (int, float)) and context_limit > 0:
            out["size"] = int(context_limit)
        return out
    inp = int(raw.get("input") or 0)
    out_tok = int(raw.get("output") or 0)
    reas = int(raw.get("reasoning") or 0)
    raw_cache = raw.get("cache") if isinstance(raw.get("cache"), dict) else {}
    cache_read = int(raw_cache.get("read") or 0)
    cache_write = int(raw_cache.get("write") or 0)
    total = int(raw.get("total") or raw.get("used") or (inp + out_tok + reas + cache_read))
    res: dict[str, Any] = {
        "used": total,
        "input": inp,
        "output": out_tok,
        "reasoning": reas,
        "cache": {"read": cache_read, "write": cache_write},
    }
    size_val = raw.get("size") or context_limit
    if isinstance(size_val, (int, float)) and size_val > 0:
        res["size"] = int(size_val)
    return res


def _to_nonneg_int(value: Any, default: int = 0) -> int:
    try:
        if isinstance(value, bool):
            return default
        num = int(float(value))
        return max(0, num)
    except (TypeError, ValueError):
        return default


def _pill_text(value: Any, *, limit: int = 200) -> str:
    text = " ".join(str(value or "").split())
    return text[:limit]


def _extract_thinking_meta(raw: Any) -> dict[str, Any]:
    """Read OpenCode/Claude thinking display titles/updates (v2.6.7 #74847) if present."""
    if not isinstance(raw, dict):
        return {}
    sources: list[dict[str, Any]] = []
    for key in ("display", "thinking", "reasoning"):
        nested = raw.get(key)
        if isinstance(nested, dict):
            sources.append(nested)
    sources.append(raw)
    title = ""
    update = ""
    updates: list[str] = []
    for src in sources:
        if not title:
            candidate = src.get("thinking_title") or src.get("title") or src.get("label") or src.get("heading") or src.get("headline")
            if candidate:
                title = _pill_text(candidate)
        if not update:
            candidate = (
                src.get("thinking_update")
                or src.get("update")
                or src.get("status")
                or src.get("summary")
            )
            if candidate:
                update = _pill_text(candidate)
        raw_updates = src.get("thinking_updates") or src.get("updates") or src.get("history")
        if isinstance(raw_updates, list):
            for item in raw_updates:
                clean = _pill_text(item)
                if clean and clean not in updates:
                    updates.append(clean)
    out: dict[str, Any] = {}
    if title:
        out["thinking_title"] = title
    if update:
        out["thinking_update"] = update
    if updates:
        out["thinking_updates"] = updates[-20:]
    return out


def _source_tokens(raw: dict[str, Any], breakdown: dict[str, Any], keys: tuple[str, ...]) -> int:
    for container in (breakdown, raw):
        for key in keys:
            if key not in container:
                continue
            value = container.get(key)
            if isinstance(value, dict):
                for sub in ("tokens", "used", "value", "count", "size"):
                    if sub in value:
                        return _to_nonneg_int(value.get(sub))
                if key == "cache":
                    return _to_nonneg_int(value.get("read")) + _to_nonneg_int(value.get("write"))
                continue
            num = _to_nonneg_int(value)
            if num or value == 0:
                return num
    return 0


def _count_cache_busts(turns: list[dict[str, Any]]) -> int:
    busts = 0
    for i in range(1, len(turns)):
        prev, cur = turns[i - 1], turns[i]
        prev_cache = _to_nonneg_int(prev.get("cache_read"))
        cur_cache = _to_nonneg_int(cur.get("cache_read"))
        prev_tokens = _to_nonneg_int(prev.get("tokens"))
        cur_tokens = _to_nonneg_int(cur.get("tokens"))
        if prev_cache > 0 and cur_cache < prev_cache * 0.5 and cur_tokens >= prev_tokens * 0.5:
            busts += 1
    return busts


def _derive_context_stats(messages: list[dict[str, Any]], tokens: dict[str, Any] | None) -> dict[str, Any] | None:
    used = _to_nonneg_int((tokens or {}).get("used"))
    size = _to_nonneg_int((tokens or {}).get("size"))
    sources = {"system": 0, "tools": 0, "messages": 0, "cache": 0, "media": 0}
    turns: list[dict[str, Any]] = []
    compactions = 0
    for msg in messages or []:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "")
        source = str(msg.get("source") or "")
        if source == "compaction":
            compactions += 1
            continue
        text = str(msg.get("text") or "")
        reasoning = str(msg.get("reasoning") or msg.get("thoughts") or "")
        if role == "system":
            sources["system"] += max(1, len(text) // 4) if text.strip() else 0
        else:
            combined = text + ("\n" + reasoning if reasoning else "")
            sources["messages"] += max(1, len(combined) // 4) if combined.strip() else 0
        tools = msg.get("tool_calls") or msg.get("tools") or []
        if isinstance(tools, list):
            for tool in tools:
                if not isinstance(tool, dict):
                    continue
                blob = " ".join(str(tool.get(k) or "") for k in ("title", "input", "output", "summary"))
                if blob.strip():
                    sources["tools"] += max(1, len(blob) // 4)
        images = msg.get("images")
        if isinstance(images, list) and images:
            sources["media"] += len(images) * 1200
        msg_tokens = msg.get("tokens") if isinstance(msg.get("tokens"), dict) else None
        if msg_tokens:
            cache = msg_tokens.get("cache") if isinstance(msg_tokens.get("cache"), dict) else {}
            turns.append({
                "turn": len(turns) + 1,
                "tokens": _to_nonneg_int(msg_tokens.get("used") or msg_tokens.get("total")),
                "cache_read": _to_nonneg_int(cache.get("read") if cache else msg_tokens.get("cache_read")),
                "cache_write": _to_nonneg_int(cache.get("write") if cache else msg_tokens.get("cache_write")),
            })
    token_cache = (tokens or {}).get("cache") if isinstance((tokens or {}).get("cache"), dict) else {}
    cache_total = _to_nonneg_int(token_cache.get("read")) + _to_nonneg_int(token_cache.get("write"))
    if cache_total:
        sources["cache"] = cache_total
    elif turns:
        last = turns[-1]
        sources["cache"] = _to_nonneg_int(last.get("cache_read")) + _to_nonneg_int(last.get("cache_write"))
    if used <= 0:
        used = max(sum(sources.values()), sum(_to_nonneg_int(t.get("tokens")) for t in turns))
    if sum(sources.values()) == 0 and used > 0:
        sources["messages"] = used
    if not turns and used > 0:
        turns = [{
            "turn": 1,
            "tokens": used,
            "cache_read": _to_nonneg_int(token_cache.get("read")),
            "cache_write": _to_nonneg_int(token_cache.get("write")),
        }]
    if used <= 0 and size <= 0 and not turns and not compactions:
        return None
    return {
        "used": used,
        "size": size,
        "sources": sources,
        "compactions": compactions,
        "turns": turns,
        "cache_busts": _count_cache_busts(turns),
        "origin": "derived",
    }


def normalize_opencode_context_stats(
    session_info: dict[str, Any] | None,
    messages: list[dict[str, Any]],
    tokens: dict[str, Any] | None,
) -> dict[str, Any] | None:
    """Normalize OpenCode v2.6.3+ context-panel stats, with a derived fallback."""
    info = session_info if isinstance(session_info, dict) else {}
    raw: dict[str, Any] | None = None
    for key in ("context", "context_stats", "contextStats", "context_panel", "contextPanel", "context_panel_stats", "contextPanelStats"):
        candidate = info.get(key)
        if isinstance(candidate, dict):
            raw = candidate
            break
    if raw is None:
        stats = info.get("stats")
        if isinstance(stats, dict):
            for key in ("context", "context_stats", "contextStats"):
                candidate = stats.get(key)
                if isinstance(candidate, dict):
                    raw = candidate
                    break
    if raw is not None:
        for wrapper in ("stats", "data", "context"):
            nested = raw.get(wrapper)
            if isinstance(nested, dict):
                raw = nested
                break
    fallback = _derive_context_stats(messages, tokens)
    if raw is None:
        return fallback

    used = 0
    for key in ("used", "total", "tokens", "used_tokens", "usedTokens", "context_used", "contextUsed", "current"):
        if key in raw:
            used = _to_nonneg_int(raw.get(key))
            if used:
                break
    if used <= 0 and fallback:
        used = _to_nonneg_int(fallback.get("used"))
    size = 0
    for key in ("size", "limit", "context_limit", "contextLimit", "window", "max", "capacity"):
        if key in raw:
            size = _to_nonneg_int(raw.get(key))
            if size:
                break
    if size <= 0 and fallback:
        size = _to_nonneg_int(fallback.get("size"))

    breakdown = {}
    for key in ("breakdown", "sources", "source_breakdown", "sourceBreakdown", "categories", "composition"):
        candidate = raw.get(key)
        if isinstance(candidate, dict):
            breakdown = candidate
            break
    sources = {
        "system": _source_tokens(raw, breakdown, ("system", "system_tokens", "systemTokens", "system_prompt", "prompt")),
        "tools": _source_tokens(raw, breakdown, ("tools", "tool", "tools_tokens", "toolsTokens", "tool_definitions", "toolDefinitions")),
        "messages": _source_tokens(raw, breakdown, ("messages", "message", "messages_tokens", "messagesTokens", "conversation", "history")),
        "cache": _source_tokens(raw, breakdown, ("cache", "cache_tokens", "cacheTokens", "cached")),
        "media": _source_tokens(raw, breakdown, ("media", "media_tokens", "mediaTokens", "images", "attachments")),
    }
    if sum(sources.values()) == 0 and fallback:
        sources = dict(fallback.get("sources") or sources)
    if sum(sources.values()) == 0 and used > 0:
        sources["messages"] = used

    compactions = 0
    for key in ("compactions", "compaction_count", "compactionCount", "compactions_count", "compactionsCount"):
        if key in raw:
            compactions = _to_nonneg_int(raw.get(key))
            break
    if not compactions:
        comp = raw.get("compaction")
        if isinstance(comp, dict):
            compactions = _to_nonneg_int(comp.get("count"))
    if not compactions and fallback:
        compactions = _to_nonneg_int(fallback.get("compactions"))

    turns: list[dict[str, Any]] = []
    raw_turns: Any = None
    for key in ("turns", "turn_tokens", "turnTokens", "turn_history", "turnHistory", "growth", "step_tokens", "stepTokens"):
        if isinstance(raw.get(key), list):
            raw_turns = raw.get(key)
            break
    if isinstance(raw_turns, list):
        for idx, item in enumerate(raw_turns):
            if isinstance(item, dict):
                cache = item.get("cache") if isinstance(item.get("cache"), dict) else {}
                turns.append({
                    "turn": idx + 1,
                    "tokens": _to_nonneg_int(
                        item.get("tokens") or item.get("used") or item.get("total") or item.get("size")
                    ),
                    "cache_read": _to_nonneg_int(item.get("cache_read") if item.get("cache_read") is not None else cache.get("read")),
                    "cache_write": _to_nonneg_int(item.get("cache_write") if item.get("cache_write") is not None else cache.get("write")),
                })
            else:
                turns.append({"turn": idx + 1, "tokens": _to_nonneg_int(item), "cache_read": 0, "cache_write": 0})
    if not turns and fallback:
        turns = list(fallback.get("turns") or [])

    cache_busts = None
    for key in ("cache_busts", "cacheBusts", "cache_bust_count", "cacheBustCount"):
        if key in raw:
            cache_busts = _to_nonneg_int(raw.get(key))
            break
    if cache_busts is None:
        cache_busts = _count_cache_busts(turns)

    if used <= 0 and sum(sources.values()) == 0 and compactions == 0 and not turns:
        return fallback
    return {
        "used": used,
        "size": size,
        "sources": sources,
        "compactions": compactions,
        "turns": turns,
        "cache_busts": cache_busts,
        "origin": "upstream",
    }


def _is_pool_url_like(raw: str) -> bool:
    return "://" in raw


def resolve_opencode_target(
    cfg: BoardConfig,
    *,
    server: str = "",
    pool_host: str = "",
) -> OpenCodeTarget:
    """Resolve OpenCode server target strictly against local config + pool allowlist."""
    clean_pool = (pool_host or "").strip()
    clean_server = (server or "").strip()

    if cfg.demo and os.environ.get("AMARYL_DEMO_OPENCODE") == "down":
        raise OpenCodeUnavailableError("OpenCode demo server is marked down.")

    # Reject blatantly invalid or disallowed server values even in demo mode
    if clean_pool and not POOL_HOST_NAME_RE.fullmatch(clean_pool):
        raise OpenCodeBadRequestError("Invalid pool_host parameter.")
    if clean_server and clean_server.lower() not in {"local", "primary", "default"}:
        if not POOL_HOST_NAME_RE.fullmatch(clean_server):
            norm_url = normalize_loopback_origin(clean_server, require_port=True, allow_ipv6=True)
            if norm_url is None:
                raise OpenCodeSecurityError("Disallowed OpenCode server origin.")
            clean_server = norm_url

    primary = loopback_opencode_base(cfg)
    primary_pw: Path | None = None
    if cfg.web_session_password_file is not None:
        primary_pw = validate_password_file(cfg.web_session_password_file)
        if primary_pw is None:
            raise OpenCodeSecurityError("Configured OpenCode password file is invalid or symlinked.")

    pool_state_file = None if (cfg.demo and cfg.web_worker_pool_state is None) else cfg.resolved_worker_pool_state
    hosts = read_worker_pool_hosts(
        pool_state_file,
        exclude_urls={primary} if primary else None,
    )
    hosts_by_name = {str(h["name"]): h for h in hosts}
    hosts_by_url = {str(h["url"]): h for h in hosts}

    def _from_pool_host(h: dict[str, Any]) -> OpenCodeTarget:
        if h.get("password_ref_invalid"):
            raise OpenCodeSecurityError("Worker pool host password_ref failed security validation.")
        pw_file = resolve_pool_host_password_file(h, fallback=primary_pw)
        if pw_file is None and h.get("password_set"):
            raise OpenCodeSecurityError("Worker pool host password_ref is missing or unreadable.")
        return OpenCodeTarget(
            upstream_base=str(h["url"]),
            password_file=pw_file,
            server_key=str(h["name"]),
            demo=False,
        )

    if clean_pool:
        h = hosts_by_name.get(clean_pool)
        if h is not None:
            return _from_pool_host(h)
        if cfg.demo and cfg.web_worker_pool_state is None:
            return OpenCodeTarget(upstream_base="", password_file=None, server_key=clean_pool, demo=True)
        raise OpenCodeNotFoundError(f"Unknown or unavailable worker pool host: {clean_pool}")

    if not clean_server or clean_server.lower() in {"local", "primary", "default"}:
        if primary:
            return OpenCodeTarget(upstream_base=primary, password_file=primary_pw, server_key="local", demo=False)
        if cfg.demo and cfg.web_worker_pool_state is None:
            return OpenCodeTarget(upstream_base="", password_file=None, server_key="local", demo=True)
        raise OpenCodeUnavailableError("OpenCode loopback server is not configured.")

    if not _is_pool_url_like(clean_server):
        h = hosts_by_name.get(clean_server)
        if h is not None:
            return _from_pool_host(h)
        if cfg.demo and not primary and cfg.web_worker_pool_state is None:
            return OpenCodeTarget(upstream_base="", password_file=None, server_key=clean_server, demo=True)
        raise OpenCodeNotFoundError(f"Unknown OpenCode server host: {clean_server}")

    if primary and clean_server == primary:
        return OpenCodeTarget(
            upstream_base=primary,
            password_file=primary_pw,
            server_key="local",
            demo=False,
        )
    matched_host = hosts_by_url.get(clean_server)
    if matched_host is not None:
        return _from_pool_host(matched_host)
    raise OpenCodeSecurityError("Requested OpenCode server is not in the configured allowlist.")


_STRATEGY_TRANSPORT_KEYWORDS = frozenset({"local", "primary", "default"})


def validate_strategy_target(cfg: Any, target_name: str) -> str:
    """Fail closed unless the named target is an authoritative kind='strategy' participant."""
    clean = str(target_name or "").strip()
    if not clean:
        raise StrategyIsolationError("strategy target name is required")
    if clean.lower() in _STRATEGY_TRANSPORT_KEYWORDS:
        raise StrategyIsolationError("strategy target cannot be a transport keyword")
    if resolve_target_kind(cfg, clean) != "strategy":
        raise StrategyIsolationError("target is not an authoritative kind='strategy' participant")
    return clean


def _strategy_password_file(cfg: Any) -> Path | None:
    if cfg is None:
        return None
    raw = getattr(cfg, "web_session_password_file", None)
    if raw is None:
        return None
    pw = validate_password_file(raw)
    if pw is None:
        raise OpenCodeSecurityError("Configured OpenCode password file is invalid or symlinked.")
    return pw


def _strategy_pool_host_sets(cfg: Any) -> tuple[set[str], set[str]]:
    """Return Execution worker-pool host names and origins to reject for Strategy."""
    if cfg is None:
        return set(), set()
    state_file = None
    if not (getattr(cfg, "demo", False) and getattr(cfg, "web_worker_pool_state", None) is None):
        try:
            state_file = cfg.resolved_worker_pool_state
        except Exception:
            state_file = getattr(cfg, "web_worker_pool_state", None)
    names: set[str] = set()
    urls: set[str] = set()
    try:
        hosts = read_worker_pool_hosts(state_file)
    except Exception:
        hosts = []
    for host in hosts:
        name = str(host.get("name") or "").strip()
        url = str(host.get("url") or "").strip()
        if name:
            names.add(name)
        if url:
            origin = normalize_loopback_origin(url, require_port=True, allow_ipv6=True)
            if origin:
                urls.add(origin)
    return names, urls


def _configured_strategy_origin(cfg: Any) -> str:
    configured = loopback_opencode_base(cfg)
    if not configured:
        raise OpenCodeUnavailableError("Strategy OpenCode server is not configured.")
    return configured


_STRATEGY_EXECUTION_PORTS = frozenset({4096, 4097})


def _origin_port(origin: str) -> int | None:
    try:
        return urlsplit(origin).port
    except ValueError:
        return None


def _resolve_service_json_path(cfg: Any, raw: Any) -> Path | None:
    if raw is None:
        return None
    if isinstance(raw, Path):
        path = raw.expanduser()
    else:
        text = str(raw).strip()
        if not text or "\x00" in text:
            return None
        path = Path(text).expanduser()
    if not path.is_absolute():
        cfg_path = getattr(cfg, "config_path", None)
        base = Path(str(cfg_path)).expanduser().parent if cfg_path else Path.cwd()
        path = base / path
    return Path(os.path.normpath(str(path)))


def _target_service_json_path(cfg: Any, target_name: str) -> Path | None:
    """Return the optional service.json path configured for a Strategy target."""
    if cfg is None:
        return None
    clean = str(target_name or "").strip()
    if not clean:
        return None
    candidates: list[str] = [clean]

    def _add_candidate(value: Any) -> None:
        text = str(value or "").strip()
        if text and all(text.lower() != existing.lower() for existing in candidates):
            candidates.append(text)

    participants = getattr(cfg, "participants", None)
    if isinstance(participants, dict):
        lower = clean.lower()
        for raw_key, participant in participants.items():
            if isinstance(participant, dict):
                values = (
                    participant.get("id"),
                    participant.get("lead"),
                    participant.get("target"),
                    participant.get("display"),
                    *(participant.get("aliases") or ()),
                )
                target_ref = participant.get("target") or participant.get("id")
            else:
                values = (
                    getattr(participant, "id", ""),
                    getattr(participant, "lead", ""),
                    getattr(participant, "target", ""),
                    getattr(participant, "display", ""),
                    *(getattr(participant, "aliases", ()) or ()),
                )
                target_ref = getattr(participant, "target", "") or getattr(participant, "id", "")
            names = {str(value or "").strip().lower() for value in values if str(value or "").strip()}
            if (str(raw_key or "").strip().lower() == lower) or lower in names:
                _add_candidate(target_ref)

    def _lookup(mapping: Any) -> Path | None:
        if not isinstance(mapping, dict):
            return None
        for candidate in candidates:
            for raw_key, value in mapping.items():
                if str(raw_key or "").strip().lower() != candidate.lower():
                    continue
                if isinstance(value, dict):
                    raw = value.get("service_json")
                else:
                    raw = getattr(value, "service_json", None)
                found = _resolve_service_json_path(cfg, raw)
                if found is not None:
                    return found
        return None

    for attr in ("targets", "target_configs"):
        found = _lookup(getattr(cfg, attr, None))
        if found is not None:
            return found
    service_map = getattr(cfg, "target_service_json", None)
    if isinstance(service_map, dict):
        for candidate in candidates:
            for raw_key, value in service_map.items():
                if str(raw_key or "").strip().lower() != candidate.lower():
                    continue
                found = _resolve_service_json_path(cfg, value)
                if found is not None:
                    return found
    return None


def _read_service_json_descriptor(path: Path) -> tuple[str, str | None]:
    """Read the official OpenCode service.json descriptor (url + optional password)."""
    try:
        raw_text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise OpenCodeUnavailableError("Strategy OpenCode service.json is unavailable.") from exc
    try:
        data = json.loads(raw_text)
    except (TypeError, ValueError) as exc:
        raise OpenCodeUnavailableError("Strategy OpenCode service.json is invalid.") from exc
    if not isinstance(data, dict):
        raise OpenCodeUnavailableError("Strategy OpenCode service.json is invalid.")
    url = data.get("url")
    if not isinstance(url, str) or not url.strip():
        raise OpenCodeUnavailableError("Strategy OpenCode service.json is missing a url.")
    password = data.get("password")
    if password is not None and not isinstance(password, str):
        raise OpenCodeSecurityError("Strategy OpenCode service.json has an invalid password.")
    pid = data.get("pid")
    if pid is not None and (isinstance(pid, bool) or not isinstance(pid, int) or pid < 0):
        raise OpenCodeUnavailableError("Strategy OpenCode service.json has an invalid pid.")
    for field_name in ("id", "version"):
        value = data.get(field_name)
        if value is not None and not isinstance(value, str):
            raise OpenCodeUnavailableError(
                f"Strategy OpenCode service.json has an invalid {field_name}."
            )
    return url.strip(), password


def _strategy_service_json_target(
    cfg: Any,
    clean_target: str,
    service_json_path: Path,
    *,
    server: str,
    upstream_base: str,
    pool_names: set[str],
    pool_urls: set[str],
) -> OpenCodeTarget:
    raw_url, password = _read_service_json_descriptor(service_json_path)
    origin = normalize_loopback_origin(raw_url, require_port=True, allow_ipv6=True)
    if origin is None:
        raise OpenCodeSecurityError("Disallowed strategy OpenCode origin.")
    port = _origin_port(origin)
    if port in _STRATEGY_EXECUTION_PORTS:
        raise StrategyIsolationError("strategy target cannot use execution OpenCode ports")
    if origin in pool_urls:
        raise StrategyIsolationError("strategy target cannot use execution worker-pool hosts")
    if clean_target in pool_names:
        raise StrategyIsolationError("strategy target cannot use execution worker-pool hosts")
    execution_origin = None
    try:
        execution_origin = loopback_opencode_base(cfg)
    except Exception:
        execution_origin = None
    if execution_origin:
        execution_port = _origin_port(execution_origin)
        if origin == execution_origin or (port is not None and port == execution_port):
            raise StrategyIsolationError("strategy target cannot use the execution OpenCode server")

    def _check_origin(raw_origin: str) -> str:
        candidate = normalize_loopback_origin(raw_origin, require_port=True, allow_ipv6=True)
        if candidate is None:
            raise OpenCodeSecurityError("Disallowed strategy OpenCode origin.")
        candidate_port = _origin_port(candidate)
        if candidate_port in _STRATEGY_EXECUTION_PORTS:
            raise StrategyIsolationError("strategy target cannot use execution OpenCode ports")
        if candidate in pool_urls:
            raise StrategyIsolationError("strategy target cannot use execution worker-pool hosts")
        if candidate != origin:
            raise OpenCodeSecurityError(
                "Strategy OpenCode origin is not the configured service.json origin."
            )
        return candidate

    clean_server = str(server or "").strip()
    clean_upstream = str(upstream_base or "").strip()
    if clean_upstream:
        _check_origin(clean_upstream)
    elif clean_server and clean_server.lower() not in _STRATEGY_TRANSPORT_KEYWORDS:
        if clean_server in pool_names:
            raise StrategyIsolationError("strategy target cannot use execution worker-pool hosts")
        if _is_pool_url_like(clean_server):
            _check_origin(clean_server)
        else:
            raise OpenCodeSecurityError("Requested OpenCode server is not in the configured allowlist.")
    return OpenCodeTarget(
        upstream_base=origin,
        password_file=None,
        server_key="local",
        demo=False,
        kind="strategy",
        password=password,
        service_json=service_json_path,
    )


def strategy_opencode_target(
    cfg: Any,
    target_name: str = "",
    *,
    server: str = "",
    pool_host: str = "",
    upstream_base: str = "",
) -> OpenCodeTarget:
    """Resolve an OpenCode target explicitly marked kind='strategy'.

    Strategy never reuses Execution worker-pool targets or demo mode. When the
    Strategy target configures `service_json`, the dynamic loopback URL and Basic
    auth password are read from that official OpenCode service descriptor.
    """
    if cfg is None:
        raise OpenCodeUnavailableError("Strategy OpenCode target requires configuration.")
    clean_target = validate_strategy_target(cfg, target_name)
    if getattr(cfg, "demo", False):
        raise StrategyIsolationError("strategy target cannot use demo mode")
    clean_pool = str(pool_host or "").strip()
    if clean_pool:
        raise StrategyIsolationError("strategy target cannot use execution worker-pool hosts")
    pool_names, pool_urls = _strategy_pool_host_sets(cfg)
    service_json_path = _target_service_json_path(cfg, clean_target)
    if service_json_path is not None:
        return _strategy_service_json_target(
            cfg,
            clean_target,
            service_json_path,
            server=server,
            upstream_base=upstream_base,
            pool_names=pool_names,
            pool_urls=pool_urls,
        )
    configured = _configured_strategy_origin(cfg)
    if _origin_port(configured) == 4097:
        raise StrategyIsolationError("strategy target cannot use execution worker-pool ports")
    clean_server = str(server or "").strip()
    clean_upstream = str(upstream_base or "").strip()

    def _check_origin(raw_origin: str) -> str:
        origin = normalize_loopback_origin(raw_origin, require_port=True, allow_ipv6=True)
        if origin is None:
            raise OpenCodeSecurityError("Disallowed strategy OpenCode origin.")
        if origin in pool_urls:
            raise StrategyIsolationError("strategy target cannot use execution worker-pool hosts")
        if origin != configured:
            raise OpenCodeSecurityError("Strategy OpenCode origin is not in the configured allowlist.")
        return origin

    if clean_upstream:
        origin = _check_origin(clean_upstream)
    elif clean_server and clean_server.lower() not in _STRATEGY_TRANSPORT_KEYWORDS:
        if clean_server in pool_names:
            raise StrategyIsolationError("strategy target cannot use execution worker-pool hosts")
        if _is_pool_url_like(clean_server):
            origin = _check_origin(clean_server)
        else:
            raise OpenCodeSecurityError("Requested OpenCode server is not in the configured allowlist.")
    else:
        origin = configured
    if origin in pool_urls:
        raise StrategyIsolationError("strategy target cannot use execution worker-pool hosts")
    if clean_target in pool_names:
        raise StrategyIsolationError("strategy target cannot use execution worker-pool hosts")
    password_file = _strategy_password_file(cfg) if origin == configured else None
    return OpenCodeTarget(
        upstream_base=origin,
        password_file=password_file,
        server_key="local",
        demo=False,
        kind="strategy",
    )


def _ref_field(ref: Any, name: str, default: str = "") -> str:
    if isinstance(ref, dict):
        value = ref.get(name, default)
    else:
        value = getattr(ref, name, default)
    return str(value or default).strip()


def opencode_target_from_ref(ref: Any, cfg: Any = None) -> OpenCodeTarget:
    """Resolve the server-only native ref stored in the strategy handle registry."""
    target_name = _ref_field(ref, "raw_target_name") or _ref_field(ref, "target_name")
    upstream = _ref_field(ref, "upstream_ref")
    server_hint = _ref_field(ref, "server_key") or _ref_field(ref, "server")
    if cfg is not None:
        clean_target = validate_strategy_target(cfg, target_name)
        if getattr(cfg, "demo", False):
            raise StrategyIsolationError("strategy target cannot use demo mode")
        return strategy_opencode_target(
            cfg,
            target_name=clean_target,
            server=server_hint,
            upstream_base=upstream,
        )
    if not upstream:
        raise OpenCodeUnavailableError("Strategy OpenCode target requires configuration.")
    origin = normalize_loopback_origin(upstream, require_port=True, allow_ipv6=True)
    if origin is None:
        raise OpenCodeSecurityError("Disallowed strategy OpenCode origin.")
    return OpenCodeTarget(
        upstream_base=origin,
        password_file=None,
        server_key="local",
        demo=False,
        kind="strategy",
    )

def _extract_tool_content_text(raw_content: Any) -> str:
    if isinstance(raw_content, str):
        return _truncate(raw_content.strip(), TOOL_OUTPUT_MAX_CHARS)
    if not isinstance(raw_content, list):
        return ""
    parts: list[str] = []
    for item in raw_content:
        if not isinstance(item, dict):
            continue
        itype = item.get("type")
        if itype == "text" and isinstance(item.get("text"), str):
            txt = item["text"].strip()
            if txt:
                parts.append(txt)
        elif itype == "file":
            label = str(item.get("name") or item.get("uri") or "file").strip()
            parts.append(f"[file: {label}]")
    return _truncate("\n".join(parts).strip(), TOOL_OUTPUT_MAX_CHARS)


def _extract_tool_diffs(name: str, raw_input: Any, metadata: dict[str, Any]) -> list[dict[str, str]]:
    diffs: list[dict[str, str]] = []
    fd = metadata.get("filediff")
    if isinstance(fd, dict) and (fd.get("before") is not None or fd.get("after") is not None):
        diffs.append({
            "path": str(fd.get("file") or fd.get("path") or ""),
            "oldText": _truncate(str(fd.get("before") or ""), TOOL_DIFF_TEXT_MAX_CHARS),
            "newText": _truncate(str(fd.get("after") or ""), TOOL_DIFF_TEXT_MAX_CHARS),
        })
    elif isinstance(metadata.get("filediffs"), list):
        for item in metadata["filediffs"][:TOOL_MAX_DIFFS]:
            if isinstance(item, dict):
                diffs.append({
                    "path": str(item.get("file") or item.get("path") or ""),
                    "oldText": _truncate(str(item.get("before") or ""), TOOL_DIFF_TEXT_MAX_CHARS),
                    "newText": _truncate(str(item.get("after") or ""), TOOL_DIFF_TEXT_MAX_CHARS),
                })
    elif isinstance(raw_input, dict) and name.lower() in {"edit", "write", "multiedit"}:
        path = str(raw_input.get("filePath") or raw_input.get("path") or "")
        if "oldString" in raw_input or "newString" in raw_input:
            diffs.append({
                "path": path,
                "oldText": _truncate(str(raw_input.get("oldString") or ""), TOOL_DIFF_TEXT_MAX_CHARS),
                "newText": _truncate(str(raw_input.get("newString") or ""), TOOL_DIFF_TEXT_MAX_CHARS),
            })
        elif name.lower() == "write" and "content" in raw_input:
            diffs.append({
                "path": path,
                "oldText": "",
                "newText": _truncate(str(raw_input.get("content") or ""), TOOL_DIFF_TEXT_MAX_CHARS),
            })
    return diffs[:TOOL_MAX_DIFFS]


def _classify_tool_kind_and_title(name: str, raw_input: Any, metadata: dict[str, Any]) -> tuple[str, str]:
    clean_name = (name or "tool").strip()
    low = clean_name.lower()
    meta_title = str(metadata.get("title") or "").strip() if isinstance(metadata, dict) else ""

    if isinstance(raw_input, dict):
        if low in {"bash", "shell", "exec", "execute", "run_command"}:
            cmd = str(raw_input.get("command") or raw_input.get("cmd") or "").strip()
            desc = str(raw_input.get("description") or "").strip()
            title = desc or cmd or meta_title or clean_name
            return "execute", title
        if low in {"read", "read_file", "view_file"}:
            fp = str(raw_input.get("filePath") or raw_input.get("path") or "").strip()
            return "read", (f"Read {fp}" if fp else (meta_title or "Read file"))
        if low in {"edit", "write", "multiedit", "patch", "apply_patch"}:
            fp = str(raw_input.get("filePath") or raw_input.get("path") or "").strip()
            verb = "Write" if low == "write" else "Edit"
            return "edit", (f"{verb} {fp}" if fp else (meta_title or verb))
        if low in {"grep", "glob", "search", "find", "list"}:
            pat = str(raw_input.get("pattern") or raw_input.get("query") or raw_input.get("path") or "").strip()
            return "search", (f"{clean_name} {pat}".strip() if pat else (meta_title or clean_name))
        if low in {"webfetch", "websearch", "fetch"}:
            url = str(raw_input.get("url") or raw_input.get("query") or "").strip()
            return "fetch", (f"{clean_name} {url}".strip() if url else (meta_title or clean_name))
        if low in {"todowrite", "todo"}:
            return "think", meta_title or "Update plan"
        if low in {"task", "subagent"}:
            desc = str(raw_input.get("description") or raw_input.get("subagent_type") or "").strip()
            return "other", desc or meta_title or "Subagent task"

    if low in {"bash", "shell", "execute"}:
        return "execute", meta_title or clean_name
    if "read" in low:
        return "read", meta_title or clean_name
    if any(tok in low for tok in ("edit", "write", "patch")):
        return "edit", meta_title or clean_name
    if any(tok in low for tok in ("grep", "glob", "search", "find")):
        return "search", meta_title or clean_name
    if any(tok in low for tok in ("fetch", "web")):
        return "fetch", meta_title or clean_name
    return "other", meta_title or clean_name


def normalize_opencode_tool(part: dict[str, Any]) -> dict[str, Any]:
    """Normalize an OpenCode V2 assistant tool part into Amaryl's tool shape."""
    tool_id = str(part.get("id") or f"tool-{secrets.token_hex(4)}")
    name = str(part.get("name") or "tool").strip()
    state_obj = part.get("state") if isinstance(part.get("state"), dict) else {}
    raw_status = str(state_obj.get("status") or "running").strip().lower()
    if raw_status in {"running", "streaming", "pending", "in_progress"}:
        norm_status = "in_progress"
    elif raw_status in {"error", "failed"}:
        norm_status = "failed"
    else:
        norm_status = "completed"

    raw_input = state_obj.get("input")
    metadata = state_obj.get("metadata") if isinstance(state_obj.get("metadata"), dict) else {}
    kind, title = _classify_tool_kind_and_title(name, raw_input, metadata)

    if isinstance(raw_input, dict):
        try:
            input_str = _truncate(json.dumps(raw_input, ensure_ascii=False), TOOL_INPUT_MAX_CHARS)
        except (TypeError, ValueError):
            input_str = _truncate(str(raw_input), TOOL_INPUT_MAX_CHARS)
    elif raw_input is not None:
        input_str = _truncate(str(raw_input), TOOL_INPUT_MAX_CHARS)
    else:
        input_str = ""

    output = _extract_tool_content_text(state_obj.get("content"))
    if not output and isinstance(metadata.get("output"), str):
        output = _truncate(str(metadata["output"]).strip(), TOOL_OUTPUT_MAX_CHARS)
    err_obj = state_obj.get("error")
    if norm_status == "failed":
        err_msg = (
            str(err_obj.get("message") or err_obj.get("type") or "")
            if isinstance(err_obj, dict)
            else str(err_obj or "")
        ).strip()
        if err_msg:
            output = f"{err_msg}\n{output}".strip() if output else _truncate(err_msg, TOOL_OUTPUT_MAX_CHARS)

    diffs = _extract_tool_diffs(name, raw_input, metadata)

    duration_ms: int | None = None
    t_obj = part.get("time") if isinstance(part.get("time"), dict) else {}
    if t_obj:
        start = t_obj.get("ran") or t_obj.get("created")
        end = t_obj.get("completed")
        if isinstance(start, (int, float)) and isinstance(end, (int, float)) and end >= start:
            duration_ms = int(end - start)

    tool_out: dict[str, Any] = {
        "id": tool_id,
        "name": name,
        "title": " ".join(title.split())[:200] or name,
        "kind": kind,
        "status": norm_status,
        "input": input_str,
        "output": output,
        "summary": output,
        "diffs": diffs,
    }
    if duration_ms is not None:
        tool_out["duration_ms"] = duration_ms
    return tool_out


def normalize_opencode_permission(perm: dict[str, Any]) -> dict[str, Any]:
    raw_resources = perm.get("resources")
    if not raw_resources:
        raw_resources = perm.get("patterns")
    resources = [str(r) for r in (raw_resources or []) if str(r).strip()]
    action = str(perm.get("action") or perm.get("permission") or "permission").strip()
    raw_message = str(perm.get("message") or perm.get("title") or "").strip()
    metadata = perm.get("metadata") if isinstance(perm.get("metadata"), dict) else {}
    command = str(
        perm.get("command")
        or metadata.get("command")
        or metadata.get("cmd")
        or ""
    ).strip()
    if not command and action.lower() in {"bash", "shell", "sh", "exec", "execute", "run", "run_command", "terminal", "command"} and resources:
        command = resources[0]
    cwd = str(
        perm.get("cwd")
        or metadata.get("cwd")
        or metadata.get("workdir")
        or metadata.get("workingDirectory")
        or metadata.get("directory")
        or ""
    ).strip()
    loading = bool(
        perm.get("loading")
        or metadata.get("loading")
        or perm.get("context_loading")
        or metadata.get("context_loading")
    )
    incomplete = bool(
        perm.get("incomplete")
        or metadata.get("incomplete")
        or perm.get("partial")
        or metadata.get("partial")
    )
    truncated = bool(
        perm.get("truncated")
        or metadata.get("truncated")
        or perm.get("command_truncated")
        or metadata.get("command_truncated")
        or len(raw_message) > 1000
    )
    sandbox_val = metadata.get("sandbox")
    elevated = bool(
        perm.get("elevated")
        or metadata.get("elevated")
        or perm.get("dangerouslyDisableSandbox")
        or metadata.get("dangerouslyDisableSandbox")
        or metadata.get("sandbox_bypass")
        or metadata.get("unsandboxed")
        or sandbox_val is False
        or (isinstance(sandbox_val, str) and sandbox_val.strip().lower() in {"off", "none", "disabled", "bypass", "host", "false"})
    )
    message = raw_message[:1000] if raw_message else ""
    if not message:
        res_preview = ", ".join(resources[:3])
        message = f"{action} {res_preview}".strip() if res_preview else f"Permission required: {action}"
    return {
        "id": str(perm.get("id") or ""),
        "session_id": str(perm.get("sessionID") or perm.get("session_id") or ""),
        "action": action,
        "resources": resources,
        "message": message,
        "command": command,
        "cwd": cwd,
        "loading": loading,
        "incomplete": incomplete,
        "truncated": truncated,
        "elevated": elevated,
        "save": [str(s) for s in (perm.get("save") or []) if str(s).strip()],
        "metadata": metadata,
    }


def _created_num(msg: dict[str, Any]) -> float:
    t = msg.get("time")
    if isinstance(t, dict):
        val = t.get("created")
        if isinstance(val, (int, float)):
            return float(val)
    return 0.0


def _order_messages_chronologically(raw_msgs: list[dict[str, Any]], *, requested_desc: bool) -> tuple[list[dict[str, Any]], bool]:
    if len(raw_msgs) <= 1:
        return raw_msgs, requested_desc
    first_t = _created_num(raw_msgs[0])
    last_t = _created_num(raw_msgs[-1])
    if first_t > last_t:
        return list(reversed(raw_msgs)), True
    if first_t < last_t:
        return raw_msgs, False
    # Equal timestamps: check OpenCode newest-first idle marker or reverse if requested_desc wasn't respected by mock
    if raw_msgs[0].get("type") == "idle" and raw_msgs[-1].get("type") != "idle":
        return list(reversed(raw_msgs)), True
    if raw_msgs[0].get("type") == "user" and raw_msgs[-1].get("type") in {"assistant", "idle"}:
        return raw_msgs, False
    return (list(reversed(raw_msgs)), True) if requested_desc else (raw_msgs, False)


def normalize_opencode_messages_payload(
    *,
    session_id: str,
    server_key: str,
    raw_messages: list[Any],
    session_info: dict[str, Any] | None = None,
    active: bool = False,
    permissions: list[Any] | None = None,
    raw_cursor: dict[str, Any] | None = None,
    requested_desc: bool = True,
) -> dict[str, Any]:
    """Normalize OpenCode V2 session + messages + permissions for Amaryl UI."""
    dict_msgs = [m for m in raw_messages if isinstance(m, dict)]
    ordered, was_desc = _order_messages_chronologically(dict_msgs, requested_desc=requested_desc)

    normalized: list[dict[str, Any]] = []
    latest_model = ""
    sum_cost = 0.0
    latest_tokens: dict[str, Any] | None = None

    for raw in ordered:
        mtype = str(raw.get("type") or "").strip().lower()
        mid = str(raw.get("id") or f"oc-{len(normalized)}")
        t_obj = raw.get("time") if isinstance(raw.get("time"), dict) else {}
        created_at = _ms_to_iso(t_obj.get("created") or t_obj.get("completed") or 0)

        if mtype in {"idle", "agent-switched", "model-switched", "location-switched"}:
            continue

        if mtype in {"user", "synthetic", "skill", "system"}:
            text = str(raw.get("text") or "")
            source = ""
            if mtype == "synthetic":
                desc = str(raw.get("description") or "").strip()
                source = f"synthetic · {desc}" if desc else "synthetic"
            elif mtype == "skill":
                source = f"skill:{raw.get('name') or ''}".rstrip(":")
            elif mtype == "system":
                source = "system"
            if not text.strip():
                continue
            item: dict[str, Any] = {
                "id": mid,
                "role": "system" if mtype == "system" else "user",
                "text": text,
                "reasoning": "",
                "tool_calls": [],
                "tools": [],
                "created_at": created_at,
                "at": created_at,
            }
            if source:
                item["source"] = source
            normalized.append(item)
            continue

        if mtype == "shell":
            cmd = str(raw.get("command") or "").strip()
            shell_status = str(raw.get("status") or "exited").strip().lower()
            exit_code = raw.get("exit")
            if shell_status == "running":
                t_status = "in_progress"
            elif shell_status in {"timeout", "killed"} or (isinstance(exit_code, (int, float)) and exit_code != 0):
                t_status = "failed"
            else:
                t_status = "completed"
            out_obj = raw.get("output") if isinstance(raw.get("output"), dict) else {}
            out_text = _truncate(str(out_obj.get("output") or "").strip(), TOOL_OUTPUT_MAX_CHARS)
            tool = {
                "id": f"{mid}-shell",
                "name": "shell",
                "title": cmd or "Shell command",
                "kind": "execute",
                "status": t_status,
                "input": cmd,
                "output": out_text,
                "summary": out_text,
                "diffs": [],
            }
            normalized.append({
                "id": mid,
                "role": "assistant",
                "text": "",
                "reasoning": "",
                "tool_calls": [tool],
                "tools": [tool],
                "created_at": created_at,
                "at": created_at,
            })
            continue

        if mtype == "compaction":
            summary = str(raw.get("summary") or "").strip()
            status = str(raw.get("status") or "").strip().lower()
            if status == "failed" and isinstance(raw.get("error"), dict):
                summary = summary or str(raw["error"].get("message") or "Compaction failed")
            if not summary:
                summary = f"Context compaction ({raw.get('reason') or 'auto'})"
            normalized.append({
                "id": mid,
                "role": "system",
                "text": summary,
                "reasoning": "",
                "tool_calls": [],
                "tools": [],
                "source": "compaction",
                "created_at": created_at,
                "at": created_at,
            })
            continue

        if mtype == "assistant":
            content = raw.get("content")
            text_parts: list[str] = []
            reasoning_parts: list[str] = []
            thinking_titles: list[str] = []
            thinking_updates: list[str] = []
            tools: list[dict[str, Any]] = []

            if isinstance(content, str) and content.strip():
                text_parts.append(content)
            elif isinstance(content, list):
                for part in content:
                    if isinstance(part, str) and part:
                        text_parts.append(part)
                        continue
                    if not isinstance(part, dict):
                        continue
                    ptype = str(part.get("type") or "").lower()
                    if ptype == "text":
                        txt = str(part.get("text") or "")
                        if txt:
                            text_parts.append(txt)
                    elif ptype in {"reasoning", "thinking"}:
                        rtxt = str(part.get("text") or "")
                        if rtxt:
                            reasoning_parts.append(rtxt)
                        meta = _extract_thinking_meta(part)
                        if meta.get("thinking_title"):
                            thinking_titles.append(str(meta["thinking_title"]))
                        if meta.get("thinking_update"):
                            thinking_updates.append(str(meta["thinking_update"]))
                        for item in meta.get("thinking_updates") or []:
                            if item not in thinking_updates:
                                thinking_updates.append(str(item))
                    elif ptype == "tool":
                        tools.append(normalize_opencode_tool(part))

            if isinstance(raw.get("error"), dict):
                err_msg = str(raw["error"].get("message") or raw["error"].get("type") or "").strip()
                if err_msg:
                    text_parts.append(f"**Error:** {err_msg}")

            msg_model = _format_model(raw.get("model"))
            if msg_model:
                latest_model = msg_model
            msg_cost = float(raw.get("cost") or 0.0) if isinstance(raw.get("cost"), (int, float)) else None
            if msg_cost is not None:
                sum_cost += msg_cost
            msg_tokens = _normalize_tokens(raw.get("tokens")) if isinstance(raw.get("tokens"), dict) else None
            if msg_tokens is not None:
                latest_tokens = msg_tokens

            # Widget blocks are validated here (assistant text only); user text is never promoted.
            msg_out: dict[str, Any] = attach_widgets({
                "id": mid,
                "role": "assistant",
                "text": "\n\n".join(p for p in text_parts if p),
                "reasoning": "\n\n".join(p for p in reasoning_parts if p),
                "tool_calls": tools,
                "tools": tools,
                "created_at": created_at,
                "at": created_at,
            })
            if msg_model:
                msg_out["model"] = msg_model
            if msg_cost is not None:
                msg_out["cost"] = msg_cost
            if msg_tokens is not None:
                msg_out["tokens"] = msg_tokens
            top_meta = _extract_thinking_meta(raw)
            if top_meta.get("thinking_title"):
                thinking_titles.append(str(top_meta["thinking_title"]))
            if top_meta.get("thinking_update"):
                thinking_updates.append(str(top_meta["thinking_update"]))
            for item in top_meta.get("thinking_updates") or []:
                if item not in thinking_updates:
                    thinking_updates.append(str(item))
            if thinking_titles:
                msg_out["thinking_title"] = thinking_titles[-1]
            if thinking_updates:
                msg_out["thinking_update"] = thinking_updates[-1]
                msg_out["thinking_updates"] = thinking_updates[-20:]
            normalized.append(msg_out)

    info = session_info if isinstance(session_info, dict) else {}
    info_time = info.get("time") if isinstance(info.get("time"), dict) else {}
    loc = info.get("location") if isinstance(info.get("location"), dict) else {}

    session_model = _format_model(info.get("model")) or latest_model
    session_cost = float(info.get("cost")) if isinstance(info.get("cost"), (int, float)) else round(sum_cost, 6)
    session_tokens = (
        _normalize_tokens(info.get("tokens"))
        if isinstance(info.get("tokens"), dict)
        else (latest_tokens or _normalize_tokens(None))
    )
    updated_at = _ms_to_iso(info_time.get("updated") or info_time.get("created") or 0) or (
        normalized[-1]["created_at"] if normalized else ""
    )

    is_working = bool(active)
    if not is_working and info_time:
        busy_at = float(info_time.get("busy") or 0)
        idle_at = float(info_time.get("idle") or 0)
        if busy_at > idle_at:
            is_working = True

    norm_perms = [
        normalize_opencode_permission(p)
        for p in (permissions or [])
        if isinstance(p, dict) and p.get("id")
    ]
    next_cursor = None
    if isinstance(raw_cursor, dict):
        next_cursor = raw_cursor.get("next") if was_desc else raw_cursor.get("previous")
        if next_cursor is not None:
            next_cursor = str(next_cursor)

    context_stats = normalize_opencode_context_stats(info, normalized, session_tokens)
    out = {
        "session_id": session_id,
        "server": server_key,
        "title": str(info.get("title") or session_id),
        "cwd": str(loc.get("directory") or ""),
        "agent": str(info.get("agent") or ""),
        "state": "working" if is_working else "idle",
        "model": session_model,
        "cost": session_cost,
        "tokens": session_tokens,
        "updated_at": updated_at,
        "messages": normalized,
        "permissions": norm_perms,
        "has_more": bool(next_cursor),
        "cursor": next_cursor,
    }
    if context_stats is not None:
        out["context_stats"] = context_stats
    return out


def _raise_upstream_http(resp: httpx.Response, *, context: str) -> None:
    if resp.status_code == 404:
        raise OpenCodeNotFoundError(f"OpenCode {context} not found.")
    if resp.status_code == 401:
        raise OpenCodeUpstreamError("Upstream OpenCode rejected authentication.", status_code=502)
    if resp.status_code >= 500:
        raise OpenCodeUpstreamError(f"OpenCode server unavailable during {context} (HTTP {resp.status_code}).", status_code=502)
    if resp.status_code >= 400:
        detail = ""
        try:
            err_json = resp.json()
            if isinstance(err_json, dict):
                detail = str(err_json.get("message") or err_json.get("error") or "")[:200]
        except Exception:
            detail = (resp.text or "")[:200]
        raise OpenCodeUpstreamError(detail or f"OpenCode {context} failed (HTTP {resp.status_code}).", status_code=resp.status_code)


def opencode_http_limits(
    *,
    max_connections: int = OPENCODE_MAX_CONNECTIONS,
    max_keepalive_connections: int = OPENCODE_MAX_KEEPALIVE_CONNECTIONS,
) -> httpx.Limits:
    """Persistent httpx pool limits matching OpenCode's 60s keep-alive timeout."""
    return httpx.Limits(
        max_connections=max(1, int(max_connections)),
        max_keepalive_connections=max(0, int(max_keepalive_connections)),
        keepalive_expiry=OPENCODE_KEEPALIVE_SECONDS,
    )


def validate_catalog_resource(resource: str) -> str:
    clean = (resource or "").strip().lower()
    if clean not in OPENCODE_CATALOG_RESOURCES:
        raise OpenCodeBadRequestError("Unsupported OpenCode catalog resource.")
    return clean


def _synthesize_weak_etag(body: bytes) -> str:
    return f'W/"{hashlib.sha256(body).hexdigest()[:16]}"'


def opencode_etag_matches(if_none_match: str, etag: str) -> bool:
    """Weak-comparison match for If-None-Match against one ETag (RFC 9110)."""
    header = (if_none_match or "").strip()
    target = (etag or "").strip()
    if not header or not target:
        return False
    if header == "*":
        return True

    def _opaque(tag: str) -> str:
        clean = tag.strip()
        if clean.startswith("W/"):
            clean = clean[2:].strip()
        return clean

    want = _opaque(target)
    return any(_opaque(part) == want for part in header.split(","))


@dataclass(frozen=True)
class OpenCodeCatalogResult:
    status_code: int
    body: bytes
    etag: str
    content_type: str


@dataclass
class _CatalogEntry:
    etag: str
    body: bytes
    content_type: str
    fetched_at: float


_DEMO_CATALOG_PAYLOADS: dict[str, dict[str, Any]] = {
    "config": {"data": {"theme": "demo", "model": "demo/demo-model"}},
    "model": {"data": [{"id": "demo-model", "providerID": "demo"}]},
    "provider": {"data": [{"id": "demo", "name": "Demo"}]},
    "agent": {"data": [{"name": "lead"}]},
    "skill": {"data": []},
    "project": {"data": []},
    "location": {"data": {"cwd": "/demo"}},
}


class OpenCodeCatalogCache:
    """Small bounded ETag cache/proxy for OpenCode's catalog endpoints.

    Forwards conditional requests upstream, caches the last body + ETag per
    (upstream, resource), short-circuits matching If-None-Match with a 304 and
    falls back to a synthesized weak ETag when the upstream omits one.
    """

    def __init__(
        self,
        client: httpx.AsyncClient,
        *,
        ttl_seconds: float = OPENCODE_CATALOG_TTL_SECONDS,
        max_entries: int = OPENCODE_CATALOG_MAX_ENTRIES,
    ) -> None:
        self._client = client
        self._ttl_seconds = max(0.0, float(ttl_seconds))
        self._max_entries = max(1, int(max_entries))
        self._entries: OrderedDict[tuple[str, str], _CatalogEntry] = OrderedDict()

    @property
    def size(self) -> int:
        return len(self._entries)

    def _store(self, key: tuple[str, str], entry: _CatalogEntry) -> None:
        self._entries[key] = entry
        self._entries.move_to_end(key)
        while len(self._entries) > self._max_entries:
            self._entries.popitem(last=False)

    def _cached_result(self, entry: _CatalogEntry, if_none_match: str) -> OpenCodeCatalogResult:
        if if_none_match and opencode_etag_matches(if_none_match, entry.etag):
            return OpenCodeCatalogResult(304, b"", entry.etag, entry.content_type)
        return OpenCodeCatalogResult(200, entry.body, entry.etag, entry.content_type)

    async def fetch(
        self,
        target: OpenCodeTarget,
        resource: str,
        *,
        if_none_match: str = "",
    ) -> OpenCodeCatalogResult:
        name = validate_catalog_resource(resource)
        clean_inm = (if_none_match or "").strip()
        if target.demo:
            payload = json.dumps(_DEMO_CATALOG_PAYLOADS[name], separators=(",", ":")).encode("utf-8")
            etag = _synthesize_weak_etag(payload)
            if clean_inm and opencode_etag_matches(clean_inm, etag):
                return OpenCodeCatalogResult(304, b"", etag, "application/json")
            return OpenCodeCatalogResult(200, payload, etag, "application/json")

        base = target.upstream_base.rstrip("/")
        key = (base, name)
        now = time.monotonic()
        entry = self._entries.get(key)
        if entry is not None and now - entry.fetched_at <= self._ttl_seconds:
            self._entries.move_to_end(key)
            return self._cached_result(entry, clean_inm)

        headers = target.auth_headers(
            base_headers={
                "accept": "application/json",
                "accept-encoding": "gzip",
            },
        )
        conditional = entry.etag if entry is not None else clean_inm
        if conditional:
            headers["If-None-Match"] = conditional

        async def _get(send_conditional: bool) -> httpx.Response:
            req_headers = dict(headers)
            if not send_conditional:
                req_headers.pop("If-None-Match", None)
            try:
                return await self._client.get(
                    f"{base}/api/{name}",
                    headers=req_headers,
                    timeout=10.0,
                )
            except (httpx.ConnectError, httpx.TimeoutException, httpx.NetworkError) as exc:
                raise OpenCodeUnavailableError(
                    f"Cannot reach OpenCode server: {type(exc).__name__}"
                ) from exc

        try:
            resp = await _get(bool(conditional))
            if resp.status_code == 304 and entry is None:
                # We have no cached body to pair with the upstream 304 (the
                # client sent an ETag from an earlier process): fetch fresh.
                resp = await _get(False)
        except OpenCodeUnavailableError:
            if entry is not None:
                # Offline/stale fallback: serve the last known catalog body.
                return self._cached_result(entry, clean_inm)
            raise

        if resp.status_code == 304:
            if entry is None:
                raise OpenCodeUnavailableError("OpenCode catalog returned 304 without a cached body.")
            entry.fetched_at = time.monotonic()
            self._entries.move_to_end(key)
            return self._cached_result(entry, clean_inm)
        if resp.status_code >= 400:
            _raise_upstream_http(resp, context=f"catalog {name}")

        body = resp.content
        etag = str(resp.headers.get("etag") or "").strip() or _synthesize_weak_etag(body)
        content_type = str(resp.headers.get("content-type") or "application/json").strip()
        new_entry = _CatalogEntry(
            etag=etag,
            body=body,
            content_type=content_type,
            fetched_at=time.monotonic(),
        )
        self._store(key, new_entry)
        return self._cached_result(new_entry, clean_inm)


async def fetch_opencode_messages(
    client: httpx.AsyncClient,
    target: OpenCodeTarget,
    session_id: str,
    *,
    limit: int = DEFAULT_MESSAGE_LIMIT,
    cursor: str = "",
) -> dict[str, Any]:
    """Fetch and normalize OpenCode session metadata, messages, active state, and permissions."""
    sid = validate_session_id(session_id)
    eff_limit = max(1, min(int(limit or DEFAULT_MESSAGE_LIMIT), MAX_MESSAGE_LIMIT))
    headers = target.auth_headers(base_headers={"accept": "application/json"})
    base = target.upstream_base.rstrip("/")

    msg_params: dict[str, str] = {"limit": str(eff_limit)}
    if cursor:
        msg_params["cursor"] = cursor
        requested_desc = True
    else:
        msg_params["order"] = "desc"
        requested_desc = True

    async def _get_optional(path: str, params: dict[str, str] | None = None) -> httpx.Response | None:
        try:
            return await client.get(f"{base}{path}", params=params, headers=headers, timeout=10.0)
        except (httpx.ConnectError, httpx.TimeoutException, httpx.NetworkError) as exc:
            raise OpenCodeUnavailableError(f"Cannot reach OpenCode server: {type(exc).__name__}") from exc

    now = time.monotonic()
    session_perm_key = f"{base}|/api/session/*/permission"
    legacy_perm_key = f"{base}|/api/permission"
    skip_session_perm, _ = _UNSUPPORTED_PERM_CACHE.get(session_perm_key, now=now)
    skip_legacy_perm, _ = _UNSUPPORTED_PERM_CACHE.get(legacy_perm_key, now=now)

    info_task = _get_optional(f"/api/session/{quote(sid, safe='')}")
    msgs_task = _get_optional(f"/api/session/{quote(sid, safe='')}/message", msg_params)
    active_task = _get_optional("/api/session/active")
    if skip_session_perm:
        info_resp, msgs_resp, active_resp = await asyncio.gather(
            info_task, msgs_task, active_task
        )
        perm_resp = None
    else:
        perm_task = _get_optional(f"/api/session/{quote(sid, safe='')}/permission")
        info_resp, msgs_resp, active_resp, perm_resp = await asyncio.gather(
            info_task, msgs_task, active_task, perm_task
        )

    if msgs_resp is None:
        raise OpenCodeUnavailableError("OpenCode messages request returned no response.")
    if msgs_resp.status_code >= 400:
        _raise_upstream_http(msgs_resp, context="messages")
    if info_resp is not None and info_resp.status_code == 404:
        raise OpenCodeNotFoundError(f"OpenCode session not found: {sid}")

    info_json = info_resp.json() if (info_resp is not None and info_resp.status_code < 400) else {}
    info_data = info_json.get("data", info_json) if isinstance(info_json, dict) else {}

    msgs_json = msgs_resp.json()
    raw_msgs = msgs_json.get("data", msgs_json) if isinstance(msgs_json, dict) else msgs_json
    if not isinstance(raw_msgs, list):
        raw_msgs = []
    raw_cursor = msgs_json.get("cursor") if isinstance(msgs_json, dict) else None

    is_active = False
    if active_resp is not None and active_resp.status_code < 400:
        act_json = active_resp.json()
        act_data = act_json.get("data", act_json) if isinstance(act_json, dict) else act_json
        if isinstance(act_data, dict):
            is_active = sid in act_data
        elif isinstance(act_data, list):
            is_active = any(
                (x.get("id") == sid if isinstance(x, dict) else str(x) == sid) for x in act_data
            )

    perms_list: list[Any] = []
    if perm_resp is not None and perm_resp.status_code < 400:
        p_json = perm_resp.json()
        p_data = p_json.get("data", p_json) if isinstance(p_json, dict) else p_json
        if isinstance(p_data, list):
            perms_list = p_data
    elif (perm_resp is not None and perm_resp.status_code in (404, 405)) or skip_session_perm:
        if perm_resp is not None and perm_resp.status_code in (404, 405):
            _UNSUPPORTED_PERM_CACHE.set(session_perm_key, True, now=now)
        if not skip_legacy_perm:
            fallback_perm = await _get_optional("/api/permission")
            if fallback_perm is not None and fallback_perm.status_code < 400:
                fp_json = fallback_perm.json()
                fp_data = fp_json.get("data", fp_json) if isinstance(fp_json, dict) else fp_json
                if isinstance(fp_data, list):
                    perms_list = [p for p in fp_data if isinstance(p, dict) and p.get("sessionID") == sid]
            elif fallback_perm is not None and fallback_perm.status_code in (404, 405):
                _UNSUPPORTED_PERM_CACHE.set(legacy_perm_key, True, now=now)

    return normalize_opencode_messages_payload(
        session_id=sid,
        server_key=target.server_key,
        raw_messages=raw_msgs,
        session_info=info_data if isinstance(info_data, dict) else None,
        active=is_active,
        permissions=perms_list,
        raw_cursor=raw_cursor if isinstance(raw_cursor, dict) else None,
        requested_desc=requested_desc,
    )


ASSET_TYPES = ("image", "video", "audio", "document")
ASSET_SOURCES = ("user", "tool", "generated", "reply", "written")
DEFAULT_ASSET_LIMIT = 60
MAX_ASSET_LIMIT = 200
# The most one proxied asset may occupy in memory. The gallery's subjects are screenshots, plots
# and short clips; a blob past this is refused with a 413 instead of being buffered whole.
MAX_ASSET_CONTENT_BYTES = 40 * 1024 * 1024
# OpenCode mints this experimental route only while the session_asset flag is on; without it
# the server answers 404 (route missing in older builds) or 503 (flag off). Both mean "no index".
ASSET_UNAVAILABLE_STATUS = frozenset({404, 405, 501, 503})
# RFC 7231 token chars for both halves of a media type; anything else is dropped, row kept.
_SAFE_MIME_RE = re.compile(r"^[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+$")
_ASSET_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$")

# Inline raster images, video, audio, PDF and office documents the gallery and lightbox embed.
_ASSET_CONTENT_MIMES = frozenset(
    {
        "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp", "image/svg+xml",
        "video/mp4", "video/webm", "video/ogg", "audio/mpeg", "audio/ogg", "audio/wav", "audio/webm",
        "application/pdf",
    }
)


def _asset_int(raw: Any) -> int | None:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    val = int(raw)
    return val if val >= 0 else None


def _asset_text(raw: Any, *, max_chars: int = 240) -> str | None:
    if not isinstance(raw, str):
        return None
    clean = raw.strip()
    return clean[:max_chars] if clean else None


def normalize_session_assets(
    raw_assets: Any,
    raw_cursor: Any = None,
    raw_counts: Any = None,
    *,
    session_id: str,
    server_key: str,
) -> dict[str, Any]:
    """Reduce OpenCode's SessionAsset.ListResponse to the fields the media gallery shows.

    Paths and environment ids stay upstream: the browser cannot open a file on the
    OpenCode host, so each asset resolves to its blob through Amaryl's own proxy.
    """
    assets: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for raw in raw_assets if isinstance(raw_assets, list) else []:
        if not isinstance(raw, dict):
            continue
        asset_id = _asset_text(raw.get("id"), max_chars=160)
        kind = raw.get("type")
        if not asset_id or not _ASSET_ID_RE.fullmatch(asset_id) or kind not in ASSET_TYPES:
            continue
        if asset_id in seen_ids:
            continue
        seen_ids.add(asset_id)
        mime = _asset_text(raw.get("mime"), max_chars=120)
        blob_id = _asset_text(raw.get("blobID"), max_chars=200)
        name = _asset_text(raw.get("name"), max_chars=200) or _asset_text(raw.get("path"), max_chars=400)
        # Upstream's `size` is an image's pixel box; `bytes` and `durationMs` are the length of
        # any asset's bytes and of a video or audio clip. A row may carry any subset of them.
        box = raw.get("size") if isinstance(raw.get("size"), dict) else {}
        asset: dict[str, Any] = {
            "id": asset_id,
            "session_id": session_id,
            "type": kind,
            "source": raw.get("source") if raw.get("source") in ASSET_SOURCES else "tool",
            "mime": mime if mime and _SAFE_MIME_RE.fullmatch(mime) else None,
            "name": name.rsplit("/", 1)[-1] if name else f"{kind} asset",
            # The blob route the browser loads through Amaryl; null when the index row has no
            # bytes (a file only named by a reply that no longer exists).
            "url": f"/api/opencode/sessions/{session_id}/assets/{blob_id}/content" if blob_id else None,
            "message_id": _asset_text(raw.get("messageID"), max_chars=160),
            "created_at": (_ms_to_iso(raw["time"].get("created")) if isinstance(raw.get("time"), dict) else "") or None,
            "bytes": _asset_int(raw.get("bytes")),
            "width": _asset_int(box.get("width")),
            "height": _asset_int(box.get("height")),
            "duration_ms": _asset_int(raw.get("durationMs")),
        }
        assets.append(asset)

    next_cursor = raw_cursor.get("next") if isinstance(raw_cursor, dict) else None
    counts: dict[str, int] = {}
    if isinstance(raw_counts, dict):
        for kind in ASSET_TYPES:
            val = _asset_int(raw_counts.get(kind))
            if val is not None:
                counts[kind] = val
    return {
        "session_id": session_id,
        "server": server_key,
        "assets": assets,
        "has_more": bool(isinstance(next_cursor, str) and next_cursor),
        "cursor": next_cursor if isinstance(next_cursor, str) and next_cursor else None,
        "counts": counts,
        "available": True,
    }


def unavailable_session_assets(session_id: str, server_key: str, status_code: int) -> dict[str, Any]:
    """The index-less answer: an empty gallery the UI words by status (404 / 503 / unauthenticated)."""
    return {
        "session_id": session_id,
        "server": server_key,
        "assets": [],
        "has_more": False,
        "cursor": None,
        "counts": {},
        "available": False,
        "status": int(status_code),
    }


async def fetch_opencode_session_assets(
    client: httpx.AsyncClient,
    target: OpenCodeTarget,
    session_id: str,
    *,
    types: tuple[str, ...] = ASSET_TYPES,
    order: str = "desc",
    limit: int = DEFAULT_ASSET_LIMIT,
    cursor: str = "",
    counts: bool = False,
) -> dict[str, Any]:
    """Page through OpenCode's experimental session asset index.

    Never raises for an upstream that lacks the route or has the flag off: the
    caller gets an `available: false` page so the gallery shows its fallback
    instead of an error banner.
    """
    sid = validate_session_id(session_id)
    eff_limit = max(1, min(int(limit or DEFAULT_ASSET_LIMIT), MAX_ASSET_LIMIT))
    eff_order = order if order in ("asc", "desc") else "desc"
    eff_types = tuple(t for t in types if t in ASSET_TYPES) or ASSET_TYPES
    headers = target.auth_headers(base_headers={"accept": "application/json"})
    base = target.upstream_base.rstrip("/")

    params: list[tuple[str, str]] = [("limit", str(eff_limit)), ("order", eff_order)]
    if counts:
        params.append(("counts", "true"))
    if cursor:
        params.append(("cursor", cursor))
    else:
        # Only the first page states the filters; a cursor page must repeat the same ones.
        params.extend(("type", t) for t in eff_types)

    try:
        resp = await client.get(
            f"{base}/api/experimental/session/{quote(sid, safe='')}/asset",
            params=params,
            headers=headers,
            timeout=10.0,
        )
    except (httpx.ConnectError, httpx.TimeoutException, httpx.NetworkError) as exc:
        raise OpenCodeUnavailableError(f"Cannot reach OpenCode server: {type(exc).__name__}") from exc

    if resp.status_code in ASSET_UNAVAILABLE_STATUS:
        return unavailable_session_assets(sid, target.server_key, resp.status_code)
    if resp.status_code == 401:
        # Amaryl could not authenticate upstream; the UI shows the same fallback, not a 502.
        return unavailable_session_assets(sid, target.server_key, 401)
    if resp.status_code >= 400:
        _raise_upstream_http(resp, context="session assets")

    try:
        payload = resp.json()
    except ValueError as exc:
        raise OpenCodeUpstreamError("OpenCode session assets returned a non-JSON body.") from exc
    if not isinstance(payload, dict):
        raise OpenCodeUpstreamError("OpenCode session assets returned an unexpected body.")
    return normalize_session_assets(
        payload.get("data"),
        payload.get("cursor"),
        payload.get("counts"),
        session_id=sid,
        server_key=target.server_key,
    )


async def fetch_opencode_blob_content(
    client: httpx.AsyncClient,
    target: OpenCodeTarget,
    session_id: str,
    blob_id: str,
) -> tuple[bytes, str]:
    """Read one asset's bytes from the OpenCode blob store (the gallery and lightbox source)."""
    sid = validate_session_id(session_id)
    clean_blob = validate_perm_id(blob_id)
    headers = target.auth_headers(base_headers={"accept": "*/*"})
    base = target.upstream_base.rstrip("/")
    try:
        # Streamed, never buffered whole: the body is read under a byte cap so a huge or hostile
        # blob costs at most MAX_ASSET_CONTENT_BYTES of memory, and the connection is released early
        # once the cap is crossed.
        async with client.stream(
            "GET",
            f"{base}/api/experimental/blob/{quote(clean_blob, safe='')}/content",
            headers=headers,
            timeout=20.0,
            follow_redirects=False,
        ) as resp:
            if resp.status_code >= 400:
                await resp.aread()
                _raise_upstream_http(resp, context="asset content")
            content_type = resp.headers.get("content-type", "")
            mime = content_type.split(";", 1)[0].strip().lower()
            if mime not in _ASSET_CONTENT_MIMES:
                raise OpenCodeUpstreamError("OpenCode asset content has an unsupported media type.")
            declared = resp.headers.get("content-length", "")
            if declared.isdigit() and int(declared) > MAX_ASSET_CONTENT_BYTES:
                raise OpenCodeUpstreamError(
                    f"OpenCode asset content exceeds the {MAX_ASSET_CONTENT_BYTES // (1024 * 1024)} MB cap.",
                    status_code=413,
                )
            chunks: list[bytes] = []
            received = 0
            async for chunk in resp.aiter_bytes():
                received += len(chunk)
                if received > MAX_ASSET_CONTENT_BYTES:
                    raise OpenCodeUpstreamError(
                        f"OpenCode asset content exceeds the {MAX_ASSET_CONTENT_BYTES // (1024 * 1024)} MB cap.",
                        status_code=413,
                    )
                chunks.append(chunk)
    except (
        # The body is read here rather than by httpx, so an upstream that fails mid-stream or
        # sends an undecodable body is reachable. RemoteProtocolError is a ProtocolError and
        # DecodingError a RequestError; neither is a NetworkError.
        httpx.ConnectError,
        httpx.TimeoutException,
        httpx.NetworkError,
        httpx.RemoteProtocolError,
        httpx.DecodingError,
    ) as exc:
        raise OpenCodeUnavailableError(f"Cannot reach OpenCode server: {type(exc).__name__}") from exc
    return b"".join(chunks), mime


async def send_opencode_prompt(
    client: httpx.AsyncClient,
    target: OpenCodeTarget,
    session_id: str,
    *,
    text: str,
    delivery: str = "steer",
    id: str = "",
    message_id: str = "",
) -> dict[str, Any]:
    """Dispatch a user prompt via OpenCode V2 POST /api/session/{id}/prompt."""
    sid = validate_session_id(session_id)
    clean_text = (text or "").strip()
    if not clean_text:
        raise OpenCodeBadRequestError("Prompt text is required.")
    clean_delivery = "queue" if str(delivery or "").strip().lower() == "queue" else "steer"
    clean_id = normalize_opencode_prompt_id(str(id or message_id or ""))
    headers = target.auth_headers(
        base_headers={"accept": "application/json", "content-type": "application/json"},
    )
    base = target.upstream_base.rstrip("/")
    quoted_sid = quote(sid, safe="")
    payload_v2 = {"text": clean_text, "delivery": clean_delivery, "resume": True}
    if clean_id:
        payload_v2["id"] = clean_id
    fallback_payload: dict[str, Any] = {"parts": [{"type": "text", "text": clean_text}]}
    if clean_id:
        fallback_payload["id"] = clean_id

    try:
        resp = await client.post(f"{base}/api/session/{quoted_sid}/prompt", json=payload_v2, headers=headers, timeout=15.0)
        if resp.status_code in (404, 405):
            resp = await client.post(
                f"{base}/api/session/{quoted_sid}/prompt_async",
                json=fallback_payload,
                headers=headers,
                timeout=15.0,
            )
            if resp.status_code in (404, 405):
                resp = await client.post(
                    f"{base}/api/session/{quoted_sid}/message",
                    json=fallback_payload,
                    headers=headers,
                    timeout=15.0,
                )
    except (httpx.ConnectError, httpx.TimeoutException, httpx.NetworkError) as exc:
        raise OpenCodeUnavailableError(f"Cannot reach OpenCode server: {type(exc).__name__}") from exc

    if resp.status_code >= 400:
        _raise_upstream_http(resp, context="prompt")
    try:
        body = resp.json() if resp.content else {}
    except Exception:
        body = {}
    data = body.get("data", body) if isinstance(body, dict) else {}
    msg_id = str(data.get("id") or f"u-{secrets.token_hex(6)}") if isinstance(data, dict) else f"u-{secrets.token_hex(6)}"
    return {
        "ok": True,
        "session_id": sid,
        "server": target.server_key,
        "delivery": clean_delivery,
        "message": {
            "id": msg_id,
            "role": "user",
            "text": clean_text,
            "reasoning": "",
            "tool_calls": [],
            "tools": [],
            "created_at": stamp_now(),
            "at": stamp_now(),
        },
        "state": "working",
    }


async def abort_opencode_session(
    client: httpx.AsyncClient,
    target: OpenCodeTarget,
    session_id: str,
) -> dict[str, Any]:
    """Interrupt an active OpenCode session via V2 POST /api/session/{id}/interrupt."""
    sid = validate_session_id(session_id)
    headers = target.auth_headers(base_headers={"accept": "application/json"})
    base = target.upstream_base.rstrip("/")
    quoted_sid = quote(sid, safe="")
    try:
        resp = await client.post(
            f"{base}/api/session/{quoted_sid}/interrupt",
            params={"resume": "false"},
            headers=headers,
            timeout=10.0,
        )
        if resp.status_code in (404, 405):
            resp = await client.post(f"{base}/api/session/{quoted_sid}/abort", headers=headers, timeout=10.0)
    except (httpx.ConnectError, httpx.TimeoutException, httpx.NetworkError) as exc:
        raise OpenCodeUnavailableError(f"Cannot reach OpenCode server: {type(exc).__name__}") from exc

    if resp.status_code >= 400:
        _raise_upstream_http(resp, context="abort")
    return {"ok": True, "session_id": sid, "server": target.server_key, "state": "idle"}


async def reply_opencode_permission(
    client: httpx.AsyncClient,
    target: OpenCodeTarget,
    session_id: str,
    perm_id: str,
    *,
    decision: str,
    message: str = "",
) -> dict[str, Any]:
    """Reply to a pending OpenCode permission prompt (`once`, `always`, or `reject`)."""
    sid = validate_session_id(session_id)
    pid = validate_perm_id(perm_id)
    clean_decision = (decision or "").strip().lower()
    if clean_decision not in ALLOWED_PERMISSION_DECISIONS:
        raise OpenCodeBadRequestError("decision must be 'once', 'always', or 'reject'.")
    clean_msg = (message or "").strip()
    body: dict[str, Any] = {"decision": clean_decision}
    if clean_msg:
        body["message"] = clean_msg[:500]

    headers = target.auth_headers(
        base_headers={"accept": "application/json", "content-type": "application/json"},
    )
    base = target.upstream_base.rstrip("/")
    quoted_sid = quote(sid, safe="")
    quoted_pid = quote(pid, safe="")
    try:
        resp = await client.post(
            f"{base}/api/session/{quoted_sid}/permission/{quoted_pid}/reply",
            json=body,
            headers=headers,
            timeout=10.0,
        )
        if resp.status_code in (404, 405):
            resp = await client.post(
                f"{base}/api/permission/{quoted_pid}/reply",
                json={"reply": clean_decision, **({"message": clean_msg[:500]} if clean_msg else {})},
                headers=headers,
                timeout=10.0,
            )
    except (httpx.ConnectError, httpx.TimeoutException, httpx.NetworkError) as exc:
        raise OpenCodeUnavailableError(f"Cannot reach OpenCode server: {type(exc).__name__}") from exc

    if resp.status_code >= 400:
        _raise_upstream_http(resp, context="permission reply")
    return {
        "ok": True,
        "session_id": sid,
        "server": target.server_key,
        "perm_id": pid,
        "decision": clean_decision,
    }


def _sse_frame(event_name: str, payload: dict[str, Any]) -> str:
    return f"event: {event_name}\ndata: {json.dumps(payload, default=str)}\n\n"


def _coalesce_append(buf: list[tuple[str, dict[str, Any]]], event: str, payload: dict[str, Any]) -> None:
    if event in ("text_delta", "thought_delta", "reasoning_delta"):
        if buf and buf[-1][0] == event and buf[-1][1].get("message_id") == payload.get("message_id"):
            buf[-1][1]["text"] = str(buf[-1][1].get("text") or "") + str(payload.get("text") or "")
            if payload.get("at"):
                buf[-1][1]["at"] = payload["at"]
            return
    elif event == "usage_update":
        for idx in range(len(buf) - 1, -1, -1):
            if buf[idx][0] == "usage_update":
                buf[idx] = (event, dict(payload))
                return
    elif event in ("tool_call", "tool_call_update"):
        tool_obj = payload.get("tool")
        tool_id = str(tool_obj.get("id") or "") if isinstance(tool_obj, dict) else ""
        msg_id = payload.get("message_id")
        if tool_id:
            for idx in range(len(buf) - 1, -1, -1):
                ev_prev, pl_prev = buf[idx]
                prev_tool = pl_prev.get("tool") if isinstance(pl_prev, dict) else None
                if (
                    ev_prev in ("tool_call", "tool_call_update")
                    and pl_prev.get("message_id") == msg_id
                    and isinstance(prev_tool, dict)
                    and str(prev_tool.get("id") or "") == tool_id
                ):
                    buf[idx] = (ev_prev, dict(payload))
                    return
    elif event == "state_update":
        for idx in range(len(buf) - 1, -1, -1):
            if buf[idx][0] == "state_update":
                buf[idx][1].update(payload)
                return
    buf.append((event, dict(payload)))


class OpenCodeEventTranslator:
    """Translates raw OpenCode V2 SSE events for one session_id into normalized Amaryl deltas."""

    def __init__(self, session_id: str, initial_snapshot: dict[str, Any] | None = None) -> None:
        self.session_id = session_id
        self.tools: dict[str, dict[str, Any]] = {}
        self.raw_inputs: dict[str, str] = {}
        self.tool_names: dict[str, str] = {}
        if isinstance(initial_snapshot, dict):
            for msg in initial_snapshot.get("messages") or []:
                if not isinstance(msg, dict):
                    continue
                for t in msg.get("tool_calls") or msg.get("tools") or []:
                    if isinstance(t, dict) and t.get("id"):
                        self.tools[str(t["id"])] = dict(t)

    def translate(self, raw_event: dict[str, Any]) -> tuple[list[tuple[str, dict[str, Any]]], bool]:
        """Return ``(normalized_events, should_flush_immediately)`` for a raw OpenCode V2 event."""
        if not isinstance(raw_event, dict):
            return [], False
        ev_type = str(raw_event.get("type") or raw_event.get("event") or "").strip()
        data = raw_event.get("data") if isinstance(raw_event.get("data"), dict) else raw_event
        if not isinstance(data, dict):
            return [], False

        target_sid = ""
        if ev_type == "form.created" and isinstance(data.get("form"), dict):
            target_sid = str(data["form"].get("sessionID") or "")
        else:
            target_sid = str(data.get("sessionID") or data.get("session_id") or "")
        if target_sid != self.session_id:
            return [], False

        at = _ms_to_iso(raw_event.get("created")) or stamp_now()
        msg_id = str(data.get("assistantMessageID") or data.get("message_id") or "")

        if ev_type == "session.text.delta":
            delta = str(data.get("delta") or "")
            if not delta:
                return [], False
            return [("text_delta", {"message_id": msg_id, "text": delta, "at": at})], False

        if ev_type in {"session.reasoning.delta", "session.thinking.delta"}:
            delta = str(data.get("delta") or "")
            meta = _extract_thinking_meta(data)
            if not delta and not meta:
                return [], False
            return [("thought_delta", {"message_id": msg_id, "text": delta, "at": at, **meta})], False

        if ev_type == "session.text.ended":
            return [("text_ended", {"message_id": msg_id, "text": str(data.get("text") or ""), "at": at})], False

        if ev_type in {"session.reasoning.ended", "session.thinking.ended"}:
            meta = _extract_thinking_meta(data)
            return [("thought_ended", {"message_id": msg_id, "text": str(data.get("text") or ""), "at": at, **meta})], False

        if ev_type in {
            "session.thinking.updated",
            "session.thinking.display",
            "session.reasoning.updated",
            "session.reasoning.display",
            "session.thinking.title",
            "session.reasoning.title",
        }:
            meta = _extract_thinking_meta(data)
            if not meta:
                return [], False
            return [("thought_delta", {"message_id": msg_id, "text": "", "at": at, **meta})], True

        if ev_type == "session.tool.input.started":
            tid = str(data.get("id") or "")
            tname = str(data.get("name") or "tool")
            if tid:
                self.tool_names[tid] = tname
                self.raw_inputs[tid] = ""
            return [], False

        if ev_type == "session.tool.input.delta":
            tid = str(data.get("id") or "")
            if tid:
                cur = self.raw_inputs.get(tid, "")
                if len(cur) < TOOL_INPUT_MAX_CHARS:
                    self.raw_inputs[tid] = (cur + str(data.get("delta") or ""))[:TOOL_INPUT_MAX_CHARS]
            return [], False

        if ev_type == "session.tool.input.ended":
            tid = str(data.get("id") or "")
            if tid:
                self.raw_inputs[tid] = str(data.get("text") or "")[:TOOL_INPUT_MAX_CHARS]
            return [], False

        if ev_type == "session.tool.called":
            tid = str(data.get("id") or "")
            raw_in = data.get("input")
            part = {
                "id": tid,
                "name": str(data.get("name") or self.tool_names.get(tid) or "tool"),
                "state": {
                    "status": "running",
                    "input": raw_in if raw_in is not None else self.raw_inputs.get(tid, {}),
                    "metadata": {},
                },
            }
            tool = normalize_opencode_tool(part)
            if tid:
                self.tools[tid] = tool
            return [("tool_call", {"message_id": msg_id, "tool": tool, "at": at})], True

        if ev_type == "session.tool.progress":
            tid = str(data.get("id") or "")
            prev = dict(self.tools.get(tid) or {"id": tid, "name": self.tool_names.get(tid) or "tool", "title": self.tool_names.get(tid) or "tool", "kind": "other", "diffs": []})
            meta = data.get("metadata") if isinstance(data.get("metadata"), dict) else {}
            name = str(prev.get("name") or self.tool_names.get(tid) or "tool")
            _, new_title = _classify_tool_kind_and_title(name, None, meta)
            if meta.get("title"):
                prev["title"] = new_title
            out_txt = _extract_tool_content_text(data.get("content"))
            if not out_txt and isinstance(meta.get("output"), str):
                out_txt = _truncate(str(meta["output"]).strip(), TOOL_OUTPUT_MAX_CHARS)
            if out_txt:
                prev["output"] = out_txt
                prev["summary"] = out_txt
            prev["status"] = "in_progress"
            if tid:
                self.tools[tid] = prev
            return [("tool_call_update", {"message_id": msg_id, "tool": prev, "at": at})], False

        if ev_type in {"session.tool.success", "session.tool.failed"}:
            tid = str(data.get("id") or "")
            prev = dict(self.tools.get(tid) or {})
            name = str(prev.get("name") or self.tool_names.get(tid) or "tool")
            meta = data.get("metadata") if isinstance(data.get("metadata"), dict) else {}
            status_raw = "error" if ev_type == "session.tool.failed" else "completed"
            synth_part = {
                "id": tid or f"tool-{secrets.token_hex(4)}",
                "name": name,
                "state": {
                    "status": status_raw,
                    "input": prev.get("input") or self.raw_inputs.get(tid, ""),
                    "content": data.get("content"),
                    "error": data.get("error"),
                    "metadata": meta,
                },
            }
            tool = normalize_opencode_tool(synth_part)
            # Preserve richer title/input/diffs extracted at tool_call time when completion omits rawInput dict
            if prev.get("title") and not meta.get("title"):
                tool["title"] = prev["title"]
            if prev.get("kind") and tool.get("kind") == "other":
                tool["kind"] = prev["kind"]
            if prev.get("diffs") and not tool.get("diffs"):
                tool["diffs"] = prev["diffs"]
            if prev.get("input") and not tool.get("input"):
                tool["input"] = prev["input"]
            if tid:
                self.tools[tid] = tool
                self.raw_inputs.pop(tid, None)
            return [("tool_call_update", {"message_id": msg_id, "tool": tool, "at": at})], True

        if ev_type == "session.inbox.enqueued":
            item = data.get("item") if isinstance(data.get("item"), dict) else {}
            item_type = str(item.get("type") or "").lower()
            payload_obj = item.get("payload") if isinstance(item.get("payload"), dict) else {}
            if item_type in {"user", "synthetic"}:
                text = str(payload_obj.get("text") or "")
                user_id = str(item.get("id") or data.get("inboxID") or f"u-{secrets.token_hex(4)}")
                if text:
                    msg_obj = {
                        "id": user_id,
                        "role": "user",
                        "text": text,
                        "reasoning": "",
                        "tool_calls": [],
                        "tools": [],
                        **({"source": "synthetic"} if item_type == "synthetic" else {}),
                        "created_at": at,
                        "at": at,
                    }
                    return [("user_message", {"message": msg_obj, "state": "working", "at": at})], True
            return [], False

        if ev_type in {"session.execution.started", "session.step.started", "session.text.started", "session.reasoning.started", "session.thinking.started"}:
            payload_out: dict[str, Any] = {"state": "working", "at": at}
            if msg_id:
                payload_out["message_id"] = msg_id
            model_str = _format_model(data.get("model"))
            if model_str:
                payload_out["model"] = model_str
            payload_out.update(_extract_thinking_meta(data))
            return [("state_update", payload_out)], True

        if ev_type == "session.step.ended":
            out_events: list[tuple[str, dict[str, Any]]] = []
            if isinstance(data.get("tokens"), dict) or isinstance(data.get("cost"), (int, float)):
                out_events.append((
                    "usage_update",
                    {
                        "cost": float(data.get("cost") or 0.0),
                        "tokens": _normalize_tokens(data.get("tokens")),
                        "at": at,
                    },
                ))
            return out_events, False

        if ev_type == "session.usage.updated":
            return [(
                "usage_update",
                {
                    "cost": float(data.get("cost") or 0.0),
                    "tokens": _normalize_tokens(data.get("tokens")),
                    "at": at,
                },
            )], False

        if ev_type in {"session.idle", "session.execution.succeeded", "session.execution.interrupted"}:
            return [("state_update", {"state": "idle", "error": "", "at": at})], True

        if ev_type == "session.execution.failed":
            err = data.get("error") if isinstance(data.get("error"), dict) else {}
            err_msg = str(err.get("message") or err.get("type") or "OpenCode execution failed").strip()
            return [("state_update", {"state": "idle", "error": err_msg, "at": at})], True

        if ev_type == "permission.asked":
            return [("permission_asked", {"permission": normalize_opencode_permission(data), "at": at})], True

        if ev_type == "permission.replied":
            return [(
                "permission_replied",
                {
                    "request_id": str(data.get("requestID") or data.get("id") or ""),
                    "reply": str(data.get("reply") or data.get("decision") or ""),
                    "at": at,
                },
            )], True

        return [], False


OPENCODE_EVENT_QUEUE_MAXSIZE = 128
OPENCODE_EVENT_RECONNECT_INITIAL_SECONDS = 0.25
OPENCODE_EVENT_RECONNECT_MAX_SECONDS = 5.0
OPENCODE_RESYNC_RETRY_DELAYS = (0.1, 0.25, 0.5)
OPENCODE_EVENT_RESYNC_GIVEUP_SECONDS = 3.0
_OPENCODE_EVENT_RESYNC = object()


class _OpenCodeEventChannel:
    """Shared upstream event connection state for one OpenCode base URL."""

    def __init__(
        self,
        key: str,
        base_url: str,
        password_file: Path | None,
        server_key: str,
        password: str | None = None,
    ) -> None:
        self.key = key
        self.base_url = base_url
        self.password_file = password_file
        self.password = password
        self.server_key = server_key
        self.subscribers: set[asyncio.Queue[Any]] = set()
        self.task: asyncio.Task[None] | None = None
        self.established = False
        # Set when a working upstream stream drops; panes are told to resync only
        # once the upstream stream is back, so their snapshot fetch can succeed.
        self.needs_resync = False
        # True once a long outage has already been surfaced to panes, so it is
        # reported once rather than on every failed reconnect attempt.
        self.resync_given_up = False
        # Request gzip on /api/event; falls back to identity if the upstream
        # answers 406/415 (older OpenCode builds without gzip SSE support).
        self.accept_gzip = True


class OpenCodeEventHub:
    """Multiplex one long-lived upstream `/api/event` stream per OpenCode base URL.

    Browser panes subscribe to bounded in-process queues. A single reader task owns the
    upstream SSE response until EOF, error, shutdown, or last unsubscribe, so heartbeat
    and delta-coalescing timers downstream can never cancel an httpx line iterator.
    """

    def __init__(
        self,
        stream_client: httpx.AsyncClient,
        *,
        queue_maxsize: int = OPENCODE_EVENT_QUEUE_MAXSIZE,
        reconnect_initial_seconds: float = OPENCODE_EVENT_RECONNECT_INITIAL_SECONDS,
        reconnect_max_seconds: float = OPENCODE_EVENT_RECONNECT_MAX_SECONDS,
        resync_giveup_seconds: float = OPENCODE_EVENT_RESYNC_GIVEUP_SECONDS,
    ) -> None:
        self._stream_client = stream_client
        self._queue_maxsize = max(1, int(queue_maxsize))
        self._reconnect_initial = max(0.0, float(reconnect_initial_seconds))
        self._reconnect_max = max(self._reconnect_initial, float(reconnect_max_seconds))
        # If the upstream stays down this long after a drop, panes are signalled
        # anyway so a permanent outage surfaces one error instead of silence.
        self._resync_giveup = max(0.0, float(resync_giveup_seconds))
        self._channels: dict[str, _OpenCodeEventChannel] = {}
        self._stopping_tasks: set[asyncio.Task[Any]] = set()
        self._closing = False

    @property
    def channel_count(self) -> int:
        return len(self._channels)

    def subscribe(self, target: OpenCodeTarget) -> asyncio.Queue[Any]:
        key = target.upstream_base.rstrip("/")
        channel = self._channels.get(key)
        if channel is None:
            channel = _OpenCodeEventChannel(
                key=key,
                base_url=key,
                password_file=target.password_file,
                server_key=target.server_key,
                password=target.password,
            )
            self._channels[key] = channel
        else:
            # service.json can rotate its password without changing the origin;
            # keep the shared channel on the freshest credentials for reconnects.
            channel.password_file = target.password_file
            channel.password = target.password
        queue: asyncio.Queue[Any] = asyncio.Queue(maxsize=self._queue_maxsize)
        channel.subscribers.add(queue)
        if channel.task is None or channel.task.done():
            channel.task = asyncio.create_task(
                self._run_channel(channel),
                name=f"opencode-events-{target.server_key or 'upstream'}",
            )
        return queue

    async def unsubscribe(self, target: OpenCodeTarget, queue: asyncio.Queue[Any]) -> None:
        key = target.upstream_base.rstrip("/")
        channel = self._channels.get(key)
        if channel is None:
            return
        channel.subscribers.discard(queue)
        if channel.subscribers:
            return
        if self._channels.get(key) is channel:
            self._channels.pop(key, None)
        task = channel.task
        if task is None or task.done():
            return
        task.cancel()
        self._stopping_tasks.add(task)

        def _consume_done(done: asyncio.Task[Any]) -> None:
            self._stopping_tasks.discard(done)
            try:
                done.exception()
            except BaseException:
                pass

        task.add_done_callback(_consume_done)
        try:
            await asyncio.wait({task})
        except asyncio.CancelledError:
            # The reader was already cancelled independently and still owns its
            # stream-context cleanup; let the caller's cancellation propagate.
            raise

    async def aclose(self) -> None:
        self._closing = True
        channels = list(self._channels.values())
        self._channels.clear()
        tasks: list[asyncio.Task[Any]] = []
        for channel in channels:
            channel.subscribers.clear()
            task = channel.task
            if task is not None and not task.done():
                task.cancel()
            if task is not None:
                tasks.append(task)
        tasks.extend(t for t in list(self._stopping_tasks) if not t.done())
        self._stopping_tasks.clear()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    def _broadcast(self, channel: _OpenCodeEventChannel, item: tuple[str, dict[str, Any]]) -> None:
        for queue in list(channel.subscribers):
            try:
                queue.put_nowait(item)
            except asyncio.QueueFull:
                self._signal_resync_queue(queue)

    def _signal_resync(self, channel: _OpenCodeEventChannel) -> None:
        for queue in list(channel.subscribers):
            self._signal_resync_queue(queue)

    @staticmethod
    def _signal_resync_queue(queue: asyncio.Queue[Any]) -> None:
        # Drop stale queued deltas for a slow consumer and request a fresh snapshot.
        while True:
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                break
        try:
            queue.put_nowait(_OPENCODE_EVENT_RESYNC)
        except asyncio.QueueFull:
            pass

    async def _run_channel(self, channel: _OpenCodeEventChannel) -> None:
        backoff = self._reconnect_initial
        dropped_at = 0.0
        try:
            while not self._closing and channel.subscribers:
                received_any = False
                headers = basic_auth_headers(
                    channel.password_file,
                    password=channel.password,
                    base_headers={
                        "accept": "text/event-stream",
                        # OpenCode 2.6.7 supports gzip-compressed SSE frames;
                        # httpx decodes the stream incrementally line by line.
                        "accept-encoding": "gzip" if channel.accept_gzip else "identity",
                    },
                )
                try:
                    async with self._stream_client.stream(
                        "GET",
                        f"{channel.base_url}/api/event",
                        headers=headers,
                    ) as upstream:
                        if channel.accept_gzip and upstream.status_code in (406, 415):
                            # Older/unsupported upstreams reject the encoding:
                            # reconnect cleanly with identity framing.
                            channel.accept_gzip = False
                            continue
                        if upstream.status_code < 400:
                            if channel.needs_resync:
                                # The upstream is reachable again: missed events are
                                # recovered by a fresh snapshot, fetched now.
                                channel.needs_resync = False
                                channel.resync_given_up = False
                                self._signal_resync(channel)
                            channel.established = True
                            cur_event = ""
                            data_lines: list[str] = []
                            async for raw_line in upstream.aiter_lines():
                                received_any = True
                                line = raw_line.rstrip("\r")
                                if line == "":
                                    if data_lines:
                                        raw_json = "\n".join(data_lines)
                                        ev_hint = cur_event
                                        cur_event = ""
                                        data_lines = []
                                        try:
                                            parsed = json.loads(raw_json)
                                        except json.JSONDecodeError:
                                            parsed = None
                                        if isinstance(parsed, dict):
                                            if ev_hint and not parsed.get("type"):
                                                parsed["type"] = ev_hint
                                            self._broadcast(channel, (ev_hint, parsed))
                                    else:
                                        cur_event = ""
                                    continue
                                if line.startswith(":"):
                                    continue
                                if line.startswith("event:"):
                                    cur_event = line[6:].strip()
                                elif line.startswith("data:"):
                                    data_lines.append(line[5:].lstrip())
                except asyncio.CancelledError:
                    raise
                except (httpx.HTTPError, OSError):
                    # Upstream drop/connect/read errors reconnect with backoff below.
                    pass

                if self._closing or not channel.subscribers:
                    break
                if channel.established:
                    # A working stream broke. Panes resync after the next successful
                    # reconnect (see above), never while the upstream is down.
                    channel.needs_resync = True
                    channel.resync_given_up = False
                    channel.established = False
                    dropped_at = time.monotonic()
                elif (
                    channel.needs_resync
                    and not channel.resync_given_up
                    and time.monotonic() - dropped_at >= self._resync_giveup
                ):
                    # Still down after a bounded wait: let panes surface it once (they
                    # retry their snapshot with backoff before showing one error).
                    # `needs_resync` stays set so the eventual reconnect still
                    # delivers the missed snapshot.
                    channel.resync_given_up = True
                    self._signal_resync(channel)
                if received_any:
                    backoff = self._reconnect_initial
                    delay = self._reconnect_initial
                else:
                    delay = backoff
                    backoff = min(max(backoff * 2, self._reconnect_initial), self._reconnect_max)
                if delay > 0:
                    await asyncio.sleep(delay)
        finally:
            if self._channels.get(channel.key) is channel:
                self._channels.pop(channel.key, None)


_DEFAULT_EVENT_HUBS: dict[tuple[int, int], OpenCodeEventHub] = {}


def _default_event_hub_for(stream_client: httpx.AsyncClient) -> OpenCodeEventHub:
    loop = asyncio.get_running_loop()
    key = (id(stream_client), id(loop))
    hub = _DEFAULT_EVENT_HUBS.get(key)
    if hub is None or hub._closing or hub._stream_client is not stream_client:
        hub = OpenCodeEventHub(stream_client)
        _DEFAULT_EVENT_HUBS[key] = hub
    return hub


async def stream_opencode_events(
    client: httpx.AsyncClient,
    target: OpenCodeTarget,
    session_id: str,
    *,
    is_disconnected: Any,
    shutdown_event: asyncio.Event | None = None,
    event_hub: OpenCodeEventHub | None = None,
    stream_client: httpx.AsyncClient | None = None,
    coalesce_seconds: float = DELTA_COALESCE_SECONDS,
    heartbeat_seconds: float = SSE_HEARTBEAT_SECONDS,
    resync_retry_delays: tuple[float, ...] = OPENCODE_RESYNC_RETRY_DELAYS,
) -> AsyncIterator[str]:
    """Yield SSE frames starting with `snapshot` followed by filtered coalesced live deltas.

    Resync snapshots are retried with short bounded backoff; only a snapshot that keeps
    failing after all retries surfaces one `error` frame.

    `client` is the short-lived REST client (snapshot fetches). Event streams are read
    through `event_hub` (normally backed by a separate stream-only client) so REST calls
    can never be starved by long-lived pane streams.
    """
    sid = validate_session_id(session_id)
    if shutdown_event is not None and shutdown_event.is_set():
        return

    shut, snap = await await_or_shutdown(
        fetch_opencode_messages(client, target, sid),
        shutdown_event,
    )
    if shut or (shutdown_event is not None and shutdown_event.is_set()):
        return
    yield _sse_frame("snapshot", snap)

    hub = event_hub
    if hub is None:
        hub = _default_event_hub_for(stream_client if stream_client is not None else client)
    subscription = hub.subscribe(target)
    translator = OpenCodeEventTranslator(sid, snap)
    buf: list[tuple[str, dict[str, Any]]] = []
    last_emit = time.monotonic()

    def _flush() -> list[str]:
        nonlocal buf, last_emit
        if not buf:
            return []
        frames = [_sse_frame(ev, pl) for ev, pl in buf]
        buf = []
        last_emit = time.monotonic()
        return frames

    try:
        while not (shutdown_event is not None and shutdown_event.is_set()):
            if await is_disconnected():
                break
            timeout = coalesce_seconds if buf else heartbeat_seconds
            try:
                shut, item = await await_or_shutdown(
                    subscription.get(),
                    shutdown_event,
                    timeout=timeout,
                )
            except asyncio.TimeoutError:
                if buf:
                    for f in _flush():
                        yield f
                else:
                    if shutdown_event is not None and shutdown_event.is_set():
                        break
                    last_emit = time.monotonic()
                    yield _sse_frame("heartbeat", {"at": stamp_now()})
                continue

            if shut or (shutdown_event is not None and shutdown_event.is_set()):
                break

            if item is _OPENCODE_EVENT_RESYNC:
                buf = []
                fresh: dict[str, Any] | None = None
                for attempt, delay in enumerate((0.0, *resync_retry_delays)):
                    if delay > 0:
                        shut, _ = await await_or_shutdown(asyncio.sleep(delay), shutdown_event)
                        if shut:
                            break
                    try:
                        was_shut, candidate = await await_or_shutdown(
                            fetch_opencode_messages(client, target, sid),
                            shutdown_event,
                        )
                        if not was_shut and isinstance(candidate, dict):
                            fresh = candidate
                            break
                    except asyncio.CancelledError:
                        raise
                    except Exception:
                        fresh = None
                if shutdown_event is not None and shutdown_event.is_set():
                    break
                if fresh is not None:
                    translator = OpenCodeEventTranslator(sid, fresh)
                    last_emit = time.monotonic()
                    yield _sse_frame("snapshot", fresh)
                else:
                    yield _sse_frame("error", {"detail": "OpenCode live stream resynced."})
                continue

            ev_hint, parsed = item
            if not isinstance(parsed, dict):
                continue
            translated, immediate = translator.translate(parsed)
            for ev_name, payload in translated:
                _coalesce_append(buf, ev_name, payload)
            if buf and (immediate or (time.monotonic() - last_emit) >= coalesce_seconds):
                for f in _flush():
                    yield f
    finally:
        await hub.unsubscribe(target, subscription)


class OpenCodeStrategyAdapter:
    """Server-side adapter that resolves strategy refs and calls OpenCode natively.

    Raw session ids, target names, workspace paths, and credentials stay inside the
    adapter/HTTP layer; callers only ever hold opaque strategy handles.
    """

    def __init__(
        self,
        client: httpx.AsyncClient,
        cfg: BoardConfig | None = None,
        *,
        target: OpenCodeTarget | None = None,
        event_hub: OpenCodeEventHub | None = None,
        stream_client: httpx.AsyncClient | None = None,
    ) -> None:
        if target is not None and not target.is_strategy:
            raise StrategyIsolationError("strategy adapter requires a kind='strategy' target")
        self.client = client
        self.cfg = cfg
        self.target = target
        self.event_hub = event_hub
        self.stream_client = stream_client

    def _target_for(self, ref: Any) -> OpenCodeTarget:
        if self.target is not None:
            return self.target
        target = opencode_target_from_ref(ref, self.cfg)
        if not target.is_strategy:
            raise StrategyIsolationError("strategy adapter requires a kind='strategy' target")
        return target

    async def probe_session(self, ref: Any, raw_session_id: str) -> dict[str, Any] | None:
        sid = validate_session_id(raw_session_id)
        target = self._target_for(ref)
        base = target.upstream_base.rstrip("/")
        headers = target.auth_headers(base_headers={"accept": "application/json"})
        try:
            resp = await self.client.get(
                f"{base}/api/session/{quote(sid, safe='')}",
                headers=headers,
                timeout=10.0,
            )
        except (httpx.ConnectError, httpx.TimeoutException, httpx.NetworkError) as exc:
            raise OpenCodeUnavailableError(f"Cannot reach OpenCode server: {type(exc).__name__}") from exc
        if resp.status_code == 404:
            return None
        if resp.status_code >= 400:
            _raise_upstream_http(resp, context="session probe")
        try:
            body = resp.json() if resp.content else {}
        except ValueError as exc:
            raise OpenCodeUpstreamError("OpenCode session probe returned a non-JSON body.") from exc
        data = body.get("data", body) if isinstance(body, dict) else {}
        if not isinstance(data, dict):
            data = {}
        return {
            "id": str(data.get("id") or data.get("sessionID") or data.get("session_id") or ""),
            "title": str(data.get("title") or ""),
            "directory": str(data.get("directory") or data.get("cwd") or ""),
        }

    async def read_messages(
        self,
        ref: Any,
        raw_session_id: str,
        *,
        limit: int = DEFAULT_MESSAGE_LIMIT,
        cursor: str = "",
    ) -> dict[str, Any]:
        target = self._target_for(ref)
        return await fetch_opencode_messages(self.client, target, raw_session_id, limit=limit, cursor=cursor)

    async def send_prompt(
        self,
        ref: Any,
        raw_session_id: str,
        *,
        text: str,
        idempotency_key: str = "",
        delivery: str = "steer",
    ) -> dict[str, Any]:
        target = self._target_for(ref)
        return await send_opencode_prompt(
            self.client,
            target,
            raw_session_id,
            text=text,
            delivery=delivery,
            id=idempotency_key,
        )

    async def cancel_session(self, ref: Any, raw_session_id: str) -> dict[str, Any]:
        target = self._target_for(ref)
        return await abort_opencode_session(self.client, target, raw_session_id)

    async def list_assets(
        self,
        ref: Any,
        raw_session_id: str,
        *,
        limit: int = DEFAULT_ASSET_LIMIT,
        cursor: str = "",
        types: tuple[str, ...] = (),
        order: str = "desc",
        counts: bool = False,
    ) -> dict[str, Any]:
        target = self._target_for(ref)
        eff_types = tuple(t for t in types if t in ASSET_TYPES) or ASSET_TYPES
        return await fetch_opencode_session_assets(
            self.client,
            target,
            raw_session_id,
            types=eff_types,
            order=order,
            limit=limit,
            cursor=cursor,
            counts=counts,
        )

    async def fetch_asset_content(self, ref: Any, raw_session_id: str, raw_blob_id: str) -> tuple[bytes, str]:
        target = self._target_for(ref)
        return await fetch_opencode_blob_content(self.client, target, raw_session_id, raw_blob_id)

    async def reply_permission(
        self,
        ref: Any,
        raw_session_id: str,
        raw_perm_id: str,
        *,
        decision: str,
        message: str = "",
    ) -> dict[str, Any]:
        target = self._target_for(ref)
        return await reply_opencode_permission(
            self.client,
            target,
            raw_session_id,
            raw_perm_id,
            decision=decision,
            message=message,
        )

    async def stream_events(
        self,
        ref: Any,
        raw_session_id: str,
        *,
        is_disconnected: Any,
        shutdown_event: asyncio.Event | None = None,
    ) -> AsyncIterator[str]:
        target = self._target_for(ref)
        async for frame in stream_opencode_events(
            self.client,
            target,
            raw_session_id,
            is_disconnected=is_disconnected,
            shutdown_event=shutdown_event,
            event_hub=self.event_hub,
            stream_client=self.stream_client,
        ):
            yield frame

    async def _post_json(
        self,
        url: str,
        payload: dict[str, Any],
        headers: dict[str, str],
        *,
        context: str,
    ) -> httpx.Response:
        try:
            return await self.client.post(url, json=payload, headers=headers, timeout=15.0)
        except (httpx.ConnectError, httpx.TimeoutException, httpx.NetworkError) as exc:
            raise OpenCodeUnavailableError(f"Cannot reach OpenCode server: {type(exc).__name__}") from exc

    async def create_session(
        self,
        ref: Any,
        *,
        title: str,
        directory: str,
        handoff_key: str = "",
    ) -> dict[str, Any]:
        target = self._target_for(ref)
        base = target.upstream_base.rstrip("/")
        headers = target.auth_headers(
            base_headers={"accept": "application/json", "content-type": "application/json"},
        )
        metadata = {"amaryl_handoff_key": handoff_key} if handoff_key else {}
        base_payloads: list[dict[str, Any]] = [
            {"title": title, "location": {"directory": directory}, **({"metadata": metadata} if metadata else {})},
            {"title": title, "directory": directory},
            {"title": title},
        ]
        payloads: list[dict[str, Any]] = list(base_payloads)
        if handoff_key:
            deterministic_id = strategy_destination_session_id(handoff_key)
            payloads = [{"id": deterministic_id, **base_payloads[0]}, *base_payloads]
        resp: httpx.Response | None = None
        for index, payload in enumerate(payloads):
            resp = await self._post_json(f"{base}/api/session", payload, headers, context="session create")
            if resp.status_code in (400, 422) and index < len(payloads) - 1:
                continue
            break
        if resp is None:
            raise OpenCodeUnavailableError("OpenCode session create returned no response.")
        if resp.status_code >= 400:
            _raise_upstream_http(resp, context="session create")
        try:
            body = resp.json() if resp.content else {}
        except ValueError as exc:
            raise OpenCodeUpstreamError("OpenCode session create returned a non-JSON body.") from exc
        data = body.get("data", body) if isinstance(body, dict) else {}
        if not isinstance(data, dict):
            data = {}
        sid = str(data.get("id") or data.get("sessionID") or data.get("session_id") or "")
        if not SESSION_ID_RE.fullmatch(sid):
            raise OpenCodeUpstreamError("OpenCode session create returned an unexpected id.")
        return {"id": sid, "title": title, "directory": directory}

    async def export_session(self, ref: Any, raw_session_id: str) -> dict[str, Any]:
        from .strategy_handles import StrategyNativeError

        sid = validate_session_id(raw_session_id)
        target = self._target_for(ref)
        base = target.upstream_base.rstrip("/")
        headers = target.auth_headers(base_headers={"accept": "application/json"})
        try:
            resp = await self.client.get(
                f"{base}/api/experimental/session/{quote(sid, safe='')}/export",
                headers=headers,
                timeout=15.0,
            )
        except (httpx.ConnectError, httpx.TimeoutException, httpx.NetworkError) as exc:
            raise OpenCodeUnavailableError(f"Cannot reach OpenCode server: {type(exc).__name__}") from exc
        if resp.status_code in (404, 405):
            raise StrategyNativeError("OpenCode native session export is unsupported")
        if resp.status_code >= 400:
            _raise_upstream_http(resp, context="session export")
        try:
            body = resp.json() if resp.content else {}
        except ValueError as exc:
            raise OpenCodeUpstreamError("OpenCode session export returned a non-JSON body.") from exc
        data = body.get("data", body) if isinstance(body, dict) else {}
        if not isinstance(data, dict):
            raise OpenCodeUpstreamError("OpenCode session export returned an unexpected body.")
        return data

    @staticmethod
    def _history_message_text(message: dict[str, Any]) -> str:
        text = str(message.get("text") or "").strip()
        if text:
            return text
        parts = message.get("parts")
        if isinstance(parts, list):
            chunks: list[str] = []
            for part in parts:
                if isinstance(part, dict) and part.get("type") == "text":
                    chunk = str(part.get("text") or "").strip()
                    if chunk:
                        chunks.append(chunk)
            return "\n".join(chunks).strip()
        content = message.get("content")
        if isinstance(content, str):
            return content.strip()
        return ""

    @classmethod
    def _normalize_history_messages(cls, messages: Any) -> list[dict[str, Any]]:
        normalized: list[dict[str, Any]] = []
        for message in messages or []:
            if not isinstance(message, dict):
                continue
            role = str(message.get("role") or "").strip().lower()
            if role not in {"user", "assistant"}:
                continue
            text = cls._history_message_text(message)
            if not text:
                continue
            entry: dict[str, Any] = {
                "role": role,
                "parts": [{"type": "text", "text": text}],
                "text": text,
            }
            raw_id = str(message.get("id") or "").strip()
            if raw_id and PERM_ID_RE.fullmatch(raw_id):
                entry["id"] = raw_id
            normalized.append(entry)
        return normalized

    @staticmethod
    def _strip_parent_linkage(info: dict[str, Any]) -> dict[str, Any]:
        cleaned: dict[str, Any] = {}
        for key, value in info.items():
            normalized = str(key).strip().lower().replace("_", "")
            if normalized in {"parent", "parentid", "parentsessionid", "parentmessageid"}:
                continue
            cleaned[key] = value
        return cleaned

    @classmethod
    def _history_message_signature(cls, message: Any) -> tuple[str, str]:
        if not isinstance(message, dict):
            return ("", "")
        role = message.get("role")
        if not role and isinstance(message.get("info"), dict):
            role = message["info"].get("role")
        return (
            str(role or "").strip().lower(),
            cls._history_message_text(message),
        )

    async def import_history(
        self,
        ref: Any,
        raw_session_id: str,
        messages: list[dict[str, Any]],
        *,
        handoff_key: str = "",
        source_ref: Any = None,
        source_session_id: str = "",
        title: str = "",
        directory: str = "",
    ) -> dict[str, Any]:
        from .strategy_handles import StrategyNativeError

        sid = validate_session_id(raw_session_id)
        target = self._target_for(ref)
        base = target.upstream_base.rstrip("/")
        headers = target.auth_headers(
            base_headers={"accept": "application/json", "content-type": "application/json"},
        )
        export_info: dict[str, Any] = {}
        clean_source = str(source_session_id or "").strip()
        if clean_source:
            export_doc = await self.export_session(source_ref if source_ref is not None else ref, clean_source)
            raw_info = export_doc.get("info")
            raw_exported_messages = export_doc.get("messages")
            if not isinstance(raw_info, dict):
                raise StrategyNativeError("OpenCode native session export returned no session info")
            if not isinstance(raw_exported_messages, list):
                raise StrategyNativeError("OpenCode native session export returned no messages")
            export_info = raw_info
            raw_messages = raw_exported_messages
        else:
            if not isinstance(messages, list):
                raise StrategyNativeError("OpenCode native session import requires a message list")
            raw_messages = messages
        if not raw_messages:
            return {"ok": True, "session_id": sid, "imported": 0, "skipped": 0}
        dest_title = str(title or export_info.get("title") or "").strip() or "Strategy session"
        ref_directory = str(getattr(ref, "workspace_dir", "") or "").strip()
        dest_dir = str(
            directory
            or ref_directory
            or export_info.get("directory")
            or export_info.get("cwd")
            or ""
        ).strip()
        if not dest_dir:
            raise StrategyNativeError("OpenCode native session import requires a destination directory")
        info = self._strip_parent_linkage(dict(export_info))
        info["id"] = sid
        info["title"] = dest_title
        payload: dict[str, Any] = {
            "info": info,
            "messages": raw_messages,
            "location": {"directory": dest_dir},
        }
        resp = await self._post_json(
            f"{base}/api/experimental/session/import",
            payload,
            headers,
            context="history import",
        )
        if resp.status_code in (404, 405):
            raise StrategyNativeError("OpenCode native session import is unsupported; refusing synthetic fallback")
        if resp.status_code == 409:
            try:
                existing_doc = await self.export_session(ref, sid)
            except (StrategyNativeError, OpenCodeUpstreamError, OpenCodeUnavailableError) as exc:
                raise StrategyNativeError(
                    "OpenCode session import conflict could not be verified"
                ) from exc
            existing_messages = existing_doc.get("messages")
            if not isinstance(existing_messages, list) or not existing_messages:
                raise StrategyNativeError("OpenCode session import conflict destination history is empty")
            expected_signatures = [self._history_message_signature(m) for m in raw_messages]
            actual_signatures = [self._history_message_signature(m) for m in existing_messages]
            if actual_signatures != expected_signatures:
                raise StrategyNativeError(
                    "OpenCode session import conflict destination history does not match source"
                )
            return {
                "ok": True,
                "session_id": sid,
                "imported": len(raw_messages),
                "skipped": 0,
            }
        if resp.status_code >= 400:
            _raise_upstream_http(resp, context="history import")
        try:
            body = resp.json() if resp.content else {}
        except ValueError:
            body = {}
        data = body.get("data", body) if isinstance(body, dict) else {}
        if not isinstance(data, dict):
            data = {}
        raw_imported = data.get("imported")
        raw_skipped = data.get("skipped")
        imported_count = (
            int(raw_imported)
            if isinstance(raw_imported, (int, float)) and not isinstance(raw_imported, bool)
            else len(raw_messages)
        )
        skipped_count = (
            int(raw_skipped)
            if isinstance(raw_skipped, (int, float)) and not isinstance(raw_skipped, bool)
            else 0
        )
        result_sid = str(data.get("session_id") or data.get("sessionID") or data.get("id") or sid).strip()
        if not SESSION_ID_RE.fullmatch(result_sid):
            result_sid = sid
        return {
            "ok": True,
            "session_id": result_sid,
            "imported": imported_count,
            "skipped": skipped_count,
        }

class DemoOpenCodeStore:
    """In-memory interactive demo store for OpenCode native pane & Playwright smoke."""

    def __init__(self) -> None:
        now = stamp_now()
        self.sessions: dict[str, dict[str, Any]] = {
            "ses_demo_a": {
                "session_id": "ses_demo_a",
                "server": "local",
                "title": "session-a · OpenCode lead",
                "cwd": "/tmp/demo-repo",
                "agent": "lead-demo",
                "state": "idle",
                "model": "example-provider/opus-4",
                "cost": 0.0842,
                "tokens": {
                    "used": 18420,
                    "input": 12000,
                    "output": 1820,
                    "reasoning": 600,
                    "cache": {"read": 4000, "write": 0},
                    "size": 200000,
                },
                "updated_at": now,
                "has_more": False,
                "cursor": None,
                "permissions": [],
                "messages": [
                    {
                        "id": "msg_demo_u1",
                        "role": "user",
                        "text": "Audit the retry loop and verify tests pass cleanly.",
                        "reasoning": "",
                        "tool_calls": [],
                        "tools": [],
                        "created_at": now,
                        "at": now,
                    },
                    {
                        "id": "msg_demo_a1",
                        "role": "assistant",
                        "text": "Verified the retry loop and ran the focused test suite.\n\n- Kept transient backoff capped at **2s** with an **8s** budget.\n- Confirmed all retry edge-case assertions pass.",
                        "reasoning": "Inspecting src/retry.ts and tests/retry.test.ts for backoff caps.",
                        "tool_calls": [
                            {
                                "id": "tc_demo_1",
                                "name": "read",
                                "title": "Read src/retry.ts",
                                "kind": "read",
                                "status": "completed",
                                "input": '{"filePath":"src/retry.ts"}',
                                "output": "Read 64 lines from src/retry.ts",
                                "summary": "Read 64 lines from src/retry.ts",
                                "duration_ms": 120,
                                "diffs": [],
                            },
                            {
                                "id": "tc_demo_2",
                                "name": "bash",
                                "title": "npm test -- retry.test.ts",
                                "kind": "execute",
                                "status": "completed",
                                "input": '{"command":"npm test -- retry.test.ts"}',
                                "output": "3 passed (3 total)",
                                "summary": "3 passed (3 total)",
                                "duration_ms": 480,
                                "diffs": [],
                            },
                            {
                                "id": "tc_demo_3",
                                "name": "edit",
                                "title": "Edit src/retry.ts",
                                "kind": "edit",
                                "status": "completed",
                                "input": '{"filePath":"src/retry.ts"}',
                                "output": "Applied 1 edit",
                                "summary": "Applied 1 edit",
                                "duration_ms": 90,
                                "diffs": [
                                    {
                                        "path": "src/retry.ts",
                                        "oldText": "const MAX_DELAY_MS = 5000",
                                        "newText": "const MAX_DELAY_MS = 2000",
                                    }
                                ],
                            },
                        ],
                        "tools": [],
                        "model": "example-provider/opus-4",
                        "cost": 0.0842,
                        "created_at": now,
                        "at": now,
                    },
                ],
            },
            "ses_demo_b": {
                "session_id": "ses_demo_b",
                "server": "local",
                "title": "session-c · OpenCode lead",
                "cwd": "/tmp/demo-repo-c",
                "agent": "lead-c",
                "state": "working",
                "model": "example-provider/sonnet-4",
                "cost": 0.031,
                "tokens": {
                    "used": 9100,
                    "input": 6400,
                    "output": 900,
                    "reasoning": 300,
                    "cache": {"read": 1500, "write": 0},
                    "size": 200000,
                },
                "updated_at": now,
                "has_more": False,
                "cursor": None,
                "permissions": [],
                "messages": [
                    {
                        "id": "msg_demo_b_u1",
                        "role": "user",
                        "text": "Run the canary verification check.",
                        "reasoning": "",
                        "tool_calls": [],
                        "tools": [],
                        "created_at": now,
                        "at": now,
                    },
                    {
                        "id": "msg_demo_b_a1",
                        "role": "assistant",
                        "text": "Running canary verification checks now.",
                        "reasoning": "",
                        "tool_calls": [
                            {
                                "id": "tc_demo_b1",
                                "name": "bash",
                                "title": "pytest tests/test_canary.py -q",
                                "kind": "execute",
                                "status": "in_progress",
                                "input": '{"command":"pytest tests/test_canary.py -q"}',
                                "output": "",
                                "summary": "",
                                "diffs": [],
                            }
                        ],
                        "tools": [],
                        "model": "example-provider/sonnet-4",
                        "created_at": now,
                        "at": now,
                    },
                ],
            },
            "ses_demo_w1": {
                "session_id": "ses_demo_w1",
                "server": "local",
                "title": "Atlas retry budget",
                "cwd": "/tmp/demo-wt-104",
                "agent": "worker",
                "state": "working",
                "model": "example-provider/sonnet-4",
                "cost": 0.025,
                "tokens": {
                    "used": 6200,
                    "input": 4100,
                    "output": 600,
                    "reasoning": 200,
                    "cache": {"read": 1300, "write": 0},
                    "size": 200000,
                },
                "updated_at": now,
                "has_more": False,
                "cursor": None,
                "permissions": [
                    {
                        "id": "perm_demo_w1",
                        "session_id": "ses_demo_w1",
                        "action": "bash",
                        "resources": ["git status --short && pytest -q"],
                        "message": "Run focused test verification in worktree",
                        "save": ["bash:git status *"],
                        "metadata": {},
                    }
                ],
                "messages": [
                    {
                        "id": "msg_demo_w_u1",
                        "role": "user",
                        "text": "Implement bounded retry budget for worker demo-104.",
                        "reasoning": "",
                        "tool_calls": [],
                        "tools": [],
                        "created_at": now,
                        "at": now,
                    },
                    {
                        "id": "msg_demo_w_a1",
                        "role": "assistant",
                        "text": "Patch applied cleanly; requesting permission to run the test suite.",
                        "reasoning": "",
                        "tool_calls": [],
                        "tools": [],
                        "model": "example-provider/sonnet-4",
                        "created_at": now,
                        "at": now,
                    },
                ],
            },
        }
        # Mirror tool_calls into tools for callers expecting either key
        for s in self.sessions.values():
            for m in s["messages"]:
                m["tools"] = list(m.get("tool_calls") or [])
        self._subs: dict[str, set[asyncio.Queue[tuple[str, dict[str, Any]] | None]]] = {}
        self._tasks: set[asyncio.Task[None]] = set()

    def _ensure_session(self, session_id: str, server_key: str) -> dict[str, Any]:
        sid = validate_session_id(session_id)
        if sid not in self.sessions:
            now = stamp_now()
            self.sessions[sid] = {
                "session_id": sid,
                "server": server_key or "local",
                "title": sid,
                "cwd": "/tmp",
                "agent": "lead",
                "state": "idle",
                "model": "example-provider/opus-4",
                "cost": 0.0,
                "tokens": {"used": 0, "input": 0, "output": 0, "reasoning": 0, "cache": {"read": 0, "write": 0}, "size": 200000},
                "updated_at": now,
                "has_more": False,
                "cursor": None,
                "permissions": [],
                "messages": [],
            }
        return self.sessions[sid]

    def snapshot(self, session_id: str, server_key: str = "local") -> dict[str, Any]:
        sess = self._ensure_session(session_id, server_key)
        copy = json.loads(json.dumps(sess))
        copy["server"] = server_key or copy.get("server") or "local"
        return copy

    def subscribe(self, session_id: str) -> asyncio.Queue[tuple[str, dict[str, Any]] | None]:
        q: asyncio.Queue[tuple[str, dict[str, Any]] | None] = asyncio.Queue(maxsize=64)
        self._subs.setdefault(session_id, set()).add(q)
        return q

    def unsubscribe(self, session_id: str, q: asyncio.Queue[tuple[str, dict[str, Any]] | None]) -> None:
        bucket = self._subs.get(session_id)
        if bucket:
            bucket.discard(q)
            if not bucket:
                self._subs.pop(session_id, None)

    def _broadcast(self, session_id: str, event: str, payload: dict[str, Any]) -> None:
        for q in list(self._subs.get(session_id) or ()):
            try:
                q.put_nowait((event, payload))
            except asyncio.QueueFull:
                try:
                    q.get_nowait()
                    q.put_nowait((event, payload))
                except (asyncio.QueueEmpty, asyncio.QueueFull):
                    pass

    def notify_shutdown(self) -> None:
        for bucket in list(self._subs.values()):
            for q in list(bucket):
                try:
                    q.put_nowait(None)
                except asyncio.QueueFull:
                    pass
        for t in list(self._tasks):
            if not t.done():
                t.cancel()

    async def send_prompt(self, session_id: str, server_key: str, text: str) -> dict[str, Any]:
        clean = (text or "").strip()
        if not clean:
            raise OpenCodeBadRequestError("Prompt text is required.")
        sess = self._ensure_session(session_id, server_key)
        now = stamp_now()
        umsg = {
            "id": f"msg_{secrets.token_hex(4)}",
            "role": "user",
            "text": clean,
            "reasoning": "",
            "tool_calls": [],
            "tools": [],
            "created_at": now,
            "at": now,
        }
        sess["messages"].append(umsg)
        sess["state"] = "working"
        sess["updated_at"] = now
        self._broadcast(session_id, "user_message", {"message": umsg, "state": "working", "at": now})

        async def _reply() -> None:
            try:
                await asyncio.sleep(0.08)
                amid = f"msg_{secrets.token_hex(4)}"
                reply_at = stamp_now()
                tool = {
                    "id": f"tc_{secrets.token_hex(3)}",
                    "name": "read",
                    "title": "Read session workspace",
                    "kind": "read",
                    "status": "completed",
                    "input": '{"filePath":"README.md"}',
                    "output": "Inspected workspace context",
                    "summary": "Inspected workspace context",
                    "diffs": [],
                }
                reply_txt = f"Native OpenCode reply to `{clean[:120]}`."
                amsg = {
                    "id": amid,
                    "role": "assistant",
                    "text": reply_txt,
                    "reasoning": "Reviewing session state over zero-iframe stream.",
                    "tool_calls": [tool],
                    "tools": [tool],
                    "model": sess["model"],
                    "created_at": reply_at,
                    "at": reply_at,
                }
                sess["messages"].append(amsg)
                self._broadcast(session_id, "thought_delta", {"message_id": amid, "text": amsg["reasoning"], "at": reply_at})
                self._broadcast(session_id, "tool_call", {"message_id": amid, "tool": tool, "at": reply_at})
                self._broadcast(session_id, "text_delta", {"message_id": amid, "text": reply_txt, "at": reply_at})
                sess["state"] = "idle"
                sess["updated_at"] = stamp_now()
                self._broadcast(session_id, "state_update", {"state": "idle", "error": "", "at": sess["updated_at"]})
            except asyncio.CancelledError:
                return

        task = asyncio.create_task(_reply())
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return {"ok": True, "session_id": session_id, "server": server_key, "message": umsg, "state": "working"}

    async def abort(self, session_id: str, server_key: str) -> dict[str, Any]:
        sess = self._ensure_session(session_id, server_key)
        sess["state"] = "idle"
        sess["updated_at"] = stamp_now()
        self._broadcast(session_id, "state_update", {"state": "idle", "error": "", "at": sess["updated_at"]})
        return {"ok": True, "session_id": session_id, "server": server_key, "state": "idle"}

    async def reply_permission(self, session_id: str, server_key: str, perm_id: str, decision: str) -> dict[str, Any]:
        clean_decision = (decision or "").strip().lower()
        if clean_decision not in ALLOWED_PERMISSION_DECISIONS:
            raise OpenCodeBadRequestError("decision must be 'once', 'always', or 'reject'.")
        sess = self._ensure_session(session_id, server_key)
        perms = sess.get("permissions") or []
        remaining = [p for p in perms if str(p.get("id")) != perm_id]
        if len(remaining) == len(perms):
            raise OpenCodeNotFoundError(f"Unknown permission id: {perm_id}")
        sess["permissions"] = remaining
        now = stamp_now()
        sess["updated_at"] = now
        self._broadcast(session_id, "permission_replied", {"request_id": perm_id, "reply": clean_decision, "at": now})
        return {"ok": True, "session_id": session_id, "server": server_key, "perm_id": perm_id, "decision": clean_decision}

    async def stream_events(
        self,
        session_id: str,
        server_key: str,
        *,
        is_disconnected: Any,
        shutdown_event: asyncio.Event | None = None,
    ) -> AsyncIterator[str]:
        sid = validate_session_id(session_id)
        if shutdown_event is not None and shutdown_event.is_set():
            return
        sub = self.subscribe(sid)
        try:
            yield _sse_frame("snapshot", self.snapshot(sid, server_key))
            while not (shutdown_event is not None and shutdown_event.is_set()):
                if await is_disconnected():
                    break
                try:
                    shut, item = await await_or_shutdown(sub.get(), shutdown_event, timeout=SSE_HEARTBEAT_SECONDS)
                    if shut or item is None:
                        break
                    ev, payload = item
                    yield _sse_frame(ev, payload)
                except asyncio.TimeoutError:
                    if shutdown_event is not None and shutdown_event.is_set():
                        break
                    yield _sse_frame("heartbeat", {"at": stamp_now()})
        except asyncio.CancelledError:
            return
        finally:
            self.unsubscribe(sid, sub)
