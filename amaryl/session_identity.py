"""Read one trusted OpenCode desktop-SSH session identity.

The helper only uses the user-installed, versioned desktop-SSH CLI, never a
generic HTTP client or an anonymous API. It returns a sanitized title and
directory for the exact session ID supplied by the native inventory.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import subprocess
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .opencode_client import (
    TtlCache,
    fetch_json,
    normalize_loopback_origin,
    probe_answers,
    validate_password_file,
)

OPENCODE_ROOT = Path.home() / ".opencode" / "desktop-ssh"
SESSION_ID_RE = re.compile(r"^ses_[A-Za-z0-9_-]{1,100}$")
SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+$")
POOL_HOST_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
POOL_ELIGIBLE_STATES = frozenset({"ACTIVE", "DRAINING"})
_WORKER_TITLE_BEAD_RE = re.compile(r"^worker\s+([A-Za-z0-9][A-Za-z0-9._-]{1,63})\b", re.IGNORECASE)
CACHE_TTL_SECONDS = 10.0
CACHE_MAX_ENTRIES = 8

_CACHE: TtlCache[tuple[str, str], dict[str, str] | None] = TtlCache(
    ttl_seconds=CACHE_TTL_SECONDS,
    max_entries=CACHE_MAX_ENTRIES,
)


class StrategyTargetError(ValueError):
    """Raised when an execution action targets a kind='strategy' participant/target."""


class StrategyIsolationError(ValueError):
    """Raised when a strategy operation would attach to or touch execution state."""

    status_code = 403
    code = "isolation_violation"
    default_message = "Strategy isolation boundary violated."

    def __init__(self, message: str = "") -> None:
        clean = str(message or self.default_message).strip() or self.default_message
        super().__init__(clean)
        self.message = clean
        self.public_message = clean

    def to_public(self) -> dict[str, object]:
        return {"ok": False, "error": {"code": self.code, "message": self.public_message}}


STRATEGY_APPS = frozenset({
    "opencode-desktop",
    "opencode-server",
    "antigravity-app",
    "agy-cli",
    "amaryl",
    "manual",
})


def normalize_strategy_app(raw: object) -> str:
    """Return a canonical strategy app identity, or '' when it is not allowed."""
    if not isinstance(raw, str):
        return ""
    app = raw.strip().lower()
    return app if app in STRATEGY_APPS else ""


def opaque_strategy_ref(prefix: str, app: str, value: object) -> str:
    """Hash one native context value into an app-scoped opaque reference.

    The digest is deterministic for the same app and value and is not reversible
    to the raw session id, target name, or workspace path.
    """
    clean_prefix = str(prefix or "").strip().lower()
    if clean_prefix not in {"bs1", "ws1"}:
        raise ValueError("unsupported strategy reference prefix")
    clean_app = normalize_strategy_app(app) or "unknown"
    clean_value = str(value or "").strip()
    if not clean_value:
        return ""
    raw = f"amaryl:strategy:v1:{clean_prefix}:{clean_app}:{clean_value}".encode("utf-8")
    return f"{clean_prefix}_{hashlib.sha256(raw).hexdigest()[:32]}"


def strategy_binding_ref(app: str, raw_session_id: str) -> str:
    """Return the opaque `bs1_` conversation binding reference for one native session."""
    return opaque_strategy_ref("bs1", app, raw_session_id)


def strategy_workspace_ref(app: str, directory: str) -> str:
    """Return the opaque `ws1_` workspace scope reference for one directory."""
    return opaque_strategy_ref("ws1", app, directory)


def strategy_destination_session_id(handoff_key: object) -> str:
    """Return the deterministic native destination id for one strategy handoff key.

    OpenCode V2 creates sessions during import using `info.id`, so the strategy
    service and adapter must derive the same destination id from the normalized
    handoff key without pre-creating the session.
    """
    key = str(handoff_key or "")
    digest = hashlib.sha256(f"amaryl:strategy-session-create:v1:{key}".encode("utf-8")).hexdigest()[:24]
    return f"ses_{digest}"


def normalize_participant_kind(raw: object) -> str | None:
    """Return the persisted authoritative kind, or None when absent/invalid.

    Never inferred from workspace UI config; only explicit participant/target
    records may carry a kind.
    """
    if not isinstance(raw, str):
        return None
    kind = raw.strip().lower()
    return kind if kind in {"strategy", "execution"} else None


def _participant_matches(participant: object, target_name: str) -> bool:
    key = target_name.strip()
    if not key:
        return False
    lower = key.lower()
    for attr in ("id", "lead", "target", "display"):
        value = getattr(participant, attr, "")
        if isinstance(value, str) and value.strip() and value.strip().lower() == lower:
            return True
    aliases = getattr(participant, "aliases", ()) or ()
    return any(isinstance(alias, str) and alias.strip().lower() == lower for alias in aliases)


def _cfg_lock(cfg: object) -> Any:
    """Return the config's workspace lock (or a no-op context for plain objects)."""
    lock = getattr(cfg, "workspace_lock", None)
    return lock if lock is not None else nullcontext()


def resolve_target_kind(cfg: object, target_name: str) -> str:
    """Resolve the authoritative persisted kind for a participant/target.

    Returns 'strategy', 'execution', or '' when no record names the target.
    Conflicting records fail closed to 'strategy' so a strategy participant can
    never be elevated to execution by a duplicate execution record.
    """
    key = (target_name or "").strip()
    if not key:
        return ""
    kinds: set[str] = set()
    with _cfg_lock(cfg):
        target_kinds = getattr(cfg, "target_kinds", {}) or {}
        if isinstance(target_kinds, dict):
            for raw_key, raw_kind in target_kinds.items():
                if isinstance(raw_key, str) and raw_key.strip().lower() == key.lower():
                    kind = normalize_participant_kind(raw_kind)
                    if kind:
                        kinds.add(kind)
        targets = getattr(cfg, "targets", {}) or {}
        if isinstance(targets, dict):
            for raw_key, target in targets.items():
                if isinstance(target, dict):
                    target_id = str(target.get("id") or raw_key or "").strip()
                    raw_kind = target.get("kind")
                else:
                    target_id = str(getattr(target, "id", raw_key) or "").strip()
                    raw_kind = getattr(target, "kind", "")
                if target_id.lower() == key.lower() or str(raw_key or "").strip().lower() == key.lower():
                    kind = normalize_participant_kind(raw_kind)
                    if kind:
                        kinds.add(kind)
        participants = getattr(cfg, "participants", {}) or {}
        if isinstance(participants, dict):
            for participant in participants.values():
                if _participant_matches(participant, key):
                    kind = normalize_participant_kind(getattr(participant, "kind", ""))
                    if kind:
                        kinds.add(kind)
    if "strategy" in kinds:
        return "strategy"
    if "execution" in kinds:
        return "execution"
    return ""


def is_strategy_target(cfg: object, target_name: str) -> bool:
    return resolve_target_kind(cfg, target_name) == "strategy"


def assert_execution_target_allowed(cfg: object, target_name: str, *, action: str = "execution action") -> None:
    """Fail closed when an execution action targets a kind='strategy' participant."""
    if is_strategy_target(cfg, target_name):
        raise StrategyTargetError(
            f"{action} refused: {target_name!r} is an authoritative kind='strategy' participant"
        )


def participant_record(cfg: object, target_name: str) -> dict[str, object]:
    """Return the persisted participant/target record (with kind) for one target.

    Conflicting participant records fail closed to 'strategy', matching
    resolve_target_kind, so duplicate execution records cannot elevate a
    strategy participant.
    """
    key = (target_name or "").strip()
    if not key:
        return {}
    with _cfg_lock(cfg):
        participants = getattr(cfg, "participants", {}) or {}
        matches: list[tuple[Any, Any]] = []
        if isinstance(participants, dict):
            for pid, participant in participants.items():
                if _participant_matches(participant, key):
                    matches.append((pid, participant))
        resolved = resolve_target_kind(cfg, key)
        if matches:
            kinds: set[str] = set()
            for _, participant in matches:
                kind = normalize_participant_kind(getattr(participant, "kind", ""))
                if kind:
                    kinds.add(kind)
            if "strategy" in kinds or len(kinds) > 1 or resolved == "strategy":
                kind = "strategy"
            elif "execution" in kinds:
                kind = "execution"
            else:
                kind = "execution"
            pid, participant = matches[0]
            return {
                "id": getattr(participant, "id", pid),
                "kind": kind,
                "display": getattr(participant, "display", ""),
                "role": getattr(participant, "role", ""),
                "lead": getattr(participant, "lead", ""),
                "target": getattr(participant, "target", ""),
                "workspace": getattr(participant, "workspace", ""),
                "aliases": list(getattr(participant, "aliases", ()) or ()),
            }
    return {"id": key, "kind": resolved or "execution"}


def annotate_target_kind(cfg: object, row: dict[str, Any]) -> dict[str, Any]:
    """Attach the authoritative persisted kind to a target/participant row."""
    if not isinstance(row, dict):
        return row
    names = [
        str(row.get(key) or "").strip()
        for key in ("target_name", "lead", "target", "participant_id", "id", "name")
        if str(row.get(key) or "").strip()
    ]
    kind = ""
    for name in names:
        resolved = resolve_target_kind(cfg, name)
        if resolved == "strategy":
            kind = "strategy"
            break
        if resolved and not kind:
            kind = resolved
    out = dict(row)
    out["kind"] = kind or "execution"
    return out


def _trusted_cli_path(raw: object) -> Path | None:
    """Return only a strict, user-owned, versioned OpenCode executable."""
    if not isinstance(raw, (str, Path)):
        return None
    path = Path(raw).expanduser()
    if not path.is_absolute() or path.name != "opencode":
        return None
    version_dir = path.parent
    if version_dir.parent != OPENCODE_ROOT or not SEMVER_RE.fullmatch(version_dir.name):
        return None
    try:
        if version_dir.is_symlink():
            return None
        root = OPENCODE_ROOT.resolve(strict=True)
        resolved_version_dir = version_dir.resolve(strict=True)
        if resolved_version_dir != version_dir or resolved_version_dir.parent != root:
            return None
        stat_result = path.stat(follow_symlinks=False)
    except OSError:
        return None
    mode = stat_result.st_mode
    if (
        not stat.S_ISREG(mode)
        or stat_result.st_uid != os.getuid()
        or not mode & stat.S_IXUSR
        or mode & 0o022
    ):
        return None
    return path


def _cache_result(cache_key: tuple[str, str], result: dict[str, str] | None, now: float) -> None:
    _CACHE.set(
        cache_key,
        result,
        ttl=CACHE_TTL_SECONDS,
        max_entries=CACHE_MAX_ENTRIES,
        now=now,
    )


def read_native_session(oc: dict[str, Any], expected_id: str) -> dict[str, str]:
    """Return ``{"session_title", "directory"}`` for one exact native session.

    Any invalid identity, CLI path, response, timeout, or native refusal returns
    an empty mapping. No raw payload, error text, or filesystem path is exposed.
    """
    if not isinstance(oc, dict) or not isinstance(expected_id, str):
        return {}
    session_id = oc.get("session_id")
    if (
        not isinstance(session_id, str)
        or not SESSION_ID_RE.fullmatch(session_id)
        or session_id != expected_id
        or oc.get("server") != "desktop-ssh"
        or oc.get("is_desktop_ssh") is not True
    ):
        return {}
    cli_path = _trusted_cli_path(oc.get("bin"))
    if cli_path is None:
        return {}

    cache_key = (str(cli_path), session_id)
    now = time.monotonic()
    hit, cached_val = _CACHE.get(cache_key, now=now)
    if hit:
        return dict(cached_val) if cached_val is not None else {}

    argv = [
        str(cli_path),
        "api",
        "GET",
        f"/api/session/{expected_id}",
    ]
    try:
        proc = subprocess.run(
            argv,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        _cache_result(cache_key, None, now)
        return {}
    if proc.returncode != 0:
        _cache_result(cache_key, None, now)
        return {}
    try:
        payload = json.loads(proc.stdout)
    except (UnicodeError, json.JSONDecodeError):
        _cache_result(cache_key, None, now)
        return {}

    if not isinstance(payload, dict):
        _cache_result(cache_key, None, now)
        return {}
    row = payload.get("data")
    if not isinstance(row, dict):
        _cache_result(cache_key, None, now)
        return {}
    if row.get("id") != expected_id:
        _cache_result(cache_key, None, now)
        return {}
    location = row.get("location")
    if not isinstance(location, dict):
        _cache_result(cache_key, None, now)
        return {}

    title = row.get("title")
    directory = location.get("directory")
    if (
        not isinstance(title, str)
        or not title.strip()
        or not isinstance(directory, str)
        or not directory.strip()
    ):
        _cache_result(cache_key, None, now)
        return {}
    result = {"session_title": title.strip(), "directory": directory.strip()}
    _cache_result(cache_key, result, now)
    return result


def _normalize_directory(raw: object) -> str:
    if not isinstance(raw, str):
        return ""
    clean = raw.strip()
    if not clean:
        return ""
    return os.path.normpath(os.path.expanduser(clean))


def read_verified_native_session(
    oc: dict[str, Any],
    expected_id: str,
    *,
    expected_title: str = "",
    expected_directory: str = "",
) -> dict[str, str]:
    """Read a native desktop-SSH identity that matches the exact id and optional metadata.

    A matching title alone never selects a session: the exact native id must match
    and, when supplied, the title and directory must match as well. This keeps a
    same-title decoy from being mistaken for the intended thread.
    """
    ident = read_native_session(oc, expected_id)
    if not ident:
        return {}
    if expected_title and ident.get("session_title") != expected_title.strip():
        return {}
    if expected_directory and _normalize_directory(ident.get("directory")) != _normalize_directory(expected_directory):
        return {}
    return ident


def read_verified_loopback_session(
    server_url: str,
    expected_id: str,
    password_file: Path | None = None,
    *,
    expected_title: str = "",
    expected_directory: str = "",
) -> dict[str, str]:
    """Read one exact loopback OpenCode identity and verify optional title/directory."""
    ident = read_loopback_session(server_url, expected_id, password_file)
    if not ident:
        return {}
    if expected_title and ident.get("session_title") != expected_title.strip():
        return {}
    if expected_directory and _normalize_directory(ident.get("directory")) != _normalize_directory(expected_directory):
        return {}
    return ident


def strategy_identity_refs(
    *,
    app: str,
    raw_session_id: str,
    session_title: str = "",
    directory: str = "",
) -> dict[str, str]:
    """Build opaque strategy refs for one native identity (safe to serialize).

    Only opaque refs and the redacted/sanitized title are returned; the raw native
    session id and workspace directory never leave the server.
    """
    clean_app = normalize_strategy_app(app)
    if not clean_app or not isinstance(raw_session_id, str) or not raw_session_id.strip():
        return {}
    clean_sid = raw_session_id.strip()
    clean_title = str(session_title or "").strip()
    clean_directory = str(directory or "").strip()
    out = {
        "binding_ref": strategy_binding_ref(clean_app, clean_sid),
        "session_title": clean_title,
    }
    if clean_directory:
        out["workspace_ref"] = strategy_workspace_ref(clean_app, clean_directory)
    return out


def strategy_native_identity(
    oc: dict[str, Any],
    expected_id: str,
    *,
    app: str = "opencode-desktop",
    expected_title: str = "",
    expected_directory: str = "",
) -> dict[str, str]:
    """Verify a desktop-SSH thread and return opaque binding/workspace refs."""
    ident = read_verified_native_session(
        oc,
        expected_id,
        expected_title=expected_title,
        expected_directory=expected_directory,
    )
    if not ident:
        return {}
    return strategy_identity_refs(
        app=app,
        raw_session_id=expected_id,
        session_title=ident.get("session_title", ""),
        directory=ident.get("directory", ""),
    )


def strategy_loopback_identity(
    server_url: str,
    expected_id: str,
    password_file: Path | None = None,
    *,
    app: str = "opencode-server",
    expected_title: str = "",
    expected_directory: str = "",
) -> dict[str, str]:
    """Verify a loopback OpenCode session and return opaque strategy refs."""
    ident = read_verified_loopback_session(
        server_url,
        expected_id,
        password_file,
        expected_title=expected_title,
        expected_directory=expected_directory,
    )
    if not ident:
        return {}
    return strategy_identity_refs(
        app=app,
        raw_session_id=expected_id,
        session_title=ident.get("session_title", ""),
        directory=ident.get("directory", ""),
    )


def _epoch_to_iso(raw: Any) -> str:
    """Convert OpenCode epoch ms (or s) to ISO-8601 UTC string, else empty string."""
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return ""
    if val <= 0:
        return ""
    seconds = val / 1000.0 if val >= 1_000_000_000_000 else float(val)
    try:
        return datetime.fromtimestamp(seconds, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (OverflowError, OSError, ValueError):
        return ""


def _extract_prompt_summary(item: dict[str, Any], fallback: str) -> str:
    for key in ("title", "permission", "message", "header", "question", "prompt", "description", "tool"):
        val = item.get(key)
        if isinstance(val, str) and val.strip():
            return " ".join(val.split())[:160]
    questions = item.get("questions")
    if isinstance(questions, list) and questions:
        first = questions[0]
        if isinstance(first, dict):
            for key in ("header", "question", "title"):
                val = first.get(key)
                if isinstance(val, str) and val.strip():
                    return " ".join(val.split())[:160]
        elif isinstance(first, str) and first.strip():
            return " ".join(first.split())[:160]
    return fallback


def _parse_pending_prompts(payload: Any, kind: str) -> dict[str, dict[str, str]]:
    """Parse OpenCode `/api/permission` or `/api/question` responses by session_id."""
    raw = payload.get("data") if isinstance(payload, dict) else payload
    items: list[dict[str, Any]] = []
    if isinstance(raw, list):
        items = [x for x in raw if isinstance(x, dict)]
    elif isinstance(raw, dict):
        for k, v in raw.items():
            if isinstance(v, dict):
                entry = dict(v)
                if not any(entry.get(fld) for fld in ("sessionID", "session_id", "sessionId")) and SESSION_ID_RE.fullmatch(str(k)):
                    entry["sessionID"] = str(k)
                items.append(entry)
    out: dict[str, dict[str, str]] = {}
    fallback = "Permission required" if kind == "permission" else "Question waiting"
    for item in items:
        sid = str(item.get("sessionID") or item.get("session_id") or item.get("sessionId") or "").strip()
        if not SESSION_ID_RE.fullmatch(sid):
            continue
        if sid not in out:
            out[sid] = {
                "kind": kind,
                "summary": _extract_prompt_summary(item, fallback),
            }
    return out


def _parse_session_payload(payload: object, expected_id: str) -> dict[str, str] | None:
    if not isinstance(payload, dict):
        return None
    row = payload.get("data")
    if not isinstance(row, dict) or row.get("id") != expected_id:
        return None
    location = row.get("location")
    if not isinstance(location, dict):
        return None
    title = row.get("title")
    directory = location.get("directory")
    if (
        not isinstance(title, str)
        or not title.strip()
        or not isinstance(directory, str)
        or not directory.strip()
    ):
        return None
    out = {"session_title": title.strip(), "directory": directory.strip()}
    t = row.get("time")
    if isinstance(t, dict):
        iso = _epoch_to_iso(t.get("updated") or t.get("created") or 0)
        if iso:
            out["updated_at"] = iso
    return out


def read_loopback_session(
    server_url: str,
    expected_id: str,
    password_file: Path | None = None,
) -> dict[str, str]:
    """Read one exact session identity from a configured loopback OpenCode HTTP server."""
    if not isinstance(server_url, str) or not isinstance(expected_id, str):
        return {}
    if not SESSION_ID_RE.fullmatch(expected_id):
        return {}
    origin = normalize_loopback_origin(server_url, require_port=True, allow_ipv6=True)
    if origin is None:
        return {}
    cache_key = (origin, expected_id)
    now = time.monotonic()
    hit, cached_val = _CACHE.get(cache_key, now=now)
    if hit:
        return dict(cached_val) if cached_val is not None else {}

    try:
        payload = fetch_json(
            f"{origin}/api/session/{expected_id}",
            password_file=password_file,
            timeout=5,
        )
    except (urllib.error.URLError, urllib.error.HTTPError, OSError, TimeoutError, ValueError, UnicodeError, json.JSONDecodeError):
        _cache_result(cache_key, None, now)
        return {}

    result = _parse_session_payload(payload, expected_id)
    _cache_result(cache_key, result, now)
    return dict(result) if result is not None else {}


def opencode_answers(origin: str, timeout: float = 3.0) -> bool:
    """True when the loopback OpenCode server answers at all (a 401 is an answer)."""
    return probe_answers(origin, timeout=timeout)


def execution_pinned_session_map(cfg: object) -> dict[str, str]:
    """Map execution-lead session ids to their pinned lead names.

    Strategy-kind pins are not Execution pins; everything else (including unknown
    lead names) counts as Execution-owned so a strategy operation can never attach
    to or redirect an Execution lead session.
    """
    pins_file = getattr(cfg, "resolved_web_session_pins_file", None)
    out: dict[str, str] = {}
    for lead, sid in read_pinned_lead_sessions(pins_file):
        if resolve_target_kind(cfg, lead) == "strategy":
            continue
        out.setdefault(sid, lead)
    return out


def execution_owned_session_ids(cfg: object) -> dict[str, str]:
    """All native session ids reserved by Execution pins, pair targets, or leads."""
    out = execution_pinned_session_map(cfg)
    pair_targets = getattr(cfg, "pair_targets", {}) or {}
    if isinstance(pair_targets, dict):
        for key, target in pair_targets.items():
            if isinstance(target, dict):
                sid = target.get("opencode_session_id")
            else:
                sid = getattr(target, "opencode_session_id", "")
            if isinstance(sid, str) and SESSION_ID_RE.fullmatch(sid):
                out.setdefault(sid, str(key))
    return out


def is_execution_pinned_session(cfg: object, session_id: str) -> bool:
    sid = str(session_id or "").strip()
    return bool(sid) and sid in execution_pinned_session_map(cfg)


def is_execution_owned_session(cfg: object, session_id: str) -> bool:
    sid = str(session_id or "").strip()
    return bool(sid) and sid in execution_owned_session_ids(cfg)


def assert_session_not_execution_owned(
    cfg: object,
    session_id: str,
    *,
    action: str = "strategy session resume",
) -> None:
    """Fail closed when a strategy action would attach to an Execution session."""
    if is_execution_owned_session(cfg, session_id):
        raise StrategyIsolationError(f"{action} refused: session belongs to Execution")


def assert_strategy_target_allowed(
    cfg: object,
    target_name: str,
    *,
    action: str = "strategy action",
) -> None:
    """Fail closed unless the configured target is an authoritative strategy participant."""
    if resolve_target_kind(cfg, target_name) != "strategy":
        raise StrategyIsolationError(
            f"{action} refused: target is not an authoritative kind='strategy' participant"
        )


_LEAD_PIN_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_WORKERS_CACHE: TtlCache[
    str,
    tuple[set[str], list[dict[str, Any]], dict[str, dict[str, Any]], dict[str, dict[str, str]], bool],
] = TtlCache(ttl_seconds=5.0)
_RUNNING_JOB_STATUSES = frozenset({"running", "active", "busy", "in_progress", "working", "started"})
_V1_PROMPT_UNSUPPORTED_CACHE: TtlCache[str, bool] = TtlCache(ttl_seconds=600.0)
_POOL_HOSTS_LOCK = threading.Lock()
_POOL_HOSTS_JSON_CACHE: dict[str, tuple[int, int, int, dict[str, Any]]] = {}


def read_pinned_lead_sessions(pins_file: Path | None) -> list[tuple[str, str]]:
    """Read `lead=ses_...` pin entries in file order, skipping comments and invalid lines."""
    if pins_file is None:
        return []
    try:
        raw = pins_file.expanduser().read_text(encoding="utf-8")
    except OSError:
        return []
    seen: set[str] = set()
    out: list[tuple[str, str]] = []
    for line in raw.splitlines():
        body = line.split("#", 1)[0].strip()
        if "=" not in body:
            continue
        lead, sid = (part.strip() for part in body.split("=", 1))
        if not lead or lead in seen or not _LEAD_PIN_NAME_RE.fullmatch(lead):
            continue
        if not SESSION_ID_RE.fullmatch(sid):
            continue
        seen.add(lead)
        out.append((lead, sid))
    return out


def _loopback_origin(server_url: str) -> str | None:
    return normalize_loopback_origin(server_url, require_port=True, allow_ipv6=True)


def execution_pin_entries(cfg: object) -> list[tuple[str, str]]:
    """Pinned entries that are not strategy-kind (Execution lead pins only)."""
    pins_file = getattr(cfg, "resolved_web_session_pins_file", None)
    return [
        (lead, sid)
        for lead, sid in read_pinned_lead_sessions(pins_file)
        if resolve_target_kind(cfg, lead) != "strategy"
    ]


# Backwards-compatible alias; the helper only ever returns Execution pins.
strategy_pin_entries = execution_pin_entries


def _job_session_id(item: dict[str, Any]) -> str:
    for key in ("sessionID", "session_id", "sessionId"):
        val = item.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    sess = item.get("session")
    if isinstance(sess, dict):
        for key in ("id", "sessionID", "session_id", "sessionId"):
            val = sess.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    elif isinstance(sess, str) and sess.strip():
        return sess.strip()
    val = item.get("id")
    if isinstance(val, str) and val.strip().startswith("ses_"):
        return val.strip()
    return ""


def _is_running_job(item: dict[str, Any]) -> bool:
    for holder in (item, item.get("info"), item.get("job")):
        if not isinstance(holder, dict):
            continue
        for key in ("status", "state", "type"):
            val = holder.get(key)
            if isinstance(val, str) and val.strip().lower() in _RUNNING_JOB_STATUSES:
                return True
    return False


def _parse_running_job_session_ids(payload: Any) -> set[str]:
    """Extract session IDs of running jobs from tolerant /api/experimental/job shapes."""
    raw = payload.get("data", payload) if isinstance(payload, dict) else payload
    if isinstance(raw, dict):
        for key in ("jobs", "items", "sessions", "running"):
            inner = raw.get(key)
            if isinstance(inner, (list, dict)):
                raw = inner
                break
    out: set[str] = set()
    if isinstance(raw, list):
        for item in raw:
            if isinstance(item, dict) and _is_running_job(item):
                sid = _job_session_id(item)
                if sid:
                    out.add(sid)
    elif isinstance(raw, dict):
        for key, value in raw.items():
            sid = str(key).strip()
            if isinstance(value, dict):
                if _is_running_job(value):
                    candidate = _job_session_id(value) or sid
                    if candidate:
                        out.add(candidate)
            elif isinstance(value, str) and value.strip().lower() in _RUNNING_JOB_STATUSES:
                if sid:
                    out.add(sid)
            elif value is True and SESSION_ID_RE.fullmatch(sid):
                out.add(sid)
    return out


def _fetch_loopback_inventory_status(
    server_url: str,
    password_file: Path | None = None,
    *,
    timeout: float = 4.0,
) -> tuple[
    tuple[set[str], list[dict[str, Any]], dict[str, dict[str, Any]], dict[str, dict[str, str]]],
    bool,
]:
    """Fetch and cache loopback inventory plus whether the server answered."""
    origin = _loopback_origin(server_url)
    if origin is None:
        return (set(), [], {}, {}), False
    pw_key = str(password_file.expanduser()) if password_file is not None else ""
    cache_key = f"{origin}|{pw_key}"
    now = time.monotonic()
    hit, cached = _WORKERS_CACHE.get(cache_key, now=now)
    if hit and cached is not None:
        active_ids, worker_rows, sessions_by_id, attention_by_sid, reachable = cached
        return (active_ids, worker_rows, sessions_by_id, attention_by_sid), reachable

    req_timeout = max(0.5, float(timeout))
    prompt_timeout = min(req_timeout, 2.0)

    active_ids: set[str] = set()
    active_ok = False
    try:
        adata = fetch_json(
            f"{origin}/api/session/active",
            password_file=password_file,
            timeout=req_timeout,
        )
        active_ok = True
        raw_act = adata.get("data") if isinstance(adata, dict) else adata
        if isinstance(raw_act, dict):
            active_ids = {str(k) for k in raw_act.keys()}
        elif isinstance(raw_act, list):
            active_ids = {str(x.get("id") if isinstance(x, dict) else x) for x in raw_act}
    except (urllib.error.URLError, urllib.error.HTTPError, OSError, TimeoutError, ValueError, UnicodeError, json.JSONDecodeError):
        active_ids = set()

    # Newer servers track some running sessions as jobs that /api/session/active omits.
    # Best-effort: legacy servers answer 404 and the active set above stands alone.
    try:
        jdata = fetch_json(
            f"{origin}/api/experimental/job",
            password_file=password_file,
            timeout=prompt_timeout,
        )
        active_ids.update(_parse_running_job_session_ids(jdata))
    except (urllib.error.URLError, urllib.error.HTTPError, OSError, TimeoutError, ValueError, UnicodeError, json.JSONDecodeError):
        pass

    attention_by_sid: dict[str, dict[str, str]] = {}
    for endpoint, kind in (("/api/permission", "permission"), ("/api/question", "question")):
        ep_key = f"{origin}|{endpoint}"
        unsupported, _ = _V1_PROMPT_UNSUPPORTED_CACHE.get(ep_key, now=now)
        if unsupported:
            continue
        try:
            pdata = fetch_json(
                f"{origin}{endpoint}",
                password_file=password_file,
                timeout=prompt_timeout,
            )
            for sid, att in _parse_pending_prompts(pdata, kind).items():
                if sid not in attention_by_sid:
                    attention_by_sid[sid] = att
        except urllib.error.HTTPError as exc:
            if exc.code in (404, 405):
                _V1_PROMPT_UNSUPPORTED_CACHE.set(ep_key, True, now=now)
            continue
        except (urllib.error.URLError, OSError, TimeoutError, ValueError, UnicodeError, json.JSONDecodeError):
            continue

    worker_rows: list[dict[str, Any]] = []
    sessions_by_id: dict[str, dict[str, Any]] = {}
    sessions_ok = False
    try:
        sdata = fetch_json(
            f"{origin}/api/session",
            password_file=password_file,
            timeout=req_timeout,
        )
        sessions_ok = True
        raw_sessions = sdata.get("data") if isinstance(sdata, dict) else sdata
        if isinstance(raw_sessions, list):
            for s in raw_sessions:
                if not isinstance(s, dict):
                    continue
                sid = str(s.get("id") or "")
                if not SESSION_ID_RE.fullmatch(sid):
                    continue
                t = s.get("time") or {}
                if t.get("archived"):
                    continue
                pid = str(s.get("parentID") or "").strip()
                agent = str(s.get("agent") or "").strip().lower()
                meta = s.get("metadata") if isinstance(s.get("metadata"), dict) else {}
                bead = str(meta.get("bead") or "").strip()
                title = str(s.get("title") or bead or sid).strip()
                if not bead:
                    m_title = _WORKER_TITLE_BEAD_RE.match(title)
                    if m_title:
                        bead = m_title.group(1)
                repo = str(meta.get("repo") or "").strip()
                owner_session = str(meta.get("owner_session") or "").strip()
                if owner_session and not SESSION_ID_RE.fullmatch(owner_session):
                    owner_session = ""
                worktree = str(meta.get("worktree") or "").strip()
                if not worktree:
                    loc = s.get("location") if isinstance(s.get("location"), dict) else {}
                    worktree = str(loc.get("directory") or "").strip()
                updated = int(t.get("updated") or t.get("created") or 0)
                updated_at = _epoch_to_iso(updated)
                busy_at = _epoch_to_iso(int(t.get("busy") or 0)) if t.get("busy") else ""
                active = sid in active_ids
                att = attention_by_sid.get(sid)
                needs_attention = att["kind"] if att else ""
                attention_summary = att["summary"] if att else ""
                effective_parent = pid or owner_session
                sessions_by_id[sid] = {
                    "session_id": sid,
                    "direct_parent_id": pid,
                    "parent_id": effective_parent,
                    "owner_session": owner_session,
                    "repo": repo,
                    "worktree": worktree,
                    "agent": agent,
                    "bead": bead,
                    "title": title,
                    "active": active,
                    "updated": updated,
                    "updated_at": updated_at,
                    "last_progress_at": updated_at,
                    "busy_at": busy_at,
                    "needs_attention": needs_attention,
                    "attention_summary": attention_summary,
                }
                if effective_parent:
                    worker_rows.append({
                        "session_id": sid,
                        "parent_id": effective_parent,
                        "owner_session": owner_session,
                        "repo": repo,
                        "worktree": worktree,
                        "bead": bead,
                        "title": title,
                        "active": active,
                        "updated": updated,
                        "updated_at": updated_at,
                        "last_progress_at": updated_at,
                        "busy_at": busy_at,
                        "needs_attention": needs_attention,
                        "attention_summary": attention_summary,
                    })
    except (urllib.error.URLError, urllib.error.HTTPError, OSError, TimeoutError, ValueError, UnicodeError, json.JSONDecodeError):
        worker_rows = []
        sessions_by_id = {}

    reachable = active_ok or sessions_ok
    entry = (active_ids, worker_rows, sessions_by_id, attention_by_sid, reachable)
    _WORKERS_CACHE.set(cache_key, entry, ttl=5.0, now=now)
    return (active_ids, worker_rows, sessions_by_id, attention_by_sid), reachable


def _fetch_loopback_inventory(
    server_url: str,
    password_file: Path | None = None,
    *,
    timeout: float = 4.0,
) -> tuple[set[str], list[dict[str, Any]], dict[str, dict[str, Any]], dict[str, dict[str, str]]]:
    """Fetch and cache active IDs, worker rows, sessions, and pending prompts from loopback OpenCode."""
    entry, _ = _fetch_loopback_inventory_status(server_url, password_file, timeout=timeout)
    return entry

def list_loopback_sessions(
    server_url: str,
    session_ids: set[str],
    password_file: Path | None = None,
) -> dict[str, dict[str, Any]]:
    """Return live session metadata (title, active state, updated_at, needs_attention) for requested session IDs."""
    if not isinstance(server_url, str) or not session_ids:
        return {}
    active_ids, _, sessions_by_id, attention_by_sid = _fetch_loopback_inventory(server_url, password_file)
    out: dict[str, dict[str, Any]] = {}
    for sid in session_ids:
        if not SESSION_ID_RE.fullmatch(sid):
            continue
        if sid in sessions_by_id:
            out[sid] = dict(sessions_by_id[sid])
            continue
        # Older pinned lead sessions may fall past /api/session's first page: verify directly.
        verified = read_loopback_session(server_url, sid, password_file)
        if verified:
            att = attention_by_sid.get(sid)
            out[sid] = {
                "session_id": sid,
                "title": verified.get("session_title") or sid,
                "active": sid in active_ids,
                "updated": 0,
                "updated_at": verified.get("updated_at") or "",
                "needs_attention": att["kind"] if att else "",
                "attention_summary": att["summary"] if att else "",
            }
    return out


def list_loopback_workers(
    server_url: str,
    parent_ids: set[str],
    password_file: Path | None = None,
) -> dict[str, list[dict[str, Any]]]:
    """Return active/recent child worker sessions keyed by parent lead session ID."""
    if not isinstance(server_url, str) or not parent_ids:
        return {}
    _, rows, _, _ = _fetch_loopback_inventory(server_url, password_file)

    by_parent: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        pid = row["parent_id"]
        if pid not in parent_ids or row["session_id"] in parent_ids:
            continue
        by_parent.setdefault(pid, []).append(row)
    for pid, items in by_parent.items():
        items.sort(key=lambda r: (not r["active"], -r["updated"]))
        # Keep all active workers plus up to 3 most recent finished workers
        active_items = [r for r in items if r["active"]]
        recent_items = [r for r in items if not r["active"]][:3]
        by_parent[pid] = [*active_items, *recent_items]
    return by_parent


def _read_hosts_json_cached(state_file: Path) -> dict[str, Any] | None:
    expanded = state_file.expanduser()
    key = str(expanded)
    try:
        st = expanded.stat()
        sig = (st.st_mtime_ns, st.st_size, st.st_ino)
    except OSError:
        with _POOL_HOSTS_LOCK:
            _POOL_HOSTS_JSON_CACHE.pop(key, None)
        return None
    with _POOL_HOSTS_LOCK:
        cached = _POOL_HOSTS_JSON_CACHE.get(key)
        if cached is not None and cached[:3] == sig:
            return cached[3]
    try:
        raw = expanded.read_text(encoding="utf-8")
        payload = json.loads(raw)
    except (OSError, UnicodeError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    with _POOL_HOSTS_LOCK:
        _POOL_HOSTS_JSON_CACHE[key] = (sig[0], sig[1], sig[2], payload)
    return payload


def read_worker_pool_hosts(
    state_file: Path | None,
    *,
    exclude_urls: set[str] | None = None,
) -> list[dict[str, Any]]:
    """Read healthy ACTIVE/DRAINING loopback worker-pool hosts from hosts.json.

    Gracefully returns an empty list when the file is missing, unreadable, or invalid.
    Only validated loopback HTTP origins are ever accepted (SSRF boundary).
    Optional per-host ``password_ref`` paths are validated safely (regular file,
    no symlink escape, readable).
    """
    if state_file is None:
        return []
    payload = _read_hosts_json_cached(state_file)
    if not isinstance(payload, dict):
        return []
    hosts_raw = payload.get("hosts")
    if not isinstance(hosts_raw, dict):
        return []

    excluded = {
        origin
        for u in (exclude_urls or set())
        if (origin := _loopback_origin(u)) is not None
    }
    seen_names: set[str] = set()
    seen_urls: set[str] = set()
    out: list[dict[str, Any]] = []
    for key, entry in hosts_raw.items():
        if not isinstance(entry, dict):
            continue
        name = str(entry.get("name") or key or "").strip()
        if not name or name in seen_names or not POOL_HOST_NAME_RE.fullmatch(name):
            continue
        state = str(entry.get("state") or "").strip().upper()
        if state not in POOL_ELIGIBLE_STATES:
            continue
        if "healthy" in entry and not entry.get("healthy"):
            continue
        raw_url = str(entry.get("url") or "").strip()
        if not raw_url:
            port_val = entry.get("local_port")
            if isinstance(port_val, int) and 1024 <= port_val <= 65535:
                raw_url = f"http://127.0.0.1:{port_val}"
        origin = _loopback_origin(raw_url)
        if origin is None or origin in excluded or origin in seen_urls:
            continue
        backend = str(entry.get("backend") or "remote").strip()[:32] or "remote"
        slot_val = entry.get("slot")
        slot = int(slot_val) if isinstance(slot_val, int) and not isinstance(slot_val, bool) else 999
        raw_pw_ref = entry.get("password_ref")
        has_pw_ref = raw_pw_ref is not None and str(raw_pw_ref).strip() != ""
        pw_ref_path = validate_password_file(raw_pw_ref) if has_pw_ref else None
        seen_names.add(name)
        seen_urls.add(origin)
        out.append({
            "name": name,
            "url": origin,
            "backend": backend,
            "state": state,
            "slot": slot,
            "password_ref": pw_ref_path,
            "password_ref_invalid": bool(has_pw_ref and pw_ref_path is None),
            "password_set": bool(entry.get("password_set", pw_ref_path is not None)),
        })
    out.sort(key=lambda h: (h["slot"], h["name"]))
    return out


def resolve_pool_host(
    state_file: Path | None,
    host_name: str,
    *,
    exclude_urls: set[str] | None = None,
) -> dict[str, Any] | None:
    """Resolve one validated pool host name to its allowlisted host record, else None."""
    clean = (host_name or "").strip()
    if not clean or not POOL_HOST_NAME_RE.fullmatch(clean):
        return None
    for host in read_worker_pool_hosts(state_file, exclude_urls=exclude_urls):
        if host["name"] == clean:
            return host
    return None


def resolve_pool_host_url(
    state_file: Path | None,
    host_name: str,
    *,
    exclude_urls: set[str] | None = None,
) -> str | None:
    """Resolve one validated pool host name to its allowlisted loopback URL, else None."""
    host = resolve_pool_host(state_file, host_name, exclude_urls=exclude_urls)
    return str(host["url"]) if host is not None else None


def resolve_pool_host_password_file(
    host: dict[str, Any],
    fallback: Path | None = None,
) -> Path | None:
    """Return validated per-host password_ref, or fallback when absent; fail closed if invalid."""
    pw_ref = host.get("password_ref")
    if isinstance(pw_ref, Path):
        return pw_ref
    if host.get("password_ref_invalid"):
        return None
    return fallback


def _collect_host_workers(
    host: dict[str, Any],
    password_file: Path | None,
) -> tuple[list[dict[str, Any]], bool]:
    effective_pw = resolve_pool_host_password_file(host, fallback=password_file)
    (_, _, sessions_by_id, _), reachable = _fetch_loopback_inventory_status(
        host["url"], effective_pw, timeout=2.0
    )
    if not sessions_by_id:
        return [], reachable
    host_sids = set(sessions_by_id.keys())
    rows: list[dict[str, Any]] = []
    for sid, s in sessions_by_id.items():
        # Skip sub-agent children spawned by another session on the same remote host
        # unless the sub-agent itself needs human attention.
        direct_parent = str(s.get("direct_parent_id") or "")
        if direct_parent and direct_parent in host_sids and not s.get("needs_attention"):
            continue
        rows.append({
            "session_id": sid,
            "parent_id": str(s.get("owner_session") or s.get("parent_id") or ""),
            "owner_session": str(s.get("owner_session") or ""),
            "repo": str(s.get("repo") or ""),
            "worktree": str(s.get("worktree") or ""),
            "bead": str(s.get("bead") or ""),
            "title": str(s.get("title") or sid),
            "active": bool(s.get("active")),
            "updated": int(s.get("updated") or 0),
            "updated_at": str(s.get("updated_at") or ""),
            "last_progress_at": str(s.get("last_progress_at") or s.get("updated_at") or ""),
            "needs_attention": str(s.get("needs_attention") or ""),
            "attention_summary": str(s.get("attention_summary") or ""),
            "remote": True,
            "worker_host": str(host["name"]),
            "worker_backend": str(host["backend"]),
            "worker_state": str(host["state"]),
            "worker_server": str(host["url"]),
        })
    return rows, reachable


def list_remote_pool_workers(
    state_file: Path | None,
    password_file: Path | None = None,
    *,
    exclude_urls: set[str] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Discover healthy remote worker-pool hosts and collect their worker sessions.

    Returns ``(hosts, worker_rows)`` sorted active-first then newest-updated.
    """
    hosts = read_worker_pool_hosts(state_file, exclude_urls=exclude_urls)
    if not hosts:
        return [], []
    all_rows: list[dict[str, Any]] = []
    if len(hosts) == 1:
        rows, reachable = _collect_host_workers(hosts[0], password_file)
        hosts[0]["reachable"] = reachable
        all_rows.extend(rows)
    else:
        with ThreadPoolExecutor(max_workers=min(4, len(hosts))) as pool:
            futures = [(h, pool.submit(_collect_host_workers, h, password_file)) for h in hosts]
            for host, fut in futures:
                try:
                    rows, reachable = fut.result()
                except Exception:
                    rows, reachable = [], False
                host["reachable"] = reachable
                all_rows.extend(rows)
    all_rows.sort(key=lambda r: (not r["active"], -r["updated"]))
    return hosts, all_rows
