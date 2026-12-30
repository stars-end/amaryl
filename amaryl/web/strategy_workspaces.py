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

import hashlib
import json
import threading
import time
import tomllib
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from ..config import (
    BoardConfig,
    GroupConfig,
    ParticipantConfig,
    WorkspaceConfig,
    WorkspacePanelConfig,
    _parse_workspace_config,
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
    for ws in merged_workspaces.values():
        for panel in ws.get("panels") or []:
            group_id = str(panel.get("group") or "").strip()
            if not group_id:
                continue
            group = merged_groups.setdefault(
                group_id,
                {"id": group_id, "title": group_id.replace("-", " ").title(), "order": 0, "panels": []},
            )
            if panel["id"] not in group["panels"]:
                group["panels"].append(panel["id"])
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
        "config_path": str(config_path) if config_path else "",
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
    targets = {
        key: {"kind": kind} for key, kind in (getattr(cfg, "target_kinds", {}) or {}).items()
    }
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
    return snapshot_from_board(tmp) | {"config_path": str(config_path) if config_path else ""}, tmp


def apply_snapshot_to_board(cfg: BoardConfig, snap: dict[str, Any]) -> None:
    """Apply a validated snapshot's participant/target/workspace records to the live cfg.

    This keeps authoritative kind lookups (fail-closed execution guards) on the same
    last-good snapshot as the workspace API after a live reload or undo.
    """
    workspaces: dict[str, WorkspaceConfig] = {}
    for key, raw in (snap.get("workspaces") or {}).items():
        if not isinstance(raw, dict):
            continue
        panels: list[WorkspacePanelConfig] = []
        for index, p in enumerate(raw.get("panels") or []):
            if not isinstance(p, dict):
                continue
            try:
                order = int(p.get("order") or index)
            except (TypeError, ValueError):
                order = index
            panels.append(
                WorkspacePanelConfig(
                    id=str(p.get("id") or ""),
                    kind=str(p.get("kind") or "sessions"),
                    title=str(p.get("title") or ""),
                    target=str(p.get("target") or ""),
                    group=str(p.get("group") or ""),
                    order=order,
                )
            )
        try:
            ws_order = int(raw.get("order") or 0)
        except (TypeError, ValueError):
            ws_order = 0
        workspaces[str(raw.get("id") or key)] = WorkspaceConfig(
            id=str(raw.get("id") or key),
            title=str(raw.get("title") or key),
            kind=str(raw.get("kind") or ""),
            shortcut=str(raw.get("shortcut") or ""),
            order=ws_order,
            panels=panels,
            groups=[str(g) for g in (raw.get("groups") or [])],
        )
    groups: dict[str, GroupConfig] = {}
    for key, raw in (snap.get("groups") or {}).items():
        if not isinstance(raw, dict):
            continue
        try:
            g_order = int(raw.get("order") or 0)
        except (TypeError, ValueError):
            g_order = 0
        groups[str(raw.get("id") or key)] = GroupConfig(
            id=str(raw.get("id") or key),
            title=str(raw.get("title") or key),
            order=g_order,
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
    for key, raw in (snap.get("targets") or {}).items():
        if isinstance(raw, dict):
            target_kinds[str(key)] = str(raw.get("kind") or "execution")
    cfg.workspaces = workspaces
    cfg.groups = groups
    cfg.participants = participants
    cfg.target_kinds = target_kinds


def _placeholder_for_error(exc: Exception, config_path: Path | None) -> dict[str, Any]:
    message = str(exc).strip() or exc.__class__.__name__
    return {
        "id": "workspace-config-invalid",
        "kind": "error",
        "title": "Workspace config needs attention",
        "message": message,
        "path": str(config_path) if config_path else "config.toml",
        "action": "Fix the TOML and save again; the last-good workspace layout stays active.",
    }


class WorkspaceStore:
    """Last-good workspace snapshot with file-change live reload and undo."""

    def __init__(self, cfg: BoardConfig):
        self.cfg = cfg
        self.config_path = cfg.config_path
        self._raw_hash: str | None = None
        self._undone_hash: str | None = None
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
        if self.config_path is None or not self.config_path.exists():
            self._last_good = snapshot_from_board(self.cfg)
            return
        # Defer the first file read to the reload path.
        self._last_good = None

    def _reload_if_needed(self) -> None:
        path = self.config_path
        if path is None or not path.exists():
            if self._last_good is None:
                self._last_good = snapshot_from_board(self.cfg)
            return
        try:
            raw = path.read_bytes()
        except OSError as exc:
            self._last_errors = [
                {
                    "code": "config_unreadable",
                    "message": str(exc),
                    "path": str(path),
                }
            ]
            self._last_placeholders = [_placeholder_for_error(exc, path)]
            return
        raw_hash = hashlib.sha256(raw).hexdigest()
        if raw_hash == self._raw_hash or raw_hash == self._undone_hash:
            return
        started = time.perf_counter()
        try:
            parsed, parsed_cfg = _parse_raw_config(raw, path)
        except Exception as exc:  # invalid TOML or validation error: keep last-good
            self._raw_hash = raw_hash
            self._last_errors = [
                {
                    "code": "invalid_workspace_config",
                    "message": str(exc).strip() or exc.__class__.__name__,
                    "path": str(path),
                }
            ]
            self._last_placeholders = [_placeholder_for_error(exc, path)]
            self._last_reload_ms = (time.perf_counter() - started) * 1000.0
            self._last_reload_at = time.time()
            return
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        self._raw_hash = raw_hash
        self._undone_hash = None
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

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            self._seed()
            self._reload_if_needed()
            if self._last_errors:
                return self._decorate(self._fallback_snapshot())
            if self._last_good is None:
                self._last_good = snapshot_from_board(self.cfg)
            return self._decorate(self._last_good)

    def force_reload(self) -> dict[str, Any]:
        with self._lock:
            self._seed()
            self._raw_hash = None
            self._undone_hash = None
            self._reload_if_needed()
            return self.snapshot()

    def undo(self) -> dict[str, Any]:
        with self._lock:
            self._seed()
            self._reload_if_needed()
            if not self._history:
                out = self.snapshot()
                out["undone"] = False
                out["warning"] = "No previous valid workspace config to undo."
                return out
            previous = self._history.pop()
            self._last_good = previous
            self._undone_hash = self._raw_hash
            self._last_errors = []
            self._last_placeholders = []
            apply_snapshot_to_board(self.cfg, previous)
            out = self._decorate(previous)
            out["undone"] = True
            return out

    def revision(self) -> str:
        return str(self.snapshot().get("revision") or "")

    def check_revision(self, expected_revision: str) -> bool:
        if not expected_revision:
            return True
        return expected_revision == self.revision()
