"""Read-only Strategy destination projections.

Pure normalization and sanitization helpers plus bounded, allowlisted helper
invocation. There are no writes, no caching of live owners/status/gates, and
arbitrary helper keys are never forwarded.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping
from urllib.parse import quote, urlsplit

from ..backend import validate_bead_id

ALLOWED_SUBCOMMANDS = frozenset(
    {"voices", "list", "resume", "participants", "catchup", "obligations", "collaborator"}
)
DEFAULT_TIMEOUT_SECONDS = 20.0
ROLE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
SAFE_REASON_RE = re.compile(r"^[a-z0-9_]{1,64}$")
COLLABORATOR_CAPABILITIES = frozenset(
    {"board-only", "open original", "attach existing", "continue in Amaryl", "unavailable"}
)
NATIVE_HANDOFF_INSTRUCTIONS = (
    "Read-only here. Continue this strategy conversation in your native Desktop app "
    "through the Beads strategy forum; Amaryl does not host a live strategy chat for "
    "this harness (managed hosting is CONDITIONAL)."
)
UNAVAILABLE_HANDOFF_INSTRUCTIONS = (
    "Collaborator capability is unavailable because the strategy helper did not return "
    "a collaborator projection."
)

SESSION_RE = re.compile(r"\bses_[A-Za-z0-9_-]+", re.IGNORECASE)
RAW_REF_TOKEN_RE = re.compile(
    r"\b(?:root_ref|session_id|owner_session|binding_ref|binding_locator|raw_ref|transcript_path|home_path)\b",
    re.IGNORECASE,
)
RAW_REF_TEXT_RE = re.compile(
    r"\b(?:root_ref|session_id|owner_session|binding_ref|binding_locator|locator|raw_ref|transcript_path|home_path)\b"
    r"\s*[:=]\s*[^\s,;\"']+",
    re.IGNORECASE,
)
FILE_URI_RE = re.compile(r"\bfile://[^\s\"'<>)]*", re.IGNORECASE)
TILDE_PATH_RE = re.compile(r"(?<![A-Za-z0-9_:/])~/?[A-Za-z0-9._-]+(?:/[^\s\"'<>)]*)?")
ABS_PATH_RE = re.compile(r"(?<![A-Za-z0-9_:/.])/(?:[A-Za-z0-9._-]+/){1,}[A-Za-z0-9._-]*")
SENSITIVE_KEY_SOURCE = (
    r"(?:api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|"
    r"refresh[_-]?token|access[_-]?token|id[_-]?token|session_id|session|"
    r"binding|locator|root_ref|owner_session|authorization|cookie|password|"
    r"passwd|credential|secret|token|auth|ref)"
)
QUOTED_KEY_QUOTED_VALUE_RE = re.compile(
    r"""(["'])(""" + SENSITIVE_KEY_SOURCE + r""")\1(\s*[:=]\s*)((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))""",
    re.IGNORECASE,
)
QUOTED_KEY_BARE_VALUE_RE = re.compile(
    r"""(["'])(""" + SENSITIVE_KEY_SOURCE + r""")\1(\s*[:=]\s*)(?!["']|\[redacted)([^\s,;"'}\]]+)""",
    re.IGNORECASE,
)
BARE_KEY_QUOTED_VALUE_RE = re.compile(
    r"""\b(""" + SENSITIVE_KEY_SOURCE + r""")(\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')""",
    re.IGNORECASE,
)
BARE_KEY_BARE_VALUE_RE = re.compile(
    r"""\b(""" + SENSITIVE_KEY_SOURCE + r""")(\s*[:=]\s*)(?!["']|\[redacted)([^\s,;"'}\]]+)""",
    re.IGNORECASE,
)
LOCATOR_RE = re.compile(r"\b(?:op|vault|secret|keychain):\/\/[^\s,;)\"']+", re.IGNORECASE)
URL_CREDENTIAL_RE = re.compile(r"\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@", re.IGNORECASE)
AUTH_SCHEME_RE = re.compile(r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+", re.IGNORECASE)
GH_TOKEN_RE = re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}\b", re.IGNORECASE)
SK_TOKEN_RE = re.compile(r"\bsk-[A-Za-z0-9_-]{8,}\b", re.IGNORECASE)
AWS_TOKEN_RE = re.compile(r"\bAKIA[0-9A-Z]{12,}\b")
SLACK_TOKEN_RE = re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{8,}\b", re.IGNORECASE)
KNOWN_ROOT_PATH_RE = re.compile(r"(^|[\s(])(?:\/(?:home|Users|content|private|var|root)\/)[^\s)]+")
WINDOWS_USER_PATH_RE = re.compile(r"\b[a-z]:\\users\\[^\s)]+", re.IGNORECASE)
STRATEGY_BINDING_LINE_RE = re.compile(r"^\s*STRATEGY_BINDING\b")
STRATEGY_BINDING_TOKEN_RE = re.compile(r"\bSTRATEGY_BINDING\b", re.IGNORECASE)
MD_LINK_RE = re.compile(r"!?\[([^\]]*)\]\(([^)]*)\)")
HTML_TAG_RE = re.compile(r"<[^>]+>")
HEADING_RE = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
XD_ID_RE = re.compile(r"\bXD-(\d{1,6})\b", re.IGNORECASE)
ANCHOR_OVERRIDE_RE = re.compile(r"\{#([A-Za-z0-9_-]+)\}")
TABLE_SEP_RE = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$")
META_LINE_RE = re.compile(r"^[\s*_`]*([A-Za-z][A-Za-z0-9 _/-]*?)[\s*_`]*:\s*(.*)$")
BULLET_PREFIX_RE = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+(.*)$")
VERSION_HINT_RE = re.compile(
    r"(?:@|\bpinned(?:\s+(?:source\s+)?version)?\s*[:=]?)\s*[`*_]*([A-Za-z0-9][A-Za-z0-9._-]*)[`*_]*",
    re.IGNORECASE,
)
TRAILING_VERSION_RE = re.compile(
    r"\s*(?:@|\bpinned(?:\s+(?:source\s+)?version)?\s*[:=]?)\s*[`*_]*[A-Za-z0-9][A-Za-z0-9._-]*[`*_]*\s*$",
    re.IGNORECASE,
)

BINDING_KEYS = (
    "slot",
    "revision",
    "state",
    "alias",
    "role",
    "agent",
    "harness",
    "host",
    "app",
    "profile",
    "scope",
    "is_fork",
    "at",
    "stale",
)
MEMBERSHIP_VALUES = frozenset({"joined", "paused", "left"})
PARTICIPANT_STATES = frozenset({"live", "bound", "unbound", "ambiguous", "stale", "unknown", "unavailable"})
POSITIONS = frozenset({"agree", "amend", "object", "uncertain"})
PROVENANCE_VALUES = frozenset({"direct", "relayed", "legacy", "unknown"})
DISPOSITIONS = {
    "adopted": "adopted",
    "adapted": "adapted",
    "rejected": "rejected",
    "not applicable": "not applicable",
    "not_applicable": "not applicable",
    "not-applicable": "not applicable",
    "n/a": "not applicable",
    "na": "not applicable",
}
INDEX_STATUSES = frozenset({"accepted", "superseded", "proposal"})
BEAD_REFERENCE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
RELATED_RELATIONS = frozenset({"relates-to", "related", "related-to", "relates"})
STRATEGY_RECORD_LABELS = frozenset({"strategy-home", "strategy-topic"})


class HelperFailure(Exception):
    """Tolerant helper failure carrying a safe reason code."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def observed_at() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def unavailable(reason: str) -> dict[str, Any]:
    return {"available": False, "reason": reason, "observed_at": observed_at()}


# ---------------------------------------------------------------------------
# Sanitization
# ---------------------------------------------------------------------------


def _strip_binding_blocks(text: str) -> str:
    lines = text.splitlines()
    out: list[str] = []
    skipping = False
    for line in lines:
        if STRATEGY_BINDING_LINE_RE.match(line):
            skipping = True
            continue
        if skipping:
            if not line.strip():
                skipping = False
            continue
        out.append(line)
    return "\n".join(out)


def _redact_quoted_key_quoted_value(match: re.Match[str]) -> str:
    quote, key, sep, value = match.group(1), match.group(2), match.group(3), match.group(4)
    value_quote = "'" if value.startswith("'") else '"'
    return f"{quote}{key}{quote}{sep}{value_quote}[redacted]{value_quote}"


def _redact_bare_key_quoted_value(match: re.Match[str]) -> str:
    key, sep, value = match.group(1), match.group(2), match.group(3)
    value_quote = "'" if value.startswith("'") else '"'
    return f"{key}{sep}{value_quote}[redacted]{value_quote}"


def _redact_sensitive_text_once(text: str) -> str:
    out = _strip_binding_blocks(text)
    out = FILE_URI_RE.sub("[redacted-path]", out)
    out = LOCATOR_RE.sub("[redacted-locator]", out)
    out = URL_CREDENTIAL_RE.sub(r"\1[redacted]@", out)
    out = AUTH_SCHEME_RE.sub(lambda m: f"{m.group(1)} [redacted]", out)
    out = QUOTED_KEY_QUOTED_VALUE_RE.sub(_redact_quoted_key_quoted_value, out)
    out = QUOTED_KEY_BARE_VALUE_RE.sub(
        lambda m: f"{m.group(1)}{m.group(2)}{m.group(1)}{m.group(3)}[redacted]",
        out,
    )
    out = BARE_KEY_QUOTED_VALUE_RE.sub(_redact_bare_key_quoted_value, out)
    out = BARE_KEY_BARE_VALUE_RE.sub(lambda m: f"{m.group(1)}{m.group(2)}[redacted]", out)
    out = GH_TOKEN_RE.sub("[redacted-token]", out)
    out = SK_TOKEN_RE.sub("[redacted-token]", out)
    out = AWS_TOKEN_RE.sub("[redacted-token]", out)
    out = SLACK_TOKEN_RE.sub("[redacted-token]", out)
    out = KNOWN_ROOT_PATH_RE.sub(r"\1[redacted-path]", out)
    out = WINDOWS_USER_PATH_RE.sub("[redacted-path]", out)
    out = TILDE_PATH_RE.sub("[redacted-path]", out)
    out = ABS_PATH_RE.sub("[redacted-path]", out)
    out = SESSION_RE.sub("[redacted-session]", out)
    out = RAW_REF_TEXT_RE.sub("[redacted]", out)
    out = RAW_REF_TOKEN_RE.sub("[redacted]", out)
    out = STRATEGY_BINDING_TOKEN_RE.sub("[redacted]", out)
    return out


def sanitize_text(value: Any) -> str:
    """Redact session ids, raw refs, locators, credentials and paths from text."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    if not isinstance(value, str):
        return ""
    text = value.replace("\x00", "")
    for _ in range(3):
        next_text = _redact_sensitive_text_once(text)
        if next_text == text:
            break
        text = next_text
    return text.strip()


def _text(value: Any) -> str:
    return sanitize_text(value)


def _opt_text(value: Any) -> str | None:
    text = sanitize_text(value)
    return text or None


def _int_or_none(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, str):
        raw = value.strip()
        if re.fullmatch(r"-?\d+", raw):
            return int(raw)
    return None


def _bool_or_none(value: Any) -> bool | None:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return bool(value)
    if isinstance(value, str):
        raw = value.strip().lower()
        if raw in {"true", "1", "yes", "y", "on"}:
            return True
        if raw in {"false", "0", "no", "n", "off"}:
            return False
    return None


def _bool(value: Any, default: bool = False) -> bool:
    parsed = _bool_or_none(value)
    return default if parsed is None else parsed


def _string_list(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        text = sanitize_text(value)
        return [text] if text else []
    if isinstance(value, (list, tuple)):
        out: list[str] = []
        for item in value:
            if isinstance(item, (str, int, float)) and not isinstance(item, bool):
                text = sanitize_text(item)
                if text:
                    out.append(text)
        return out
    return []


def safe_http_url(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    raw = value.strip()
    if not raw or any(ch.isspace() for ch in raw):
        return None
    try:
        parts = urlsplit(raw)
    except ValueError:
        return None
    if parts.scheme.lower() not in {"http", "https"} or not parts.netloc:
        return None
    clean = sanitize_text(raw)
    try:
        clean_parts = urlsplit(clean)
    except ValueError:
        return None
    if clean_parts.scheme.lower() not in {"http", "https"} or not clean_parts.netloc:
        return None
    return clean


def _plain_reference(value: Any) -> str:
    if not isinstance(value, str):
        return sanitize_text(value)
    return sanitize_text(value)


def _sanitize_markdown_links(value: Any) -> str:
    if not isinstance(value, str):
        return sanitize_text(value)
    text = HTML_TAG_RE.sub(" ", value)

    def repl(match: re.Match[str]) -> str:
        label = sanitize_text(match.group(1))
        target = match.group(2).strip()
        if not target:
            return label
        href = safe_http_url(target)
        if href:
            return f"{label} ({href})" if label and label != href else href
        plain = sanitize_text(target)
        if plain in {"", "[redacted-path]"}:
            return label
        if label and label != plain:
            return f"{label} ({plain})"
        return plain or label

    text = MD_LINK_RE.sub(repl, text)
    return sanitize_text(text)


# ---------------------------------------------------------------------------
# Helper invocation
# ---------------------------------------------------------------------------


def _safe_issue_id(raw: Any) -> str:
    return validate_bead_id(str(raw or ""))


def _safe_role_id(raw: Any) -> str:
    value = str(raw or "").strip().lower()
    if not value or len(value) > 64 or not ROLE_ID_RE.fullmatch(value):
        raise ValueError("invalid collaborator role")
    return value


def _validated_checkpoint(value: Any) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError("since_revision must be a non-negative integer")
    return value


def _safe_reason_code(raw: Any, default: str = "helper_failed") -> str:
    value = str(raw or "").strip().lower()
    if SAFE_REASON_RE.fullmatch(value):
        return value
    return default


def build_helper_argv(
    cfg: Any,
    subcommand: str,
    *args: str,
    since_revision: int | None = None,
) -> list[str]:
    """Build an allowlisted helper argv; mutating commands are rejected."""
    base = list(getattr(cfg, "strategy_helper_cmd", None) or [])
    if not base:
        raise ValueError("strategy helper is not configured")
    if subcommand not in ALLOWED_SUBCOMMANDS:
        raise ValueError(f"unsupported strategy helper subcommand: {subcommand!r}")
    argv = base + [subcommand]
    if subcommand in {"voices", "list"}:
        if args:
            raise ValueError(f"{subcommand} takes no positional arguments")
        if since_revision is not None:
            raise ValueError(f"since_revision is not supported for {subcommand}")
        argv.append("--json")
        return argv
    if subcommand == "resume":
        if len(args) != 1:
            raise ValueError("resume requires exactly one record id")
        checkpoint = _validated_checkpoint(since_revision)
        argv.extend([_safe_issue_id(args[0]), "--json"])
        if checkpoint is not None:
            argv.extend(["--since-revision", str(checkpoint)])
        return argv
    if subcommand == "participants":
        if len(args) != 1:
            raise ValueError("participants requires exactly one topic id")
        if since_revision is not None:
            raise ValueError("since_revision is not supported for participants")
        argv.extend([_safe_issue_id(args[0]), "--json"])
        return argv
    if subcommand == "catchup":
        if len(args) != 1:
            raise ValueError("catchup requires exactly one topic id")
        checkpoint = _validated_checkpoint(since_revision)
        argv.append(_safe_issue_id(args[0]))
        if checkpoint is not None:
            argv.extend(["--checkpoint", str(checkpoint)])
        argv.append("--json")
        return argv
    if subcommand == "obligations":
        if len(args) > 1:
            raise ValueError("obligations accepts at most one topic id")
        if since_revision is not None:
            raise ValueError("since_revision is not supported for obligations")
        if args:
            argv.append(_safe_issue_id(args[0]))
        argv.append("--json")
        return argv
    if subcommand == "collaborator":
        if len(args) > 1:
            raise ValueError("collaborator accepts at most one role")
        if since_revision is not None:
            raise ValueError("since_revision is not supported for collaborator")
        if args:
            argv.append(_safe_role_id(args[0]))
        argv.append("--json")
        return argv
    raise ValueError(f"unsupported strategy helper subcommand: {subcommand!r}")


def _helper_timeout(cfg: Any) -> float:
    raw = getattr(cfg, "strategy_timeout_seconds", DEFAULT_TIMEOUT_SECONDS)
    try:
        value = float(raw)
    except (TypeError, ValueError):
        value = DEFAULT_TIMEOUT_SECONDS
    return max(0.1, min(120.0, value))


async def _run_helper(
    cfg: Any,
    subcommand: str,
    *args: str,
    since_revision: int | None = None,
) -> Any:
    if not getattr(cfg, "strategy_helper_cmd", None):
        raise HelperFailure("helper_unconfigured")
    try:
        argv = build_helper_argv(cfg, subcommand, *args, since_revision=since_revision)
    except ValueError as exc:
        reason = "helper_unconfigured" if "not configured" in str(exc) else "invalid_helper_arguments"
        raise HelperFailure(reason) from exc
    timeout = _helper_timeout(cfg)

    def run() -> Any:
        try:
            proc = subprocess.run(
                argv,
                capture_output=True,
                text=True,
                timeout=timeout,
                check=False,
            )
        except FileNotFoundError as exc:
            raise HelperFailure("helper_not_found") from exc
        except subprocess.TimeoutExpired as exc:
            raise HelperFailure("helper_timeout") from exc
        except OSError as exc:
            raise HelperFailure("helper_failed") from exc
        if proc.returncode != 0:
            raise HelperFailure("helper_failed")
        raw = (proc.stdout or "").strip()
        if not raw:
            raise HelperFailure("invalid_json")
        try:
            return json.loads(raw)
        except ValueError as exc:
            raise HelperFailure("invalid_json") from exc

    return await asyncio.to_thread(run)


# ---------------------------------------------------------------------------
# Generic normalization helpers
# ---------------------------------------------------------------------------


_MISSING = object()


def _ci_get(raw: Any, *keys: str, default: Any = None) -> Any:
    """Case-insensitive record lookup: exact key first, then upper/lower/folded."""
    if not isinstance(raw, dict):
        return default
    for key in keys:
        if key in raw:
            return raw[key]
    for key in keys:
        upper = key.upper()
        if upper in raw:
            return raw[upper]
        lower = key.lower()
        if lower in raw:
            return raw[lower]
    folded = {
        str(candidate).casefold(): value
        for candidate, value in raw.items()
        if isinstance(candidate, str)
    }
    for key in keys:
        target = key.casefold()
        if target in folded:
            return folded[target]
    return default


def _ci_has(raw: Any, *keys: str) -> bool:
    return _ci_get(raw, *keys, default=_MISSING) is not _MISSING


def _as_list(value: Any) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, list):
        return list(value)
    return [value]


def _as_entry_list(value: Any, key_field: str = "role") -> list[Any]:
    if isinstance(value, list):
        return list(value)
    if isinstance(value, dict):
        if any(
            k in value
            for k in (
                "role",
                "display",
                "display_name",
                "bound",
                "binding",
                "agent",
                "slot",
                "id",
                "home_id",
                "issue_id",
                "title",
            )
        ):
            return [value]
        out: list[Any] = []
        for key, item in value.items():
            if isinstance(item, dict):
                entry = dict(item)
                entry.setdefault(key_field, str(key))
                out.append(entry)
            elif isinstance(item, str):
                out.append({key_field: str(key), "display": item})
        return out
    return []


def _extract_entries(data: Any, keys: tuple[str, ...], key_field: str = "role") -> list[Any]:
    if isinstance(data, list):
        return list(data)
    if not isinstance(data, dict):
        return []
    for key in keys:
        if key in data and data[key] is not None:
            return _as_entry_list(data[key], key_field=key_field)
    for nested in ("data", "result", "payload", "resume"):
        if isinstance(data.get(nested), (dict, list)):
            found = _extract_entries(data[nested], keys, key_field=key_field)
            if found:
                return found
    return []


def _sections(data: Any) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if isinstance(data, dict):
        out.append(data)
        for key in ("home", "issue", "record", "discussion", "resume", "target", "data", "result", "payload"):
            nested = _ci_get(data, key)
            if isinstance(nested, dict):
                out.append(nested)
    return out


def _pick(sections: list[dict[str, Any]], *keys: str) -> Any:
    for section in sections:
        for key in keys:
            value = _ci_get(section, key, default=_MISSING)
            if value is not _MISSING and value is not None:
                return value
    return None


def _merge_dicts(base: dict[str, Any], incoming: dict[str, Any]) -> dict[str, Any]:
    merged = dict(base)
    for key, value in incoming.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = _merge_dicts(merged[key], value)
        elif value is None or value == "" or value == []:
            continue
        else:
            merged[key] = value
    return merged


def _merge_participant_entries(*groups: list[Any]) -> list[Any]:
    merged: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    anon = 0
    for group in groups:
        for raw in group:
            if isinstance(raw, str):
                raw = {"role": raw}
            if not isinstance(raw, dict):
                continue
            role = _text(_ci_get(raw, "role") or _ci_get(raw, "name") or _ci_get(raw, "id"))
            if role:
                key = role
            else:
                anon += 1
                key = f"__anon_{anon}"
            if key not in merged:
                merged[key] = dict(raw)
                order.append(key)
            else:
                merged[key] = _merge_dicts(merged[key], raw)
    return [merged[key] for key in order]


def _normalize_position(value: Any) -> str:
    if value is None:
        return "unknown"
    raw = str(value).strip().lower()
    return raw if raw in POSITIONS else "unknown"


def _normalize_take(value: Any) -> str:
    if value is None:
        return "unknown"
    raw = str(value).strip().lower().replace("-", "_").replace(" ", "_")
    if raw in {"first", "first_pass", "firstpass", "first_take"}:
        return "first"
    if raw in {"followup", "follow_up", "followup_pass", "follow_up_pass", "follow_up_take"}:
        return "followup"
    return "unknown"


def _normalize_provenance(value: Any, relayed_from: Any = None, *, legacy: bool = False) -> str:
    if _text(relayed_from):
        return "relayed"
    if value is not None:
        raw = str(value).strip().lower().replace("-", "_").replace(" ", "_")
        if raw in {"direct", "relayed", "legacy"}:
            return raw
        if raw in {"relay", "relayed_from", "relayed_from_peer"}:
            return "relayed"
        if raw in {"unknown", "not_recorded", "unavailable"}:
            return "unknown"
        if raw:
            return "unknown"
    if legacy:
        return "legacy"
    return "direct"


def _normalize_item(raw: Any, _depth: int = 0) -> Any:
    if isinstance(raw, str):
        return sanitize_text(raw)
    if not isinstance(raw, dict):
        return None
    out: dict[str, Any] = {}
    string_keys = (
        "text",
        "summary",
        "question",
        "detail",
        "description",
        "quote",
        "statement",
        "source",
        "label",
        "title",
        "version",
        "pinned_version",
        "at",
        "actor",
        "model",
        "role",
        "round_key",
        "relayed_from",
        "capture_key",
        "synthesis_key",
        "kind",
        "status",
        "id",
        "key",
        "direction",
    )
    for key in string_keys:
        value = _ci_get(raw, key)
        if value is not None and value != "":
            text = _text(value)
            if text:
                out[key] = text
    take = _ci_get(raw, "take")
    if take is not None:
        out["take"] = _normalize_take(take)
    relayed_from = _ci_get(raw, "relayed_from")
    provenance_raw = _ci_get(raw, "provenance")
    if provenance_raw is not None or relayed_from is not None:
        out["provenance"] = _normalize_provenance(provenance_raw, relayed_from)
    for key in ("revision", "comment_revision"):
        value = _ci_get(raw, key)
        if value is not None:
            parsed = _int_or_none(value)
            if parsed is not None:
                out[key] = parsed
    for key in ("href", "url", "link"):
        value = _ci_get(raw, key)
        if value:
            href = safe_http_url(value)
            if href:
                out["href"] = href
            else:
                ref = _plain_reference(value)
                if ref:
                    out["reference"] = ref
            break
    for key in ("ref", "reference"):
        value = _ci_get(raw, key)
        if value and "reference" not in out:
            ref = _plain_reference(value)
            if ref:
                out["reference"] = ref
    evidence_raw = _ci_get(raw, "evidence")
    if evidence_raw is not None:
        evidence = _normalize_text_items(evidence_raw, _depth=_depth + 1)
        if evidence:
            out["evidence"] = evidence
    for key in ("open_question", "uncertainty", "founder_direction"):
        value = _ci_get(raw, key)
        if value:
            if isinstance(value, dict) and _depth < 4:
                item = _normalize_item(value, _depth=_depth + 1)
                if item:
                    out[key] = item
            else:
                text = _text(value)
                if text:
                    out[key] = text
    return out or None


def _normalize_text_items(value: Any, _depth: int = 0) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, str):
        text = sanitize_text(value)
        return [text] if text else []
    if isinstance(value, dict):
        if _depth >= 4:
            return []
        item = _normalize_item(value, _depth=_depth + 1)
        return [item] if item else []
    if isinstance(value, (list, tuple)):
        out: list[Any] = []
        for entry in value:
            if isinstance(entry, str):
                text = sanitize_text(entry)
                if text:
                    out.append(text)
            elif isinstance(entry, dict):
                if _depth >= 4:
                    continue
                item = _normalize_item(entry, _depth=_depth + 1)
                if item:
                    out.append(item)
            elif isinstance(entry, (int, float)) and not isinstance(entry, bool):
                out.append(entry)
        return out
    return []


def _normalize_ref_items(value: Any) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, str):
        text = sanitize_text(value)
        return [text] if text else []
    if isinstance(value, dict):
        if any(_ci_has(value, k) for k in ("id", "title", "name", "slot", "status")):
            items: list[Any] = [value]
        else:
            items = []
            for key, item in value.items():
                if isinstance(item, dict):
                    entry = dict(item)
                    if not _ci_has(entry, "id"):
                        entry["id"] = str(key)
                    items.append(entry)
                elif isinstance(item, str):
                    items.append({"id": str(key), "title": item})
        value = items
    if not isinstance(value, (list, tuple)):
        return []
    out: list[Any] = []
    for entry in value:
        if isinstance(entry, str):
            text = sanitize_text(entry)
            if text:
                out.append(text)
            continue
        if not isinstance(entry, dict):
            continue
        item: dict[str, Any] = {}
        for key in ("id", "key", "title", "alias", "name", "label", "slot", "status", "domain", "state", "relation"):
            raw_value = _ci_get(entry, key)
            if raw_value not in (None, ""):
                text = _text(raw_value)
                if text:
                    item[key] = text
        if "id" not in item:
            fallback_id = _ci_get(entry, "depends_on_id") or _ci_get(entry, "target_id")
            if fallback_id:
                text = _text(fallback_id)
                if text:
                    item["id"] = text
        for key in ("href", "url", "link"):
            raw_value = _ci_get(entry, key)
            if raw_value:
                href = safe_http_url(raw_value)
                if href:
                    item["href"] = href
                else:
                    ref = _plain_reference(raw_value)
                    if ref:
                        item["reference"] = ref
                break
        if item:
            out.append(item)
    return out


def _normalize_binding(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    out: dict[str, Any] = {}
    for key in BINDING_KEYS:
        raw_value = _ci_get(raw, key)
        if raw_value is None:
            continue
        if key == "revision":
            value = _int_or_none(raw_value)
            if value is not None:
                out[key] = value
        elif key in {"is_fork", "stale"}:
            value = _bool_or_none(raw_value)
            if value is not None:
                out[key] = value
        else:
            text = _text(raw_value)
            if text:
                out[key] = text
    return out or None


def _normalize_capture(raw: Any, _depth: int = 0) -> dict[str, Any] | None:
    if isinstance(raw, str):
        text = sanitize_text(raw)
        return {
            "capture_key": "",
            "role": "",
            "actor": "",
            "model": "",
            "round_key": "",
            "take": "unknown",
            "provenance": "direct",
            "relayed_from": None,
            "position": "unknown",
            "summary": text,
            "created_at": None,
            "comment_revision": None,
            "binding_revision": None,
            "legacy": False,
            "attribution_missing": False,
            "attributed": False,
            "malformed": False,
            "evidence": [],
        }
    if not isinstance(raw, dict):
        return None
    legacy = _bool(_ci_get(raw, "legacy")) or _bool(_ci_get(raw, "is_legacy"))
    explicit_missing = any(
        _ci_has(raw, key) for key in ("attribution_missing", "missing_attribution", "unattributed")
    )
    attribution_missing = (
        _bool(_ci_get(raw, "attribution_missing"))
        or _bool(_ci_get(raw, "missing_attribution"))
        or _bool(_ci_get(raw, "unattributed"))
    )
    actor = _text(_ci_get(raw, "actor"))
    model = _text(_ci_get(raw, "model"))
    if not explicit_missing and not legacy and not actor and not model:
        attribution_missing = True
    relayed_from = _text(_ci_get(raw, "relayed_from") or _ci_get(raw, "relay_from")) or None
    provenance_raw = _ci_get(raw, "provenance")
    provenance = _normalize_provenance(provenance_raw, relayed_from, legacy=legacy)
    position_raw = _ci_get(raw, "position")
    position = _normalize_position(position_raw)
    malformed = _bool(_ci_get(raw, "malformed")) or _bool(_ci_get(raw, "partial"))
    if position_raw is not None and position == "unknown":
        malformed = True
    capture_revision = _ci_get(raw, "comment_revision")
    if capture_revision is None:
        capture_revision = _ci_get(raw, "revision")
    out: dict[str, Any] = {
        "capture_key": _text(
            _ci_get(raw, "capture_key") or _ci_get(raw, "key") or _ci_get(raw, "delta_key")
        ),
        "role": _text(_ci_get(raw, "role")),
        "actor": actor,
        "model": model,
        "round_key": _text(_ci_get(raw, "round_key")),
        "take": _normalize_take(_ci_get(raw, "take")),
        "provenance": provenance,
        "relayed_from": relayed_from,
        "position": position,
        "summary": _text(_ci_get(raw, "summary") or _ci_get(raw, "text")),
        "created_at": _text(_ci_get(raw, "created_at") or _ci_get(raw, "at")) or None,
        "comment_revision": _int_or_none(capture_revision),
        "binding_revision": _int_or_none(_ci_get(raw, "binding_revision")),
        "legacy": legacy,
        "attribution_missing": attribution_missing,
        "attributed": (not attribution_missing) and bool(actor or model),
        "malformed": malformed,
        "evidence": _normalize_text_items(_ci_get(raw, "evidence"), _depth=_depth + 1),
    }
    warning = _ci_get(raw, "warning")
    if warning:
        out["warning"] = _text(warning)
    synthesis_key = _ci_get(raw, "synthesis_key")
    if synthesis_key:
        out["synthesis_key"] = _text(synthesis_key)
    for key in ("open_question", "uncertainty", "founder_direction"):
        value = _ci_get(raw, key)
        if value:
            if isinstance(value, dict) and _depth < 4:
                item = _normalize_item(value, _depth=_depth + 1)
                if item:
                    out[key] = item
            else:
                text = _text(value)
                if text:
                    out[key] = text
    return out


def _normalize_synthesis(raw: Any, _depth: int = 0) -> dict[str, Any] | None:
    if isinstance(raw, str):
        text = sanitize_text(raw)
        return {
            "synthesis_key": "",
            "summary": text,
            "through": None,
            "coverage": None,
            "actor": "",
            "model": "",
            "created_at": None,
            "revision": None,
            "comment_revision": None,
            "provenance": "direct",
            "relayed_from": None,
            "legacy": False,
            "attribution_missing": False,
            "attributed": True,
            "malformed": False,
            "evidence": [],
            "open_question": None,
            "open_questions": [],
        }
    if not isinstance(raw, dict):
        return None
    legacy = _bool(_ci_get(raw, "legacy")) or _bool(_ci_get(raw, "is_legacy"))
    explicit_missing = any(
        _ci_has(raw, key) for key in ("attribution_missing", "missing_attribution", "unattributed")
    )
    attribution_missing = (
        _bool(_ci_get(raw, "attribution_missing"))
        or _bool(_ci_get(raw, "missing_attribution"))
        or _bool(_ci_get(raw, "unattributed"))
    )
    actor = _text(_ci_get(raw, "actor"))
    model = _text(_ci_get(raw, "model"))
    if not explicit_missing and not legacy and not actor and not model:
        attribution_missing = True
    relayed_from = _text(_ci_get(raw, "relayed_from") or _ci_get(raw, "relay_from")) or None
    provenance_raw = _ci_get(raw, "provenance")
    provenance = _normalize_provenance(provenance_raw, relayed_from, legacy=legacy)
    open_questions = _normalize_text_items(_ci_get(raw, "open_questions"), _depth=_depth + 1)
    open_question_raw = _ci_get(raw, "open_question")
    open_question: Any = None
    if open_question_raw:
        if isinstance(open_question_raw, dict) and _depth < 4:
            open_question = _normalize_item(open_question_raw, _depth=_depth + 1)
        else:
            open_question = _text(open_question_raw) or None
    if not open_questions and open_question:
        open_questions = [open_question]
    comment_revision = _ci_get(raw, "comment_revision")
    if comment_revision is None:
        comment_revision = _ci_get(raw, "revision")
    return {
        "synthesis_key": _text(_ci_get(raw, "synthesis_key") or _ci_get(raw, "key")),
        "summary": _text(_ci_get(raw, "summary") or _ci_get(raw, "text")),
        "through": _int_or_none(_ci_get(raw, "through")),
        "coverage": _text(_ci_get(raw, "coverage")) or None,
        "actor": actor,
        "model": model,
        "created_at": _text(_ci_get(raw, "created_at") or _ci_get(raw, "at")) or None,
        "revision": _int_or_none(_ci_get(raw, "revision")),
        "comment_revision": _int_or_none(comment_revision),
        "provenance": provenance,
        "relayed_from": relayed_from,
        "legacy": legacy,
        "attribution_missing": attribution_missing,
        "attributed": (not attribution_missing) and bool(actor or model),
        "malformed": _bool(_ci_get(raw, "malformed")) or _bool(_ci_get(raw, "partial")),
        "evidence": _normalize_text_items(_ci_get(raw, "evidence"), _depth=_depth + 1),
        "open_question": open_question,
        "open_questions": open_questions,
    }


def _normalize_viewpoint(raw: Any) -> Any:
    if raw is None:
        return None
    if isinstance(raw, str):
        return _text(raw) or None
    if not isinstance(raw, dict):
        return None
    out: dict[str, Any] = {}
    for key in ("summary", "text", "statement", "position", "source", "updated_at", "at", "role", "model"):
        raw_value = _ci_get(raw, key)
        if raw_value not in (None, ""):
            text = _text(raw_value)
            if text:
                out[key] = text
    for key in ("evidence", "open_question", "uncertainty"):
        raw_value = _ci_get(raw, key)
        if raw_value:
            if isinstance(raw_value, (list, dict)):
                out[key] = _normalize_text_items(raw_value)
            else:
                text = _text(raw_value)
                if text:
                    out[key] = text
    return out or None


def _normalize_contribution(raw: Any) -> Any:
    if raw is None:
        return None
    if isinstance(raw, str):
        return _text(raw) or None
    if not isinstance(raw, dict):
        return None
    out: dict[str, Any] = {}
    for key in (
        "summary",
        "text",
        "at",
        "created_at",
        "role",
        "actor",
        "model",
        "round_key",
        "capture_key",
        "position",
        "relayed_from",
    ):
        value = _ci_get(raw, key)
        if value not in (None, ""):
            if key == "position":
                out[key] = _normalize_position(value)
            else:
                text = _text(value)
                if text:
                    out[key] = text
    take = _ci_get(raw, "take")
    if take is not None:
        out["take"] = _normalize_take(take)
    relayed_from = _ci_get(raw, "relayed_from")
    provenance_raw = _ci_get(raw, "provenance")
    if provenance_raw is not None or relayed_from is not None:
        out["provenance"] = _normalize_provenance(provenance_raw, relayed_from)
    return out or None


def _normalize_preference(raw: Any) -> dict[str, Any]:
    if raw is None:
        return {"status": "not_recorded", "state": "unknown", "summary": None, "updated_at": None}
    if isinstance(raw, str):
        text = _text(raw)
        lower = text.lower()
        if lower in {"unknown", "unavailable"}:
            return {"status": "unknown", "state": lower, "summary": None, "updated_at": None}
        if lower in {"not recorded", "not_recorded", "not-recorded", "none"}:
            return {"status": "not_recorded", "state": "unknown", "summary": None, "updated_at": None}
        return {"status": "recorded", "state": "recorded", "summary": text or None, "updated_at": None}
    if not isinstance(raw, dict):
        return {"status": "unknown", "state": "unknown", "summary": None, "updated_at": None}
    status_raw = _text(_ci_get(raw, "status") or _ci_get(raw, "state")).lower()
    summary = _text(
        _ci_get(raw, "summary")
        or _ci_get(raw, "value")
        or _ci_get(raw, "preference")
        or _ci_get(raw, "text")
        or _ci_get(raw, "position")
    ) or None
    updated = _text(_ci_get(raw, "updated_at") or _ci_get(raw, "at")) or None
    state = _text(_ci_get(raw, "state") or _ci_get(raw, "position") or _ci_get(raw, "value")) or None
    if status_raw in {"unknown", "unavailable"}:
        return {"status": status_raw, "state": state or status_raw, "summary": summary, "updated_at": updated}
    if status_raw in {"not recorded", "not_recorded", "not-recorded", "none"}:
        return {"status": "not_recorded", "state": state or "unknown", "summary": summary, "updated_at": updated}
    if _ci_get(raw, "recorded") is False:
        return {"status": "not_recorded", "state": state or "unknown", "summary": summary, "updated_at": updated}
    return {
        "status": "recorded",
        "state": state or "recorded",
        "summary": summary,
        "updated_at": updated,
    }


def _normalize_round_ref(raw: Any) -> Any:
    if isinstance(raw, str):
        return sanitize_text(raw)
    if not isinstance(raw, dict):
        return None
    out: dict[str, Any] = {}
    for key in ("round_key", "key", "id", "mode", "state", "status", "at", "summary", "question"):
        raw_value = _ci_get(raw, key)
        if raw_value not in (None, ""):
            text = _text(raw_value)
            if text:
                out[key] = text
    for key in ("roles", "participants"):
        raw_value = _ci_get(raw, key)
        if raw_value is not None:
            out[key] = _normalize_role_list(raw_value)
    for key in ("pending", "missing_first_takes"):
        raw_value = _ci_get(raw, key)
        if raw_value is not None:
            if isinstance(raw_value, (list, tuple)):
                out[key] = _string_list(raw_value)
            elif isinstance(raw_value, bool):
                out[key] = raw_value
            elif isinstance(raw_value, int):
                out[key] = raw_value
            else:
                out[key] = _string_list(raw_value)
    return out or None


def _normalize_invitations(value: Any) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, dict):
        if any(_ci_has(value, k) for k in ("role", "to", "from", "round_key", "state", "status")):
            items: list[Any] = [value]
        else:
            items = []
            for key, item in value.items():
                if isinstance(item, dict):
                    entry = dict(item)
                    if not _ci_has(entry, "role"):
                        entry["role"] = str(key)
                    items.append(entry)
                elif isinstance(item, str):
                    items.append({"role": str(key), "state": item})
        value = items
    if not isinstance(value, (list, tuple)):
        return []
    out: list[Any] = []
    for entry in value:
        if isinstance(entry, str):
            text = sanitize_text(entry)
            if text:
                out.append({"role": text, "state": "unknown"})
            continue
        if not isinstance(entry, dict):
            continue
        item: dict[str, Any] = {}
        for key in (
            "role",
            "to",
            "from",
            "round_key",
            "state",
            "status",
            "invitation_state",
            "created_at",
            "at",
            "responded_at",
            "response",
            "mode",
            "expires_at",
            "display",
        ):
            raw_value = _ci_get(entry, key)
            if raw_value not in (None, ""):
                text = _text(raw_value)
                if text:
                    item[key] = text
        if item:
            out.append(item)
    return out


def _normalize_invitation_state(raw: Any) -> Any:
    if raw is None:
        return None
    if isinstance(raw, (str, bool, int)):
        if isinstance(raw, str):
            return sanitize_text(raw) or None
        return raw
    if not isinstance(raw, dict):
        return None
    out: dict[str, Any] = {}
    for key in ("state", "status", "at", "updated_at"):
        raw_value = _ci_get(raw, key)
        if raw_value not in (None, ""):
            text = _text(raw_value)
            if text:
                out[key] = text
    for key in ("open", "pending"):
        if _ci_has(raw, key):
            raw_value = _ci_get(raw, key)
            parsed = _bool_or_none(raw_value)
            if parsed is not None:
                out[key] = parsed
            elif isinstance(raw_value, (list, tuple)):
                out[key] = _string_list(raw_value)
    for key in ("count", "pending_count"):
        raw_value = _ci_get(raw, key)
        if raw_value is not None:
            value = _int_or_none(raw_value)
            if value is not None:
                out[key] = value
    rounds_raw = _ci_get(raw, "rounds")
    if rounds_raw is not None:
        out["rounds"] = [r for r in (_normalize_round_ref(x) for x in _as_list(rounds_raw)) if r]
    invitations_raw = _ci_get(raw, "invitations")
    if invitations_raw is not None:
        out["invitations"] = _normalize_invitations(invitations_raw)
    return out or None


def _normalize_memberships(value: Any) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, dict):
        if any(_ci_has(value, k) for k in ("role", "membership", "state")):
            items: list[Any] = [value]
        else:
            items = []
            for key, item in value.items():
                if isinstance(item, dict):
                    entry = dict(item)
                    if not _ci_has(entry, "role"):
                        entry["role"] = str(key)
                    items.append(entry)
                elif isinstance(item, str):
                    items.append({"role": str(key), "membership": item})
        value = items
    if not isinstance(value, (list, tuple)):
        return []
    out: list[Any] = []
    for entry in value:
        if isinstance(entry, str):
            text = sanitize_text(entry)
            if text:
                out.append({"role": text, "membership": "unknown"})
            continue
        if not isinstance(entry, dict):
            continue
        item: dict[str, Any] = {}
        for key in ("role", "member", "display", "slot", "state", "at"):
            raw_value = _ci_get(entry, key)
            if raw_value not in (None, ""):
                text = _text(raw_value)
                if text:
                    item[key] = text
        membership_raw = _ci_get(entry, "membership")
        if membership_raw is None:
            membership_raw = _ci_get(entry, "state")
        if isinstance(membership_raw, dict):
            membership_raw = _ci_get(membership_raw, "state") or _ci_get(membership_raw, "membership")
        membership = str(membership_raw or "").strip().lower()
        item["membership"] = membership if membership in MEMBERSHIP_VALUES else "unknown"
        for key in ("revision", "comment_revision"):
            raw_value = _ci_get(entry, key)
            if raw_value is not None:
                parsed = _int_or_none(raw_value)
                if parsed is not None:
                    item[key] = parsed
        checkpoint_raw = _ci_get(entry, "checkpoint")
        if checkpoint_raw is not None:
            item["checkpoint"] = _normalize_checkpoint(checkpoint_raw)
        if item:
            out.append(item)
    return out


def _normalize_checkpoint(raw: Any) -> Any:
    if raw is None:
        return None
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        return _int_or_none(raw)
    if isinstance(raw, str):
        return sanitize_text(raw) or None
    if not isinstance(raw, dict):
        return None
    out: dict[str, Any] = {}
    for key in ("state", "status", "at", "round_key"):
        raw_value = _ci_get(raw, key)
        if raw_value not in (None, ""):
            text = _text(raw_value)
            if text:
                out[key] = text
    for key in ("revision", "comment_revision"):
        raw_value = _ci_get(raw, key)
        if raw_value is not None:
            parsed = _int_or_none(raw_value)
            if parsed is not None:
                out[key] = parsed
    return out or None


def _normalize_participant(raw: Any, *, include_topic_fields: bool = False) -> dict[str, Any] | None:
    if isinstance(raw, str):
        raw = {"role": raw}
    if not isinstance(raw, dict):
        return None
    intended_raw = _ci_get(raw, "intended")
    observed_raw = _ci_get(raw, "observed")
    intended = intended_raw if isinstance(intended_raw, dict) else {}
    observed = observed_raw if isinstance(observed_raw, dict) else {}
    sources = [raw, intended, observed]

    def pick(*keys: str) -> Any:
        for source in sources:
            for key in keys:
                value = _ci_get(source, key, default=_MISSING)
                if value is not _MISSING and value not in (None, ""):
                    return value
        return None

    def pick_observed(*keys: str) -> Any:
        for source in (observed, raw):
            for key in keys:
                value = _ci_get(source, key, default=_MISSING)
                if value is not _MISSING and value not in (None, ""):
                    return value
        return None

    role = _text(pick("role", "id", "name"))
    display = _text(pick("display", "display_name", "label"))
    agent = _text(pick("agent"))
    slot = _text(pick("slot"))
    harness = _text(pick("harness"))
    host = _text(pick("host"))
    apps = _string_list(pick("apps", "app"))
    counterpart = _text(pick("counterpart_role", "counterpart"))

    binding_raw = pick_observed("binding", "binding_summary", "bound_binding")
    binding = _normalize_binding(binding_raw)
    bindings_raw = pick_observed("bindings")
    bindings: list[dict[str, Any]] = []
    if bindings_raw is not None:
        for entry in _as_list(bindings_raw):
            normalized = _normalize_binding(entry)
            if normalized:
                bindings.append(normalized)
    if binding is None and bindings:
        binding = bindings[0]
    if not bindings and binding:
        bindings = [binding]

    bound_raw = pick_observed("bound")
    if bound_raw is not None:
        bound = _bool(bound_raw)
    else:
        bound = bool(binding) and (binding or {}).get("state") not in {"unbound", "left"}
    ambiguous_raw = pick_observed("ambiguous")
    if ambiguous_raw is not None:
        ambiguous = _bool(ambiguous_raw)
    else:
        ambiguous = len(bindings) > 1 or (binding or {}).get("state") == "ambiguous"
    stale = _bool(pick_observed("stale")) or (binding or {}).get("stale") is True or (binding or {}).get("state") == "stale"

    membership_raw = pick_observed("membership")
    if isinstance(membership_raw, dict):
        membership_raw = _ci_get(membership_raw, "state") or _ci_get(membership_raw, "membership")
    membership = str(membership_raw or "").strip().lower()
    if membership not in MEMBERSHIP_VALUES:
        membership = "unknown"

    capture_raw = pick_observed("latest_capture", "capture", "last_capture")
    capture = _normalize_capture(capture_raw) if isinstance(capture_raw, dict) else None

    state_raw = str(pick_observed("state") or "").strip().lower()
    if state_raw in PARTICIPANT_STATES:
        state = "live" if state_raw == "bound" else state_raw
    elif stale:
        state = "stale"
    elif ambiguous:
        state = "ambiguous"
    elif bound:
        state = "live"
    elif pick_observed("available") is False:
        state = "unavailable"
    elif bound_raw is not None:
        state = "unbound"
    elif binding_raw is None and bound_raw is None:
        state = "unknown"
    else:
        state = "unknown"

    out: dict[str, Any] = {
        "role": role,
        "display": display,
        "agent": agent,
        "slot": slot,
        "harness": harness,
        "host": host,
        "apps": apps,
        "counterpart_role": counterpart,
        "eligible": _bool(pick_observed("eligible"), default=True),
        "bound": bound,
        "ambiguous": ambiguous,
        "binding": binding,
        "bindings": bindings,
        "membership": membership,
        "state": state,
        "stale": stale,
        "latest_capture": capture,
        "retained_viewpoint": _normalize_viewpoint(pick_observed("retained_viewpoint", "viewpoint")),
        "last_contribution": _normalize_contribution(pick_observed("last_contribution", "contribution")),
        "open_request": _normalize_open_request(pick_observed("open_request", "request")),
        "preference": _normalize_preference(pick_observed("preference", "preference_state")),
    }
    if include_topic_fields:
        out["revision"] = _int_or_none(pick_observed("revision"))
        out["checkpoint"] = _normalize_checkpoint(pick_observed("checkpoint"))
        out["comment_revision"] = _int_or_none(pick_observed("comment_revision"))
    return out


def _normalize_role_list(value: Any) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, str):
        text = sanitize_text(value)
        return [text] if text else []
    if isinstance(value, dict):
        items: list[Any] = []
        for key, item in value.items():
            if isinstance(item, dict):
                entry = dict(item)
                entry.setdefault("role", str(key))
                items.append(entry)
            elif isinstance(item, str):
                items.append({"role": str(key), "state": item})
        value = items
    if not isinstance(value, (list, tuple)):
        return []
    out: list[Any] = []
    for entry in value:
        if isinstance(entry, str):
            text = sanitize_text(entry)
            if text:
                out.append(text)
        elif isinstance(entry, dict):
            item: dict[str, Any] = {}
            for key in ("role", "display", "state", "status", "take", "at", "slot"):
                raw_value = _ci_get(entry, key)
                if raw_value not in (None, ""):
                    if key == "take":
                        item[key] = _normalize_take(raw_value)
                    else:
                        text = _text(raw_value)
                        if text:
                            item[key] = text
            if item:
                out.append(item)
    return out


def _normalize_first_takes(value: Any) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, dict):
        if any(_ci_has(value, k) for k in ("role", "summary", "capture_key", "take", "at")):
            items: list[Any] = [value]
        else:
            items = []
            for key, item in value.items():
                if isinstance(item, dict):
                    entry = dict(item)
                    if not _ci_has(entry, "role"):
                        entry["role"] = str(key)
                    items.append(entry)
                elif isinstance(item, str):
                    items.append({"role": str(key), "summary": item})
        value = items
    if not isinstance(value, (list, tuple)):
        return []
    out: list[Any] = []
    for entry in value:
        if isinstance(entry, str):
            text = sanitize_text(entry)
            if text:
                out.append(text)
            continue
        if not isinstance(entry, dict):
            continue
        item: dict[str, Any] = {}
        for key in ("role", "summary", "text", "at", "created_at", "capture_key", "model", "actor", "relayed_from"):
            raw_value = _ci_get(entry, key)
            if raw_value not in (None, ""):
                text = _text(raw_value)
                if text:
                    item[key] = text
        take = _ci_get(entry, "take")
        if take is not None:
            item["take"] = _normalize_take(take)
        relayed_from = _ci_get(entry, "relayed_from")
        provenance_raw = _ci_get(entry, "provenance")
        if provenance_raw is not None or relayed_from is not None:
            item["provenance"] = _normalize_provenance(provenance_raw, relayed_from)
        if item:
            out.append(item)
    return out


def _normalize_round(raw: Any) -> dict[str, Any] | None:
    if isinstance(raw, str):
        text = sanitize_text(raw)
        if not text:
            return None
        return {
            "round_key": text,
            "mode": "",
            "participants": [],
            "evidence": [],
            "question": "",
            "summary": "",
            "revision": None,
            "actor": "",
            "model": "",
            "at": None,
            "first_takes": [],
            "first_take_roles": [],
            "missing_first_takes": [],
            "relayed": False,
            "complete": False,
        }
    if not isinstance(raw, dict):
        return None
    round_key = _text(_ci_get(raw, "round_key") or _ci_get(raw, "key") or _ci_get(raw, "id"))
    participants = _normalize_role_list(_ci_get(raw, "participants"))
    first_takes = _normalize_first_takes(_ci_get(raw, "first_takes"))
    first_take_roles = _string_list(_ci_get(raw, "first_take_roles"))
    if not first_take_roles:
        for entry in first_takes:
            if isinstance(entry, dict) and entry.get("role"):
                first_take_roles.append(entry["role"])
            elif isinstance(entry, str):
                first_take_roles.append(entry)
    missing = _string_list(_ci_get(raw, "missing_first_takes"))
    if not missing and participants and first_take_roles:
        participant_roles = [
            entry if isinstance(entry, str) else (entry.get("role") or "")
            for entry in participants
        ]
        missing = [role for role in participant_roles if role and role not in first_take_roles]
    relayed_raw = _ci_get(raw, "relayed")
    if isinstance(relayed_raw, (list, tuple)):
        relayed = bool(relayed_raw)
    else:
        relayed = _bool(relayed_raw)
    complete_raw = _ci_get(raw, "complete")
    if _ci_has(raw, "complete") and complete_raw is not None:
        complete = _bool(complete_raw)
    else:
        complete = bool(participants) and bool(first_take_roles) and not missing
    out: dict[str, Any] = {
        "round_key": round_key,
        "mode": _text(_ci_get(raw, "mode") or _ci_get(raw, "kind")),
        "participants": participants,
        "evidence": _normalize_text_items(_ci_get(raw, "evidence")),
        "question": _text(_ci_get(raw, "question")),
        "summary": _text(_ci_get(raw, "summary") or _ci_get(raw, "text")),
        "revision": _int_or_none(_ci_get(raw, "revision")),
        "actor": _text(_ci_get(raw, "actor")),
        "model": _text(_ci_get(raw, "model")),
        "at": _text(_ci_get(raw, "at") or _ci_get(raw, "created_at")) or None,
        "first_takes": first_takes,
        "first_take_roles": first_take_roles,
        "missing_first_takes": missing,
        "relayed": relayed,
        "complete": complete,
    }
    warning = _ci_get(raw, "warning")
    if warning:
        out["warning"] = _text(warning)
    return out


def _normalize_open_request(raw: Any) -> dict[str, Any]:
    default = {"rounds": [], "invitations": [], "pending": [], "missing_first_takes": []}
    if isinstance(raw, str):
        text = _text(raw)
        return {**default, "summary": text} if text else default
    if not isinstance(raw, dict):
        return default
    out: dict[str, Any] = dict(default)
    rounds_raw = _ci_get(raw, "rounds")
    if rounds_raw is not None:
        out["rounds"] = [r for r in (_normalize_round_ref(x) for x in _as_list(rounds_raw)) if r]
    invitations_raw = _ci_get(raw, "invitations")
    if invitations_raw is not None:
        out["invitations"] = _normalize_invitations(invitations_raw)
    pending_raw = _ci_get(raw, "pending")
    if pending_raw is not None:
        if isinstance(pending_raw, (list, tuple)):
            out["pending"] = _string_list(pending_raw)
        elif isinstance(pending_raw, bool):
            out["pending"] = pending_raw
        elif isinstance(pending_raw, int):
            out["pending"] = pending_raw
        else:
            out["pending"] = _string_list(pending_raw)
    pending_roles_raw = _ci_get(raw, "pending_roles")
    if pending_roles_raw is not None:
        out["pending"] = _string_list(pending_roles_raw)
    missing_raw = _ci_get(raw, "missing_first_takes")
    if missing_raw is not None:
        out["missing_first_takes"] = _string_list(missing_raw)
    summary_raw = _ci_get(raw, "summary")
    if summary_raw:
        text = _text(summary_raw)
        if text:
            out["summary"] = text
    return out


# ---------------------------------------------------------------------------
# Overview
# ---------------------------------------------------------------------------


def _labels_of(entry: Any) -> list[str]:
    if not isinstance(entry, dict):
        return []
    raw = _ci_get(entry, "labels")
    if raw is None:
        raw = _ci_get(entry, "label")
    if raw is None:
        return []
    values = raw if isinstance(raw, (list, tuple)) else [raw]
    out: list[str] = []
    for value in values:
        text = _text(value).lower()
        if text:
            out.append(text)
    return out


def _normalize_related_dependencies(value: Any, linked_topics: list[Any]) -> list[Any]:
    linked_topic_ids: set[str] = set()
    for topic in linked_topics:
        if isinstance(topic, str):
            linked_topic_ids.add(topic)
        elif isinstance(topic, dict) and topic.get("id"):
            linked_topic_ids.add(str(topic["id"]))
    out: list[Any] = []
    for entry in _as_list(value):
        if not isinstance(entry, dict):
            continue
        relation_raw = (
            _ci_get(entry, "dependency_type")
            or _ci_get(entry, "type")
            or _ci_get(entry, "relation")
            or _ci_get(entry, "rel")
        )
        if relation_raw is None:
            continue
        relation = str(relation_raw).strip().lower().replace("_", "-").replace(" ", "-")
        if relation not in RELATED_RELATIONS:
            continue
        if any(label in STRATEGY_RECORD_LABELS for label in _labels_of(entry)):
            continue
        kind = _text(
            _ci_get(entry, "issue_type") or _ci_get(entry, "record_type") or _ci_get(entry, "kind")
        ).lower()
        if kind in STRATEGY_RECORD_LABELS:
            continue
        entry_id = _text(
            _ci_get(entry, "id") or _ci_get(entry, "depends_on_id") or _ci_get(entry, "target_id")
        )
        if not entry_id or entry_id in linked_topic_ids:
            continue
        normalized_entry = dict(entry)
        if not _ci_has(normalized_entry, "id"):
            normalized_entry["id"] = entry_id
        normalized_entry["relation"] = relation
        out.extend(_normalize_ref_items([normalized_entry]))
    return out


def _merge_ref_items(existing: list[Any], incoming: list[Any]) -> list[Any]:
    out = list(existing)
    seen: set[str] = set()
    for item in out:
        if isinstance(item, str):
            seen.add(item)
        elif isinstance(item, dict) and item.get("id"):
            seen.add(str(item["id"]))
    for item in incoming:
        key = item if isinstance(item, str) else (str(item.get("id")) if isinstance(item, dict) and item.get("id") else "")
        if key and key in seen:
            continue
        out.append(item)
        if key:
            seen.add(key)
    return out


def _first_item_text(item: Any) -> str:
    if isinstance(item, str):
        return item
    if isinstance(item, dict):
        for key in ("summary", "text", "statement", "direction", "founder_direction", "description", "title"):
            value = item.get(key)
            if isinstance(value, str) and value.strip():
                return value
    return ""


_STRATEGY_RAW_URL_RE = re.compile(r"https?://[^\s<>\"'`]+", re.I)
_STRATEGY_RAW_BEAD_RE = re.compile(r"\bbd-[a-z0-9]+(?:\.[a-z0-9]+)*\b", re.I)
_STRATEGY_RAW_SHA_RE = re.compile(r"\b[0-9a-f]{40}\b", re.I)
_STRATEGY_CONTRACT_RE = re.compile(
    r"(read[- ]only projection|no writes?,? enrollment or sends|kind\s*=\s*['\"]?strategy['\"]?|"
    r"zero read[- ]time inference|status[- ]change rule|authority caveat|"
    r"binds only within its source text|not an adr|authorizes nothing)",
    re.I,
)
# Single-character alternatives avoid overlapping quantifiers on long whitespace runs.
_STRATEGY_CLAUSE_SPLIT_RE = re.compile(r"(?<=[.!?])\s|\n|\s[\u00b7|]\s")


def _is_disposable_record(*values: Any) -> bool:
    """True for disposable trial/scratch records that ordinary views hide by default."""
    for value in values:
        text = _text(value).lower()
        if not text:
            continue
        if text.startswith(("trial-", "trial_", "trial ")) or " trial-" in text:
            return True
        if "disposable" in text:
            return True
    return False


def _split_strategy_clauses(value: str) -> list[str]:
    """Split on single-character separators only, so long whitespace runs stay linear."""
    return _STRATEGY_CLAUSE_SPLIT_RE.split(value)


def _strip_strategy_raw_details(text: str) -> str:
    value = _sanitize_markdown_links(text or "")
    value = _STRATEGY_RAW_URL_RE.sub(" ", value)
    value = _STRATEGY_RAW_BEAD_RE.sub(" ", value)
    value = _STRATEGY_RAW_SHA_RE.sub(" ", value)
    parts = _split_strategy_clauses(value)
    kept = [part for part in parts if part.strip() and not _STRATEGY_CONTRACT_RE.search(part)]
    value = " ".join(kept)
    value = re.sub(r"\s+", " ", value).strip(" -:;,.")
    return value


def _plain_excerpt(text: Any, limit: int = 160) -> str:
    cleaned = _strip_strategy_raw_details(_text(text))
    if not cleaned:
        return ""
    match = re.match(r"(.+?[.!?])(?:\s|$)", cleaned)
    excerpt = match.group(1) if match else cleaned
    if len(excerpt) > limit:
        excerpt = excerpt[:limit].rsplit(" ", 1)[0].rstrip(" ,;:-") + "\u2026"
    return excerpt


def _strategy_sources_details(*values: Any) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()

    def add(item: str) -> None:
        text = item.strip()
        if not text or text in seen:
            return
        seen.add(text)
        out.append(text)

    for value in values:
        text = _text(value)
        if not text:
            continue
        for url in _STRATEGY_RAW_URL_RE.findall(text):
            add(url.rstrip(".,);]"))
        for bead in _STRATEGY_RAW_BEAD_RE.findall(text):
            add(bead)
        for sha in _STRATEGY_RAW_SHA_RE.findall(text):
            add(sha)
        for clause in _split_strategy_clauses(text):
            if _STRATEGY_CONTRACT_RE.search(clause):
                add(clause.strip())
    return out


def _normalize_home(
    raw: Any,
    resume_data: Any = None,
    *,
    available: bool = True,
    reason: str | None = None,
) -> dict[str, Any]:
    sources = _sections(resume_data) if isinstance(resume_data, dict) else []
    if isinstance(raw, dict):
        sources.append(raw)

    def pick(*keys: str) -> Any:
        for source in sources:
            for key in keys:
                value = _ci_get(source, key, default=_MISSING)
                if value is not _MISSING and value not in (None, ""):
                    return value
        return None

    status = _text(pick("status", "record_status"))
    stale = _bool(pick("stale")) or status.lower() == "stale"
    state_raw = str(pick("state") or "").strip().lower()
    if not available:
        state = "unavailable"
    elif state_raw in PARTICIPANT_STATES:
        state = "live" if state_raw == "bound" else state_raw
    elif stale:
        state = "stale"
    else:
        state = "live"
    founder_directions = _normalize_text_items(
        pick("founder_directions", "founder_direction", "directions")
    )
    direction = _text(pick("evidence_backed_direction", "direction"))
    if not direction and founder_directions:
        for item in founder_directions:
            text = _first_item_text(item)
            if text:
                direction = text
                break
    open_questions = _normalize_text_items(pick("open_questions", "open_question"))
    evidence = _normalize_text_items(pick("evidence"))
    linked_topics = [
        item
        for item in _normalize_ref_items(pick("linked_topics", "topics", "linked_topic_ids", "linked"))
        if not _is_disposable_record(
            item if isinstance(item, str) else _ci_get(item, "id"),
            item if isinstance(item, str) else _ci_get(item, "title"),
            item if isinstance(item, str) else _ci_get(item, "alias"),
        )
    ]
    related_decisions = _normalize_ref_items(
        pick("related_decisions", "decision_links", "related_decision_links", "related_links", "related")
    )
    dependency_decisions = _normalize_related_dependencies(pick("dependencies"), linked_topics)
    related_decisions = _merge_ref_items(related_decisions, dependency_decisions)
    home_id = _text(pick("id", "home_id", "issue_id", "slot"))
    return {
        "id": home_id,
        "slot": _text(pick("slot")),
        "title": _text(pick("title", "name")),
        "status": status,
        "updated_at": _text(pick("updated_at", "updated")) or None,
        "description": _text(pick("description", "summary")),
        "current_focus": _text(pick("current_focus", "focus")),
        "direction": direction,
        "evidence_backed_direction": direction,
        "founder_directions": founder_directions,
        "open_questions": open_questions,
        "evidence": evidence,
        "linked_topics": linked_topics,
        "related_decisions": related_decisions,
        "available": available,
        "reason": reason,
        "stale": stale,
        "state": state,
    }


async def build_overview(cfg: Any) -> dict[str, Any]:
    if not getattr(cfg, "strategy_helper_cmd", None):
        accepted_outcomes = await asyncio.to_thread(collect_outcome_inbox, cfg, [])
        return {**unavailable("helper_unconfigured"), "accepted_outcomes": accepted_outcomes}
    observed = observed_at()
    try:
        list_data, voices_data = await asyncio.gather(
            _run_helper(cfg, "list"),
            _run_helper(cfg, "voices"),
        )
    except HelperFailure as exc:
        accepted_outcomes = await asyncio.to_thread(collect_outcome_inbox, cfg, [])
        return {**unavailable(exc.reason), "accepted_outcomes": accepted_outcomes}

    homes_raw = _extract_entries(list_data, ("homes", "items", "strategy_homes", "issues", "records"), key_field="id")
    voices_raw = _extract_entries(voices_data, ("participants", "voices", "roles", "members"), key_field="role")

    home_entries: list[tuple[str, Any]] = []
    seen: set[str] = set()
    for entry in homes_raw:
        if not isinstance(entry, dict):
            continue
        home_id = _text(
            _ci_get(entry, "id")
            or _ci_get(entry, "home_id")
            or _ci_get(entry, "issue_id")
            or _ci_get(entry, "slot")
        )
        if not home_id or home_id in seen:
            continue
        if _is_disposable_record(
            home_id,
            _ci_get(entry, "title"),
            _ci_get(entry, "description"),
            _ci_get(entry, "slot"),
        ):
            continue
        try:
            validate_bead_id(home_id)
        except ValueError:
            continue
        seen.add(home_id)
        home_entries.append((home_id, entry))

    async def resume_home(item: tuple[str, Any]) -> tuple[str, Any, Any, str | None]:
        home_id, entry = item
        try:
            data = await _run_helper(cfg, "resume", home_id)
            return home_id, entry, data, None
        except HelperFailure as exc:
            return home_id, entry, None, exc.reason

    results = await asyncio.gather(*(resume_home(item) for item in home_entries)) if home_entries else []

    homes: list[dict[str, Any]] = []
    resume_participants: list[Any] = []
    outcome_payloads: list[Any] = []
    for _home_id, entry, data, reason in results:
        if reason is not None:
            homes.append(_normalize_home(entry, None, available=False, reason=reason))
            continue
        homes.append(_normalize_home(entry, data, available=True, reason=None))
        outcome_payloads.append(data)
        for source in _sections(data):
            participants_raw = _ci_get(source, "participants")
            if participants_raw is not None:
                resume_participants.extend(
                    _as_entry_list(participants_raw, key_field="role")
                )

    merged = _merge_participant_entries(voices_raw, resume_participants)
    participants = [p for p in (_normalize_participant(item) for item in merged) if p]

    role_entries: list[tuple[str, str]] = []
    seen_roles: set[str] = set()
    for entry in merged:
        if not isinstance(entry, dict):
            continue
        role_raw = _text(
            _ci_get(entry, "role") or _ci_get(entry, "name") or _ci_get(entry, "id")
        )
        if not role_raw or role_raw in seen_roles:
            continue
        seen_roles.add(role_raw)
        display_raw = _text(
            _ci_get(entry, "display") or _ci_get(entry, "display_name") or role_raw
        )
        role_entries.append((role_raw, display_raw))

    async def safe_helper(subcommand: str, *args: str) -> tuple[Any, str | None]:
        try:
            return await _run_helper(cfg, subcommand, *args), None
        except HelperFailure as exc:
            return None, exc.reason

    specs: list[tuple[str, str, str | None]] = []
    for role_raw, display_raw in role_entries:
        try:
            role_id = _safe_role_id(role_raw)
        except ValueError:
            specs.append((role_raw, display_raw, "invalid_role"))
            continue
        specs.append((role_id, display_raw, None))
    valid_specs = [spec for spec in specs if spec[2] is None]
    gathered = await asyncio.gather(
        safe_helper("obligations"),
        *[safe_helper("collaborator", spec[0]) for spec in valid_specs],
    )
    obligations_data, obligations_reason = gathered[0] if gathered else (None, "helper_failed")
    collab_by_role = {
        spec[0]: gathered[index + 1] for index, spec in enumerate(valid_specs)
    }
    collaborators: list[dict[str, Any]] = []
    for role_raw, display_raw, pre_reason in specs:
        if pre_reason is not None:
            collaborators.append(
                _normalize_collaborator(role_raw, display_raw, None, reason=pre_reason)
            )
            continue
        data, reason = collab_by_role.get(role_raw, (None, "helper_failed"))
        collaborators.append(
            _normalize_collaborator(
                role_raw,
                display_raw,
                data,
                reason=reason,
                obligations_data=obligations_data if obligations_reason is None else None,
            )
        )

    accepted_outcomes = await asyncio.to_thread(collect_outcome_inbox, cfg, outcome_payloads)
    return {
        "available": True,
        "observed_at": observed,
        "homes": homes,
        "participants": participants,
        "collaborators": collaborators,
        "accepted_outcomes": accepted_outcomes,
    }


# ---------------------------------------------------------------------------
# Stage 4A forum projection and collaborator normalization
# ---------------------------------------------------------------------------

FORUM_SCHEMA = "strategy-forum-projection-v1"


def _normalize_plain_dict(
    raw: Any,
    *,
    string_keys: tuple[str, ...] = (),
    int_keys: tuple[str, ...] = (),
    bool_keys: tuple[str, ...] = (),
    list_keys: tuple[str, ...] = (),
) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    out: dict[str, Any] = {}
    for key in string_keys:
        value = _ci_get(raw, key)
        if isinstance(value, (str, int, float)) and not isinstance(value, bool):
            text = _text(value)
            if text:
                out[key] = text
    for key in int_keys:
        value = _int_or_none(_ci_get(raw, key))
        if value is not None:
            out[key] = value
    for key in bool_keys:
        value = _ci_get(raw, key)
        if isinstance(value, bool):
            out[key] = value
    for key in list_keys:
        value = _ci_get(raw, key)
        if isinstance(value, (list, tuple)):
            items = _normalize_text_items(list(value))
            if items:
                out[key] = items
    return out or None


def _dedupe_texts(values: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for value in values:
        text = sanitize_text(value)
        if not text or text in seen:
            continue
        seen.add(text)
        out.append(text)
    return out


def _merge_items(existing: list[dict[str, Any]], incoming: list[dict[str, Any]], key_fields: tuple[str, ...]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in list(existing) + list(incoming):
        if not isinstance(item, dict) or not item:
            continue
        key = "|".join(str(item.get(field) or "") for field in key_fields)
        if key in seen:
            continue
        seen.add(key)
        out.append(item)
    return out


OBLIGATION_KEY_FIELDS = ("topic", "source", "kind", "round_key", "role", "state")


def _unique_items(items: list[Any]) -> list[Any]:
    out: list[Any] = []
    for item in items:
        if item in (None, "", [], {}):
            continue
        if item not in out:
            out.append(item)
    return out


def _collect_values(sections: list[dict[str, Any]], *keys: str) -> list[Any]:
    values: list[Any] = []
    for section in sections:
        for key in keys:
            value = _ci_get(section, key, default=_MISSING)
            if value is _MISSING or value is None:
                continue
            values.append(value)
    return values


def _list_union(sections: list[dict[str, Any]], *keys: str) -> list[Any]:
    out: list[Any] = []
    for value in _collect_values(sections, *keys):
        out.extend(_as_list(value))
    return out


def _text_union(sections: list[dict[str, Any]], *keys: str) -> list[Any]:
    out: list[Any] = []
    for value in _collect_values(sections, *keys):
        for item in _normalize_text_items(value):
            if item not in out:
                out.append(item)
    return out


def _ref_union(sections: list[dict[str, Any]], *keys: str) -> list[Any]:
    out: list[Any] = []
    for value in _collect_values(sections, *keys):
        out = _merge_ref_items(out, _normalize_ref_items(value))
    return out


def _obligation_union(sections: list[dict[str, Any]], *keys: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for value in _collect_values(sections, *keys):
        for entry in _as_list(value):
            item = _normalize_obligation(entry)
            if item:
                items.append(item)
    return _merge_items([], items, OBLIGATION_KEY_FIELDS)


def _review_checkpoint_value(value: Any) -> int | None:
    if isinstance(value, dict):
        for key in ("effective", "revision", "requested"):
            parsed = _int_or_none(_ci_get(value, key))
            if parsed is not None:
                return parsed
        return None
    return _int_or_none(value)


def _role_state_key(item: dict[str, Any]) -> tuple[str, str]:
    role = str(item.get("role") or "").strip().lower()
    if role:
        return ("role", role)
    slot = str(item.get("slot") or "").strip().lower()
    if slot:
        return ("slot", slot)
    return ("display", str(item.get("display") or "").strip().lower())


def _merge_role_states(
    catchup_states: list[dict[str, Any]],
    obligation_states: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    index: dict[tuple[str, str], int] = {}

    def merge_into(base: dict[str, Any], incoming: dict[str, Any], *, obligations_side: bool) -> None:
        for field, value in incoming.items():
            if field in ("obligations", "unanswered_obligations"):
                continue
            if value is None or value == "" or value == []:
                continue
            existing = base.get(field)
            if field in ("topic", "topic_alias"):
                if existing in (None, ""):
                    base[field] = value
                continue
            if field == "state":
                if obligations_side or existing in (None, ""):
                    base[field] = value
                continue
            if isinstance(value, bool) and isinstance(existing, bool):
                base[field] = existing or value
                continue
            if existing in (None, "", [], {}):
                base[field] = value
        for field in ("obligations", "unanswered_obligations"):
            combined = _merge_items(
                list(base.get(field) or []),
                list(incoming.get(field) or []),
                OBLIGATION_KEY_FIELDS,
            )
            if combined:
                base[field] = combined
            else:
                base.pop(field, None)

    for item, obligations_side in [(entry, False) for entry in catchup_states] + [
        (entry, True) for entry in obligation_states
    ]:
        if not isinstance(item, dict) or not item:
            continue
        key = _role_state_key(item)
        if key not in index:
            index[key] = len(out)
            out.append(dict(item))
            continue
        merge_into(out[index[key]], item, obligations_side=obligations_side)
    return out


def _normalize_conversation_summary(raw: Any) -> dict[str, Any] | None:
    return _normalize_plain_dict(
        raw,
        string_keys=("conversation_key", "app", "profile", "alias", "status", "state"),
        int_keys=("binding_revision", "comment_revision", "revision"),
        bool_keys=("is_current",),
    )


def _normalize_conversation(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    out: dict[str, Any] = {}
    for key in (
        "conversation_key",
        "role",
        "home",
        "app",
        "profile",
        "alias",
        "state",
        "status",
        "actor",
        "created_at",
        "at",
    ):
        value = _ci_get(raw, key)
        if value not in (None, ""):
            text = _text(value)
            if text:
                out[key] = text
    for key in ("binding_revision", "comment_revision", "revision"):
        value = _int_or_none(_ci_get(raw, key))
        if value is not None:
            out[key] = value
    for key in ("is_current", "is_fork"):
        value = _ci_get(raw, key)
        if isinstance(value, bool):
            out[key] = value
    status = str(out.get("status") or "").strip().lower()
    if status not in {"current", "replaced", "closed"}:
        if out.get("is_current") is True:
            status = "current"
        elif out.get("is_current") is False:
            status = "replaced"
        else:
            status = "unknown"
    out["status"] = status
    out["is_current"] = status == "current"
    for key in ("successor", "replaced_by"):
        nested = _ci_get(raw, key)
        if isinstance(nested, dict):
            summary = _normalize_conversation_summary(nested)
            if summary:
                out[key] = summary
    closed = _ci_get(raw, "closed_by_left")
    if isinstance(closed, dict):
        summary = _normalize_plain_dict(
            closed,
            string_keys=("actor", "at", "state", "reason"),
            int_keys=("binding_revision", "comment_revision", "revision"),
            bool_keys=("closed",),
        )
        if summary:
            out["closed_by_left"] = summary
    return out or None


def _normalize_obligation(raw: Any) -> dict[str, Any] | None:
    if isinstance(raw, str):
        text = sanitize_text(raw)
        return {"summary": text} if text else None
    if not isinstance(raw, dict):
        return None
    out: dict[str, Any] = {}
    for key in (
        "role",
        "participant",
        "slot",
        "agent",
        "topic",
        "topic_alias",
        "source",
        "kind",
        "state",
        "status",
        "summary",
        "question",
        "mode",
        "exposure",
        "from",
        "deadline",
        "round_key",
        "round",
        "response_status",
    ):
        value = _ci_get(raw, key)
        if value in (None, ""):
            continue
        text = _text(value)
        if text:
            out[key] = text
    for key in ("revision", "binding_revision", "comment_revision"):
        value = _int_or_none(_ci_get(raw, key))
        if value is not None:
            out[key] = value
    for key in (
        "outstanding",
        "missing",
        "satisfied",
        "relayed",
        "absent",
        "declined",
        "partial",
        "answered",
        "cancelled",
        "expired",
        "late",
        "guest",
    ):
        value = _ci_get(raw, key)
        if isinstance(value, bool):
            out[key] = value
    evidence = _normalize_text_items(_ci_get(raw, "evidence"))
    if evidence:
        out["evidence"] = evidence
    late = _ci_get(raw, "late_response")
    if isinstance(late, dict):
        summary = _normalize_plain_dict(
            late,
            string_keys=("status", "state", "role", "participant", "summary", "reason"),
            int_keys=("revision",),
        )
        if summary:
            out["late_response"] = summary
    if "outstanding" not in out and "missing" in out:
        out["outstanding"] = out["missing"]
    if "missing" not in out and "outstanding" in out:
        out["missing"] = out["outstanding"]
    return out or None


def _normalize_role_state(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    out: dict[str, Any] = {}
    for key in ("role", "display", "slot", "agent", "harness", "topic", "topic_alias", "state"):
        value = _ci_get(raw, key)
        if value in (None, ""):
            continue
        text = _text(value)
        if text:
            out[key] = text
    for key in ("eligible", "joined", "has_reply", "joined_no_answer", "bound", "ambiguous", "missing", "owed_reply", "outstanding"):
        value = _ci_get(raw, key)
        if isinstance(value, bool):
            out[key] = value
    checkpoint = _int_or_none(_ci_get(raw, "checkpoint"))
    if checkpoint is not None:
        out["checkpoint"] = checkpoint
    membership = _ci_get(raw, "membership")
    if isinstance(membership, dict):
        summary = _normalize_plain_dict(
            membership,
            string_keys=("state", "role", "topic"),
            int_keys=("checkpoint", "revision", "comment_revision"),
        )
        if summary:
            out["membership"] = summary
    obligations = _merge_items(
        [],
        [
            item
            for item in (_normalize_obligation(entry) for entry in _as_list(_ci_get(raw, "obligations")))
            if item
        ],
        OBLIGATION_KEY_FIELDS,
    )
    if obligations:
        out["obligations"] = obligations
    unanswered = _merge_items(
        [],
        [
            item
            for item in (
                _normalize_obligation(entry)
                for entry in (
                    _as_list(_ci_get(raw, "outstanding_obligations"))
                    + _as_list(_ci_get(raw, "unanswered_obligations"))
                )
            )
            if item
        ],
        OBLIGATION_KEY_FIELDS,
    )
    if not unanswered:
        unanswered = [row for row in obligations if row.get("outstanding") or row.get("missing")]
    if unanswered:
        out["unanswered_obligations"] = unanswered
    return out or None


def _normalize_outcome_items(value: Any) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for entry in _as_list(value):
        if isinstance(entry, str):
            text = sanitize_text(entry)
            if text:
                out.append({"title": text})
            continue
        if not isinstance(entry, dict):
            continue
        item: dict[str, Any] = {}
        for key in ("id", "title", "status", "outcome", "category", "issue_type", "updated_at", "state"):
            raw_value = _ci_get(entry, key)
            if raw_value in (None, ""):
                continue
            text = _text(raw_value)
            if text:
                item[key] = text
        labels = _string_list(_ci_get(entry, "labels"))
        if labels:
            item["labels"] = labels
        relations = _string_list(_ci_get(entry, "relation_types"))
        if relations:
            item["relation_types"] = relations
        missing = _ci_get(entry, "missing")
        if isinstance(missing, bool):
            item["missing"] = missing
        for key in ("href", "url", "link"):
            raw_value = _ci_get(entry, key)
            if raw_value:
                href = safe_http_url(raw_value)
                if href:
                    item["href"] = href
                else:
                    ref = _plain_reference(raw_value)
                    if ref:
                        item["reference"] = ref
                break
        if item:
            out.append(item)
    return out


def _normalize_collaborator_position(raw: Any) -> dict[str, Any] | None:
    if isinstance(raw, str):
        text = sanitize_text(raw)
        return {"summary": text} if text else None
    if not isinstance(raw, dict):
        return None
    out: dict[str, Any] = {}
    for key in (
        "target",
        "target_kind",
        "target_alias",
        "target_title",
        "role",
        "summary",
        "open_question",
        "call_for_evidence",
        "uncertainty",
        "founder_direction",
        "round_key",
        "created_at",
    ):
        value = _ci_get(raw, key)
        if value in (None, ""):
            continue
        text = _text(value)
        if text:
            out[key] = text
    position = _normalize_position(_ci_get(raw, "position"))
    out["position"] = position
    take = _normalize_take(_ci_get(raw, "take"))
    out["take"] = take
    relayed_from = _text(_ci_get(raw, "relayed_from")) or None
    out["provenance"] = _normalize_provenance(_ci_get(raw, "provenance"), relayed_from)
    if relayed_from:
        out["relayed_from"] = relayed_from
    for key in ("revision", "comment_revision"):
        value = _int_or_none(_ci_get(raw, key))
        if value is not None:
            out[key] = value
    evidence = _normalize_text_items(_ci_get(raw, "evidence"))
    if evidence:
        out["evidence"] = evidence
    authority = _normalize_text_items(
        _as_list(_ci_get(raw, "authority_references"))
        + _as_list(_ci_get(raw, "authority_ref"))
    )
    if authority:
        out["authority_references"] = authority
    return out


def _collaborator_capability(available: bool, reason: str | None = None) -> dict[str, Any]:
    """Honest capability state; never inferred from alias, app or model."""
    if not available:
        return {
            "capability": "unavailable",
            "capability_label": "Unavailable",
            "capability_reason": _safe_reason_code(reason, "collaborator_unavailable"),
            "live_chat_enabled": False,
            "handoff": {
                "label": "Capability unavailable",
                "instructions": UNAVAILABLE_HANDOFF_INSTRUCTIONS,
            },
        }
    return {
        "capability": "board-only",
        "capability_label": "Board-only",
        "capability_reason": None,
        "live_chat_enabled": False,
        "handoff": {
            "label": "Continue in native Desktop app",
            "instructions": NATIVE_HANDOFF_INSTRUCTIONS,
        },
    }


def _role_obligations_from_data(obligations_data: Any, role: str) -> list[dict[str, Any]]:
    if not isinstance(obligations_data, dict):
        return []
    rows = _as_list(_ci_get(obligations_data, "obligations"))
    if not rows:
        for section in _sections(obligations_data):
            for topic in _as_list(_ci_get(section, "topics")):
                if isinstance(topic, dict):
                    rows.extend(_as_list(_ci_get(topic, "obligations")))
    out: list[dict[str, Any]] = []
    for entry in rows:
        item = _normalize_obligation(entry)
        if item and (item.get("role") == role or item.get("participant") == role):
            out.append(item)
    return out


def _empty_collaborator(role: str, display: str, reason: str | None) -> dict[str, Any]:
    role_text = _text(role) or sanitize_text(role)
    display_text = _text(display) or role_text
    capability = _collaborator_capability(False, reason)
    return {
        "role": role_text,
        "display": display_text,
        "slot": "",
        "agent": "",
        "harness": "",
        "available": False,
        "reason": capability["capability_reason"],
        "bound": None,
        "ambiguous": None,
        "state": "unavailable",
        "capability": capability["capability"],
        "capability_label": capability["capability_label"],
        "capability_reason": capability["capability_reason"],
        "live_chat_enabled": False,
        "handoff": capability["handoff"],
        "current_conversation": None,
        "conversation_history": [],
        "replaced_conversations": [],
        "positions": [],
        "evidence": [],
        "open_obligations": [],
        "open_questions": [],
        "history_count": 0,
        "replaced_count": 0,
    }


def _normalize_collaborator(
    role: str,
    display: str,
    data: Any,
    *,
    reason: str | None = None,
    obligations_data: Any = None,
) -> dict[str, Any]:
    if not isinstance(data, dict) or reason is not None:
        return _empty_collaborator(role, display, reason or "collaborator_unavailable")
    sections = _sections(data)

    def pick(*keys: str) -> Any:
        return _pick(sections, *keys)

    role_text = _text(role) or sanitize_text(role)
    display_text = _text(pick("display", "name")) or _text(display) or role_text
    history = [
        item
        for item in (_normalize_conversation(entry) for entry in _as_list(pick("conversation_history", "conversations")))
        if item
    ]
    current_raw = pick("current_conversation")
    current = _normalize_conversation(current_raw) if isinstance(current_raw, dict) else None
    if current is None:
        active = [entry for entry in history if entry.get("is_current")]
        if len(active) == 1:
            current = active[0]
    replaced = [
        item
        for item in (
            _normalize_conversation(entry)
            for entry in _as_list(pick("replaced_conversations", "prior_conversations"))
        )
        if item
    ]
    if not replaced:
        replaced = [entry for entry in history if not entry.get("is_current")]
    if not history:
        history = ([current] if current else []) + replaced

    positions = [
        item
        for item in (
            _normalize_collaborator_position(entry)
            for entry in _as_list(pick("positions", "prior_positions"))
        )
        if item
    ]
    evidence = _normalize_text_items(pick("evidence"))
    obligations = _merge_items(
        [
            item
            for item in (_normalize_obligation(entry) for entry in _as_list(pick("obligations")))
            if item
        ],
        _role_obligations_from_data(obligations_data, role_text),
        ("topic", "source", "kind", "round_key", "role", "state"),
    )
    open_obligations = _merge_items(
        _obligation_union(
            sections,
            "open_obligations",
            "outstanding_obligations",
            "unanswered_obligations",
        ),
        [row for row in obligations if row.get("outstanding") or row.get("missing")],
        OBLIGATION_KEY_FIELDS,
    )
    if not open_obligations:
        open_obligations = [row for row in obligations if row.get("outstanding") or row.get("missing")]
    open_questions = _dedupe_texts(
        [_first_item_text(item) for item in _normalize_text_items(pick("open_questions", "open_question"))]
        + [str(position.get("open_question") or "") for position in positions]
        + [str(row.get("question") or "") for row in open_obligations]
    )
    bound = _bool_or_none(pick("bound"))
    ambiguous = _bool_or_none(pick("ambiguous"))
    active_count = len([entry for entry in history if entry.get("is_current")])
    if bound is None:
        bound = active_count == 1
    if ambiguous is None:
        ambiguous = active_count > 1
    state = _text(pick("state"))
    if not state:
        state = "ambiguous" if ambiguous else ("bound" if bound else "unbound")
    capability = _collaborator_capability(True)
    history_count = _int_or_none(pick("history_count"))
    if history_count is None:
        history_count = len(history)
    replaced_count = _int_or_none(pick("replaced_count"))
    if replaced_count is None:
        replaced_count = len(replaced)
    return {
        "role": role_text,
        "display": display_text,
        "slot": _text(pick("slot")),
        "agent": _text(pick("agent")),
        "harness": _text(pick("harness")),
        "available": True,
        "reason": None,
        "bound": bound,
        "ambiguous": ambiguous,
        "state": state,
        "capability": capability["capability"],
        "capability_label": capability["capability_label"],
        "capability_reason": capability["capability_reason"],
        "live_chat_enabled": False,
        "handoff": capability["handoff"],
        "current_conversation": current,
        "conversation_history": history,
        "replaced_conversations": replaced,
        "positions": positions,
        "evidence": evidence,
        "open_obligations": open_obligations,
        "open_questions": open_questions,
        "history_count": history_count,
        "replaced_count": replaced_count,
    }


def _normalize_dissent_items(value: Any) -> list[Any]:
    out: list[Any] = []
    for entry in _as_list(value):
        if isinstance(entry, dict):
            if any(
                _ci_has(entry, key)
                for key in ("position", "capture_key", "role", "actor", "model", "take", "provenance")
            ):
                item = _normalize_capture(entry)
            else:
                item = _normalize_item(entry)
        elif isinstance(entry, str):
            item = sanitize_text(entry)
        else:
            item = None
        if item:
            out.append(item)
    return out


def _normalize_late_correction(raw: Any) -> dict[str, Any] | None:
    if isinstance(raw, str):
        text = sanitize_text(raw)
        return {"summary": text} if text else None
    if not isinstance(raw, dict):
        return None
    out: dict[str, Any] = {}
    for key in ("source", "role", "participant", "summary", "reason", "key"):
        value = _ci_get(raw, key)
        if value in (None, ""):
            continue
        text = _text(value)
        if text:
            out[key] = text
    position_raw = _ci_get(raw, "position")
    if position_raw is not None:
        out["position"] = _normalize_position(position_raw)
    revision = _int_or_none(_ci_get(raw, "revision"))
    if revision is not None:
        out["revision"] = revision
    return out or None


def _empty_forum(reason: str, observed: str, since_revision: int | None) -> dict[str, Any]:
    return {
        "available": False,
        "reason": _safe_reason_code(reason, "helper_failed"),
        "observed_at": observed,
        "schema": FORUM_SCHEMA,
        "checkpoint": since_revision,
        "explicit_checkpoint": None,
        "review_checkpoint": None,
        "original_question": "",
        "current_synthesis": None,
        "synthesis": None,
        "through_revision": None,
        "revisions_since_checkpoint": [],
        "captures_since_checkpoint": [],
        "syntheses_since_checkpoint": [],
        "dissent": [],
        "disagreements": [],
        "calls_for_evidence": [],
        "obligations": [],
        "unanswered_obligations": [],
        "outstanding_obligations": [],
        "role_obligations": [],
        "unanswered_role_obligations": [],
        "missing_roles": [],
        "missing_slots": [],
        "role_states": [],
        "authoritative_decisions": [],
        "decision_references": [],
        "authority_references": [],
        "linked_outcomes": [],
        "implementation_outcomes": [],
        "experiment_outcomes": [],
        "accepted_outcomes": [],
        "post_synthesis_changes": False,
        "late_corrections": [],
        "cursor_status": "",
        "cursor": None,
        "state_hash": "",
        "flags": {},
        "state": {},
        "source": None,
        "personal_unread": None,
        "wake_delivery": None,
        "read_only": True,
        "non_dispatching": True,
        "zero_inference": True,
    }


def _normalize_forum(
    catchup_data: Any,
    obligations_data: Any,
    *,
    reason: str | None = None,
    observed: str | None = None,
    since_revision: int | None = None,
) -> dict[str, Any]:
    observed_value = observed or observed_at()
    if reason is not None:
        return _empty_forum(reason, observed_value, since_revision)
    if not isinstance(catchup_data, dict):
        return _empty_forum("invalid_json", observed_value, since_revision)
    cp_sections = _sections(catchup_data)
    ob_sections = _sections(obligations_data) if isinstance(obligations_data, dict) else []

    def cp_pick(*keys: str) -> Any:
        return _pick(cp_sections, *keys)

    def ob_pick(*keys: str) -> Any:
        return _pick(ob_sections, *keys)

    original_raw = cp_pick("original_question", "question")
    if isinstance(original_raw, dict):
        original_question = _first_item_text(_normalize_item(original_raw))
    else:
        original_question = _text(original_raw)
    current_synthesis = _normalize_synthesis(cp_pick("current_synthesis"))
    synthesis = _normalize_synthesis(cp_pick("synthesis")) or current_synthesis
    if current_synthesis is None:
        current_synthesis = synthesis
    through_revision = _int_or_none(cp_pick("through_revision", "synthesis_through_revision"))
    if through_revision is None and current_synthesis:
        through_revision = current_synthesis.get("through")
    revisions_since = _unique_items(
        [
            item
            for item in (
                _normalize_item(entry)
                for entry in _list_union(cp_sections, "revisions_since_checkpoint", "new_history")
            )
            if item
        ]
    )
    captures_since = _unique_items(
        [
            item
            for item in (
                _normalize_capture(entry)
                for entry in _list_union(cp_sections, "captures_since_checkpoint", "new_captures")
            )
            if item
        ]
    )
    syntheses_since = _unique_items(
        [
            item
            for item in (
                _normalize_synthesis(entry)
                for entry in _list_union(cp_sections, "syntheses_since_checkpoint", "new_syntheses")
            )
            if item
        ]
    )
    dissent = _normalize_dissent_items(cp_pick("dissent"))
    for item in _normalize_dissent_items(cp_pick("disagreements")):
        if item not in dissent:
            dissent.append(item)
    calls_for_evidence = _unique_items(
        _text_union(cp_sections, "calls_for_evidence", "evidence_calls")
        + _text_union(ob_sections, "calls_for_evidence", "evidence_calls")
    )
    obligations = _merge_items(
        _obligation_union(cp_sections, "obligations"),
        _obligation_union(ob_sections, "obligations"),
        OBLIGATION_KEY_FIELDS,
    )
    unanswered = _merge_items(
        _obligation_union(cp_sections, "unanswered_obligations", "outstanding_obligations"),
        _obligation_union(ob_sections, "unanswered_obligations", "outstanding_obligations"),
        OBLIGATION_KEY_FIELDS,
    )
    if not unanswered:
        unanswered = [row for row in obligations if row.get("outstanding") or row.get("missing")]
    role_obligations = _merge_items(
        _obligation_union(cp_sections, "role_obligations"),
        _obligation_union(ob_sections, "role_obligations"),
        OBLIGATION_KEY_FIELDS,
    )
    unanswered_role = _merge_items(
        _obligation_union(cp_sections, "unanswered_role_obligations"),
        _obligation_union(ob_sections, "unanswered_role_obligations"),
        OBLIGATION_KEY_FIELDS,
    )
    if not unanswered_role:
        unanswered_role = [row for row in role_obligations if row.get("outstanding") or row.get("missing")]
    missing_roles = _dedupe_texts(_string_list(cp_pick("missing_roles")) + _string_list(ob_pick("missing_roles")))
    missing_slots = _dedupe_texts(_string_list(cp_pick("missing_slots")) + _string_list(ob_pick("missing_slots")))
    role_states = _merge_role_states(
        [
            item
            for item in (
                _normalize_role_state(entry)
                for entry in _list_union(cp_sections, "role_states")
            )
            if item
        ],
        [
            item
            for item in (
                _normalize_role_state(entry)
                for entry in _list_union(ob_sections, "role_states")
            )
            if item
        ],
    )
    authoritative = _merge_ref_items(
        _ref_union(
            cp_sections,
            "authoritative_decisions",
            "decision_references",
            "authority_references",
        ),
        _ref_union(
            ob_sections,
            "authoritative_decisions",
            "decision_references",
            "authority_references",
        ),
    )
    linked_outcomes = _normalize_outcome_items(cp_pick("linked_outcomes"))
    if not linked_outcomes:
        linked_outcomes = _normalize_outcome_items(ob_pick("linked_outcomes"))
    implementation_outcomes = _normalize_outcome_items(cp_pick("implementation_outcomes"))
    experiment_outcomes = _normalize_outcome_items(cp_pick("experiment_outcomes"))
    accepted_outcomes = collect_accepted_outcomes(catchup_data)
    post_raw = cp_pick("post_synthesis_changes")
    post_synthesis = cp_pick("post_synthesis")
    post_changes: bool | None
    if isinstance(post_raw, dict):
        post_synthesis = post_raw
        post_changes = _bool_or_none(_ci_get(post_raw, "post_synthesis_changes"))
    else:
        post_changes = _bool_or_none(post_raw)
    late_corrections = [
        item
        for item in (
            _normalize_late_correction(entry)
            for entry in _as_list(cp_pick("late_corrections"))
        )
        if item
    ]
    if isinstance(post_synthesis, dict) and not late_corrections:
        late_corrections = [
            item
            for item in (
                _normalize_late_correction(entry)
                for entry in _as_list(_ci_get(post_synthesis, "late_corrections"))
            )
            if item
        ]
    if post_changes is None:
        if isinstance(post_synthesis, dict):
            post_changes = _bool(_ci_get(post_synthesis, "post_synthesis_changes"))
        else:
            post_changes = bool(late_corrections)
    cursor = _normalize_plain_dict(
        cp_pick("cursor", "cursor_recovery"),
        string_keys=("status", "action", "reason", "source"),
        int_keys=("requested_checkpoint", "effective_checkpoint", "revision", "source_revision"),
        bool_keys=("stale", "recovered"),
        list_keys=("duplicate_events", "duplicate_comment_ids", "revision_gaps"),
    )
    cursor_status = _text(cp_pick("cursor_status")) or str((cursor or {}).get("status") or "")
    cursor_status = cursor_status.lower()
    checkpoint = _int_or_none(cp_pick("checkpoint", "effective_checkpoint"))
    if checkpoint is None:
        checkpoint = since_revision
    explicit_checkpoint = _int_or_none(cp_pick("explicit_checkpoint"))
    schema_raw = _text(cp_pick("projection_schema", "schema"))
    schema = schema_raw if re.fullmatch(r"[a-z0-9-]{1,64}", schema_raw) else FORUM_SCHEMA
    flags = _normalize_plain_dict(
        cp_pick("flags"),
        string_keys=("mode",),
        bool_keys=(
            "post_synthesis_changes",
            "missing_obligations",
            "duplicate_events",
            "stale_cursor",
            "read_only",
            "non_dispatching",
        ),
        list_keys=("missing_roles", "missing_slots"),
    ) or {}
    flags["read_only"] = True
    flags["non_dispatching"] = True
    wake_delivery = _normalize_plain_dict(
        cp_pick("wake_delivery"),
        string_keys=("default", "state", "reason", "status", "requested", "delivery"),
        int_keys=("revision", "count"),
        bool_keys=("delivered", "requested", "opt_in", "enabled"),
    )
    personal_unread_raw = cp_pick("personal_unread")
    if isinstance(personal_unread_raw, dict):
        personal_unread: Any = _normalize_plain_dict(
            personal_unread_raw,
            string_keys=("role", "state", "status", "reason"),
            int_keys=("checkpoint", "revision", "count", "unread_count"),
            bool_keys=("unread", "available", "has_unread"),
            list_keys=("revisions",),
        )
    else:
        personal_unread = _int_or_none(personal_unread_raw)
    source = _normalize_plain_dict(
        cp_pick("source"),
        string_keys=("owner", "record", "target"),
        int_keys=("revision",),
    )
    state_hash = _text(cp_pick("state_hash", "state_fingerprint"))
    review_checkpoint_raw = cp_pick("review_checkpoint")
    if review_checkpoint_raw is None:
        state_section = _ci_get(catchup_data, "state")
        if isinstance(state_section, dict):
            review_checkpoint_raw = _ci_get(state_section, "review_checkpoint")
    review_checkpoint = _review_checkpoint_value(review_checkpoint_raw)
    state = {
        "personal_unread": personal_unread,
        "review_checkpoint": review_checkpoint,
        "outstanding_role_obligations": unanswered_role,
        "outstanding_obligations": unanswered,
        "wake_delivery": wake_delivery,
        "cursor": cursor,
        "post_synthesis_changes": bool(post_changes),
        "missing_roles": missing_roles,
        "missing_slots": missing_slots,
    }
    return {
        "available": True,
        "reason": None,
        "observed_at": observed_value,
        "schema": schema,
        "checkpoint": checkpoint,
        "explicit_checkpoint": explicit_checkpoint,
        "review_checkpoint": review_checkpoint,
        "original_question": original_question,
        "current_synthesis": current_synthesis,
        "synthesis": synthesis,
        "through_revision": through_revision,
        "revisions_since_checkpoint": revisions_since,
        "captures_since_checkpoint": captures_since,
        "syntheses_since_checkpoint": syntheses_since,
        "dissent": dissent,
        "disagreements": dissent,
        "calls_for_evidence": calls_for_evidence,
        "obligations": obligations,
        "unanswered_obligations": unanswered,
        "outstanding_obligations": unanswered,
        "role_obligations": role_obligations,
        "unanswered_role_obligations": unanswered_role,
        "missing_roles": missing_roles,
        "missing_slots": missing_slots,
        "role_states": role_states,
        "authoritative_decisions": authoritative,
        "decision_references": authoritative,
        "authority_references": authoritative,
        "linked_outcomes": linked_outcomes,
        "implementation_outcomes": implementation_outcomes,
        "experiment_outcomes": experiment_outcomes,
        "accepted_outcomes": accepted_outcomes,
        "post_synthesis_changes": bool(post_changes),
        "late_corrections": late_corrections,
        "cursor_status": cursor_status,
        "cursor": cursor,
        "state_hash": state_hash,
        "flags": flags,
        "state": state,
        "source": source,
        "personal_unread": personal_unread,
        "wake_delivery": wake_delivery,
        "read_only": True,
        "non_dispatching": True,
        "zero_inference": True,
    }


# ---------------------------------------------------------------------------
# Topic detail
# ---------------------------------------------------------------------------


def _normalize_topic(
    issue_id: str,
    resume_data: Any,
    participants_data: Any,
    *,
    since_revision: int | None,
    observed: str,
) -> dict[str, Any]:
    resume_sections = _sections(resume_data)
    part_sections = _sections(participants_data)
    sections = resume_sections + part_sections

    def pick(*keys: str) -> Any:
        return _pick(sections, *keys)

    def pick_participant_side(*keys: str) -> Any:
        return _pick(part_sections + resume_sections, *keys)

    syntheses = [
        item
        for item in (_normalize_synthesis(raw) for raw in _as_list(pick("syntheses")))
        if item
    ]
    current_raw = pick("current_synthesis")
    current_synthesis = (
        _normalize_synthesis(current_raw)
        if current_raw is not None
        else (syntheses[-1] if syntheses else None)
    )
    synthesis_raw = pick("synthesis")
    synthesis = _normalize_synthesis(synthesis_raw) if synthesis_raw is not None else current_synthesis

    def capture_list(*keys: str) -> list[dict[str, Any]]:
        raw = pick(*keys)
        return [item for item in (_normalize_capture(entry) for entry in _as_list(raw)) if item]

    captures = capture_list("captures")
    deltas = capture_list("deltas")
    uncovered_deltas = capture_list("uncovered_deltas")
    later_deltas = capture_list("later_deltas")
    new_captures = capture_list("new_captures")
    new_syntheses = [
        item
        for item in (_normalize_synthesis(raw) for raw in _as_list(pick("new_syntheses")))
        if item
    ]

    dissent: list[Any] = []
    for entry in _as_list(pick("dissent")):
        if isinstance(entry, dict):
            if any(
                _ci_has(entry, key)
                for key in ("position", "capture_key", "role", "actor", "model", "take", "provenance")
            ):
                item = _normalize_capture(entry)
            else:
                item = _normalize_item(entry)
        elif isinstance(entry, str):
            item = sanitize_text(entry)
        else:
            item = None
        if item:
            dissent.append(item)

    open_questions = _normalize_text_items(pick("open_questions"))
    uncertainties = _normalize_text_items(pick("uncertainties"))
    evidence = _normalize_text_items(pick("evidence"))

    version_history = [
        item
        for item in (_normalize_item(entry) for entry in _as_list(pick("version_history", "versions", "history")))
        if item
    ]
    history_count = _int_or_none(pick("history_count"))
    if history_count is None:
        history_count = len(version_history)
    revision = _int_or_none(pick("revision"))

    homes = _normalize_ref_items(pick("homes"))
    home_slots = _string_list(pick("home_slots"))
    if not home_slots:
        for home in homes:
            if isinstance(home, dict) and home.get("slot"):
                home_slots.append(home["slot"])

    resume_parts: list[Any] = []
    for section in resume_sections:
        participants_raw = _ci_get(section, "participants")
        if participants_raw is not None:
            resume_parts.extend(_as_entry_list(participants_raw, key_field="role"))
    cmd_parts: list[Any] = []
    for section in part_sections:
        participants_raw = _ci_get(section, "participants")
        if participants_raw is not None:
            cmd_parts.extend(_as_entry_list(participants_raw, key_field="role"))
    merged_parts = _merge_participant_entries(resume_parts, cmd_parts)
    participants = [
        item
        for item in (_normalize_participant(entry, include_topic_fields=True) for entry in merged_parts)
        if item
    ]

    raw_rounds = _as_list(pick_participant_side("rounds"))
    if not raw_rounds:
        raw_rounds = _as_list(pick("rounds"))
    rounds = [item for item in (_normalize_round(entry) for entry in raw_rounds) if item]

    memberships = _normalize_memberships(pick_participant_side("memberships"))
    if not memberships:
        memberships = _normalize_memberships(pick("memberships"))
    invitations = _normalize_invitations(pick_participant_side("invitations"))
    if not invitations:
        invitations = _normalize_invitations(pick("invitations"))
    invitation_state = _normalize_invitation_state(pick_participant_side("invitation_state"))
    if invitation_state is None:
        invitation_state = _normalize_invitation_state(pick("invitation_state"))

    title = _text(pick("title"))
    alias = _text(pick("alias"))
    domain = _text(pick("domain"))
    status = _text(pick("status"))
    dispatch = _bool_or_none(pick("dispatch", "is_dispatch"))

    headline_raw = _text(pick("headline", "plain_headline", "title_plain")) or title
    tldr_raw = _text(pick("tldr", "takeaway", "plain_takeaway", "summary_plain"))
    if not tldr_raw:
        for candidate in (current_synthesis, synthesis):
            if isinstance(candidate, dict):
                tldr_raw = _text(candidate.get("summary") or candidate.get("text"))
                if tldr_raw:
                    break
    if not tldr_raw and captures:
        tldr_raw = _text(captures[-1].get("summary") if isinstance(captures[-1], dict) else "")
    headline = _plain_excerpt(headline_raw, 120) or "Strategy discussion"
    tldr = _plain_excerpt(tldr_raw, 200)
    raw_evidence = pick("evidence")
    source_values: list[Any] = [issue_id, alias, title, headline_raw, tldr_raw, raw_evidence]
    for collection in (evidence, open_questions, uncertainties):
        source_values.extend(collection if isinstance(collection, list) else [])
    for item in captures + syntheses:
        if isinstance(item, dict):
            source_values.extend([item.get("summary"), item.get("evidence")])
    sources_details = _strategy_sources_details(*source_values)

    return {
        "available": True,
        "observed_at": observed,
        "issue_id": sanitize_text(issue_id),
        "title": title,
        "headline": headline,
        "tldr": tldr,
        "sources_details": sources_details,
        "alias": alias,
        "domain": domain,
        "status": status,
        "dispatch": dispatch,
        "revision": revision,
        "since_revision": since_revision,
        "synthesis": synthesis,
        "current_synthesis": current_synthesis,
        "syntheses": syntheses,
        "captures": captures,
        "deltas": deltas,
        "uncovered_deltas": uncovered_deltas,
        "later_deltas": later_deltas,
        "new_captures": new_captures,
        "new_syntheses": new_syntheses,
        "dissent": dissent,
        "open_questions": open_questions,
        "uncertainties": uncertainties,
        "evidence": evidence,
        "version_history": version_history,
        "history_count": history_count,
        "homes": homes,
        "home_slots": home_slots,
        "participants": participants,
        "rounds": rounds,
        "memberships": memberships,
        "invitations": invitations,
        "invitation_state": invitation_state,
        "approval": None,
        "approval_asserted": False,
    }


async def build_topic(cfg: Any, issue_id: str, since_revision: int | None = None) -> dict[str, Any]:
    if not getattr(cfg, "strategy_helper_cmd", None):
        return unavailable("helper_unconfigured")
    if _is_disposable_record(issue_id):
        return unavailable("disposable_record")
    observed = observed_at()
    results = await asyncio.gather(
        _run_helper(cfg, "resume", issue_id, since_revision=since_revision),
        _run_helper(cfg, "participants", issue_id),
        _run_helper(cfg, "catchup", issue_id, since_revision=since_revision),
        _run_helper(cfg, "obligations", issue_id),
        return_exceptions=True,
    )
    resume_data, participants_data, catchup_data, obligations_data = results
    for value in (resume_data, participants_data):
        if isinstance(value, BaseException):
            reason = value.reason if isinstance(value, HelperFailure) else "helper_failed"
            return unavailable(reason)
    forum_reason: str | None = None
    if isinstance(catchup_data, BaseException):
        forum_reason = catchup_data.reason if isinstance(catchup_data, HelperFailure) else "helper_failed"
    elif isinstance(obligations_data, BaseException):
        forum_reason = obligations_data.reason if isinstance(obligations_data, HelperFailure) else "helper_failed"
    forum = _normalize_forum(
        None if isinstance(catchup_data, BaseException) else catchup_data,
        None if isinstance(obligations_data, BaseException) else obligations_data,
        reason=forum_reason,
        observed=observed,
        since_revision=since_revision,
    )
    payload = _normalize_topic(
        issue_id,
        resume_data,
        participants_data,
        since_revision=since_revision,
        observed=observed,
    )
    payload["forum"] = forum
    payload["accepted_outcomes"] = collect_accepted_outcomes(
        None if isinstance(catchup_data, BaseException) else catchup_data
    )
    return payload


# ---------------------------------------------------------------------------
# Cross-domain decisions index
# ---------------------------------------------------------------------------


def _slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return slug or "entry"


def _split_table_row(line: str) -> list[str]:
    raw = line.strip()
    if raw.startswith("|"):
        raw = raw[1:]
    if raw.endswith("|"):
        raw = raw[:-1]
    return [cell.strip() for cell in raw.split("|")]


def _strip_markdown_wrappers(text: str) -> str:
    value = text.strip()
    changed = True
    while changed and value:
        changed = False
        for marker in ("**", "__", "`", "*", "_"):
            if value.startswith(marker) and len(value) > len(marker) and value[len(marker)].isspace():
                value = value[len(marker) :].lstrip()
                changed = True
                break
        if changed:
            continue
        for marker in ("**", "__", "`", "*", "_"):
            if value.startswith(marker):
                rest = value[len(marker) :]
                end = rest.find(marker)
                if end >= 0:
                    after = rest[end + len(marker) :]
                    if not after or after[:1].isspace() or after[0] in "—–-:,.;()[]":
                        value = (rest[:end] + after).strip()
                    else:
                        value = rest.strip()
                else:
                    value = rest.strip()
                changed = True
                break
        if changed:
            continue
        for marker in ("**", "__", "`", "*", "_"):
            if value.endswith(marker) and value.count(marker) % 2 == 1:
                value = value[: -len(marker)].rstrip()
                changed = True
                break
    return value


def _clean_markdown_value(value: Any) -> str:
    return _strip_markdown_wrappers(sanitize_text(value))


def _normalize_status(raw: Any) -> str:
    text = _clean_markdown_value(raw).lower()
    text = text.lstrip("-:—– ")
    if re.match(r"accepted\b", text):
        return "accepted"
    if re.match(r"superseded\b", text):
        return "superseded"
    if re.match(r"proposal\b", text):
        return "proposal"
    return "unknown"


def _safe_bead_reference(value: Any) -> str | None:
    text = _clean_markdown_value(value)
    if not text:
        return None
    # Markdown prose commonly ends a reference with sentence punctuation
    # ("Reference bead: id."). Drop one trailing sentence mark, then reject
    # path-like or malformed ids instead of guessing.
    if text[-1] in ".,;:!?":
        text = text[:-1].rstrip()
    if not text or ".." in text or text.endswith("."):
        return None
    if BEAD_REFERENCE_RE.fullmatch(text):
        return text
    return None


def _normalize_disposition(raw: Any) -> str:
    text = _clean_markdown_value(raw).lower()
    text = text.lstrip("-:—– ")
    if not text:
        return "unknown"
    if re.match(r"not[\s_-]+applicable\b", text):
        return "not applicable"
    if re.match(r"n\s*[./]?\s*a(?:\b|$)", text):
        return "not applicable"
    for token in ("adopted", "adapted", "rejected"):
        if re.match(rf"{token}\b", text):
            return token
    if re.match(r"unknown\b", text):
        return "unknown"
    return DISPOSITIONS.get(text, "unknown")


def _normalize_version_text(raw: Any) -> str | None:
    text = _clean_markdown_value(raw)
    if not text:
        return None
    match = re.match(
        r"(?:(?:version|pinned(?:\s+(?:source\s+)?version)?)\s*[:=]?\s*)?[`*_]*([A-Za-z0-9][A-Za-z0-9._-]*)",
        text,
        re.IGNORECASE,
    )
    if match:
        return _text(match.group(1)) or None
    hint = VERSION_HINT_RE.search(text)
    if hint:
        return _text(hint.group(1)) or None
    return _text(text) or None


def _parse_source(raw_source: Any, raw_version: Any = None) -> dict[str, Any]:
    label = ""
    href: str | None = None
    reference: str | None = None
    version = _normalize_version_text(raw_version) if raw_version not in (None, "") else None
    if isinstance(raw_source, str):
        source = _clean_markdown_value(raw_source)
        match = MD_LINK_RE.search(source)
        if match:
            label = sanitize_text(match.group(1))
            target = match.group(2).strip()
            href = safe_http_url(target)
            if not href:
                ref = sanitize_text(target)
                if ref and ref != "[redacted-path]":
                    reference = ref
            remainder = (source[: match.start()] + " " + source[match.end() :]).strip()
            if not version:
                hint = VERSION_HINT_RE.search(source) or VERSION_HINT_RE.search(remainder)
                if hint:
                    version = _text(hint.group(1)) or None
            label = TRAILING_VERSION_RE.sub("", label).strip()
        else:
            href = safe_http_url(source)
            if href:
                label = href
            else:
                label = _sanitize_markdown_links(source)
                if not version:
                    hint = VERSION_HINT_RE.search(source)
                    if hint:
                        version = _text(hint.group(1)) or None
                label = TRAILING_VERSION_RE.sub("", label).strip()
    return {"label": label, "href": href, "version": version, "reference": reference}


def _entry_meta(lines: list[str]) -> tuple[dict[str, list[str]], list[list[str]], list[str]]:
    meta: dict[str, list[str]] = {}
    tables: list[list[str]] = []
    warnings: list[str] = []
    table_block: list[str] = []
    current_key = ""
    known_keys = {
        "status",
        "source",
        "source_label",
        "source_href",
        "source_url",
        "source_version",
        "pinned_source_version",
        "pinned_version",
        "version",
        "what_it_decides",
        "decides",
        "decision",
        "what_it_proposes",
        "proposes",
        "proposal",
        "what",
        "summary",
        "description",
        "evidence",
        "status_change_rule",
        "change_rule",
        "rule",
        "title",
        "reference_bead",
        "reference_bead_id",
        "bead",
        "bead_id",
        "unknowns",
        "unknown",
        "open_questions",
    }

    def flush_table() -> None:
        nonlocal table_block
        if table_block:
            tables.append(table_block)
            table_block = []

    def normalize_key(raw_key: str) -> str:
        return re.sub(r"[^a-z0-9]+", "_", _clean_markdown_value(raw_key).lower()).strip("_")

    def append_value(key: str, raw_value: Any, *, continuation: bool = False) -> None:
        cleaned = _clean_markdown_value(raw_value)
        if continuation and meta.get(key):
            previous = meta[key][-1]
            meta[key][-1] = f"{previous} {cleaned}".strip() if cleaned else previous
            return
        if cleaned:
            meta.setdefault(key, []).append(cleaned)
        elif not continuation:
            meta.setdefault(key, []).append("")

    for line in lines:
        stripped = line.strip()
        if stripped.startswith("|") or (stripped.count("|") >= 2 and not stripped.startswith("#")):
            table_block.append(line)
            current_key = ""
            continue
        flush_table()
        if not stripped:
            current_key = ""
            continue
        indented = bool(line[:1].isspace())
        bullet = BULLET_PREFIX_RE.match(line)
        body = bullet.group(1).strip() if bullet else stripped
        if current_key and indented:
            if bullet and current_key in {"evidence", "unknowns", "unknown", "open_questions"}:
                cleaned = _clean_markdown_value(body)
                if cleaned:
                    meta.setdefault(current_key, []).append(cleaned)
                continue
            match = META_LINE_RE.match(body)
            if match:
                key = normalize_key(match.group(1))
                if key in known_keys:
                    append_value(key, match.group(2))
                    current_key = key
                    continue
            append_value(current_key, body, continuation=True)
            continue
        match = META_LINE_RE.match(body)
        if match:
            key = normalize_key(match.group(1))
            if not key:
                continue
            append_value(key, match.group(2))
            current_key = key
        elif bullet and current_key in {"evidence", "unknowns", "unknown", "open_questions"}:
            cleaned = _clean_markdown_value(body)
            if cleaned:
                meta.setdefault(current_key, []).append(cleaned)
        else:
            current_key = ""
    flush_table()
    return meta, tables, warnings


def _parse_index_domains(tables: list[list[str]], warnings: list[str], entry_id: str) -> list[dict[str, Any]]:
    domains: list[dict[str, Any]] = []
    for block in tables:
        rows = [_split_table_row(line) for line in block if line.strip()]
        if not rows:
            continue
        header_map: dict[str, int] = {}
        data_start = 0
        sep_cells = [cell.strip() for cell in rows[1]] if len(rows) >= 2 else []
        if sep_cells and all(re.fullmatch(r":?-{2,}:?", cell) for cell in sep_cells if cell) and any(sep_cells):
            for idx, cell in enumerate(rows[0]):
                name = cell.strip().lower().strip("*_ `")
                if "domain" in name:
                    header_map.setdefault("domain", idx)
                elif "disposition" in name or name == "status":
                    header_map.setdefault("disposition", idx)
                elif "evidence" in name:
                    header_map.setdefault("pinned_evidence", idx)
                elif "owner" in name or "durable" in name or "pointer" in name:
                    header_map.setdefault("owner", idx)
                elif "test" in name:
                    header_map.setdefault("smallest_independent_test", idx)
            data_start = 2
        else:
            data_start = 0
        positional = {
            "domain": 0,
            "disposition": 1,
            "pinned_evidence": 2,
            "owner": 3,
            "smallest_independent_test": 4,
        }
        column_map = header_map if "domain" in header_map else positional
        for row in rows[data_start:]:
            if not row or all(not cell.strip() for cell in row):
                continue
            if all(re.fullmatch(r":?-{2,}:?", cell.strip()) for cell in row if cell.strip()):
                continue
            if row[0].strip().lower() in {"domain", "domains"}:
                continue

            def cell(name: str) -> str:
                idx = column_map.get(name)
                if idx is None or idx >= len(row):
                    return ""
                return row[idx]

            domain = _sanitize_markdown_links(_strip_markdown_wrappers(cell("domain")))
            if not domain:
                continue
            disposition = _normalize_disposition(cell("disposition"))
            pinned_evidence = _sanitize_markdown_links(
                _strip_markdown_wrappers(cell("pinned_evidence"))
            )
            owner = _sanitize_markdown_links(_strip_markdown_wrappers(cell("owner")))
            test = _sanitize_markdown_links(_strip_markdown_wrappers(cell("smallest_independent_test")))
            if len(row) < 5 or not cell("disposition").strip():
                warnings.append(f"{entry_id}: malformed domain row for {domain}")
            domains.append(
                {
                    "domain": domain,
                    "disposition": disposition,
                    "pinned_evidence": pinned_evidence,
                    "owner": owner,
                    "owner_reference": owner,
                    "smallest_independent_test": test,
                }
            )
    return domains


def parse_decisions_index(text: str) -> tuple[list[dict[str, Any]], list[str]]:
    warnings: list[str] = []
    if not isinstance(text, str):
        return [], ["no_entries"]
    lines = text.splitlines()
    raw_entries: list[tuple[int, str, list[str]]] = []
    current: tuple[int, str, list[str]] | None = None
    current_level = 0
    for line in lines:
        heading = HEADING_RE.match(line)
        if heading:
            level = len(heading.group(1))
            heading_text = heading.group(2).strip()
            if XD_ID_RE.search(heading_text):
                if current is not None:
                    raw_entries.append(current)
                current = (level, heading_text, [])
                current_level = level
            elif current is not None and level <= current_level:
                raw_entries.append(current)
                current = None
            continue
        if current is not None:
            current[2].append(line)
    if current is not None:
        raw_entries.append(current)
    if not raw_entries:
        return [], ["no_entries"]

    entries: list[dict[str, Any]] = []
    seen_anchors: dict[str, int] = {}
    seen_ids: set[str] = set()
    for _level, heading_text, body_lines in raw_entries:
        match = XD_ID_RE.search(heading_text)
        if not match:
            continue
        entry_id = f"XD-{match.group(1)}"
        if entry_id in seen_ids:
            warnings.append(f"{entry_id}: duplicate entry id")
        seen_ids.add(entry_id)
        explicit_anchor = ANCHOR_OVERRIDE_RE.search(heading_text)
        anchor_base = (
            explicit_anchor.group(1)
            if explicit_anchor
            else _slugify(ANCHOR_OVERRIDE_RE.sub("", heading_text))
        )
        if not anchor_base:
            anchor_base = _slugify(entry_id)
        count = seen_anchors.get(anchor_base, 0)
        seen_anchors[anchor_base] = count + 1
        anchor = anchor_base if count == 0 else f"{anchor_base}-{count + 1}"

        meta, tables, meta_warnings = _entry_meta(body_lines)
        warnings.extend(meta_warnings)

        def first(*keys: str) -> str:
            for key in keys:
                values = meta.get(key)
                if values:
                    return values[-1]
            return ""

        def all_values(*keys: str) -> list[str]:
            out: list[str] = []
            for key in keys:
                out.extend(meta.get(key, []))
            return out

        title_raw = ANCHOR_OVERRIDE_RE.sub("", heading_text)
        title_raw = XD_ID_RE.sub("", title_raw)
        title_raw = re.sub(r"^[\s:—–-]+|[\s:—–-]+$", "", title_raw).strip()
        title = _sanitize_markdown_links(first("title") or title_raw)

        status = _normalize_status(first("status"))
        if status == "unknown" and first("status"):
            warnings.append(f"{entry_id}: unknown status")

        source_label_meta = first("source_label")
        source_href_meta = first("source_href", "source_url")
        source_version_meta = first("source_version", "pinned_source_version", "pinned_version", "version")
        raw_source = first("source", "source_link")
        if source_label_meta or source_href_meta:
            label = _sanitize_markdown_links(source_label_meta)
            href = safe_http_url(source_href_meta)
            reference = None
            if source_href_meta and not href:
                plain = _sanitize_markdown_links(source_href_meta)
                if plain and plain != "[redacted-path]":
                    reference = plain
            version = _normalize_version_text(source_version_meta)
            source = {"label": label, "href": href, "version": version, "reference": reference}
        else:
            source = _parse_source(raw_source, source_version_meta)
            if source.get("label"):
                source["label"] = _sanitize_markdown_links(source["label"])

        generic_what = _sanitize_markdown_links(first("what", "summary", "description"))
        decides = _sanitize_markdown_links(first("what_it_decides", "decides", "decision"))
        proposes = _sanitize_markdown_links(first("what_it_proposes", "proposes", "proposal"))
        if not decides and generic_what and status in {"accepted", "unknown"}:
            decides = generic_what
        if not proposes and generic_what and status in {"proposal", "unknown"}:
            proposes = generic_what

        evidence = [_sanitize_markdown_links(item) for item in all_values("evidence")]
        evidence = [item for item in evidence if item]
        unknowns = [_sanitize_markdown_links(item) for item in all_values("unknowns", "unknown", "open_questions")]
        unknowns = [item for item in unknowns if item]
        status_change_rule = _sanitize_markdown_links(
            first("status_change_rule", "change_rule", "rule")
        )
        reference_bead_raw = first("reference_bead", "reference_bead_id", "bead", "bead_id")
        reference_bead = _safe_bead_reference(reference_bead_raw)
        if reference_bead_raw and not reference_bead:
            warnings.append(f"{entry_id}: invalid reference bead")

        domains = _parse_index_domains(tables, warnings, entry_id)
        if not domains:
            warnings.append(f"{entry_id}: no domain rows")

        entries.append(
            {
                "id": entry_id,
                "anchor": anchor,
                "title": title,
                "status": status,
                "source": source,
                "source_label": source.get("label", ""),
                "source_href": source.get("href"),
                "source_version": source.get("version"),
                "source_reference": source.get("reference"),
                "what_it_decides": decides,
                "what_it_proposes": proposes,
                "evidence": evidence,
                "unknowns": unknowns,
                "status_change_rule": status_change_rule,
                "reference_bead": reference_bead,
                "domains": domains,
            }
        )
    return entries, warnings


async def build_index(cfg: Any) -> dict[str, Any]:
    observed = observed_at()
    raw_path = getattr(cfg, "strategy_decisions_index", None)
    if not raw_path:
        return unavailable("index_unconfigured")
    path = Path(raw_path)

    def read_text() -> str:
        try:
            return path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            raise FileNotFoundError(str(exc)) from exc

    try:
        text = await asyncio.to_thread(read_text)
    except FileNotFoundError:
        return unavailable("index_unavailable")

    entries, warnings = parse_decisions_index(text)
    entries = [
        entry
        for entry in entries
        if not _is_disposable_record(
            entry.get("id"),
            entry.get("title"),
            entry.get("source_reference"),
            entry.get("reference_bead"),
        )
    ]
    if not entries and warnings:
        return unavailable("index_malformed")
    return {
        "available": True,
        "observed_at": observed,
        "entries": entries,
        "warnings": warnings,
    }

# ---------------------------------------------------------------------------
# Accepted outcome projection (strategy_outcome_return_v1)
# ---------------------------------------------------------------------------

OUTCOME_ACCEPTANCE_SCHEMA = "strategy_outcome_return_v1"
OUTCOME_ACCEPTED_MARKER = "STRATEGY_OUTCOME_ACCEPTED"
OUTCOME_ACK_MARKER = "STRATEGY_OUTCOME_ACK"
OUTCOME_READ_STATES = ("unread", "reviewed", "review_later")
OUTCOME_LIFECYCLE_STATES = ("closed", "in_progress", "open", "accepted")
OUTCOME_AUTO_ASSESS_COOLDOWN_SECONDS = 900.0
OUTCOME_AUTO_ASSESS_MAX_ATTEMPTS = 3
_OUTCOME_ROUTINE_MODES = frozenset(
    {
        "routine",
        "routine_pr",
        "routine_pr_merge",
        "pr",
        "pr_merge",
        "pr_merged",
        "merge",
        "merged",
        "worker_completion",
        "worker_completed",
        "worker_complete",
        "completion",
        "recoverable_failure",
        "recoverable",
        "transient_failure",
        "retryable_failure",
        "ci_failure",
        "heartbeat",
        "status",
    }
)
_OUTCOME_URGENT_MODES = frozenset(
    {"red_zone_gate", "premise_invalidated", "red_zone", "red_zone_escalation"}
)
_OUTCOME_DEFAULTS: dict[str, Any] = {
    "outcome_key": "",
    "key": "",
    "bead": "",
    "mode": "",
    "acceptor": "",
    "build": "",
    "requested": "",
    "delivered": "",
    "evidence": [],
    "implications": [],
    "notify_roles": [],
    "notify_consent": False,
    "auto_assess": False,
    "actor": "",
    "model": "",
    "at": "",
    "revision": None,
    "outcome_spec_ref": "",
    "project": "",
    "topic": "",
    "bead_status": "",
    "bead_missing": False,
    "read_states": {},
    "reviewed_by": [],
    "review_later_by": [],
    "unread_by": [],
}


def _outcome_flag(value: Any) -> bool:
    """Fail-closed boolean coercion for outcome marker flags.

    Only an explicit boolean true, a nonzero number, or a known truthy token
    enables a flag; every other value (including "revoked", "disabled", "off",
    "denied", empty strings, and arbitrary objects) stays false.
    """
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "y", "on"}
    return False


def _normalize_read_state(value: Any) -> str:
    text = _text(value).lower().replace("-", "_").replace(" ", "_")
    if text in {"review_later", "later", "deferred", "reviewlater"}:
        return "review_later"
    if text in {"reviewed", "review", "read", "done"}:
        return "reviewed"
    if text in {"unread", "new", "open"}:
        return "unread"
    return ""


def _outcome_text_list(value: Any) -> list[str]:
    out: list[str] = []
    for entry in _as_list(value):
        if isinstance(entry, Mapping):
            entry = _ci_get(entry, "text", "summary", "title", "value", "detail") or ""
        text = _text(entry)
        if text and text not in out:
            out.append(text)
    return out


def _outcome_role_list(value: Any) -> list[str]:
    out: list[str] = []
    for entry in _as_list(value):
        if isinstance(entry, Mapping):
            entry = _ci_get(entry, "role", "recipient", "id", "name") or ""
        for part in re.split(r"[,;]+", str(entry or "")):
            text = _text(part)
            if text and text not in out:
                out.append(text)
    return out


def normalize_outcome_acceptance(raw: Any) -> dict[str, Any] | None:
    """Normalize one accepted-outcome record from a projection or marker comment."""
    if not isinstance(raw, Mapping):
        return None
    present: set[str] = set()
    outcome_key = _text(_ci_get(raw, "outcome_key", "key", "outcome", "id"))
    bead = _text(_ci_get(raw, "bead", "bead_id", "issue_id", "reference_bead"))
    if outcome_key:
        present.add("outcome_key")
    if bead:
        present.add("bead")
    if not outcome_key and bead:
        outcome_key = bead
    if not outcome_key:
        return None

    raw_lifecycle = _ci_get(raw, "lifecycle_state")
    lifecycle_state = ""
    if raw_lifecycle is not None:
        present.add("lifecycle_state")
        lifecycle_state = _text(raw_lifecycle).lower().replace("-", "_").replace(" ", "_")

    raw_spec = _ci_get(raw, "outcome_spec_ref", "outcome_spec", "spec_ref", "outcome_spec_link")
    spec_ref = ""
    if isinstance(raw_spec, Mapping):
        spec_ref = _text(_ci_get(raw_spec, "ref", "reference", "id", "bead", "link"))
    else:
        spec_ref = _text(raw_spec)
    if raw_spec is not None:
        present.add("outcome_spec_ref")

    raw_read_states = _ci_get(raw, "read_states", "readers")
    read_states: dict[str, str] = {}
    if isinstance(raw_read_states, Mapping):
        for reader, state in raw_read_states.items():
            r = _text(reader).lower()
            s = _normalize_read_state(state)
            if r and s:
                read_states[r] = s
        present.add("read_states")

    def _by_list(key: str) -> list[str]:
        raw_value = _ci_get(raw, key)
        if raw_value is None:
            return []
        present.add(key)
        return [str(x).strip().lower() for x in _outcome_text_list(raw_value) if str(x).strip()]

    reviewed_by = _by_list("reviewed_by")
    review_later_by = _by_list("review_later_by")
    unread_by = _by_list("unread_by")

    field_sources: dict[str, tuple[str, ...]] = {
        "mode": ("mode", "beads_mode", "outcome_mode"),
        "acceptor": ("acceptor", "accepted_by"),
        "build": ("build", "build_ref", "sha"),
        "requested": ("requested", "experiment_requested"),
        "delivered": ("delivered",),
        "actor": ("actor",),
        "model": ("model",),
        "at": ("at", "accepted_at", "timestamp", "created_at"),
        "bead_status": ("bead_status", "status"),
        "project": ("project", "project_id", "home", "home_id"),
        "topic": ("topic", "topic_id"),
    }
    values: dict[str, Any] = {}
    for field, keys in field_sources.items():
        raw_value = _ci_get(raw, *keys)
        if raw_value is not None:
            present.add(field)
        if field == "bead_status":
            values[field] = _text(raw_value).lower()
        else:
            values[field] = _text(raw_value)

    bool_fields: dict[str, tuple[str, ...]] = {
        "notify_consent": ("notify_consent", "consent"),
        "auto_assess": ("auto_assess",),
        "bead_missing": ("bead_missing",),
    }
    for field, keys in bool_fields.items():
        raw_value = _ci_get(raw, *keys)
        if raw_value is not None:
            present.add(field)
        values[field] = _outcome_flag(raw_value)

    for field, keys in (
        ("evidence", ("evidence",)),
        ("implications", ("implications",)),
    ):
        raw_value = _ci_get(raw, *keys)
        if raw_value is not None:
            present.add(field)
        values[field] = _outcome_text_list(raw_value)

    raw_roles = _ci_get(raw, "notify_roles", "notify_role", "roles")
    if raw_roles is not None:
        present.add("notify_roles")
    values["notify_roles"] = _outcome_role_list(raw_roles)

    raw_revision = _ci_get(raw, "revision")
    if raw_revision is not None:
        present.add("revision")
    values["revision"] = _int_or_none(raw_revision)

    normalized: dict[str, Any] = {
        "outcome_key": outcome_key,
        "key": outcome_key,
        "bead": bead or outcome_key,
        "mode": values.get("mode", ""),
        "acceptor": values.get("acceptor", ""),
        "build": values.get("build", ""),
        "requested": values.get("requested", ""),
        "delivered": values.get("delivered", ""),
        "evidence": values.get("evidence", []),
        "implications": values.get("implications", []),
        "notify_roles": values.get("notify_roles", []),
        "notify_consent": bool(values.get("notify_consent")),
        "auto_assess": bool(values.get("auto_assess")),
        "actor": values.get("actor", ""),
        "model": values.get("model", ""),
        "at": values.get("at", ""),
        "revision": values.get("revision"),
        "outcome_spec_ref": spec_ref,
        "project": values.get("project", ""),
        "topic": values.get("topic", ""),
        "lifecycle_state": lifecycle_state,
        "bead_status": values.get("bead_status", ""),
        "bead_missing": bool(values.get("bead_missing")),
        "read_states": read_states,
        "reviewed_by": reviewed_by,
        "review_later_by": review_later_by,
        "unread_by": unread_by,
        "_present": tuple(sorted(present)),
    }
    return normalized


def _merge_outcome_entries(existing: dict[str, Any], new: dict[str, Any]) -> dict[str, Any]:
    merged = dict(existing)
    present = set(existing.get("_present") or ()) | set(new.get("_present") or ())
    new_present = set(new.get("_present") or ())
    for field, value in new.items():
        if field in {"_present", "outcome_key", "key"}:
            continue
        if field not in new_present:
            continue
        if field in {"evidence", "implications", "notify_roles", "reviewed_by", "review_later_by", "unread_by"}:
            combined = list(merged.get(field) or [])
            for item in value or []:
                if item not in combined:
                    combined.append(item)
            merged[field] = combined
        elif field == "read_states":
            states = dict(merged.get(field) or {})
            states.update(value or {})
            merged[field] = states
        elif field == "lifecycle_state" and not value:
            continue
        else:
            merged[field] = value
    merged["_present"] = tuple(sorted(present))
    return merged


def _outcome_raw_list(payload: Any, depth: int = 0) -> list[dict[str, Any]]:
    if depth > 4:
        return []
    out: list[dict[str, Any]] = []
    if isinstance(payload, (list, tuple)):
        for entry in payload:
            if isinstance(entry, Mapping):
                if _ci_has(entry, "outcome_key", "key", "bead", "bead_id"):
                    out.append(dict(entry))
                else:
                    out.extend(_outcome_raw_list(entry, depth + 1))
            elif isinstance(entry, str):
                parsed = parse_outcome_comment(entry)
                if parsed and parsed.get("kind") == "accepted":
                    out.append(parsed)
        return out
    if isinstance(payload, Mapping):
        found = _ci_get(payload, "accepted_outcomes")
        if isinstance(found, (list, tuple)):
            out.extend(_outcome_raw_list(list(found), depth + 1))
        for key in ("forum", "data", "result", "resume", "payload", "catchup", "sections", "state"):
            nested = payload.get(key)
            if isinstance(nested, (Mapping, list, tuple)):
                out.extend(_outcome_raw_list(nested, depth + 1))
        if not isinstance(found, (list, tuple)) and _ci_has(payload, "outcome_key"):
            out.append(dict(payload))
    return out


def _outcome_comment_text(comment: Any) -> str:
    if isinstance(comment, str):
        return comment
    if isinstance(comment, Mapping):
        for key in ("text", "body", "content", "message", "note"):
            value = _ci_get(comment, key)
            if isinstance(value, str) and value.strip():
                return value
    return ""


def _outcome_comment_append(fields: dict[str, list[str]], raw_key: str, raw_value: str) -> None:
    key = re.sub(r"[^A-Za-z0-9]+", "_", str(raw_key or "").strip()).strip("_").upper()
    value = str(raw_value or "").strip()
    if not key or not value:
        return
    fields.setdefault(key, []).append(value)


def parse_outcome_comment(comment: Any) -> dict[str, Any] | None:
    """Parse a BeadsMode outcome acceptance or reader-ack marker comment."""
    text = _outcome_comment_text(comment)
    if not text:
        return None
    marker_kind = ""
    if re.search(r"\bSTRATEGY_OUTCOME_ACCEPTED\b", text, re.I):
        marker_kind = "accepted"
    elif re.search(r"\bSTRATEGY_OUTCOME_ACK\b", text, re.I) or re.search(
        r"(?<![A-Za-z0-9_])OUTCOME_ACK\b", text, re.I
    ):
        marker_kind = "ack"
    else:
        return None
    fields: dict[str, list[str]] = {}
    marker_re = (
        re.compile(r"\bSTRATEGY_OUTCOME_ACCEPTED\b", re.I)
        if marker_kind == "accepted"
        else re.compile(r"\b(?:STRATEGY_OUTCOME_ACK|OUTCOME_ACK)\b", re.I)
    )
    inline_re = re.compile(r"([A-Za-z][A-Za-z0-9_-]*)\s*[:=]\s*([^\s,;]+)")
    known_prefix_re = re.compile(
        r"^(STRATEGY_OUTCOME_ACCEPTED|STRATEGY_OUTCOME_ACK|OUTCOME_KEY|BEAD|BEAD_ID|MODE|ACCEPTOR|BUILD|"
        r"REQUESTED|DELIVERED|EVIDENCE|IMPLICATIONS|NOTIFY_ROLE|NOTIFY_ROLES|NOTIFY_CONSENT|AUTO_ASSESS|"
        r"ACTOR|MODEL|AT|OUTCOME_ACK|READER|STATE|OUTCOME_SPEC_REF|SPEC_REF|REVISION|"
        r"PROJECT|PROJECT_ID|HOME|HOME_ID|TOPIC|TOPIC_ID)\b[\s:=,-]*(.*)$",
        re.I,
    )
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        line = re.sub(r"^[-*+]\s+", "", line)
        if marker_re.search(line):
            remainder = marker_re.sub("", line, count=1).strip()
            if remainder:
                for match in inline_re.finditer(remainder):
                    _outcome_comment_append(fields, match.group(1), match.group(2))
            continue
        match = re.match(r"^([A-Za-z][A-Za-z0-9 _-]{0,40}?)\s*[:=]\s*(.*)$", line)
        if match:
            _outcome_comment_append(fields, match.group(1), match.group(2))
            continue
        match = known_prefix_re.match(line)
        if match:
            _outcome_comment_append(fields, match.group(1), match.group(2))

    def first(*names: str) -> str | None:
        for name in names:
            values = fields.get(name)
            if values:
                return values[-1]
        return None

    if marker_kind == "ack":
        outcome_key = _text(first("OUTCOME_KEY", "KEY"))
        reader = _text(first("READER", "ROLE")).lower() or "founder"
        state = _normalize_read_state(first("STATE", "STATUS"))
        if not outcome_key or not state:
            return None
        return {
            "kind": "ack",
            "outcome_key": outcome_key,
            "reader": reader,
            "state": state,
            "actor": _text(first("ACTOR")),
            "at": _text(first("AT")),
        }

    roles: list[str] = []
    for raw_role in fields.get("NOTIFY_ROLE", []) + fields.get("NOTIFY_ROLES", []):
        for part in re.split(r"[,;\s]+", raw_role):
            role = _text(part)
            if role and role not in roles:
                roles.append(role)
    raw = {
        "outcome_key": first("OUTCOME_KEY", "KEY"),
        "bead": first("BEAD", "BEAD_ID"),
        "mode": first("MODE"),
        "acceptor": first("ACCEPTOR"),
        "build": first("BUILD"),
        "requested": first("REQUESTED"),
        "delivered": first("DELIVERED"),
        "evidence": fields.get("EVIDENCE", []),
        "implications": fields.get("IMPLICATIONS", []),
        "notify_roles": roles,
        "notify_consent": first("NOTIFY_CONSENT"),
        "auto_assess": first("AUTO_ASSESS"),
        "actor": first("ACTOR"),
        "model": first("MODEL"),
        "at": first("AT"),
        "revision": first("REVISION"),
        "outcome_spec_ref": first("OUTCOME_SPEC_REF", "SPEC_REF"),
        "project": first("PROJECT", "PROJECT_ID", "HOME", "HOME_ID"),
        "topic": first("TOPIC", "TOPIC_ID"),
    }
    normalized = normalize_outcome_acceptance(raw)
    if normalized is None:
        return None
    normalized["kind"] = "accepted"
    return normalized


def derive_outcome_lifecycle(outcome: Mapping[str, Any]) -> str:
    """Derive lifecycle from the linked work record status (frozen projection contract)."""
    if not isinstance(outcome, Mapping):
        return "accepted"
    if _outcome_flag(_ci_get(outcome, "bead_missing")):
        return "accepted"
    status = (
        _text(_ci_get(outcome, "bead_status"))
        .lower()
        .replace("-", "_")
        .replace(" ", "_")
    )
    if status == "closed":
        return "closed"
    if status == "in_progress":
        return "in_progress"
    if status == "open":
        return "open"
    if not status:
        hint = (
            _text(_ci_get(outcome, "lifecycle_state"))
            .lower()
            .replace("-", "_")
            .replace(" ", "_")
        )
        if hint in OUTCOME_LIFECYCLE_STATES:
            return hint
    return "accepted"


def classify_outcome_priority(outcome: Mapping[str, Any]) -> str | None:
    """Map an accepted outcome to urgent/high or None when it is routine traffic."""
    if not isinstance(outcome, Mapping):
        return None
    mode_raw = _text(_ci_get(outcome, "mode", "beads_mode", "outcome_mode"))
    mode = mode_raw.lower().replace("-", "_").replace(" ", "_")
    if mode in _OUTCOME_URGENT_MODES or _outcome_flag(_ci_get(outcome, "red_zone")):
        return "urgent"
    if (
        mode in _OUTCOME_ROUTINE_MODES
        or "routine" in mode
        or "recoverable" in mode
        or mode.startswith("worker_")
        or mode.startswith("pr_")
        or mode.endswith("_merge")
        or mode.startswith("merge_")
        or "_pr_" in mode
        or mode in {"completion", "worker_completion", "worker_completed", "worker_complete"}
    ):
        return None
    return "high"


def _partition_outcome_readers(
    entry: Mapping[str, Any], rs: Mapping[str, Any]
) -> tuple[list[str], list[str], list[str]]:
    """Strictly partition readers across reviewed/review_later/unread lists.

    Final read_states entries override legacy list-only readers so a reader
    appears in at most one list after ACK transitions or founder overrides.
    """
    states: dict[str, str] = {}
    for field, state in (
        ("unread_by", "unread"),
        ("review_later_by", "review_later"),
        ("reviewed_by", "reviewed"),
    ):
        for raw_reader in entry.get(field) or []:
            reader = str(raw_reader).strip().lower()
            if reader and reader not in states:
                states[reader] = state
    for raw_reader, raw_state in (rs or {}).items():
        reader = str(raw_reader).strip().lower()
        state = _normalize_read_state(raw_state)
        if reader and state:
            states[reader] = state
    reviewed = sorted(reader for reader, state in states.items() if state == "reviewed")
    review_later = sorted(reader for reader, state in states.items() if state == "review_later")
    unread = sorted(reader for reader, state in states.items() if state == "unread")
    return reviewed, review_later, unread


def overlay_outcome_read_states(
    outcomes: list[dict[str, Any]],
    read_states: Mapping[str, Any] | None,
) -> list[dict[str, Any]]:
    """Apply local founder read states to cached outcomes without spawning reads."""
    out: list[dict[str, Any]] = []
    for outcome in outcomes or []:
        if not isinstance(outcome, Mapping):
            continue
        entry = dict(outcome)
        rs = dict(entry.get("read_states") or {})
        override = (
            read_states.get(str(entry.get("outcome_key") or ""))
            if isinstance(read_states, Mapping)
            else None
        )
        if isinstance(override, Mapping):
            for reader, state in override.items():
                norm = _normalize_read_state(state)
                if isinstance(reader, str) and reader.strip() and norm:
                    rs[reader.strip().lower()] = norm
        reviewed, review_later, unread = _partition_outcome_readers(entry, rs)
        entry["read_states"] = rs
        entry["reviewed_by"] = reviewed
        entry["review_later_by"] = review_later
        entry["unread_by"] = unread
        out.append(entry)
    return out


def collect_accepted_outcomes(
    payloads: Any = None,
    comments_by_id: Any = None,
    *,
    read_states: Mapping[str, Any] | None = None,
    bead_statuses: Mapping[str, Any] | None = None,
    bead_missing: Mapping[str, Any] | set[str] | list[str] | tuple[str, ...] | None = None,
    record_meta: Mapping[str, Mapping[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Merge projection entries, Beads marker comments and founder read states."""
    raws: list[dict[str, Any]] = []
    if payloads is not None:
        if isinstance(payloads, Mapping) or isinstance(payloads, (list, tuple)):
            raws.extend(_outcome_raw_list(payloads))
        else:
            raws.extend(_outcome_raw_list(list(payloads)))

    ack_states: dict[str, dict[str, str]] = {}
    comment_rows: list[tuple[str, Any]] = []
    if isinstance(comments_by_id, Mapping):
        for record_id, rows in comments_by_id.items():
            if isinstance(rows, (list, tuple)):
                comment_rows.extend((str(record_id or ""), row) for row in rows)
            else:
                comment_rows.append((str(record_id or ""), rows))
    elif isinstance(comments_by_id, (list, tuple)):
        comment_rows.extend(("", row) for row in comments_by_id)

    def _comment_order(row: Any) -> str:
        if isinstance(row, Mapping):
            return _text(_ci_get(row, "created_at", "at", "timestamp")) or ""
        return ""

    for source_id, row in sorted(comment_rows, key=lambda item: _comment_order(item[1])):
        parsed = parse_outcome_comment(row)
        if not parsed:
            continue
        if parsed.get("kind") == "ack":
            key = str(parsed.get("outcome_key") or "")
            reader = str(parsed.get("reader") or "founder")
            state = str(parsed.get("state") or "")
            if key and state:
                ack_states.setdefault(key, {})[reader] = state
        else:
            meta = (
                record_meta.get(source_id)
                if isinstance(record_meta, Mapping) and source_id
                else None
            )
            if isinstance(meta, Mapping):
                present = set(parsed.get("_present") or ())
                for field in ("project", "topic"):
                    value = _text(meta.get(field))
                    if value and field not in present:
                        parsed[field] = value
                        present.add(field)
                parsed["_present"] = tuple(sorted(present))
            raws.append(parsed)

    def _raw_at(item: Mapping[str, Any]) -> str:
        # Marker comments without a timestamp must still override projection rows.
        return _text(_ci_get(item, "at", "created_at", "timestamp")) or "\uffff"

    merged_by_key: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    for raw in sorted(raws, key=_raw_at):
        normalized = normalize_outcome_acceptance(raw)
        if normalized is None:
            continue
        key = str(normalized["outcome_key"])
        if key not in merged_by_key:
            merged_by_key[key] = normalized
            order.append(key)
        else:
            merged_by_key[key] = _merge_outcome_entries(merged_by_key[key], normalized)

    out: list[dict[str, Any]] = []
    for key in order:
        entry = dict(merged_by_key[key])
        entry.pop("_present", None)
        rs = dict(entry.get("read_states") or {})
        for reader, state in (ack_states.get(key) or {}).items():
            rs[reader] = state
        if isinstance(read_states, Mapping):
            override = read_states.get(key)
            if isinstance(override, Mapping):
                for reader, state in override.items():
                    norm_state = _normalize_read_state(state)
                    if isinstance(reader, str) and reader and norm_state:
                        rs[reader.lower()] = norm_state
        reviewed_list, review_later_list, unread_list = _partition_outcome_readers(entry, rs)
        bead = str(entry.get("bead") or "")
        if bead and isinstance(bead_statuses, Mapping) and bead in bead_statuses:
            entry["bead_status"] = _text(bead_statuses.get(bead)).lower()
        missing_flag = _outcome_flag(entry.get("bead_missing"))
        if bead:
            if isinstance(bead_missing, Mapping):
                missing_flag = missing_flag or bool(bead_missing.get(bead))
            elif isinstance(bead_missing, (set, list, tuple)):
                missing_flag = missing_flag or bead in bead_missing
        entry["bead_missing"] = missing_flag
        for field, default in _OUTCOME_DEFAULTS.items():
            if field not in entry:
                entry[field] = list(default) if isinstance(default, list) else dict(default) if isinstance(default, dict) else default
        entry["key"] = entry["outcome_key"]
        entry["read_states"] = rs
        entry["reviewed_by"] = reviewed_list
        entry["review_later_by"] = review_later_list
        entry["unread_by"] = unread_list
        lifecycle = derive_outcome_lifecycle(entry)
        entry["lifecycle_state"] = lifecycle
        priority = classify_outcome_priority(entry)
        entry["priority"] = priority
        entry["red_zone"] = priority == "urgent"
        out.append(entry)

    rank = {"urgent": 0, "high": 1}
    out.sort(key=lambda row: str(row.get("outcome_key") or ""))
    out.sort(key=lambda row: str(row.get("at") or ""), reverse=True)
    out.sort(key=lambda row: rank.get(str(row.get("priority") or ""), 2))
    return out


def _outcome_row_title(outcome: Mapping[str, Any]) -> str:
    mode = str(outcome.get("mode") or "").replace("_", " ").strip()
    bead = str(outcome.get("bead") or outcome.get("outcome_key") or "").strip()
    if outcome.get("priority") == "urgent":
        base = "Urgent outcome"
    else:
        base = "Accepted outcome"
    if mode:
        base = f"{base}: {mode}"
    if bead:
        base = f"{base} ({bead})"
    return sanitize_text(base)[:160]


def outcome_inbox_rows(outcomes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Project non-routine accepted outcomes into Inbox priority rows."""
    rows: list[dict[str, Any]] = []
    for outcome in outcomes:
        priority = outcome.get("priority")
        if priority not in {"urgent", "high"}:
            continue
        rows.append(
            {
                "outcome_key": outcome.get("outcome_key") or "",
                "key": outcome.get("outcome_key") or "",
                "bead": outcome.get("bead") or "",
                "title": _outcome_row_title(outcome),
                "mode": outcome.get("mode") or "",
                "acceptor": outcome.get("acceptor") or "",
                "build": outcome.get("build") or "",
                "requested": _text(outcome.get("requested")),
                "delivered": _text(outcome.get("delivered")),
                "evidence": list(outcome.get("evidence") or []),
                "implications": list(outcome.get("implications") or []),
                "notify_roles": list(outcome.get("notify_roles") or []),
                "notify_consent": bool(outcome.get("notify_consent")),
                "auto_assess": bool(outcome.get("auto_assess")),
                "actor": outcome.get("actor") or "",
                "model": outcome.get("model") or "",
                "at": outcome.get("at") or "",
                "revision": outcome.get("revision"),
                "outcome_spec_ref": outcome.get("outcome_spec_ref") or "",
                "project": outcome.get("project") or "",
                "topic": outcome.get("topic") or "",
                "lifecycle_state": outcome.get("lifecycle_state") or "accepted",
                "bead_status": outcome.get("bead_status") or "",
                "bead_missing": bool(outcome.get("bead_missing")),
                "read_states": dict(outcome.get("read_states") or {}),
                "reviewed_by": list(outcome.get("reviewed_by") or []),
                "review_later_by": list(outcome.get("review_later_by") or []),
                "unread_by": list(outcome.get("unread_by") or []),
                "priority": priority,
                "tier": "urgent" if priority == "urgent" else "high",
                "red_zone": bool(outcome.get("red_zone")),
            }
        )
    return rows


def _outcome_push_signature(outcome: Mapping[str, Any]) -> str:
    parts = {
        "outcome_key": str(outcome.get("outcome_key") or outcome.get("key") or ""),
        "bead": str(outcome.get("bead") or ""),
        "at": str(outcome.get("at") or ""),
        "lifecycle_state": str(outcome.get("lifecycle_state") or ""),
        "mode": str(outcome.get("mode") or ""),
    }
    encoded = json.dumps(parts, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()[:24]


def format_outcome_push_payload(outcome: Mapping[str, Any]) -> dict[str, str]:
    """Build a Web Push payload for a newly accepted non-routine outcome."""
    key = str(outcome.get("outcome_key") or outcome.get("key") or "").strip()
    bead = str(outcome.get("bead") or key).strip()
    mode = str(outcome.get("mode") or "").strip()
    priority = str(outcome.get("priority") or classify_outcome_priority(outcome) or "high")
    if priority == "urgent":
        prefix = "Urgent outcome"
        severity = "critical"
    else:
        prefix = "Accepted outcome"
        severity = "warning"
    title = prefix + (f": {mode}" if mode else "")
    bits = [
        str(outcome.get("acceptor") or "").strip(),
        mode,
        str(outcome.get("bead") or "").strip(),
    ]
    body = sanitize_text(" · ".join(bit for bit in bits if bit) or "Accepted outcome waiting in Amaryl.")
    url = f"/#/needs/{quote(bead, safe='')}" if bead else "/#/needs"
    tag = f"amaryl:outcome:{key}"[:120] if key else "amaryl:outcome"
    return {
        "title": sanitize_text(title)[:120] or "Accepted outcome",
        "body": body[:1000] or "Accepted outcome waiting in Amaryl.",
        "url": url[:500],
        "tag": tag,
        "severity": severity,
        "urgency": "high",
    }


class OutcomeInboxStore:
    """Persistent founder read states, push dedupe and assessment records."""

    _MAX_KEYS = 500

    def __init__(
        self,
        path: Path | str | None = None,
        *,
        state_dir: Path | str | None = None,
        clock: Any = None,
    ) -> None:
        if path is not None:
            self._path: Path | None = Path(path).expanduser()
        elif state_dir is not None:
            self._path = Path(state_dir).expanduser() / "strategy-outcome-inbox.json"
        else:
            self._path = None
        self._lock = threading.RLock()
        self._clock = clock if callable(clock) else time.time
        self._loaded = False
        self._push_seeded = False
        self._states: dict[str, dict[str, str]] = {}
        self._push_seen: dict[str, str] = {}
        self._assessments: dict[str, dict[str, Any]] = {}
        self._outcomes_cache: list[dict[str, Any]] | None = None

    @property
    def path(self) -> Path | None:
        return self._path

    def _ensure_loaded_locked(self) -> None:
        if self._loaded:
            return
        self._loaded = True
        if self._path is None:
            return
        if not self._path.is_file():
            self._push_seeded = False
            return
        try:
            raw = json.loads(self._path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(raw, dict):
            return
        states = raw.get("states")
        if isinstance(states, dict):
            for key, readers in states.items():
                if not isinstance(key, str) or not isinstance(readers, dict):
                    continue
                clean_readers: dict[str, str] = {}
                for reader, state in readers.items():
                    norm = _normalize_read_state(state)
                    if isinstance(reader, str) and reader and norm:
                        clean_readers[reader.lower()] = norm
                if clean_readers:
                    self._states[key] = clean_readers
        seen = raw.get("push_seen")
        if isinstance(seen, dict):
            for key, sig in list(seen.items())[-self._MAX_KEYS :]:
                if isinstance(key, str) and isinstance(sig, str) and key:
                    self._push_seen[key] = sig
        raw_seeded = raw.get("push_seeded")
        if isinstance(raw_seeded, bool):
            self._push_seeded = raw_seeded
        else:
            # Legacy state files predate explicit seeding: non-empty dedupe state
            # proves outcomes were already claimed, so treat them as seeded.
            self._push_seeded = bool(self._push_seen)
        assessments = raw.get("assessments")
        if isinstance(assessments, dict):
            for key, row in list(assessments.items())[-self._MAX_KEYS :]:
                if isinstance(key, str) and isinstance(row, dict):
                    self._assessments[key] = dict(row)

    def _save_locked(self) -> None:
        if self._path is None:
            return
        payload = {
            "version": 1,
            "states": self._states,
            "push_seen": self._push_seen,
            "push_seeded": self._push_seeded,
            "assessments": self._assessments,
        }
        try:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._path.with_name(self._path.name + ".tmp")
            tmp.write_text(json.dumps(payload, sort_keys=True, indent=2), encoding="utf-8")
            try:
                os.chmod(tmp, 0o600)
            except OSError:
                pass
            os.replace(tmp, self._path)
        except OSError:
            pass

    @property
    def cold_start(self) -> bool:
        with self._lock:
            self._ensure_loaded_locked()
            return not self._push_seeded

    @property
    def push_seeded(self) -> bool:
        with self._lock:
            self._ensure_loaded_locked()
            return self._push_seeded

    def set_cached_outcomes(self, outcomes: list[dict[str, Any]]) -> None:
        """Cache the last full outcome projection shared with workspace reads."""
        clean = [dict(outcome) for outcome in outcomes if isinstance(outcome, Mapping)]
        with self._lock:
            self._outcomes_cache = clean

    def cached_outcomes(self) -> list[dict[str, Any]] | None:
        with self._lock:
            if self._outcomes_cache is None:
                return None
            return [dict(outcome) for outcome in self._outcomes_cache]

    def states_for(self, outcome_key: str) -> dict[str, str]:
        with self._lock:
            self._ensure_loaded_locked()
            return dict(self._states.get(str(outcome_key or ""), {}))

    def all_states(self) -> dict[str, dict[str, str]]:
        with self._lock:
            self._ensure_loaded_locked()
            return {key: dict(value) for key, value in self._states.items()}

    def set_state(self, outcome_key: str, state: str, *, reader: str = "founder") -> dict[str, str]:
        key = str(outcome_key or "").strip()
        norm_state = _normalize_read_state(state)
        if not key:
            raise ValueError("outcome_key is required")
        if not norm_state:
            raise ValueError("invalid outcome state")
        reader_key = str(reader or "founder").strip().lower() or "founder"
        with self._lock:
            self._ensure_loaded_locked()
            readers = self._states.setdefault(key, {})
            readers[reader_key] = norm_state
            if len(self._states) > self._MAX_KEYS:
                keys = list(self._states.keys())[-self._MAX_KEYS :]
                self._states = {k: self._states[k] for k in keys}
            self._save_locked()
            return dict(readers)

    def claim_new_outcomes(self, outcomes: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Claim outcomes that have never been pushed; cold start seeds silently."""
        with self._lock:
            self._ensure_loaded_locked()
            if not self._push_seeded:
                for outcome in outcomes:
                    key = str(outcome.get("outcome_key") or outcome.get("key") or "")
                    if key and key not in self._push_seen:
                        self._push_seen[key] = _outcome_push_signature(outcome)
                if len(self._push_seen) > self._MAX_KEYS:
                    self._push_seen = dict(list(self._push_seen.items())[-self._MAX_KEYS :])
                self._push_seeded = True
                self._save_locked()
                return []
            fresh: list[dict[str, Any]] = []
            changed = False
            for outcome in outcomes:
                key = str(outcome.get("outcome_key") or outcome.get("key") or "")
                if not key or key in self._push_seen:
                    continue
                self._push_seen[key] = _outcome_push_signature(outcome)
                fresh.append(outcome)
                changed = True
            if changed:
                if len(self._push_seen) > self._MAX_KEYS:
                    self._push_seen = dict(list(self._push_seen.items())[-self._MAX_KEYS :])
                self._save_locked()
            return fresh

    def assessment_for(self, outcome_key: str) -> dict[str, Any] | None:
        with self._lock:
            self._ensure_loaded_locked()
            row = self._assessments.get(str(outcome_key or ""))
            return dict(row) if isinstance(row, dict) else None

    def mark_assessed(self, outcome_key: str, result: Mapping[str, Any]) -> None:
        key = str(outcome_key or "").strip()
        if not key:
            return
        with self._lock:
            self._ensure_loaded_locked()
            delivered = int(result.get("delivered") or 0)
            previous = self._assessments.get(key)
            attempts = int(previous.get("attempts") or 0) if isinstance(previous, dict) else 0
            self._assessments[key] = {
                "at": observed_at(),
                "invited": int(result.get("invited") or 0),
                "delivered": delivered,
                "attempts": attempts,
                "done": bool(delivered > 0 or (isinstance(previous, dict) and previous.get("done"))),
                "next_attempt_at": 0.0,
                "reason": str(result.get("reason") or ""),
            }
            if len(self._assessments) > self._MAX_KEYS:
                keys = list(self._assessments.keys())[-self._MAX_KEYS :]
                self._assessments = {k: self._assessments[k] for k in keys}
            self._save_locked()

    def auto_assess_allowed(self, outcome_key: str) -> bool:
        """True while an opt-in outcome may still be auto-assessed (bounded + cooled down)."""
        key = str(outcome_key or "").strip()
        if not key:
            return False
        with self._lock:
            self._ensure_loaded_locked()
            row = self._assessments.get(key)
            if not isinstance(row, dict):
                return True
            if row.get("done"):
                return False
            if int(row.get("delivered") or 0) > 0:
                return False
            attempts = int(row.get("attempts") or 0)
            if attempts >= OUTCOME_AUTO_ASSESS_MAX_ATTEMPTS:
                return False
            try:
                next_at = float(row.get("next_attempt_at") or 0.0)
            except (TypeError, ValueError):
                next_at = 0.0
            return float(self._clock()) >= next_at

    def record_auto_assess_attempt(
        self, outcome_key: str, result: Mapping[str, Any]
    ) -> dict[str, Any]:
        """Persist one bounded auto-assess attempt with exponential cooldown."""
        key = str(outcome_key or "").strip()
        if not key:
            return {}
        with self._lock:
            self._ensure_loaded_locked()
            previous = self._assessments.get(key)
            attempts = (int(previous.get("attempts") or 0) if isinstance(previous, dict) else 0) + 1
            delivered = int(result.get("delivered") or 0)
            invited = int(result.get("invited") or 0)
            now = float(self._clock())
            cooldown = OUTCOME_AUTO_ASSESS_COOLDOWN_SECONDS * (2 ** (attempts - 1))
            done = delivered > 0 or attempts >= OUTCOME_AUTO_ASSESS_MAX_ATTEMPTS
            row = {
                "at": observed_at(),
                "invited": invited,
                "delivered": delivered,
                "attempts": attempts,
                "done": done,
                "next_attempt_at": now + cooldown,
                "reason": str(result.get("reason") or ""),
            }
            self._assessments[key] = row
            if len(self._assessments) > self._MAX_KEYS:
                keys = list(self._assessments.keys())[-self._MAX_KEYS :]
                self._assessments = {k: self._assessments[k] for k in keys}
            self._save_locked()
            return dict(row)


def _record_strategy_domain(record: Mapping[str, Any]) -> str:
    """Read strategy.domain from record metadata (dotted key or nested mapping)."""
    metadata = _ci_get(record, "metadata", "meta")
    if not isinstance(metadata, Mapping):
        return ""
    for key in ("domain", "project", "project_id", "home", "home_id"):
        direct = _text(_ci_get(metadata, f"strategy.{key}")).lower()
        if direct:
            return direct
    nested = _ci_get(metadata, "strategy")
    if isinstance(nested, Mapping):
        for key in ("domain", "project", "project_id", "home", "home_id"):
            value = _text(_ci_get(nested, key)).lower()
            if value:
                return value
    return ""


def outcome_record_meta(records: Any, cfg: Any = None) -> dict[str, dict[str, str]]:
    """Derive project/topic linkage for strategy records carrying outcome markers."""
    known_projects: set[str] = set()
    try:
        from .strategy_workspaces import strategy_workspace_projects

        known_projects = {str(pid).lower() for pid, _ in strategy_workspace_projects(cfg)}
    except Exception:
        known_projects = set()
    meta: dict[str, dict[str, str]] = {}
    for record in records or []:
        if not isinstance(record, Mapping):
            continue
        rid = _text(record.get("id"))
        if not rid:
            continue
        labels = [str(label).strip().lower() for label in _as_list(_ci_get(record, "labels")) if str(label).strip()]
        is_topic = "strategy-topic" in labels
        project = _text(
            _ci_get(record, "project", "project_id", "home", "home_id", "domain")
        ).lower()
        if not project:
            project = _record_strategy_domain(record)
        if not project:
            for label in labels:
                if label in known_projects:
                    project = label
                    break
        if not project:
            for label in labels:
                if label in {"strategy-topic", "strategy-home"} or label.startswith("kind:"):
                    continue
                project = label
                break
        meta[rid] = {"project": project, "topic": rid if is_topic else ""}
    return meta


def collect_outcome_inbox(
    cfg: Any,
    payloads: Any = None,
    *,
    outcome_store: OutcomeInboxStore | None = None,
) -> list[dict[str, Any]]:
    """Accepted outcomes from already-fetched helper projections plus Beads markers."""
    records: list[Any] = []
    comments: Mapping[str, Any] = {}
    bead_statuses: dict[str, str] = {}
    bead_missing: set[str] = set()
    if cfg is not None:
        try:
            from .. import backend as _backend

            inputs = _backend.load_strategy_outcome_inputs(cfg)
            records = list(inputs.get("records") or [])
            comments = inputs.get("comments_by_id") or {}
            raw_statuses = inputs.get("bead_statuses")
            if isinstance(raw_statuses, Mapping):
                bead_statuses = {
                    str(k): str(v or "")
                    for k, v in raw_statuses.items()
                    if str(k or "").strip()
                }
            raw_missing = inputs.get("bead_missing")
            if isinstance(raw_missing, (set, list, tuple)):
                bead_missing = {str(x) for x in raw_missing if str(x or "").strip()}
        except Exception:
            records = []
            comments = {}
            bead_statuses = {}
            bead_missing = set()
    for record in records:
        if isinstance(record, Mapping) and record.get("id"):
            iid = str(record.get("id"))
            bead_statuses.setdefault(iid, str(record.get("status") or ""))
    read_states: dict[str, Any] = {}
    if outcome_store is not None:
        read_states = outcome_store.all_states()
    elif cfg is not None and getattr(cfg, "state_dir", None) is not None:
        try:
            read_states = OutcomeInboxStore(state_dir=cfg.state_dir).all_states()
        except Exception:
            read_states = {}
    return collect_accepted_outcomes(
        [] if payloads is None else payloads,
        comments,
        read_states=read_states,
        bead_statuses=bead_statuses,
        bead_missing=bead_missing,
        record_meta=outcome_record_meta(records, cfg),
    )
