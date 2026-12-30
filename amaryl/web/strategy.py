"""Read-only Strategy destination projections.

Pure normalization and sanitization helpers plus bounded, allowlisted helper
invocation. There are no writes, no caching of live owners/status/gates, and
arbitrary helper keys are never forwarded.
"""

from __future__ import annotations

import asyncio
import json
import re
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from ..backend import validate_bead_id

ALLOWED_SUBCOMMANDS = frozenset({"voices", "list", "resume", "participants"})
DEFAULT_TIMEOUT_SECONDS = 20.0

SESSION_RE = re.compile(r"\bses_[A-Za-z0-9_-]{4,}\b")
RAW_REF_TOKEN_RE = re.compile(
    r"\b(?:root_ref|binding_ref|binding_locator|raw_ref|transcript_path|home_path)\b",
    re.IGNORECASE,
)
RAW_REF_TEXT_RE = re.compile(
    r"\b(?:root_ref|session_id|binding_ref|binding_locator|locator|raw_ref|transcript_path|home_path)\b"
    r"\s*[:=]\s*[^\s,;\"']+",
    re.IGNORECASE,
)
FILE_URI_RE = re.compile(r"\bfile://[^\s\"'<>)]*", re.IGNORECASE)
TILDE_PATH_RE = re.compile(r"(?<![A-Za-z0-9_:/])~/?[A-Za-z0-9._-]+(?:/[^\s\"'<>)]*)?")
ABS_PATH_RE = re.compile(r"(?<![A-Za-z0-9_:/.])/(?:[A-Za-z0-9._-]+/){1,}[A-Za-z0-9._-]*")
MD_LINK_RE = re.compile(r"!?\[([^\]]*)\]\(([^)]*)\)")
HTML_TAG_RE = re.compile(r"<[^>]+>")
HEADING_RE = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
XD_ID_RE = re.compile(r"\bXD-(\d{1,6})\b", re.IGNORECASE)
ANCHOR_OVERRIDE_RE = re.compile(r"\{#([A-Za-z0-9_-]+)\}")
TABLE_SEP_RE = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$")
META_LINE_RE = re.compile(r"^\*{0,2}([A-Za-z][A-Za-z0-9 _/-]*?)\*{0,2}\s*:\s*(.*)$")
BULLET_PREFIX_RE = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+(.*)$")
VERSION_HINT_RE = re.compile(r"(?:@|\bpinned(?:\s+(?:source\s+)?version)?\s*[:=]?)\s*([A-Za-z0-9._-]+)", re.IGNORECASE)
TRAILING_VERSION_RE = re.compile(
    r"\s*(?:@|\bpinned(?:\s+(?:source\s+)?version)?\s*[:=]?)\s*[A-Za-z0-9._-]+\s*$",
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
INDEX_STATUSES = frozenset({"accepted", "proposal"})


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


def sanitize_text(value: Any) -> str:
    """Redact session ids, raw binding refs and filesystem paths from text."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    if not isinstance(value, str):
        return ""
    text = value.replace("\x00", "")
    text = FILE_URI_RE.sub("[redacted-path]", text)
    text = SESSION_RE.sub("[redacted-session]", text)
    text = RAW_REF_TEXT_RE.sub("[redacted]", text)
    text = RAW_REF_TOKEN_RE.sub("[redacted]", text)
    text = TILDE_PATH_RE.sub("[redacted-path]", text)
    text = ABS_PATH_RE.sub("[redacted-path]", text)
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
        argv.append("--json")
        return argv
    if subcommand == "resume":
        if len(args) != 1:
            raise ValueError("resume requires exactly one record id")
        argv.extend([_safe_issue_id(args[0]), "--json"])
        if since_revision is not None:
            if isinstance(since_revision, bool) or not isinstance(since_revision, int) or since_revision < 0:
                raise ValueError("since_revision must be a non-negative integer")
            argv.extend(["--since-revision", str(since_revision)])
        return argv
    if len(args) != 1:
        raise ValueError("participants requires exactly one topic id")
    argv.extend([_safe_issue_id(args[0]), "--json"])
    return argv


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
        for key in ("home", "issue", "record", "discussion", "resume", "data", "result", "payload"):
            nested = data.get(key)
            if isinstance(nested, dict):
                out.append(nested)
    return out


def _pick(sections: list[dict[str, Any]], *keys: str) -> Any:
    for section in sections:
        for key in keys:
            if key in section and section[key] is not None:
                return section[key]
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
            role = _text(raw.get("role") or raw.get("name") or raw.get("id"))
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
    )
    for key in string_keys:
        if key in raw and raw[key] is not None and raw[key] != "":
            text = _text(raw[key])
            if text:
                out[key] = text
    if raw.get("take") is not None:
        out["take"] = _normalize_take(raw.get("take"))
    if raw.get("provenance") is not None or raw.get("relayed_from") is not None:
        out["provenance"] = _normalize_provenance(raw.get("provenance"), raw.get("relayed_from"))
    for key in ("revision", "comment_revision"):
        if raw.get(key) is not None:
            value = _int_or_none(raw[key])
            if value is not None:
                out[key] = value
    for key in ("href", "url", "link"):
        if raw.get(key):
            href = safe_http_url(raw[key])
            if href:
                out["href"] = href
            else:
                ref = _plain_reference(raw[key])
                if ref:
                    out["reference"] = ref
            break
    for key in ("ref", "reference"):
        if raw.get(key) and "reference" not in out:
            ref = _plain_reference(raw[key])
            if ref:
                out["reference"] = ref
    if "evidence" in raw:
        evidence = _normalize_text_items(raw["evidence"], _depth=_depth + 1)
        if evidence:
            out["evidence"] = evidence
    for key in ("open_question", "uncertainty", "founder_direction"):
        if raw.get(key):
            if isinstance(raw[key], dict) and _depth < 4:
                item = _normalize_item(raw[key], _depth=_depth + 1)
                if item:
                    out[key] = item
            else:
                text = _text(raw[key])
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
        if any(k in value for k in ("id", "title", "name", "slot", "status")):
            items: list[Any] = [value]
        else:
            items = []
            for key, item in value.items():
                if isinstance(item, dict):
                    entry = dict(item)
                    entry.setdefault("id", str(key))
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
        for key in ("id", "key", "title", "name", "label", "slot", "status", "domain", "state"):
            if entry.get(key) not in (None, ""):
                text = _text(entry[key])
                if text:
                    item[key] = text
        for key in ("href", "url", "link"):
            if entry.get(key):
                href = safe_http_url(entry[key])
                if href:
                    item["href"] = href
                else:
                    ref = _plain_reference(entry[key])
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
        if key not in raw or raw[key] is None:
            continue
        if key == "revision":
            value = _int_or_none(raw[key])
            if value is not None:
                out[key] = value
        elif key in {"is_fork", "stale"}:
            value = _bool_or_none(raw[key])
            if value is not None:
                out[key] = value
        else:
            text = _text(raw[key])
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
            "legacy": False,
            "attribution_missing": False,
            "attributed": False,
            "malformed": False,
            "evidence": [],
        }
    if not isinstance(raw, dict):
        return None
    legacy = _bool(raw.get("legacy")) or _bool(raw.get("is_legacy"))
    explicit_missing = any(
        key in raw for key in ("attribution_missing", "missing_attribution", "unattributed")
    )
    attribution_missing = (
        _bool(raw.get("attribution_missing"))
        or _bool(raw.get("missing_attribution"))
        or _bool(raw.get("unattributed"))
    )
    actor = _text(raw.get("actor"))
    model = _text(raw.get("model"))
    if not explicit_missing and not legacy and not actor and not model:
        attribution_missing = True
    relayed_from = _text(raw.get("relayed_from") or raw.get("relay_from")) or None
    provenance = _normalize_provenance(raw.get("provenance"), relayed_from, legacy=legacy)
    position = _normalize_position(raw.get("position"))
    malformed = _bool(raw.get("malformed")) or _bool(raw.get("partial"))
    if raw.get("position") is not None and position == "unknown":
        malformed = True
    capture_revision = raw.get("comment_revision")
    if capture_revision is None:
        capture_revision = raw.get("revision")
    out: dict[str, Any] = {
        "capture_key": _text(raw.get("capture_key") or raw.get("key") or raw.get("delta_key")),
        "role": _text(raw.get("role")),
        "actor": actor,
        "model": model,
        "round_key": _text(raw.get("round_key")),
        "take": _normalize_take(raw.get("take")),
        "provenance": provenance,
        "relayed_from": relayed_from,
        "position": position,
        "summary": _text(raw.get("summary") or raw.get("text")),
        "created_at": _text(raw.get("created_at") or raw.get("at")) or None,
        "comment_revision": _int_or_none(capture_revision),
        "legacy": legacy,
        "attribution_missing": attribution_missing,
        "attributed": (not attribution_missing) and bool(actor or model),
        "malformed": malformed,
        "evidence": _normalize_text_items(raw.get("evidence"), _depth=_depth + 1),
    }
    if raw.get("warning"):
        out["warning"] = _text(raw["warning"])
    if raw.get("synthesis_key"):
        out["synthesis_key"] = _text(raw["synthesis_key"])
    for key in ("open_question", "uncertainty", "founder_direction"):
        if raw.get(key):
            if isinstance(raw[key], dict) and _depth < 4:
                item = _normalize_item(raw[key], _depth=_depth + 1)
                if item:
                    out[key] = item
            else:
                text = _text(raw[key])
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
    legacy = _bool(raw.get("legacy")) or _bool(raw.get("is_legacy"))
    explicit_missing = any(
        key in raw for key in ("attribution_missing", "missing_attribution", "unattributed")
    )
    attribution_missing = (
        _bool(raw.get("attribution_missing"))
        or _bool(raw.get("missing_attribution"))
        or _bool(raw.get("unattributed"))
    )
    actor = _text(raw.get("actor"))
    model = _text(raw.get("model"))
    if not explicit_missing and not legacy and not actor and not model:
        attribution_missing = True
    relayed_from = _text(raw.get("relayed_from") or raw.get("relay_from")) or None
    provenance = _normalize_provenance(raw.get("provenance"), relayed_from, legacy=legacy)
    open_questions = _normalize_text_items(raw.get("open_questions"), _depth=_depth + 1)
    open_question_raw = raw.get("open_question")
    open_question: Any = None
    if open_question_raw:
        if isinstance(open_question_raw, dict) and _depth < 4:
            open_question = _normalize_item(open_question_raw, _depth=_depth + 1)
        else:
            open_question = _text(open_question_raw) or None
    if not open_questions and open_question:
        open_questions = [open_question]
    comment_revision = raw.get("comment_revision")
    if comment_revision is None:
        comment_revision = raw.get("revision")
    return {
        "synthesis_key": _text(raw.get("synthesis_key") or raw.get("key")),
        "summary": _text(raw.get("summary") or raw.get("text")),
        "through": _int_or_none(raw.get("through")),
        "coverage": _text(raw.get("coverage")) or None,
        "actor": actor,
        "model": model,
        "created_at": _text(raw.get("created_at") or raw.get("at")) or None,
        "revision": _int_or_none(raw.get("revision")),
        "comment_revision": _int_or_none(comment_revision),
        "provenance": provenance,
        "relayed_from": relayed_from,
        "legacy": legacy,
        "attribution_missing": attribution_missing,
        "attributed": (not attribution_missing) and bool(actor or model),
        "malformed": _bool(raw.get("malformed")) or _bool(raw.get("partial")),
        "evidence": _normalize_text_items(raw.get("evidence"), _depth=_depth + 1),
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
        if raw.get(key) not in (None, ""):
            text = _text(raw[key])
            if text:
                out[key] = text
    for key in ("evidence", "open_question", "uncertainty"):
        if raw.get(key):
            if isinstance(raw[key], (list, dict)):
                out[key] = _normalize_text_items(raw[key])
            else:
                text = _text(raw[key])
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
        if raw.get(key) not in (None, ""):
            if key == "position":
                out[key] = _normalize_position(raw[key])
            else:
                text = _text(raw[key])
                if text:
                    out[key] = text
    if raw.get("take") is not None:
        out["take"] = _normalize_take(raw.get("take"))
    if raw.get("provenance") is not None or raw.get("relayed_from") is not None:
        out["provenance"] = _normalize_provenance(raw.get("provenance"), raw.get("relayed_from"))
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
    status_raw = _text(raw.get("status") or raw.get("state")).lower()
    summary = _text(
        raw.get("summary")
        or raw.get("value")
        or raw.get("preference")
        or raw.get("text")
        or raw.get("position")
    ) or None
    updated = _text(raw.get("updated_at") or raw.get("at")) or None
    state = _text(raw.get("state") or raw.get("position") or raw.get("value")) or None
    if status_raw in {"unknown", "unavailable"}:
        return {"status": status_raw, "state": state or status_raw, "summary": summary, "updated_at": updated}
    if status_raw in {"not recorded", "not_recorded", "not-recorded", "none"}:
        return {"status": "not_recorded", "state": state or "unknown", "summary": summary, "updated_at": updated}
    if raw.get("recorded") is False:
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
        if raw.get(key) not in (None, ""):
            text = _text(raw[key])
            if text:
                out[key] = text
    for key in ("roles", "participants"):
        if raw.get(key) is not None:
            out[key] = _normalize_role_list(raw[key])
    for key in ("pending", "missing_first_takes"):
        if raw.get(key) is not None:
            if isinstance(raw[key], (list, tuple)):
                out[key] = _string_list(raw[key])
            elif isinstance(raw[key], bool):
                out[key] = raw[key]
            elif isinstance(raw[key], int):
                out[key] = raw[key]
            else:
                out[key] = _string_list(raw[key])
    return out or None


def _normalize_invitations(value: Any) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, dict):
        if any(k in value for k in ("role", "to", "from", "round_key", "state", "status")):
            items: list[Any] = [value]
        else:
            items = []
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
            if entry.get(key) not in (None, ""):
                text = _text(entry[key])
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
        if raw.get(key) not in (None, ""):
            text = _text(raw[key])
            if text:
                out[key] = text
    for key in ("open", "pending"):
        if key in raw:
            parsed = _bool_or_none(raw[key])
            if parsed is not None:
                out[key] = parsed
            elif isinstance(raw[key], (list, tuple)):
                out[key] = _string_list(raw[key])
    for key in ("count", "pending_count"):
        if raw.get(key) is not None:
            value = _int_or_none(raw[key])
            if value is not None:
                out[key] = value
    if raw.get("rounds") is not None:
        out["rounds"] = [r for r in (_normalize_round_ref(x) for x in _as_list(raw["rounds"])) if r]
    if raw.get("invitations") is not None:
        out["invitations"] = _normalize_invitations(raw["invitations"])
    return out or None


def _normalize_memberships(value: Any) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, dict):
        if any(k in value for k in ("role", "membership", "state")):
            items: list[Any] = [value]
        else:
            items = []
            for key, item in value.items():
                if isinstance(item, dict):
                    entry = dict(item)
                    entry.setdefault("role", str(key))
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
            if entry.get(key) not in (None, ""):
                text = _text(entry[key])
                if text:
                    item[key] = text
        membership_raw = entry.get("membership", entry.get("state"))
        if isinstance(membership_raw, dict):
            membership_raw = membership_raw.get("state") or membership_raw.get("membership")
        membership = str(membership_raw or "").strip().lower()
        item["membership"] = membership if membership in MEMBERSHIP_VALUES else "unknown"
        for key in ("revision", "comment_revision"):
            if entry.get(key) is not None:
                parsed = _int_or_none(entry[key])
                if parsed is not None:
                    item[key] = parsed
        if entry.get("checkpoint") is not None:
            item["checkpoint"] = _normalize_checkpoint(entry["checkpoint"])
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
        if raw.get(key) not in (None, ""):
            text = _text(raw[key])
            if text:
                out[key] = text
    for key in ("revision", "comment_revision"):
        if raw.get(key) is not None:
            parsed = _int_or_none(raw[key])
            if parsed is not None:
                out[key] = parsed
    return out or None


def _normalize_participant(raw: Any, *, include_topic_fields: bool = False) -> dict[str, Any] | None:
    if isinstance(raw, str):
        raw = {"role": raw}
    if not isinstance(raw, dict):
        return None
    intended = raw.get("intended") if isinstance(raw.get("intended"), dict) else {}
    observed = raw.get("observed") if isinstance(raw.get("observed"), dict) else {}
    sources = [raw, intended, observed]

    def pick(*keys: str) -> Any:
        for source in sources:
            for key in keys:
                if key in source and source[key] not in (None, ""):
                    return source[key]
        return None

    def pick_observed(*keys: str) -> Any:
        for source in (observed, raw):
            for key in keys:
                if key in source and source[key] not in (None, ""):
                    return source[key]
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
        membership_raw = membership_raw.get("state") or membership_raw.get("membership")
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
                if entry.get(key) not in (None, ""):
                    if key == "take":
                        item[key] = _normalize_take(entry[key])
                    else:
                        text = _text(entry[key])
                        if text:
                            item[key] = text
            if item:
                out.append(item)
    return out


def _normalize_first_takes(value: Any) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, dict):
        if any(k in value for k in ("role", "summary", "capture_key", "take", "at")):
            items: list[Any] = [value]
        else:
            items = []
            for key, item in value.items():
                if isinstance(item, dict):
                    entry = dict(item)
                    entry.setdefault("role", str(key))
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
            if entry.get(key) not in (None, ""):
                text = _text(entry[key])
                if text:
                    item[key] = text
        if entry.get("take") is not None:
            item["take"] = _normalize_take(entry.get("take"))
        if entry.get("provenance") is not None or entry.get("relayed_from") is not None:
            item["provenance"] = _normalize_provenance(entry.get("provenance"), entry.get("relayed_from"))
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
    round_key = _text(raw.get("round_key") or raw.get("key") or raw.get("id"))
    participants = _normalize_role_list(raw.get("participants"))
    first_takes = _normalize_first_takes(raw.get("first_takes"))
    first_take_roles = _string_list(raw.get("first_take_roles"))
    if not first_take_roles:
        for entry in first_takes:
            if isinstance(entry, dict) and entry.get("role"):
                first_take_roles.append(entry["role"])
            elif isinstance(entry, str):
                first_take_roles.append(entry)
    missing = _string_list(raw.get("missing_first_takes"))
    if not missing and participants and first_take_roles:
        participant_roles = [
            entry if isinstance(entry, str) else (entry.get("role") or "")
            for entry in participants
        ]
        missing = [role for role in participant_roles if role and role not in first_take_roles]
    relayed_raw = raw.get("relayed")
    if isinstance(relayed_raw, (list, tuple)):
        relayed = bool(relayed_raw)
    else:
        relayed = _bool(relayed_raw)
    if "complete" in raw and raw.get("complete") is not None:
        complete = _bool(raw.get("complete"))
    else:
        complete = bool(participants) and bool(first_take_roles) and not missing
    out: dict[str, Any] = {
        "round_key": round_key,
        "mode": _text(raw.get("mode") or raw.get("kind")),
        "participants": participants,
        "evidence": _normalize_text_items(raw.get("evidence")),
        "question": _text(raw.get("question")),
        "summary": _text(raw.get("summary") or raw.get("text")),
        "revision": _int_or_none(raw.get("revision")),
        "actor": _text(raw.get("actor")),
        "model": _text(raw.get("model")),
        "at": _text(raw.get("at") or raw.get("created_at")) or None,
        "first_takes": first_takes,
        "first_take_roles": first_take_roles,
        "missing_first_takes": missing,
        "relayed": relayed,
        "complete": complete,
    }
    if raw.get("warning"):
        out["warning"] = _text(raw["warning"])
    return out


def _normalize_open_request(raw: Any) -> dict[str, Any]:
    default = {"rounds": [], "invitations": [], "pending": [], "missing_first_takes": []}
    if isinstance(raw, str):
        text = _text(raw)
        return {**default, "summary": text} if text else default
    if not isinstance(raw, dict):
        return default
    out: dict[str, Any] = dict(default)
    if raw.get("rounds") is not None:
        out["rounds"] = [r for r in (_normalize_round_ref(x) for x in _as_list(raw["rounds"])) if r]
    if raw.get("invitations") is not None:
        out["invitations"] = _normalize_invitations(raw["invitations"])
    pending_raw = raw.get("pending")
    if pending_raw is not None:
        if isinstance(pending_raw, (list, tuple)):
            out["pending"] = _string_list(pending_raw)
        elif isinstance(pending_raw, bool):
            out["pending"] = pending_raw
        elif isinstance(pending_raw, int):
            out["pending"] = pending_raw
        else:
            out["pending"] = _string_list(pending_raw)
    if raw.get("pending_roles") is not None:
        out["pending"] = _string_list(raw["pending_roles"])
    missing_raw = raw.get("missing_first_takes")
    if missing_raw is not None:
        out["missing_first_takes"] = _string_list(missing_raw)
    if raw.get("summary"):
        text = _text(raw["summary"])
        if text:
            out["summary"] = text
    return out


# ---------------------------------------------------------------------------
# Overview
# ---------------------------------------------------------------------------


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
                if key in source and source[key] not in (None, ""):
                    return source[key]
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
    direction = _text(pick("evidence_backed_direction", "direction", "founder_direction"))
    open_questions = _normalize_text_items(pick("open_questions", "open_question"))
    evidence = _normalize_text_items(pick("evidence"))
    linked_topics = _normalize_ref_items(pick("linked_topics", "topics", "linked_topic_ids", "linked"))
    related_decisions = _normalize_ref_items(
        pick("related_decisions", "decision_links", "related_decision_links", "related_links", "related")
    )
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
        return unavailable("helper_unconfigured")
    observed = observed_at()
    try:
        list_data, voices_data = await asyncio.gather(
            _run_helper(cfg, "list"),
            _run_helper(cfg, "voices"),
        )
    except HelperFailure as exc:
        return unavailable(exc.reason)

    homes_raw = _extract_entries(list_data, ("homes", "items", "strategy_homes", "issues", "records"), key_field="id")
    voices_raw = _extract_entries(voices_data, ("participants", "voices", "roles", "members"), key_field="role")

    home_entries: list[tuple[str, Any]] = []
    seen: set[str] = set()
    for entry in homes_raw:
        if not isinstance(entry, dict):
            continue
        home_id = _text(entry.get("id") or entry.get("home_id") or entry.get("issue_id") or entry.get("slot"))
        if not home_id or home_id in seen:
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
    for _home_id, entry, data, reason in results:
        if reason is not None:
            homes.append(_normalize_home(entry, None, available=False, reason=reason))
            continue
        homes.append(_normalize_home(entry, data, available=True, reason=None))
        for source in _sections(data):
            if source.get("participants") is not None:
                resume_participants.extend(
                    _as_entry_list(source.get("participants"), key_field="role")
                )

    merged = _merge_participant_entries(voices_raw, resume_participants)
    participants = [p for p in (_normalize_participant(item) for item in merged) if p]
    return {
        "available": True,
        "observed_at": observed,
        "homes": homes,
        "participants": participants,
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
                key in entry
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
        if section.get("participants") is not None:
            resume_parts.extend(_as_entry_list(section["participants"], key_field="role"))
    cmd_parts: list[Any] = []
    for section in part_sections:
        if section.get("participants") is not None:
            cmd_parts.extend(_as_entry_list(section["participants"], key_field="role"))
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

    return {
        "available": True,
        "observed_at": observed,
        "issue_id": sanitize_text(issue_id),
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
    observed = observed_at()
    try:
        resume_data, participants_data = await asyncio.gather(
            _run_helper(cfg, "resume", issue_id, since_revision=since_revision),
            _run_helper(cfg, "participants", issue_id),
        )
    except HelperFailure as exc:
        return unavailable(exc.reason)
    return _normalize_topic(
        issue_id,
        resume_data,
        participants_data,
        since_revision=since_revision,
        observed=observed,
    )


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


def _normalize_status(raw: Any) -> str:
    text = sanitize_text(raw).lower()
    return text if text in INDEX_STATUSES else "unknown"


def _normalize_disposition(raw: Any) -> str:
    text = sanitize_text(raw).lower()
    text = text.strip("*_ ")
    return DISPOSITIONS.get(text, "unknown")


def _parse_source(raw_source: Any, raw_version: Any = None) -> dict[str, Any]:
    label = ""
    href: str | None = None
    reference: str | None = None
    version = _text(raw_version) or None
    if isinstance(raw_source, str):
        source = raw_source.strip()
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
    last_key = ""

    def flush_table() -> None:
        nonlocal table_block
        if table_block:
            tables.append(table_block)
            table_block = []

    for line in lines:
        stripped = line.strip()
        if stripped.startswith("|") or (stripped.count("|") >= 2 and not stripped.startswith("#")):
            table_block.append(line)
            continue
        flush_table()
        if not stripped:
            last_key = ""
            continue
        bullet = BULLET_PREFIX_RE.match(line)
        body = bullet.group(1).strip() if bullet else stripped
        if bullet and line[:1].isspace() and last_key == "evidence" and ":" not in body:
            meta.setdefault("evidence", []).append(body)
            continue
        match = META_LINE_RE.match(body)
        if match:
            key = re.sub(r"[^a-z0-9]+", "_", match.group(1).strip().lower()).strip("_")
            value = match.group(2).strip()
            if not key:
                continue
            meta.setdefault(key, []).append(value)
            last_key = key
        else:
            last_key = ""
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
                name = cell.strip().lower().strip("*_ ")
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

            domain = _sanitize_markdown_links(cell("domain"))
            if not domain:
                continue
            disposition = _normalize_disposition(cell("disposition"))
            pinned_evidence = _sanitize_markdown_links(cell("pinned_evidence"))
            owner = _sanitize_markdown_links(cell("owner"))
            test = _sanitize_markdown_links(cell("smallest_independent_test"))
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
            version = _sanitize_markdown_links(source_version_meta) or None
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
        status_change_rule = _sanitize_markdown_links(
            first("status_change_rule", "change_rule", "rule")
        )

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
                "status_change_rule": status_change_rule,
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
    if not entries and warnings:
        return unavailable("index_malformed")
    return {
        "available": True,
        "observed_at": observed,
        "entries": entries,
        "warnings": warnings,
    }
