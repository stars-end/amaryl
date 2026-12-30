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
import os
import re
import tempfile
import threading
import time
import tomllib
from contextlib import nullcontext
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
    for key, raw in (snap.get("targets") or {}).items():
        if isinstance(raw, dict):
            target_kinds[str(key)] = str(raw.get("kind") or "execution")
    lock = getattr(cfg, "workspace_lock", None)
    with lock if lock is not None else nullcontext():
        cfg.workspaces = workspaces
        cfg.groups = groups
        cfg.participants = participants
        cfg.target_kinds = target_kinds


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
        add_table(
            ["targets", str(target_id)],
            [("kind", _toml_str(target.get("kind") or "execution"))],
        )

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
