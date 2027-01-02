"""Opaque server-side Strategy handles and confirmed OpenCode/AGY handoff.

The Strategy web surface must never receive raw native session ids, target
names, workspace paths, account labels, or credentials. This module owns the
private routing table that maps opaque CSPRNG handles (``sh1_``, ``ph1_``,
``hh1_``, ``pm1_``, ``bh1_``, ``hk1_``) to native coordinates and resolves
them only on the server side. The registry is a 0600 JSON file in a private
strategy state directory and stores routing metadata and handoff digests/counts
only, never transcript content.

The service layer supports direct resume of an existing OpenCode thread when it
is safely accessible, otherwise a confirmed one-time transfer with preview
metadata. Strategy targets never register an Execution lead, inherit Execution
pins/schedules/review-ping, or write Execution state. Unlink/revocation ends
handle access without deleting native history.
"""

from __future__ import annotations

import asyncio
import copy
import hashlib
import hmac
import inspect
import json
import logging
import os
import re
import secrets
import tempfile
import threading
import time
from collections.abc import AsyncIterator, Iterable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote, unquote

from .opencode_client import loopback_opencode_base, normalize_loopback_origin
from .session_identity import (
    SESSION_ID_RE,
    StrategyIsolationError,
    assert_session_not_execution_owned,
    assert_strategy_target_allowed,
    is_execution_owned_session,
    normalize_strategy_app,
    read_worker_pool_hosts,
    resolve_target_kind,
    strategy_binding_ref,
    strategy_destination_session_id,
    strategy_workspace_ref,
)

try:  # POSIX advisory locking; tests run on Linux, keep a portable fallback.
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback
    fcntl = None  # type: ignore[assignment]

logger = logging.getLogger("amaryl.strategy_handles")

SESSION_HANDLE_PREFIX = "sh1_"
PARTICIPANT_HANDLE_PREFIX = "ph1_"
HOST_HANDLE_PREFIX = "hh1_"
PERMISSION_HANDLE_PREFIX = "pm1_"
BLOB_HANDLE_PREFIX = "bh1_"
HANDOFF_KEY_PREFIX = "hk1_"

HANDLE_HEX_CHARS = 32
HANDLE_PATTERNS: dict[str, re.Pattern[str]] = {
    SESSION_HANDLE_PREFIX: re.compile(r"^sh1_[0-9a-f]{32}$"),
    PARTICIPANT_HANDLE_PREFIX: re.compile(r"^ph1_[0-9a-f]{32}$"),
    HOST_HANDLE_PREFIX: re.compile(r"^hh1_[0-9a-f]{32}$"),
    PERMISSION_HANDLE_PREFIX: re.compile(r"^pm1_[0-9a-f]{32}$"),
    BLOB_HANDLE_PREFIX: re.compile(r"^bh1_[0-9a-f]{32}$"),
    HANDOFF_KEY_PREFIX: re.compile(r"^hk1_[0-9a-f]{32}$"),
}

STRATEGY_OPERATIONS = frozenset({"read", "stream", "send", "cancel", "asset", "permission", "delete"})
DEFAULT_SESSION_OPERATIONS = (
    "read",
    "stream",
    "send",
    "cancel",
    "asset",
    "permission",
    "delete",
)
DEFAULT_SESSION_TTL_SECONDS = 12 * 60 * 60
DIRECT_RESUME_APPS = frozenset({"opencode-desktop", "opencode-server"})
TERMINAL_GONE_STATES = frozenset({"revoked", "unlinked", "superseded", "torn_down"})
REGISTRY_FILENAME = "strategy_handles.json"
LOCK_FILENAME = "strategy_handles.lock"
REGISTRY_VERSION = 1

REQUIRED_BINDING_FIELDS = ("principal", "client", "account", "project", "destination", "revision")

HANDOFF_OMISSIONS = (
    "live turn state and in-flight output",
    "pending permission prompts",
    "binary assets and attachments",
    "execution lead metadata, pins, schedules, and review-ping state",
    "source messages added after confirmation",
)
NO_SYNC_NOTICE = (
    "One-time copy only: later messages in the source conversation are not synchronized "
    "to the destination, and new destination turns are not written back to the source."
)

_RAW_SESSION_RE = re.compile(r"\bses_[A-Za-z0-9_-]{1,100}\b")
_RAW_PERMISSION_RE = re.compile(r"\bperm_[A-Za-z0-9._-]{1,120}\b")
_PRIVATE_PATH_RE = re.compile(r"(?<![A-Za-z0-9._-])(?:/?)(?:home|Users)/[^\s\"'<>]+")
_ASSET_URL_RE = re.compile(r"/api/opencode/sessions/([^/\"'?#\s]+)/assets/([^/\"'?#\s]+)/content")
_SESSION_ROUTE_RE = re.compile(r"/api/opencode/sessions/([^/\"'?#\s]+)")

_DROP_KEYS = frozenset(
    {
        "password",
        "password_file",
        "passwordFile",
        "token",
        "secret",
        "credential",
        "credentials",
        "account_label",
        "accountLabel",
        "account_name",
        "accountName",
        "profile",
    }
)
_SESSION_ID_KEYS = frozenset({"session_id", "sessionId", "sessionID"})
_SERVER_KEYS = frozenset({"server", "server_key", "serverKey"})
_TARGET_KEYS = frozenset({"target", "target_name", "targetName"})
_WORKSPACE_KEYS = frozenset({"cwd", "directory", "workspace", "workspace_dir", "workspaceDir", "workdir"})
_ACCOUNT_KEYS = frozenset({"account", "account_ref", "accountRef"})
_BLOB_KEYS = frozenset({"blob", "blob_id", "blobID", "blobId"})
_SAFE_SSE_EVENTS = frozenset({
    "snapshot",
    "delta",
    "heartbeat",
    "error",
    "message",
    "status",
    "text_delta",
    "thought_delta",
    "text_ended",
    "thought_ended",
    "tool_call",
    "tool_call_update",
    "user_message",
    "state_update",
    "usage_update",
    "permission_asked",
    "permission_replied",
})


def _iso_time(value: float | int | None) -> str | None:
    if value is None:
        return None
    try:
        return datetime.fromtimestamp(float(value), tz=timezone.utc).isoformat()
    except (OverflowError, OSError, ValueError):
        return None


def new_opaque_handle(prefix: str) -> str:
    """Return a CSPRNG opaque handle carrying 128 bits of entropy."""
    pattern = HANDLE_PATTERNS.get(prefix)
    if pattern is None:
        raise ValueError("unsupported strategy handle prefix")
    return f"{prefix}{secrets.token_hex(HANDLE_HEX_CHARS // 2)}"


def is_strategy_handle(value: object, prefix: str) -> bool:
    if not isinstance(value, str):
        return False
    pattern = HANDLE_PATTERNS.get(prefix)
    return bool(pattern and pattern.fullmatch(value))


def normalize_strategy_key(raw: object, *, prefix: str = HANDOFF_KEY_PREFIX) -> str:
    """Return a stable opaque idempotency/handoff key.

    A caller-provided opaque key is kept; a readable caller key is hashed into a
    stable ``hk1_`` value so the registry never stores the readable form.
    """
    clean = str(raw or "").strip()
    if not clean:
        return new_opaque_handle(prefix)
    if is_strategy_handle(clean, prefix):
        return clean
    digest = hashlib.sha256(f"amaryl:strategy-key:v1:{prefix}:{clean}".encode("utf-8")).hexdigest()[:32]
    return f"{prefix}{digest}"


def binding_digest(field_name: str, value: object) -> str:
    raw = f"amaryl:strategy-binding:v1:{field_name}:{str(value or '').strip()}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:32]


def opaque_binding_ref(prefix: str, field_name: str, value: object) -> str:
    clean = str(value or "").strip()
    if not clean:
        return ""
    return f"{prefix}_{binding_digest(field_name, clean)[:24]}"


def account_ref_for(account: object) -> str:
    return opaque_binding_ref("ac", "account", account)


def project_ref_for(project: object) -> str:
    return opaque_binding_ref("prj", "project", project)


def destination_ref_for(destination: object) -> str:
    return opaque_binding_ref("dst", "destination", destination)


def redact_strategy_text(text: object, *, raw_values: Iterable[str] = ()) -> str:
    """Strip native ids, private paths, and known raw values from arbitrary text."""
    value = str(text if text is not None else "")
    if not value:
        return ""
    raws = sorted((str(r) for r in raw_values if r), key=len, reverse=True)
    for raw in raws:
        if raw and raw in value:
            value = value.replace(raw, "[redacted]")
    value = _ASSET_URL_RE.sub("/api/opencode/sessions/[redacted]/assets/[redacted]/content", value)
    value = _PRIVATE_PATH_RE.sub("[redacted-path]", value)
    value = _RAW_SESSION_RE.sub("[redacted-session]", value)
    value = _RAW_PERMISSION_RE.sub("[redacted-permission]", value)
    return value


class StrategyLogFilter(logging.Filter):
    """Defense-in-depth log filter that redacts raw strategy identifiers."""

    def __init__(self, raw_values: Iterable[str] = ()):
        super().__init__()
        self._raw_values = tuple(str(value) for value in raw_values if str(value))

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            message = record.getMessage()
        except Exception:
            message = str(record.msg)
        record.msg = redact_strategy_text(message, raw_values=self._raw_values)
        record.args = ()
        return True


class StrategyHandleError(Exception):
    """Base public error with an HTTP status and a sanitized body."""

    status_code = 400
    code = "strategy_error"
    default_message = "Strategy request failed."

    def __init__(
        self,
        message: str = "",
        *,
        status_code: int | None = None,
        code: str | None = None,
    ) -> None:
        clean = redact_strategy_text(message) if message else self.default_message
        super().__init__(clean)
        self.message = clean
        self.public_message = clean
        if status_code is not None:
            self.status_code = int(status_code)
        if code is not None:
            self.code = str(code)

    def to_public(self) -> dict[str, Any]:
        return {"ok": False, "error": {"code": self.code, "message": self.public_message}}


class StrategyHandleNotFound(StrategyHandleError):
    status_code = 404
    code = "handle_not_found"
    default_message = "Strategy session is not available."


class StrategyHandleGone(StrategyHandleError):
    status_code = 410
    code = "handle_gone"
    default_message = "Strategy session has ended."


class StrategyHandleForbidden(StrategyHandleError):
    status_code = 403
    code = "forbidden"
    default_message = "Strategy session access is not authorized."


class StrategyHandleInvalid(StrategyHandleError):
    status_code = 400
    code = "invalid_request"
    default_message = "Invalid strategy request."


class StrategyHandleConflict(StrategyHandleError):
    status_code = 409
    code = "conflict"
    default_message = "Strategy session conflict."


class StrategyNativeError(StrategyHandleError):
    status_code = 502
    code = "native_operation_failed"
    default_message = "Strategy native operation failed."


@dataclass(frozen=True)
class StrategyBinding:
    """Caller/participant binding dimensions checked on every handle resolution."""

    principal: str
    client: str
    account: str
    project: str
    destination: str
    revision: str
    kind: str = "strategy"
    participant: str = ""
    app: str = "opencode-desktop"

    def digests(self) -> dict[str, str]:
        return {name: binding_digest(name, getattr(self, name)) for name in REQUIRED_BINDING_FIELDS}

    def participant_digest(self) -> str:
        return binding_digest("participant", self.participant) if self.participant else ""

    def public_refs(self) -> dict[str, str]:
        return {
            "account_ref": account_ref_for(self.account),
            "project_ref": project_ref_for(self.project),
            "destination_ref": destination_ref_for(self.destination),
            "revision_ref": opaque_binding_ref("rev", "revision", self.revision),
        }


def _field_from(raw: Any, name: str, default: str = "") -> str:
    if isinstance(raw, Mapping):
        value = raw.get(name, default)
    else:
        value = getattr(raw, name, default)
    return str(value or "").strip()


def normalize_strategy_binding(raw: Any) -> StrategyBinding:
    if isinstance(raw, StrategyBinding):
        candidate = raw
    else:
        if raw is None:
            raise StrategyHandleInvalid("strategy binding is required")
        kind_raw = _field_from(raw, "kind", "strategy").lower()
        if kind_raw != "strategy":
            raise StrategyHandleInvalid("strategy binding kind must be 'strategy'")
        values: dict[str, str] = {}
        for name in REQUIRED_BINDING_FIELDS:
            value = _field_from(raw, name)
            if not value:
                raise StrategyHandleInvalid(f"strategy binding field is required: {name}")
            values[name] = value
        app_raw = _field_from(raw, "app", "opencode-desktop")
        app = normalize_strategy_app(app_raw or "opencode-desktop")
        if not app:
            raise StrategyHandleInvalid("unsupported strategy app")
        candidate = StrategyBinding(
            kind="strategy",
            participant=_field_from(raw, "participant"),
            app=app,
            **values,
        )
    if candidate.kind.strip().lower() != "strategy":
        raise StrategyHandleInvalid("strategy binding kind must be 'strategy'")
    for name in REQUIRED_BINDING_FIELDS:
        if not str(getattr(candidate, name, "")).strip():
            raise StrategyHandleInvalid(f"strategy binding field is required: {name}")
    app = normalize_strategy_app(candidate.app or "opencode-desktop")
    if not app:
        raise StrategyHandleInvalid("unsupported strategy app")
    return StrategyBinding(
        principal=candidate.principal.strip(),
        client=candidate.client.strip(),
        account=candidate.account.strip(),
        project=candidate.project.strip(),
        destination=candidate.destination.strip(),
        revision=candidate.revision.strip(),
        kind="strategy",
        participant=candidate.participant.strip(),
        app=app,
    )


def normalize_caller(caller: Any, *, operation: str | None = None) -> dict[str, Any]:
    """Validate and digest caller binding dimensions (handle possession is not authorization)."""
    if caller is None:
        raise StrategyHandleForbidden("caller binding is required")
    if isinstance(caller, StrategyBinding):
        binding = normalize_strategy_binding(caller)
        participant_handle = ""
        op = ""
    else:
        kind_raw = _field_from(caller, "kind", "strategy").lower() or "strategy"
        if kind_raw != "strategy":
            raise StrategyHandleForbidden("strategy access requires a strategy caller")
        values: dict[str, str] = {}
        for name in REQUIRED_BINDING_FIELDS:
            value = _field_from(caller, name)
            if not value:
                raise StrategyHandleForbidden("caller binding is incomplete")
            values[name] = value
        binding = StrategyBinding(kind="strategy", **values)
        participant_handle = _field_from(caller, "participant_handle")
        op = _field_from(caller, "operation")
    op = str(operation or op or "read").strip().lower() or "read"
    if op not in STRATEGY_OPERATIONS:
        raise StrategyHandleForbidden("strategy operation is not allowed")
    participant = binding.participant or _field_from(caller, "participant")
    return {
        "digests": binding.digests(),
        "participant_digest": binding_digest("participant", participant) if participant else "",
        "participant_handle": participant_handle,
        "operation": op,
    }


def _constant_time_equal(left: str, right: str) -> bool:
    return hmac.compare_digest(str(left or ""), str(right or ""))


def _digests_match(stored: Mapping[str, Any], supplied: Mapping[str, str]) -> bool:
    if not isinstance(stored, Mapping) or not isinstance(supplied, Mapping):
        return False
    for name in REQUIRED_BINDING_FIELDS:
        expected = str(stored.get(name) or "")
        actual = str(supplied.get(name) or "")
        if not expected or not actual or not _constant_time_equal(expected, actual):
            return False
    return True


def _participant_binding_ok(record: Mapping[str, Any], caller_info: Mapping[str, Any]) -> bool:
    stored_pdigest = str(record.get("participant_digest") or "")
    stored_ph = str(record.get("participant_handle") or "")
    caller_pdigest = str(caller_info.get("participant_digest") or "")
    caller_ph = str(caller_info.get("participant_handle") or "")
    if not stored_pdigest and not stored_ph:
        return False
    if stored_pdigest:
        if caller_pdigest:
            if not _constant_time_equal(stored_pdigest, caller_pdigest):
                return False
        elif caller_ph:
            if not stored_ph or not _constant_time_equal(stored_ph, caller_ph):
                return False
        else:
            return False
    if stored_ph:
        if caller_ph:
            if not _constant_time_equal(stored_ph, caller_ph):
                return False
        elif caller_pdigest:
            if stored_pdigest and not _constant_time_equal(stored_pdigest, caller_pdigest):
                return False
        else:
            return False
    if caller_pdigest and not stored_pdigest:
        return False
    if caller_ph and not stored_ph:
        return False
    return True


@dataclass(frozen=True)
class NativeSessionRef:
    """Server-only native coordinates. Raw fields are hidden from repr/str."""

    raw_session_id: str = field(default="", repr=False)
    raw_target_name: str = field(default="", repr=False)
    upstream_ref: str = field(default="", repr=False)
    workspace_dir: str = field(default="", repr=False)
    password_file: Path | None = field(default=None, repr=False)
    account_label: str = field(default="", repr=False)
    app: str = "opencode-desktop"
    kind: str = "strategy"
    host_ref: str = ""
    session_handle: str = ""
    participant_handle: str = ""
    binding_ref: str = ""
    workspace_ref: str = ""
    destination_ref: str = ""
    account_ref: str = ""
    project_ref: str = ""
    profile: str = ""
    root_ref: str = ""
    handoff_key: str = ""

    def __repr__(self) -> str:
        return (
            "NativeSessionRef("
            f"app={self.app!r}, kind={self.kind!r}, host_ref={self.host_ref!r}, "
            f"session_handle={self.session_handle!r})"
        )

    __str__ = __repr__

    def raw_values(self) -> list[str]:
        return [value for value in (self.raw_session_id, self.raw_target_name, self.upstream_ref, self.workspace_dir, self.account_label) if value]


class StrategyHandle(str):
    """Opaque handle string carrying a sanitized public record."""

    def __new__(cls, value: str, record: Mapping[str, Any] | None = None):
        obj = super().__new__(cls, value)
        obj._record = copy.deepcopy(dict(record or {}))
        return obj

    def __getitem__(self, key: Any) -> Any:
        if isinstance(key, (int, slice)):
            return super().__getitem__(key)
        return self._record[str(key)]

    def get(self, key: str, default: Any = None) -> Any:
        return self._record.get(str(key), default)

    def to_public(self) -> dict[str, Any]:
        return copy.deepcopy(self._record)

    @property
    def handle(self) -> str:
        return str(self)


class StrategyPublicView(Mapping[str, Any]):
    """Mapping over sanitized public fields only; raw coordinates stay off repr."""

    def __init__(self, public: Mapping[str, Any]):
        self._public = copy.deepcopy(dict(public))

    def __getitem__(self, key: str) -> Any:
        return self._public[key]

    def __iter__(self) -> Iterator[str]:
        return iter(self._public)

    def __len__(self) -> int:
        return len(self._public)

    def __repr__(self) -> str:
        return f"{type(self).__name__}({self._public!r})"

    def to_public(self) -> dict[str, Any]:
        return copy.deepcopy(self._public)

    def get(self, key: str, default: Any = None) -> Any:
        return self._public.get(key, default)

    @property
    def handle(self) -> str:
        return str(
            self._public.get("session_handle")
            or self._public.get("participant_handle")
            or self._public.get("host_ref")
            or ""
        )


class ResolvedStrategySession(StrategyPublicView):
    """Resolved strategy session: public mapping plus server-only NativeSessionRef."""

    def __init__(
        self,
        public: Mapping[str, Any],
        *,
        raw: NativeSessionRef,
        record: Mapping[str, Any] | None = None,
    ):
        super().__init__(public)
        self._raw = raw
        self._record = dict(record or {})

    @property
    def raw(self) -> NativeSessionRef:
        return self._raw

    @property
    def session_handle(self) -> str:
        return str(self._public["session_handle"])

    @property
    def participant_handle(self) -> str:
        return str(self._public.get("participant_handle") or "")

    @property
    def host_ref(self) -> str:
        return str(self._public.get("host_ref") or "")

    @property
    def app(self) -> str:
        return str(self._public.get("app") or "")

    @property
    def kind(self) -> str:
        return str(self._public.get("kind") or "")

    @property
    def state(self) -> str:
        return str(self._public.get("state") or "")

    @property
    def binding_ref(self) -> str:
        return str(self._public.get("binding_ref") or "")

    @property
    def workspace_ref(self) -> str:
        return str(self._public.get("workspace_ref") or "")

    @property
    def destination_ref(self) -> str:
        return str(self._public.get("destination_ref") or "")

    @property
    def account_ref(self) -> str:
        return str(self._public.get("account_ref") or "")

    @property
    def project_ref(self) -> str:
        return str(self._public.get("project_ref") or "")

    @property
    def handoff_key(self) -> str:
        return str(self._public.get("handoff_key") or "")

    @property
    def operations(self) -> frozenset[str]:
        raw_ops = self._public.get("operations") or ()
        return frozenset(str(op) for op in raw_ops)

    def assert_operation(self, operation: str) -> None:
        if str(operation or "").strip().lower() not in self.operations:
            raise StrategyHandleForbidden("strategy operation is not allowed for this handle")


class StrategyParticipant(StrategyPublicView):
    @property
    def participant_handle(self) -> str:
        return str(self._public["participant_handle"])

    @property
    def state(self) -> str:
        return str(self._public.get("state") or "")

    @property
    def operations(self) -> frozenset[str]:
        return frozenset(str(op) for op in (self._public.get("operations") or ()))


class StrategyHost(StrategyPublicView):
    @property
    def host_ref(self) -> str:
        return str(self._public["host_ref"])

    @property
    def state(self) -> str:
        return str(self._public.get("state") or "")


@dataclass(frozen=True)
class ResolvedPermission:
    session: ResolvedStrategySession
    permission_handle: str
    raw_perm_id: str = field(repr=False)

    def __repr__(self) -> str:
        return (
            "ResolvedPermission("
            f"session_handle={self.session.session_handle!r}, "
            f"permission_handle={self.permission_handle!r})"
        )

    def to_public(self) -> dict[str, Any]:
        return {
            "session_handle": self.session.session_handle,
            "permission_handle": self.permission_handle,
        }


@dataclass(frozen=True)
class ResolvedBlob:
    session: ResolvedStrategySession
    blob_handle: str
    raw_blob_id: str = field(repr=False)

    def __repr__(self) -> str:
        return (
            "ResolvedBlob("
            f"session_handle={self.session.session_handle!r}, "
            f"blob_handle={self.blob_handle!r})"
        )

    def to_public(self) -> dict[str, Any]:
        return {
            "session_handle": self.session.session_handle,
            "blob_handle": self.blob_handle,
        }


_PERMISSION_ID_FIELDS = ("id", "perm_id", "permId", "permission_id", "permissionId")


def _collect_permission_ids(payload: Any) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()

    def _add(value: Any) -> None:
        if not isinstance(value, str):
            return
        clean = value.strip()
        if clean and clean not in seen:
            seen.add(clean)
            out.append(clean)

    def _walk(node: Any) -> None:
        if isinstance(node, Mapping):
            for key, value in node.items():
                name = str(key)
                if name == "permission":
                    if isinstance(value, Mapping):
                        for field_name in _PERMISSION_ID_FIELDS:
                            _add(value.get(field_name))
                        _walk(value)
                    elif isinstance(value, str):
                        _add(value)
                    continue
                if name == "permissions" and isinstance(value, list):
                    for entry in value:
                        if isinstance(entry, Mapping):
                            for field_name in _PERMISSION_ID_FIELDS:
                                _add(entry.get(field_name))
                            _walk(entry)
                    continue
                if name in {"request_id", "requestId", "perm_id", "permId", "permission_id", "permissionId"}:
                    _add(value)
                    continue
                if isinstance(value, (Mapping, list, tuple)):
                    _walk(value)
        elif isinstance(node, (list, tuple)):
            for item in node:
                _walk(item)

    _walk(payload)
    return out


class StrategyPayloadSanitizer:
    """Rewrite raw OpenCode/AGY payload fields into handles and opaque refs."""

    def __init__(
        self,
        *,
        session_handle: str,
        participant_handle: str = "",
        host_ref: str = "",
        destination_ref: str = "",
        account_ref: str = "",
        project_ref: str = "",
        workspace_ref: str = "",
        binding_ref: str = "",
        raw_values: Iterable[Any] = (),
        workspace_dir: str = "",
        permission_mapper: Callable[[str], str] | None = None,
        blob_mapper: Callable[[str], str] | None = None,
    ):
        self.session_handle = str(session_handle or "")
        self.participant_handle = str(participant_handle or "")
        self.host_ref = str(host_ref or "")
        self.destination_ref = str(destination_ref or "")
        self.account_ref = str(account_ref or "")
        self.project_ref = str(project_ref or "")
        self.workspace_ref = str(workspace_ref or "")
        self.binding_ref = str(binding_ref or "")
        self.workspace_dir = str(workspace_dir or "")
        self._permission_mapper = permission_mapper
        self._blob_mapper = blob_mapper
        pairs: list[tuple[str, str]] = []
        for item in raw_values:
            if isinstance(item, (tuple, list)) and len(item) == 2:
                raw, token = str(item[0] or ""), str(item[1] or "")
            else:
                raw, token = str(item or ""), "[redacted]"
            if raw and token and raw != token:
                pairs.append((raw, token))
        if self.workspace_dir and self.workspace_ref:
            pairs.append((self.workspace_dir, self.workspace_ref))
        dedup: dict[str, str] = {}
        for raw, token in pairs:
            dedup.setdefault(raw, token)
        self._raw_replacements = sorted(dedup.items(), key=lambda pair: len(pair[0]), reverse=True)
        self._permission_map: dict[str, str] = {}

    def _map_permission(self, raw_perm_id: str) -> str:
        clean = str(raw_perm_id or "").strip()
        if not clean:
            return "[redacted-permission]"
        cached = self._permission_map.get(clean)
        if cached:
            return cached
        token = ""
        if self._permission_mapper is not None:
            try:
                token = str(self._permission_mapper(clean) or "")
            except StrategyHandleError:
                token = ""
            except Exception:
                token = ""
        if not token:
            token = "[redacted-permission]"
        self._permission_map[clean] = token
        return token

    def _map_blob(self, raw_blob_id: str) -> str:
        clean = str(raw_blob_id or "").strip()
        if not clean:
            return "[redacted-blob]"
        if self._blob_mapper is not None:
            try:
                token = str(self._blob_mapper(clean) or "")
                if token:
                    return token
            except Exception:
                pass
        return "[redacted-blob]"

    def _sanitize_string(self, value: str) -> str:
        text = str(value)
        if not text:
            return text

        def _asset_sub(match: re.Match[str]) -> str:
            raw_blob = unquote(match.group(2))
            blob_token = self._map_blob(raw_blob)
            return f"/api/opencode/sessions/{self.session_handle}/assets/{blob_token}/content"

        text = _ASSET_URL_RE.sub(_asset_sub, text)

        def _session_route_sub(match: re.Match[str]) -> str:
            raw_sid = unquote(match.group(1))
            if is_strategy_handle(raw_sid, SESSION_HANDLE_PREFIX):
                return match.group(0)
            return f"/api/opencode/sessions/{self.session_handle}"

        text = _SESSION_ROUTE_RE.sub(_session_route_sub, text)
        for raw, token in self._raw_replacements:
            if raw in text:
                text = text.replace(raw, token)
        for raw_perm, token in sorted(self._permission_map.items(), key=lambda pair: len(pair[0]), reverse=True):
            if raw_perm in text:
                text = text.replace(raw_perm, token)
        text = _PRIVATE_PATH_RE.sub("[redacted-path]", text)
        text = _RAW_PERMISSION_RE.sub("[redacted-permission]", text)
        text = _RAW_SESSION_RE.sub("[redacted-session]", text)
        return text

    def _sanitize_dict(
        self,
        raw: Mapping[str, Any],
        *,
        is_permission: bool = False,
        is_asset: bool = False,
    ) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for key, value in raw.items():
            name = str(key)
            if name in _DROP_KEYS:
                continue
            if name in _SESSION_ID_KEYS:
                out["session_handle"] = self.session_handle
                continue
            if name in _SERVER_KEYS:
                out["host_ref"] = self.host_ref or "[redacted-host]"
                continue
            if name in _TARGET_KEYS:
                out["destination_ref"] = self.destination_ref or "[redacted-destination]"
                continue
            if name in _WORKSPACE_KEYS:
                out["workspace_ref"] = self.workspace_ref or "[redacted-path]"
                continue
            if name in _ACCOUNT_KEYS:
                out["account_ref"] = self.account_ref or "[redacted-account]"
                continue
            if name in _BLOB_KEYS and isinstance(value, str) and value.strip():
                out["blob_handle"] = self._map_blob(value.strip())
                continue
            if name == "permission" and isinstance(value, Mapping):
                out["permission"] = self._sanitize_dict(value, is_permission=True)
                continue
            if name == "permission" and isinstance(value, str) and value.strip():
                token = self._map_permission(value.strip())
                out["permission"] = token
                out["permission_handle"] = token
                continue
            if name in {"request_id", "requestId"} and isinstance(value, str) and value.strip():
                token = self._map_permission(value.strip())
                out["request_id"] = token
                out["permission_handle"] = token
                continue
            if name in {"perm_id", "permId", "permission_id", "permissionId"} and isinstance(value, str):
                raw_pid = value.strip()
                if raw_pid:
                    token = self._map_permission(raw_pid)
                    out["permission_handle"] = token
                    if is_permission:
                        out["id"] = token
                continue
            if name == "id" and is_permission:
                raw_pid = str(value or "").strip()
                if raw_pid:
                    token = self._map_permission(raw_pid)
                    out["id"] = token
                    out["permission_handle"] = token
                continue
            if name == "id" and is_asset:
                # Asset ids are not blob ids; the sanitized content URL supplies the
                # blob handle so we never register orphan blob mappings here.
                out["id"] = ""
                continue
            if name == "session" and isinstance(value, Mapping):
                out[name] = self._sanitize_dict(value)
                continue
            out[name] = self._sanitize_value(value, parent_key=name)
        return out

    def _sanitize_value(self, value: Any, *, parent_key: str = "") -> Any:
        if isinstance(value, Mapping):
            return self._sanitize_dict(value, is_asset=(parent_key == "assets"))
        if isinstance(value, list):
            if parent_key == "permissions":
                return [
                    self._sanitize_dict(item, is_permission=True) if isinstance(item, Mapping) else self._sanitize_value(item)
                    for item in value
                ]
            if parent_key == "assets":
                return [
                    self._sanitize_dict(item, is_asset=True) if isinstance(item, Mapping) else self._sanitize_value(item)
                    for item in value
                ]
            return [self._sanitize_value(item, parent_key=parent_key) for item in value]
        if isinstance(value, tuple):
            return [self._sanitize_value(item, parent_key=parent_key) for item in value]
        if isinstance(value, str):
            return self._sanitize_string(value)
        if isinstance(value, (int, float, bool)) or value is None:
            return value
        return self._sanitize_string(str(value))

    def sanitize(self, payload: Any) -> Any:
        self._permission_map = {}
        for raw_pid in _collect_permission_ids(payload):
            self._map_permission(raw_pid)
        return self._sanitize_value(payload)


def sanitize_strategy_payload(payload: Any, sanitizer: StrategyPayloadSanitizer) -> Any:
    return sanitizer.sanitize(payload)


def sanitize_strategy_sse_frame(frame: str, sanitizer: StrategyPayloadSanitizer) -> str:
    if not isinstance(frame, str) or not frame:
        return ""
    event_name = ""
    data_lines: list[str] = []
    other_lines: list[str] = []
    for line in frame.splitlines():
        if line.startswith("event:"):
            event_name = line[len("event:"):].strip()
        elif line.startswith("data:"):
            data_lines.append(line[len("data:"):].lstrip())
        elif line.strip():
            other_lines.append(line)
    if not data_lines:
        return redact_strategy_text(frame)
    raw_data = "\n".join(data_lines)
    try:
        parsed = json.loads(raw_data)
        sanitized = sanitizer.sanitize(parsed)
        data_out = json.dumps(sanitized, default=str, separators=(",", ":"))
    except (ValueError, TypeError):
        data_out = json.dumps({"detail": redact_strategy_text(raw_data)})
    safe_event = event_name if event_name in _SAFE_SSE_EVENTS else "message"
    parts = [f"event: {safe_event}", f"data: {data_out}"]
    for line in other_lines:
        parts.append(redact_strategy_text(line))
    return "\n".join(parts) + "\n\n"


class _RegistryTxn:
    def __init__(self, data: dict[str, Any]):
        self.data = data
        self.dirty = False

    def touch(self) -> None:
        self.dirty = True


def _empty_registry() -> dict[str, Any]:
    return {
        "version": REGISTRY_VERSION,
        "sessions": {},
        "participants": {},
        "hosts": {},
        "permissions": {},
        "blobs": {},
        "handoffs": {},
        "receipts": {},
    }


def _constant_time_key_match(left: str, right: str) -> bool:
    try:
        return hmac.compare_digest(str(left or ""), str(right or ""))
    except TypeError:
        return False


def _lookup_key(mapping: Mapping[str, Any], handle: str) -> str | None:
    if not isinstance(handle, str) or not handle:
        return None
    found: str | None = None
    for key in mapping.keys():
        if isinstance(key, str) and _constant_time_key_match(key, handle):
            found = key
    return found


def _harness_for_app(app: str) -> str:
    if app.startswith("opencode"):
        return "opencode"
    if app in {"antigravity-app", "agy-cli"}:
        return "agy"
    return "amaryl"


def _normalize_operations(raw: Iterable[str] | None) -> tuple[str, ...]:
    if raw is None:
        return DEFAULT_SESSION_OPERATIONS
    ops: list[str] = []
    for item in raw:
        op = str(item or "").strip().lower()
        if not op:
            continue
        if op not in STRATEGY_OPERATIONS:
            raise StrategyHandleInvalid("unsupported strategy operation")
        if op not in ops:
            ops.append(op)
    if not ops:
        raise StrategyHandleInvalid("at least one strategy operation is required")
    return tuple(ops)


def _validate_opaque_ref(name: str, value: str, prefix: str) -> str:
    clean = str(value or "").strip()
    if not clean:
        return ""
    if not clean.startswith(prefix) or len(clean) <= len(prefix):
        raise StrategyHandleInvalid(f"invalid {name}")
    if _RAW_SESSION_RE.search(clean) or "/" in clean or "\\" in clean:
        raise StrategyHandleInvalid(f"invalid {name}")
    return clean


def _is_expired(record: Mapping[str, Any], now_ts: float) -> bool:
    expires_at = record.get("expires_at")
    if expires_at is None:
        return False
    try:
        return now_ts >= float(expires_at)
    except (TypeError, ValueError):
        return True


def _resolve_expiry(
    now_ts: float,
    expires_at: float | None,
    ttl_seconds: float | None,
    *,
    default_ttl: float | None = DEFAULT_SESSION_TTL_SECONDS,
) -> float | None:
    if expires_at is not None:
        try:
            return float(expires_at)
        except (TypeError, ValueError) as exc:
            raise StrategyHandleInvalid("invalid handle expiry") from exc
    ttl = default_ttl if ttl_seconds is None else ttl_seconds
    if ttl is None:
        return None
    try:
        ttl_value = float(ttl)
    except (TypeError, ValueError) as exc:
        raise StrategyHandleInvalid("invalid handle expiry") from exc
    return now_ts + ttl_value


def _public_session_record(record: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "session_handle": str(record.get("handle") or ""),
        "participant_handle": str(record.get("participant_handle") or ""),
        "host_ref": str(record.get("host_ref") or ""),
        "app": str(record.get("app") or ""),
        "kind": "strategy",
        "state": str(record.get("state") or ""),
        "binding_ref": str(record.get("binding_ref") or ""),
        "workspace_ref": str(record.get("workspace_ref") or ""),
        "destination_ref": str(record.get("destination_ref") or ""),
        "account_ref": str(record.get("account_ref") or ""),
        "project_ref": str(record.get("project_ref") or ""),
        "root_ref": str(record.get("root_ref") or ""),
        "handoff_key": str(record.get("handoff_key") or ""),
        "title": redact_strategy_text(record.get("title") or ""),
        "operations": list(record.get("operations") or []),
        "origin": str(record.get("origin") or "native"),
        "imported_at": _iso_time(record.get("imported_at")),
        "created_at": _iso_time(record.get("created_at")),
        "updated_at": _iso_time(record.get("updated_at")),
        "expires_at": _iso_time(record.get("expires_at")),
    }


def _public_participant_record(record: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "participant_handle": str(record.get("handle") or ""),
        "kind": "strategy",
        "role": redact_strategy_text(record.get("role") or ""),
        "harness": str(record.get("harness") or ""),
        "app": str(record.get("app") or ""),
        "account_ref": str(record.get("account_ref") or ""),
        "binding_ref": str(record.get("binding_ref") or ""),
        "state": str(record.get("state") or ""),
        "operations": list(record.get("operations") or []),
        "created_at": _iso_time(record.get("created_at")),
        "updated_at": _iso_time(record.get("updated_at")),
        "expires_at": _iso_time(record.get("expires_at")),
    }


def _public_host_record(record: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "host_ref": str(record.get("handle") or ""),
        "kind": "strategy",
        "app": str(record.get("app") or ""),
        "transport": str(record.get("transport") or ""),
        "state": str(record.get("state") or ""),
        "operations": list(record.get("operations") or []),
        "created_at": _iso_time(record.get("created_at")),
        "updated_at": _iso_time(record.get("updated_at")),
        "expires_at": _iso_time(record.get("expires_at")),
    }


def _scrub_native(record: dict[str, Any]) -> None:
    native = record.get("native")
    if isinstance(native, dict):
        for key in ("session_id", "target_name", "upstream_ref", "workspace_dir", "account_label"):
            if key in native:
                native[key] = ""
        record["native"] = native


def default_strategy_state_dir() -> Path:
    env = os.environ.get("AMARYL_STRATEGY_STATE_DIR", "").strip()
    if env:
        return Path(env).expanduser()
    xdg = os.environ.get("XDG_STATE_HOME", "").strip()
    if xdg:
        return Path(xdg).expanduser() / "amaryl" / "strategy"
    return Path.home() / ".local" / "state" / "amaryl" / "strategy"


class StrategyHandleRegistry:
    """Private 0600 handle registry in the strategy state directory.

    Every read/modify/write transaction reloads from disk under an advisory file
    lock, so a simulated restart (a fresh registry object) sees the same handles.
    Only routing metadata, binding digests, and handoff counts/digests are stored;
    transcript text is never written here.
    """

    def __init__(
        self,
        state_dir: Path | str | None = None,
        *,
        registry_path: Path | str | None = None,
        clock: Callable[[], float] | None = None,
        default_session_ttl: float | None = DEFAULT_SESSION_TTL_SECONDS,
    ) -> None:
        if registry_path is not None:
            path = Path(registry_path).expanduser()
            self.registry_path = path
            self.state_dir = path.parent
        else:
            base = Path(state_dir).expanduser() if state_dir is not None else default_strategy_state_dir()
            self.state_dir = base
            self.registry_path = base / REGISTRY_FILENAME
        self._clock = clock or time.time
        self.default_session_ttl = default_session_ttl
        self._thread_lock = threading.RLock()
        self._depth = 0
        self._txn: _RegistryTxn | None = None

    def now(self, override: float | None = None) -> float:
        if override is not None:
            return float(override)
        return float(self._clock())

    def _ensure_state_dir(self) -> None:
        if self.state_dir.is_symlink():
            raise StrategyHandleInvalid("strategy state directory is invalid")
        self.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            os.chmod(self.state_dir, 0o700)
        except OSError:
            pass

    def _load_locked(self) -> dict[str, Any]:
        path = self.registry_path
        if not path.exists():
            return _empty_registry()
        if path.is_symlink():
            raise StrategyHandleInvalid("strategy handle registry path is invalid")
        try:
            mode = path.stat().st_mode & 0o777
        except OSError:
            return _empty_registry()
        if mode & 0o077:
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass
        try:
            raw = path.read_text(encoding="utf-8")
        except OSError:
            return _empty_registry()
        if not raw.strip():
            return _empty_registry()
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise StrategyHandleInvalid("strategy handle registry is unreadable") from exc
        if not isinstance(data, dict):
            raise StrategyHandleInvalid("strategy handle registry is unreadable")
        for key in ("sessions", "participants", "hosts", "permissions", "blobs", "handoffs", "receipts"):
            if not isinstance(data.get(key), dict):
                data[key] = {}
        data["version"] = REGISTRY_VERSION
        return data

    def _save_locked(self, data: dict[str, Any]) -> None:
        self._ensure_state_dir()
        if self.registry_path.is_symlink():
            raise StrategyHandleInvalid("strategy handle registry path is invalid")
        fd, tmp_name = tempfile.mkstemp(prefix=".strategy_handles.", suffix=".tmp", dir=str(self.state_dir))
        try:
            try:
                os.fchmod(fd, 0o600)
            except OSError:
                pass
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(data, handle, ensure_ascii=True, sort_keys=True, separators=(",", ":"))
                handle.write("\n")
                handle.flush()
                try:
                    os.fsync(handle.fileno())
                except OSError:
                    pass
            os.replace(tmp_name, self.registry_path)
            try:
                os.chmod(self.registry_path, 0o600)
            except OSError:
                pass
        finally:
            if os.path.exists(tmp_name):
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass

    @contextmanager
    def transaction(self) -> Iterator[_RegistryTxn]:
        with self._thread_lock:
            if self._depth > 0 and self._txn is not None:
                self._depth += 1
                try:
                    yield self._txn
                finally:
                    self._depth -= 1
                return
            self._ensure_state_dir()
            if self.registry_path.is_symlink():
                raise StrategyHandleInvalid("strategy handle registry path is invalid")
            lock_path = self.state_dir / LOCK_FILENAME
            if lock_path.is_symlink():
                raise StrategyHandleInvalid("strategy handle lock path is invalid")
            fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
            try:
                try:
                    os.fchmod(fd, 0o600)
                except OSError:
                    pass
                if fcntl is not None:
                    fcntl.flock(fd, fcntl.LOCK_EX)
                data = self._load_locked()
                txn = _RegistryTxn(data)
                self._txn = txn
                self._depth = 1
                try:
                    try:
                        yield txn
                    finally:
                        if txn.dirty:
                            self._save_locked(txn.data)
                finally:
                    self._depth = 0
                    self._txn = None
            finally:
                try:
                    if fcntl is not None:
                        fcntl.flock(fd, fcntl.LOCK_UN)
                finally:
                    os.close(fd)

    # -- creation helpers -------------------------------------------------

    def _ensure_participant_in_txn(
        self,
        txn: _RegistryTxn,
        *,
        role: str,
        app: str,
        harness: str = "",
        profile: str = "",
        account_ref: str = "",
        binding_ref: str = "",
        binding: Any = None,
        operations: Iterable[str] | None = None,
        now_ts: float | None = None,
    ) -> str:
        clean_role = str(role or "").strip()
        if not clean_role:
            raise StrategyHandleInvalid("participant role is required")
        clean_app = normalize_strategy_app(app)
        if not clean_app:
            raise StrategyHandleInvalid("unsupported strategy app")
        norm = normalize_strategy_binding(binding) if binding is not None else None
        digests = norm.digests() if norm else {}
        pdigest = norm.participant_digest() if norm else ""
        clean_account = str(account_ref or "").strip()
        clean_binding_ref = _validate_opaque_ref("binding_ref", str(binding_ref or ""), "bs1_")
        now_value = self.now(now_ts)
        for handle, record in txn.data["participants"].items():
            if record.get("state") != "active" or _is_expired(record, now_value):
                continue
            if record.get("role") != clean_role or record.get("app") != clean_app:
                continue
            if record.get("account_ref") != clean_account or record.get("binding_ref") != clean_binding_ref:
                continue
            stored = record.get("binding_digests") or {}
            if digests and stored and not _digests_match(stored, digests):
                continue
            if pdigest and record.get("participant_digest") and not _constant_time_equal(pdigest, str(record.get("participant_digest"))):
                continue
            return str(handle)
        handle = new_opaque_handle(PARTICIPANT_HANDLE_PREFIX)
        ops = _normalize_operations(operations if operations is not None else ("read",))
        record = {
            "handle": handle,
            "kind": "strategy",
            "role": clean_role,
            "harness": str(harness or _harness_for_app(clean_app)).strip(),
            "app": clean_app,
            "profile": str(profile or "").strip(),
            "account_ref": clean_account,
            "binding_ref": clean_binding_ref,
            "binding_digests": digests,
            "participant_digest": pdigest,
            "operations": list(ops),
            "state": "active",
            "created_at": now_value,
            "updated_at": now_value,
            "expires_at": _resolve_expiry(now_value, None, None, default_ttl=None),
            "revoked_at": None,
            "revoke_reason": "",
        }
        txn.data["participants"][handle] = record
        txn.touch()
        return handle

    def _ensure_host_in_txn(
        self,
        txn: _RegistryTxn,
        *,
        app: str,
        transport: str = "loopback",
        upstream_ref: str = "",
        target_name: str = "",
        profile: str = "",
        binding: Any = None,
        operations: Iterable[str] | None = None,
        now_ts: float | None = None,
    ) -> str:
        clean_app = normalize_strategy_app(app)
        if not clean_app:
            raise StrategyHandleInvalid("unsupported strategy app")
        clean_transport = str(transport or "loopback").strip().lower() or "loopback"
        if len(clean_transport) > 32 or any(ch in clean_transport for ch in "/\\ "):
            raise StrategyHandleInvalid("invalid strategy host transport")
        clean_upstream = str(upstream_ref or "").strip()
        clean_target = str(target_name or "").strip()
        clean_profile = str(profile or "").strip()
        norm = normalize_strategy_binding(binding) if binding is not None else None
        digests = norm.digests() if norm else {}
        pdigest = norm.participant_digest() if norm else ""
        now_value = self.now(now_ts)
        for handle, record in txn.data["hosts"].items():
            if record.get("state") != "active" or _is_expired(record, now_value):
                continue
            if record.get("app") != clean_app or record.get("transport") != clean_transport:
                continue
            if record.get("profile") != clean_profile:
                continue
            native = record.get("native") if isinstance(record.get("native"), dict) else {}
            if str(native.get("upstream_ref") or "") != clean_upstream:
                continue
            if str(native.get("target_name") or "") != clean_target:
                continue
            stored = record.get("binding_digests") or {}
            if digests and stored and not _digests_match(stored, digests):
                continue
            if pdigest and record.get("participant_digest") and not _constant_time_equal(pdigest, str(record.get("participant_digest"))):
                continue
            return str(handle)
        handle = new_opaque_handle(HOST_HANDLE_PREFIX)
        ops = _normalize_operations(operations if operations is not None else ("read",))
        record = {
            "handle": handle,
            "kind": "strategy",
            "app": clean_app,
            "transport": clean_transport,
            "profile": clean_profile,
            "binding_digests": digests,
            "participant_digest": pdigest,
            "operations": list(ops),
            "state": "active",
            "created_at": now_value,
            "updated_at": now_value,
            "expires_at": _resolve_expiry(now_value, None, None, default_ttl=None),
            "revoked_at": None,
            "revoke_reason": "",
            "native": {"upstream_ref": clean_upstream, "target_name": clean_target},
        }
        txn.data["hosts"][handle] = record
        txn.touch()
        return handle

    def create_participant(
        self,
        *,
        role: str,
        app: str,
        harness: str = "",
        profile: str = "",
        account_ref: str = "",
        binding_ref: str = "",
        binding: Any = None,
        operations: Iterable[str] | None = None,
        expires_at: float | None = None,
        ttl_seconds: float | None = None,
        now: float | None = None,
    ) -> StrategyHandle:
        clean_role = str(role or "").strip()
        if not clean_role:
            raise StrategyHandleInvalid("participant role is required")
        clean_app = normalize_strategy_app(app)
        if not clean_app:
            raise StrategyHandleInvalid("unsupported strategy app")
        norm = normalize_strategy_binding(binding) if binding is not None else None
        digests = norm.digests() if norm else {}
        pdigest = norm.participant_digest() if norm else ""
        clean_account = str(account_ref or "").strip()
        clean_binding_ref = _validate_opaque_ref("binding_ref", str(binding_ref or ""), "bs1_")
        ops = _normalize_operations(operations if operations is not None else ("read",))
        now_value = self.now(now)
        expires = _resolve_expiry(now_value, expires_at, ttl_seconds, default_ttl=None)
        handle = new_opaque_handle(PARTICIPANT_HANDLE_PREFIX)
        record = {
            "handle": handle,
            "kind": "strategy",
            "role": clean_role,
            "harness": str(harness or _harness_for_app(clean_app)).strip(),
            "app": clean_app,
            "profile": str(profile or "").strip(),
            "account_ref": clean_account,
            "binding_ref": clean_binding_ref,
            "binding_digests": digests,
            "participant_digest": pdigest,
            "operations": list(ops),
            "state": "active",
            "created_at": now_value,
            "updated_at": now_value,
            "expires_at": expires,
            "revoked_at": None,
            "revoke_reason": "",
        }
        with self.transaction() as txn:
            txn.data["participants"][handle] = record
            txn.touch()
        return StrategyHandle(handle, _public_participant_record(record))

    def ensure_participant(
        self,
        *,
        role: str,
        app: str,
        harness: str = "",
        profile: str = "",
        account_ref: str = "",
        binding_ref: str = "",
        binding: Any = None,
        operations: Iterable[str] | None = None,
        now: float | None = None,
    ) -> str:
        now_value = self.now(now)
        with self.transaction() as txn:
            return self._ensure_participant_in_txn(
                txn,
                role=role,
                app=app,
                harness=harness,
                profile=profile,
                account_ref=account_ref,
                binding_ref=binding_ref,
                binding=binding,
                operations=operations,
                now_ts=now_value,
            )

    def create_host(
        self,
        *,
        app: str,
        transport: str = "loopback",
        upstream_ref: str = "",
        target_name: str = "",
        profile: str = "",
        binding: Any = None,
        operations: Iterable[str] | None = None,
        expires_at: float | None = None,
        ttl_seconds: float | None = None,
        now: float | None = None,
    ) -> StrategyHandle:
        clean_app = normalize_strategy_app(app)
        if not clean_app:
            raise StrategyHandleInvalid("unsupported strategy app")
        clean_transport = str(transport or "loopback").strip().lower() or "loopback"
        if len(clean_transport) > 32 or any(ch in clean_transport for ch in "/\\ "):
            raise StrategyHandleInvalid("invalid strategy host transport")
        norm = normalize_strategy_binding(binding) if binding is not None else None
        digests = norm.digests() if norm else {}
        pdigest = norm.participant_digest() if norm else ""
        ops = _normalize_operations(operations if operations is not None else ("read",))
        now_value = self.now(now)
        expires = _resolve_expiry(now_value, expires_at, ttl_seconds, default_ttl=None)
        handle = new_opaque_handle(HOST_HANDLE_PREFIX)
        record = {
            "handle": handle,
            "kind": "strategy",
            "app": clean_app,
            "transport": clean_transport,
            "profile": str(profile or "").strip(),
            "binding_digests": digests,
            "participant_digest": pdigest,
            "operations": list(ops),
            "state": "active",
            "created_at": now_value,
            "updated_at": now_value,
            "expires_at": expires,
            "revoked_at": None,
            "revoke_reason": "",
            "native": {
                "upstream_ref": str(upstream_ref or "").strip(),
                "target_name": str(target_name or "").strip(),
            },
        }
        with self.transaction() as txn:
            txn.data["hosts"][handle] = record
            txn.touch()
        return StrategyHandle(handle, _public_host_record(record))

    def ensure_host(
        self,
        *,
        app: str,
        transport: str = "loopback",
        upstream_ref: str = "",
        target_name: str = "",
        profile: str = "",
        binding: Any = None,
        operations: Iterable[str] | None = None,
        now: float | None = None,
    ) -> str:
        now_value = self.now(now)
        with self.transaction() as txn:
            return self._ensure_host_in_txn(
                txn,
                app=app,
                transport=transport,
                upstream_ref=upstream_ref,
                target_name=target_name,
                profile=profile,
                binding=binding,
                operations=operations,
                now_ts=now_value,
            )

    def create_session(
        self,
        *,
        raw_session_id: str,
        app: str,
        binding: Any,
        raw_target_name: str = "",
        upstream_ref: str = "",
        workspace_dir: str = "",
        workspace_ref: str = "",
        binding_ref: str = "",
        account_ref: str = "",
        profile: str = "",
        host_ref: str = "",
        participant_handle: str = "",
        root_ref: str = "",
        handoff_key: str = "",
        title: str = "",
        operations: Iterable[str] | None = None,
        ttl_seconds: float | None = DEFAULT_SESSION_TTL_SECONDS,
        expires_at: float | None = None,
        now: float | None = None,
        supersede_existing: bool = False,
        origin: str = "",
        imported_at: float | None = None,
    ) -> StrategyHandle:
        clean_sid = str(raw_session_id or "").strip()
        if not SESSION_ID_RE.fullmatch(clean_sid):
            raise StrategyHandleInvalid("invalid native session reference")
        clean_app = normalize_strategy_app(app)
        if not clean_app:
            raise StrategyHandleInvalid("unsupported strategy app")
        norm = normalize_strategy_binding(binding)
        clean_binding_ref = _validate_opaque_ref(
            "binding_ref",
            str(binding_ref or "").strip() or strategy_binding_ref(clean_app, clean_sid),
            "bs1_",
        )
        clean_workspace_dir = str(workspace_dir or "").strip()
        clean_workspace_ref = _validate_opaque_ref("workspace_ref", str(workspace_ref or "").strip(), "ws1_")
        if not clean_workspace_ref and clean_workspace_dir:
            clean_workspace_ref = strategy_workspace_ref(clean_app, clean_workspace_dir)
        clean_account_ref = str(account_ref or "").strip() or account_ref_for(norm.account)
        clean_project_ref = project_ref_for(norm.project)
        clean_destination_ref = destination_ref_for(norm.destination)
        clean_participant_handle = str(participant_handle or "").strip()
        if clean_participant_handle and not is_strategy_handle(clean_participant_handle, PARTICIPANT_HANDLE_PREFIX):
            raise StrategyHandleInvalid("invalid participant handle")
        clean_host_ref = str(host_ref or "").strip()
        if clean_host_ref and not is_strategy_handle(clean_host_ref, HOST_HANDLE_PREFIX):
            raise StrategyHandleInvalid("invalid host reference")
        clean_root_ref = _validate_opaque_ref("root_ref", str(root_ref or "").strip(), "bs1_")
        clean_handoff_key = normalize_strategy_key(handoff_key) if str(handoff_key or "").strip() else ""
        clean_title = redact_strategy_text(title)
        ops = _normalize_operations(operations)
        now_value = self.now(now)
        expires = _resolve_expiry(now_value, expires_at, ttl_seconds, default_ttl=self.default_session_ttl)
        handle = new_opaque_handle(SESSION_HANDLE_PREFIX)
        with self.transaction() as txn:
            if clean_host_ref:
                host_key = _lookup_key(txn.data["hosts"], clean_host_ref)
                if host_key is None or txn.data["hosts"][host_key].get("state") != "active":
                    raise StrategyHandleInvalid("unknown strategy host reference")
                host_handle = clean_host_ref
            else:
                host_handle = self._ensure_host_in_txn(
                    txn,
                    app=clean_app,
                    transport="loopback" if clean_app == "opencode-server" else "desktop-ssh",
                    upstream_ref=upstream_ref,
                    target_name=raw_target_name,
                    profile=profile,
                    binding=norm,
                    now_ts=now_value,
                )
            if clean_participant_handle:
                pkey = _lookup_key(txn.data["participants"], clean_participant_handle)
                if pkey is None or txn.data["participants"][pkey].get("state") != "active":
                    raise StrategyHandleInvalid("unknown participant handle")
            if supersede_existing:
                self._supersede_sessions_in_txn(
                    txn,
                    binding=norm,
                    participant_handle=clean_participant_handle,
                    replaced_by=handle,
                    except_handle="",
                    now_ts=now_value,
                )
            record = {
                "handle": handle,
                "kind": "strategy",
                "app": clean_app,
                "profile": str(profile or "").strip(),
                "participant_handle": clean_participant_handle,
                "host_ref": host_handle,
                "binding_ref": clean_binding_ref,
                "workspace_ref": clean_workspace_ref,
                "destination_ref": clean_destination_ref,
                "account_ref": clean_account_ref,
                "project_ref": clean_project_ref,
                "root_ref": clean_root_ref,
                "handoff_key": clean_handoff_key,
                "state": "active",
                "operations": list(ops),
                "binding_digests": norm.digests(),
                "participant_digest": norm.participant_digest(),
                "title": clean_title,
                "origin": str(origin or "native").strip() or "native",
                "imported_at": imported_at,
                "created_at": now_value,
                "updated_at": now_value,
                "expires_at": expires,
                "last_accessed_at": now_value,
                "revoked_at": None,
                "revoke_reason": "",
                "replaced_by": "",
                "replaced_handle": "",
                "native": {
                    "session_id": clean_sid,
                    "target_name": str(raw_target_name or "").strip(),
                    "upstream_ref": str(upstream_ref or "").strip(),
                    "workspace_dir": clean_workspace_dir,
                    "account_label": "",
                },
            }
            txn.data["sessions"][handle] = record
            txn.touch()
        return StrategyHandle(handle, _public_session_record(record))

    # -- resolution -------------------------------------------------------

    def _authorize_record(self, record: Mapping[str, Any], caller_info: Mapping[str, Any] | None) -> None:
        if str(record.get("kind") or "") != "strategy":
            raise StrategyHandleForbidden()
        if caller_info is None:
            raise StrategyHandleForbidden("caller binding is required")
        stored = record.get("binding_digests") if isinstance(record.get("binding_digests"), dict) else {}
        if not stored or not _digests_match(stored, caller_info.get("digests") or {}):
            raise StrategyHandleForbidden()
        if not _participant_binding_ok(record, caller_info):
            raise StrategyHandleForbidden()

    def _resolve_active(
        self,
        collection: str,
        handle: str,
        *,
        prefix: str,
        caller: Any,
        operation: str | None,
        now: float | None,
    ) -> dict[str, Any]:
        if not is_strategy_handle(handle, prefix):
            raise StrategyHandleNotFound()
        caller_info = normalize_caller(caller, operation=operation)
        now_value = self.now(now)
        expired_now = False
        with self.transaction() as txn:
            key = _lookup_key(txn.data[collection], handle)
            if key is None:
                raise StrategyHandleNotFound()
            record = txn.data[collection][key]
            snapshot = copy.deepcopy(record)
            self._authorize_record(snapshot, caller_info)
            ops = set(snapshot.get("operations") or [])
            if caller_info["operation"] not in ops:
                raise StrategyHandleForbidden("strategy operation is not allowed for this handle")
            state = str(record.get("state") or "")
            if state in TERMINAL_GONE_STATES:
                raise StrategyHandleGone()
            if state == "expired":
                raise StrategyHandleNotFound()
            if _is_expired(record, now_value):
                record["state"] = "expired"
                record["updated_at"] = now_value
                txn.touch()
                expired_now = True
                snapshot = None
        if expired_now or snapshot is None:
            raise StrategyHandleNotFound()
        return snapshot

    def resolve_session(
        self,
        handle: str,
        caller: Any = None,
        *,
        operation: str | None = None,
        now: float | None = None,
    ) -> ResolvedStrategySession:
        snapshot = self._resolve_active(
            "sessions",
            handle,
            prefix=SESSION_HANDLE_PREFIX,
            caller=caller,
            operation=operation,
            now=now,
        )
        native = snapshot.get("native") if isinstance(snapshot.get("native"), dict) else {}
        public = _public_session_record(snapshot)
        raw = NativeSessionRef(
            raw_session_id=str(native.get("session_id") or ""),
            raw_target_name=str(native.get("target_name") or ""),
            upstream_ref=str(native.get("upstream_ref") or ""),
            workspace_dir=str(native.get("workspace_dir") or ""),
            account_label=str(native.get("account_label") or ""),
            app=str(snapshot.get("app") or "opencode-desktop"),
            kind="strategy",
            host_ref=str(snapshot.get("host_ref") or ""),
            session_handle=str(snapshot.get("handle") or ""),
            participant_handle=str(snapshot.get("participant_handle") or ""),
            binding_ref=str(snapshot.get("binding_ref") or ""),
            workspace_ref=str(snapshot.get("workspace_ref") or ""),
            destination_ref=str(snapshot.get("destination_ref") or ""),
            account_ref=str(snapshot.get("account_ref") or ""),
            project_ref=str(snapshot.get("project_ref") or ""),
            profile=str(snapshot.get("profile") or ""),
            root_ref=str(snapshot.get("root_ref") or ""),
            handoff_key=str(snapshot.get("handoff_key") or ""),
        )
        return ResolvedStrategySession(public, raw=raw, record=snapshot)

    def resolve_participant(
        self,
        handle: str,
        caller: Any = None,
        *,
        operation: str | None = None,
        now: float | None = None,
    ) -> StrategyParticipant:
        snapshot = self._resolve_active(
            "participants",
            handle,
            prefix=PARTICIPANT_HANDLE_PREFIX,
            caller=caller,
            operation=operation,
            now=now,
        )
        return StrategyParticipant(_public_participant_record(snapshot))

    def resolve_host(
        self,
        handle: str,
        caller: Any = None,
        *,
        operation: str | None = None,
        now: float | None = None,
    ) -> StrategyHost:
        snapshot = self._resolve_active(
            "hosts",
            handle,
            prefix=HOST_HANDLE_PREFIX,
            caller=caller,
            operation=operation,
            now=now,
        )
        return StrategyHost(_public_host_record(snapshot))

    # -- permission/blob mappings ----------------------------------------

    def permission_handle(self, session_handle: str, raw_perm_id: str) -> str:
        clean_pid = str(raw_perm_id or "").strip()
        if not clean_pid:
            raise StrategyHandleInvalid("permission id is required")
        now_value = self.now(None)
        with self.transaction() as txn:
            session_key = _lookup_key(txn.data["sessions"], session_handle)
            if session_key is None:
                raise StrategyHandleNotFound()
            session_state = str(txn.data["sessions"][session_key].get("state") or "")
            if session_state in TERMINAL_GONE_STATES:
                raise StrategyHandleGone()
            if session_state != "active":
                raise StrategyHandleNotFound()
            for ph, record in txn.data["permissions"].items():
                if (
                    record.get("state", "active") == "active"
                    and record.get("session_handle") == session_handle
                    and _constant_time_equal(str(record.get("raw_perm_id") or ""), clean_pid)
                ):
                    return str(ph)
            ph = new_opaque_handle(PERMISSION_HANDLE_PREFIX)
            txn.data["permissions"][ph] = {
                "handle": ph,
                "session_handle": session_handle,
                "raw_perm_id": clean_pid,
                "state": "active",
                "created_at": now_value,
            }
            txn.touch()
        return ph

    def blob_handle(self, session_handle: str, raw_blob_id: str) -> str:
        clean_blob = str(raw_blob_id or "").strip()
        if not clean_blob:
            raise StrategyHandleInvalid("blob id is required")
        now_value = self.now(None)
        with self.transaction() as txn:
            session_key = _lookup_key(txn.data["sessions"], session_handle)
            if session_key is None:
                raise StrategyHandleNotFound()
            session_state = str(txn.data["sessions"][session_key].get("state") or "")
            if session_state in TERMINAL_GONE_STATES:
                raise StrategyHandleGone()
            if session_state != "active":
                raise StrategyHandleNotFound()
            for bh, record in txn.data["blobs"].items():
                if (
                    record.get("state", "active") == "active"
                    and record.get("session_handle") == session_handle
                    and _constant_time_equal(str(record.get("raw_blob_id") or ""), clean_blob)
                ):
                    return str(bh)
            bh = new_opaque_handle(BLOB_HANDLE_PREFIX)
            txn.data["blobs"][bh] = {
                "handle": bh,
                "session_handle": session_handle,
                "raw_blob_id": clean_blob,
                "state": "active",
                "created_at": now_value,
            }
            txn.touch()
        return bh

    def resolve_permission(
        self,
        session_handle: str,
        permission_handle: str,
        caller: Any = None,
        *,
        operation: str | None = "permission",
        now: float | None = None,
    ) -> ResolvedPermission:
        session = self.resolve_session(session_handle, caller, operation=operation, now=now)
        if not is_strategy_handle(permission_handle, PERMISSION_HANDLE_PREFIX):
            raise StrategyHandleNotFound()
        with self.transaction() as txn:
            key = _lookup_key(txn.data["permissions"], permission_handle)
            if key is None:
                raise StrategyHandleNotFound()
            record = copy.deepcopy(txn.data["permissions"][key])
        if str(record.get("state") or "active") in TERMINAL_GONE_STATES:
            raise StrategyHandleGone()
        if str(record.get("state") or "active") != "active":
            raise StrategyHandleNotFound()
        if not _constant_time_equal(str(record.get("session_handle") or ""), session.session_handle):
            raise StrategyHandleNotFound()
        return ResolvedPermission(
            session=session,
            permission_handle=permission_handle,
            raw_perm_id=str(record.get("raw_perm_id") or ""),
        )

    def resolve_blob(
        self,
        session_handle: str,
        blob_handle: str,
        caller: Any = None,
        *,
        operation: str | None = "asset",
        now: float | None = None,
    ) -> ResolvedBlob:
        session = self.resolve_session(session_handle, caller, operation=operation, now=now)
        if not is_strategy_handle(blob_handle, BLOB_HANDLE_PREFIX):
            raise StrategyHandleNotFound()
        with self.transaction() as txn:
            key = _lookup_key(txn.data["blobs"], blob_handle)
            if key is None:
                raise StrategyHandleNotFound()
            record = copy.deepcopy(txn.data["blobs"][key])
        if str(record.get("state") or "active") in TERMINAL_GONE_STATES:
            raise StrategyHandleGone()
        if str(record.get("state") or "active") != "active":
            raise StrategyHandleNotFound()
        if not _constant_time_equal(str(record.get("session_handle") or ""), session.session_handle):
            raise StrategyHandleNotFound()
        return ResolvedBlob(
            session=session,
            blob_handle=blob_handle,
            raw_blob_id=str(record.get("raw_blob_id") or ""),
        )

    # -- rotation, revocation, unlink ------------------------------------

    def _supersede_sessions_in_txn(
        self,
        txn: _RegistryTxn,
        *,
        binding: StrategyBinding,
        participant_handle: str,
        replaced_by: str,
        except_handle: str,
        now_ts: float,
    ) -> list[str]:
        digests = binding.digests()
        pdigest = binding.participant_digest()
        superseded: list[str] = []
        for handle, record in txn.data["sessions"].items():
            if handle in {except_handle, replaced_by}:
                continue
            if record.get("state") != "active":
                continue
            stored = record.get("binding_digests") if isinstance(record.get("binding_digests"), dict) else {}
            if not _digests_match(stored, digests):
                continue
            stored_pdigest = str(record.get("participant_digest") or "")
            stored_ph = str(record.get("participant_handle") or "")
            has_old = bool(stored_pdigest or stored_ph)
            has_new = bool(pdigest or participant_handle)
            if has_old or has_new:
                # Same participant digest supersedes older handles even when the participant
                # handle itself was rotated or recreated. Fall back to the participant handle
                # only when a digest is missing on either side.
                if stored_pdigest and pdigest:
                    if not _constant_time_equal(stored_pdigest, pdigest):
                        continue
                elif stored_ph and participant_handle:
                    if not _constant_time_equal(stored_ph, participant_handle):
                        continue
                else:
                    continue
            record["state"] = "superseded"
            record["updated_at"] = now_ts
            record["revoked_at"] = now_ts
            record["revoke_reason"] = "superseded"
            record["replaced_by"] = replaced_by
            _scrub_native(record)
            self._scrub_handoffs_for_session(txn, handle)
            self._scrub_children_for_session(txn, handle)
            superseded.append(handle)
        if superseded:
            txn.touch()
        return superseded

    def supersede_matching_sessions(
        self,
        *,
        binding: Any,
        participant_handle: str = "",
        replaced_by: str,
        except_handle: str = "",
        now: float | None = None,
    ) -> list[str]:
        norm = normalize_strategy_binding(binding)
        now_value = self.now(now)
        with self.transaction() as txn:
            return self._supersede_sessions_in_txn(
                txn,
                binding=norm,
                participant_handle=str(participant_handle or "").strip(),
                replaced_by=replaced_by,
                except_handle=except_handle,
                now_ts=now_value,
            )

    def _rotate(
        self,
        collection: str,
        prefix: str,
        handle: str,
        *,
        caller: Any,
        operation: str | None,
        now: float | None,
        ttl_seconds: float | None = None,
    ) -> StrategyHandle:
        if not is_strategy_handle(handle, prefix):
            raise StrategyHandleNotFound()
        caller_info = normalize_caller(caller, operation=operation)
        now_value = self.now(now)
        new_handle = new_opaque_handle(prefix)
        with self.transaction() as txn:
            key = _lookup_key(txn.data[collection], handle)
            if key is None:
                raise StrategyHandleNotFound()
            record = txn.data[collection][key]
            snapshot = copy.deepcopy(record)
            self._authorize_record(snapshot, caller_info)
            ops = set(snapshot.get("operations") or [])
            if caller_info["operation"] not in ops:
                raise StrategyHandleForbidden("strategy operation is not allowed for this handle")
            state = str(snapshot.get("state") or "")
            if state in TERMINAL_GONE_STATES:
                raise StrategyHandleGone()
            if state == "expired" or _is_expired(snapshot, now_value):
                if state != "expired":
                    record["state"] = "expired"
                    record["updated_at"] = now_value
                    txn.touch()
                raise StrategyHandleNotFound()
            new_record = copy.deepcopy(record)
            new_record["handle"] = new_handle
            new_record["state"] = "active"
            new_record["created_at"] = now_value
            new_record["updated_at"] = now_value
            new_record["last_accessed_at"] = now_value
            new_record["revoked_at"] = None
            new_record["revoke_reason"] = ""
            new_record["replaced_handle"] = handle
            new_record["replaced_by"] = ""
            if ttl_seconds is not None:
                new_record["expires_at"] = _resolve_expiry(now_value, None, ttl_seconds, default_ttl=None)
            old_record = txn.data[collection][key]
            old_record["state"] = "superseded"
            old_record["updated_at"] = now_value
            old_record["revoked_at"] = now_value
            old_record["revoke_reason"] = "rotated"
            old_record["replaced_by"] = new_handle
            if collection in {"sessions", "hosts"}:
                _scrub_native(old_record)
            if collection == "sessions":
                self._scrub_handoffs_for_session(txn, handle)
                self._scrub_children_for_session(txn, handle)
            txn.data[collection][new_handle] = new_record
            txn.touch()
        if prefix == SESSION_HANDLE_PREFIX:
            return StrategyHandle(new_handle, _public_session_record(new_record))
        if prefix == PARTICIPANT_HANDLE_PREFIX:
            return StrategyHandle(new_handle, _public_participant_record(new_record))
        return StrategyHandle(new_handle, _public_host_record(new_record))

    def rotate_handle(
        self,
        handle: str,
        caller: Any = None,
        *,
        operation: str | None = None,
        now: float | None = None,
        ttl_seconds: float | None = None,
    ) -> StrategyHandle:
        if is_strategy_handle(handle, SESSION_HANDLE_PREFIX):
            return self._rotate(
                "sessions", SESSION_HANDLE_PREFIX, handle,
                caller=caller, operation=operation, now=now, ttl_seconds=ttl_seconds,
            )
        if is_strategy_handle(handle, PARTICIPANT_HANDLE_PREFIX):
            return self._rotate(
                "participants", PARTICIPANT_HANDLE_PREFIX, handle,
                caller=caller, operation=operation, now=now, ttl_seconds=ttl_seconds,
            )
        if is_strategy_handle(handle, HOST_HANDLE_PREFIX):
            return self._rotate(
                "hosts", HOST_HANDLE_PREFIX, handle,
                caller=caller, operation=operation, now=now, ttl_seconds=ttl_seconds,
            )
        raise StrategyHandleNotFound()

    def _revoke_or_unlink(
        self,
        handle: str,
        *,
        state: str,
        reason: str,
        caller: Any,
        now: float | None,
    ) -> dict[str, Any]:
        prefix = ""
        collection = ""
        for candidate_prefix, candidate_collection in (
            (SESSION_HANDLE_PREFIX, "sessions"),
            (PARTICIPANT_HANDLE_PREFIX, "participants"),
            (HOST_HANDLE_PREFIX, "hosts"),
        ):
            if is_strategy_handle(handle, candidate_prefix):
                prefix, collection = candidate_prefix, candidate_collection
                break
        if not prefix:
            raise StrategyHandleNotFound()
        caller_info = normalize_caller(caller, operation="delete")
        now_value = self.now(now)
        with self.transaction() as txn:
            key = _lookup_key(txn.data[collection], handle)
            if key is None:
                raise StrategyHandleNotFound()
            record = txn.data[collection][key]
            snapshot = copy.deepcopy(record)
            self._authorize_record(snapshot, caller_info)
            ops = set(snapshot.get("operations") or [])
            if caller_info["operation"] not in ops:
                raise StrategyHandleForbidden("strategy operation is not allowed for this handle")
            current_state = str(snapshot.get("state") or "")
            if current_state in TERMINAL_GONE_STATES:
                result = {
                    "ok": True,
                    "handle": handle,
                    "state": current_state,
                    "already_gone": True,
                    "native_history_deleted": False,
                }
                return result
            record["state"] = state
            record["updated_at"] = now_value
            record["revoked_at"] = now_value
            record["revoke_reason"] = redact_strategy_text(reason or state)
            if collection in {"sessions", "hosts"}:
                _scrub_native(record)
            if collection == "sessions":
                self._scrub_handoffs_for_session(txn, handle)
                self._scrub_children_for_session(txn, handle)
            txn.touch()
            result = {
                "ok": True,
                "handle": handle,
                "state": state,
                "already_gone": False,
                "native_history_deleted": False,
            }
            if collection == "sessions":
                result["session_handle"] = handle
            elif collection == "participants":
                result["participant_handle"] = handle
            else:
                result["host_ref"] = handle
            return result

    def _scrub_handoffs_for_session(self, txn: _RegistryTxn, session_handle: str) -> None:
        for record in txn.data["handoffs"].values():
            if not isinstance(record, dict):
                continue
            if record.get("source_session_handle") == session_handle or record.get("destination_session_handle") == session_handle:
                for key in ("native_source", "native_destination"):
                    native = record.get(key)
                    if isinstance(native, dict):
                        for field_name in ("session_id", "target_name", "upstream_ref", "workspace_dir", "account_label"):
                            if field_name in native:
                                native[field_name] = ""

    def _scrub_children_for_session(self, txn: _RegistryTxn, session_handle: str) -> None:
        changed = False
        for collection, raw_field in (("permissions", "raw_perm_id"), ("blobs", "raw_blob_id")):
            for record in txn.data[collection].values():
                if not isinstance(record, dict):
                    continue
                if record.get("session_handle") != session_handle:
                    continue
                if record.get(raw_field) or record.get("state") != "revoked":
                    record[raw_field] = ""
                    record["state"] = "revoked"
                    changed = True
        if changed:
            txn.touch()

    def revoke_handle(
        self,
        handle: str,
        *,
        reason: str = "",
        caller: Any = None,
        now: float | None = None,
    ) -> dict[str, Any]:
        return self._revoke_or_unlink(handle, state="revoked", reason=reason or "revoked", caller=caller, now=now)

    def unlink_handle(
        self,
        handle: str,
        *,
        reason: str = "",
        caller: Any = None,
        now: float | None = None,
    ) -> dict[str, Any]:
        return self._revoke_or_unlink(handle, state="unlinked", reason=reason or "unlinked", caller=caller, now=now)

    # -- handoff records and idempotent receipts -------------------------

    def get_handoff(self, handoff_key: str) -> dict[str, Any] | None:
        key = normalize_strategy_key(handoff_key)
        with self.transaction() as txn:
            record = txn.data["handoffs"].get(key)
            return copy.deepcopy(record) if isinstance(record, dict) else None

    def put_handoff(
        self,
        handoff_key: str,
        record: Mapping[str, Any],
        *,
        now: float | None = None,
    ) -> dict[str, Any]:
        key = normalize_strategy_key(handoff_key)
        now_value = self.now(now)
        with self.transaction() as txn:
            existing = txn.data["handoffs"].get(key)
            merged: dict[str, Any] = copy.deepcopy(existing) if isinstance(existing, dict) else {}
            merged.update(copy.deepcopy(dict(record)))
            merged["handoff_key"] = key
            merged.setdefault("created_at", now_value)
            merged["updated_at"] = now_value
            txn.data["handoffs"][key] = merged
            txn.touch()
            return copy.deepcopy(merged)

    def get_receipt(self, key: str) -> dict[str, Any] | None:
        normalized = normalize_strategy_key(key)
        with self.transaction() as txn:
            record = txn.data["receipts"].get(normalized)
            return copy.deepcopy(record) if isinstance(record, dict) else None

    def put_receipt(
        self,
        key: str,
        record: Mapping[str, Any],
        *,
        now: float | None = None,
    ) -> dict[str, Any]:
        normalized = normalize_strategy_key(key)
        now_value = self.now(now)
        with self.transaction() as txn:
            existing = txn.data["receipts"].get(normalized)
            merged: dict[str, Any] = copy.deepcopy(existing) if isinstance(existing, dict) else {}
            merged.update(copy.deepcopy(dict(record)))
            merged["key"] = normalized
            merged.setdefault("created_at", now_value)
            merged["updated_at"] = now_value
            txn.data["receipts"][normalized] = merged
            txn.touch()
            return copy.deepcopy(merged)

    def claim_receipt(
        self,
        key: str,
        record: Mapping[str, Any],
        *,
        replace_statuses: Iterable[str] = (),
        match_fields: Iterable[str] = (),
        now: float | None = None,
    ) -> tuple[dict[str, Any] | None, bool]:
        """Atomically inspect or claim a turn receipt under one registry lock.

        Returns ``(existing, False)`` when an existing receipt cannot be replaced
        (including a binding-field mismatch), or ``(None, True)`` when the caller
        now owns the claimed pending receipt.
        """
        normalized = normalize_strategy_key(key)
        now_value = self.now(now)
        replace = {str(status or "") for status in replace_statuses}
        fields = tuple(str(field) for field in match_fields)
        with self.transaction() as txn:
            existing = txn.data["receipts"].get(normalized)
            if isinstance(existing, dict):
                for field_name in fields:
                    if not _constant_time_equal(
                        str(existing.get(field_name) or ""),
                        str(record.get(field_name) or ""),
                    ):
                        return copy.deepcopy(existing), False
                if str(existing.get("status") or "") not in replace:
                    return copy.deepcopy(existing), False
            merged: dict[str, Any] = copy.deepcopy(existing) if isinstance(existing, dict) else {}
            merged.update(copy.deepcopy(dict(record)))
            merged["key"] = normalized
            merged.setdefault("created_at", now_value)
            merged["updated_at"] = now_value
            txn.data["receipts"][normalized] = merged
            txn.touch()
            return None, True


async def _await_value(awaitable: Any) -> Any:
    return await awaitable


def _run_awaitable(awaitable: Any) -> Any:
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(_await_value(awaitable))
    box: dict[str, Any] = {}

    def _runner() -> None:
        try:
            box["value"] = asyncio.run(_await_value(awaitable))
        except BaseException as exc:  # pragma: no cover - re-raised in caller
            box["error"] = exc

    thread = threading.Thread(target=_runner, daemon=True)
    thread.start()
    thread.join()
    if "error" in box:
        raise box["error"]
    return box.get("value")


def _message_digest(message: Mapping[str, Any]) -> str:
    role = str(message.get("role") or "")
    text = str(message.get("text") or "")
    raw = f"amaryl:strategy-message:v1:{role}:{text}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:24]


def _coverage_from_messages(messages: Iterable[Mapping[str, Any]]) -> dict[str, Any]:
    rows = [m for m in messages if isinstance(m, Mapping)]
    digests = [_message_digest(m) for m in rows]
    roles = [str(m.get("role") or "") for m in rows]
    return {
        "messages": len(rows),
        "turns": sum(1 for role in roles if role in {"user", "assistant"}),
        "digest_count": len(digests),
        "digests": digests[-64:],
        "latest_digest": digests[-1] if digests else "",
    }


class StrategySessionService:
    """Strategy session/handoff service over an injected native adapter.

    The adapter may implement any of these methods (sync or async):
    ``probe_session(ref, raw_session_id)``, ``read_messages(ref, raw_session_id,
    *, limit, cursor)``, ``send_prompt(ref, raw_session_id, *, text,
    idempotency_key, delivery)``, ``cancel_session(ref, raw_session_id)``,
    ``list_assets(ref, raw_session_id, *, limit, cursor, types, order, counts)``,
    ``fetch_asset_content(ref, raw_session_id, raw_blob_id)``,
    ``reply_permission(ref, raw_session_id, raw_perm_id, *, decision, message)``,
    ``stream_events(ref, raw_session_id, *, is_disconnected, shutdown_event)``,
    ``create_session(ref, *, title, directory, handoff_key)``, and
    ``import_history(ref, raw_session_id, messages, *, handoff_key, source_ref,
    source_session_id, title, directory)``.
    """

    def __init__(
        self,
        adapter: Any,
        *,
        registry: StrategyHandleRegistry | None = None,
        state_dir: Path | str | None = None,
        cfg: Any = None,
        clock: Callable[[], float] | None = None,
        logger_: logging.Logger | None = None,
    ) -> None:
        self.adapter = adapter
        self.registry = registry if registry is not None else StrategyHandleRegistry(state_dir=state_dir, clock=clock)
        self.cfg = cfg
        self._logger = logger_ or logger

    # -- adapter plumbing -------------------------------------------------

    def _adapter_method(self, name: str) -> Callable[..., Any]:
        method = getattr(self.adapter, name, None)
        if method is None or not callable(method):
            raise StrategyNativeError("strategy native adapter is incomplete")
        return method

    def _log_adapter_failure(
        self,
        name: str,
        exc: BaseException,
        *,
        resolved: ResolvedStrategySession | None = None,
    ) -> None:
        # Log only the exception class: native exception text can embed raw session
        # ids, workspace paths, target names, or credentials.
        detail = type(exc).__name__
        if resolved is not None:
            self._logger.warning(
                "strategy adapter %s failed for handle %s: %s",
                name,
                resolved.session_handle,
                detail,
            )
        else:
            self._logger.warning("strategy adapter %s failed: %s", name, detail)

    def _call_adapter(self, name: str, *args: Any, **kwargs: Any) -> Any:
        method = self._adapter_method(name)
        try:
            result = method(*args, **kwargs)
        except (StrategyHandleError, StrategyIsolationError):
            raise
        except Exception as exc:
            self._log_adapter_failure(name, exc)
            raise StrategyNativeError("strategy native operation failed") from None
        if inspect.isawaitable(result):
            try:
                result = _run_awaitable(result)
            except (StrategyHandleError, StrategyIsolationError):
                raise
            except Exception as exc:
                self._log_adapter_failure(name, exc)
                raise StrategyNativeError("strategy native operation failed") from None
        return result

    def _sanitizer_for(
        self,
        resolved: ResolvedStrategySession,
        *,
        extra_raw_values: Iterable[Any] = (),
    ) -> StrategyPayloadSanitizer:
        raw = resolved.raw
        raw_values: list[Any] = list(extra_raw_values)
        if raw.raw_session_id:
            raw_values.append((raw.raw_session_id, resolved.session_handle))
        if raw.raw_target_name and raw.raw_target_name.lower() not in {"local", "primary", "default"}:
            raw_values.append((raw.raw_target_name, resolved.destination_ref or "[redacted-destination]"))
        if raw.upstream_ref:
            raw_values.append((raw.upstream_ref, resolved.host_ref or "[redacted-host]"))
        if raw.workspace_dir:
            raw_values.append((raw.workspace_dir, resolved.workspace_ref or "[redacted-path]"))
        if raw.account_label:
            raw_values.append((raw.account_label, resolved.account_ref or "[redacted-account]"))
        return StrategyPayloadSanitizer(
            session_handle=resolved.session_handle,
            participant_handle=resolved.participant_handle,
            host_ref=resolved.host_ref,
            destination_ref=resolved.destination_ref,
            account_ref=resolved.account_ref,
            project_ref=resolved.project_ref,
            workspace_ref=resolved.workspace_ref,
            binding_ref=resolved.binding_ref,
            raw_values=raw_values,
            workspace_dir=raw.workspace_dir,
            permission_mapper=lambda raw_perm: self.registry.permission_handle(resolved.session_handle, raw_perm),
            blob_mapper=lambda raw_blob: self.registry.blob_handle(resolved.session_handle, raw_blob),
        )

    def _sanitize_payload(
        self,
        resolved: ResolvedStrategySession,
        payload: Any,
        *,
        extra_raw_values: Iterable[Any] = (),
    ) -> Any:
        return self._sanitizer_for(resolved, extra_raw_values=extra_raw_values).sanitize(payload)

    # -- source inspection / handoff helpers -----------------------------

    def _inspect_source(
        self,
        ref: NativeSessionRef,
        raw_session_id: str,
        title: str,
        directory: str,
    ) -> dict[str, Any]:
        probe: Any = None
        if callable(getattr(self.adapter, "probe_session", None)):
            try:
                probe = self._call_adapter("probe_session", ref, raw_session_id)
            except StrategyNativeError:
                probe = None
        else:
            # Adapters without a dedicated probe can still prove exact identity from
            # a read payload; a matching title alone is never sufficient.
            try:
                payload = self._call_adapter(
                    "read_messages",
                    ref,
                    raw_session_id,
                    limit=1,
                    cursor="",
                )
            except StrategyNativeError:
                payload = None
            if isinstance(payload, Mapping):
                payload_sid = str(payload.get("session_id") or payload.get("sessionId") or "").strip()
                payload_title = str(payload.get("title") or "").strip()
                payload_dir = str(payload.get("cwd") or payload.get("directory") or "").strip()
                if payload_sid and payload_sid != raw_session_id:
                    raise StrategyHandleConflict("source session identity mismatch")
                if title and payload_title and payload_title != title:
                    raise StrategyHandleConflict("source session identity mismatch")
                if directory and payload_dir and os.path.normpath(payload_dir) != os.path.normpath(directory):
                    raise StrategyHandleConflict("source session identity mismatch")
                return {
                    "verified": bool(payload_sid == raw_session_id),
                    "title": payload_title or title,
                    "directory": payload_dir or directory,
                }
            return {"verified": False, "title": title, "directory": directory}
        if probe is None:
            return {"verified": False, "title": title, "directory": directory}
        if not isinstance(probe, Mapping):
            raise StrategyHandleConflict("source session identity mismatch")
        probe_id = str(probe.get("id") or probe.get("session_id") or "").strip()
        if not probe_id or probe_id != raw_session_id:
            raise StrategyHandleConflict("source session identity mismatch")
        probe_title = str(probe.get("title") or probe.get("session_title") or "").strip()
        probe_dir = str(probe.get("directory") or probe.get("cwd") or "").strip()
        if title and probe_title and probe_title != title:
            raise StrategyHandleConflict("source session identity mismatch")
        if directory and probe_dir and os.path.normpath(probe_dir) != os.path.normpath(directory):
            raise StrategyHandleConflict("source session identity mismatch")
        return {
            "verified": True,
            "title": probe_title or title,
            "directory": probe_dir or directory,
        }

    def _read_source_messages(
        self,
        ref: NativeSessionRef,
        raw_session_id: str,
        *,
        title: str = "",
        directory: str = "",
    ) -> tuple[list[dict[str, Any]], str, str]:
        try:
            payload = self._call_adapter(
                "read_messages",
                ref,
                raw_session_id,
                limit=200,
                cursor="",
            )
        except StrategyNativeError:
            raise StrategyHandleNotFound("source session is not accessible") from None
        if not isinstance(payload, Mapping):
            raise StrategyHandleNotFound("source session is not accessible")
        payload_sid = str(payload.get("session_id") or payload.get("sessionId") or "").strip()
        if payload_sid and payload_sid != raw_session_id:
            raise StrategyHandleConflict("source session identity mismatch")
        payload_title = str(payload.get("title") or "").strip()
        payload_dir = str(payload.get("cwd") or payload.get("directory") or "").strip()
        if title and payload_title and payload_title != title:
            raise StrategyHandleConflict("source session identity mismatch")
        if directory and payload_dir and os.path.normpath(payload_dir) != os.path.normpath(directory):
            raise StrategyHandleConflict("source session identity mismatch")
        raw_messages = payload.get("messages") if isinstance(payload.get("messages"), list) else []
        messages = [copy.deepcopy(dict(m)) for m in raw_messages if isinstance(m, Mapping)]
        return messages, payload_title or title, payload_dir or directory

    def _replay_completed_handoff(
        self,
        existing: Mapping[str, Any],
        norm: StrategyBinding,
        *,
        now: float | None = None,
    ) -> dict[str, Any]:
        result = existing.get("result")
        if not isinstance(result, Mapping):
            raise StrategyHandleConflict("strategy handoff result is unavailable")
        public = copy.deepcopy(dict(result))
        handle = str(public.get("session_handle") or "")
        if handle:
            self.registry.resolve_session(handle, norm, operation="read", now=now)
        public["reconciled"] = True
        public["idempotent_replay"] = True
        return public

    def _source_public(
        self,
        *,
        app: str,
        title: str,
        binding_ref: str,
        workspace_ref: str,
        host_ref: str,
        source_destination: str,
        destination: str,
        source_account: str,
        account: str,
        account_ref: str,
        message_count: int,
        verified: bool,
    ) -> dict[str, Any]:
        return {
            "app": app,
            "title": redact_strategy_text(title),
            "kind": "strategy",
            "binding_ref": binding_ref,
            "workspace_ref": workspace_ref,
            "host_ref": host_ref,
            "destination_ref": destination_ref_for(source_destination or destination),
            "account_ref": account_ref_for(source_account) if source_account else (account_ref or account_ref_for(account)),
            "message_count": int(message_count),
            "verified": bool(verified),
        }

    def establish_session(
        self,
        binding: Any,
        *,
        source: Any = None,
        confirm: bool = False,
        handoff_key: str = "",
        transfer_only: bool = False,
        app: str = "",
        raw_session_id: str = "",
        title: str = "",
        directory: str = "",
        destination_directory: str = "",
        destination_title: str = "",
        host_ref: str = "",
        raw_target_name: str = "",
        upstream_ref: str = "",
        account_ref: str = "",
        profile: str = "",
        participant_handle: str = "",
        root_ref: str = "",
        operations: Iterable[str] | None = None,
        expires_at: float | None = None,
        ttl_seconds: float | None = None,
        now: float | None = None,
    ) -> dict[str, Any]:
        norm = normalize_strategy_binding(binding)
        src: Mapping[str, Any] = source if isinstance(source, Mapping) else {}

        def _src(name: str, explicit: Any, default: Any = "") -> Any:
            if explicit not in ("", None):
                return explicit
            value = src.get(name, default)
            return value if value is not None else default

        app_value = normalize_strategy_app(str(_src("app", app, "") or norm.app))
        if not app_value:
            raise StrategyHandleInvalid("unsupported strategy app")
        raw_sid = str(_src("raw_session_id", raw_session_id, "")).strip()
        title_value = str(_src("title", title, "")).strip()
        directory_value = str(_src("directory", directory, "")).strip()
        dest_dir = str(_src("destination_directory", destination_directory, "") or directory_value).strip()
        dest_title = str(_src("destination_title", destination_title, "") or title_value or "").strip()
        host_ref_value = str(_src("host_ref", host_ref, "")).strip()
        raw_target = str(_src("raw_target_name", raw_target_name, "")).strip()
        upstream = str(_src("upstream_ref", upstream_ref, "")).strip()
        account_ref_value = str(_src("account_ref", account_ref, "")).strip()
        profile_value = str(_src("profile", profile, "")).strip()
        participant_handle_value = str(_src("participant_handle", participant_handle, "")).strip()
        root_ref_value = str(_src("root_ref", root_ref, "")).strip()
        source_destination = str(src.get("destination") or src.get("source_destination") or "").strip()
        source_account = str(src.get("account") or src.get("source_account") or "").strip()
        transfer_only_flag = bool(transfer_only or src.get("transfer_only"))

        handoff_key_value = normalize_strategy_key(handoff_key) if str(handoff_key or "").strip() else ""
        existing: dict[str, Any] | None = None
        if handoff_key_value:
            existing = self.registry.get_handoff(handoff_key_value)
        if existing is not None:
            if not _digests_match(existing.get("binding_digests") or {}, norm.digests()):
                raise StrategyHandleConflict("strategy handoff binding mismatch")
            native_source = existing.get("native_source") if isinstance(existing.get("native_source"), dict) else {}
            existing_sid = str(native_source.get("session_id") or "").strip()
            if existing_sid and raw_sid and raw_sid != existing_sid:
                raise StrategyHandleConflict("strategy handoff source mismatch")
            status = str(existing.get("status") or "")
            if status == "completed":
                return self._replay_completed_handoff(existing, norm, now=now)
            if status == "cancelled":
                raise StrategyHandleConflict("strategy handoff was cancelled")
            if existing_sid:
                if not raw_sid:
                    raw_sid = existing_sid
                if not title_value:
                    title_value = str((existing.get("source") or {}).get("title") or "")
                if not directory_value:
                    directory_value = str(native_source.get("workspace_dir") or "")
                if not raw_target:
                    raw_target = str(native_source.get("target_name") or "")
                if not upstream:
                    upstream = str(native_source.get("upstream_ref") or "")
            if not dest_dir:
                dest_dir = str(existing.get("destination_directory") or directory_value)
            if not dest_title:
                dest_title = str(existing.get("destination_title") or title_value or "")
        if not dest_dir:
            dest_dir = directory_value
        if not dest_title:
            dest_title = title_value or "Strategy session"

        if not raw_sid or not SESSION_ID_RE.fullmatch(raw_sid):
            raise StrategyHandleInvalid("a valid source session reference is required")
        if participant_handle_value and not is_strategy_handle(participant_handle_value, PARTICIPANT_HANDLE_PREFIX):
            raise StrategyHandleInvalid("invalid participant handle")
        if host_ref_value and not is_strategy_handle(host_ref_value, HOST_HANDLE_PREFIX):
            raise StrategyHandleInvalid("invalid host reference")

        if self.cfg is not None:
            assert_strategy_target_allowed(self.cfg, raw_target, action="strategy destination")
            _assert_strategy_origin_allowed(self.cfg, raw_target, upstream)
            assert_session_not_execution_owned(self.cfg, raw_sid, action="strategy session resume")

        source_binding_ref = strategy_binding_ref(app_value, raw_sid)
        source_workspace_ref = strategy_workspace_ref(app_value, directory_value) if directory_value else ""
        dest_workspace_ref = strategy_workspace_ref(app_value, dest_dir) if dest_dir else ""
        source_ref = NativeSessionRef(
            raw_session_id=raw_sid,
            raw_target_name=raw_target,
            upstream_ref=upstream,
            workspace_dir=directory_value,
            app=app_value,
            kind="strategy",
            host_ref=host_ref_value,
            participant_handle=participant_handle_value,
            binding_ref=source_binding_ref,
            workspace_ref=source_workspace_ref,
            destination_ref=destination_ref_for(norm.destination),
            account_ref=account_ref_value or account_ref_for(norm.account),
            project_ref=project_ref_for(norm.project),
            profile=profile_value,
        )

        inspected = self._inspect_source(source_ref, raw_sid, title_value, directory_value)
        boundary_ok = True
        if source_destination and source_destination != norm.destination:
            boundary_ok = False
        if source_account and source_account != norm.account:
            boundary_ok = False
        if app_value not in DIRECT_RESUME_APPS:
            boundary_ok = False
        direct = bool(
            inspected.get("verified")
            and boundary_ok
            and not transfer_only_flag
            and not confirm
            and not handoff_key_value
        )

        if direct:
            role = norm.participant or "strategy"
            if not participant_handle_value:
                participant_handle_value = self.registry.ensure_participant(
                    role=role,
                    app=app_value,
                    binding=norm,
                    account_ref=account_ref_for(norm.account),
                    binding_ref=source_binding_ref,
                    now=now,
                )
            handle = self.registry.create_session(
                raw_session_id=raw_sid,
                app=app_value,
                binding=norm,
                raw_target_name=raw_target,
                upstream_ref=upstream,
                workspace_dir=directory_value,
                workspace_ref=source_workspace_ref,
                binding_ref=source_binding_ref,
                account_ref=account_ref_value or account_ref_for(norm.account),
                profile=profile_value,
                host_ref=host_ref_value,
                participant_handle=participant_handle_value,
                root_ref=root_ref_value,
                title=str(inspected.get("title") or title_value),
                operations=operations,
                ttl_seconds=ttl_seconds if ttl_seconds is not None else DEFAULT_SESSION_TTL_SECONDS,
                expires_at=expires_at,
                now=now,
                supersede_existing=True,
            )
            public = handle.to_public()
            self._logger.info("strategy session direct resume handle=%s", str(handle))
            return {
                "ok": True,
                "mode": "direct_resume",
                "requires_confirmation": False,
                "session_handle": str(handle),
                "participant_handle": public.get("participant_handle", ""),
                "host_ref": public.get("host_ref", ""),
                "app": app_value,
                "kind": "strategy",
                "state": "active",
                "binding_ref": public.get("binding_ref", ""),
                "workspace_ref": public.get("workspace_ref", ""),
                "destination_ref": public.get("destination_ref", ""),
                "account_ref": public.get("account_ref", ""),
                "project_ref": public.get("project_ref", ""),
                "title": public.get("title", ""),
                "operations": public.get("operations", []),
                "created_at": public.get("created_at"),
                "expires_at": public.get("expires_at"),
                "handoff_key": "",
                "session": public,
            }

        # Confirmed one-time handoff path (preview first unless confirm=True).
        if not handoff_key_value:
            handoff_key_value = normalize_strategy_key(handoff_key)
        messages, verified_title, _verified_dir = self._read_source_messages(
            source_ref,
            raw_sid,
            title=title_value,
            directory=directory_value,
        )
        coverage = _coverage_from_messages(messages)
        source_public = self._source_public(
            app=app_value,
            title=verified_title or title_value,
            binding_ref=source_binding_ref,
            workspace_ref=source_workspace_ref,
            host_ref=host_ref_value,
            source_destination=source_destination,
            destination=norm.destination,
            source_account=source_account,
            account=norm.account,
            account_ref=account_ref_value,
            message_count=len(messages),
            verified=bool(inspected.get("verified")),
        )
        destination_public = {
            "app": app_value,
            "title": redact_strategy_text(dest_title),
            "kind": "strategy",
            "destination_ref": destination_ref_for(norm.destination),
            "account_ref": account_ref_for(norm.account),
            "project_ref": project_ref_for(norm.project),
            "workspace_ref": dest_workspace_ref,
        }
        native_source = {
            "session_id": raw_sid,
            "target_name": raw_target,
            "upstream_ref": upstream,
            "workspace_dir": directory_value,
            "account_label": "",
        }
        base_record = {
            "binding_digests": norm.digests(),
            "participant_digest": norm.participant_digest(),
            "app": app_value,
            "source_binding_ref": source_binding_ref,
            "source_workspace_ref": source_workspace_ref,
            "destination_workspace_ref": dest_workspace_ref,
            "destination_title": dest_title,
            "destination_directory": dest_dir,
            "native_source": native_source,
            "source": source_public,
            "destination": destination_public,
            "coverage": coverage,
            "omissions": list(HANDOFF_OMISSIONS),
            "no_sync_notice": NO_SYNC_NOTICE,
        }
        preview_result = {
            "ok": True,
            "mode": "handoff_preview",
            "requires_confirmation": True,
            "handoff_key": handoff_key_value,
            "source": source_public,
            "destination": destination_public,
            "coverage": coverage,
            "omissions": list(HANDOFF_OMISSIONS),
            "no_sync_notice": NO_SYNC_NOTICE,
        }
        if not confirm:
            self.registry.put_handoff(handoff_key_value, {**base_record, "status": "preview"}, now=now)
            self._logger.info("strategy session handoff preview key=%s", handoff_key_value)
            return preview_result

        # confirm=True: one-time transfer. OpenCode V2 creates the destination
        # session during import using info.id, so never pre-create it here.
        existing_dest = existing.get("native_destination") if isinstance(existing, dict) else None
        deterministic_dest_sid = strategy_destination_session_id(handoff_key_value)
        dest_sid = deterministic_dest_sid
        recorded_dest_sid = ""
        if isinstance(existing_dest, dict):
            candidate = str(existing_dest.get("session_id") or "").strip()
            if SESSION_ID_RE.fullmatch(candidate):
                recorded_dest_sid = candidate
        dest_ref_base = NativeSessionRef(
            raw_target_name=raw_target,
            upstream_ref=upstream,
            workspace_dir=dest_dir,
            app=app_value,
            kind="strategy",
            host_ref=host_ref_value,
            participant_handle=participant_handle_value,
            binding_ref=strategy_binding_ref(app_value, dest_sid),
            workspace_ref=dest_workspace_ref,
            destination_ref=destination_ref_for(norm.destination),
            account_ref=account_ref_for(norm.account),
            project_ref=project_ref_for(norm.project),
            profile=profile_value,
            handoff_key=handoff_key_value,
        )
        if recorded_dest_sid and recorded_dest_sid != deterministic_dest_sid:
            # Reuse a legacy recorded destination only when the adapter confirms
            # it still exists; otherwise derive the deterministic id again.
            confirmed = False
            if callable(getattr(self.adapter, "probe_session", None)):
                try:
                    probe = self._call_adapter(
                        "probe_session",
                        replace(dest_ref_base, raw_session_id=recorded_dest_sid),
                        recorded_dest_sid,
                    )
                except StrategyNativeError:
                    probe = None
                if isinstance(probe, Mapping) and str(probe.get("id") or probe.get("session_id") or "").strip() == recorded_dest_sid:
                    confirmed = True
            if confirmed:
                dest_sid = recorded_dest_sid
                dest_ref_base = replace(
                    dest_ref_base,
                    binding_ref=strategy_binding_ref(app_value, dest_sid),
                )
        elif recorded_dest_sid:
            dest_sid = recorded_dest_sid
        if dest_sid == raw_sid:
            raise StrategyHandleConflict("destination session identity conflicts with source")
        if self.cfg is not None:
            assert_session_not_execution_owned(self.cfg, dest_sid, action="strategy handoff destination")
        dest_binding_ref = strategy_binding_ref(app_value, dest_sid)
        dest_workspace_ref = strategy_workspace_ref(app_value, dest_dir) if dest_dir else ""
        existing_dest = {
            "session_id": dest_sid,
            "target_name": raw_target,
            "upstream_ref": upstream,
            "workspace_dir": dest_dir,
            "account_label": "",
        }
        self.registry.put_handoff(
            handoff_key_value,
            {
                **base_record,
                "status": "transferring",
                "native_destination": existing_dest,
                "destination": {**destination_public, "workspace_ref": dest_workspace_ref},
            },
            now=now,
        )
        dest_session_ref = replace(
            dest_ref_base,
            raw_session_id=dest_sid,
            binding_ref=dest_binding_ref,
            workspace_ref=dest_workspace_ref,
            session_handle="",
        )
        try:
            imported_result = self._call_adapter(
                "import_history",
                dest_session_ref,
                dest_sid,
                messages,
                handoff_key=handoff_key_value,
                source_ref=source_ref,
                source_session_id=raw_sid,
                title=dest_title,
                directory=dest_dir,
            )
        except StrategyHandleError:
            self.registry.put_handoff(
                handoff_key_value,
                {
                    **base_record,
                    "status": "failed",
                    "failed_at": self.registry.now(now),
                    "error_code": "native_operation_failed",
                    "native_destination": existing_dest,
                },
                now=now,
            )
            raise
        imported_count = 0
        skipped_count = 0
        if isinstance(imported_result, Mapping):
            try:
                imported_count = int(imported_result.get("imported") or 0)
            except (TypeError, ValueError):
                imported_count = 0
            try:
                skipped_count = int(imported_result.get("skipped") or 0)
            except (TypeError, ValueError):
                skipped_count = 0
        role = norm.participant or "strategy"
        if not participant_handle_value:
            participant_handle_value = self.registry.ensure_participant(
                role=role,
                app=app_value,
                binding=norm,
                account_ref=account_ref_for(norm.account),
                binding_ref=dest_binding_ref,
                now=now,
            )
        handle = self.registry.create_session(
            raw_session_id=dest_sid,
            app=app_value,
            binding=norm,
            raw_target_name=raw_target,
            upstream_ref=upstream,
            workspace_dir=dest_dir,
            workspace_ref=dest_workspace_ref,
            binding_ref=dest_binding_ref,
            account_ref=account_ref_for(norm.account),
            profile=profile_value,
            host_ref=host_ref_value,
            participant_handle=participant_handle_value,
            root_ref=root_ref_value,
            handoff_key=handoff_key_value,
            title=dest_title,
            operations=operations,
            ttl_seconds=ttl_seconds if ttl_seconds is not None else DEFAULT_SESSION_TTL_SECONDS,
            expires_at=expires_at,
            now=now,
            supersede_existing=True,
            origin="imported",
            imported_at=self.registry.now(now),
        )
        public = handle.to_public()
        destination_public = {**destination_public, "workspace_ref": dest_workspace_ref}
        result = {
            "ok": True,
            "mode": "handoff_complete",
            "requires_confirmation": False,
            "handoff_key": handoff_key_value,
            "session_handle": str(handle),
            "participant_handle": public.get("participant_handle", ""),
            "host_ref": public.get("host_ref", ""),
            "app": app_value,
            "kind": "strategy",
            "state": "active",
            "binding_ref": public.get("binding_ref", ""),
            "workspace_ref": public.get("workspace_ref", ""),
            "destination_ref": public.get("destination_ref", ""),
            "account_ref": public.get("account_ref", ""),
            "project_ref": public.get("project_ref", ""),
            "title": public.get("title", ""),
            "operations": public.get("operations", []),
            "origin": public.get("origin", "imported"),
            "imported_at": public.get("imported_at"),
            "created_at": public.get("created_at"),
            "expires_at": public.get("expires_at"),
            "source": source_public,
            "destination": destination_public,
            "coverage": coverage,
            "omissions": list(HANDOFF_OMISSIONS),
            "no_sync_notice": NO_SYNC_NOTICE,
            "imported": imported_count,
            "skipped": skipped_count,
            "reconciled": False,
            "idempotent_replay": False,
            "session": public,
        }
        self.registry.put_handoff(
            handoff_key_value,
            {
                **base_record,
                "status": "completed",
                "completed_at": self.registry.now(now),
                "destination_session_handle": str(handle),
                "native_destination": existing_dest,
                "destination": destination_public,
                "coverage": coverage,
                "result": result,
                "error_code": "",
            },
            now=now,
        )
        self._logger.info("strategy session handoff complete key=%s handle=%s", handoff_key_value, str(handle))
        return result

    def preview_handoff(self, binding: Any, **kwargs: Any) -> dict[str, Any]:
        kwargs.pop("confirm", None)
        return self.establish_session(binding, confirm=False, **kwargs)

    def confirm_handoff(self, binding: Any, **kwargs: Any) -> dict[str, Any]:
        kwargs["confirm"] = True
        return self.establish_session(binding, **kwargs)

    def cancel_handoff(
        self,
        handoff_key: str,
        *,
        binding: Any = None,
        now: float | None = None,
    ) -> dict[str, Any]:
        key = normalize_strategy_key(handoff_key)
        existing = self.registry.get_handoff(key)
        if existing is None:
            raise StrategyHandleNotFound("strategy handoff is not available")
        if binding is None:
            raise StrategyHandleForbidden("caller binding is required")
        norm = normalize_strategy_binding(binding)
        if not _digests_match(existing.get("binding_digests") or {}, norm.digests()):
            raise StrategyHandleForbidden()
        stored_pdigest = str(existing.get("participant_digest") or "")
        if not stored_pdigest or not _constant_time_equal(stored_pdigest, norm.participant_digest()):
            raise StrategyHandleForbidden()
        status = str(existing.get("status") or "")
        if status == "completed":
            raise StrategyHandleConflict("completed strategy handoff cannot be cancelled")
        self.registry.put_handoff(
            key,
            {
                "status": "cancelled",
                "cancelled_at": self.registry.now(now),
                "error_code": "cancelled",
            },
            now=now,
        )
        return {
            "ok": True,
            "mode": "handoff_cancelled",
            "handoff_key": key,
            "requires_confirmation": False,
            "cancelled": True,
            "session_handle": None,
        }

    # -- strategy session operations -------------------------------------

    def read_session(
        self,
        session_handle: str,
        caller: Any = None,
        *,
        limit: int = 200,
        cursor: str = "",
        now: float | None = None,
    ) -> dict[str, Any]:
        resolved = self.registry.resolve_session(session_handle, caller, operation="read", now=now)
        payload = self._call_adapter(
            "read_messages",
            resolved.raw,
            resolved.raw.raw_session_id,
            limit=max(1, min(int(limit or 200), 500)),
            cursor=str(cursor or ""),
        )
        if not isinstance(payload, Mapping):
            raise StrategyNativeError("strategy native operation failed")
        sanitized = self._sanitize_payload(resolved, dict(payload))
        if not isinstance(sanitized, dict):
            raise StrategyNativeError("strategy native operation failed")
        out: dict[str, Any] = dict(sanitized)
        out.update(
            {
                "ok": True,
                "kind": "strategy",
                "session_handle": resolved.session_handle,
                "session": resolved.to_public(),
            }
        )
        return out

    def send_prompt(
        self,
        session_handle: str,
        text: str,
        caller: Any = None,
        *,
        idempotency_key: str = "",
        delivery: str = "steer",
        now: float | None = None,
    ) -> dict[str, Any]:
        resolved = self.registry.resolve_session(session_handle, caller, operation="send", now=now)
        clean_text = str(text or "").strip()
        if not clean_text:
            raise StrategyHandleInvalid("prompt text is required")
        clean_delivery = "queue" if str(delivery or "").strip().lower() == "queue" else "steer"
        key = normalize_strategy_key(idempotency_key) if str(idempotency_key or "").strip() else new_opaque_handle(HANDOFF_KEY_PREFIX)
        text_digest = hashlib.sha256(f"amaryl:strategy-turn:v1:{clean_text}".encode("utf-8")).hexdigest()[:32]
        pending_record = {
            "session_handle": resolved.session_handle,
            "text_digest": text_digest,
            "delivery": clean_delivery,
            "status": "pending",
            "error_code": "",
            "result": {},
        }
        existing, claimed = self.registry.claim_receipt(
            key,
            pending_record,
            replace_statuses=("failed",),
            match_fields=("session_handle", "text_digest", "delivery"),
            now=now,
        )
        if not claimed and existing is not None:
            if not _constant_time_equal(str(existing.get("session_handle") or ""), resolved.session_handle):
                raise StrategyHandleConflict("strategy turn key is bound to another session")
            if not _constant_time_equal(str(existing.get("text_digest") or ""), text_digest):
                raise StrategyHandleConflict("strategy turn key does not match this prompt")
            if str(existing.get("delivery") or clean_delivery) != clean_delivery:
                raise StrategyHandleConflict("strategy turn key does not match this delivery")
            status = str(existing.get("status") or "")
            stored_result = existing.get("result")
            if status == "completed" and isinstance(stored_result, Mapping):
                replay = copy.deepcopy(dict(stored_result))
                replay["idempotent_replay"] = True
                replay["reconciled"] = True
                return replay
            if status == "pending":
                raise StrategyHandleConflict("strategy turn is already in flight")
            raise StrategyHandleConflict("strategy turn key is already in use")
        try:
            native_result = self._call_adapter(
                "send_prompt",
                resolved.raw,
                resolved.raw.raw_session_id,
                text=clean_text,
                idempotency_key=key,
                delivery=clean_delivery,
            )
        except StrategyHandleError:
            self.registry.put_receipt(
                key,
                {"status": "failed", "error_code": "native_operation_failed", "result": {}},
                now=now,
            )
            raise
        sanitized = self._sanitize_payload(resolved, native_result if isinstance(native_result, Mapping) else {})
        safe_message: dict[str, Any] = {}
        if isinstance(sanitized, Mapping) and isinstance(sanitized.get("message"), Mapping):
            raw_message = sanitized["message"]
            for field_name in ("id", "role", "created_at", "at"):
                if field_name in raw_message:
                    safe_message[field_name] = raw_message[field_name]
        result: dict[str, Any] = {
            "ok": True,
            "kind": "strategy",
            "session_handle": resolved.session_handle,
            "session": resolved.to_public(),
            "idempotency_key": key,
            "delivery": clean_delivery,
            "state": str(sanitized.get("state") or "working") if isinstance(sanitized, Mapping) else "working",
            "message": safe_message,
            "idempotent_replay": False,
            "reconciled": False,
        }
        self.registry.put_receipt(
            key,
            {
                "session_handle": resolved.session_handle,
                "text_digest": text_digest,
                "delivery": clean_delivery,
                "status": "completed",
                "result": result,
            },
            now=now,
        )
        self._logger.info(
            "strategy turn sent handle=%s key=%s",
            resolved.session_handle,
            key,
        )
        return copy.deepcopy(result)

    def cancel_session(
        self,
        session_handle: str,
        caller: Any = None,
        *,
        now: float | None = None,
    ) -> dict[str, Any]:
        resolved = self.registry.resolve_session(session_handle, caller, operation="cancel", now=now)
        native_result = self._call_adapter(
            "cancel_session",
            resolved.raw,
            resolved.raw.raw_session_id,
        )
        sanitized = self._sanitize_payload(resolved, native_result if isinstance(native_result, Mapping) else {})
        out: dict[str, Any] = dict(sanitized) if isinstance(sanitized, dict) else {}
        out.update(
            {
                "ok": True,
                "kind": "strategy",
                "session_handle": resolved.session_handle,
                "session": resolved.to_public(),
                "state": str(out.get("state") or "idle"),
            }
        )
        return out

    def _sanitize_asset_page(
        self,
        resolved: ResolvedStrategySession,
        sanitized: Any,
    ) -> dict[str, Any]:
        out = dict(sanitized) if isinstance(sanitized, dict) else {}
        assets = out.get("assets")
        if isinstance(assets, list):
            clean_assets: list[Any] = []
            for entry in assets:
                if not isinstance(entry, dict):
                    clean_assets.append(entry)
                    continue
                item = dict(entry)
                url = str(item.get("url") or "")
                match = re.search(r"/assets/(bh1_[0-9a-f]{32})/content", url)
                if match:
                    item["id"] = match.group(1)
                else:
                    blob_token = str(item.get("blob_handle") or "")
                    item["id"] = blob_token if is_strategy_handle(blob_token, BLOB_HANDLE_PREFIX) else ""
                    if item.get("url"):
                        item["url"] = None
                clean_assets.append(item)
            out["assets"] = clean_assets
        return out

    def read_assets(
        self,
        session_handle: str,
        caller: Any = None,
        *,
        types: Iterable[str] = (),
        order: str = "desc",
        limit: int = 60,
        cursor: str = "",
        counts: bool = False,
        now: float | None = None,
    ) -> dict[str, Any]:
        resolved = self.registry.resolve_session(session_handle, caller, operation="asset", now=now)
        clean_types = tuple(sorted({str(t).strip() for t in types if str(t).strip()}))
        native_payload = self._call_adapter(
            "list_assets",
            resolved.raw,
            resolved.raw.raw_session_id,
            limit=max(1, min(int(limit or 60), 200)),
            cursor=str(cursor or ""),
            types=clean_types,
            order=str(order or "desc").strip().lower() or "desc",
            counts=bool(counts),
        )
        sanitized = self._sanitize_payload(resolved, native_payload if isinstance(native_payload, Mapping) else {})
        out = self._sanitize_asset_page(resolved, sanitized)
        out.update(
            {
                "ok": True,
                "kind": "strategy",
                "session_handle": resolved.session_handle,
                "session": resolved.to_public(),
            }
        )
        return out

    def fetch_asset(
        self,
        session_handle: str,
        blob_handle: str,
        caller: Any = None,
        *,
        now: float | None = None,
    ) -> dict[str, Any]:
        resolved = self.registry.resolve_blob(
            session_handle,
            blob_handle,
            caller,
            operation="asset",
            now=now,
        )
        content, mime = self._call_adapter(
            "fetch_asset_content",
            resolved.session.raw,
            resolved.session.raw.raw_session_id,
            resolved.raw_blob_id,
        )
        if not isinstance(content, (bytes, bytearray)):
            raise StrategyNativeError("strategy native operation failed")
        clean_mime = str(mime or "application/octet-stream").strip().lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9.+-]*/[a-z0-9][a-z0-9.+-]*", clean_mime):
            clean_mime = "application/octet-stream"
        return {
            "ok": True,
            "kind": "strategy",
            "session_handle": resolved.session.session_handle,
            "blob_handle": resolved.blob_handle,
            "url": f"/api/opencode/sessions/{resolved.session.session_handle}/assets/{resolved.blob_handle}/content",
            "mime": clean_mime,
            "media_type": clean_mime,
            "content": bytes(content),
        }

    def reply_permission(
        self,
        session_handle: str,
        permission_handle: str,
        *,
        decision: str,
        message: str = "",
        caller: Any = None,
        now: float | None = None,
    ) -> dict[str, Any]:
        clean_decision = str(decision or "").strip().lower()
        if clean_decision not in {"once", "always", "reject"}:
            raise StrategyHandleInvalid("decision must be 'once', 'always', or 'reject'")
        resolved = self.registry.resolve_permission(
            session_handle,
            permission_handle,
            caller,
            operation="permission",
            now=now,
        )
        native_result = self._call_adapter(
            "reply_permission",
            resolved.session.raw,
            resolved.session.raw.raw_session_id,
            resolved.raw_perm_id,
            decision=clean_decision,
            message=str(message or "").strip()[:500],
        )
        sanitized = self._sanitize_payload(
            resolved.session,
            native_result if isinstance(native_result, Mapping) else {},
            extra_raw_values=((resolved.raw_perm_id, resolved.permission_handle),),
        )
        out: dict[str, Any] = dict(sanitized) if isinstance(sanitized, dict) else {}
        out.update(
            {
                "ok": True,
                "kind": "strategy",
                "session_handle": resolved.session.session_handle,
                "permission_handle": resolved.permission_handle,
                "session": resolved.session.to_public(),
                "decision": clean_decision,
            }
        )
        return out

    async def stream_events(
        self,
        session_handle: str,
        caller: Any = None,
        *,
        is_disconnected: Any = None,
        shutdown_event: asyncio.Event | None = None,
        now: float | None = None,
    ) -> AsyncIterator[str]:
        resolved = self.registry.resolve_session(session_handle, caller, operation="stream", now=now)
        sanitizer = self._sanitizer_for(resolved)
        method = self._adapter_method("stream_events")

        async def _is_disconnected() -> bool:
            if is_disconnected is None:
                return False
            try:
                value = is_disconnected()
                if inspect.isawaitable(value):
                    value = await value
                return bool(value)
            except Exception:
                return False

        try:
            source = method(
                resolved.raw,
                resolved.raw.raw_session_id,
                is_disconnected=_is_disconnected,
                shutdown_event=shutdown_event,
            )
            if inspect.isawaitable(source):
                source = await source
        except (StrategyHandleError, StrategyIsolationError):
            raise
        except Exception as exc:
            self._log_adapter_failure("stream_events", exc, resolved=resolved)
            raise StrategyNativeError("strategy native operation failed") from None

        try:
            if hasattr(source, "__aiter__"):
                async for frame in source:
                    text = frame.decode("utf-8", "replace") if isinstance(frame, (bytes, bytearray)) else frame
                    if isinstance(text, str) and text:
                        yield sanitize_strategy_sse_frame(text, sanitizer)
            else:
                for frame in source:
                    text = frame.decode("utf-8", "replace") if isinstance(frame, (bytes, bytearray)) else frame
                    if isinstance(text, str) and text:
                        yield sanitize_strategy_sse_frame(text, sanitizer)
        except (StrategyHandleError, StrategyIsolationError):
            raise
        except Exception as exc:
            self._log_adapter_failure("stream_events", exc, resolved=resolved)
            raise StrategyNativeError("strategy native operation failed") from None

    def unlink_session(
        self,
        session_handle: str,
        *,
        caller: Any = None,
        reason: str = "",
        now: float | None = None,
    ) -> dict[str, Any]:
        self.registry.resolve_session(session_handle, caller, operation="delete", now=now)
        result = self.registry.unlink_handle(
            session_handle,
            reason=reason or "unlinked",
            caller=caller,
            now=now,
        )
        return {
            "ok": True,
            "kind": "strategy",
            "session_handle": session_handle,
            "state": str(result.get("state") or "unlinked"),
            "already_gone": bool(result.get("already_gone")),
            "native_history_deleted": False,
        }

    def revoke_session(
        self,
        session_handle: str,
        *,
        caller: Any = None,
        reason: str = "",
        now: float | None = None,
    ) -> dict[str, Any]:
        self.registry.resolve_session(session_handle, caller, operation="delete", now=now)
        result = self.registry.revoke_handle(
            session_handle,
            reason=reason or "revoked",
            caller=caller,
            now=now,
        )
        return {
            "ok": True,
            "kind": "strategy",
            "session_handle": session_handle,
            "state": str(result.get("state") or "revoked"),
            "already_gone": bool(result.get("already_gone")),
            "native_history_deleted": False,
        }

    def rotate_session(
        self,
        session_handle: str,
        caller: Any = None,
        *,
        operation: str | None = "read",
        ttl_seconds: float | None = None,
        now: float | None = None,
    ) -> StrategyHandle:
        return self.registry.rotate_handle(
            session_handle,
            caller,
            operation=operation,
            ttl_seconds=ttl_seconds,
            now=now,
        )


    # Concise operation aliases for route wiring.
    read = read_session
    send = send_prompt
    cancel = cancel_session
    assets = read_assets
    asset = fetch_asset
    permission = reply_permission
    stream = stream_events
    unlink = unlink_session
    revoke = revoke_session
    rotate = rotate_session
    establish = establish_session
    preview = preview_handoff
    confirm = confirm_handoff


StrategyHandoffService = StrategySessionService
StrategyHandleService = StrategySessionService


def _execution_pool_host_sets(cfg: Any) -> tuple[set[str], set[str]]:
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


def _assert_strategy_origin_allowed(cfg: Any, target_name: str, upstream: str = "") -> None:
    if getattr(cfg, "demo", False):
        raise StrategyIsolationError("strategy destination cannot use demo mode")
    pool_names, pool_urls = _execution_pool_host_sets(cfg)
    clean_target = str(target_name or "").strip()
    if clean_target and clean_target in pool_names:
        raise StrategyIsolationError("strategy destination cannot use execution worker-pool hosts")
    configured: str | None = None
    if cfg is not None:
        # A Strategy target wired to OpenCode's official shared service.json gets
        # its live loopback origin from that descriptor instead of the Execution
        # server setting.
        service_path = None
        if clean_target:
            try:
                from .opencode_native import _target_service_json_path, strategy_opencode_target

                service_path = _target_service_json_path(cfg, clean_target)
            except Exception:
                service_path = None
            if service_path is not None:
                try:
                    target = strategy_opencode_target(cfg, target_name=clean_target)
                except StrategyIsolationError:
                    raise
                except Exception as exc:
                    raise StrategyIsolationError(
                        "strategy destination origin is not configured"
                    ) from exc
                configured = target.upstream_base.rstrip("/") or None
        if service_path is None:
            configured = loopback_opencode_base(cfg)
    clean_upstream = str(upstream or "").strip()
    if not clean_upstream:
        if not configured:
            raise StrategyIsolationError("strategy destination origin is not configured")
        if configured in pool_urls:
            raise StrategyIsolationError("strategy destination cannot use execution worker-pool hosts")
        return
    origin = normalize_loopback_origin(clean_upstream, require_port=True, allow_ipv6=True)
    if origin is None:
        raise StrategyIsolationError("strategy destination origin is not allowed")
    if origin in pool_urls:
        raise StrategyIsolationError("strategy destination cannot use execution worker-pool hosts")
    if not configured or origin != configured:
        raise StrategyIsolationError("strategy destination origin is not in the configured allowlist")


def _registry_from(
    registry: StrategyHandleRegistry | None,
    state_dir: Path | str | None,
    *,
    clock: Callable[[], float] | None = None,
) -> StrategyHandleRegistry:
    if registry is not None:
        return registry
    return StrategyHandleRegistry(state_dir=state_dir, clock=clock)


def create_participant_handle(
    *,
    role: str,
    app: str,
    registry: StrategyHandleRegistry | None = None,
    state_dir: Path | str | None = None,
    **kwargs: Any,
) -> StrategyHandle:
    return _registry_from(registry, state_dir).create_participant(role=role, app=app, **kwargs)


def create_host_handle(
    *,
    app: str,
    registry: StrategyHandleRegistry | None = None,
    state_dir: Path | str | None = None,
    **kwargs: Any,
) -> StrategyHandle:
    return _registry_from(registry, state_dir).create_host(app=app, **kwargs)


def create_session_handle(
    *,
    raw_session_id: str,
    app: str,
    binding: Any,
    registry: StrategyHandleRegistry | None = None,
    state_dir: Path | str | None = None,
    **kwargs: Any,
) -> StrategyHandle:
    return _registry_from(registry, state_dir).create_session(
        raw_session_id=raw_session_id,
        app=app,
        binding=binding,
        **kwargs,
    )


def resolve_session(
    handle: str,
    caller: Any = None,
    *,
    operation: str | None = None,
    now: float | None = None,
    registry: StrategyHandleRegistry | None = None,
    state_dir: Path | str | None = None,
) -> ResolvedStrategySession:
    return _registry_from(registry, state_dir).resolve_session(
        handle,
        caller,
        operation=operation,
        now=now,
    )


def resolve_participant(
    handle: str,
    caller: Any = None,
    *,
    operation: str | None = None,
    now: float | None = None,
    registry: StrategyHandleRegistry | None = None,
    state_dir: Path | str | None = None,
) -> StrategyParticipant:
    return _registry_from(registry, state_dir).resolve_participant(
        handle,
        caller,
        operation=operation,
        now=now,
    )


def resolve_host(
    handle: str,
    caller: Any = None,
    *,
    operation: str | None = None,
    now: float | None = None,
    registry: StrategyHandleRegistry | None = None,
    state_dir: Path | str | None = None,
) -> StrategyHost:
    return _registry_from(registry, state_dir).resolve_host(
        handle,
        caller,
        operation=operation,
        now=now,
    )


def rotate_handle(
    handle: str,
    caller: Any = None,
    *,
    operation: str | None = None,
    ttl_seconds: float | None = None,
    now: float | None = None,
    registry: StrategyHandleRegistry | None = None,
    state_dir: Path | str | None = None,
) -> StrategyHandle:
    return _registry_from(registry, state_dir).rotate_handle(
        handle,
        caller,
        operation=operation,
        ttl_seconds=ttl_seconds,
        now=now,
    )


def revoke_handle(
    handle: str,
    *,
    caller: Any = None,
    reason: str = "",
    now: float | None = None,
    registry: StrategyHandleRegistry | None = None,
    state_dir: Path | str | None = None,
) -> dict[str, Any]:
    return _registry_from(registry, state_dir).revoke_handle(
        handle,
        reason=reason or "revoked",
        caller=caller,
        now=now,
    )


def unlink_handle(
    handle: str,
    *,
    caller: Any = None,
    reason: str = "",
    now: float | None = None,
    registry: StrategyHandleRegistry | None = None,
    state_dir: Path | str | None = None,
) -> dict[str, Any]:
    return _registry_from(registry, state_dir).unlink_handle(
        handle,
        reason=reason or "unlinked",
        caller=caller,
        now=now,
    )


def establish_session(
    adapter: Any,
    binding: Any,
    *,
    registry: StrategyHandleRegistry | None = None,
    state_dir: Path | str | None = None,
    cfg: Any = None,
    clock: Callable[[], float] | None = None,
    logger_: logging.Logger | None = None,
    **kwargs: Any,
) -> dict[str, Any]:
    service = StrategySessionService(
        adapter,
        registry=registry,
        state_dir=state_dir,
        cfg=cfg,
        clock=clock,
        logger_=logger_,
    )
    return service.establish_session(binding, **kwargs)


def preview_handoff(
    adapter: Any,
    binding: Any,
    *,
    registry: StrategyHandleRegistry | None = None,
    state_dir: Path | str | None = None,
    cfg: Any = None,
    clock: Callable[[], float] | None = None,
    **kwargs: Any,
) -> dict[str, Any]:
    kwargs.pop("confirm", None)
    return establish_session(
        adapter,
        binding,
        registry=registry,
        state_dir=state_dir,
        cfg=cfg,
        clock=clock,
        confirm=False,
        **kwargs,
    )


def confirm_handoff(
    adapter: Any,
    binding: Any,
    *,
    registry: StrategyHandleRegistry | None = None,
    state_dir: Path | str | None = None,
    cfg: Any = None,
    clock: Callable[[], float] | None = None,
    **kwargs: Any,
) -> dict[str, Any]:
    kwargs.pop("confirm", None)
    return establish_session(
        adapter,
        binding,
        registry=registry,
        state_dir=state_dir,
        cfg=cfg,
        clock=clock,
        confirm=True,
        **kwargs,
    )


__all__ = [
    "BLOB_HANDLE_PREFIX",
    "HANDOFF_KEY_PREFIX",
    "HANDOFF_OMISSIONS",
    "HOST_HANDLE_PREFIX",
    "NO_SYNC_NOTICE",
    "NativeSessionRef",
    "PARTICIPANT_HANDLE_PREFIX",
    "PERMISSION_HANDLE_PREFIX",
    "ResolvedBlob",
    "ResolvedPermission",
    "ResolvedStrategySession",
    "SESSION_HANDLE_PREFIX",
    "STRATEGY_OPERATIONS",
    "StrategyBinding",
    "StrategyHandle",
    "StrategyHandleConflict",
    "StrategyHandleError",
    "StrategyHandleForbidden",
    "StrategyHandleGone",
    "StrategyHandleInvalid",
    "StrategyHandleNotFound",
    "StrategyHandleRegistry",
    "StrategyHandleService",
    "StrategyHandoffService",
    "StrategyHost",
    "StrategyIsolationError",
    "StrategyLogFilter",
    "StrategyNativeError",
    "StrategyParticipant",
    "StrategyPayloadSanitizer",
    "StrategySessionService",
    "account_ref_for",
    "create_host_handle",
    "confirm_handoff",
    "create_participant_handle",
    "create_session_handle",
    "default_strategy_state_dir",
    "destination_ref_for",
    "establish_session",
    "is_strategy_handle",
    "new_opaque_handle",
    "normalize_caller",
    "normalize_strategy_binding",
    "normalize_strategy_key",
    "preview_handoff",
    "project_ref_for",
    "redact_strategy_text",
    "resolve_host",
    "resolve_participant",
    "resolve_session",
    "revoke_handle",
    "rotate_handle",
    "sanitize_strategy_payload",
    "sanitize_strategy_sse_frame",
    "unlink_handle",
]