"""Isolated Strategy ACP scope and one-time Antigravity App -> CLI -> ACP handoff.

A Strategy session must never share configuration, state, accounts, chair maps or
turns with the live Execution ACP daemon. This module builds an isolated scope
(dedicated config, state, home and workspace directories and a single private ACP
account), attaches a disposable Antigravity App thread after the user performs the
native one-time App/CLI transfer into that scope, and fails closed when the saved
session is missing instead of silently creating a blank replacement chat.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
from collections.abc import Mapping
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

from .agy_acp import (
    DEFAULT_SNAPSHOT_TAIL_MESSAGES,
    SESSION_ID_RE,
    AgyAcpManager,
    StrategyHandoffConflictError,
    StrategyHandoffLoadError,
    StrategyIsolationError,
    _atomic_write_json_0600,
    agy_chair_map_path,
)
from .backend import stamp_now
from .config import (
    AGY_DEFAULT_APP_DATA_DIR,
    AgyAccountConfig,
    BoardConfig,
    resolve_strategy_agy_target,
    validate_agy_app_data_dir,
    validate_agy_ssh_host,
)

HANDOFF_KEY_PREFIX = "agh1_"
HANDOFF_REGISTRY_VERSION = 1
STRATEGY_ACCOUNT_ID = "strategy"
STRATEGY_APP_DATA_DIR = AGY_DEFAULT_APP_DATA_DIR
DESTINATION_HARNESS = "agy-acp"
DESTINATION_SCOPE = "isolated-strategy"
IMPORTED_DESTINATION_LABEL = "Imported"
NO_SYNC_NOTICE = (
    "This imported strategy session is a one-time copy. New turns stay in this "
    "isolated strategy scope and never sync back to the source Antigravity App thread."
)
NATIVE_TRANSFER_INSTRUCTION = (
    "Amaryl cannot programmatically import an Antigravity App thread. In Antigravity "
    "App or the agy CLI, run the native one-time transfer for this thread (for example "
    "/resume and the Other tab) to produce a native CLI session id, then confirm this "
    "handoff with that native CLI session id. The source App thread is left unchanged."
)
_SUPPORTED_HISTORY_ROLES = frozenset({"user", "assistant"})
_TARGET_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+:agy$")


@dataclass(frozen=True, slots=True)
class StrategyScopePaths:
    """Filesystem layout for one isolated Strategy ACP scope."""

    root: Path
    config_dir: Path
    state_dir: Path
    home_dir: Path
    run_dir: Path
    workspace_dir: Path
    app_data_dir_name: str
    sessions_file: Path
    queue_db: Path
    telemetry_file: Path
    control_socket: Path
    chair_map_file: Path
    handoff_registry_file: Path

    @property
    def cli_app_data_dir(self) -> Path:
        return self.home_dir / ".gemini" / self.app_data_dir_name

    def ensure(self) -> "StrategyScopePaths":
        for directory in (
            self.root,
            self.config_dir,
            self.state_dir,
            self.home_dir,
            self.run_dir,
            self.workspace_dir,
        ):
            directory.mkdir(parents=True, exist_ok=True)
            try:
                directory.chmod(0o700)
            except OSError:
                pass
        return self


def strategy_scope_paths(
    root: str | Path,
    app_data_dir_name: str = STRATEGY_APP_DATA_DIR,
) -> StrategyScopePaths:
    base = Path(root).expanduser().resolve()
    state_dir = base / "state"
    home_dir = base / "home"
    clean_app_data_dir = validate_agy_app_data_dir(
        app_data_dir_name or STRATEGY_APP_DATA_DIR,
        label="app_data_dir",
    )
    return StrategyScopePaths(
        root=base,
        config_dir=base / "config",
        state_dir=state_dir,
        home_dir=home_dir,
        run_dir=base / "run",
        workspace_dir=base / "workspace",
        app_data_dir_name=clean_app_data_dir,
        sessions_file=state_dir / "agy-sessions.json",
        queue_db=state_dir / "acp-queue.sqlite",
        telemetry_file=state_dir / "agy-turn-telemetry.jsonl",
        control_socket=base / "run" / "agy-acp.sock",
        chair_map_file=state_dir / "agy-chair-map.json",
        handoff_registry_file=state_dir / "strategy-handoffs.json",
    )


def _resolved(path: str | Path) -> Path:
    return Path(path).expanduser().resolve()


def _paths_overlap(a: Path, b: Path) -> bool:
    return a == b or a in b.parents or b in a.parents


def _roster_target_paths(cfg: BoardConfig) -> list[Path]:
    roster = cfg.roster_path
    if roster is None:
        return []
    try:
        data = json.loads(Path(roster).expanduser().read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    leads = data.get("leads") if isinstance(data, dict) else None
    if not isinstance(leads, list):
        return []
    home = Path.home()
    out: list[Path] = []
    for row in leads:
        if not isinstance(row, dict):
            continue
        slug = str(row.get("slug") or row.get("lead") or "").strip()
        repo = str(row.get("repo") or "").strip()
        if not slug or not repo:
            continue
        candidate = Path(repo).expanduser() if repo.startswith(("/", "~")) else (home / repo)
        out.append(candidate)
    return out


def _validate_strategy_scope_collisions(cfg: BoardConfig, paths: StrategyScopePaths) -> None:
    """Refuse any Strategy scope path that collides with Execution state or workspaces."""
    if _resolved(paths.state_dir) == _resolved(cfg.state_dir):
        raise StrategyIsolationError(
            f"Strategy scope state_dir collides with the Execution ACP state directory: {_resolved(paths.state_dir)}"
        )
    isolated_files = {
        "sessions_file": (paths.sessions_file, cfg.resolved_agy_sessions_file),
        "queue_db": (paths.queue_db, cfg.resolved_agy_queue_db),
        "telemetry_file": (paths.telemetry_file, cfg.resolved_agy_turn_telemetry_file),
        "control_socket": (paths.control_socket, cfg.resolved_agy_control_socket),
        "chair_map_file": (paths.chair_map_file, agy_chair_map_path(cfg)),
        "credential_file": (paths.config_dir / "board-token", cfg.credential_file),
        "account_state_file": (paths.state_dir / "agy-account.json", cfg.agy_account_state_file),
        "carryover_file": (paths.state_dir / "agy-carryover.json", cfg.agy_carryover_file),
    }
    for name, (isolated, execution) in isolated_files.items():
        isolated_resolved = _resolved(isolated)
        if isolated_resolved == _resolved(execution):
            raise StrategyIsolationError(
                f"Strategy scope {name} collides with the Execution ACP path: {isolated_resolved}"
            )
    if _resolved(paths.home_dir) == _resolved(Path.home()):
        raise StrategyIsolationError(
            f"Strategy scope home_dir must not resolve to the current user home: {_resolved(paths.home_dir)}"
        )
    workspace = _resolved(paths.workspace_dir)
    execution_workspaces: list[Path] = []
    execution_workspaces.extend(Path(p) for p in cfg.agy_targets.values())
    execution_workspaces.extend(Path(p) for p in cfg.acp_trusted_roots)
    execution_workspaces.extend(_roster_target_paths(cfg))
    for root in execution_workspaces:
        resolved_root = _resolved(root)
        if _paths_overlap(workspace, resolved_root):
            raise StrategyIsolationError(
                f"Strategy scope workspace_dir overlaps an Execution workspace root: {workspace}"
            )


def isolated_strategy_config(
    cfg: BoardConfig,
    *,
    scope_root: str | Path | None = None,
    ssh_host: str | None = None,
    app_data_dir: str | None = None,
) -> BoardConfig:
    """Clone ``cfg`` into an isolated Strategy ACP scope.

    Validates every collision with Execution paths, accounts, roster and workspaces
    before creating any directory, and forces embedded mode with sandbox on,
    skip-permissions off, no settings file, no roster and a single private account
    whose app-data-dir lives under the isolated home directory (or is used by the
    remote Antigravity CLI/ACP host when ``ssh_host`` is configured).
    """
    resolved_target = resolve_strategy_agy_target(cfg)
    if ssh_host is None:
        effective_ssh_host = resolved_target.ssh_host
    else:
        effective_ssh_host = (
            validate_agy_ssh_host(ssh_host, label="ssh_host")
            if str(ssh_host or "").strip()
            else ""
        )
    if app_data_dir is None:
        effective_app_data_dir = resolved_target.app_data_dir or STRATEGY_APP_DATA_DIR
    else:
        effective_app_data_dir = validate_agy_app_data_dir(
            str(app_data_dir or STRATEGY_APP_DATA_DIR),
            label="app_data_dir",
        )
    root = Path(scope_root).expanduser() if scope_root is not None else (cfg.state_dir / "strategy-agy")
    paths = strategy_scope_paths(root, app_data_dir_name=effective_app_data_dir)
    _validate_strategy_scope_collisions(cfg, paths)
    paths.ensure()
    accounts = {
        STRATEGY_ACCOUNT_ID: AgyAccountConfig(
            id=STRATEGY_ACCOUNT_ID,
            label="Strategy (isolated)",
            app_data_dir=paths.app_data_dir_name,
        )
    }
    return replace(
        cfg,
        strategy_agy_ssh_host=effective_ssh_host,
        strategy_agy_app_data_dir=paths.app_data_dir_name,
        strategy_agy_transport_override=True,
        demo=False,
        state_dir=paths.state_dir,
        credential_file=paths.config_dir / "board-token",
        roster_path=None,
        agy_enabled=True,
        agy_mode="embedded",
        agy_accounts=accounts,
        agy_default_account=STRATEGY_ACCOUNT_ID,
        agy_sessions_file=paths.sessions_file,
        agy_queue_db=paths.queue_db,
        agy_turn_telemetry_file=paths.telemetry_file,
        agy_control_socket=paths.control_socket,
        agy_sandbox=True,
        agy_dangerously_skip_permissions=False,
        agy_settings_file=None,
        agy_targets={},
        acp_trusted_roots=[paths.workspace_dir],
    )


def handoff_key_for(*, source_host: str, source_app: str, source_thread_id: str) -> str:
    """Stable opaque idempotency key for one source App thread."""
    host = str(source_host or "").strip().lower()
    app = str(source_app or "").strip().lower()
    thread_id = str(source_thread_id or "").strip()
    if not host or not app or not thread_id:
        raise ValueError("source_host, source_app and source_thread_id are required for a handoff key")
    material = f"strategy-agy-handoff-v1\x00{host}\x00{app}\x00{thread_id}".encode("utf-8")
    return HANDOFF_KEY_PREFIX + hashlib.sha256(material).hexdigest()[:32]


def _validate_source_thread(source_thread: Any) -> dict[str, Any]:
    if not isinstance(source_thread, dict):
        raise ValueError("source_thread must be a mapping")
    thread_id = str(source_thread.get("thread_id") or "").strip()
    if not thread_id:
        raise ValueError("source_thread.thread_id is required")
    messages = source_thread.get("messages")
    if not isinstance(messages, list):
        raise ValueError("source_thread.messages must be a list")
    return source_thread


def _source_messages_known(source_thread: Mapping[str, Any]) -> bool:
    """Pre-load discovery rows carry an empty message list that is unknown, not zero."""
    if source_thread.get("messages_known") is False:
        return False
    if source_thread.get("messages_loaded") is False:
        return False
    return True


def _history_coverage(messages: list[Any], *, known: bool = True) -> dict[str, Any]:
    if not known:
        return {
            "total_messages": None,
            "covered_messages": None,
            "omitted_messages": None,
            "complete": None,
            "omissions": [],
            "omitted_fields": [],
        }
    covered: list[dict[str, Any]] = []
    omissions: list[dict[str, Any]] = []
    omitted_fields: set[str] = set()
    for index, message in enumerate(messages):
        if not isinstance(message, dict):
            omissions.append({"index": index, "role": "", "reason": "unsupported_message"})
            continue
        role = str(message.get("role") or "").strip().lower()
        text = str(message.get("text") or "")
        for key, value in message.items():
            if key not in {"role", "text"} and value not in (None, "", [], {}):
                omitted_fields.add(str(key))
        if role not in _SUPPORTED_HISTORY_ROLES:
            omissions.append({"index": index, "role": role, "reason": "unsupported_role"})
        elif not text.strip():
            omissions.append({"index": index, "role": role, "reason": "empty_text"})
        else:
            covered.append({"index": index, "role": role, "text": text})
    omitted_messages = sum(1 for item in omissions if item.get("index") is not None)
    return {
        "total_messages": len(messages),
        "covered_messages": len(covered),
        "omitted_messages": omitted_messages,
        "complete": not omissions and not omitted_fields,
        "omissions": omissions,
        "omitted_fields": sorted(omitted_fields),
    }


def build_handoff_preview(
    source_thread: dict[str, Any],
    *,
    source_host: str,
    source_app: str,
    destination_target: str = "",
    destination_harness: str = DESTINATION_HARNESS,
) -> dict[str, Any]:
    """Pre-confirmation preview metadata; pure, performs no import or mutation."""
    thread = _validate_source_thread(source_thread)
    thread_id = str(thread.get("thread_id") or "").strip()
    title = str(thread.get("title") or "").strip()
    key = handoff_key_for(
        source_host=source_host,
        source_app=source_app,
        source_thread_id=thread_id,
    )
    messages = list(thread.get("messages") or [])
    coverage = _history_coverage(messages, known=_source_messages_known(thread))
    target = str(destination_target or "").strip() or f"strategy-{key[-8:]}:agy"
    return {
        "handoff_key": key,
        "transfer_mode": "one-time",
        "confirmation_required": True,
        "source": {
            "host": str(source_host).strip(),
            "app": str(source_app).strip(),
            "thread_id": thread_id,
            "title": title,
            "kept_intact": True,
        },
        "destination": {
            "harness": str(destination_harness or DESTINATION_HARNESS).strip(),
            "scope": DESTINATION_SCOPE,
            "target_name": target,
            "label": IMPORTED_DESTINATION_LABEL,
            "imported": True,
            "responding_client": "",
            "responding_model": "",
        },
        "history": coverage,
        "no_sync_notice": NO_SYNC_NOTICE,
        "source_kept_intact": True,
        "native_transfer": {
            "programmatic_import": False,
            "native_transfer_required": True,
            "instruction": NATIVE_TRANSFER_INSTRUCTION,
        },
    }


_PERSIST_FORBIDDEN_KEYS = frozenset(
    {"snapshot", "preview", "messages", "last_preview", "transcript", "raw_messages", "carry_over"}
)


def _metadata_only_record(value: Any) -> Any:
    """Strip transcript-bearing fields so the registry never duplicates private history."""
    if isinstance(value, Mapping):
        return {
            str(key): _metadata_only_record(item)
            for key, item in value.items()
            if str(key) not in _PERSIST_FORBIDDEN_KEYS
        }
    if isinstance(value, (list, tuple)):
        return [_metadata_only_record(item) for item in value]
    return value


@dataclass
class StrategyHandoffStore:
    """0600 idempotency registry for strategy handoffs in the isolated scope."""

    path: Path

    def _read(self) -> dict[str, Any]:
        if not self.path.is_file():
            return {"version": HANDOFF_REGISTRY_VERSION, "handoffs": {}}
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {"version": HANDOFF_REGISTRY_VERSION, "handoffs": {}}
        if not isinstance(data, dict):
            return {"version": HANDOFF_REGISTRY_VERSION, "handoffs": {}}
        handoffs = data.get("handoffs")
        if not isinstance(handoffs, dict):
            handoffs = {}
        return {"version": HANDOFF_REGISTRY_VERSION, "handoffs": handoffs}

    def _write(self, data: dict[str, Any]) -> None:
        data["version"] = HANDOFF_REGISTRY_VERSION
        data["updated_at"] = stamp_now()
        _atomic_write_json_0600(self.path, data)

    def get(self, handoff_key: str) -> dict[str, Any] | None:
        row = self._read()["handoffs"].get(handoff_key)
        return dict(row) if isinstance(row, dict) else None

    def all(self) -> dict[str, dict[str, Any]]:
        rows = self._read()["handoffs"]
        return {str(key): dict(row) for key, row in rows.items() if isinstance(row, dict)}

    def upsert(self, handoff_key: str, record: dict[str, Any]) -> dict[str, Any]:
        data = self._read()
        existing = data["handoffs"].get(handoff_key)
        merged = dict(existing) if isinstance(existing, dict) else {}
        merged.update(record)
        merged = _metadata_only_record(merged)
        merged["handoff_key"] = handoff_key
        merged["updated_at"] = stamp_now()
        data["handoffs"][handoff_key] = merged
        self._write(data)
        return dict(merged)


def _handoff_fallback(
    error: str,
    *,
    source_thread_id: str,
    status: str = "failed",
    retry_allowed: bool = True,
    message: str = "",
) -> dict[str, Any]:
    return {
        "status": status,
        "error": error,
        "programmatic_import": False,
        "native_transfer_required": True,
        "instruction": NATIVE_TRANSFER_INSTRUCTION,
        "blank_session_created": False,
        "source_kept_intact": True,
        "source_thread_id": source_thread_id,
        "retry_allowed": retry_allowed,
        "message": message
        or (
            "The native CLI session could not be loaded in the isolated strategy scope. "
            "The source thread remains unchanged and no blank replacement chat was created."
        ),
    }


def _handoff_label(title: str) -> str:
    clean = str(title or "").strip()
    return f"{IMPORTED_DESTINATION_LABEL} · {clean}" if clean else IMPORTED_DESTINATION_LABEL


class StrategyAgyHandoff:
    """Owns one isolated Strategy ACP scope and its one-time handoff registry."""

    def __init__(
        self,
        cfg: BoardConfig,
        *,
        scope_root: str | Path | None = None,
        command: list[str] | None = None,
        ssh_host: str | None = None,
        app_data_dir: str | None = None,
    ) -> None:
        resolved_target = resolve_strategy_agy_target(cfg)
        if ssh_host is None:
            effective_ssh_host = resolved_target.ssh_host
        else:
            effective_ssh_host = (
                validate_agy_ssh_host(ssh_host, label="ssh_host")
                if str(ssh_host or "").strip()
                else ""
            )
        if app_data_dir is None:
            effective_app_data_dir = resolved_target.app_data_dir or STRATEGY_APP_DATA_DIR
        else:
            effective_app_data_dir = validate_agy_app_data_dir(
                str(app_data_dir or STRATEGY_APP_DATA_DIR),
                label="app_data_dir",
            )
        root = scope_root if scope_root is not None else (cfg.state_dir / "strategy-agy")
        self.scope = strategy_scope_paths(root, app_data_dir_name=effective_app_data_dir)
        # Validate all collisions before creating any scope directory.
        self.cfg = isolated_strategy_config(
            cfg,
            scope_root=self.scope.root,
            ssh_host=effective_ssh_host,
            app_data_dir=effective_app_data_dir,
        )
        self.manager = AgyAcpManager(
            self.cfg,
            command=command,
            enable_control_socket=False,
            strategy_scope=True,
            strategy_home=self.scope.home_dir,
            ssh_host=effective_ssh_host,
            app_data_dir=effective_app_data_dir,
        )
        self.store = StrategyHandoffStore(self.scope.handoff_registry_file)
        self._snapshot_locks: dict[tuple[int, str], asyncio.Lock] = {}

    @property
    def ssh_host(self) -> str:
        return self.manager.ssh_host

    @property
    def app_data_dir(self) -> str:
        return self.manager.app_data_dir

    async def start(self) -> None:
        await self.manager.start()

    async def stop(self) -> None:
        await self.manager.stop()

    def preview(
        self,
        source_thread: dict[str, Any],
        *,
        source_host: str,
        source_app: str,
        destination_target: str = "",
    ) -> dict[str, Any]:
        return build_handoff_preview(
            source_thread,
            source_host=source_host,
            source_app=source_app,
            destination_target=destination_target,
        )

    def _assert_target_available_for_handoff(self, target: str, handoff_key: str) -> None:
        rec = self.manager._sessions.get(target)
        if rec is not None:
            existing_key = str((rec.handoff or {}).get("handoff_key") or "")
            if existing_key != handoff_key:
                raise StrategyHandoffConflictError(
                    f"Strategy target {target} is already bound to a different handoff."
                )
        for other_key, row in self.store.all().items():
            if other_key == handoff_key:
                continue
            if str(row.get("target_name") or "") == target:
                raise StrategyHandoffConflictError(
                    f"Strategy target {target} is already owned by another handoff."
                )

    def _record_failed_handoff(
        self,
        handoff_key: str,
        *,
        preview: dict[str, Any],
        target: str,
        native_session_id: str,
        handoff: dict[str, Any],
        error: str,
        fallback: dict[str, Any],
    ) -> None:
        self.store.upsert(
            handoff_key,
            {
                "status": "failed",
                "target_name": target,
                "session_id": native_session_id,
                "native_session_id": native_session_id,
                "error": error,
                "fallback": fallback,
                "handoff": handoff,
            },
        )

    def _handoff_for_reattach(
        self,
        target: str,
        handoff_key: str,
        existing: dict[str, Any],
    ) -> dict[str, Any]:
        stored = existing.get("handoff") if isinstance(existing.get("handoff"), dict) else {}
        handoff = dict(stored)
        persisted = self.manager._load_persisted().get(target)
        if isinstance(persisted, dict):
            persisted_handoff = persisted.get("handoff")
            if isinstance(persisted_handoff, dict):
                for key, value in persisted_handoff.items():
                    if value not in (None, "", [], {}):
                        handoff[key] = value
        handoff["handoff_key"] = handoff_key
        return handoff

    async def _confirm_existing_imported(
        self,
        preview: dict[str, Any],
        existing: dict[str, Any],
        *,
        handoff_key: str,
        thread: dict[str, Any],
        source_thread_id: str,
    ) -> dict[str, Any]:
        target = str(existing.get("target_name") or "").strip()
        if not target or not _TARGET_NAME_RE.fullmatch(target):
            error = "Stored strategy handoff has an invalid target name."
            fallback = _handoff_fallback(error, source_thread_id=source_thread_id)
            raise StrategyHandoffLoadError(error, fallback=fallback)
        self._assert_target_available_for_handoff(target, handoff_key)
        rec = self.manager._sessions.get(target)
        if rec is None:
            stored_sid = str(existing.get("session_id") or "").strip()
            persisted = self.manager._load_persisted().get(target)
            if not stored_sid and isinstance(persisted, dict):
                stored_sid = str(persisted.get("session_id") or "").strip()
            stored_handoff = self._handoff_for_reattach(target, handoff_key, existing)
            if not stored_sid:
                stored_sid = str(stored_handoff.get("native_session_id") or "").strip()
            if not stored_sid or not stored_handoff:
                error = "Stored strategy handoff has no saved native CLI session to re-attach."
                fallback = _handoff_fallback(
                    error,
                    source_thread_id=source_thread_id,
                    retry_allowed=False,
                )
                raise StrategyHandoffLoadError(error, fallback=fallback)
            source_info = stored_handoff.get("source") if isinstance(stored_handoff.get("source"), dict) else {}
            title = str(source_info.get("title") or "").strip()
            if not title:
                preview_source = preview.get("source") if isinstance(preview.get("source"), dict) else {}
                title = str(preview_source.get("title") or "").strip()
            try:
                snapshot = await self.manager.attach_handoff_session(
                    target,
                    cwd=str(self.scope.workspace_dir),
                    session_id=stored_sid,
                    handoff=stored_handoff,
                    label=_handoff_label(title),
                    title=title,
                )
            except StrategyHandoffLoadError as exc:
                fallback = _handoff_fallback(str(exc), source_thread_id=source_thread_id)
                self.store.upsert(
                    handoff_key,
                    {
                        "status": "imported",
                        "target_name": target,
                        "session_id": stored_sid,
                        "handoff": stored_handoff,
                        "error": str(exc),
                        "fallback": fallback,
                    },
                )
                raise StrategyHandoffLoadError(str(exc), fallback=fallback) from exc
            rec = self.manager._sessions.get(target)
            if rec is None:
                error = "Strategy handoff re-attach did not produce a session record."
                fallback = _handoff_fallback(error, source_thread_id=source_thread_id)
                raise StrategyHandoffLoadError(error, fallback=fallback)
        else:
            if not rec.loaded:
                try:
                    await self.manager._ensure_loaded(rec)
                except StrategyHandoffLoadError as exc:
                    fallback = _handoff_fallback(str(exc), source_thread_id=source_thread_id)
                    self.store.upsert(
                        handoff_key,
                        {
                            "status": "imported",
                            "target_name": target,
                            "session_id": rec.session_id,
                            "handoff": dict(rec.handoff or existing.get("handoff") or {}),
                            "error": str(exc),
                            "fallback": fallback,
                        },
                    )
                    raise StrategyHandoffLoadError(str(exc), fallback=fallback) from exc
            await self.manager._save_persisted_async()
            snapshot = self.manager._snapshot_for(rec)
        handoff = dict(rec.handoff or {})
        updated = self.store.upsert(
            handoff_key,
            {
                "status": "imported",
                "target_name": target,
                "session_id": rec.session_id,
                "native_session_id": str(
                    handoff.get("native_session_id") or existing.get("native_session_id") or rec.session_id
                ),
                "handoff": handoff,
                "responding_client": str(handoff.get("responding_client") or ""),
                "responding_model": str(handoff.get("responding_model") or ""),
                "error": "",
                "fallback": {},
            },
        )
        return {
            "ok": True,
            "deduped": True,
            "handoff_key": handoff_key,
            "target_name": target,
            "session_id": rec.session_id,
            "preview": preview,
            "handoff": handoff,
            "snapshot": snapshot,
            "record": updated,
        }

    async def _saved_conversations_for_handoff(self) -> list[dict[str, Any]]:
        saved: list[dict[str, Any]] = []
        errors: list[str] = []
        unscoped = getattr(self.manager, "list_saved_conversations_unscoped", None)
        if callable(unscoped):
            try:
                saved.extend(await unscoped())
            except Exception as exc:
                errors.append(str(exc) or type(exc).__name__)
        try:
            saved.extend(await self.manager.list_saved_conversations_for_cwd(str(self.scope.workspace_dir)))
        except Exception as exc:
            errors.append(str(exc) or type(exc).__name__)
        if not saved and errors:
            raise RuntimeError("; ".join(errors))
        return saved

    async def confirm(
        self,
        preview: dict[str, Any],
        *,
        source_thread: dict[str, Any],
        target_name: str = "",
        native_session_id: str = "",
    ) -> dict[str, Any]:
        """Attach (or idempotently re-attach) the confirmed one-time handoff."""
        if not isinstance(preview, dict) or preview.get("confirmation_required") is not True:
            raise ValueError("A confirmed pre-confirmation preview is required for handoff")
        thread = _validate_source_thread(source_thread)
        source = preview.get("source") if isinstance(preview.get("source"), dict) else {}
        source_host = str(source.get("host") or "")
        source_app = str(source.get("app") or "")
        source_thread_id = str(thread.get("thread_id") or "")
        expected_key = handoff_key_for(
            source_host=source_host,
            source_app=source_app,
            source_thread_id=source_thread_id,
        )
        handoff_key = str(preview.get("handoff_key") or "")
        if handoff_key != expected_key:
            raise StrategyHandoffConflictError("Preview handoff key does not match the source thread")
        if str(source.get("thread_id") or "") != source_thread_id:
            raise StrategyHandoffConflictError("Preview source thread does not match the source thread")

        existing = self.store.get(handoff_key)
        if existing is not None and existing.get("status") == "imported":
            return await self._confirm_existing_imported(
                preview,
                existing,
                handoff_key=handoff_key,
                thread=thread,
                source_thread_id=source_thread_id,
            )

        destination = preview.get("destination") if isinstance(preview.get("destination"), dict) else {}
        target = str(target_name or destination.get("target_name") or "").strip() or f"strategy-{handoff_key[-8:]}:agy"
        if not _TARGET_NAME_RE.fullmatch(target):
            raise ValueError(f"Invalid strategy handoff target name: {target}")
        self._assert_target_available_for_handoff(target, handoff_key)

        clean_native_sid = str(native_session_id or "").strip()
        if not clean_native_sid:
            error = "A native CLI session id from the Antigravity App/CLI transfer is required."
            fallback = _handoff_fallback(
                error,
                status="unsupported",
                source_thread_id=source_thread_id,
                message=(
                    "Amaryl does not import Antigravity App threads programmatically. "
                    "Perform the native transfer first and supply the resulting native CLI session id; "
                    "the source thread remains unchanged and no blank replacement chat was created."
                ),
            )
            raise StrategyHandoffLoadError(error, fallback=fallback)

        if not SESSION_ID_RE.fullmatch(clean_native_sid):
            error = f"Invalid native CLI session id: {clean_native_sid}"
            fallback = _handoff_fallback(error, source_thread_id=source_thread_id)
            self._record_failed_handoff(
                handoff_key,
                preview=preview,
                target=target,
                native_session_id=clean_native_sid,
                handoff={"handoff_key": handoff_key, "source": dict(source)},
                error=error,
                fallback=fallback,
            )
            raise StrategyHandoffLoadError(error, fallback=fallback)

        try:
            saved = await self._saved_conversations_for_handoff()
        except Exception as exc:
            error = f"Could not list saved native CLI sessions in the isolated strategy scope: {exc}"
            fallback = _handoff_fallback(error, source_thread_id=source_thread_id)
            self._record_failed_handoff(
                handoff_key,
                preview=preview,
                target=target,
                native_session_id=clean_native_sid,
                handoff={"handoff_key": handoff_key, "source": dict(source)},
                error=error,
                fallback=fallback,
            )
            raise StrategyHandoffLoadError(error, fallback=fallback) from exc
        saved_ids = {str(row.get("sessionId") or "") for row in saved}
        if clean_native_sid not in saved_ids:
            error = (
                f"Native CLI session {clean_native_sid} was not found in the isolated strategy scope. "
                "Perform the native App/CLI transfer first; no blank replacement chat was created."
            )
            fallback = _handoff_fallback(error, source_thread_id=source_thread_id)
            self._record_failed_handoff(
                handoff_key,
                preview=preview,
                target=target,
                native_session_id=clean_native_sid,
                handoff={"handoff_key": handoff_key, "source": dict(source)},
                error=error,
                fallback=fallback,
            )
            raise StrategyHandoffLoadError(error, fallback=fallback)

        title = str(thread.get("title") or "").strip()
        handoff = {
            "handoff_key": handoff_key,
            "imported": True,
            "destination_label": IMPORTED_DESTINATION_LABEL,
            "source": dict(source),
            "destination": {
                "harness": str(destination.get("harness") or DESTINATION_HARNESS),
                "scope": DESTINATION_SCOPE,
                "label": IMPORTED_DESTINATION_LABEL,
            },
            "history": preview.get("history") if isinstance(preview.get("history"), dict) else {},
            "no_sync_notice": NO_SYNC_NOTICE,
            "source_kept_intact": True,
            "fail_closed": True,
            "native_session_id": clean_native_sid,
            "programmatic_import": False,
            "native_transfer_required": True,
            "responding_client": "",
            "responding_model": "",
            "turns": 0,
            "imported_at": stamp_now(),
        }
        self.store.upsert(
            handoff_key,
            {
                "status": "pending",
                "target_name": target,
                "session_id": clean_native_sid,
                "native_session_id": clean_native_sid,
                "handoff": handoff,
                "responding_client": str(handoff.get("responding_client") or ""),
                "responding_model": str(handoff.get("responding_model") or ""),
                "error": "",
                "fallback": {},
            },
        )
        try:
            snapshot = await self.manager.attach_handoff_session(
                target,
                cwd=str(self.scope.workspace_dir),
                session_id=clean_native_sid,
                handoff=handoff,
                label=_handoff_label(title),
                title=title,
            )
        except StrategyHandoffLoadError as exc:
            fallback = _handoff_fallback(str(exc), source_thread_id=source_thread_id)
            self.store.upsert(
                handoff_key,
                {
                    "status": "failed",
                    "target_name": target,
                    "session_id": clean_native_sid,
                    "native_session_id": clean_native_sid,
                    "error": str(exc),
                    "fallback": fallback,
                    "handoff": handoff,
                },
            )
            raise StrategyHandoffLoadError(str(exc), fallback=fallback) from exc

        saved_handoff = dict(snapshot.get("handoff") or handoff)
        updated = self.store.upsert(
            handoff_key,
            {
                "status": "imported",
                "target_name": target,
                "session_id": snapshot.get("session_id") or clean_native_sid,
                "native_session_id": clean_native_sid,
                "handoff": saved_handoff,
                "responding_client": str(saved_handoff.get("responding_client") or ""),
                "responding_model": str(saved_handoff.get("responding_model") or ""),
                "error": "",
                "fallback": {},
            },
        )
        return {
            "ok": True,
            "deduped": False,
            "handoff_key": handoff_key,
            "target_name": target,
            "session_id": snapshot.get("session_id") or "",
            "preview": preview,
            "handoff": dict(snapshot.get("handoff") or handoff),
            "snapshot": snapshot,
            "record": updated,
        }

    async def send_turn(
        self,
        handoff_key: str,
        text: str,
        *,
        idempotency_key: str = "",
    ) -> dict[str, Any]:
        record = self.store.get(handoff_key)
        if record is None or record.get("status") != "imported":
            raise StrategyHandoffLoadError(f"No imported strategy handoff for key: {handoff_key}")
        target = str(record.get("target_name") or "")
        res = await self.manager.send_prompt(
            target,
            text,
            source="strategy",
            idempotency_key=idempotency_key,
        )
        rec = self.manager._sessions.get(target)
        if rec is not None:
            snapshot = self.manager._snapshot_for(rec)
            self._persist_live_snapshot(handoff_key, record, rec, snapshot)
        return res

    def snapshot(
        self,
        handoff_key: str,
        *,
        limit: int | None = DEFAULT_SNAPSHOT_TAIL_MESSAGES,
        before: int | None = None,
    ) -> dict[str, Any]:
        record = self.store.get(handoff_key)
        if record is None:
            raise KeyError(f"Unknown strategy handoff: {handoff_key}")
        target = str(record.get("target_name") or "")
        rec = self.manager._sessions.get(target)
        if rec is None:
            return {}
        return self.manager._snapshot_for(rec, limit=limit, before=before)

    def _snapshot_lock(self, handoff_key: str) -> asyncio.Lock:
        locks = getattr(self, "_snapshot_locks", None)
        if not isinstance(locks, dict):
            locks = {}
            self._snapshot_locks = locks
        lock_key = (id(asyncio.get_running_loop()), handoff_key)
        lock = locks.get(lock_key)
        if lock is None:
            lock = asyncio.Lock()
            locks[lock_key] = lock
        return lock

    def _source_thread_id(self, record: Mapping[str, Any], handoff: Mapping[str, Any]) -> str:
        preview = record.get("preview") if isinstance(record.get("preview"), Mapping) else {}
        preview_source = preview.get("source") if isinstance(preview.get("source"), Mapping) else {}
        source = handoff.get("source") if isinstance(handoff.get("source"), Mapping) else {}
        return str(source.get("thread_id") or preview_source.get("thread_id") or "").strip()

    def _persist_live_snapshot(
        self,
        handoff_key: str,
        record: Mapping[str, Any],
        rec: Any,
        snapshot: dict[str, Any],
    ) -> None:
        # ADR 0002: only minimal reattachment metadata is persisted here. Message history is
        # always served live from the native ACP session, never from a registry snapshot.
        handoff = dict(rec.handoff or record.get("handoff") or {})
        self.store.upsert(
            handoff_key,
            {
                "status": "imported",
                "target_name": rec.target_name,
                "session_id": rec.session_id,
                "native_session_id": str(
                    handoff.get("native_session_id")
                    or record.get("native_session_id")
                    or rec.session_id
                ),
                "handoff": handoff,
                "responding_client": str(handoff.get("responding_client") or ""),
                "responding_model": str(handoff.get("responding_model") or ""),
                "error": "",
                "fallback": {},
            },
        )

    async def ensure_snapshot(
        self,
        handoff_key: str,
        *,
        limit: int | None = DEFAULT_SNAPSHOT_TAIL_MESSAGES,
        before: int | None = None,
    ) -> dict[str, Any]:
        """Return a live snapshot, re-attaching an imported handoff after restart."""
        key = str(handoff_key or "").strip()
        lock = self._snapshot_lock(key)
        async with lock:
            record = self.store.get(key)
            if record is None:
                raise KeyError(f"Unknown strategy handoff: {key}")
            target = str(record.get("target_name") or "").strip()
            preview = record.get("preview") if isinstance(record.get("preview"), Mapping) else {}
            preview_source = preview.get("source") if isinstance(preview.get("source"), Mapping) else {}
            rec = self.manager._sessions.get(target) if target else None
            if rec is not None:
                if rec.handoff and not rec.loaded and record.get("status") == "imported":
                    try:
                        await self.manager._ensure_loaded(rec)
                    except StrategyHandoffLoadError as exc:
                        source_thread_id = self._source_thread_id(record, rec.handoff)
                        fallback = _handoff_fallback(str(exc), source_thread_id=source_thread_id)
                        self.store.upsert(
                            key,
                            {
                                "status": "imported",
                                "target_name": target,
                                "session_id": rec.session_id,
                                "handoff": dict(rec.handoff or {}),
                                "error": str(exc),
                                "fallback": fallback,
                            },
                        )
                        raise StrategyHandoffLoadError(str(exc), fallback=fallback) from exc
                snapshot = self.manager._snapshot_for(rec, limit=limit, before=before)
                if record.get("status") == "imported":
                    self._persist_live_snapshot(key, record, rec, snapshot)
                return snapshot
            if record.get("status") != "imported":
                return {}
            stored_handoff = self._handoff_for_reattach(target, key, record)
            source_thread_id = self._source_thread_id(record, stored_handoff)
            if not target or not _TARGET_NAME_RE.fullmatch(target):
                error = "Stored strategy handoff has an invalid target name."
                fallback = _handoff_fallback(error, source_thread_id=source_thread_id)
                self.store.upsert(
                    key,
                    {
                        "status": "imported",
                        "target_name": target,
                        "session_id": str(record.get("session_id") or ""),
                        "handoff": stored_handoff,
                        "error": error,
                        "fallback": fallback,
                    },
                )
                raise StrategyHandoffLoadError(error, fallback=fallback)
            stored_sid = str(record.get("session_id") or record.get("native_session_id") or "").strip()
            if not stored_sid:
                persisted = self.manager._load_persisted().get(target)
                if isinstance(persisted, dict):
                    stored_sid = str(persisted.get("session_id") or "").strip()
            if not stored_sid:
                stored_sid = str(stored_handoff.get("native_session_id") or "").strip()
            if not stored_sid or not stored_handoff:
                error = "Stored strategy handoff has no saved native CLI session to re-attach."
                fallback = _handoff_fallback(error, source_thread_id=source_thread_id)
                self.store.upsert(
                    key,
                    {
                        "status": "imported",
                        "target_name": target,
                        "session_id": stored_sid,
                        "handoff": stored_handoff,
                        "error": error,
                        "fallback": fallback,
                    },
                )
                raise StrategyHandoffLoadError(error, fallback=fallback)
            handoff_source = stored_handoff.get("source") if isinstance(stored_handoff.get("source"), Mapping) else {}
            title = str(handoff_source.get("title") or preview_source.get("title") or "").strip()
            try:
                await self.manager.attach_handoff_session(
                    target,
                    cwd=str(self.scope.workspace_dir),
                    session_id=stored_sid,
                    handoff=stored_handoff,
                    label=_handoff_label(title),
                    title=title,
                    limit=limit,
                    before=before,
                )
            except StrategyHandoffLoadError as exc:
                fallback = _handoff_fallback(str(exc), source_thread_id=source_thread_id)
                self.store.upsert(
                    key,
                    {
                        "status": "imported",
                        "target_name": target,
                        "session_id": stored_sid,
                        "native_session_id": str(
                            record.get("native_session_id")
                            or stored_handoff.get("native_session_id")
                            or stored_sid
                        ),
                        "handoff": stored_handoff,
                        "error": str(exc),
                        "fallback": fallback,
                    },
                )
                raise StrategyHandoffLoadError(str(exc), fallback=fallback) from exc
            rec = self.manager._sessions.get(target)
            if rec is None:
                error = "Strategy handoff re-attach did not produce a session record."
                fallback = _handoff_fallback(error, source_thread_id=source_thread_id)
                self.store.upsert(
                    key,
                    {
                        "status": "imported",
                        "target_name": target,
                        "session_id": stored_sid,
                        "handoff": stored_handoff,
                        "error": error,
                        "fallback": fallback,
                    },
                )
                raise StrategyHandoffLoadError(error, fallback=fallback)
            snapshot = self.manager._snapshot_for(rec, limit=limit, before=before)
            handoff = dict(rec.handoff or stored_handoff)
            self.store.upsert(
                key,
                {
                    "status": "imported",
                    "target_name": target,
                    "session_id": rec.session_id,
                    "native_session_id": str(
                        handoff.get("native_session_id")
                        or record.get("native_session_id")
                        or rec.session_id
                    ),
                    "handoff": handoff,
                    "responding_client": str(handoff.get("responding_client") or ""),
                    "responding_model": str(handoff.get("responding_model") or ""),
                    "error": "",
                    "fallback": {},
                },
            )
            return snapshot
