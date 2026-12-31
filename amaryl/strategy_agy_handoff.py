"""Isolated Strategy ACP scope and one-time Antigravity App -> CLI -> ACP handoff.

A Strategy session must never share configuration, state, accounts, chair maps or
turns with the live Execution ACP daemon. This module builds an isolated scope
(dedicated config, state, home and workspace directories and a single private ACP
account), transfers one disposable Antigravity App thread through the official
one-time CLI import into that scope, and fails closed when the saved session is
missing instead of silently creating a blank replacement chat.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

from .agy_acp import (
    AgyAcpManager,
    StrategyHandoffConflictError,
    StrategyHandoffLoadError,
    StrategyIsolationError,
    _atomic_write_json_0600,
    agy_chair_map_path,
)
from .backend import stamp_now
from .config import AgyAccountConfig, BoardConfig

HANDOFF_KEY_PREFIX = "agh1_"
HANDOFF_REGISTRY_VERSION = 1
STRATEGY_ACCOUNT_ID = "strategy"
STRATEGY_APP_DATA_DIR = "antigravity-cli"
DESTINATION_HARNESS = "agy-acp"
DESTINATION_SCOPE = "isolated-strategy"
IMPORTED_DESTINATION_LABEL = "Imported"
NO_SYNC_NOTICE = (
    "This imported strategy session is a one-time copy. New turns stay in this "
    "isolated strategy scope and never sync back to the source Antigravity App thread."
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

    @property
    def cli_imports_dir(self) -> Path:
        return self.cli_app_data_dir / "strategy-imports"

    def ensure(self) -> "StrategyScopePaths":
        for directory in (
            self.root,
            self.config_dir,
            self.state_dir,
            self.home_dir,
            self.run_dir,
            self.workspace_dir,
            self.cli_imports_dir,
        ):
            directory.mkdir(parents=True, exist_ok=True)
            try:
                directory.chmod(0o700)
            except OSError:
                pass
        return self


def strategy_scope_paths(root: str | Path) -> StrategyScopePaths:
    base = Path(root).expanduser().resolve()
    state_dir = base / "state"
    home_dir = base / "home"
    return StrategyScopePaths(
        root=base,
        config_dir=base / "config",
        state_dir=state_dir,
        home_dir=home_dir,
        run_dir=base / "run",
        workspace_dir=base / "workspace",
        app_data_dir_name=STRATEGY_APP_DATA_DIR,
        sessions_file=state_dir / "agy-sessions.json",
        queue_db=state_dir / "acp-queue.sqlite",
        telemetry_file=state_dir / "agy-turn-telemetry.jsonl",
        control_socket=base / "run" / "agy-acp.sock",
        chair_map_file=state_dir / "agy-chair-map.json",
        handoff_registry_file=state_dir / "strategy-handoffs.json",
    )


def isolated_strategy_config(
    cfg: BoardConfig,
    *,
    scope_root: str | Path | None = None,
) -> BoardConfig:
    """Clone ``cfg`` into an isolated Strategy ACP scope.

    Refuses any scope path that collides with an Execution path, and forces
    embedded mode with sandbox on, skip-permissions off, no settings file and a
    single private account whose app-data-dir lives under the isolated HOME.
    """
    root = Path(scope_root).expanduser() if scope_root is not None else (cfg.state_dir / "strategy-agy")
    paths = strategy_scope_paths(root).ensure()
    execution_paths = {
        "sessions_file": Path(cfg.resolved_agy_sessions_file).expanduser().resolve(),
        "queue_db": Path(cfg.resolved_agy_queue_db).expanduser().resolve(),
        "telemetry_file": Path(cfg.resolved_agy_turn_telemetry_file).expanduser().resolve(),
        "control_socket": Path(cfg.resolved_agy_control_socket).expanduser().resolve(),
        "chair_map_file": Path(agy_chair_map_path(cfg)).expanduser().resolve(),
    }
    isolated_paths = {
        "sessions_file": paths.sessions_file,
        "queue_db": paths.queue_db,
        "telemetry_file": paths.telemetry_file,
        "control_socket": paths.control_socket,
        "chair_map_file": paths.chair_map_file,
    }
    for name, isolated in isolated_paths.items():
        if isolated.resolve() == execution_paths[name]:
            raise StrategyIsolationError(
                f"Strategy scope {name} collides with the Execution ACP path: {isolated}"
            )
    accounts = {
        STRATEGY_ACCOUNT_ID: AgyAccountConfig(
            id=STRATEGY_ACCOUNT_ID,
            label="Strategy (isolated)",
            app_data_dir=paths.app_data_dir_name,
        )
    }
    return replace(
        cfg,
        demo=False,
        state_dir=paths.state_dir,
        credential_file=paths.config_dir / "board-token",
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


def _history_coverage(messages: list[Any]) -> dict[str, Any]:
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
    coverage = _history_coverage(messages)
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
    }


def _cli_session_id_for(handoff_key: str) -> str:
    suffix = handoff_key[len(HANDOFF_KEY_PREFIX):] if handoff_key.startswith(HANDOFF_KEY_PREFIX) else handoff_key
    return f"agy-import-{suffix}"


def cli_import_path(scope: StrategyScopePaths, handoff_key: str) -> Path:
    return scope.cli_imports_dir / f"{handoff_key}.json"


def import_source_thread_to_cli(
    scope: StrategyScopePaths,
    source_thread: dict[str, Any],
    *,
    handoff_key: str,
    source_host: str,
    source_app: str,
) -> dict[str, Any]:
    """One-time App -> CLI import into the isolated CLI app-data-dir.

    Writes the synthetic CLI-importable thread record used by the isolated ACP
    server. Retries with the same handoff key are idempotent and never duplicate
    or rewrite the imported record; the source App thread is never modified.
    """
    thread = _validate_source_thread(source_thread)
    thread_id = str(thread.get("thread_id") or "").strip()
    expected = handoff_key_for(
        source_host=source_host,
        source_app=source_app,
        source_thread_id=thread_id,
    )
    if handoff_key != expected:
        raise StrategyHandoffConflictError("Handoff key does not match the source thread identity")
    scope.ensure()
    path = cli_import_path(scope, handoff_key)
    cli_session_id = _cli_session_id_for(handoff_key)
    payload = {
        "version": 1,
        "handoff_key": handoff_key,
        "cli_session_id": cli_session_id,
        "source": {
            "host": str(source_host).strip(),
            "app": str(source_app).strip(),
            "thread_id": thread_id,
            "title": str(thread.get("title") or "").strip(),
        },
        "title": str(thread.get("title") or "").strip(),
        "messages": [
            {"role": str(m.get("role") or "").strip().lower(), "text": str(m.get("text") or "")}
            for m in thread.get("messages") or []
            if isinstance(m, dict)
            and str(m.get("role") or "").strip().lower() in _SUPPORTED_HISTORY_ROLES
            and str(m.get("text") or "").strip()
        ],
        "imported_at": stamp_now(),
    }
    if path.exists():
        try:
            existing = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise StrategyHandoffConflictError(f"Unreadable CLI import record: {path}") from exc
        if (
            not isinstance(existing, dict)
            or existing.get("handoff_key") != handoff_key
            or str((existing.get("source") or {}).get("thread_id") or "") != thread_id
        ):
            raise StrategyHandoffConflictError(
                f"CLI import path already holds a different handoff: {path}"
            )
        return {
            "path": path,
            "cli_session_id": str(existing.get("cli_session_id") or cli_session_id),
            "created": False,
        }
    _atomic_write_json_0600(path, payload)
    return {"path": path, "cli_session_id": cli_session_id, "created": True}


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

    def upsert(self, handoff_key: str, record: dict[str, Any]) -> dict[str, Any]:
        data = self._read()
        existing = data["handoffs"].get(handoff_key)
        merged = dict(existing) if isinstance(existing, dict) else {}
        merged.update(record)
        merged["handoff_key"] = handoff_key
        merged["updated_at"] = stamp_now()
        data["handoffs"][handoff_key] = merged
        self._write(data)
        return dict(merged)


class StrategyAgyHandoff:
    """Owns one isolated Strategy ACP scope and its one-time handoff registry."""

    def __init__(
        self,
        cfg: BoardConfig,
        *,
        scope_root: str | Path | None = None,
        command: list[str] | None = None,
    ) -> None:
        root = scope_root if scope_root is not None else (cfg.state_dir / "strategy-agy")
        self.scope = strategy_scope_paths(root).ensure()
        self.cfg = isolated_strategy_config(cfg, scope_root=self.scope.root)
        self.manager = AgyAcpManager(
            self.cfg,
            command=command,
            enable_control_socket=False,
            strategy_scope=True,
            strategy_home=self.scope.home_dir,
        )
        self.store = StrategyHandoffStore(self.scope.handoff_registry_file)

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

    async def confirm(
        self,
        preview: dict[str, Any],
        *,
        source_thread: dict[str, Any],
        target_name: str = "",
    ) -> dict[str, Any]:
        """Perform (or idempotently re-attach) the confirmed one-time handoff."""
        if not isinstance(preview, dict) or preview.get("confirmation_required") is not True:
            raise ValueError("A confirmed pre-confirmation preview is required for handoff")
        thread = _validate_source_thread(source_thread)
        source = preview.get("source") if isinstance(preview.get("source"), dict) else {}
        source_host = str(source.get("host") or "")
        source_app = str(source.get("app") or "")
        expected_key = handoff_key_for(
            source_host=source_host,
            source_app=source_app,
            source_thread_id=str(thread.get("thread_id") or ""),
        )
        handoff_key = str(preview.get("handoff_key") or "")
        if handoff_key != expected_key:
            raise StrategyHandoffConflictError("Preview handoff key does not match the source thread")
        if str(source.get("thread_id") or "") != str(thread.get("thread_id") or ""):
            raise StrategyHandoffConflictError("Preview source thread does not match the source thread")

        existing = self.store.get(handoff_key)
        if existing is not None and existing.get("status") == "imported":
            target = str(existing.get("target_name") or "")
            rec = self.manager._sessions.get(target) if target else None
            if rec is not None:
                if not rec.loaded:
                    await self.manager._ensure_loaded(rec)
                await self.manager._save_persisted_async()
                snapshot = self.manager._snapshot_for(rec)
                updated = self.store.upsert(
                    handoff_key,
                    {
                        "status": "imported",
                        "target_name": target,
                        "session_id": rec.session_id,
                        "handoff": dict(rec.handoff or {}),
                        "snapshot": snapshot,
                    },
                )
                return {
                    "ok": True,
                    "deduped": True,
                    "handoff_key": handoff_key,
                    "target_name": target,
                    "session_id": rec.session_id,
                    "preview": preview,
                    "handoff": dict(rec.handoff or {}),
                    "snapshot": snapshot,
                    "record": updated,
                }

        destination = preview.get("destination") if isinstance(preview.get("destination"), dict) else {}
        target = str(target_name or destination.get("target_name") or "").strip() or f"strategy-{handoff_key[-8:]}:agy"
        if not _TARGET_NAME_RE.fullmatch(target):
            raise ValueError(f"Invalid strategy handoff target name: {target}")
        title = str(thread.get("title") or "").strip()
        imported = import_source_thread_to_cli(
            self.scope,
            thread,
            handoff_key=handoff_key,
            source_host=source_host,
            source_app=source_app,
        )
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
                "session_id": imported["cli_session_id"],
                "preview": preview,
                "handoff": handoff,
                "cli_import_path": str(imported["path"]),
                "cli_import_created": bool(imported["created"]),
            },
        )
        try:
            snapshot = await self.manager.attach_handoff_session(
                target,
                cwd=str(self.scope.workspace_dir),
                session_id=imported["cli_session_id"],
                handoff=handoff,
                label=f"{IMPORTED_DESTINATION_LABEL} · {title}" if title else IMPORTED_DESTINATION_LABEL,
                title=title,
            )
        except StrategyHandoffLoadError as exc:
            fallback = {
                "status": "failed",
                "error": str(exc),
                "blank_session_created": False,
                "source_kept_intact": True,
                "source_thread_id": str(thread.get("thread_id") or ""),
                "retry_allowed": True,
                "message": (
                    "The one-time CLI import could not be loaded in the isolated strategy scope. "
                    "The source thread remains unchanged and no blank replacement chat was created."
                ),
            }
            self.store.upsert(
                handoff_key,
                {
                    "status": "failed",
                    "target_name": target,
                    "session_id": imported["cli_session_id"],
                    "error": str(exc),
                    "fallback": fallback,
                    "preview": preview,
                    "handoff": handoff,
                    "cli_import_path": str(imported["path"]),
                },
            )
            raise StrategyHandoffLoadError(str(exc), fallback=fallback) from exc

        updated = self.store.upsert(
            handoff_key,
            {
                "status": "imported",
                "target_name": target,
                "session_id": snapshot.get("session_id") or imported["cli_session_id"],
                "preview": preview,
                "handoff": dict(snapshot.get("handoff") or handoff),
                "cli_import_path": str(imported["path"]),
                "snapshot": snapshot,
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
        if rec is not None and rec.handoff:
            self.store.upsert(
                handoff_key,
                {
                    "handoff": dict(rec.handoff),
                    "session_id": rec.session_id,
                },
            )
        return res

    def snapshot(self, handoff_key: str) -> dict[str, Any]:
        record = self.store.get(handoff_key)
        if record is None:
            raise KeyError(f"Unknown strategy handoff: {handoff_key}")
        target = str(record.get("target_name") or "")
        rec = self.manager._sessions.get(target)
        if rec is None:
            return {}
        return self.manager._snapshot_for(rec)
