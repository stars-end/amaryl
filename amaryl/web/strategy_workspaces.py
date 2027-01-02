"""Declarative multi-window workspace config: validation, live reload, last-good fallback, undo.

Reads the [workspaces.*], [groups.*], [participants.*] and [targets.*] tables
from the active config.toml. The running server keeps the last valid snapshot
when a save is malformed or introduces duplicate identifiers, returning
actionable placeholders instead of crashing. A valid save is picked up on the
next request (no restart; well inside the 5s target).

Participant/target `kind` is authoritative and persisted here/config.py only:
workspace UI composition never derives or overrides it.
"""

from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import os
import re
import secrets
import socket
import subprocess
import tempfile
import threading
import time
import tomllib
import urllib.request
from contextlib import nullcontext
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping

from ..config import (
    BoardConfig,
    GroupConfig,
    ParticipantConfig,
    TargetConfig,
    WorkspaceConfig,
    WorkspacePanelConfig,
    _parse_workspace_config,
    resolve_strategy_agy_target,
    validate_agy_app_data_dir,
)
from ..backend import validate_bead_id
from .strategy import (
    OutcomeInboxStore,
    collect_accepted_outcomes,
    overlay_outcome_read_states,
)
from ..strategy_handles import (
    HANDOFF_KEY_PREFIX,
    HANDOFF_OMISSIONS,
    NO_SYNC_NOTICE,
    SESSION_HANDLE_PREFIX,
    StrategyHandleConflict,
    StrategyHandleError,
    StrategyHandleForbidden,
    StrategyHandleGone,
    StrategyHandleInvalid,
    StrategyHandleNotFound,
    StrategyHandleRegistry,
    StrategySessionService,
    is_strategy_handle,
    new_opaque_handle,
    normalize_strategy_key,
    redact_strategy_text,
)

RELOAD_TARGET_SECONDS = 5.0
MAX_HISTORY = 20

BUILTIN_WORKSPACES: dict[str, dict[str, Any]] = {
    "execution": {
        "id": "execution",
        "title": "Execution",
        "kind": "execution",
        "shortcut": "",
        "order": 0,
        "groups": [],
        "panels": [
            {"id": "sessions", "kind": "sessions", "title": "Sessions", "target": "", "group": "", "order": 0}
        ],
    },
    "strategy": {
        "id": "strategy",
        "title": "Strategy",
        "kind": "strategy",
        "shortcut": "",
        "order": 1,
        "groups": [],
        "panels": [
            {
                "id": "strategy-overview",
                "kind": "strategy-overview",
                "title": "Overview",
                "target": "",
                "group": "",
                "order": 0,
            },
            {
                "id": "strategy-discussions",
                "kind": "strategy-discussions",
                "title": "Discussions",
                "target": "",
                "group": "",
                "order": 1,
            },
            {
                "id": "strategy-decisions",
                "kind": "strategy-decisions",
                "title": "Decisions",
                "target": "",
                "group": "",
                "order": 2,
            },
            {
                "id": "strategy-research",
                "kind": "strategy-research",
                "title": "Research",
                "target": "",
                "group": "",
                "order": 3,
            },
        ],
    },
}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _redacted_config_path(config_path: Path | None) -> str:
    """Never leak raw host filesystem paths through the workspace API."""
    if config_path is None:
        return ""
    return config_path.name or "config.toml"


def _redact_error_message(exc: Exception, config_path: Path | None) -> str:
    message = str(exc).strip() or exc.__class__.__name__
    if config_path is not None:
        message = message.replace(str(config_path), _redacted_config_path(config_path))
        parent = str(config_path.parent)
        if parent and parent not in {"/", "."}:
            message = message.replace(parent, ".")
    return message


def _workspace_dict(ws: Any) -> dict[str, Any]:
    return {
        "id": ws.id,
        "title": ws.title,
        "kind": ws.kind,
        "shortcut": ws.shortcut,
        "order": ws.order,
        "groups": list(ws.groups),
        "panels": [
            {
                "id": p.id,
                "kind": p.kind,
                "title": p.title,
                "target": p.target,
                "group": p.group,
                "order": p.order,
            }
            for p in ws.panels
        ],
    }


def _participant_dict(p: Any) -> dict[str, Any]:
    return {
        "id": p.id,
        "kind": p.kind,
        "display": p.display,
        "role": p.role,
        "lead": p.lead,
        "target": p.target,
        "workspace": p.workspace,
        "aliases": list(p.aliases),
    }


def _group_dict(g: Any) -> dict[str, Any]:
    return {"id": g.id, "title": g.title, "order": g.order, "panels": list(g.panels)}


def _canonical_revision(
    workspaces: dict[str, Any],
    groups: dict[str, Any],
    participants: dict[str, Any],
    targets: dict[str, Any],
) -> str:
    payload = {
        "workspaces": workspaces,
        "groups": groups,
        "participants": participants,
        "targets": targets,
    }
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:16]


def _snapshot_from_parts(
    workspaces: dict[str, dict[str, Any]],
    groups: dict[str, dict[str, Any]],
    participants: dict[str, dict[str, Any]],
    targets: dict[str, dict[str, Any]],
    *,
    source: str = "config",
    config_path: Path | None = None,
) -> dict[str, Any]:
    # Built-in execution/strategy workspaces stay addressable even when the config
    # does not declare them; configured entries override/extend them.
    merged_workspaces: dict[str, dict[str, Any]] = {
        key: json.loads(json.dumps(value)) for key, value in BUILTIN_WORKSPACES.items()
    }
    for key, ws in workspaces.items():
        existing = merged_workspaces.get(key)
        if existing and not ws.get("panels"):
            ws = {**ws, "panels": existing["panels"]}
        merged_workspaces[key] = ws
    # Panel.group creates/extends a group when the [groups.*] table did not name it.
    merged_groups: dict[str, dict[str, Any]] = {key: dict(value) for key, value in groups.items()}
    group_owner: dict[str, str] = {}
    for group_id, group in merged_groups.items():
        for panel_id in group.get("panels") or []:
            group_owner.setdefault(str(panel_id), str(group_id))
    for ws in merged_workspaces.values():
        for panel in ws.get("panels") or []:
            group_id = str(panel.get("group") or "").strip()
            if not group_id:
                continue
            panel_id = str(panel.get("id") or "")
            owner = group_owner.get(panel_id)
            if owner is not None and owner != group_id:
                # Single-group rule: a panel never gets merged into a second group.
                continue
            group = merged_groups.setdefault(
                group_id,
                {"id": group_id, "title": group_id.replace("-", " ").title(), "order": 0, "panels": []},
            )
            group_owner[panel_id] = group_id
            if panel_id not in group["panels"]:
                group["panels"].append(panel_id)
    for ws in merged_workspaces.values():
        ws["panels"] = sorted(ws.get("panels") or [], key=lambda p: (int(p.get("order", 0)), str(p.get("id", ""))))
    ordered_workspaces = dict(
        sorted(merged_workspaces.items(), key=lambda item: (int(item[1].get("order", 0)), item[0]))
    )
    ordered_groups = dict(
        sorted(merged_groups.items(), key=lambda item: (int(item[1].get("order", 0)), item[0]))
    )
    ordered_participants = dict(sorted(participants.items()))
    ordered_targets = dict(sorted(targets.items()))
    revision = _canonical_revision(ordered_workspaces, ordered_groups, ordered_participants, ordered_targets)
    return {
        "ok": True,
        "source": source,
        "revision": revision,
        "observed_at": _now_iso(),
        "config_path": _redacted_config_path(config_path),
        "reload_target_seconds": RELOAD_TARGET_SECONDS,
        "stale": False,
        "errors": [],
        "placeholders": [],
        "workspaces": ordered_workspaces,
        "workspace_order": list(ordered_workspaces.keys()),
        "groups": ordered_groups,
        "participants": ordered_participants,
        "targets": ordered_targets,
    }


def snapshot_from_board(cfg: BoardConfig) -> dict[str, Any]:
    workspaces = {key: _workspace_dict(ws) for key, ws in (cfg.workspaces or {}).items()}
    groups = {key: _group_dict(g) for key, g in (cfg.groups or {}).items()}
    participants = {key: _participant_dict(p) for key, p in (cfg.participants or {}).items()}
    target_configs = getattr(cfg, "targets", None) or {}
    target_kinds = getattr(cfg, "target_kinds", None) or {}
    service_map = getattr(cfg, "target_service_json", None) or {}
    ssh_map = getattr(cfg, "target_ssh_host", None) or {}
    app_map = getattr(cfg, "target_app_data_dir", None) or {}
    target_names: list[str] = []
    if isinstance(target_kinds, dict):
        target_names.extend(str(key) for key in target_kinds)
    if isinstance(target_configs, dict):
        for key in target_configs:
            if str(key) not in target_names:
                target_names.append(str(key))
    targets: dict[str, dict[str, Any]] = {}
    for key in target_names:
        target = target_configs.get(key) if isinstance(target_configs, dict) else None
        if isinstance(target_kinds, dict) and key in target_kinds:
            kind = target_kinds[key]
        elif isinstance(target, dict):
            kind = target.get("kind") or "execution"
        else:
            kind = getattr(target, "kind", "") or "execution"
        entry: dict[str, Any] = {"kind": str(kind or "execution")}
        if isinstance(target, dict):
            service_json = target.get("service_json")
            ssh_host = target.get("ssh_host")
            app_data_dir = target.get("app_data_dir")
        elif target is not None:
            service_json = getattr(target, "service_json", None)
            ssh_host = getattr(target, "ssh_host", "")
            app_data_dir = getattr(target, "app_data_dir", "")
        else:
            service_json = None
            ssh_host = ""
            app_data_dir = ""
        if not service_json and isinstance(service_map, dict):
            service_json = service_map.get(key)
        if not ssh_host and isinstance(ssh_map, dict):
            ssh_host = ssh_map.get(key)
        if not app_data_dir and isinstance(app_map, dict):
            app_data_dir = app_map.get(key)
        if service_json:
            entry["service_json"] = str(service_json)
        if ssh_host:
            entry["ssh_host"] = str(ssh_host)
        if str(kind or "execution") == "strategy" or ssh_host:
            if app_data_dir:
                entry["app_data_dir"] = str(app_data_dir)
        targets[key] = entry
    return _snapshot_from_parts(
        workspaces, groups, participants, targets, source="config", config_path=cfg.config_path
    )


def _parse_raw_config(raw_bytes: bytes, config_path: Path | None) -> tuple[dict[str, Any], BoardConfig]:
    data = tomllib.loads(raw_bytes.decode("utf-8"))
    tmp = BoardConfig(config_path=config_path)
    _parse_workspace_config(
        tmp,
        data.get("workspaces") or {},
        data.get("groups") or {},
        data.get("participants") or {},
        data.get("targets") or {},
    )
    return snapshot_from_board(tmp) | {"config_path": _redacted_config_path(config_path)}, tmp


def _snapshot_order(value: Any, default: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        return default
    return value


def apply_snapshot_to_board(cfg: BoardConfig, snap: dict[str, Any]) -> None:
    """Apply a validated snapshot's participant/target/workspace records to the live cfg.

    This keeps authoritative kind lookups (fail-closed execution guards) on the same
    last-good snapshot as the workspace API after a live reload or undo. All four
    dicts swap together under the cfg workspace lock so guards never observe a mix.
    """
    workspaces: dict[str, WorkspaceConfig] = {}
    for key, raw in (snap.get("workspaces") or {}).items():
        if not isinstance(raw, dict):
            continue
        panels: list[WorkspacePanelConfig] = []
        for index, p in enumerate(raw.get("panels") or []):
            if not isinstance(p, dict):
                continue
            panels.append(
                WorkspacePanelConfig(
                    id=str(p.get("id") or ""),
                    kind=str(p.get("kind") or "sessions"),
                    title=str(p.get("title") or ""),
                    target=str(p.get("target") or ""),
                    group=str(p.get("group") or ""),
                    order=_snapshot_order(p.get("order"), index),
                )
            )
        workspaces[str(raw.get("id") or key)] = WorkspaceConfig(
            id=str(raw.get("id") or key),
            title=str(raw.get("title") or key),
            kind=str(raw.get("kind") or ""),
            shortcut=str(raw.get("shortcut") or ""),
            order=_snapshot_order(raw.get("order"), 0),
            panels=panels,
            groups=[str(g) for g in (raw.get("groups") or [])],
        )
    groups: dict[str, GroupConfig] = {}
    for key, raw in (snap.get("groups") or {}).items():
        if not isinstance(raw, dict):
            continue
        groups[str(raw.get("id") or key)] = GroupConfig(
            id=str(raw.get("id") or key),
            title=str(raw.get("title") or key),
            order=_snapshot_order(raw.get("order"), 0),
            panels=[str(p) for p in (raw.get("panels") or [])],
        )
    participants: dict[str, ParticipantConfig] = {}
    for key, raw in (snap.get("participants") or {}).items():
        if not isinstance(raw, dict):
            continue
        participants[str(raw.get("id") or key)] = ParticipantConfig(
            id=str(raw.get("id") or key),
            kind=str(raw.get("kind") or "execution"),
            display=str(raw.get("display") or ""),
            role=str(raw.get("role") or ""),
            lead=str(raw.get("lead") or ""),
            target=str(raw.get("target") or ""),
            workspace=str(raw.get("workspace") or ""),
            aliases=[str(a) for a in (raw.get("aliases") or [])],
        )
    target_kinds: dict[str, str] = {}
    targets: dict[str, TargetConfig] = {}
    target_service_json: dict[str, Path] = {}
    target_ssh_host: dict[str, str] = {}
    target_app_data_dir: dict[str, str] = {}
    for key, raw in (snap.get("targets") or {}).items():
        if not isinstance(raw, dict):
            continue
        tid = str(key)
        kind = str(raw.get("kind") or "execution")
        raw_service = raw.get("service_json")
        service_path: Path | None = None
        if isinstance(raw_service, str) and raw_service.strip():
            service_path = Path(raw_service.strip()).expanduser()
        raw_ssh = raw.get("ssh_host")
        ssh_host = str(raw_ssh).strip() if isinstance(raw_ssh, str) else ""
        raw_app = raw.get("app_data_dir")
        app_data_dir = ""
        if isinstance(raw_app, str) and raw_app.strip():
            app_data_dir = validate_agy_app_data_dir(
                raw_app, label=f"targets.{tid}.app_data_dir"
            )
            if kind != "strategy":
                raise ValueError(
                    f"targets.{tid}.app_data_dir: only kind='strategy' targets may use app_data_dir"
                )
        target_kinds[tid] = kind
        targets[tid] = TargetConfig(
            id=tid,
            kind=kind,
            service_json=service_path,
            ssh_host=ssh_host,
            app_data_dir=app_data_dir,
        )
        if service_path is not None:
            target_service_json[tid] = service_path
        if ssh_host:
            target_ssh_host[tid] = ssh_host
        if app_data_dir:
            target_app_data_dir[tid] = app_data_dir
    lock = getattr(cfg, "workspace_lock", None)
    with lock if lock is not None else nullcontext():
        cfg.workspaces = workspaces
        cfg.groups = groups
        cfg.participants = participants
        cfg.targets = targets
        cfg.target_kinds = target_kinds
        cfg.target_service_json = target_service_json
        cfg.target_ssh_host = target_ssh_host
        cfg.target_app_data_dir = target_app_data_dir
        # Clear any pinned transport before resolving so the snapshot is authoritative.
        cfg.strategy_agy_ssh_host = ""
        cfg.strategy_agy_app_data_dir = ""
        cfg.strategy_agy_transport_override = False
        resolved = resolve_strategy_agy_target(cfg)
        cfg.strategy_agy_ssh_host = resolved.ssh_host
        cfg.strategy_agy_app_data_dir = resolved.app_data_dir


def _placeholder_for_error(exc: Exception, config_path: Path | None) -> dict[str, Any]:
    return {
        "id": "workspace-config-invalid",
        "kind": "error",
        "title": "Workspace config needs attention",
        "message": _redact_error_message(exc, config_path),
        "path": _redacted_config_path(config_path) or "config.toml",
        "action": "Fix the TOML and save again; the last-good workspace layout stays active.",
    }


MANAGED_TABLES = ("workspaces", "groups", "participants", "targets")
_BARE_KEY_RE = re.compile(r"^[A-Za-z0-9_-]+$")


def _toml_str(value: Any) -> str:
    return json.dumps(str(value), ensure_ascii=False)


def _toml_key(key: str) -> str:
    text = str(key)
    if _BARE_KEY_RE.fullmatch(text):
        return text
    return _toml_str(text)


def _toml_list(values: list[str]) -> str:
    return "[" + ", ".join(_toml_str(value) for value in values) + "]"


def _read_quoted_key(text: str, start: int) -> tuple[str, int]:
    quote = text[start]
    index = start + 1
    out: list[str] = []
    while index < len(text):
        char = text[index]
        if quote == '"' and char == "\\" and index + 1 < len(text):
            out.append(text[index + 1])
            index += 2
            continue
        if char == quote:
            return "".join(out), index + 1
        out.append(char)
        index += 1
    return "".join(out), index


def _first_key_component(key_text: str) -> str:
    text = key_text.strip()
    if not text:
        return ""
    if text[0] in ('"', "'"):
        component, _ = _read_quoted_key(text, 0)
        return component
    for index, char in enumerate(text):
        if char in ".=" or char.isspace():
            return text[:index].strip()
    return text


def _bracket_delta(line: str) -> int:
    """Net []/{} depth change for one TOML line, ignoring strings and comments."""
    depth = 0
    index = 0
    quote = ""
    while index < len(line):
        char = line[index]
        if quote:
            if quote == '"' and char == "\\":
                index += 2
                continue
            if char == quote:
                quote = ""
            index += 1
            continue
        if char in ('"', "'"):
            quote = char
        elif char == "#":
            break
        elif char in "[{":
            depth += 1
        elif char in "]}":
            depth -= 1
        index += 1
    return depth


def _strip_managed_tables(raw_text: str) -> str:
    """Remove top-level [workspaces]/[groups]/[participants]/[targets] blocks.

    Line-based on purpose: undo must still be able to rewrite a config whose
    managed tables were just saved malformed, without touching unrelated tables
    or comments.
    """
    kept: list[str] = []
    in_managed = False
    seen_section = False
    value_depth = 0
    skip_value = False
    for line in raw_text.splitlines(keepends=True):
        stripped = line.strip()
        if value_depth > 0:
            value_depth = max(0, value_depth + _bracket_delta(line))
            if value_depth == 0:
                skip_value = False
            if not (in_managed or skip_value):
                kept.append(line)
            continue
        if stripped.startswith("["):
            body = stripped.lstrip("[").strip()
            header = body.split("]", 1)[0] if "]" in body else body
            in_managed = _first_key_component(header) in MANAGED_TABLES
            seen_section = True
            if not in_managed:
                kept.append(line)
            continue
        if not stripped or stripped.startswith("#"):
            if not in_managed:
                kept.append(line)
            continue
        if "=" in stripped:
            key_part, rhs = stripped.split("=", 1)
            skip_here = in_managed or (
                not seen_section and _first_key_component(key_part) in MANAGED_TABLES
            )
            if not skip_here:
                kept.append(line)
            depth = max(0, _bracket_delta(rhs))
            if depth > 0:
                value_depth = depth
                skip_value = skip_here
            continue
        if not in_managed:
            kept.append(line)
    return "".join(kept)


def _serialize_managed_tables(snapshot: dict[str, Any]) -> str:
    blocks: list[str] = []

    def add_table(path: list[str], fields: list[tuple[str, str]], *, array: bool = False) -> None:
        header = ".".join(_toml_key(part) for part in path)
        brackets = ("[[", "]]") if array else ("[", "]")
        lines = [f"{brackets[0]}{header}{brackets[1]}"]
        lines.extend(f"{key} = {value}" for key, value in fields)
        blocks.append("\n".join(lines))

    for ws_id, ws in (snapshot.get("workspaces") or {}).items():
        if not isinstance(ws, dict):
            continue
        if ws == BUILTIN_WORKSPACES.get(ws_id):
            continue
        fields: list[tuple[str, str]] = []
        if ws.get("title"):
            fields.append(("title", _toml_str(ws["title"])))
        if ws.get("kind"):
            fields.append(("kind", _toml_str(ws["kind"])))
        if ws.get("shortcut"):
            fields.append(("shortcut", _toml_str(ws["shortcut"])))
        fields.append(("order", str(int(ws.get("order") or 0))))
        groups_list = [str(group) for group in (ws.get("groups") or [])]
        if groups_list:
            fields.append(("groups", _toml_list(groups_list)))
        add_table(["workspaces", str(ws_id)], fields)
        for panel in ws.get("panels") or []:
            if not isinstance(panel, dict):
                continue
            panel_fields: list[tuple[str, str]] = [
                ("id", _toml_str(panel.get("id") or "")),
                ("kind", _toml_str(panel.get("kind") or "sessions")),
            ]
            if panel.get("title"):
                panel_fields.append(("title", _toml_str(panel["title"])))
            if panel.get("target"):
                panel_fields.append(("target", _toml_str(panel["target"])))
            if panel.get("group"):
                panel_fields.append(("group", _toml_str(panel["group"])))
            panel_fields.append(("order", str(int(panel.get("order") or 0))))
            add_table(["workspaces", str(ws_id), "panels"], panel_fields, array=True)

    for group_id, group in (snapshot.get("groups") or {}).items():
        if not isinstance(group, dict):
            continue
        group_fields: list[tuple[str, str]] = [
            ("title", _toml_str(group.get("title") or group_id)),
            ("order", str(int(group.get("order") or 0))),
        ]
        panels = [str(panel) for panel in (group.get("panels") or [])]
        if panels:
            group_fields.append(("panels", _toml_list(panels)))
        add_table(["groups", str(group_id)], group_fields)

    for participant_id, participant in (snapshot.get("participants") or {}).items():
        if not isinstance(participant, dict):
            continue
        participant_fields: list[tuple[str, str]] = [
            ("kind", _toml_str(participant.get("kind") or "execution")),
        ]
        for field_name in ("display", "role", "lead", "target", "workspace"):
            if participant.get(field_name):
                participant_fields.append((field_name, _toml_str(participant[field_name])))
        aliases = [str(alias) for alias in (participant.get("aliases") or [])]
        if aliases:
            participant_fields.append(("aliases", _toml_list(aliases)))
        add_table(["participants", str(participant_id)], participant_fields)

    for target_id, target in (snapshot.get("targets") or {}).items():
        if not isinstance(target, dict):
            continue
        target_fields: list[tuple[str, str]] = [
            ("kind", _toml_str(target.get("kind") or "execution")),
        ]
        if target.get("service_json"):
            target_fields.append(("service_json", _toml_str(target["service_json"])))
        if target.get("ssh_host"):
            target_fields.append(("ssh_host", _toml_str(target["ssh_host"])))
        if target.get("app_data_dir"):
            target_fields.append(("app_data_dir", _toml_str(target["app_data_dir"])))
        add_table(["targets", str(target_id)], target_fields)

    return "\n\n".join(blocks) + ("\n" if blocks else "")


class WorkspaceStore:
    """Last-good workspace snapshot with file-change live reload and undo."""

    def __init__(self, cfg: BoardConfig):
        self.cfg = cfg
        self.config_path = cfg.config_path
        self._raw_hash: str | None = None
        self._last_good: dict[str, Any] | None = None
        self._history: list[dict[str, Any]] = []
        self._last_reload_ms: float = 0.0
        self._last_reload_at: float | None = None
        self._last_errors: list[dict[str, Any]] = []
        self._last_placeholders: list[dict[str, Any]] = []
        self._seeded = False
        self._lock = threading.RLock()

    def _fallback_snapshot(self) -> dict[str, Any]:
        if self._last_good is not None:
            out = json.loads(json.dumps(self._last_good))
            out["ok"] = False
            out["stale"] = True
            out["source"] = "last_good"
        else:
            out = _snapshot_from_parts(
                {}, {}, {}, {}, source="builtin", config_path=self.config_path
            )
            out["ok"] = False
            out["stale"] = True
        out["errors"] = list(self._last_errors)
        out["placeholders"] = list(self._last_placeholders)
        out["observed_at"] = _now_iso()
        out["history_depth"] = len(self._history)
        return out

    def _decorate(self, snap: dict[str, Any]) -> dict[str, Any]:
        out = json.loads(json.dumps(snap))
        # service_json is a host-local credential-descriptor path and ssh_host is a
        # private remote host alias; keep both in the internal snapshot for reload/undo
        # persistence but never expose them via the API.
        for target in (out.get("targets") or {}).values():
            if isinstance(target, dict):
                target.pop("service_json", None)
                target.pop("ssh_host", None)
        out["observed_at"] = _now_iso()
        out["history_depth"] = len(self._history)
        out["last_reload_ms"] = round(self._last_reload_ms, 3)
        out["last_reload_at"] = (
            datetime.fromtimestamp(self._last_reload_at, timezone.utc)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
            if self._last_reload_at is not None
            else ""
        )
        out["reload_target_seconds"] = RELOAD_TARGET_SECONDS
        return out

    def _seed(self) -> None:
        if self._seeded:
            return
        self._seeded = True
        # Seed from the startup cfg so a malformed first file edit still falls back to
        # the startup participants/target_kinds instead of empty built-in workspaces.
        self._last_good = snapshot_from_board(self.cfg)

    def _reload_if_needed(self) -> None:
        path = self.config_path
        if path is None or not path.exists():
            if self._last_good is None:
                self._last_good = snapshot_from_board(self.cfg)
            return
        try:
            raw = path.read_bytes()
        except OSError as exc:
            # Clear the hash so the same bytes are retried once the transient error passes.
            self._raw_hash = None
            self._last_errors = [
                {
                    "code": "config_unreadable",
                    "message": _redact_error_message(exc, path),
                    "path": _redacted_config_path(path),
                }
            ]
            self._last_placeholders = [_placeholder_for_error(exc, path)]
            return
        raw_hash = hashlib.sha256(raw).hexdigest()
        if raw_hash == self._raw_hash:
            return
        started = time.perf_counter()
        try:
            parsed, parsed_cfg = _parse_raw_config(raw, path)
        except Exception as exc:  # invalid TOML or validation error: keep last-good
            self._raw_hash = raw_hash
            self._last_errors = [
                {
                    "code": "invalid_workspace_config",
                    "message": _redact_error_message(exc, path),
                    "path": _redacted_config_path(path),
                }
            ]
            self._last_placeholders = [_placeholder_for_error(exc, path)]
            self._last_reload_ms = (time.perf_counter() - started) * 1000.0
            self._last_reload_at = time.time()
            return
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        self._raw_hash = raw_hash
        self._last_errors = []
        self._last_placeholders = []
        self._last_reload_ms = elapsed_ms
        self._last_reload_at = time.time()
        if self._last_good is None:
            self._last_good = parsed
        elif parsed.get("revision") != self._last_good.get("revision"):
            self._history.append(json.loads(json.dumps(self._last_good)))
            if len(self._history) > MAX_HISTORY:
                self._history = self._history[-MAX_HISTORY:]
            self._last_good = parsed
        else:
            self._last_good = parsed
        apply_snapshot_to_board(self.cfg, parsed)

    def refresh(self) -> None:
        """Pick up config edits without building a full response (used before guards)."""
        with self._lock:
            self._seed()
            self._reload_if_needed()

    def _current_snapshot_locked(self) -> dict[str, Any]:
        if self._last_errors:
            return self._decorate(self._fallback_snapshot())
        if self._last_good is None:
            self._last_good = snapshot_from_board(self.cfg)
        return self._decorate(self._last_good)

    def _loaded_revision_locked(self) -> str:
        if self._last_good is not None:
            return str(self._last_good.get("revision") or "")
        return str(snapshot_from_board(self.cfg).get("revision") or "")

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            self._seed()
            self._reload_if_needed()
            return self._current_snapshot_locked()

    def reload(self, expected_revision: str = "") -> tuple[dict[str, Any], bool]:
        """Atomically check expected_revision against the loaded revision, then reload.

        Returns (snapshot, applied). A stale expected revision returns the currently
        loaded snapshot without reading or applying the new file bytes.
        """
        with self._lock:
            self._seed()
            expected = (expected_revision or "").strip()
            if expected and expected != self._loaded_revision_locked():
                return self._current_snapshot_locked(), False
            self._raw_hash = None
            self._reload_if_needed()
            return self._current_snapshot_locked(), True

    def force_reload(self) -> dict[str, Any]:
        return self.reload("")[0]

    def _persist_snapshot(self, snapshot: dict[str, Any]) -> tuple[bool, str, str]:
        """Rewrite the managed tables in config.toml atomically.

        Returns (persisted, new_raw_hash, warning). The rewritten TOML is validated
        and must reproduce the snapshot revision before it replaces the file, so a
        failed or unsafe write keeps the in-memory undo and leaves config.toml intact.
        """
        path = self.config_path
        if path is None:
            return False, "", "Config file path is unknown; undo stays in memory for this process."
        try:
            raw_text = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            raw_text = ""
        except OSError as exc:
            return False, "", (
                f"Could not read {_redacted_config_path(path)} to persist undo: "
                f"{_redact_error_message(exc, path)}"
            )
        remainder = _strip_managed_tables(raw_text)
        body = remainder.rstrip("\n")
        generated = _serialize_managed_tables(snapshot).rstrip("\n")
        new_text = (body + "\n\n" if body else "") + generated + "\n"
        new_bytes = new_text.encode("utf-8")
        try:
            parsed, _ = _parse_raw_config(new_bytes, path)
        except Exception as exc:
            return False, "", (
                "Refusing to persist undo: rewritten config would be invalid "
                f"({_redact_error_message(exc, path)})."
            )
        if parsed.get("revision") != snapshot.get("revision"):
            return False, "", "Refusing to persist undo: rewritten config does not match the undo snapshot."
        tmp_path: Path | None = None
        try:
            try:
                mode = path.stat().st_mode & 0o777
            except OSError:
                mode = 0o600
            fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.undo-", dir=str(path.parent))
            tmp_path = Path(tmp_name)
            with os.fdopen(fd, "wb") as handle:
                handle.write(new_bytes)
                handle.flush()
                os.fsync(handle.fileno())
            os.chmod(tmp_path, mode)
            os.replace(tmp_path, path)
            tmp_path = None
            try:
                dir_fd = os.open(str(path.parent), os.O_RDONLY)
                try:
                    os.fsync(dir_fd)
                finally:
                    os.close(dir_fd)
            except OSError:
                pass
        except OSError as exc:
            if tmp_path is not None:
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
            return False, "", (
                f"Could not persist undo to {_redacted_config_path(path)}: "
                f"{_redact_error_message(exc, path)}"
            )
        return True, hashlib.sha256(new_bytes).hexdigest(), ""

    def _undo_locked(self) -> dict[str, Any]:
        if not self._history:
            out = self._current_snapshot_locked()
            out["undone"] = False
            out["undone_persisted"] = False
            out["warning"] = "No previous valid workspace config to undo."
            return out
        previous = self._history.pop()
        persisted, new_hash, warning = self._persist_snapshot(previous)
        self._last_good = previous
        if persisted:
            self._raw_hash = new_hash
        else:
            # Keep the in-memory undo active for unchanged disk bytes, but record the
            # current file hash (never a special "undone" hash) so an invalid save
            # followed by a fix back to this same content still re-parses and clears.
            path = self.config_path
            try:
                self._raw_hash = (
                    hashlib.sha256(path.read_bytes()).hexdigest()
                    if path is not None and path.exists()
                    else None
                )
            except OSError:
                self._raw_hash = None
        self._last_errors = []
        self._last_placeholders = []
        apply_snapshot_to_board(self.cfg, previous)
        out = self._decorate(previous)
        out["undone"] = True
        out["undone_persisted"] = persisted
        if warning:
            out["warning"] = warning
        return out

    def undo(self) -> dict[str, Any]:
        with self._lock:
            self._seed()
            return self._undo_locked()

    def try_undo(self, expected_revision: str = "") -> tuple[dict[str, Any], bool]:
        """Atomically check expected_revision, then pop one undo step under the lock."""
        with self._lock:
            self._seed()
            expected = (expected_revision or "").strip()
            if expected and expected != self._loaded_revision_locked():
                return self._current_snapshot_locked(), False
            return self._undo_locked(), True

    def revision(self) -> str:
        return str(self.snapshot().get("revision") or "")

    def check_revision(self, expected_revision: str) -> bool:
        expected = (expected_revision or "").strip()
        if not expected:
            return True
        with self._lock:
            self._seed()
            return expected == self._loaded_revision_locked()


# ---------------------------------------------------------------------------
# Paired Strategy workspace: persistent setups, opaque handles, consent shares
# ---------------------------------------------------------------------------

DEFAULT_STRATEGY_PROJECTS: tuple[tuple[str, str], ...] = (
    ("domain-alpha", "Alpha"),
    ("domain-beta", "Beta"),
    ("domain-gamma", "Gamma"),
)
DEFAULT_STRATEGY_CLIENTS: tuple[dict[str, str], ...] = (
    {
        "id": "opencode",
        "label": "OpenCode",
        "participant": "opencode",
        "display": "OpenCode",
        "app": "opencode-desktop",
    },
    {
        "id": "agy",
        "label": "Antigravity",
        "participant": "agy",
        "display": "Antigravity",
        "app": "antigravity-app",
    },
)


def strategy_workspace_projects(cfg: Any = None) -> tuple[tuple[str, str], ...]:
    """Strategy projects derived from config workspaces (kind='strategy').

    Falls back to generic synthetic project ids when the config declares none so
    public defaults never carry private product names.
    """
    rows: list[tuple[int, str, str]] = []
    workspaces = getattr(cfg, "workspaces", None) if cfg is not None else None
    if isinstance(workspaces, Mapping):
        for key, ws in workspaces.items():
            kind = str(getattr(ws, "kind", "") or "").strip().lower()
            if kind != "strategy":
                continue
            pid = str(getattr(ws, "id", "") or key or "").strip()
            if not pid:
                continue
            label = str(getattr(ws, "title", "") or "").strip() or pid
            try:
                order = int(getattr(ws, "order", 0) or 0)
            except (TypeError, ValueError):
                order = 0
            rows.append((order, pid, label))
    if not rows:
        return DEFAULT_STRATEGY_PROJECTS
    rows.sort(key=lambda item: (item[0], item[1]))
    return tuple((pid, label) for _, pid, label in rows)


def strategy_workspace_clients(cfg: Any = None) -> tuple[dict[str, str], ...]:
    """Strategy client rows with participant labels from config participants.

    A strategy participant names a client when its id, target or an alias is the
    client id. Without matching config the generic defaults apply.
    """
    defaults = {row["id"]: dict(row) for row in DEFAULT_STRATEGY_CLIENTS}
    participants = getattr(cfg, "participants", None) if cfg is not None else None
    if isinstance(participants, Mapping):
        for key in sorted(participants):
            p = participants[key]
            if str(getattr(p, "kind", "") or "").strip().lower() != "strategy":
                continue
            pid = str(getattr(p, "id", "") or key or "").strip()
            tokens = {pid.lower(), str(getattr(p, "target", "") or "").strip().lower()}
            aliases = getattr(p, "aliases", None) or []
            if isinstance(aliases, (list, tuple)):
                tokens.update(str(a or "").strip().lower() for a in aliases)
            display = str(getattr(p, "display", "") or "").strip()
            for cid in ("opencode", "agy"):
                row = defaults[cid]
                if row["participant"] != DEFAULT_STRATEGY_CLIENTS[0 if cid == "opencode" else 1]["participant"]:
                    continue
                if cid in tokens and pid:
                    row["participant"] = pid
                    row["display"] = display or pid
    return tuple(defaults[cid] for cid in ("opencode", "agy"))


STRATEGY_WORKSPACE_PROJECTS = DEFAULT_STRATEGY_PROJECTS
STRATEGY_WORKSPACE_CLIENTS = DEFAULT_STRATEGY_CLIENTS
PROJECT_IDS = tuple(pid for pid, _ in DEFAULT_STRATEGY_PROJECTS)
PROJECT_LABELS = dict(DEFAULT_STRATEGY_PROJECTS)
CLIENT_BY_ID = {row["id"]: row for row in DEFAULT_STRATEGY_CLIENTS}
CLIENT_IDS = tuple(CLIENT_BY_ID)
STRATEGY_BINDING_REVISION = "strategy-workspace-v1"
_STRATEGY_WORKSPACE_INITIAL_REVISION = hashlib.sha256(
    b"amaryl:strategy-workspace:v1"
).hexdigest()[:16]
STRATEGY_SHARE_POSITIONS = frozenset({"agree", "amend", "object", "uncertain"})
_SHARE_UNKNOWN_MODELS = frozenset({"", "unspecified", "unknown", "none", "n/a"})


def _share_slot_token(value: Any) -> str:
    text = str(value or "").strip().lower()
    if not text:
        return ""
    return re.sub(r"[^a-z0-9]+", "-", text).strip("-")


def _share_clean_model(value: Any) -> str:
    text = str(value or "").strip()
    if text.lower() in _SHARE_UNKNOWN_MODELS:
        return ""
    return text


_SHARE_CANONICAL_ROLE_RE = re.compile(r"^(astra|neon)-[a-z0-9][a-z0-9-]*$")
_SHARE_AGENTS = ("astra", "neon")
_SHARE_CAPTURE_APPS = frozenset(
    {"opencode-desktop", "opencode-server", "antigravity-app", "agy-cli"}
)


def _share_role_agent(value: Any) -> str:
    tok = _share_slot_token(value)
    parts = [part for part in tok.split("-") if part]
    has_astra = "astra" in parts
    has_neon = "neon" in parts
    if has_astra == has_neon:
        return ""
    return "astra" if has_astra else "neon"


def _share_project_tokens(projects: Any) -> list[tuple[str, str]]:
    tokens: dict[tuple[str, str], None] = {}
    for pid, label in projects or ():
        for raw in (pid, label):
            tok = _share_slot_token(raw)
            if tok:
                tokens[(tok, pid)] = None
    return sorted(tokens.keys(), key=lambda item: (-len(item[0]), item[0], item[1]))


def _share_project_slot_tokens(projects: Any) -> set[str]:
    tokens: set[str] = set()
    for pid, _label in projects or ():
        tok = _share_slot_token(pid)
        if tok:
            tokens.add(tok)
    return tokens


def _share_is_canonical_role(
    value: Any, project_tokens: Iterable[str] | None = None
) -> bool:
    raw = str(value or "").strip().lower()
    if not _SHARE_CANONICAL_ROLE_RE.match(raw):
        return False
    if project_tokens is None:
        return True
    slot = raw.split("-", 1)[1]
    return _share_slot_token(slot) in set(project_tokens)


def _share_role_slot(value: Any, project_tokens: Iterable[str] | None = None) -> str:
    raw = str(value or "").strip().lower()
    if not _share_is_canonical_role(raw, project_tokens):
        return ""
    return raw.split("-", 1)[1]


def _share_match_client_slot(part: str, client_tokens: Mapping[str, set[str]]) -> str:
    if not part:
        return ""
    exact = [cid for cid, toks in client_tokens.items() if part in toks]
    if len(exact) == 1:
        return exact[0]
    if len(exact) > 1:
        return ""
    related: list[str] = []
    for cid, toks in client_tokens.items():
        if any(tok and (tok.startswith(part + "-") or part.startswith(tok + "-")) for tok in toks):
            related.append(cid)
    if len(related) == 1:
        return related[0]
    if len(related) > 1:
        return ""
    part_segments = {seg for seg in part.split("-") if seg}
    if not part_segments:
        return ""
    segment_hits: list[str] = []
    for cid, toks in client_tokens.items():
        for tok in toks:
            if part_segments & {seg for seg in tok.split("-") if seg}:
                segment_hits.append(cid)
                break
    return segment_hits[0] if len(segment_hits) == 1 else ""


def _share_split_recipient_project(
    rec: str, project_tokens: list[tuple[str, str]]
) -> tuple[str, str]:
    for token, pid in project_tokens:
        if not token or rec == token:
            continue
        if rec.endswith("-" + token):
            return pid, rec[: -(len(token) + 1)]
        if rec.startswith(token + "-"):
            return pid, rec[len(token) + 1 :]
    return "", ""


def _share_client_slot_tokens(
    cfg: Any,
    clients: Iterable[Mapping[str, Any]],
    projects: Iterable[tuple[str, str]],
    *,
    state: Mapping[str, Any] | None = None,
) -> dict[str, set[str]]:
    client_by_id = {
        str(row.get("id") or ""): dict(row)
        for row in clients
        if str(row.get("id") or "")
    }
    client_ids = tuple(client_by_id)
    project_ids = tuple(pid for pid, _ in projects)
    tokens: dict[str, set[str]] = {cid: set() for cid in client_ids}
    for cid in client_ids:
        meta = client_by_id[cid]
        for raw in (cid, meta.get("participant"), meta.get("display"), meta.get("app"), meta.get("label")):
            tok = _share_slot_token(raw)
            if tok:
                tokens[cid].add(tok)
    participants = getattr(cfg, "participants", None) if cfg is not None else None
    if isinstance(participants, Mapping):
        for key in sorted(participants):
            p = participants[key]
            if str(getattr(p, "kind", "") or "").strip().lower() != "strategy":
                continue
            ptoks = {
                _share_slot_token(raw)
                for raw in (
                    getattr(p, "id", "") or key,
                    getattr(p, "target", ""),
                    getattr(p, "display", ""),
                    *(getattr(p, "aliases", None) or []),
                )
            }
            ptoks.discard("")
            if not ptoks:
                continue
            ptok_segments: set[str] = set()
            for tok in ptoks:
                ptok_segments.update(part for part in tok.split("-") if part)
            for cid in client_ids:
                cid_tok = _share_slot_token(cid)
                if (tokens[cid] & ptoks) or (cid_tok and cid_tok in ptok_segments):
                    tokens[cid].update(ptoks)
    if isinstance(state, Mapping):
        projects_state = state.get("projects") if isinstance(state.get("projects"), Mapping) else {}
        if isinstance(projects_state, Mapping):
            for pid in project_ids:
                row = projects_state.get(pid)
                setups = row.get("setups") if isinstance(row, Mapping) else None
                if not isinstance(setups, Mapping):
                    continue
                for cid in client_ids:
                    setup = setups.get(cid)
                    if not isinstance(setup, Mapping):
                        continue
                    for raw in (setup.get("participant"), setup.get("display"), setup.get("app")):
                        tok = _share_slot_token(raw)
                        if tok:
                            tokens[cid].add(tok)
    return tokens


def _share_resolve_recipient_slot(
    cfg: Any,
    projects: Iterable[tuple[str, str]],
    recipient: Any,
    *,
    default_project: str = "",
    state: Mapping[str, Any] | None = None,
) -> tuple[str, str] | None:
    project_list = list(projects)
    rec = _share_slot_token(recipient)
    if not rec:
        return None
    project_tokens = _share_project_tokens(project_list)
    client_tokens = _share_client_slot_tokens(
        cfg, strategy_workspace_clients(cfg), project_list, state=state
    )
    project_ids = tuple(pid for pid, _ in project_list)
    default_pid = str(default_project or "").strip()
    participants = getattr(cfg, "participants", None) if cfg is not None else None
    if isinstance(participants, Mapping):
        for key in sorted(participants):
            p = participants[key]
            if str(getattr(p, "kind", "") or "").strip().lower() != "strategy":
                continue
            raw_tokens = [
                getattr(p, "id", "") or key,
                getattr(p, "target", ""),
                getattr(p, "display", ""),
                *(getattr(p, "aliases", None) or []),
            ]
            ptoks = {_share_slot_token(raw) for raw in raw_tokens}
            ptoks.discard("")
            if rec not in ptoks:
                continue
            project_token_set = {ptok for ptok, _ in project_tokens}
            cid = ""
            for raw in raw_tokens:
                tok = _share_slot_token(raw)
                if not tok or tok in project_token_set:
                    continue
                cid = _share_match_client_slot(tok, client_tokens)
                if cid:
                    break
            if not cid:
                hits = [c for c, toks in client_tokens.items() if toks & ptoks]
                cid = hits[0] if len(hits) == 1 else ""
            if not cid:
                continue
            pid = ""
            for raw in (
                getattr(p, "workspace", ""),
                getattr(p, "target", ""),
                getattr(p, "id", "") or key,
            ):
                tok = _share_slot_token(raw)
                if not tok:
                    continue
                for ptok, project_id in project_tokens:
                    if tok == ptok or tok.endswith("-" + ptok) or tok.startswith(ptok + "-"):
                        pid = project_id
                        break
                if pid:
                    break
            if not pid:
                pid, _rest = _share_split_recipient_project(rec, project_tokens)
            if not pid and default_pid in project_ids:
                pid = default_pid
            if pid and cid:
                return (pid, cid)
    if default_pid in project_ids:
        exact = [cid for cid, toks in client_tokens.items() if rec in toks]
        if len(exact) == 1:
            return (default_pid, exact[0])
    pid, part = _share_split_recipient_project(rec, project_tokens)
    if pid and part:
        cid = _share_match_client_slot(part, client_tokens)
        if cid:
            return (pid, cid)
    return None


def _share_client_agent(cfg: Any, client: Any) -> str:
    cid = str(client or "").strip()
    if not cid:
        return ""
    rows = {str(row.get("id") or ""): row for row in strategy_workspace_clients(cfg)}
    candidates: list[Any] = []
    meta = rows.get(cid)
    if isinstance(meta, Mapping):
        candidates.extend([meta.get("participant"), meta.get("display"), meta.get("id")])
    participants = getattr(cfg, "participants", None) if cfg is not None else None
    if isinstance(participants, Mapping):
        cid_tok = _share_slot_token(cid)
        for key in sorted(participants):
            p = participants[key]
            if str(getattr(p, "kind", "") or "").strip().lower() != "strategy":
                continue
            raw_tokens = [
                getattr(p, "id", "") or key,
                getattr(p, "target", ""),
                getattr(p, "display", ""),
                *(getattr(p, "aliases", None) or []),
            ]
            toks = {_share_slot_token(raw) for raw in raw_tokens}
            toks.discard("")
            segments: set[str] = set()
            for tok in toks:
                segments.update(part for part in tok.split("-") if part)
            if cid_tok and (cid_tok in toks or cid_tok in segments):
                candidates.extend(raw_tokens)
    for candidate in candidates:
        agent = _share_role_agent(candidate)
        if agent:
            return agent
    return ""


def _share_canonicalize_recipient(
    cfg: Any,
    projects: Iterable[tuple[str, str]],
    recipient: Any,
    *,
    default_project: str = "",
) -> str:
    raw = str(recipient or "").strip()
    if not raw:
        return ""
    project_list = list(projects)
    slot_tokens = _share_project_slot_tokens(project_list)
    lower = raw.lower()
    if _share_is_canonical_role(lower, slot_tokens):
        return lower
    resolved = _share_resolve_recipient_slot(
        cfg, project_list, raw, default_project=default_project
    )
    if resolved is None:
        return ""
    project, client = resolved
    agent_raw = _share_role_agent(raw)
    agent_client = _share_client_agent(cfg, client)
    if agent_raw and agent_client and agent_raw != agent_client:
        return ""
    agent = agent_raw or agent_client
    slot = _share_slot_token(project)
    if not agent or not slot:
        return ""
    candidate = f"{agent}-{slot}"
    if not _share_is_canonical_role(candidate, slot_tokens):
        return ""
    return candidate


def _share_canonical_sender_role(
    cfg: Any,
    projects: Iterable[tuple[str, str]],
    project: Any,
    sender: Any,
    *,
    client: Any = "",
) -> str:
    project_list = list(projects)
    slot_tokens = _share_project_slot_tokens(project_list)
    raw = str(sender or "").strip()
    raw_agent = _share_role_agent(raw)
    client_agent = _share_client_agent(cfg, client)
    if raw_agent and client_agent and raw_agent != client_agent:
        return ""
    agent = raw_agent or client_agent
    slot = _share_slot_token(project)
    if agent and slot and slot in slot_tokens:
        candidate = f"{agent}-{slot}"
        if _share_is_canonical_role(candidate, slot_tokens):
            return candidate
    lower = raw.lower()
    if _share_is_canonical_role(lower, slot_tokens):
        return lower
    return ""


def _share_round_key_map(value: Any) -> dict[str, str]:
    out: dict[str, str] = {}
    if isinstance(value, Mapping):
        for key, item in value.items():
            role = str(key or "").strip()
            round_key = str(item or "").strip()
            if role and round_key:
                out[role] = round_key
    return out


def _share_round_key_for(
    recipient: Any,
    round_keys: Mapping[str, Any] | None,
    round_key: Any = "",
) -> str:
    role = str(recipient or "").strip()
    if isinstance(round_keys, Mapping):
        direct = round_keys.get(role)
        if isinstance(direct, str) and direct.strip():
            return direct.strip()
        role_tok = _share_slot_token(role)
        if role_tok:
            for key, value in round_keys.items():
                if _share_slot_token(key) == role_tok:
                    if isinstance(value, str) and value.strip():
                        return value.strip()
    return str(round_key or "").strip()


class StrategyWorkspaceError(Exception):
    """Public Strategy workspace error with an HTTP status and sanitized body."""

    status_code = 400
    error = "strategy_workspace_error"

    def __init__(
        self,
        message: str = "",
        *,
        status_code: int | None = None,
        error: str | None = None,
        payload: Mapping[str, Any] | None = None,
    ) -> None:
        raw = str(message or "").strip() or "Strategy workspace request failed."
        clean = redact_strategy_text(raw)
        super().__init__(clean)
        self.message = clean
        self.payload = (
            _sanitize_public(dict(payload)) if isinstance(payload, Mapping) else {}
        )
        if status_code is not None:
            self.status_code = int(status_code)
        if error is not None:
            self.error = str(error)

    def to_public(self) -> dict[str, Any]:
        out: dict[str, Any] = {"ok": False, "error": self.error, "message": self.message}
        for key, value in self.payload.items():
            if key not in out:
                out[key] = value
        return out


class StrategyWorkspaceStaleRevision(StrategyWorkspaceError):
    status_code = 409
    error = "stale_revision"


class StrategyWorkspaceUnavailable(StrategyWorkspaceError):
    status_code = 503
    error = "unavailable"


class StrategyWorkspaceNotFound(StrategyWorkspaceError):
    status_code = 404
    error = "not_found"


class StrategyWorkspaceForbidden(StrategyWorkspaceError):
    status_code = 403
    error = "forbidden"


async def _await_strategy_value(awaitable: Any) -> Any:
    return await awaitable


class _StrategyEventLoopBridge:
    """Run async adapter coroutines on the server's main event loop.

    The OpenCode adapter shares a main-loop httpx.AsyncClient and the AGY handoff
    owns an ACP manager started in FastAPI lifespan. Running their coroutines via
    asyncio.run() in a worker thread would bind them to a closing loop, so worker
    threads hand coroutines to the bound loop and wait for the result instead.
    """

    def __init__(self) -> None:
        self._loop: Any = None
        self._lock = threading.Lock()

    def bind(self, loop: Any) -> None:
        with self._lock:
            self._loop = loop

    def unbind(self) -> None:
        with self._lock:
            self._loop = None

    def run(self, awaitable: Any) -> Any:
        with self._lock:
            loop = self._loop
        if loop is not None and not loop.is_closed():
            try:
                running = asyncio.get_running_loop()
            except RuntimeError:
                running = None
            if running is loop:
                # Already executing on the bound loop (e.g. an async stream):
                # hand the coroutine back so the caller can await it here.
                return awaitable
            return asyncio.run_coroutine_threadsafe(
                _await_strategy_value(awaitable), loop
            ).result()
        return _run_strategy_awaitable(awaitable)


class _LoopBoundAdapter:
    """Adapter proxy that runs async methods on the server's event loop."""

    def __init__(self, adapter: Any, bridge: _StrategyEventLoopBridge) -> None:
        self._adapter = adapter
        self._bridge = bridge

    def __getattr__(self, name: str) -> Any:
        attr = getattr(self._adapter, name)
        if not callable(attr):
            return attr

        def _call(*args: Any, **kwargs: Any) -> Any:
            result = attr(*args, **kwargs)
            if inspect.isawaitable(result):
                return self._bridge.run(result)
            return result

        return _call


def _run_strategy_awaitable(awaitable: Any) -> Any:
    """Run an async handoff call from sync code, even inside a running loop."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(_await_strategy_value(awaitable))
    box: dict[str, Any] = {}

    def _runner() -> None:
        try:
            box["value"] = asyncio.run(_await_strategy_value(awaitable))
        except BaseException as exc:  # pragma: no cover - re-raised in caller
            box["error"] = exc

    thread = threading.Thread(target=_runner, daemon=True)
    thread.start()
    thread.join()
    if "error" in box:
        raise box["error"]
    return box.get("value")


def _sanitize_public(value: Any) -> Any:
    """Recursively redact native ids and private paths from a public payload."""
    if isinstance(value, Mapping):
        return {str(key): _sanitize_public(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_sanitize_public(item) for item in value]
    if isinstance(value, str):
        return redact_strategy_text(value)
    return value


_STRATEGY_SOURCE_PREFIX = "[source: strategy]\n"
_AGY_EVENT_TIMEOUT = object()


def _accepts_paging_kwargs(fn: Any) -> bool:
    """True when a handoff ensure_snapshot accepts limit/before keyword paging."""
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    params = sig.parameters
    if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
        return True
    return "limit" in params and "before" in params


async def _await_agy_event(
    queue: "asyncio.Queue[Any]", shutdown_event: Any = None, *, timeout: float = 25.0
) -> Any:
    """Wait for one agy broadcast item, returning the timeout sentinel or None on shutdown."""
    getter = asyncio.ensure_future(queue.get())
    waiter = None
    if shutdown_event is not None and hasattr(shutdown_event, "wait"):
        waiter = asyncio.ensure_future(shutdown_event.wait())
    try:
        tasks = [getter] + ([waiter] if waiter is not None else [])
        done, _pending = await asyncio.wait(
            tasks, timeout=timeout, return_when=asyncio.FIRST_COMPLETED
        )
        if not done:
            return _AGY_EVENT_TIMEOUT
        if waiter is not None and waiter in done:
            return None
        return getter.result()
    finally:
        for task in (getter, waiter):
            if task is not None and not task.done():
                task.cancel()
        for task in (getter, waiter):
            if task is None:
                continue
            try:
                await task
            except BaseException:
                pass


def _sse_error_frame(exc: "StrategyWorkspaceError") -> str:
    """Sanitized SSE error frame emitted after a 200 text/event-stream response."""
    payload = json.dumps(
        {
            "ok": False,
            "error": str(getattr(exc, "error", "strategy_error") or "strategy_error"),
            "message": redact_strategy_text(str(getattr(exc, "message", "") or "Strategy request failed.")),
        },
        default=str,
    )
    return f"event: error\ndata: {payload}\n\n"


def _strategy_target_name(cfg: Any, explicit: str = "") -> str:
    """Find an authoritative kind='strategy' target without inventing one."""
    clean = str(explicit or "").strip()
    if clean:
        return clean
    if cfg is None:
        return ""
    kinds = getattr(cfg, "target_kinds", None) or {}
    targets = getattr(cfg, "targets", None) or {}
    participants = getattr(cfg, "participants", None) or {}

    strategy_names: set[str] = set()
    if isinstance(kinds, dict):
        for name, kind in kinds.items():
            if str(kind or "").strip().lower() == "strategy":
                strategy_names.add(str(name))
    if isinstance(targets, dict):
        for name, item in targets.items():
            kind = item.get("kind") if isinstance(item, dict) else getattr(item, "kind", "")
            if str(kind or "").strip().lower() == "strategy":
                strategy_names.add(str(name))
    if isinstance(participants, dict):
        for name in participants:
            item = participants[name]
            if isinstance(item, dict):
                kind = item.get("kind")
                target = str(item.get("target") or item.get("id") or "").strip()
            else:
                kind = getattr(item, "kind", "")
                target = str(getattr(item, "target", "") or getattr(item, "id", "") or "").strip()
            if str(kind or "").strip().lower() == "strategy" and target:
                strategy_names.add(target)

    def _has_service_json(name: str) -> bool:
        try:
            from ..opencode_native import _target_service_json_path

            return _target_service_json_path(cfg, name) is not None
        except Exception:
            return False

    # A Strategy target wired to OpenCode's service.json owns official discovery;
    # prefer it over other Strategy targets (for example Antigravity) that may
    # sort earlier alphabetically.
    for name in sorted(strategy_names):
        if _has_service_json(name):
            return name
    if isinstance(kinds, dict):
        for name in sorted(kinds):
            if str(kinds[name] or "").strip().lower() == "strategy":
                return str(name)
    if isinstance(targets, dict):
        for name in sorted(targets):
            item = targets[name]
            kind = item.get("kind") if isinstance(item, dict) else getattr(item, "kind", "")
            if str(kind or "").strip().lower() == "strategy":
                return str(name)
    if isinstance(participants, dict):
        for name in sorted(participants):
            item = participants[name]
            if isinstance(item, dict):
                kind = item.get("kind")
                target = str(item.get("target") or item.get("id") or "").strip()
            else:
                kind = getattr(item, "kind", "")
                target = str(getattr(item, "target", "") or getattr(item, "id", "") or "").strip()
            if str(kind or "").strip().lower() == "strategy" and target:
                return target
    return ""


def _local_hostname() -> str:
    """Return the real local host name (never a scan-time placeholder)."""
    try:
        name = socket.gethostname().strip()
    except Exception:
        name = ""
    return name or "localhost"


def _agy_discovery_host(preferred: str = "") -> str:
    """Resolve a real discovery host label (configured ssh_host or local hostname)."""
    clean = str(preferred or "").strip()
    if clean and clean.lower() not in {"native", "unknown"}:
        return clean
    return _local_hostname()


def _epoch_to_iso(raw: Any) -> str:
    """Convert OpenCode epoch milliseconds (or seconds) to ISO-8601 UTC."""
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return ""
    if value <= 0:
        return ""
    is_millis = value >= 1_000_000_000_000
    seconds = value / 1000.0 if is_millis else float(value)
    try:
        moment = datetime.fromtimestamp(seconds, tz=timezone.utc)
    except (OverflowError, OSError, ValueError):
        return ""
    if is_millis and value % 1000:
        return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def _row_updated_at(row: Mapping[str, Any]) -> str:
    time_obj = row.get("time") if isinstance(row.get("time"), Mapping) else {}
    for raw in (
        time_obj.get("updated") if isinstance(time_obj, Mapping) else None,
        time_obj.get("created") if isinstance(time_obj, Mapping) else None,
        row.get("updated"),
        row.get("updatedAt"),
        row.get("updated_at"),
    ):
        if raw is None or raw == "":
            continue
        iso = _epoch_to_iso(raw)
        if iso:
            return iso
        if isinstance(raw, str) and raw.strip():
            return raw.strip()
    return ""


def _strategy_service_json_path(cfg: Any, target_name: str = "") -> Path | None:
    try:
        from ..opencode_native import _target_service_json_path

        return _target_service_json_path(cfg, target_name or _strategy_target_name(cfg))
    except Exception:
        return None


def _open_original_row(
    *,
    sid: str,
    title: str,
    directory: str,
    target_name: str,
    upstream_ref: str,
    app: str = "opencode-server",
    eligible: bool = True,
    reason: str = "",
    host: str = "",
    updated_at: str = "",
) -> dict[str, Any]:
    return {
        "client": "opencode",
        "app": app,
        "raw_session_id": sid,
        "title": title,
        "directory": directory,
        "target_name": target_name,
        "upstream_ref": upstream_ref,
        "host": host,
        "updated_at": updated_at,
        "verified": True,
        "eligible": bool(eligible),
        "reason": reason,
    }


def _is_worker_title(title: str) -> bool:
    clean = str(title or "").strip()
    if not clean:
        return False
    try:
        from ..session_identity import _WORKER_TITLE_BEAD_RE

        return bool(_WORKER_TITLE_BEAD_RE.match(clean))
    except Exception:
        return False


def _execution_owned_ids(cfg: Any) -> set[str]:
    try:
        from ..session_identity import execution_owned_session_ids

        return set(execution_owned_session_ids(cfg).keys())
    except Exception:
        return set()


_EXECUTION_AGENT_NAMES = frozenset({"worker", "lead", "execution", "executor", "subagent"})


def _is_execution_agent(cfg: Any, agent: str) -> bool:
    """True for configured Execution targets and explicit worker/lead agents.

    Unknown agent labels (for example Desktop's built-in "build"/"plan"/"general")
    are not Execution by default: the shared Strategy service lists all projects,
    and excluding them would hide ordinary Desktop root sessions.
    """
    clean = str(agent or "").strip()
    if not clean:
        return False
    low = clean.lower()
    if low in _EXECUTION_AGENT_NAMES:
        return True
    if low.startswith(
        (
            "worker-",
            "worker_",
            "worker:",
            "execution-",
            "execution_",
            "execution:",
            "lead-",
            "lead_",
            "lead:",
        )
    ):
        return True
    try:
        from ..session_identity import resolve_target_kind

        kind = resolve_target_kind(cfg, clean)
    except Exception:
        kind = ""
    return kind == "execution"


def discover_opencode_sessions(cfg: Any, *, timeout: float = 10.0) -> dict[str, Any]:
    """List strategy OpenCode root sessions plus ids excluded from discovery."""
    empty: dict[str, Any] = {"originals": [], "excluded_ids": [], "server_ids": []}
    target_name = _strategy_target_name(cfg)
    if not target_name or getattr(cfg, "demo", False):
        return empty
    try:
        from ..opencode_native import strategy_opencode_target

        target = strategy_opencode_target(cfg, target_name=target_name)
    except Exception:
        return empty
    base = target.upstream_base.rstrip("/")
    try:
        headers = target.auth_headers(base_headers={"accept": "application/json"})
        req = urllib.request.Request(
            f"{base}/api/session?parentID=null&archived=false&limit=50",
            headers=headers,
            method="GET",
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except Exception:
        return empty
    rows = payload.get("data") if isinstance(payload, dict) else payload
    if not isinstance(rows, list):
        return empty
    owned = _execution_owned_ids(cfg)
    host = _local_hostname()
    # service.json owns an ephemeral loopback port that changes on every OpenCode
    # restart. Persisting that port in originals/session refs would break linked
    # sessions and change original digests on re-scan, so let target_name resolve
    # the live service.json origin on each request instead.
    upstream_ref = "" if getattr(target, "service_json", None) is not None else base
    out: list[dict[str, Any]] = []
    excluded: list[str] = []
    server_ids: list[str] = []
    for row in rows:
        if not isinstance(row, Mapping):
            continue
        sid = str(row.get("id") or row.get("sessionID") or row.get("session_id") or "").strip()
        if not sid:
            continue
        if str(row.get("parentID") or "").strip():
            continue
        time_obj = row.get("time") if isinstance(row.get("time"), Mapping) else {}
        if time_obj.get("archived") or row.get("archived"):
            continue
        server_ids.append(sid)
        title = str(row.get("title") or "").strip() or "Untitled conversation"
        if (
            sid in owned
            or _is_execution_agent(cfg, str(row.get("agent") or ""))
            or _is_worker_title(title)
        ):
            excluded.append(sid)
            continue
        loc = row.get("location") if isinstance(row.get("location"), Mapping) else {}
        directory = str(loc.get("directory") or row.get("directory") or row.get("cwd") or "").strip()
        out.append(
            _open_original_row(
                sid=sid,
                title=title,
                directory=directory,
                target_name=target_name,
                upstream_ref=upstream_ref,
                app="opencode-server",
                eligible=True,
                host=host,
                updated_at=_row_updated_at(row),
            )
        )
    return {"originals": out[:50], "excluded_ids": excluded, "server_ids": server_ids}


def discover_opencode_originals(cfg: Any, *, timeout: float = 10.0) -> list[dict[str, Any]]:
    """List strategy OpenCode root sessions as verified originals (opaque handles added later)."""
    return list(discover_opencode_sessions(cfg, timeout=timeout)["originals"])


def discover_desktop_cli_originals(
    cfg: Any,
    *,
    timeout: float = 3.0,
    exclude_ids: Iterable[str] | None = None,
    server_ids: Iterable[str] | None = None,
) -> list[dict[str, Any]]:
    """Best-effort discovery from the configured desktop CLI session list."""
    cli = str(getattr(cfg, "pair_desktop_cli", "") or "").strip()
    if not cli or getattr(cfg, "demo", False):
        return []
    target_name = _strategy_target_name(cfg)
    if not target_name:
        return []
    # A Strategy target wired to the official shared service.json is discovered
    # exclusively through the server API (all projects); never invoke the
    # cwd-scoped desktop CLI or stale desktop-ssh listing as a fallback.
    if _strategy_service_json_path(cfg, target_name) is not None:
        return []
    try:
        proc = subprocess.run(
            [cli, "session", "list", "--format", "json", "--max-count", "50"],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except Exception:
        return []
    if proc.returncode != 0:
        return []
    try:
        payload = json.loads(proc.stdout or "[]")
    except Exception:
        return []
    rows = payload.get("sessions") if isinstance(payload, dict) else payload
    if not isinstance(rows, list):
        return []
    owned = _execution_owned_ids(cfg)
    skip_ids = set(owned)
    for value in exclude_ids or ():
        clean = str(value or "").strip()
        if clean:
            skip_ids.add(clean)
    reachable: set[str] | None = None
    if server_ids is not None:
        reachable = {str(value).strip() for value in server_ids if str(value).strip()}
    out: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, Mapping):
            continue
        sid = str(
            row.get("id")
            or row.get("sessionId")
            or row.get("sessionID")
            or row.get("session_id")
            or ""
        ).strip()
        if not sid or sid in skip_ids:
            continue
        if _is_execution_agent(cfg, str(row.get("agent") or "")):
            continue
        title = str(row.get("title") or "").strip() or "Untitled conversation"
        if _is_worker_title(title):
            continue
        loc = row.get("location") if isinstance(row.get("location"), Mapping) else {}
        directory = str(loc.get("directory") or row.get("directory") or row.get("cwd") or "").strip()
        eligible = True
        reason = ""
        if reachable is not None and sid not in reachable:
            eligible = False
            reason = "Not visible on the configured strategy OpenCode server."
        out.append(
            _open_original_row(
                sid=sid,
                title=title,
                directory=directory,
                target_name=target_name,
                upstream_ref="",
                app="opencode-desktop",
                eligible=eligible,
                reason=reason,
                host=_local_hostname(),
                updated_at=_row_updated_at(row),
            )
        )
    return out[:50]


def discover_agy_originals(
    rows: Iterable[Mapping[str, Any]],
    *,
    host: str = "",
) -> list[dict[str, Any]]:
    """Shape Strategy AGY saved conversations as verified, continuable originals."""
    fallback_host = _agy_discovery_host(host)
    out: list[dict[str, Any]] = []
    for row in rows or ():
        if not isinstance(row, Mapping):
            continue
        sid = str(row.get("sessionId") or "").strip()
        if not sid:
            continue
        title = str(row.get("title") or "").strip() or "Untitled conversation"
        cwd = str(row.get("cwd") or "").strip()
        raw_row_host = str(row.get("host") or "").strip()
        if raw_row_host and raw_row_host.lower() not in {"native", "unknown"}:
            row_host = raw_row_host
        else:
            row_host = fallback_host
        updated_at = str(row.get("updatedAt") or row.get("updated_at") or "").strip()
        out.append(
            {
                "client": "agy",
                "raw_session_id": sid,
                "title": title,
                "directory": cwd,
                "host": row_host,
                "updated_at": updated_at,
                "source_thread": {
                    "thread_id": sid,
                    "title": title,
                    "cwd": cwd,
                    "messages": [],
                    "messages_known": False,
                },
                "verified": True,
                "eligible": True,
            }
        )
    return out[:50]


class StrategyWorkspaceService:
    """Paired Strategy workspace state over Wave 1 opaque-handle services.

    Private state lives in a 0600 JSON file under the server state directory.
    Native locators are stored only there; public snapshots, HTTP payloads and
    logs carry opaque handles, redacted titles and counts only.
    """

    def __init__(
        self,
        cfg: Any = None,
        *,
        opencode_adapter: Any = None,
        agy_handoff: Any = None,
        agy_factory: Callable[[], Any] | None = None,
        session_service: Any = None,
        registry: StrategyHandleRegistry | None = None,
        state_dir: Path | str | None = None,
        clock: Callable[[], float] | None = None,
        opencode_target_name: str = "",
        discovery: Callable[..., Iterable[Mapping[str, Any]]] | None = None,
        share_deliverer: Callable[..., Any] | None = None,
        share_reader: Callable[..., Any] | None = None,
        outcome_store: OutcomeInboxStore | None = None,
    ) -> None:
        self.cfg = cfg
        self.projects = strategy_workspace_projects(cfg)
        self.project_ids = tuple(pid for pid, _ in self.projects)
        self.project_labels = dict(self.projects)
        self.clients = strategy_workspace_clients(cfg)
        self.client_by_id = {row["id"]: row for row in self.clients}
        self.client_ids = tuple(self.client_by_id)
        if state_dir is not None:
            base = Path(state_dir).expanduser()
        elif cfg is not None and getattr(cfg, "state_dir", None) is not None:
            base = Path(str(cfg.state_dir)).expanduser() / "strategy-workspace"
        else:
            base = Path.home() / ".local/state/amaryl" / "strategy-workspace"
        self.state_dir = base
        self.state_path = base / "workspace.json"
        self._lock = threading.RLock()
        self._outcome_refresh_lock = threading.Lock()
        self._inflight: set[str] = set()
        self._clock = clock or time.time
        self.registry = registry if registry is not None else StrategyHandleRegistry(
            state_dir=base / "handles", clock=clock
        )
        self._opencode_adapter = opencode_adapter
        self._opencode_target = _strategy_target_name(cfg, opencode_target_name)
        self._loop_bridge = _StrategyEventLoopBridge()
        if session_service is not None:
            self.session_service = session_service
        elif opencode_adapter is not None:
            self.session_service = StrategySessionService(
                _LoopBoundAdapter(opencode_adapter, self._loop_bridge),
                registry=self.registry,
                cfg=cfg,
                clock=clock,
            )
        else:
            self.session_service = None
        self._agy_handoff = agy_handoff
        self._agy_factory = agy_factory
        self._agy_error = ""
        self._discovery = discovery
        self._share_deliverer = share_deliverer
        self._share_reader = share_reader
        if outcome_store is not None:
            self.outcome_store = outcome_store
        elif cfg is not None and getattr(cfg, "state_dir", None) is not None:
            self.outcome_store = OutcomeInboxStore(state_dir=cfg.state_dir, clock=clock)
        else:
            self.outcome_store = OutcomeInboxStore(
                path=base / "strategy-outcome-inbox.json", clock=clock
            )

    def bind_event_loop(self, loop: Any) -> None:
        self._loop_bridge.bind(loop)

    def unbind_event_loop(self) -> None:
        self._loop_bridge.unbind()

    def _run_agy(self, awaitable: Any) -> Any:
        return self._loop_bridge.run(awaitable)

    # -- persistence ------------------------------------------------------

    def _empty_project(self) -> dict[str, Any]:
        return {"setups": {}, "preferred": {}, "shortcuts": [], "authorship": []}

    def _default_state(self) -> dict[str, Any]:
        return {
            "version": 1,
            "revision": _STRATEGY_WORKSPACE_INITIAL_REVISION,
            "selected_project": self.project_ids[0],
            "projects": {pid: self._empty_project() for pid in self.project_ids},
            "originals": {},
            "pending_imports": {},
            "shares": {},
        }

    def _load_locked(self) -> dict[str, Any]:
        data: Any = None
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            data = None
        state = self._default_state()
        if not isinstance(data, dict):
            return state
        rev = str(data.get("revision") or "").strip()
        if rev:
            state["revision"] = rev
        selected = str(data.get("selected_project") or "")
        if selected in self.project_ids:
            state["selected_project"] = selected
        projects = data.get("projects")
        if isinstance(projects, dict):
            for pid in self.project_ids:
                row = projects.get(pid)
                if not isinstance(row, dict):
                    continue
                target = state["projects"][pid]
                setups = row.get("setups")
                if isinstance(setups, dict):
                    for cid in self.client_ids:
                        entry = setups.get(cid)
                        if isinstance(entry, dict):
                            target["setups"][cid] = dict(entry)
                pref = row.get("preferred")
                if isinstance(pref, dict):
                    for cid in self.client_ids:
                        if isinstance(pref.get(cid), str):
                            target["preferred"][cid] = pref[cid]
                if isinstance(row.get("shortcuts"), list):
                    target["shortcuts"] = [dict(x) for x in row["shortcuts"] if isinstance(x, dict)]
                if isinstance(row.get("authorship"), list):
                    target["authorship"] = [dict(x) for x in row["authorship"] if isinstance(x, dict)]
        for key in ("originals", "pending_imports", "shares"):
            value = data.get(key)
            if isinstance(value, dict):
                state[key] = {str(k): dict(v) for k, v in value.items() if isinstance(v, dict)}
        return state

    def _save_locked(self, state: dict[str, Any], *, bump_revision: bool = True) -> None:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.state_dir, 0o700)
        except OSError:
            pass
        if bump_revision:
            state["revision"] = secrets.token_hex(8)
        state["updated_at"] = _now_iso()
        payload = json.dumps(state, ensure_ascii=False, sort_keys=True, indent=2).encode("utf-8")
        tmp_path: str | None = None
        try:
            fd, tmp_path = tempfile.mkstemp(prefix=".workspace.", suffix=".tmp", dir=str(self.state_dir))
            with os.fdopen(fd, "wb") as handle:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            os.chmod(tmp_path, 0o600)
            os.replace(tmp_path, self.state_path)
            tmp_path = None
        finally:
            if tmp_path is not None:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    # -- availability & public views -------------------------------------

    def _agy(self) -> Any | None:
        if self._agy_handoff is not None:
            return self._agy_handoff
        if self._agy_factory is None:
            return None
        try:
            self._agy_handoff = self._agy_factory()
        except Exception:
            self._agy_error = "agy_handoff_unavailable"
            return None
        return self._agy_handoff

    def _opencode_ready(self) -> tuple[bool, str]:
        if self.session_service is None:
            return False, "opencode_adapter_unavailable"
        if self.cfg is not None and not self._opencode_target:
            return False, "strategy_target_unconfigured"
        return True, ""

    def _agy_ready(self) -> tuple[bool, str]:
        if self._agy_handoff is not None or self._agy_factory is not None:
            return True, ""
        return False, "agy_handoff_unavailable"

    def _client_public(self, cid: str) -> dict[str, Any]:
        meta = self.client_by_id[cid]
        ready, reason = self._opencode_ready() if cid == "opencode" else self._agy_ready()
        return {
            "id": cid,
            "label": meta["label"],
            "participant": meta["participant"],
            "display": meta["display"],
            "app": meta["app"],
            "capability": "paired" if ready else "unavailable",
            "reason": reason,
        }

    def _public_setup(self, project: str, client: str, setup: Mapping[str, Any] | None) -> dict[str, Any]:
        meta = self.client_by_id[client]
        out: dict[str, Any] = {
            "client": client,
            "project": project,
            "destination": f"{project}:{client}",
            "participant": meta["participant"],
            "display": meta["display"],
            "app": meta["app"],
            "mode": "",
            "session_handle": "",
            "handoff_key": "",
            "title": "",
            "imported": False,
            "native_only": False,
            "reason": "",
            "source": {},
            "coverage": {},
            "omissions": [],
            "no_sync_notice": NO_SYNC_NOTICE,
            "updated_at": "",
            "preferred": False,
        }
        if isinstance(setup, Mapping):
            for key in ("mode", "session_handle", "handoff_key", "app", "participant", "display", "updated_at"):
                if setup.get(key) is not None:
                    out[key] = str(setup.get(key) or "")
            out["title"] = redact_strategy_text(str(setup.get("title") or ""))
            out["reason"] = redact_strategy_text(str(setup.get("reason") or ""))
            out["imported"] = bool(setup.get("imported"))
            out["native_only"] = bool(setup.get("native_only"))
            if isinstance(setup.get("source"), Mapping):
                out["source"] = _sanitize_public(dict(setup["source"]))
            if isinstance(setup.get("coverage"), Mapping):
                out["coverage"] = _sanitize_public(dict(setup["coverage"]))
            if isinstance(setup.get("omissions"), list):
                out["omissions"] = [redact_strategy_text(str(x)) for x in setup["omissions"]]
            if isinstance(setup.get("no_sync_notice"), str) and setup["no_sync_notice"]:
                out["no_sync_notice"] = setup["no_sync_notice"]
        return out

    def _public_shortcut(self, item: Mapping[str, Any]) -> dict[str, Any]:
        return {
            "id": str(item.get("id") or ""),
            "client": str(item.get("client") or ""),
            "title": redact_strategy_text(str(item.get("title") or "")),
            "app": str(item.get("app") or ""),
            "original_handle": str(item.get("original_handle") or ""),
            "created_at": str(item.get("created_at") or ""),
            "verified": bool(item.get("verified", True)),
        }

    def _public_authorship(self, item: Mapping[str, Any]) -> dict[str, Any]:
        return {
            "participant": str(item.get("participant") or ""),
            "display": str(item.get("display") or ""),
            "client": str(item.get("client") or ""),
            "title": redact_strategy_text(str(item.get("title") or "")),
            "session_handle": str(item.get("session_handle") or ""),
            "replaced_at": str(item.get("replaced_at") or ""),
            "replaced_by": redact_strategy_text(str(item.get("replaced_by") or "")),
            "source": _sanitize_public(dict(item.get("source") or {}))
            if isinstance(item.get("source"), Mapping)
            else {},
            "origin": str(item.get("origin") or "replaced"),
        }

    def _public_original(self, handle: str, item: Mapping[str, Any]) -> dict[str, Any]:
        return {
            "handle": handle,
            "client": str(item.get("client") or ""),
            "app": str(item.get("app") or ""),
            "title": redact_strategy_text(str(item.get("title") or "")),
            "host": redact_strategy_text(str(item.get("host") or "")),
            "verified": bool(item.get("verified", True)),
            "eligible": bool(item.get("eligible", True)),
            "reason": redact_strategy_text(str(item.get("reason") or "")),
            "created_at": str(item.get("created_at") or ""),
            "updated_at": str(item.get("updated_at") or ""),
        }

    def _public_snapshot(self, state: Mapping[str, Any]) -> dict[str, Any]:
        selected = str(state.get("selected_project") or "")
        projects: list[dict[str, Any]] = []
        for pid, label in self.projects:
            row = state.get("projects", {}).get(pid) or self._empty_project()
            setups = row.get("setups") or {}
            preferred = row.get("preferred") or {}
            public_setups: dict[str, Any] = {}
            for cid in self.client_ids:
                entry = self._public_setup(pid, cid, setups.get(cid))
                handle = str(entry.get("session_handle") or "")
                entry["preferred"] = bool(handle and preferred.get(cid) == handle)
                public_setups[cid] = entry
            projects.append(
                {
                    "id": pid,
                    "label": label,
                    "selected": pid == selected,
                    "setups": public_setups,
                    "preferred": {cid: str(preferred.get(cid) or "") for cid in self.client_ids},
                    "shortcuts": [self._public_shortcut(item) for item in row.get("shortcuts") or []],
                    "authorship": [self._public_authorship(item) for item in row.get("authorship") or []],
                }
            )
        clients = [self._client_public(cid) for cid in self.client_ids]
        available = any(row["capability"] == "paired" for row in clients)
        return {
            "ok": True,
            "revision": str(state.get("revision") or ""),
            "selected_project": selected,
            "projects": projects,
            "clients": clients,
            "available": available,
            "reason": "" if available else "strategy_workspace_unavailable",
            "no_sync_notice": NO_SYNC_NOTICE,
            "omissions": list(HANDOFF_OMISSIONS),
            "accepted_outcomes": self._cached_accepted_outcomes(),
        }

    def snapshot(self) -> dict[str, Any]:
        self._ensure_outcomes_cached()
        with self._lock:
            return self._public_snapshot(self._load_locked())

    # -- accepted outcome inbox ------------------------------------------

    def _load_accepted_outcomes_from_beads(self) -> list[dict[str, Any]]:
        comments: dict[str, Any] = {}
        bead_statuses: dict[str, str] = {}
        bead_missing: set[str] = set()
        record_meta: dict[str, dict[str, str]] = {}
        if self.cfg is not None:
            try:
                from .. import backend as _backend

                inputs = _backend.load_strategy_outcome_inputs(self.cfg)
                records = inputs.get("records") or []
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
                for record in records:
                    if isinstance(record, Mapping) and record.get("id"):
                        iid = str(record.get("id"))
                        bead_statuses.setdefault(iid, str(record.get("status") or ""))
                from .strategy import outcome_record_meta

                record_meta = outcome_record_meta(records, self.cfg)
            except Exception:
                comments = {}
                bead_statuses = {}
                bead_missing = set()
                record_meta = {}
        try:
            return collect_accepted_outcomes(
                None,
                comments,
                read_states=self.outcome_store.all_states(),
                bead_statuses=bead_statuses,
                bead_missing=bead_missing,
                record_meta=record_meta,
            )
        except Exception:
            return []

    def _refresh_accepted_outcomes(self, *, force: bool = True) -> None:
        with self._outcome_refresh_lock:
            if not force and self.outcome_store.cached_outcomes() is not None:
                return
            outcomes = self._load_accepted_outcomes_from_beads()
            self.outcome_store.set_cached_outcomes(outcomes)

    def _ensure_outcomes_cached(self) -> None:
        if self.outcome_store.cached_outcomes() is None:
            self._refresh_accepted_outcomes(force=False)

    def _cached_accepted_outcomes(self) -> list[dict[str, Any]]:
        cached = self.outcome_store.cached_outcomes()
        if cached is None:
            return []
        return overlay_outcome_read_states(cached, self.outcome_store.all_states())

    def _accepted_outcomes(self, *, refresh: bool = False) -> list[dict[str, Any]]:
        if refresh:
            self._refresh_accepted_outcomes(force=True)
        else:
            self._ensure_outcomes_cached()
        return self._cached_accepted_outcomes()

    def _find_outcome(
        self, bead_id: str, outcome_key: str = "", *, refresh: bool = False
    ) -> dict[str, Any] | None:
        outcomes = self._accepted_outcomes(refresh=refresh)
        if outcome_key:
            for outcome in outcomes:
                if str(outcome.get("outcome_key") or "") == outcome_key:
                    return outcome
        if bead_id:
            for outcome in outcomes:
                if str(outcome.get("bead") or "") == bead_id:
                    return outcome
        return None

    def set_outcome_state(
        self,
        bead_id: str,
        state: str,
        *,
        outcome_key: str = "",
        principal: str = "founder",
    ) -> dict[str, Any]:
        """Persist Founder's local Inbox read state for a known accepted outcome.

        This is a founder-only reader (unread / reviewed / review_later). It never
        writes Beads per-reader acknowledgements for other readers.
        """
        bead = ""
        if str(bead_id or "").strip():
            bead = validate_bead_id(str(bead_id))
        normalized = str(state or "").strip().lower().replace("-", "_")
        if normalized not in {"reviewed", "review_later", "unread"}:
            raise StrategyWorkspaceError(
                "Unknown outcome read state.",
                payload={"reason": "invalid_outcome_state"},
            )
        target = self._find_outcome(
            bead, outcome_key=str(outcome_key or "").strip(), refresh=True
        )
        if target is None:
            raise StrategyWorkspaceNotFound("Unknown accepted outcome.")
        key = str(target.get("outcome_key") or outcome_key or bead)
        reader = "founder"
        readers = self.outcome_store.set_state(key, normalized, reader=reader)
        return {
            "ok": True,
            "outcome_key": key,
            "key": key,
            "bead": str(target.get("bead") or bead),
            "reader": reader,
            "state": normalized,
            "read_states": readers,
            "accepted_outcomes": self._cached_accepted_outcomes(),
        }

    def _outcome_setup_any_principal(
        self,
        state: Mapping[str, Any],
        project: str,
        client: str,
    ) -> dict[str, Any] | None:
        projects = state.get("projects") if isinstance(state.get("projects"), Mapping) else {}
        row = projects.get(project) if isinstance(projects, Mapping) else None
        setups = row.get("setups") if isinstance(row, Mapping) else None
        setup = setups.get(client) if isinstance(setups, Mapping) else None
        if not isinstance(setup, Mapping):
            return None
        if client == "opencode":
            if not str(setup.get("session_handle") or "").strip():
                return None
        elif client == "agy":
            if not str(setup.get("handoff_key") or "").strip():
                return None
        else:
            return None
        return dict(setup)

    def _outcome_assessment_prompt(self, outcome: Mapping[str, Any], key: str) -> str:
        lines = [
            "Strategy outcome assessment requested.",
            f"Outcome: {key}",
            f"Bead: {outcome.get('bead') or ''}",
            f"Mode: {outcome.get('mode') or ''}",
            f"Acceptor: {outcome.get('acceptor') or ''}",
        ]
        spec_ref = str(outcome.get("outcome_spec_ref") or "").strip()
        if spec_ref:
            lines.append(f"Outcome spec: {spec_ref}")
        evidence = [str(item) for item in (outcome.get("evidence") or []) if str(item).strip()]
        if evidence:
            lines.append("Evidence: " + "; ".join(evidence[:3]))
        implications = [str(item) for item in (outcome.get("implications") or []) if str(item).strip()]
        if implications:
            lines.append("Implications: " + "; ".join(implications[:3]))
        lines.append("Please independently assess this accepted outcome in Beads.")
        return redact_strategy_text("\n".join(lines))

    def assess_outcome(
        self,
        bead_id: str,
        *,
        outcome_key: str = "",
        recipients: Any = None,
        principal: str = "",
        outcome: Mapping[str, Any] | None = None,
        record_result: bool = True,
    ) -> dict[str, Any]:
        bead = validate_bead_id(str(bead_id or ""))
        if isinstance(outcome, Mapping):
            target: Mapping[str, Any] | None = outcome
        else:
            target = self._find_outcome(
                bead, outcome_key=str(outcome_key or "").strip(), refresh=True
            )
        if target is None:
            raise StrategyWorkspaceNotFound("Unknown accepted outcome.")
        key = str(target.get("outcome_key") or outcome_key or bead)
        roles = self._normalize_share_roles(
            recipients if recipients is not None else target.get("notify_roles")
        )
        with self._lock:
            state = self._load_locked()
        default_project = self.project_ids[0] if self.project_ids else ""
        rows: list[dict[str, Any]] = []
        for role in roles:
            row: dict[str, Any] = {
                "recipient": role,
                "role": role,
                "status": "not_connected",
                "invited": False,
                "delivered": False,
                "reason": "recipient_not_connected",
                "error": "",
                "slot": "",
            }
            slot = self._resolve_recipient_slot(
                role, default_project=default_project, state=state
            )
            if slot is None:
                rows.append(row)
                continue
            project, client = slot
            row["slot"] = f"{project}:{client}"
            if principal:
                setup = self._share_active_setup(state, project, client, principal)
            else:
                setup = self._outcome_setup_any_principal(state, project, client)
            if setup is None:
                rows.append(row)
                continue
            effective_principal = principal or str(setup.get("principal") or "founder")
            text = self._outcome_assessment_prompt(target, key)
            ok, reason = self._dispatch_share_prompt(
                client,
                setup,
                text,
                principal=effective_principal,
                idempotency_key=f"outcome-assess:{key}:{role}",
            )
            if ok:
                row.update(
                    {
                        "status": "delivered",
                        "invited": True,
                        "delivered": True,
                        "reason": "",
                        "error": "",
                    }
                )
            else:
                row.update(
                    {
                        "status": "failed",
                        "invited": True,
                        "delivered": False,
                        "reason": reason,
                        "error": reason,
                    }
                )
            rows.append(row)
        invited = sum(1 for row in rows if row.get("invited"))
        delivered = sum(1 for row in rows if row.get("delivered"))
        result = {
            "ok": True,
            "outcome_key": key,
            "key": key,
            "bead": bead,
            "recipients": roles,
            "recipient_statuses": rows,
            "invited": invited,
            "delivered": delivered,
            "connected": invited,
            "auto_assessed": not bool(principal),
        }
        if record_result and (principal or invited > 0 or delivered > 0):
            self.outcome_store.mark_assessed(key, result)
        return result

    def auto_assess_outcomes(self, outcomes: Iterable[Mapping[str, Any]]) -> list[dict[str, Any]]:
        """Dispatch opt-in auto-assessment using resolved outcome rows, bounded and cooled down."""
        results: list[dict[str, Any]] = []
        for outcome in outcomes or []:
            if not isinstance(outcome, Mapping):
                continue
            if not outcome.get("auto_assess"):
                continue
            if outcome.get("priority") not in {"urgent", "high"}:
                continue
            key = str(outcome.get("outcome_key") or outcome.get("key") or "").strip()
            bead = str(outcome.get("bead") or key).strip()
            if not key or not bead:
                continue
            if not self.outcome_store.auto_assess_allowed(key):
                continue
            try:
                result = self.assess_outcome(
                    bead,
                    outcome_key=key,
                    principal="",
                    outcome=outcome,
                    record_result=False,
                )
            except Exception:
                self.outcome_store.record_auto_assess_attempt(
                    key, {"invited": 0, "delivered": 0, "reason": "assessment_failed"}
                )
                continue
            self.outcome_store.record_auto_assess_attempt(key, result)
            results.append(result)
        return results

    # -- mutation plumbing ------------------------------------------------

    def _principal(self, principal: str) -> str:
        return str(principal or "").strip() or "founder"

    def _validate_project_client(self, project: str, client: str) -> tuple[str, str]:
        pid = str(project or "").strip()
        cid = str(client or "").strip()
        if pid not in self.project_ids:
            raise StrategyWorkspaceError("Unknown strategy project.")
        if cid not in self.client_ids:
            raise StrategyWorkspaceError("Unknown strategy client.")
        return pid, cid

    def _check_revision(
        self,
        state: Mapping[str, Any],
        expected_revision: str,
        *,
        required: bool = False,
    ) -> None:
        expected = str(expected_revision or "").strip()
        current = str(state.get("revision") or "")
        if required and not expected:
            raise StrategyWorkspaceStaleRevision(
                "Refresh the workspace before confirming this change.",
                payload={"current_revision": current},
            )
        if expected and expected != current:
            raise StrategyWorkspaceStaleRevision(
                "Strategy workspace changed since this view loaded. Refresh and try again.",
                payload={
                    "current_revision": current,
                    "strategy_sessions": self._public_snapshot(state),
                },
            )

    def _reserve_mutation_locked(self, key: str) -> str:
        """Reserve the single in-flight native mutation slot while holding self._lock."""
        if self._inflight:
            raise StrategyWorkspaceError(
                "Another strategy operation is in progress. Try again.",
                status_code=409,
                error="operation_in_progress",
            )
        token = str(key or "mutation")
        self._inflight.add(token)
        return token

    def _release_mutation(self, token: str) -> None:
        if not token:
            return
        with self._lock:
            self._inflight.discard(token)

    def _mutate(
        self,
        expected_revision: str,
        fn: Callable[[dict[str, Any]], Mapping[str, Any]],
        *,
        reservation: str = "",
    ) -> dict[str, Any]:
        self._ensure_outcomes_cached()
        with self._lock:
            if reservation:
                if set(self._inflight) != {reservation}:
                    raise StrategyWorkspaceError(
                        "Another strategy operation is in progress. Try again.",
                        status_code=409,
                        error="operation_in_progress",
                    )
            elif self._inflight:
                raise StrategyWorkspaceError(
                    "Another strategy operation is in progress. Try again.",
                    status_code=409,
                    error="operation_in_progress",
                )
            state = self._load_locked()
            self._check_revision(state, expected_revision)
            result = fn(state)
            out = dict(result) if isinstance(result, Mapping) else {}
            noop = bool(out.pop("_noop", False))
            if not noop:
                self._save_locked(state)
            out["ok"] = True
            out["revision"] = str(state.get("revision") or "")
            out["strategy_sessions"] = self._public_snapshot(state)
            return out

    def _binding(
        self,
        project: str,
        client: str,
        principal: str,
        *,
        participant: str = "",
        app: str = "",
    ) -> dict[str, Any]:
        meta = self.client_by_id[client]
        p = self._principal(principal)
        return {
            "kind": "strategy",
            "principal": p,
            "client": "browser",
            "account": p,
            "project": project,
            "destination": f"{project}:{client}",
            "revision": STRATEGY_BINDING_REVISION,
            "participant": participant or meta["participant"],
            "app": app or meta["app"],
        }

    def _setup_binding(self, setup: Mapping[str, Any], principal: str = "") -> dict[str, Any]:
        stored = self._principal(str(setup.get("principal") or ""))
        current = str(principal or "").strip()
        if current and stored != current:
            raise StrategyWorkspaceForbidden("This conversation belongs to another principal.")
        return self._binding(
            str(setup.get("project") or ""),
            str(setup.get("client") or ""),
            stored,
            participant=str(setup.get("participant") or ""),
            app=str(setup.get("app") or ""),
        )

    def _find_setup_by_handle(
        self, state: Mapping[str, Any], handle: str
    ) -> tuple[str, str, dict[str, Any]] | None:
        for pid in self.project_ids:
            row = state.get("projects", {}).get(pid) or {}
            for cid in self.client_ids:
                setup = (row.get("setups") or {}).get(cid)
                if isinstance(setup, dict) and str(setup.get("session_handle") or "") == handle:
                    return pid, cid, setup
        return None

    def _find_setup_by_handoff(
        self, state: Mapping[str, Any], handoff_key: str
    ) -> tuple[str, str, dict[str, Any]] | None:
        for pid in self.project_ids:
            row = state.get("projects", {}).get(pid) or {}
            for cid in self.client_ids:
                setup = (row.get("setups") or {}).get(cid)
                if isinstance(setup, dict) and str(setup.get("handoff_key") or "") == handoff_key:
                    return pid, cid, setup
        return None

    def _map_handle_error(self, exc: StrategyHandleError) -> StrategyWorkspaceError:
        status = int(getattr(exc, "status_code", 400) or 400)
        codes = {400: "invalid_request", 403: "forbidden", 404: "not_found", 409: "conflict", 410: "gone"}
        error = codes.get(status, "native_unavailable" if status >= 500 else "strategy_handle_error")
        return StrategyWorkspaceError(
            getattr(exc, "message", "") or "Strategy request failed.",
            status_code=status,
            error=error,
        )

    # -- project & shortcut operations -----------------------------------

    def select_project(self, project: str, *, expected_revision: str = "", principal: str = "") -> dict[str, Any]:
        pid = str(project or "").strip()
        if pid not in self.project_ids:
            raise StrategyWorkspaceError("Unknown strategy project.")

        def apply(state: dict[str, Any]) -> dict[str, Any]:
            if state.get("selected_project") == pid:
                return {"project": pid, "_noop": True}
            state["selected_project"] = pid
            return {"project": pid}

        return self._mutate(expected_revision, apply)

    def add_shortcut(
        self,
        project: str,
        client: str,
        original_handle: str,
        *,
        expected_revision: str = "",
        principal: str = "",
        title: str = "",
    ) -> dict[str, Any]:
        pid, cid = self._validate_project_client(project, client)
        handle = str(original_handle or "").strip()
        if not handle:
            raise StrategyWorkspaceError("An original conversation is required.")

        def apply(state: dict[str, Any]) -> dict[str, Any]:
            original = state["originals"].get(handle)
            if not isinstance(original, dict):
                raise StrategyWorkspaceNotFound("The selected original conversation is not available.")
            if str(original.get("client") or "") not in ("", cid):
                raise StrategyWorkspaceError("The selected original belongs to another client.")
            if not bool(original.get("verified", True)):
                raise StrategyWorkspaceError("The selected original could not be verified.")
            row = state["projects"][pid]
            for item in row.get("shortcuts") or []:
                if str(item.get("original_handle") or "") == handle:
                    return {
                        "shortcut": self._public_shortcut(item),
                        "duplicate": True,
                        "_noop": True,
                    }
            self._assert_original_not_elsewhere(state, pid, handle)
            current_setup = (row.get("setups") or {}).get(cid)
            if isinstance(current_setup, dict) and str(current_setup.get("original_handle") or "") == handle:
                return {
                    "shortcut": {
                        "id": "",
                        "client": cid,
                        "title": redact_strategy_text(str(original.get("title") or "")),
                        "app": str(original.get("app") or self.client_by_id[cid]["app"]),
                        "original_handle": handle,
                        "created_at": "",
                        "verified": True,
                    },
                    "duplicate": True,
                    "_noop": True,
                }
            item = {
                "id": new_opaque_handle(HANDOFF_KEY_PREFIX),
                "client": cid,
                "title": str(title or original.get("title") or "").strip() or "Private shortcut",
                "app": str(original.get("app") or self.client_by_id[cid]["app"]),
                "original_handle": handle,
                "created_at": _now_iso(),
                "verified": True,
            }
            row.setdefault("shortcuts", []).append(item)
            return {"shortcut": self._public_shortcut(item), "duplicate": False}

        return self._mutate(expected_revision, apply)

    def remove_shortcut(
        self,
        project: str,
        shortcut_id: str,
        *,
        expected_revision: str = "",
        principal: str = "",
    ) -> dict[str, Any]:
        pid = str(project or "").strip()
        if pid not in self.project_ids:
            raise StrategyWorkspaceError("Unknown strategy project.")
        sid = str(shortcut_id or "").strip()
        if not sid:
            raise StrategyWorkspaceError("A shortcut identifier is required.")

        def apply(state: dict[str, Any]) -> dict[str, Any]:
            row = state["projects"][pid]
            items = row.get("shortcuts") or []
            kept = [item for item in items if str(item.get("id") or "") != sid]
            if len(kept) == len(items):
                return {"removed": False, "_noop": True}
            row["shortcuts"] = kept
            return {"removed": True}

        return self._mutate(expected_revision, apply)

    def set_preferred(
        self,
        project: str,
        client: str,
        session_handle: str,
        *,
        expected_revision: str = "",
        principal: str = "",
    ) -> dict[str, Any]:
        pid, cid = self._validate_project_client(project, client)
        handle = str(session_handle or "").strip()

        def apply(state: dict[str, Any]) -> dict[str, Any]:
            row = state["projects"][pid]
            setup = (row.get("setups") or {}).get(cid)
            current = str((setup or {}).get("session_handle") or "") if isinstance(setup, dict) else ""
            if handle and handle != current:
                raise StrategyWorkspaceError("The preferred conversation must be the current setup.")
            preferred = row.setdefault("preferred", {})
            if str(preferred.get(cid) or "") == handle:
                return {"preferred": handle, "_noop": True}
            preferred[cid] = handle
            return {"preferred": handle}

        return self._mutate(expected_revision, apply)

    # -- originals & imports ---------------------------------------------

    def register_original(
        self,
        *,
        client: str,
        app: str = "",
        raw_session_id: str = "",
        title: str = "",
        directory: str = "",
        target_name: str = "",
        upstream_ref: str = "",
        host: str = "",
        source_thread: Mapping[str, Any] | None = None,
        project: str = "",
        verified: bool = True,
        eligible: bool = True,
        reason: str = "",
        updated_at: str = "",
    ) -> dict[str, Any]:
        cid = str(client or "").strip()
        if cid not in self.client_ids:
            raise StrategyWorkspaceError("Unknown strategy client.")
        meta = self.client_by_id[cid]
        app_value = str(app or meta["app"]).strip()
        raw: dict[str, Any] = {
            "raw_session_id": str(raw_session_id or "").strip(),
            "directory": str(directory or "").strip(),
            "target_name": str(target_name or "").strip(),
            "upstream_ref": str(upstream_ref or "").strip(),
        }
        if isinstance(source_thread, Mapping):
            raw["source_thread"] = dict(source_thread)
        title_value = str(title or "").strip()
        if not title_value and isinstance(source_thread, Mapping):
            title_value = str(source_thread.get("title") or "").strip()
        if cid == "opencode" and not raw["raw_session_id"]:
            raise StrategyWorkspaceError("A source session reference is required.")
        if cid == "agy":
            thread = raw.get("source_thread")
            if not isinstance(thread, dict) or not str(thread.get("thread_id") or "").strip():
                raise StrategyWorkspaceError("A source conversation reference is required.")
        digest = hashlib.sha256(
            json.dumps({"client": cid, "app": app_value, "raw": raw}, sort_keys=True, default=str).encode("utf-8")
        ).hexdigest()
        host_value = str(host or "").strip()
        project_value = str(project or "").strip()
        updated_at_value = str(updated_at or "").strip()
        reason_value = str(reason or "")

        def apply(state: dict[str, Any]) -> dict[str, Any]:
            for handle, item in state["originals"].items():
                if isinstance(item, dict) and str(item.get("digest") or "") == digest:
                    changed = False
                    # Re-scan refreshes mutable display/freshness metadata in place
                    # while keeping the opaque handle, created_at, and existing
                    # non-empty project assignment stable.
                    for field_name, incoming in (
                        ("title", title_value),
                        ("host", host_value),
                        ("updated_at", updated_at_value),
                    ):
                        if incoming and str(item.get(field_name) or "").strip() != incoming:
                            item[field_name] = incoming
                            changed = True
                    for field_name, incoming_bool in (
                        ("verified", bool(verified)),
                        ("eligible", bool(eligible)),
                    ):
                        if field_name not in item or bool(item.get(field_name)) != incoming_bool:
                            item[field_name] = incoming_bool
                            changed = True
                    if str(item.get("reason") or "") != reason_value:
                        item["reason"] = reason_value
                        changed = True
                    existing_project = str(item.get("project") or "").strip()
                    if not existing_project and project_value:
                        item["project"] = project_value
                        changed = True
                    result = {
                        "original": self._public_original(handle, item),
                        "duplicate": True,
                    }
                    if not changed:
                        result["_noop"] = True
                    return result
            handle = new_opaque_handle(HANDOFF_KEY_PREFIX)
            item = {
                "digest": digest,
                "client": cid,
                "app": app_value,
                "title": title_value,
                "host": str(host or "").strip(),
                "project": str(project or "").strip(),
                "verified": bool(verified),
                "eligible": bool(eligible),
                "reason": str(reason or ""),
                "raw": raw,
                "created_at": _now_iso(),
                "updated_at": str(updated_at or "").strip(),
            }
            state["originals"][handle] = item
            return {"original": self._public_original(handle, item), "duplicate": False}

        return self._mutate("", apply)

    def list_originals(self, *, client: str = "", project: str = "") -> dict[str, Any]:
        with self._lock:
            state = self._load_locked()
            items: list[dict[str, Any]] = []
            for handle, item in state["originals"].items():
                if not isinstance(item, dict):
                    continue
                if client and str(item.get("client") or "") != client:
                    continue
                if project and str(item.get("project") or "") not in ("", project):
                    continue
                items.append(self._public_original(handle, item))
            return {
                "ok": True,
                "available": True,
                "originals": items,
                "revision": str(state.get("revision") or ""),
            }

    def scan_originals(self, *, client: str = "", project: str = "") -> dict[str, Any]:
        if self._discovery is None:
            with self._lock:
                state = self._load_locked()
                return {
                    "ok": True,
                    "available": False,
                    "reason": "discovery_unavailable",
                    "originals": [],
                    "revision": str(state.get("revision") or ""),
                    "message": (
                        "No verified conversation discovery is configured. Open the conversation in its native app "
                        "and confirm a private shortcut from a verified original."
                    ),
                }
        found = list(self._discovery(client=client, project=project) or [])
        registered: list[dict[str, Any]] = []
        for row in found:
            if not isinstance(row, Mapping):
                continue
            try:
                out = self.register_original(
                    client=str(row.get("client") or client),
                    app=str(row.get("app") or ""),
                    raw_session_id=str(row.get("raw_session_id") or ""),
                    title=str(row.get("title") or ""),
                    directory=str(row.get("directory") or ""),
                    target_name=str(row.get("target_name") or ""),
                    upstream_ref=str(row.get("upstream_ref") or ""),
                    host=str(row.get("host") or ""),
                    source_thread=row.get("source_thread") if isinstance(row.get("source_thread"), Mapping) else None,
                    project=str(row.get("project") or ""),
                    verified=bool(row.get("verified", True)),
                    eligible=bool(row.get("eligible", True)),
                    reason=str(row.get("reason") or ""),
                    updated_at=str(row.get("updated_at") or row.get("updatedAt") or ""),
                )
            except StrategyWorkspaceError:
                continue
            registered.append(out["original"])
        return {
            "ok": True,
            "available": True,
            "originals": registered,
            "revision": self.snapshot().get("revision", ""),
        }

    def _assert_original_not_elsewhere(self, state: Mapping[str, Any], project: str, handle: str) -> None:
        for other_pid in self.project_ids:
            if other_pid == project:
                continue
            other = state.get("projects", {}).get(other_pid) or {}
            for item in other.get("shortcuts") or []:
                if str(item.get("original_handle") or "") == handle:
                    raise StrategyWorkspaceForbidden("The selected original is already linked to another project.")
            for cid2 in self.client_ids:
                entry = (other.get("setups") or {}).get(cid2)
                if isinstance(entry, dict) and str(entry.get("original_handle") or "") == handle:
                    raise StrategyWorkspaceForbidden("The selected original is already linked to another project.")

    def _opencode_source(self, original: Mapping[str, Any]) -> dict[str, Any]:
        from ..session_identity import normalize_strategy_app

        raw = original.get("raw") if isinstance(original.get("raw"), Mapping) else {}
        return {
            "raw_session_id": str(raw.get("raw_session_id") or ""),
            "title": str(original.get("title") or ""),
            "directory": str(raw.get("directory") or ""),
            "raw_target_name": str(raw.get("target_name") or self._opencode_target),
            "upstream_ref": str(raw.get("upstream_ref") or ""),
            "app": normalize_strategy_app(original.get("app")) or self.client_by_id["opencode"]["app"],
        }

    def _public_agy_preview(self, preview: Mapping[str, Any], original_handle: str) -> dict[str, Any]:
        source = preview.get("source") if isinstance(preview.get("source"), Mapping) else {}
        dest = preview.get("destination") if isinstance(preview.get("destination"), Mapping) else {}
        history = preview.get("history") if isinstance(preview.get("history"), Mapping) else {}
        coverage = {
            key: history.get(key)
            for key in ("total_messages", "covered_messages", "omitted_messages", "complete", "omitted_fields")
            if key in history
        }
        reasons: list[str] = []
        for item in history.get("omissions") or []:
            if isinstance(item, Mapping):
                reason = str(item.get("reason") or "").strip()
                if reason and reason not in reasons:
                    reasons.append(reason)
        omissions = reasons or list(HANDOFF_OMISSIONS)
        transfer = preview.get("native_transfer") if isinstance(preview.get("native_transfer"), Mapping) else {}
        public = {
            "source": {
                "host": redact_strategy_text(str(source.get("host") or "")),
                "app": str(source.get("app") or ""),
                "title": redact_strategy_text(str(source.get("title") or "")),
                "original_handle": original_handle,
                "kept_intact": True,
            },
            "destination": {
                "harness": str(dest.get("harness") or "agy-acp"),
                "scope": str(dest.get("scope") or "isolated-strategy"),
                "label": str(dest.get("label") or "Imported"),
                "imported": True,
            },
            "coverage": coverage,
            "omissions": omissions,
            "no_sync_notice": str(preview.get("no_sync_notice") or NO_SYNC_NOTICE),
            "native_transfer": {
                "programmatic_import": bool(transfer.get("programmatic_import", False)),
                "native_transfer_required": bool(transfer.get("native_transfer_required", True)),
            },
        }
        return _sanitize_public(public)

    def _setup_from_opencode_result(
        self,
        result: Mapping[str, Any],
        *,
        project: str,
        client: str,
        original_handle: str,
        original: Mapping[str, Any],
        principal: str,
    ) -> dict[str, Any]:
        meta = self.client_by_id[client]
        return {
            "client": client,
            "project": project,
            "participant": meta["participant"],
            "display": meta["display"],
            "app": str(result.get("app") or meta["app"]),
            "mode": "direct_resume",
            "session_handle": str(result.get("session_handle") or ""),
            "handoff_key": str(result.get("handoff_key") or ""),
            "title": str(result.get("title") or original.get("title") or ""),
            "imported": False,
            "native_only": False,
            "reason": "",
            "source": dict(result["source"]) if isinstance(result.get("source"), Mapping) else {},
            "coverage": dict(result["coverage"]) if isinstance(result.get("coverage"), Mapping) else {},
            "omissions": list(result.get("omissions") or []),
            "no_sync_notice": str(result.get("no_sync_notice") or NO_SYNC_NOTICE),
            "original_handle": original_handle,
            "principal": self._principal(principal),
            "updated_at": _now_iso(),
        }

    def preview_import(
        self,
        original_handle: str,
        *,
        project: str,
        client: str,
        expected_revision: str = "",
        principal: str = "",
        replace: bool = False,
    ) -> dict[str, Any]:
        pid, cid = self._validate_project_client(project, client)
        handle = str(original_handle or "").strip()
        if not handle:
            raise StrategyWorkspaceError("An original conversation is required.")
        # Reserve the mutation slot under the lock, release the lock across native
        # I/O, then commit under the same reservation (phase two in _mutate).
        reservation = f"import:{pid}:{cid}"
        with self._lock:
            state = self._load_locked()
            self._check_revision(state, expected_revision)
            original = state["originals"].get(handle)
            if not isinstance(original, dict):
                raise StrategyWorkspaceNotFound("The selected original conversation is not available.")
            if str(original.get("client") or "") not in ("", cid):
                raise StrategyWorkspaceError("The selected original belongs to another client.")
            orig_project = str(original.get("project") or "").strip()
            if orig_project and orig_project != pid:
                raise StrategyWorkspaceForbidden("The selected original belongs to another project.")
            if not bool(original.get("verified", True)) or not bool(original.get("eligible", True)):
                raise StrategyWorkspaceError(
                    str(original.get("reason") or "The selected original is not eligible for import.")
                )
            self._assert_original_not_elsewhere(state, pid, handle)
            existing = (state["projects"][pid].get("setups") or {}).get(cid)
            active_existing = isinstance(existing, dict) and bool(
                existing.get("session_handle") or existing.get("handoff_key") or existing.get("mode")
            )
            if active_existing:
                # A different principal may never replace (or probe) someone else's setup.
                self._setup_binding(existing, principal)
            if active_existing and not replace:
                raise StrategyWorkspaceError(
                    "Replacing the current conversation needs explicit confirmation.",
                    status_code=409,
                    error="replacement_confirmation_required",
                )
            original_copy = dict(original)
            self._reserve_mutation_locked(reservation)
        try:
            now = self._clock()
            if cid == "opencode":
                ready, reason = self._opencode_ready()
                if not ready:
                    raise StrategyWorkspaceUnavailable(
                        "OpenCode sessions are not configured for Strategy.", payload={"reason": reason}
                    )
                binding = self._binding(pid, cid, principal)
                source = self._opencode_source(original_copy)
                try:
                    result = self.session_service.establish_session(
                        binding,
                        source=source,
                        confirm=False,
                        app=source["app"],
                        raw_session_id=source["raw_session_id"],
                        title=source["title"],
                        directory=source["directory"],
                        raw_target_name=source["raw_target_name"],
                        upstream_ref=source["upstream_ref"],
                        now=now,
                    )
                except StrategyHandleError as exc:
                    raise self._map_handle_error(exc) from None
                except Exception as exc:
                    raise StrategyWorkspaceUnavailable(
                        "The native OpenCode adapter could not verify the selected conversation.",
                        payload={"reason": type(exc).__name__},
                    ) from None
                mode = str(result.get("mode") or "")
                if mode == "direct_resume":
                    setup = self._setup_from_opencode_result(
                        result,
                        project=pid,
                        client=cid,
                        original_handle=handle,
                        original=original_copy,
                        principal=principal,
                    )
                    releases: list[dict[str, Any]] = []

                    def apply_direct(state: dict[str, Any]) -> dict[str, Any]:
                        self._check_revision(state, expected_revision)
                        self._assert_original_not_elsewhere(state, pid, handle)
                        replaced = self._install_setup(
                            state,
                            pid,
                            cid,
                            setup,
                            replace=replace,
                            principal=principal,
                            releases=releases,
                        )
                        return {
                            "mode": "direct_resume",
                            "requires_confirmation": False,
                            "project": pid,
                            "client": cid,
                            "setup": self._public_setup(pid, cid, setup),
                            "replaced": replaced,
                        }

                    try:
                        out = self._mutate(expected_revision, apply_direct, reservation=reservation)
                    except Exception:
                        self._compensate_handle(str(setup.get("session_handle") or ""), binding)
                        raise
                    for previous in releases:
                        self._release_previous(previous, pid, cid, principal)
                    out.update(
                        {
                            "mode": "direct_resume",
                            "requires_confirmation": False,
                            "project": pid,
                            "client": cid,
                            "participant": setup["participant"],
                            "display": setup["display"],
                            "app": setup["app"],
                            "title": redact_strategy_text(setup["title"]),
                            "session_handle": setup["session_handle"],
                        }
                    )
                    return out
                if mode == "handoff_preview":
                    handoff_key = str(result.get("handoff_key") or "")
                    if not is_strategy_handle(handoff_key, HANDOFF_KEY_PREFIX):
                        raise StrategyWorkspaceUnavailable(
                            "The native adapter returned an unusable handoff reference.",
                            payload={"reason": "invalid_handoff_key"},
                        )
                    pending = {
                        "handoff_key": handoff_key,
                        "client": cid,
                        "project": pid,
                        "original_handle": handle,
                        "binding": binding,
                        "replace": bool(replace),
                        "principal": self._principal(principal),
                        "created_at": _now_iso(),
                        "source": dict(result["source"]) if isinstance(result.get("source"), Mapping) else {},
                        "destination": dict(result["destination"])
                        if isinstance(result.get("destination"), Mapping)
                        else {},
                        "coverage": dict(result["coverage"]) if isinstance(result.get("coverage"), Mapping) else {},
                        "omissions": list(result.get("omissions") or []),
                        "no_sync_notice": str(result.get("no_sync_notice") or NO_SYNC_NOTICE),
                    }

                    def apply_preview(state: dict[str, Any]) -> dict[str, Any]:
                        self._check_revision(state, expected_revision)
                        state["pending_imports"][handoff_key] = pending
                        return {"handoff_key": handoff_key, "project": pid, "client": cid}

                    out = self._mutate(expected_revision, apply_preview, reservation=reservation)
                    out.update(
                        {
                            "mode": "handoff_preview",
                            "requires_confirmation": True,
                            "handoff_key": handoff_key,
                            "source": pending["source"],
                            "destination": pending["destination"],
                            "coverage": pending["coverage"],
                            "omissions": pending["omissions"],
                            "no_sync_notice": pending["no_sync_notice"],
                            "project": pid,
                            "client": cid,
                            "participant": self.client_by_id[cid]["participant"],
                            "display": self.client_by_id[cid]["display"],
                            "app": self.client_by_id[cid]["app"],
                            "title": redact_strategy_text(str(original_copy.get("title") or "")),
                            "original_handle": handle,
                        }
                    )
                    return out
                raise StrategyWorkspaceUnavailable(
                    "The native adapter returned an unsupported import mode.",
                    payload={"reason": "unsupported_import_mode"},
                )

            agy = self._agy()
            if agy is None:
                raise StrategyWorkspaceUnavailable(
                    "Antigravity handoff is not available.",
                    payload={"reason": self._agy_error or "agy_handoff_unavailable"},
                )
            raw = original_copy.get("raw") if isinstance(original_copy.get("raw"), Mapping) else {}
            thread = raw.get("source_thread") if isinstance(raw.get("source_thread"), Mapping) else None
            if not isinstance(thread, dict):
                raise StrategyWorkspaceError("The selected original has no verified conversation content.")
            try:
                preview = agy.preview(
                    thread,
                    source_host=str(original_copy.get("host") or _local_hostname()),
                    source_app=str(original_copy.get("app") or self.client_by_id[cid]["app"]),
                    destination_target="",
                )
            except Exception as exc:
                raise StrategyWorkspaceUnavailable(
                    "Antigravity could not verify the selected conversation.",
                    payload={"reason": type(exc).__name__},
                ) from None
            if not isinstance(preview, Mapping):
                raise StrategyWorkspaceUnavailable(
                    "Antigravity returned an unusable preview.", payload={"reason": "invalid_preview"}
                )
            handoff_key = str(preview.get("handoff_key") or "")
            if not handoff_key:
                raise StrategyWorkspaceUnavailable(
                    "Antigravity returned an unusable handoff reference.",
                    payload={"reason": "invalid_handoff_key"},
                )
            public = self._public_agy_preview(preview, handle)
            pending = {
                "handoff_key": handoff_key,
                "client": cid,
                "project": pid,
                "original_handle": handle,
                "binding": self._binding(pid, cid, principal),
                "replace": bool(replace),
                "principal": self._principal(principal),
                "created_at": _now_iso(),
                "source": public["source"],
                "destination": public["destination"],
                "coverage": public["coverage"],
                "omissions": public["omissions"],
                "no_sync_notice": public["no_sync_notice"],
                "raw_preview": dict(preview),
            }

            def apply_agy_preview(state: dict[str, Any]) -> dict[str, Any]:
                self._check_revision(state, expected_revision)
                state["pending_imports"][handoff_key] = pending
                return {"handoff_key": handoff_key, "project": pid, "client": cid}

            out = self._mutate(expected_revision, apply_agy_preview, reservation=reservation)
            out.update(
                {
                    "mode": "handoff_preview",
                    "requires_confirmation": True,
                    "handoff_key": handoff_key,
                    "source": public["source"],
                    "destination": public["destination"],
                    "coverage": public["coverage"],
                    "omissions": public["omissions"],
                    "no_sync_notice": public["no_sync_notice"],
                    "native_transfer": public["native_transfer"],
                    "project": pid,
                    "client": cid,
                    "participant": self.client_by_id[cid]["participant"],
                    "display": self.client_by_id[cid]["display"],
                    "app": self.client_by_id[cid]["app"],
                    "title": redact_strategy_text(str(original_copy.get("title") or "")),
                    "original_handle": handle,
                }
            )
            return out
        finally:
            self._release_mutation(reservation)

    def confirm_import(
        self,
        handoff_key: str,
        *,
        expected_revision: str = "",
        principal: str = "",
        target_name: str = "",
        native_session_id: str = "",
        replace: bool | None = None,
    ) -> dict[str, Any]:
        key = str(handoff_key or "").strip()
        if not key:
            raise StrategyWorkspaceError("A handoff reference is required.")
        # Reserve the mutation slot under the lock, release the lock across native
        # I/O, then commit under the same reservation (phase two in _mutate).
        reservation = f"import:{key}"
        with self._lock:
            state = self._load_locked()
            pending = state["pending_imports"].get(key)
            if not isinstance(pending, dict):
                found = self._find_setup_by_handoff(state, key)
                if found is not None:
                    pid, cid, setup = found
                    self._setup_binding(setup, principal)
                    return {
                        "ok": True,
                        "mode": "handoff_complete",
                        "requires_confirmation": False,
                        "handoff_key": key,
                        "session_handle": str(setup.get("session_handle") or ""),
                        "idempotent_replay": True,
                        "reconciled": True,
                        "project": pid,
                        "client": cid,
                        "setup": self._public_setup(pid, cid, setup),
                        "revision": str(state.get("revision") or ""),
                        "strategy_sessions": self._public_snapshot(state),
                    }
                raise StrategyWorkspaceNotFound("This handoff is no longer available.")
            if self._principal(str(pending.get("principal") or "")) != self._principal(principal):
                raise StrategyWorkspaceForbidden("This handoff belongs to another principal.")
            self._check_revision(state, expected_revision)
            pending = dict(pending)
            original = state["originals"].get(str(pending.get("original_handle") or ""))
            if not isinstance(original, dict):
                raise StrategyWorkspaceNotFound("The selected original conversation is not available.")
            original_copy = dict(original)
            existing = (state["projects"][str(pending.get("project") or "")].get("setups") or {}).get(
                str(pending.get("client") or "")
            )
            active_existing = isinstance(existing, dict) and bool(
                existing.get("session_handle") or existing.get("handoff_key") or existing.get("mode")
            )
            if active_existing:
                # A different principal may never replace (or probe) someone else's setup.
                self._setup_binding(existing, principal)
            effective_replace = bool(pending.get("replace")) if replace is None else bool(replace)
            if active_existing and not effective_replace:
                raise StrategyWorkspaceError(
                    "Replacing the current conversation needs explicit confirmation.",
                    status_code=409,
                    error="replacement_confirmation_required",
                )
            cid = str(pending.get("client") or "")
            pid = str(pending.get("project") or "")
            pending_principal = self._principal(principal)
            self._reserve_mutation_locked(reservation)
        try:
            now = self._clock()
            if cid == "opencode":
                ready, reason = self._opencode_ready()
                if not ready:
                    raise StrategyWorkspaceUnavailable(
                        "OpenCode sessions are not configured for Strategy.", payload={"reason": reason}
                    )
                binding = pending.get("binding")
                if not isinstance(binding, Mapping):
                    binding = self._binding(pid, cid, pending_principal)
                source = self._opencode_source(original_copy)
                try:
                    result = self.session_service.establish_session(
                        binding,
                        source=source,
                        confirm=True,
                        handoff_key=key,
                        app=source["app"],
                        raw_session_id=source["raw_session_id"],
                        title=source["title"],
                        directory=source["directory"],
                        raw_target_name=source["raw_target_name"],
                        upstream_ref=source["upstream_ref"],
                        now=now,
                    )
                except StrategyHandleError as exc:
                    raise self._map_handle_error(exc) from None
                except Exception as exc:
                    raise StrategyWorkspaceUnavailable(
                        "The native OpenCode import did not complete.",
                        payload={"reason": type(exc).__name__},
                    ) from None
                mode = str(result.get("mode") or "")
                if mode == "handoff_preview":
                    with self._lock:
                        state = self._load_locked()
                    return {
                        "ok": True,
                        "mode": "handoff_preview",
                        "requires_confirmation": True,
                        "handoff_key": key,
                        "project": pid,
                        "client": cid,
                        "revision": str(state.get("revision") or ""),
                        "strategy_sessions": self._public_snapshot(state),
                    }
                if mode != "handoff_complete":
                    raise StrategyWorkspaceUnavailable(
                        "The native OpenCode import did not complete.",
                        payload={"reason": "unsupported_import_mode"},
                    )
                setup = self._setup_from_opencode_result(
                    result,
                    project=pid,
                    client=cid,
                    original_handle=str(pending.get("original_handle") or ""),
                    original=original_copy,
                    principal=pending_principal,
                )
                setup["mode"] = "handoff_complete"
                setup["imported"] = True
                releases: list[dict[str, Any]] = []

                def apply_opencode(state: dict[str, Any]) -> dict[str, Any]:
                    self._check_revision(state, expected_revision)
                    pending_now = state["pending_imports"].pop(key, None)
                    if not isinstance(pending_now, dict):
                        raise StrategyWorkspaceStaleRevision(
                            "This handoff was already finalized. Refresh the workspace.",
                            payload={"current_revision": str(state.get("revision") or "")},
                        )
                    replaced = self._install_setup(
                        state,
                        pid,
                        cid,
                        setup,
                        replace=effective_replace,
                        principal=pending_principal,
                        releases=releases,
                    )
                    return {
                        "mode": "handoff_complete",
                        "requires_confirmation": False,
                        "handoff_key": key,
                        "session_handle": setup["session_handle"],
                        "project": pid,
                        "client": cid,
                        "setup": self._public_setup(pid, cid, setup),
                        "replaced": replaced,
                        "imported": int(result.get("imported") or 0),
                        "skipped": int(result.get("skipped") or 0),
                        "source": setup["source"],
                        "destination": dict(result["destination"])
                        if isinstance(result.get("destination"), Mapping)
                        else {},
                        "coverage": setup["coverage"],
                        "omissions": setup["omissions"],
                        "no_sync_notice": setup["no_sync_notice"],
                    }

                try:
                    out = self._mutate(expected_revision, apply_opencode, reservation=reservation)
                except Exception:
                    self._compensate_handle(str(setup.get("session_handle") or ""), binding)
                    raise
                for previous in releases:
                    self._release_previous(previous, pid, cid, pending_principal)
                out.update(
                    {
                        "participant": setup["participant"],
                        "display": setup["display"],
                        "app": setup["app"],
                        "title": redact_strategy_text(setup["title"]),
                        "idempotent_replay": bool(result.get("idempotent_replay")),
                        "reconciled": bool(result.get("reconciled")),
                    }
                )
                return out

            agy = self._agy()
            if agy is None:
                raise StrategyWorkspaceUnavailable(
                    "Antigravity handoff is not available.",
                    payload={"reason": self._agy_error or "agy_handoff_unavailable"},
                )
            raw = original_copy.get("raw") if isinstance(original_copy.get("raw"), Mapping) else {}
            thread = raw.get("source_thread") if isinstance(raw.get("source_thread"), Mapping) else None
            if not isinstance(thread, dict):
                raise StrategyWorkspaceError("The selected original has no verified conversation content.")
            raw_preview = pending.get("raw_preview")
            if not isinstance(raw_preview, Mapping):
                raise StrategyWorkspaceUnavailable(
                    "The handoff preview is no longer available.", payload={"reason": "missing_preview"}
                )
            effective_native_sid = str(native_session_id or "").strip()
            if not effective_native_sid:
                effective_native_sid = str(raw.get("raw_session_id") or "").strip()
            if not effective_native_sid:
                effective_native_sid = str(thread.get("thread_id") or "").strip()
            try:
                result = self._run_agy(
                    agy.confirm(
                        dict(raw_preview),
                        source_thread=dict(thread),
                        target_name=str(target_name or ""),
                        native_session_id=effective_native_sid,
                    )
                )
            except Exception as exc:
                raise StrategyWorkspaceUnavailable(
                    "Antigravity could not complete the one-time import.",
                    payload={"reason": type(exc).__name__},
                ) from None
            if not isinstance(result, Mapping):
                raise StrategyWorkspaceUnavailable(
                    "Antigravity returned an unusable import result.", payload={"reason": "invalid_result"}
                )
            setup = {
                "client": "agy",
                "project": pid,
                "participant": self.client_by_id["agy"]["participant"],
                "display": self.client_by_id["agy"]["display"],
                "app": self.client_by_id["agy"]["app"],
                "mode": "handoff_complete",
                "session_handle": "",
                "handoff_key": key,
                "title": str((pending.get("source") or {}).get("title") or original_copy.get("title") or ""),
                "imported": True,
                "native_only": False,
                "reason": "",
                "source": pending.get("source") if isinstance(pending.get("source"), Mapping) else {},
                "coverage": pending.get("coverage") if isinstance(pending.get("coverage"), Mapping) else {},
                "omissions": list(pending.get("omissions") or []),
                "no_sync_notice": str(pending.get("no_sync_notice") or NO_SYNC_NOTICE),
                "original_handle": str(pending.get("original_handle") or ""),
                "principal": self._principal(pending_principal),
                "updated_at": _now_iso(),
            }

            releases: list[dict[str, Any]] = []
            def apply_agy(state: dict[str, Any]) -> dict[str, Any]:
                self._check_revision(state, expected_revision)
                pending_now = state["pending_imports"].pop(key, None)
                if not isinstance(pending_now, dict):
                    raise StrategyWorkspaceStaleRevision(
                        "This handoff was already finalized. Refresh the workspace.",
                        payload={"current_revision": str(state.get("revision") or "")},
                    )
                replaced = self._install_setup(
                    state,
                    pid,
                    cid,
                    setup,
                    replace=effective_replace,
                    principal=pending_principal,
                    releases=releases,
                )
                return {
                    "mode": "handoff_complete",
                    "requires_confirmation": False,
                    "handoff_key": key,
                    "session_handle": "",
                    "project": pid,
                    "client": cid,
                    "setup": self._public_setup(pid, cid, setup),
                    "replaced": replaced,
                    "imported": True,
                    "skipped": 0,
                    "source": setup["source"],
                    "destination": pending.get("destination")
                    if isinstance(pending.get("destination"), Mapping)
                    else {},
                    "coverage": setup["coverage"],
                    "omissions": setup["omissions"],
                    "no_sync_notice": setup["no_sync_notice"],
                }

            out = self._mutate(expected_revision, apply_agy, reservation=reservation)
            for previous in releases:
                self._release_previous(previous, pid, cid, pending_principal)
            out.update(
                {
                    "participant": setup["participant"],
                    "display": setup["display"],
                    "app": setup["app"],
                    "title": redact_strategy_text(setup["title"]),
                    "idempotent_replay": False,
                    "reconciled": False,
                }
            )
            return out
        finally:
            self._release_mutation(reservation)

    def _release_previous(
        self,
        previous: Mapping[str, Any],
        project: str,
        client: str,
        principal: str,
    ) -> None:
        handle = str(previous.get("session_handle") or "")
        if not handle or client != "opencode" or self.session_service is None:
            return
        try:
            caller = self._setup_binding(previous, principal)
            self.session_service.unlink_session(handle, caller=caller, reason="replaced")
        except StrategyHandleError as exc:
            if isinstance(exc, (StrategyHandleNotFound, StrategyHandleGone)):
                return
            raise self._map_handle_error(exc) from None
        except Exception as exc:
            raise StrategyWorkspaceUnavailable(
                "The previous conversation could not be released.",
                payload={"reason": type(exc).__name__},
            ) from None

    def _compensate_handle(self, handle: str, binding: Mapping[str, Any] | None) -> None:
        """Best-effort cleanup of a handle created by a mutation that failed to commit."""
        if not handle or self.session_service is None or not isinstance(binding, Mapping):
            return
        try:
            self.session_service.unlink_session(str(handle), caller=dict(binding), reason="compensation")
        except Exception:
            pass

    def _install_setup(
        self,
        state: dict[str, Any],
        project: str,
        client: str,
        setup: dict[str, Any],
        *,
        replace: bool,
        principal: str,
        releases: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any] | None:
        row = state["projects"][project]
        setups = row.setdefault("setups", {})
        previous = setups.get(client)
        active_previous = (
            previous
            if isinstance(previous, dict)
            and (previous.get("session_handle") or previous.get("handoff_key") or previous.get("mode"))
            else None
        )
        replaced_public: dict[str, Any] | None = None
        if active_previous is not None:
            self._setup_binding(active_previous, principal)
            if not replace:
                raise StrategyWorkspaceError(
                    "Replacing the current conversation needs explicit confirmation.",
                    status_code=409,
                    error="replacement_confirmation_required",
                )
            auth = {
                "participant": active_previous.get("participant") or self.client_by_id[client]["participant"],
                "display": active_previous.get("display") or self.client_by_id[client]["display"],
                "client": client,
                "title": active_previous.get("title") or "",
                "session_handle": active_previous.get("session_handle") or "",
                "handoff_key": active_previous.get("handoff_key") or "",
                "replaced_at": _now_iso(),
                "replaced_by": setup.get("title") or "",
                "source": active_previous.get("source")
                if isinstance(active_previous.get("source"), Mapping)
                else {},
                "origin": active_previous.get("mode") or "replaced",
            }
            row.setdefault("authorship", []).append(auth)
            replaced_public = self._public_authorship(auth)
            if releases is not None:
                releases.append(dict(active_previous))
        setups[client] = setup
        preferred = row.setdefault("preferred", {})
        preferred[client] = str(setup.get("session_handle") or "")
        return replaced_public

    def cancel_import(
        self,
        handoff_key: str,
        *,
        expected_revision: str = "",
        principal: str = "",
    ) -> dict[str, Any]:
        key = str(handoff_key or "").strip()
        if not key:
            raise StrategyWorkspaceError("A handoff reference is required.")
        reservation = f"cancel:{key}"
        with self._lock:
            state = self._load_locked()
            pending = state["pending_imports"].get(key)
            if not isinstance(pending, dict):
                found = self._find_setup_by_handoff(state, key)
                if found is not None:
                    self._setup_binding(found[2], principal)
                    raise StrategyWorkspaceError(
                        "A completed handoff cannot be cancelled.",
                        status_code=409,
                        error="conflict",
                    )
                raise StrategyWorkspaceNotFound("This handoff is no longer available.")
            if self._principal(str(pending.get("principal") or "")) != self._principal(principal):
                raise StrategyWorkspaceForbidden("This handoff belongs to another principal.")
            self._check_revision(state, expected_revision)
            pending = dict(pending)
            self._reserve_mutation_locked(reservation)
        try:
            if str(pending.get("client") or "") == "opencode" and self.session_service is not None:
                binding = pending.get("binding")
                if isinstance(binding, Mapping):
                    try:
                        self.session_service.cancel_handoff(key, binding=binding)
                    except StrategyHandleError as exc:
                        if not isinstance(exc, StrategyHandleNotFound):
                            raise self._map_handle_error(exc) from None

            def apply(state: dict[str, Any]) -> dict[str, Any]:
                self._check_revision(state, expected_revision)
                removed = state["pending_imports"].pop(key, None)
                return {
                    "mode": "handoff_cancelled",
                    "handoff_key": key,
                    "cancelled": True,
                    "removed": removed is not None,
                }

            out = self._mutate(expected_revision, apply, reservation=reservation)
            out.update({"mode": "handoff_cancelled", "handoff_key": key, "cancelled": True})
            return out
        finally:
            self._release_mutation(reservation)

    def unlink(
        self,
        project: str,
        client: str,
        *,
        expected_revision: str = "",
        principal: str = "",
    ) -> dict[str, Any]:
        pid, cid = self._validate_project_client(project, client)
        reservation = f"unlink:{pid}:{cid}"
        with self._lock:
            state = self._load_locked()
            self._check_revision(state, expected_revision)
            setup = (state["projects"][pid].get("setups") or {}).get(cid)
            if not isinstance(setup, dict) or not (
                setup.get("session_handle") or setup.get("handoff_key") or setup.get("mode")
            ):
                return {
                    "ok": True,
                    "unlinked": False,
                    "already_gone": True,
                    "native_history_deleted": False,
                    "revision": str(state.get("revision") or ""),
                    "strategy_sessions": self._public_snapshot(state),
                }
            setup = dict(setup)
            # Verify ownership for every client (including agy setups) before any
            # native side effect or state change.
            caller = self._setup_binding(setup, principal)
            self._reserve_mutation_locked(reservation)
        try:
            already_gone = False
            if cid == "opencode" and setup.get("session_handle") and self.session_service is not None:
                try:
                    result = self.session_service.unlink_session(
                        str(setup["session_handle"]), caller=caller, reason="unlinked"
                    )
                    already_gone = bool(result.get("already_gone"))
                except StrategyWorkspaceForbidden:
                    raise
                except StrategyHandleError as exc:
                    if isinstance(exc, (StrategyHandleNotFound, StrategyHandleGone)):
                        already_gone = True
                    else:
                        raise self._map_handle_error(exc) from None
                except Exception as exc:
                    raise StrategyWorkspaceUnavailable(
                        "The conversation could not be unlinked.",
                        payload={"reason": type(exc).__name__},
                    ) from None

            def apply(state: dict[str, Any]) -> dict[str, Any]:
                self._check_revision(state, expected_revision)
                row = state["projects"][pid]
                setups = row.setdefault("setups", {})
                if not isinstance(setups.get(cid), dict):
                    return {"unlinked": False, "already_gone": True, "_noop": True}
                setups.pop(cid, None)
                preferred = row.setdefault("preferred", {})
                preferred.pop(cid, None)
                return {
                    "unlinked": True,
                    "already_gone": already_gone,
                    "native_history_deleted": False,
                }

            out = self._mutate(expected_revision, apply, reservation=reservation)
            out["native_history_deleted"] = False
            return out
        finally:
            self._release_mutation(reservation)

    def replace_setup(
        self,
        project: str,
        client: str,
        *,
        original_handle: str = "",
        handoff_key: str = "",
        confirm: bool = False,
        expected_revision: str = "",
        expected_session_handle: str = "",
        principal: str = "",
        target_name: str = "",
        native_session_id: str = "",
    ) -> dict[str, Any]:
        pid, cid = self._validate_project_client(project, client)
        if confirm is not True:
            raise StrategyWorkspaceError(
                "Replacing a conversation requires explicit confirmation.",
                status_code=400,
                error="confirmation_required",
            )
        with self._lock:
            state = self._load_locked()
            self._check_revision(state, expected_revision, required=True)
            setup = (state["projects"][pid].get("setups") or {}).get(cid)
            current_handle = str((setup or {}).get("session_handle") or "") if isinstance(setup, dict) else ""
            expected_handle = str(expected_session_handle or "").strip()
            if expected_handle and expected_handle != current_handle:
                raise StrategyWorkspaceStaleRevision(
                    "The current conversation changed. Refresh before replacing it.",
                    payload={
                        "current_revision": str(state.get("revision") or ""),
                        "strategy_sessions": self._public_snapshot(state),
                    },
                )
        if handoff_key:
            return self.confirm_import(
                handoff_key,
                expected_revision=expected_revision,
                principal=principal,
                target_name=target_name,
                native_session_id=native_session_id,
                replace=True,
            )
        handle = str(original_handle or "").strip()
        if not handle:
            raise StrategyWorkspaceError("An original conversation is required.")
        return self.preview_import(
            handle,
            project=pid,
            client=cid,
            expected_revision=expected_revision,
            principal=principal,
            replace=True,
        )

    # -- consent-scoped shares -------------------------------------------

    def preview_share(
        self,
        *,
        project: str = "",
        client: str = "",
        finding: str = "",
        recipients: Iterable[str] = (),
        artifact_id: str = "",
        topic_id: str = "",
        position: str = "",
        model: str = "",
        sender_role: str = "",
        app: str = "",
        expected_revision: str = "",
        principal: str = "",
    ) -> dict[str, Any]:
        clean_finding = redact_strategy_text(str(finding or "").strip())
        if not clean_finding:
            raise StrategyWorkspaceError("A finding is required to share.")
        clean_position = str(position or "").strip().lower()
        if clean_position and clean_position not in STRATEGY_SHARE_POSITIONS:
            raise StrategyWorkspaceError(
                "Unknown share stance.", status_code=400, error="invalid_position"
            )
        clean_recipients: list[str] = []
        seen: set[str] = set()
        for item in recipients or ():
            role = str(item or "").strip()
            if not role or role in seen:
                continue
            seen.add(role)
            clean_recipients.append(role)
        if not clean_recipients:
            raise StrategyWorkspaceError("Select at least one recipient.")
        if len(clean_recipients) > 6:
            raise StrategyWorkspaceError("At most six recipients can receive a shared request.")
        cid = str(client or "").strip()
        meta = self.client_by_id.get(cid) if cid else None
        resolved_role = str(sender_role or "").strip() or (
            str(meta.get("participant") or "").strip() if meta else ""
        ) or cid
        resolved_app = str(app or "").strip() or (
            str(meta.get("app") or "").strip() if meta else ""
        )
        share_key = new_opaque_handle(HANDOFF_KEY_PREFIX)
        pending = {
            "share_key": share_key,
            "project": str(project or "").strip(),
            "client": cid,
            "finding": clean_finding,
            "recipients": clean_recipients,
            "artifact_id": str(artifact_id or "").strip(),
            "topic_id": str(topic_id or "").strip(),
            "position": clean_position,
            "model": _share_clean_model(model),
            "sender_role": resolved_role,
            "app": resolved_app,
            "principal": self._principal(principal),
            "created_at": _now_iso(),
            "status": "preview",
            "standing_subscription": False,
        }

        def apply(state: dict[str, Any]) -> dict[str, Any]:
            self._check_revision(state, expected_revision)
            state["shares"][share_key] = pending
            return {"share_key": share_key}

        out = self._mutate(expected_revision, apply)
        out.update(
            {
                "share_key": share_key,
                "consent_required": True,
                "standing_subscription": False,
                "finding": clean_finding,
                "recipients": clean_recipients,
                "project": pending["project"],
                "client": pending["client"],
                "artifact_id": pending["artifact_id"],
                "topic_id": pending["topic_id"],
                "position": clean_position,
                "message": (
                    "Confirm once to share this finding with the selected recipients. "
                    "No standing subscription is created."
                ),
            }
        )
        return out

    def _normalize_share_roles(self, value: Any) -> list[str]:
        roles: list[str] = []
        if isinstance(value, Mapping):
            value = value.get("roles") or value.get("participants") or value.get("invited_to") or []
        if isinstance(value, str):
            value = value.split(",")
        if not isinstance(value, (list, tuple, set)):
            return roles
        for item in value:
            if isinstance(item, Mapping):
                item = (
                    item.get("role")
                    or item.get("recipient")
                    or item.get("id")
                    or item.get("participant")
                    or ""
                )
            role = str(item or "").strip()
            if role and role not in roles:
                roles.append(role)
        return roles

    def _project_slot_tokens(self) -> list[tuple[str, str]]:
        return _share_project_tokens(self.projects)

    def _client_slot_tokens(self, state: Mapping[str, Any] | None = None) -> dict[str, set[str]]:
        return _share_client_slot_tokens(self.cfg, self.clients, self.projects, state=state)

    def _match_client_slot(self, part: str, client_tokens: Mapping[str, set[str]]) -> str:
        return _share_match_client_slot(part, client_tokens)

    def _split_recipient_project(
        self, rec: str, project_tokens: list[tuple[str, str]]
    ) -> tuple[str, str]:
        return _share_split_recipient_project(rec, project_tokens)

    def _resolve_recipient_slot(
        self,
        recipient: str,
        *,
        default_project: str = "",
        state: Mapping[str, Any] | None = None,
    ) -> tuple[str, str] | None:
        return _share_resolve_recipient_slot(
            self.cfg,
            self.projects,
            recipient,
            default_project=default_project,
            state=state,
        )

    def _share_active_setup(
        self,
        state: Mapping[str, Any],
        project: str,
        client: str,
        principal: str,
    ) -> dict[str, Any] | None:
        projects = state.get("projects") if isinstance(state.get("projects"), Mapping) else {}
        row = projects.get(project) if isinstance(projects, Mapping) else None
        setups = row.get("setups") if isinstance(row, Mapping) else None
        setup = setups.get(client) if isinstance(setups, Mapping) else None
        if not isinstance(setup, Mapping):
            return None
        if self._principal(str(setup.get("principal") or "")) != self._principal(principal):
            return None
        if client == "opencode":
            if not str(setup.get("session_handle") or "").strip():
                return None
        elif client == "agy":
            if not str(setup.get("handoff_key") or "").strip():
                return None
        else:
            return None
        return dict(setup)

    def _share_canonical_sender(self, share: Mapping[str, Any]) -> str:
        sender = str(share.get("sender_role") or share.get("role") or "").strip()
        cid = str(share.get("client") or "").strip()
        if not sender:
            meta = self.client_by_id.get(cid) if cid else None
            if meta:
                sender = str(meta.get("participant") or cid).strip()
        return _share_canonical_sender_role(
            self.cfg,
            self.projects,
            share.get("project"),
            sender,
            client=cid,
        )

    def _share_dispatch_prompt(
        self,
        share: Mapping[str, Any],
        *,
        topic_id: str,
        round_key: str,
    ) -> str:
        sender = self._share_canonical_sender(share) or str(
            share.get("sender_role")
            or share.get("role")
            or share.get("client")
            or "strategy"
        ).strip()
        project = str(share.get("project") or "").strip()
        finding = str(share.get("finding") or "").strip()
        heading = f"Strategy share from {sender}"
        if project:
            heading += f" ({project})"
        return "\n".join(
            [
                f"{heading}:",
                f"Finding: {finding}",
                f"Beads topic: {topic_id}",
                f"Round: {round_key}",
                "Please author your own independent response on that Beads topic and round.",
            ]
        )

    def _share_error_reason(self, exc: Exception) -> str:
        raw = ""
        if isinstance(exc, StrategyWorkspaceError):
            raw = str((exc.payload or {}).get("reason") or exc.message or exc.error or "").strip()
        elif isinstance(exc, StrategyHandleError):
            raw = str(getattr(exc, "public_message", "") or getattr(exc, "code", "") or "").strip()
        else:
            raw = str(exc or "").strip()
        clean = redact_strategy_text(raw).strip()
        return clean or type(exc).__name__ or "dispatch_failed"

    def _dispatch_share_prompt(
        self,
        client: str,
        setup: Mapping[str, Any],
        text: str,
        *,
        principal: str,
        idempotency_key: str,
    ) -> tuple[bool, str]:
        try:
            if client == "opencode":
                handle = str(setup.get("session_handle") or "").strip()
                if not handle:
                    return False, "recipient_not_connected"
                result = self.send_prompt(
                    handle,
                    text,
                    principal=principal,
                    idempotency_key=idempotency_key,
                )
            elif client == "agy":
                handoff_key = str(setup.get("handoff_key") or "").strip()
                if not handoff_key:
                    return False, "recipient_not_connected"
                result = self.agy_prompt(
                    handoff_key,
                    text,
                    principal=principal,
                    idempotency_key=idempotency_key,
                )
            else:
                return False, "recipient_not_connected"
        except Exception as exc:
            return False, self._share_error_reason(exc)
        if isinstance(result, Mapping) and result.get("ok") is False:
            return False, "dispatch_failed"
        return True, ""

    def _build_share_recipient_statuses(
        self,
        share: Mapping[str, Any],
        invited_to: list[str],
        *,
        topic_id: str,
        round_key: str,
        principal: str,
        round_keys: Mapping[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        with self._lock:
            state = self._load_locked()
        default_project = str(share.get("project") or "").strip()
        share_key = str(share.get("share_key") or "")
        rows: list[dict[str, Any]] = []
        for role in invited_to:
            row_round_key = _share_round_key_for(role, round_keys, round_key)
            row: dict[str, Any] = {
                "recipient": role,
                "role": role,
                "status": "invited",
                "published": True,
                "invited": True,
                "delivered": False,
                "answered": False,
                "reason": "recipient_not_connected",
                "error": "",
                "slot": "",
                "round_key": row_round_key,
                "reply_summary": "",
            }
            slot = self._resolve_recipient_slot(
                role, default_project=default_project, state=state
            )
            if slot is None:
                rows.append(row)
                continue
            project, client = slot
            row["slot"] = f"{project}:{client}"
            setup = self._share_active_setup(state, project, client, principal)
            if setup is None:
                rows.append(row)
                continue
            text = self._share_dispatch_prompt(
                share, topic_id=topic_id, round_key=row_round_key or round_key
            )
            idem = f"share:{share_key}:{role}"
            ok, reason = self._dispatch_share_prompt(
                client,
                setup,
                text,
                principal=principal,
                idempotency_key=idem,
            )
            if ok:
                row.update(
                    {
                        "status": "delivered",
                        "delivered": True,
                        "reason": "",
                        "error": "",
                    }
                )
            else:
                row.update(
                    {
                        "status": "failed",
                        "delivered": False,
                        "reason": reason,
                        "error": reason,
                    }
                )
            rows.append(row)
        return rows

    def _share_receipt_view(
        self,
        key: str,
        share: Mapping[str, Any],
        receipt: Mapping[str, Any] | None,
        *,
        idempotent_replay: bool = False,
    ) -> dict[str, Any]:
        stored = dict(receipt) if isinstance(receipt, Mapping) else {}
        recipients = [str(x) for x in (share.get("recipients") or [])]
        statuses = [
            dict(x)
            for x in (
                stored.get("recipient_statuses")
                or share.get("recipient_statuses")
                or []
            )
            if isinstance(x, Mapping)
        ]
        invited_to = [
            str(x)
            for x in (stored.get("invited_to") or share.get("invited_to") or recipients)
        ]
        delivered_to = [
            str(x)
            for x in (stored.get("delivered_to") or share.get("delivered_to") or [])
        ]
        answered_by = [
            str(x)
            for x in (stored.get("answered_by") or share.get("answered_by") or [])
        ]
        topic_id = str(stored.get("topic_id") or share.get("topic_id") or "")
        round_key = str(stored.get("round_key") or share.get("round_key") or "")
        round_keys = _share_round_key_map(stored.get("round_keys"))
        if not round_keys:
            round_keys = _share_round_key_map(share.get("round_keys"))
        if not round_keys and round_key:
            round_keys = {role: round_key for role in invited_to}
        capture_key = str(stored.get("capture_key") or "")
        published = bool(stored.get("published", share.get("published", True)))
        out: dict[str, Any] = {
            "share_key": key,
            "shared": True,
            "published": published,
            "recipients": recipients,
            "invited_to": invited_to,
            "delivered": len(delivered_to),
            "delivered_to": delivered_to,
            "answered_by": answered_by,
            "topic_id": topic_id,
            "round_key": round_key,
            "round_keys": round_keys,
            "capture_revision": str(stored.get("revision") or ""),
            "recipient_statuses": statuses,
            "receipt": stored,
            "idempotent_replay": bool(idempotent_replay),
            "standing_subscription": False,
        }
        if capture_key:
            out["capture_key"] = capture_key
        return out

    def confirm_share(
        self,
        share_key: str,
        *,
        consent: bool = False,
        expected_revision: str = "",
        principal: str = "",
    ) -> dict[str, Any]:
        key = str(share_key or "").strip()
        if not key:
            raise StrategyWorkspaceError("A share preview is required.")
        if consent is not True:
            raise StrategyWorkspaceError(
                "Sharing requires explicit consent.", status_code=400, error="consent_required"
            )

        reservation = f"share:{key}"
        with self._lock:
            state = self._load_locked()
            self._check_revision(state, expected_revision)
            share = state["shares"].get(key)
            if not isinstance(share, dict):
                raise StrategyWorkspaceNotFound("This share preview is no longer available.")
            if self._principal(str(share.get("principal") or "")) != self._principal(principal):
                raise StrategyWorkspaceForbidden("This share preview belongs to another principal.")
            already = str(share.get("status") or "") == "confirmed"
            share_copy = dict(share)
            if not already:
                self._reserve_mutation_locked(reservation)

        if already:

            def replay(state: dict[str, Any]) -> dict[str, Any]:
                self._check_revision(state, expected_revision)
                share = state["shares"].get(key)
                if not isinstance(share, dict):
                    raise StrategyWorkspaceNotFound("This share preview is no longer available.")
                if self._principal(str(share.get("principal") or "")) != self._principal(principal):
                    raise StrategyWorkspaceForbidden("This share preview belongs to another principal.")
                stored = dict(share.get("receipt") or {})
                out = self._share_receipt_view(key, share, stored, idempotent_replay=True)
                out["_noop"] = True
                return out

            out = self._mutate(expected_revision, replay)
            out["capture_revision"] = str((out.get("receipt") or {}).get("revision") or "")
            out["shared"] = True
            out["standing_subscription"] = False
            return out

        delivery_receipt: dict[str, Any] = {}
        try:
            if self._share_deliverer is None:
                raise StrategyWorkspaceUnavailable(
                    "Sharing is not configured for this deployment.",
                    payload={"reason": "delivery_failed"},
                )
            try:
                delivered = self._share_deliverer(dict(share_copy))
            except StrategyWorkspaceError:
                raise
            except Exception:
                raise StrategyWorkspaceUnavailable(
                    "The shared finding could not be delivered.",
                    payload={"reason": "delivery_failed"},
                ) from None
            if not isinstance(delivered, Mapping) or delivered.get("ok") is False:
                raise StrategyWorkspaceUnavailable(
                    "The shared finding could not be delivered.",
                    payload={"reason": "delivery_failed"},
                )
            topic_id = str(delivered.get("topic_id") or share_copy.get("topic_id") or "")
            round_key = str(delivered.get("round_key") or "")
            round_keys = _share_round_key_map(delivered.get("round_keys"))
            raw_invited = delivered.get("invited_to")
            invited_to = (
                self._normalize_share_roles(raw_invited)
                if raw_invited is not None
                else []
            )
            if not invited_to:
                invited_to = [str(x) for x in (share_copy.get("recipients") or [])]
            if not round_key and round_keys:
                round_key = next(iter(round_keys.values()))
            if not round_keys and round_key:
                round_keys = {role: round_key for role in invited_to}
            for role in invited_to:
                if role not in round_keys and round_key:
                    round_keys.setdefault(role, round_key)
            statuses = self._build_share_recipient_statuses(
                share_copy,
                invited_to,
                topic_id=topic_id,
                round_key=round_key,
                principal=principal,
                round_keys=round_keys,
            )
            delivered_to = [
                str(row.get("recipient") or "")
                for row in statuses
                if row.get("delivered")
            ]
            answered_by: list[str] = []
            capture_key = str(delivered.get("capture_key") or delivered.get("key") or "")
            delivery_receipt = {
                "topic_id": topic_id,
                "round_key": round_key,
                "round_keys": round_keys,
                "invited_to": invited_to,
                "delivered_to": delivered_to,
                "answered_by": answered_by,
                "recipient_statuses": statuses,
                "published": delivered.get("published") is not False,
                "revision": str(delivered.get("revision") or ""),
            }
            if capture_key:
                delivery_receipt["capture_key"] = capture_key

            def apply(state: dict[str, Any]) -> dict[str, Any]:
                self._check_revision(state, expected_revision)
                share = state["shares"].get(key)
                if not isinstance(share, dict):
                    raise StrategyWorkspaceNotFound("This share preview is no longer available.")
                if self._principal(str(share.get("principal") or "")) != self._principal(principal):
                    raise StrategyWorkspaceForbidden("This share preview belongs to another principal.")
                if str(share.get("status") or "") == "confirmed":
                    stored = dict(share.get("receipt") or {})
                    out = self._share_receipt_view(key, share, stored, idempotent_replay=True)
                    out["_noop"] = True
                    return out
                share["status"] = "confirmed"
                share["confirmed_at"] = _now_iso()
                share["confirmed_by"] = self._principal(principal)
                share["receipt"] = delivery_receipt
                share["topic_id"] = topic_id
                share["round_key"] = round_key
                share["round_keys"] = round_keys
                share["published"] = delivery_receipt["published"]
                share["invited_to"] = invited_to
                share["delivered_to"] = delivered_to
                share["answered_by"] = answered_by
                share["recipient_statuses"] = statuses
                share["standing_subscription"] = False
                return self._share_receipt_view(
                    key, share, delivery_receipt, idempotent_replay=False
                )

            out = self._mutate(expected_revision, apply, reservation=reservation)
            out["capture_revision"] = str(delivery_receipt.get("revision") or "")
            out["shared"] = True
            out["standing_subscription"] = False
            return out
        finally:
            self._release_mutation(reservation)

    def _normalize_share_replies(self, value: Any) -> list[dict[str, Any]]:
        rows: list[Any] = []
        if isinstance(value, Mapping):
            for key in ("replies", "captures", "comments", "items"):
                item = value.get(key)
                if isinstance(item, list):
                    rows.extend(item)
            if not rows:
                target = value.get("target")
                if isinstance(target, Mapping):
                    for key in ("replies", "captures", "comments"):
                        item = target.get(key)
                        if isinstance(item, list):
                            rows.extend(item)
        elif isinstance(value, (list, tuple)):
            rows.extend(value)
        return [dict(row) for row in rows if isinstance(row, Mapping)]

    def _share_reply_matches(
        self, reply: Mapping[str, Any], *, recipient: str, round_key: str
    ) -> bool:
        provenance = str(reply.get("provenance") or "").strip().lower()
        if provenance == "relayed" or str(reply.get("relayed_from") or "").strip():
            return False
        rec = _share_slot_token(recipient)
        role_match = False
        for field in ("role", "recipient", "author_role", "participant", "author", "actor"):
            val = _share_slot_token(reply.get(field))
            if val and (val == rec or val == str(recipient or "").strip().lower()):
                role_match = True
                break
        if not role_match:
            return False
        if not round_key:
            return True
        rk = _share_slot_token(round_key)
        for field in ("round_key", "round", "roundKey"):
            val = _share_slot_token(reply.get(field))
            if val:
                return val == rk
        text = " ".join(
            str(reply.get(field) or "")
            for field in ("summary", "text", "body", "comment", "content", "message")
        )
        if round_key in text:
            return True
        return bool(rk and rk in _share_slot_token(text))

    def _share_reply_summary(self, reply: Mapping[str, Any]) -> str:
        for field in (
            "summary",
            "text",
            "body",
            "comment",
            "content",
            "message",
            "SUMMARY",
            "headline",
            "tldr",
        ):
            val = reply.get(field)
            if isinstance(val, str) and val.strip():
                return redact_strategy_text(val.strip())
        return ""

    def read_share(self, share_key: str, *, principal: str = "") -> dict[str, Any]:
        key = str(share_key or "").strip()
        if not key:
            raise StrategyWorkspaceError("A share is required.")
        with self._lock:
            state = self._load_locked()
            share = state["shares"].get(key)
            if not isinstance(share, dict):
                raise StrategyWorkspaceNotFound("This share preview is no longer available.")
            if self._principal(str(share.get("principal") or "")) != self._principal(principal):
                raise StrategyWorkspaceForbidden("This share preview belongs to another principal.")
            share_copy = dict(share)
            current_revision = str(state.get("revision") or "")
            confirmed = str(share.get("status") or "") == "confirmed"
            stored_receipt = dict(share.get("receipt") or {}) if confirmed else {}
        if not confirmed:
            return {
                "ok": True,
                "share_key": key,
                "shared": False,
                "published": False,
                "recipients": [str(x) for x in (share_copy.get("recipients") or [])],
                "invited_to": [],
                "delivered_to": [],
                "answered_by": [],
                "recipient_statuses": [],
                "topic_id": str(share_copy.get("topic_id") or ""),
                "round_key": "",
                "round_keys": {},
                "capture_revision": "",
                "standing_subscription": False,
                "revision": current_revision,
                "readback_available": False,
                "readback_reason": "share_not_confirmed",
            }
        statuses = [
            dict(x)
            for x in (
                stored_receipt.get("recipient_statuses")
                or share_copy.get("recipient_statuses")
                or []
            )
            if isinstance(x, Mapping)
        ]
        round_key = str(stored_receipt.get("round_key") or share_copy.get("round_key") or "")
        topic_id = str(stored_receipt.get("topic_id") or share_copy.get("topic_id") or "")
        invited_to = [
            str(x)
            for x in (
                stored_receipt.get("invited_to")
                or share_copy.get("invited_to")
                or share_copy.get("recipients")
                or []
            )
        ]
        round_keys = _share_round_key_map(stored_receipt.get("round_keys"))
        if not round_keys:
            round_keys = _share_round_key_map(share_copy.get("round_keys"))
        if not round_keys and round_key:
            round_keys = {role: round_key for role in invited_to}
        readback_available = self._share_reader is not None
        readback_reason = "" if readback_available else "readback_unconfigured"
        replies: list[dict[str, Any]] = []
        if self._share_reader is not None:
            context = {
                "share_key": key,
                "project": str(share_copy.get("project") or ""),
                "topic_id": topic_id,
                "round_key": round_key,
                "round_keys": round_keys,
                "recipients": [str(x) for x in (share_copy.get("recipients") or [])],
                "invited_to": invited_to,
            }
            try:
                raw_replies = self._share_reader(context)
            except Exception as exc:
                readback_available = False
                readback_reason = redact_strategy_text(
                    str(exc) or type(exc).__name__ or "readback_failed"
                )
                raw_replies = None
            if isinstance(raw_replies, Mapping) and raw_replies.get("ok") is False:
                readback_available = False
                readback_reason = redact_strategy_text(
                    str(raw_replies.get("reason") or "readback_failed")
                )
            else:
                replies = self._normalize_share_replies(raw_replies)
        changed = False
        for row in statuses:
            recipient = str(row.get("recipient") or row.get("role") or "").strip()
            if not recipient or row.get("answered"):
                continue
            row_round_key = _share_round_key_for(
                recipient,
                round_keys,
                str(row.get("round_key") or round_key),
            )
            summary = ""
            matched = False
            for reply in replies:
                if self._share_reply_matches(
                    reply, recipient=recipient, round_key=row_round_key
                ):
                    matched = True
                    summary = self._share_reply_summary(reply)
                    break
            if matched:
                row["answered"] = True
                row["status"] = "answered"
                row["round_key"] = row_round_key
                row["reply_summary"] = summary
                row["reason"] = ""
                row["error"] = ""
                changed = True
        answered_by = [
            str(row.get("recipient") or row.get("role") or "")
            for row in statuses
            if row.get("answered")
        ]
        delivered_to = [
            str(x)
            for x in (
                stored_receipt.get("delivered_to")
                or share_copy.get("delivered_to")
                or []
            )
        ]
        published = bool(
            stored_receipt.get("published", share_copy.get("published", True))
        )
        receipt_view = dict(stored_receipt)
        receipt_view["recipient_statuses"] = statuses
        receipt_view["answered_by"] = answered_by
        receipt_view["round_keys"] = round_keys
        if changed:
            with self._lock:
                fresh = self._load_locked()
                fresh_share = fresh["shares"].get(key)
                if isinstance(fresh_share, dict):
                    fresh_receipt = dict(fresh_share.get("receipt") or {})
                    fresh_receipt["recipient_statuses"] = statuses
                    fresh_receipt["answered_by"] = answered_by
                    fresh_receipt["round_keys"] = round_keys
                    fresh_share["receipt"] = fresh_receipt
                    fresh_share["recipient_statuses"] = statuses
                    fresh_share["answered_by"] = answered_by
                    fresh_share["round_keys"] = round_keys
                    self._save_locked(fresh, bump_revision=False)
                    share_copy = dict(fresh_share)
                    stored_receipt = fresh_receipt
                    current_revision = str(fresh.get("revision") or current_revision)
        view = self._share_receipt_view(
            key, share_copy, stored_receipt, idempotent_replay=False
        )
        view.update(
            {
                "ok": True,
                "published": published,
                "invited_to": invited_to,
                "delivered_to": delivered_to,
                "answered_by": answered_by,
                "topic_id": topic_id,
                "round_key": round_key,
                "round_keys": round_keys,
                "recipient_statuses": statuses,
                "receipt": receipt_view,
                "revision": current_revision,
                "readback_available": readback_available,
                "readback_reason": readback_reason,
            }
        )
        return view
    # -- session delegation (opaque handle -> Wave 1 service) ------------

    def _handle_context(self, handle: str, principal: str = "") -> tuple[dict[str, Any], dict[str, Any]]:
        h = str(handle or "").strip()
        if not is_strategy_handle(h, SESSION_HANDLE_PREFIX):
            raise StrategyHandleNotFound("Strategy session is not available.")
        with self._lock:
            state = self._load_locked()
            found = self._find_setup_by_handle(state, h)
            if found is None:
                raise StrategyHandleNotFound("Strategy session is not available.")
            _pid, cid, setup = found
            setup = dict(setup)
        if cid != "opencode":
            raise StrategyHandleInvalid("This strategy session does not support handle operations.")
        binding = self._setup_binding(setup, principal)
        return setup, binding

    def _require_session_service(self) -> Any:
        ready, reason = self._opencode_ready()
        if not ready or self.session_service is None:
            raise StrategyWorkspaceUnavailable(
                "OpenCode sessions are not configured for Strategy.",
                payload={"reason": reason or "opencode_unavailable"},
            )
        return self.session_service

    def read_session(
        self, handle: str, *, principal: str = "", limit: int = 200, cursor: str = ""
    ) -> dict[str, Any]:
        _setup, binding = self._handle_context(handle, principal)
        svc = self._require_session_service()
        try:
            return svc.read_session(handle, binding, limit=limit, cursor=cursor)
        except StrategyHandleError as exc:
            raise self._map_handle_error(exc) from None
        except Exception as exc:
            raise StrategyWorkspaceUnavailable(
                "The strategy session could not be read.", payload={"reason": type(exc).__name__}
            ) from None

    def send_prompt(
        self,
        handle: str,
        text: str,
        *,
        principal: str = "",
        idempotency_key: str = "",
        delivery: str = "steer",
    ) -> dict[str, Any]:
        _setup, binding = self._handle_context(handle, principal)
        svc = self._require_session_service()
        try:
            return svc.send_prompt(
                handle,
                text,
                binding,
                idempotency_key=idempotency_key,
                delivery=delivery,
            )
        except StrategyHandleError as exc:
            raise self._map_handle_error(exc) from None
        except Exception as exc:
            raise StrategyWorkspaceUnavailable(
                "The strategy turn could not be delivered.", payload={"reason": type(exc).__name__}
            ) from None

    def cancel_session(self, handle: str, *, principal: str = "") -> dict[str, Any]:
        _setup, binding = self._handle_context(handle, principal)
        svc = self._require_session_service()
        try:
            return svc.cancel_session(handle, binding)
        except StrategyHandleError as exc:
            raise self._map_handle_error(exc) from None
        except Exception as exc:
            raise StrategyWorkspaceUnavailable(
                "The strategy turn could not be interrupted.", payload={"reason": type(exc).__name__}
            ) from None

    def _clear_setups_for_handle(self, handle: str, *, new_handle: str = "") -> None:
        """Detach workspace setups that referenced a now unlinked/rotated handle."""
        with self._lock:
            state = self._load_locked()
            changed = False
            for pid in self.project_ids:
                row = state["projects"].get(pid) or {}
                setups = row.get("setups") or {}
                for cid in self.client_ids:
                    entry = setups.get(cid)
                    if not isinstance(entry, dict) or str(entry.get("session_handle") or "") != handle:
                        continue
                    changed = True
                    if new_handle:
                        entry["session_handle"] = new_handle
                        preferred = row.setdefault("preferred", {})
                        if str(preferred.get(cid) or "") == handle:
                            preferred[cid] = new_handle
                    else:
                        setups.pop(cid, None)
                        (row.get("preferred") or {}).pop(cid, None)
            if changed:
                self._save_locked(state)

    def unlink_session(self, handle: str, *, principal: str = "", reason: str = "unlinked") -> dict[str, Any]:
        _setup, binding = self._handle_context(handle, principal)
        svc = self._require_session_service()
        try:
            result = svc.unlink_session(handle, caller=binding, reason=reason or "unlinked")
        except StrategyHandleError as exc:
            raise self._map_handle_error(exc) from None
        except Exception as exc:
            raise StrategyWorkspaceUnavailable(
                "The strategy session could not be unlinked.", payload={"reason": type(exc).__name__}
            ) from None
        self._clear_setups_for_handle(handle)
        out = dict(result) if isinstance(result, Mapping) else {}
        out.update({"ok": True, "kind": "strategy", "session_handle": handle, "unlinked": True})
        return out

    def revoke_session(self, handle: str, *, principal: str = "", reason: str = "revoked") -> dict[str, Any]:
        _setup, binding = self._handle_context(handle, principal)
        svc = self._require_session_service()
        try:
            result = svc.revoke_session(handle, caller=binding, reason=reason or "revoked")
        except StrategyHandleError as exc:
            raise self._map_handle_error(exc) from None
        except Exception as exc:
            raise StrategyWorkspaceUnavailable(
                "The strategy session could not be revoked.", payload={"reason": type(exc).__name__}
            ) from None
        self._clear_setups_for_handle(handle)
        out = dict(result) if isinstance(result, Mapping) else {}
        out.update({"ok": True, "kind": "strategy", "session_handle": handle, "revoked": True})
        return out

    def rotate_session(
        self, handle: str, *, principal: str = "", operation: str = "read"
    ) -> dict[str, Any]:
        _setup, binding = self._handle_context(handle, principal)
        svc = self._require_session_service()
        try:
            rotated = svc.rotate_session(handle, binding, operation=operation or "read")
        except StrategyHandleError as exc:
            raise self._map_handle_error(exc) from None
        except Exception as exc:
            raise StrategyWorkspaceUnavailable(
                "The strategy session handle could not be rotated.", payload={"reason": type(exc).__name__}
            ) from None
        public = rotated.to_public() if hasattr(rotated, "to_public") else {}
        new_handle = str(getattr(rotated, "session_handle", "") or public.get("session_handle") or "")
        if not new_handle:
            raise StrategyWorkspaceUnavailable(
                "The strategy session handle could not be rotated.", payload={"reason": "invalid_handle"}
            )
        self._clear_setups_for_handle(handle, new_handle=new_handle)
        return {
            "ok": True,
            "kind": "strategy",
            "session_handle": new_handle,
            "previous_handle": handle,
            "state": "rotated",
            "session": _sanitize_public(public),
        }

    def read_assets(
        self,
        handle: str,
        *,
        principal: str = "",
        types: Iterable[str] = (),
        order: str = "desc",
        limit: int = 60,
        cursor: str = "",
        counts: bool = False,
    ) -> dict[str, Any]:
        _setup, binding = self._handle_context(handle, principal)
        svc = self._require_session_service()
        try:
            return svc.read_assets(
                handle,
                binding,
                types=types,
                order=order,
                limit=limit,
                cursor=cursor,
                counts=counts,
            )
        except StrategyHandleError as exc:
            raise self._map_handle_error(exc) from None
        except Exception as exc:
            raise StrategyWorkspaceUnavailable(
                "The strategy assets could not be read.", payload={"reason": type(exc).__name__}
            ) from None

    def fetch_asset(self, handle: str, blob_handle: str, *, principal: str = "") -> dict[str, Any]:
        _setup, binding = self._handle_context(handle, principal)
        svc = self._require_session_service()
        try:
            return svc.fetch_asset(handle, blob_handle, binding)
        except StrategyHandleError as exc:
            raise self._map_handle_error(exc) from None
        except Exception as exc:
            raise StrategyWorkspaceUnavailable(
                "The strategy asset could not be read.", payload={"reason": type(exc).__name__}
            ) from None

    def reply_permission(
        self,
        handle: str,
        permission_handle: str,
        *,
        decision: str,
        message: str = "",
        principal: str = "",
    ) -> dict[str, Any]:
        _setup, binding = self._handle_context(handle, principal)
        svc = self._require_session_service()
        try:
            return svc.reply_permission(
                handle,
                permission_handle,
                decision=decision,
                message=message,
                caller=binding,
            )
        except StrategyHandleError as exc:
            raise self._map_handle_error(exc) from None
        except Exception as exc:
            raise StrategyWorkspaceUnavailable(
                "The strategy permission could not be answered.", payload={"reason": type(exc).__name__}
            ) from None

    async def stream_events(
        self,
        handle: str,
        *,
        principal: str = "",
        is_disconnected: Any = None,
        shutdown_event: Any = None,
    ) -> Any:
        try:
            # Never acquire the thread lock synchronously on the event loop: a worker
            # thread may hold it while awaiting the main loop via the bridge.
            _setup, binding = await asyncio.to_thread(self._handle_context, handle, principal)
            svc = self._require_session_service()
        except StrategyHandleError as exc:
            yield _sse_error_frame(self._map_handle_error(exc))
            return
        except StrategyWorkspaceError as exc:
            yield _sse_error_frame(exc)
            return
        try:
            async for frame in svc.stream_events(
                handle,
                binding,
                is_disconnected=is_disconnected,
                shutdown_event=shutdown_event,
            ):
                yield frame
        except StrategyHandleError as exc:
            yield _sse_error_frame(self._map_handle_error(exc))
        except StrategyWorkspaceError as exc:
            yield _sse_error_frame(exc)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            yield _sse_error_frame(
                StrategyWorkspaceUnavailable(
                    "The strategy stream was interrupted.", payload={"reason": type(exc).__name__}
                )
            )

    # -- Wave 1 native handoff delegation (opaque handles only) ----------

    def preview_handoff(
        self,
        *,
        original_handle: str,
        project: str = "",
        client: str = "",
        principal: str = "",
    ) -> dict[str, Any]:
        handle = str(original_handle or "").strip()
        if not handle:
            raise StrategyWorkspaceError("An original conversation handle is required.")
        pid, cid = self._validate_project_client(
            str(project or "").strip() or self.project_ids[0],
            str(client or "").strip() or "opencode",
        )
        if cid != "opencode":
            raise StrategyWorkspaceError(
                "Native handoff preview is only available for OpenCode sessions."
            )
        with self._lock:
            state = self._load_locked()
            original = state["originals"].get(handle)
            if not isinstance(original, dict):
                raise StrategyWorkspaceNotFound("The selected original conversation is not available.")
            if str(original.get("client") or "") not in ("", cid):
                raise StrategyWorkspaceError("The selected original belongs to another client.")
            orig_project = str(original.get("project") or "").strip()
            if orig_project and orig_project != pid:
                raise StrategyWorkspaceForbidden("The selected original belongs to another project.")
            if not bool(original.get("verified", True)) or not bool(original.get("eligible", True)):
                raise StrategyWorkspaceError(
                    str(original.get("reason") or "The selected original is not eligible for import.")
                )
            original_copy = dict(original)
        binding = self._binding(pid, cid, principal)
        source = self._opencode_source(original_copy)
        svc = self._require_session_service()
        try:
            result = svc.preview_handoff(
                binding,
                source=source,
                app=source["app"],
                raw_session_id=source["raw_session_id"],
                title=source["title"],
                directory=source["directory"],
                raw_target_name=source["raw_target_name"],
                upstream_ref=source["upstream_ref"],
            )
        except StrategyHandleError as exc:
            raise self._map_handle_error(exc) from None
        except Exception as exc:
            raise StrategyWorkspaceUnavailable(
                "The handoff preview could not be prepared.", payload={"reason": type(exc).__name__}
            ) from None
        return _sanitize_public(dict(result)) if isinstance(result, Mapping) else {}

    def confirm_handoff(
        self,
        *,
        handoff_key: str,
        project: str = "",
        client: str = "",
        expected_revision: str = "",
        principal: str = "",
    ) -> dict[str, Any]:
        key = str(handoff_key or "").strip()
        if not is_strategy_handle(key, HANDOFF_KEY_PREFIX):
            raise StrategyWorkspaceError("A valid handoff reference is required.")
        pid, cid = self._validate_project_client(
            str(project or "").strip() or self.project_ids[0],
            str(client or "").strip() or "opencode",
        )
        if cid != "opencode":
            raise StrategyWorkspaceError(
                "Native handoff confirmation is only available for OpenCode sessions."
            )
        svc = self._require_session_service()
        registry = getattr(svc, "registry", None) or self.registry
        record = registry.get_handoff(key) if hasattr(registry, "get_handoff") else None
        if not isinstance(record, Mapping):
            raise StrategyWorkspaceNotFound("This handoff is no longer available.")
        native_source = record.get("native_source") if isinstance(record.get("native_source"), Mapping) else {}
        source_public = record.get("source") if isinstance(record.get("source"), Mapping) else {}
        raw_session_id = str(native_source.get("session_id") or "").strip()
        if not raw_session_id:
            raise StrategyWorkspaceUnavailable(
                "The handoff record is incomplete.", payload={"reason": "missing_handoff_source"}
            )
        binding = self._binding(pid, cid, principal)
        try:
            result = svc.confirm_handoff(
                binding,
                handoff_key=key,
                app=str(record.get("app") or ""),
                title=str(source_public.get("title") or record.get("destination_title") or ""),
                raw_session_id=raw_session_id,
                directory=str(native_source.get("workspace_dir") or ""),
                raw_target_name=str(native_source.get("target_name") or ""),
                upstream_ref=str(native_source.get("upstream_ref") or ""),
            )
        except StrategyHandleError as exc:
            raise self._map_handle_error(exc) from None
        except Exception as exc:
            raise StrategyWorkspaceUnavailable(
                "The handoff could not be confirmed.", payload={"reason": type(exc).__name__}
            ) from None
        return _sanitize_public(dict(result)) if isinstance(result, Mapping) else {}

    # -- Antigravity session delegation ----------------------------------

    def _agy_setup(self, handoff_key: str, principal: str = "") -> tuple[str, dict[str, Any]]:
        key = str(handoff_key or "").strip()
        if not key:
            raise StrategyWorkspaceNotFound("This strategy conversation is not available.")
        with self._lock:
            state = self._load_locked()
            found = self._find_setup_by_handoff(state, key)
            if found is None:
                raise StrategyWorkspaceNotFound("This strategy conversation is not available.")
            _pid, cid, setup = found
            setup = dict(setup)
        if cid != "agy":
            raise StrategyHandleInvalid("This strategy conversation is not an Antigravity session.")
        self._setup_binding(setup, principal)
        return key, setup

    def _public_agy_snapshot(
        self, key: str, setup: Mapping[str, Any], snap: Mapping[str, Any]
    ) -> dict[str, Any]:
        messages: list[dict[str, Any]] = []
        raw_messages = snap.get("messages") if isinstance(snap.get("messages"), list) else []
        raw_offset = snap.get("window_offset")
        window_offset = (
            int(raw_offset)
            if isinstance(raw_offset, (int, float)) and not isinstance(raw_offset, bool)
            else 0
        )
        for index, msg in enumerate(raw_messages):
            if not isinstance(msg, Mapping):
                continue
            role = str(msg.get("role") or "").strip().lower() or "assistant"
            text = str(msg.get("text") or "").strip()
            if not text and isinstance(msg.get("parts"), list):
                text = "".join(
                    str(part.get("text") or "")
                    for part in msg["parts"]
                    if isinstance(part, Mapping) and str(part.get("type") or "text") == "text"
                ).strip()
            if role == "user" and text.startswith(_STRATEGY_SOURCE_PREFIX):
                text = text[len(_STRATEGY_SOURCE_PREFIX):].lstrip("\n")
            messages.append(
                {
                    "id": f"m{window_offset + index + 1}",
                    "role": role,
                    "text": redact_strategy_text(text),
                }
            )
        raw_total = snap.get("total_messages")
        if isinstance(raw_total, (int, float)) and not isinstance(raw_total, bool):
            total_messages = int(raw_total)
        else:
            total_messages = len(messages)
        raw_has_more = snap.get("has_more")
        has_more = bool(raw_has_more) if isinstance(raw_has_more, bool) else window_offset > 0
        raw_end = snap.get("end_offset")
        if isinstance(raw_end, (int, float)) and not isinstance(raw_end, bool):
            end_offset = int(raw_end)
        else:
            end_offset = window_offset + len(messages)
        loaded = bool(snap)
        handoff_info = snap.get("handoff") if isinstance(snap.get("handoff"), Mapping) else {}
        responding_client = str(
            handoff_info.get("responding_client")
            or snap.get("responding_client")
            or ""
        ).strip()
        responding_model = str(
            handoff_info.get("responding_model")
            or snap.get("responding_model")
            or snap.get("model")
            or ""
        ).strip()
        coverage = _sanitize_public(
            setup.get("coverage") if isinstance(setup.get("coverage"), Mapping) else {}
        )
        if loaded:
            for count_key, fallback in (
                ("total_messages", total_messages),
                ("covered_messages", total_messages),
                ("omitted_messages", 0),
            ):
                if coverage.get(count_key) is None:
                    coverage[count_key] = fallback
            if (
                "complete" in coverage
                and coverage.get("complete") is None
                and not coverage.get("omissions")
                and not coverage.get("omitted_fields")
            ):
                coverage["complete"] = True
        return {
            "ok": True,
            "kind": "strategy",
            "client": "agy",
            "handoff_key": key,
            "available": loaded,
            "reason": "" if loaded else "session_not_loaded",
            "state": str(snap.get("state") or ("idle" if loaded else "unloaded")),
            "title": redact_strategy_text(str(snap.get("title") or setup.get("title") or "")),
            "messages": messages,
            "total_messages": total_messages,
            "window_offset": window_offset,
            "end_offset": end_offset,
            "has_more": has_more,
            "responding_client": redact_strategy_text(responding_client),
            "responding_model": redact_strategy_text(responding_model),
            "imported": True,
            "source": _sanitize_public(setup.get("source") if isinstance(setup.get("source"), Mapping) else {}),
            "coverage": coverage,
            "omissions": _sanitize_public(list(setup.get("omissions") or [])),
            "no_sync_notice": redact_strategy_text(str(setup.get("no_sync_notice") or NO_SYNC_NOTICE)),
            "updated_at": str(snap.get("updated_at") or setup.get("updated_at") or ""),
        }

    def agy_snapshot(
        self,
        handoff_key: str,
        *,
        principal: str = "",
        limit: int = 30,
        before: int | None = None,
    ) -> dict[str, Any]:
        key, setup = self._agy_setup(handoff_key, principal)
        agy = self._agy()
        if agy is None:
            raise StrategyWorkspaceUnavailable(
                "Antigravity handoff is not available.",
                payload={"reason": self._agy_error or "agy_handoff_unavailable"},
            )
        try:
            rehydrate = getattr(agy, "ensure_snapshot", None)
            if callable(rehydrate):
                if _accepts_paging_kwargs(rehydrate):
                    snap = self._run_agy(rehydrate(key, limit=limit, before=before))
                else:
                    snap = self._run_agy(rehydrate(key))
            else:
                snap = agy.snapshot(key)
        except KeyError:
            raise StrategyHandleNotFound("This strategy conversation is not available.") from None
        except Exception as exc:
            raise StrategyWorkspaceUnavailable(
                "The Antigravity session could not be read.", payload={"reason": type(exc).__name__}
            ) from None
        return self._public_agy_snapshot(key, setup, snap if isinstance(snap, Mapping) else {})

    def _agy_target_name(self, agy: Any, key: str) -> str:
        store = getattr(agy, "store", None)
        getter = getattr(store, "get", None)
        if callable(getter):
            try:
                record = getter(key)
            except Exception:
                record = None
            if isinstance(record, Mapping):
                target = str(record.get("target_name") or "").strip()
                if target:
                    return target
        manager = getattr(agy, "manager", None)
        sessions = getattr(manager, "_sessions", None)
        if isinstance(sessions, Mapping):
            for name, rec in sessions.items():
                handoff = getattr(rec, "handoff", None)
                if isinstance(handoff, Mapping) and str(handoff.get("handoff_key") or "") == key:
                    return str(name)
        return ""

    def _public_agy_event(self, ev_name: str, payload: Any) -> dict[str, Any]:
        data = payload if isinstance(payload, Mapping) else {}
        out: dict[str, Any] = {
            "kind": redact_strategy_text(str(ev_name or "update")),
            "state": redact_strategy_text(str(data.get("state") or "")),
            "at": redact_strategy_text(str(data.get("at") or data.get("updated_at") or _now_iso())),
        }
        total = data.get("total_messages")
        if isinstance(total, int) and not isinstance(total, bool):
            out["total_messages"] = total
        queue_depth = data.get("queue_depth")
        if isinstance(queue_depth, int) and not isinstance(queue_depth, bool):
            out["queue_depth"] = queue_depth
        if data.get("error"):
            out["error"] = redact_strategy_text(str(data.get("error")))
        if data.get("quota_exhausted") is True:
            out["quota_exhausted"] = True
        return out

    async def _agy_ensure_snapshot_async(
        self, agy: Any, key: str, *, limit: int = 30, before: int | None = None
    ) -> Mapping[str, Any]:
        rehydrate = getattr(agy, "ensure_snapshot", None)
        if callable(rehydrate):
            if _accepts_paging_kwargs(rehydrate):
                snap = await rehydrate(key, limit=limit, before=before)
            else:
                snap = await rehydrate(key)
        else:
            snap = agy.snapshot(key)
        return snap if isinstance(snap, Mapping) else {}

    async def agy_events(
        self,
        handoff_key: str,
        *,
        principal: str = "",
        is_disconnected: Any = None,
        shutdown_event: Any = None,
    ) -> Any:
        try:
            key, setup = self._agy_setup(handoff_key, principal)
            agy = self._agy()
            if agy is None:
                raise StrategyWorkspaceUnavailable(
                    "Antigravity handoff is not available.",
                    payload={"reason": self._agy_error or "agy_handoff_unavailable"},
                )
        except StrategyHandleError as exc:
            yield _sse_error_frame(self._map_handle_error(exc))
            return
        except StrategyWorkspaceError as exc:
            yield _sse_error_frame(exc)
            return
        try:
            snap = await self._agy_ensure_snapshot_async(agy, key)
        except KeyError:
            yield _sse_error_frame(StrategyHandleNotFound("This strategy conversation is not available."))
            return
        except StrategyWorkspaceError as exc:
            yield _sse_error_frame(exc)
            return
        except Exception as exc:
            yield _sse_error_frame(
                StrategyWorkspaceUnavailable(
                    "The Antigravity session could not be read.", payload={"reason": type(exc).__name__}
                )
            )
            return
        yield f"event: snapshot\ndata: {json.dumps(self._public_agy_snapshot(key, setup, snap), default=str)}\n\n"

        manager = getattr(agy, "manager", None)
        target = self._agy_target_name(agy, key)
        if manager is None or not target or not hasattr(manager, "subscribe"):
            return
        sub = manager.subscribe(target)
        try:
            while True:
                if shutdown_event is not None and getattr(shutdown_event, "is_set", lambda: False)():
                    break
                if is_disconnected is not None and await is_disconnected():
                    break
                item = await _await_agy_event(sub, shutdown_event, timeout=25.0)
                if item is _AGY_EVENT_TIMEOUT:
                    if shutdown_event is not None and getattr(shutdown_event, "is_set", lambda: False)():
                        break
                    yield f"event: heartbeat\ndata: {json.dumps({'at': _now_iso()})}\n\n"
                    continue
                if item is None:
                    break
                ev_name, payload = item
                if ev_name == "snapshot" and isinstance(payload, Mapping):
                    public = self._public_agy_snapshot(key, setup, payload)
                    yield f"event: snapshot\ndata: {json.dumps(public, default=str)}\n\n"
                    continue
                update = self._public_agy_event(ev_name, payload)
                yield f"event: update\ndata: {json.dumps(update, default=str)}\n\n"
        except asyncio.CancelledError:
            raise
        finally:
            try:
                manager.unsubscribe(target, sub)
            except Exception:
                pass

    def agy_prompt(
        self,
        handoff_key: str,
        text: str,
        *,
        principal: str = "",
        idempotency_key: str = "",
    ) -> dict[str, Any]:
        key, _setup = self._agy_setup(handoff_key, principal)
        clean = str(text or "").strip()
        if not clean:
            raise StrategyWorkspaceError("Prompt text is required.")
        agy = self._agy()
        if agy is None:
            raise StrategyWorkspaceUnavailable(
                "Antigravity handoff is not available.",
                payload={"reason": self._agy_error or "agy_handoff_unavailable"},
            )
        idem = (
            normalize_strategy_key(idempotency_key)
            if str(idempotency_key or "").strip()
            else new_opaque_handle(HANDOFF_KEY_PREFIX)
        )
        try:
            result = self._run_agy(agy.send_turn(key, clean, idempotency_key=idem))
        except Exception as exc:
            raise StrategyWorkspaceUnavailable(
                "The Antigravity turn could not be delivered.", payload={"reason": type(exc).__name__}
            ) from None
        safe = result if isinstance(result, Mapping) else {}
        responding_client = ""
        responding_model = ""
        try:
            snap = agy.snapshot(key)
        except Exception:
            snap = None
        if isinstance(snap, Mapping):
            handoff_info = snap.get("handoff") if isinstance(snap.get("handoff"), Mapping) else {}
            responding_client = str(
                handoff_info.get("responding_client") or snap.get("responding_client") or ""
            ).strip()
            responding_model = str(
                handoff_info.get("responding_model")
                or snap.get("responding_model")
                or snap.get("model")
                or ""
            ).strip()
        if not responding_client:
            responding_client = str(
                safe.get("responding_client")
                or (safe.get("handoff") or {}).get("responding_client")
                if isinstance(safe.get("handoff"), Mapping)
                else safe.get("responding_client") or ""
            ).strip()
        return {
            "ok": True,
            "kind": "strategy",
            "client": "agy",
            "handoff_key": key,
            "idempotency_key": idem,
            "state": str(safe.get("state") or "working"),
            "reconciled": bool(safe.get("reconciled")),
            "idempotent_replay": bool(safe.get("idempotent_replay")),
            "responding_client": redact_strategy_text(responding_client),
            "responding_model": redact_strategy_text(responding_model),
        }


StrategyWorkspaceStore = StrategyWorkspaceService

