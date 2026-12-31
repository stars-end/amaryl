"""Paired Strategy 1A: opaque handles, direct OpenCode resume, and confirmed one-time handoff."""

from __future__ import annotations

import asyncio
import copy
import json
import logging
import re
import stat
from pathlib import Path
from typing import Any

import pytest

from amaryl.config import BoardConfig, load_config
from amaryl.opencode_leads import resolve_lead
from amaryl.opencode_native import (
    OpenCodeSecurityError,
    OpenCodeStrategyAdapter,
    OpenCodeTarget,
    opencode_target_from_ref,
    strategy_opencode_target,
    validate_strategy_target,
)
from amaryl.session_identity import (
    StrategyIsolationError,
    assert_session_not_execution_owned,
    execution_pinned_session_map,
    is_execution_owned_session,
    is_execution_pinned_session,
    normalize_strategy_app,
    strategy_binding_ref,
    strategy_identity_refs,
    strategy_pin_entries,
    strategy_workspace_ref,
)
from amaryl.strategy_handles import (
    HANDOFF_KEY_PREFIX,
    HANDOFF_OMISSIONS,
    NO_SYNC_NOTICE,
    NativeSessionRef,
    StrategyHandleConflict,
    StrategyHandleForbidden,
    StrategyHandleGone,
    StrategyHandleInvalid,
    StrategyHandleNotFound,
    StrategyLogFilter,
    StrategyNativeError,
    StrategySessionService,
    establish_session,
    normalize_strategy_key,
    redact_strategy_text,
    resolve_session,
    rotate_handle,
    revoke_handle,
    unlink_handle,
)

SOURCE_SID = "ses_src01"
DECOY_SID = "ses_decoy1"
DEST_SID = "ses_dest1"
ATLAS_SID = "ses_atlas01"
STRAT_SID = "ses_strat01"
SOURCE_TITLE = "Strategy check-in"
SOURCE_DIR = "/work/strategy/alpha"
DECOY_DIR = "/work/strategy/decoy"
UPSTREAM = "http://127.0.0.1:4096"
RAW_TARGET = "strategy-analyst"
ACCOUNT = "acct-alpha"
PROJECT = "proj-alpha"
DESTINATION = "desk-alpha"

RAW_VALUES = [
    SOURCE_SID,
    DECOY_SID,
    DEST_SID,
    ATLAS_SID,
    STRAT_SID,
    "perm_src01",
    "blob_src01",
    "ast_src01",
    SOURCE_DIR,
    DECOY_DIR,
    RAW_TARGET,
    ACCOUNT,
    PROJECT,
    DESTINATION,
    UPSTREAM,
]

STRATEGY_CONFIG = """
[workspaces.execution]
title = "Execution"
kind = "execution"
order = 0

[[workspaces.execution.panels]]
id = "sessions"
kind = "sessions"
title = "Sessions"
order = 0

[workspaces.research]
title = "Research"
kind = "strategy"
order = 1

[[workspaces.research.panels]]
id = "strategy-overview"
kind = "strategy-overview"
title = "Overview"
order = 0

[participants.atlas-lead]
kind = "execution"
display = "Atlas Lead"
role = "lead"
lead = "atlas-lead"
target = "atlas-lead"

[participants.strategy-analyst]
kind = "strategy"
display = "Strategy Analyst"
role = "analyst"

[targets.atlas-lead]
kind = "execution"

[targets.strategy-analyst]
kind = "strategy"
"""


def _write_config(tmp_path: Path) -> tuple[BoardConfig, Path]:
    path = tmp_path / "config.toml"
    path.write_text(STRATEGY_CONFIG, encoding="utf-8")
    cfg = load_config(path, demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    cfg.web_session_server = UPSTREAM
    pins = tmp_path / "pins.txt"
    pins.write_text(f"atlas-lead={ATLAS_SID}\nstrategy-analyst={STRAT_SID}\n", encoding="utf-8")
    cfg.web_session_pins_file = pins
    return cfg, pins


def binding(**overrides: Any) -> dict[str, Any]:
    out: dict[str, Any] = {
        "kind": "strategy",
        "principal": "founder",
        "client": "browser",
        "account": ACCOUNT,
        "project": PROJECT,
        "destination": DESTINATION,
        "revision": "rev1",
        "participant": RAW_TARGET,
        "app": "opencode-desktop",
    }
    out.update(overrides)
    return out


class FakeAdapter:
    """Synthetic disposable OpenCode adapter mixing sync and async methods."""

    def __init__(self) -> None:
        self.sessions: dict[str, dict[str, Any]] = {
            SOURCE_SID: {
                "title": SOURCE_TITLE,
                "directory": SOURCE_DIR,
                "messages": [
                    {"id": "msg_src_user", "role": "user", "text": "We discussed the pricing constraint."},
                    {"id": "msg_src_assistant", "role": "assistant", "text": "Keep the one-time copy explicit."},
                ],
                "permissions": [
                    {"id": "perm_src01", "session_id": SOURCE_SID, "title": "Run tool"},
                ],
                "assets": [
                    {
                        "id": "ast_src01",
                        "session_id": SOURCE_SID,
                        "type": "image",
                        "mime": "image/png",
                        "name": "plot.png",
                        "url": f"/api/opencode/sessions/{SOURCE_SID}/assets/blob_src01/content",
                    }
                ],
                "blobs": {"blob_src01": (b"PNGDATA", "image/png")},
            },
            DECOY_SID: {
                "title": SOURCE_TITLE,
                "directory": DECOY_DIR,
                "messages": [
                    {"id": "msg_decoy_user", "role": "user", "text": "Decoy thread content."},
                ],
                "permissions": [],
                "assets": [],
                "blobs": {},
            },
            ATLAS_SID: {
                "title": "Atlas execution lead",
                "directory": "/work/execution/atlas",
                "messages": [
                    {"id": "msg_atlas_user", "role": "user", "text": "Execution lead context."},
                ],
                "permissions": [],
                "assets": [],
                "blobs": {},
            },
            STRAT_SID: {
                "title": "Pinned strategy thread",
                "directory": "/work/strategy/pinned",
                "messages": [],
                "permissions": [],
                "assets": [],
                "blobs": {},
            },
        }
        self.probe_calls: list[str] = []
        self.read_calls: list[str] = []
        self.sent: list[dict[str, Any]] = []
        self.sent_by_key: dict[str, dict[str, Any]] = {}
        self.create_attempts = 0
        self.created: list[dict[str, Any]] = []
        self.created_by_key: dict[str, str] = {}
        self.import_attempts = 0
        self.import_successes = 0
        self.imported_by_key: dict[str, int] = {}
        self.asset_fetch_calls: list[tuple[str, str]] = []
        self.permission_replies: list[tuple[str, str, str]] = []
        self.cancel_calls: list[str] = []
        self.fail_import = False
        self.import_error_text = "native import failed"

    def probe_session(self, ref: Any, raw_session_id: str) -> dict[str, Any]:
        self.probe_calls.append(raw_session_id)
        session = self.sessions.get(raw_session_id)
        if session is None:
            raise KeyError(f"missing {raw_session_id}")
        return {
            "id": raw_session_id,
            "title": session["title"],
            "directory": session["directory"],
        }

    async def read_messages(
        self,
        ref: Any,
        raw_session_id: str,
        *,
        limit: int = 50,
        cursor: str = "",
    ) -> dict[str, Any]:
        self.read_calls.append(raw_session_id)
        session = self.sessions.get(raw_session_id)
        if session is None:
            raise KeyError(f"missing {raw_session_id}")
        return {
            "session_id": raw_session_id,
            "server": "local",
            "title": session["title"],
            "cwd": session["directory"],
            "messages": copy.deepcopy(session["messages"]),
            "permissions": copy.deepcopy(session["permissions"]),
        }

    async def send_prompt(
        self,
        ref: Any,
        raw_session_id: str,
        *,
        text: str,
        idempotency_key: str = "",
        delivery: str = "steer",
    ) -> dict[str, Any]:
        session = self.sessions.get(raw_session_id)
        if session is None:
            raise KeyError(f"missing {raw_session_id}")
        if idempotency_key and idempotency_key in self.sent_by_key:
            return copy.deepcopy(self.sent_by_key[idempotency_key])
        message_id = f"msg_turn_{len(self.sent) + 1}"
        result = {
            "ok": True,
            "session_id": raw_session_id,
            "server": "local",
            "delivery": delivery,
            "message": {
                "id": message_id,
                "role": "user",
                "text": text,
                "created_at": "2026-01-01T00:00:00+00:00",
            },
            "state": "working",
        }
        session["messages"].append({"id": message_id, "role": "user", "text": text})
        self.sent.append(
            {
                "raw_session_id": raw_session_id,
                "text": text,
                "idempotency_key": idempotency_key,
                "message_id": message_id,
            }
        )
        if idempotency_key:
            self.sent_by_key[idempotency_key] = copy.deepcopy(result)
        return result

    def cancel_session(self, ref: Any, raw_session_id: str) -> dict[str, Any]:
        self.cancel_calls.append(raw_session_id)
        return {"ok": True, "session_id": raw_session_id, "server": "local", "state": "idle"}

    def list_assets(
        self,
        ref: Any,
        raw_session_id: str,
        *,
        limit: int = 60,
        cursor: str = "",
        types: tuple[str, ...] = (),
    ) -> dict[str, Any]:
        session = self.sessions.get(raw_session_id)
        if session is None:
            raise KeyError(f"missing {raw_session_id}")
        return {
            "session_id": raw_session_id,
            "server": "local",
            "assets": copy.deepcopy(session["assets"]),
            "has_more": False,
            "cursor": None,
            "counts": {},
            "available": True,
        }

    def fetch_asset_content(self, ref: Any, raw_session_id: str, raw_blob_id: str) -> tuple[bytes, str]:
        self.asset_fetch_calls.append((raw_session_id, raw_blob_id))
        session = self.sessions.get(raw_session_id)
        if session is None or raw_blob_id not in session["blobs"]:
            raise KeyError(f"missing blob {raw_blob_id}")
        return session["blobs"][raw_blob_id]

    def reply_permission(
        self,
        ref: Any,
        raw_session_id: str,
        raw_perm_id: str,
        *,
        decision: str,
        message: str = "",
    ) -> dict[str, Any]:
        session = self.sessions.get(raw_session_id)
        if session is None:
            raise KeyError(f"missing {raw_session_id}")
        known = {str(p.get("id")) for p in session["permissions"]}
        if raw_perm_id not in known:
            raise KeyError(f"missing permission {raw_perm_id}")
        self.permission_replies.append((raw_session_id, raw_perm_id, decision))
        return {
            "ok": True,
            "session_id": raw_session_id,
            "server": "local",
            "perm_id": raw_perm_id,
            "decision": decision,
        }

    async def stream_events(
        self,
        ref: Any,
        raw_session_id: str,
        *,
        is_disconnected: Any,
        shutdown_event: Any = None,
    ):
        session = self.sessions.get(raw_session_id)
        if session is None:
            raise KeyError(f"missing {raw_session_id}")
        snapshot = {
            "session_id": raw_session_id,
            "server": "local",
            "cwd": session["directory"],
            "target_name": RAW_TARGET,
            "messages": copy.deepcopy(session["messages"]),
            "permissions": [{"id": "perm_src01", "session_id": raw_session_id}],
            "assets": [
                {
                    "id": "ast_src01",
                    "blob_id": "blob_src01",
                    "session_id": raw_session_id,
                    "url": f"/api/opencode/sessions/{raw_session_id}/assets/blob_src01/content",
                }
            ],
        }
        yield "event: snapshot\ndata: " + json.dumps(snapshot) + "\n\n"
        delta = {
            "session_id": raw_session_id,
            "server": "local",
            "cwd": session["directory"],
            "text": "streamed",
        }
        yield "event: delta\ndata: " + json.dumps(delta) + "\n\n"

    async def create_session(
        self,
        ref: Any,
        *,
        title: str,
        directory: str,
        handoff_key: str = "",
    ) -> dict[str, Any]:
        self.create_attempts += 1
        if handoff_key and handoff_key in self.created_by_key:
            sid = self.created_by_key[handoff_key]
            return {"id": sid, "title": title, "directory": directory}
        sid = f"ses_dest{len(self.created) + 1}"
        self.created_by_key[handoff_key] = sid
        self.created.append({"id": sid, "title": title, "directory": directory, "handoff_key": handoff_key})
        self.sessions[sid] = {
            "title": title,
            "directory": directory,
            "messages": [],
            "permissions": [],
            "assets": [],
            "blobs": {},
        }
        return {"id": sid, "title": title, "directory": directory}

    async def import_history(
        self,
        ref: Any,
        raw_session_id: str,
        messages: list[dict[str, Any]],
        *,
        handoff_key: str = "",
    ) -> dict[str, Any]:
        self.import_attempts += 1
        if self.fail_import:
            raise RuntimeError(self.import_error_text)
        session = self.sessions.get(raw_session_id)
        if session is None:
            raise KeyError(f"missing {raw_session_id}")
        if handoff_key and handoff_key in self.imported_by_key:
            return {"ok": True, "imported": 0, "skipped": len(messages)}
        for index, message in enumerate(messages):
            session["messages"].append(
                {
                    "id": f"msg_import_{index}",
                    "role": str(message.get("role") or "user"),
                    "text": str(message.get("text") or ""),
                }
            )
        if handoff_key:
            self.imported_by_key[handoff_key] = len(messages)
        self.import_successes += 1
        return {"ok": True, "imported": len(messages), "skipped": 0}


def _service(adapter: FakeAdapter, tmp_path: Path, cfg: BoardConfig | None = None, clock=None) -> StrategySessionService:
    return StrategySessionService(
        adapter,
        state_dir=tmp_path / "strategy-state",
        cfg=cfg,
        clock=clock,
    )


def _public_strings(value: Any):
    if isinstance(value, dict):
        for key, item in value.items():
            yield str(key)
            yield from _public_strings(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            yield from _public_strings(item)
    elif isinstance(value, (bytes, bytearray)):
        return
    elif value is not None:
        yield str(value)


def _assert_no_raw(value: Any, *, extra: list[str] | None = None) -> None:
    joined = "\n".join(_public_strings(value))
    for raw in [*RAW_VALUES, *(extra or [])]:
        assert raw not in joined, f"raw value leaked into public payload: {raw!r}"
    assert not re.search(r"\bses_[A-Za-z0-9]{12,}\b", joined)


def _establish_direct(
    adapter: FakeAdapter,
    tmp_path: Path,
    cfg: BoardConfig | None = None,
    **kwargs: Any,
) -> dict[str, Any]:
    options: dict[str, Any] = {
        "raw_session_id": SOURCE_SID,
        "title": SOURCE_TITLE,
        "directory": SOURCE_DIR,
        "raw_target_name": RAW_TARGET,
        "upstream_ref": UPSTREAM,
        "app": "opencode-desktop",
    }
    options.update(kwargs)
    service = _service(adapter, tmp_path, cfg)
    return service.establish_session(binding(), **options)


def test_handle_registry_private_state_handle_shapes_and_redaction(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    cfg, _pins = _write_config(tmp_path)
    adapter = FakeAdapter()
    caplog.set_level(logging.INFO, logger="amaryl.strategy_handles")
    result = establish_session(
        adapter,
        binding(),
        state_dir=tmp_path / "strategy-state",
        cfg=cfg,
        raw_session_id=SOURCE_SID,
        title=SOURCE_TITLE,
        directory=SOURCE_DIR,
        raw_target_name=RAW_TARGET,
        upstream_ref=UPSTREAM,
    )
    assert result["mode"] == "direct_resume"
    handle = result["session_handle"]
    assert re.fullmatch(r"sh1_[0-9a-f]{32}", handle)
    assert re.fullmatch(r"ph1_[0-9a-f]{32}", result["participant_handle"])
    assert re.fullmatch(r"hh1_[0-9a-f]{32}", result["host_ref"])
    assert SOURCE_SID not in handle
    _assert_no_raw(result)

    state_dir = tmp_path / "strategy-state"
    registry_path = state_dir / "strategy_handles.json"
    assert stat.S_IMODE(state_dir.stat().st_mode) == 0o700
    assert stat.S_IMODE(registry_path.stat().st_mode) == 0o600
    assert stat.S_IMODE((state_dir / "strategy_handles.lock").stat().st_mode) == 0o600
    raw_registry = registry_path.read_text(encoding="utf-8")
    for transcript in (
        "We discussed the pricing constraint.",
        "Keep the one-time copy explicit.",
        "Decoy thread content.",
    ):
        assert transcript not in raw_registry
    stored = json.loads(raw_registry)
    record = stored["sessions"][handle]
    assert record["kind"] == "strategy"
    assert record["state"] == "active"

    resolved = resolve_session(handle, binding(), operation="read", state_dir=state_dir)
    assert resolved.session_handle == handle
    assert resolved.raw.raw_session_id == SOURCE_SID
    assert SOURCE_SID not in repr(resolved.raw)
    assert SOURCE_SID not in repr(resolved)
    assert SOURCE_DIR not in repr(resolved.raw)
    assert SOURCE_SID not in json.dumps(resolved.to_public())

    # Log filter and redactor are defense-in-depth against raw identifiers.
    logger = logging.getLogger("test.strategy.redaction")
    logger.addFilter(StrategyLogFilter([SOURCE_SID, SOURCE_DIR, RAW_TARGET]))
    with caplog.at_level(logging.INFO, logger="test.strategy.redaction"):
        logger.info("leaked %s in %s via %s and perm_src01", SOURCE_SID, SOURCE_DIR, RAW_TARGET)
    filtered = caplog.text
    for raw in (SOURCE_SID, SOURCE_DIR, RAW_TARGET, "perm_src01"):
        assert raw not in filtered
    assert "[redacted" in filtered
    assert SOURCE_SID not in redact_strategy_text(f"session {SOURCE_SID} in {SOURCE_DIR}")


def test_binding_authorization_operation_enforcement_and_raw_id_rejection(tmp_path: Path) -> None:
    cfg, _pins = _write_config(tmp_path)
    adapter = FakeAdapter()
    service = _service(adapter, tmp_path, cfg)
    result = service.establish_session(
        binding(),
        raw_session_id=SOURCE_SID,
        title=SOURCE_TITLE,
        directory=SOURCE_DIR,
        raw_target_name=RAW_TARGET,
        upstream_ref=UPSTREAM,
        operations=("read",),
    )
    handle = result["session_handle"]

    for override in (
        {"principal": "other-principal"},
        {"client": "other-client"},
        {"account": "other-account"},
        {"project": "other-project"},
        {"destination": "other-destination"},
        {"revision": "rev2"},
        {"participant": "other-participant"},
        {"kind": "execution"},
    ):
        with pytest.raises(StrategyHandleForbidden) as exc_info:
            service.read_session(handle, binding(**override))
        assert exc_info.value.status_code == 403
        _assert_no_raw(exc_info.value.to_public())

    with pytest.raises(StrategyHandleForbidden):
        service.read_session(handle, None)
    incomplete = binding()
    incomplete.pop("project")
    with pytest.raises(StrategyHandleForbidden):
        service.read_session(handle, incomplete)
    # The handle only permits "read"; write operations fail closed.
    with pytest.raises(StrategyHandleForbidden):
        service.send_prompt(handle, "not allowed", binding())
    with pytest.raises(StrategyHandleForbidden):
        service.cancel_session(handle, binding())
    with pytest.raises(StrategyHandleForbidden):
        service.unlink_session(handle, caller=binding())
    with pytest.raises(StrategyHandleForbidden):
        service.registry.resolve_session(handle, binding(), operation="delete")

    # Raw session ids and unknown/other-prefix handles are never resolved.
    with pytest.raises(StrategyHandleNotFound) as raw_exc:
        service.read_session(SOURCE_SID, binding())
    assert raw_exc.value.status_code == 404
    with pytest.raises(StrategyHandleNotFound):
        service.read_session("sh1_" + "0" * 32, binding())
    with pytest.raises(StrategyHandleNotFound):
        service.read_session("ph1_" + "0" * 32, binding())
    with pytest.raises(StrategyHandleNotFound):
        service.read_session("not-a-handle", binding())

    read = service.read_session(handle, binding())
    assert read["ok"] is True
    assert read["session_handle"] == handle
    assert read["messages"][0]["text"] == "We discussed the pricing constraint."
    _assert_no_raw(read)


def test_expiry_rotation_revocation_and_unlink_semantics(tmp_path: Path) -> None:
    cfg, _pins = _write_config(tmp_path)
    adapter = FakeAdapter()
    now = [1000.0]
    service = _service(adapter, tmp_path, cfg, clock=lambda: now[0])
    created = service.establish_session(
        binding(),
        raw_session_id=SOURCE_SID,
        title=SOURCE_TITLE,
        directory=SOURCE_DIR,
        raw_target_name=RAW_TARGET,
        upstream_ref=UPSTREAM,
        ttl_seconds=60,
        now=1000.0,
    )
    expiring = created["session_handle"]
    assert service.read_session(expiring, binding(), now=1030.0)["ok"] is True
    with pytest.raises(StrategyHandleNotFound) as expired_exc:
        service.read_session(expiring, binding(), now=1061.0)
    assert expired_exc.value.status_code == 404
    with pytest.raises(StrategyHandleNotFound):
        service.registry.rotate_handle(expiring, binding(), operation="read", now=1061.0)

    rot = service.registry.create_session(
        raw_session_id=SOURCE_SID,
        app="opencode-desktop",
        binding=binding(),
        raw_target_name=RAW_TARGET,
        upstream_ref=UPSTREAM,
        workspace_dir=SOURCE_DIR,
        title=SOURCE_TITLE,
        operations=("read",),
        now=1000.0,
    )
    old_handle = str(rot)
    new_handle = str(rotate_handle(old_handle, binding(), operation="read", now=1001.0, registry=service.registry))
    assert new_handle != old_handle
    assert re.fullmatch(r"sh1_[0-9a-f]{32}", new_handle)
    with pytest.raises(StrategyHandleGone) as gone_exc:
        service.read_session(old_handle, binding())
    assert gone_exc.value.status_code == 410
    assert service.read_session(new_handle, binding())["ok"] is True
    raw_registry = json.loads((tmp_path / "strategy-state" / "strategy_handles.json").read_text(encoding="utf-8"))
    assert raw_registry["sessions"][old_handle]["native"]["session_id"] == ""
    assert raw_registry["sessions"][new_handle]["native"]["session_id"] == SOURCE_SID

    revoked = revoke_handle(new_handle, caller=binding(), reason="account switch", registry=service.registry)
    assert revoked["state"] == "revoked"
    assert revoked["native_history_deleted"] is False
    with pytest.raises(StrategyHandleGone):
        service.read_session(new_handle, binding())
    again = revoke_handle(new_handle, caller=binding(), registry=service.registry)
    assert again["already_gone"] is True
    assert adapter.sessions[SOURCE_SID]["messages"]

    unlink_target = service.registry.create_session(
        raw_session_id=SOURCE_SID,
        app="opencode-desktop",
        binding=binding(revision="rev-unlink"),
        raw_target_name=RAW_TARGET,
        upstream_ref=UPSTREAM,
        workspace_dir=SOURCE_DIR,
        title=SOURCE_TITLE,
        operations=("read", "delete"),
    )
    unlinked = service.unlink_session(str(unlink_target), caller=binding(revision="rev-unlink"))
    assert unlinked["state"] == "unlinked"
    assert unlinked["native_history_deleted"] is False
    with pytest.raises(StrategyHandleGone):
        service.read_session(str(unlink_target), binding(revision="rev-unlink"))
    with pytest.raises(StrategyHandleGone):
        service.unlink_session(str(unlink_target), caller=binding(revision="rev-unlink"))
    assert adapter.sessions[SOURCE_SID]["messages"]
    assert unlink_handle(str(unlink_target), caller=binding(revision="rev-unlink"), registry=service.registry)["already_gone"] is True


def test_direct_resume_uses_exact_thread_and_never_same_title_decoy(tmp_path: Path) -> None:
    cfg, _pins = _write_config(tmp_path)
    adapter = FakeAdapter()
    service = _service(adapter, tmp_path, cfg)
    result = service.establish_session(
        binding(),
        raw_session_id=SOURCE_SID,
        title=SOURCE_TITLE,
        directory=SOURCE_DIR,
        raw_target_name=RAW_TARGET,
        upstream_ref=UPSTREAM,
    )
    assert result["mode"] == "direct_resume"
    assert result["requires_confirmation"] is False
    assert result["session_handle"]
    assert adapter.probe_calls == [SOURCE_SID]
    assert adapter.create_attempts == 0
    assert adapter.import_attempts == 0
    assert DECOY_SID not in adapter.probe_calls
    assert DECOY_SID not in adapter.read_calls
    _assert_no_raw(result)

    read = service.read_session(result["session_handle"], binding())
    texts = [m["text"] for m in read["messages"]]
    assert "We discussed the pricing constraint." in texts
    assert "Keep the one-time copy explicit." in texts
    assert "Decoy thread content." not in texts
    assert read["permissions"][0]["permission_handle"].startswith("pm1_")
    _assert_no_raw(read)

    decoy_before = copy.deepcopy(adapter.sessions[DECOY_SID])
    # Same title alone can never select the decoy when the exact source id is absent.
    with pytest.raises(StrategyHandleNotFound) as missing_exc:
        service.establish_session(
            binding(),
            raw_session_id="ses_missing",
            title=SOURCE_TITLE,
            directory=SOURCE_DIR,
            raw_target_name=RAW_TARGET,
        )
    assert missing_exc.value.status_code == 404
    assert adapter.sessions[DECOY_SID] == decoy_before
    # Exact id with the decoy directory is an identity mismatch, not a silent fallback.
    with pytest.raises(StrategyHandleConflict) as mismatch_exc:
        service.establish_session(
            binding(),
            raw_session_id=SOURCE_SID,
            title=SOURCE_TITLE,
            directory=DECOY_DIR,
            raw_target_name=RAW_TARGET,
        )
    assert mismatch_exc.value.status_code == 409
    assert adapter.sessions[DECOY_SID] == decoy_before
    assert adapter.create_attempts == 0


def test_restart_persistence_and_idempotent_private_turn(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    cfg, _pins = _write_config(tmp_path)
    adapter = FakeAdapter()
    state_dir = tmp_path / "strategy-state"
    caplog.set_level(logging.INFO, logger="amaryl.strategy_handles")
    service = StrategySessionService(adapter, state_dir=state_dir, cfg=cfg)
    created = service.establish_session(
        binding(),
        raw_session_id=SOURCE_SID,
        title=SOURCE_TITLE,
        directory=SOURCE_DIR,
        raw_target_name=RAW_TARGET,
        upstream_ref=UPSTREAM,
    )
    handle = created["session_handle"]
    probe_calls = len(adapter.probe_calls)
    read_calls = len(adapter.read_calls)
    message_count_before = len(adapter.sessions[SOURCE_SID]["messages"])

    first = service.send_prompt(handle, "One private turn", binding(), idempotency_key="turn-key-1")
    assert first["idempotent_replay"] is False
    assert first["reconciled"] is False
    assert first["idempotency_key"].startswith(HANDOFF_KEY_PREFIX)
    assert len(adapter.sent) == 1
    assert len(adapter.sessions[SOURCE_SID]["messages"]) == message_count_before + 1
    _assert_no_raw(first)
    registry_text = (state_dir / "strategy_handles.json").read_text(encoding="utf-8")
    assert "One private turn" not in registry_text
    assert "We discussed the pricing constraint." not in registry_text

    # Simulated restart: a fresh service/registry reloads handles from disk without
    # reopening Desktop or re-probing/creating the native thread.
    restarted = StrategySessionService(adapter, state_dir=state_dir, cfg=cfg)
    reread = restarted.read_session(handle, binding())
    assert [m["text"] for m in reread["messages"]][-1] == "One private turn"
    assert len(adapter.probe_calls) == probe_calls
    assert len(adapter.read_calls) == read_calls + 1
    assert adapter.create_attempts == 0
    assert adapter.import_attempts == 0

    replay = restarted.send_prompt(handle, "One private turn", binding(), idempotency_key="turn-key-1")
    assert replay["idempotent_replay"] is True
    assert replay["reconciled"] is True
    assert replay["message"]["id"] == first["message"]["id"]
    assert len(adapter.sent) == 1
    assert len(adapter.sessions[SOURCE_SID]["messages"]) == message_count_before + 1
    _assert_no_raw(replay)

    with pytest.raises(StrategyHandleConflict) as conflict_exc:
        restarted.send_prompt(handle, "Different text", binding(), idempotency_key="turn-key-1")
    assert conflict_exc.value.status_code == 409
    assert len(adapter.sent) == 1

    second = restarted.send_prompt(handle, "One private turn", binding(), idempotency_key="turn-key-2")
    assert second["idempotent_replay"] is False
    assert second["idempotency_key"] != first["idempotency_key"]
    assert len(adapter.sent) == 2
    _assert_no_raw(second)

    for raw in (SOURCE_SID, SOURCE_DIR, RAW_TARGET, UPSTREAM, "One private turn"):
        assert raw not in caplog.text


def test_handoff_preview_metadata_and_no_sync_notice(tmp_path: Path) -> None:
    cfg, _pins = _write_config(tmp_path)
    adapter = FakeAdapter()
    service = _service(adapter, tmp_path, cfg)
    preview = service.establish_session(
        binding(),
        raw_session_id=SOURCE_SID,
        title=SOURCE_TITLE,
        directory=SOURCE_DIR,
        raw_target_name=RAW_TARGET,
        upstream_ref=UPSTREAM,
        transfer_only=True,
        handoff_key="handoff-preview-1",
        source={
            "destination": "other-desk",
            "account": ACCOUNT,
        },
    )
    assert preview["mode"] == "handoff_preview"
    assert preview["requires_confirmation"] is True
    assert preview["handoff_key"].startswith(HANDOFF_KEY_PREFIX)
    assert "handoff-preview-1" not in preview["handoff_key"]
    assert preview["coverage"]["messages"] == 2
    assert preview["coverage"]["turns"] == 2
    assert preview["coverage"]["digest_count"] == 2
    assert len(preview["coverage"]["digests"]) == 2
    assert preview["coverage"]["latest_digest"]
    assert preview["omissions"] == list(HANDOFF_OMISSIONS)
    assert preview["no_sync_notice"] == NO_SYNC_NOTICE
    assert preview["source"]["kind"] == "strategy"
    assert preview["source"]["app"] == "opencode-desktop"
    assert preview["source"]["verified"] is True
    assert preview["source"]["binding_ref"].startswith("bs1_")
    assert preview["source"]["workspace_ref"].startswith("ws1_")
    assert preview["destination"]["destination_ref"].startswith("dst_")
    assert preview["destination"]["account_ref"].startswith("ac_")
    assert preview["destination"]["project_ref"].startswith("prj_")
    assert "session_handle" not in preview
    _assert_no_raw(preview)
    assert adapter.create_attempts == 0
    assert adapter.import_attempts == 0
    assert adapter.probe_calls == [SOURCE_SID]

    stored = service.registry.get_handoff("handoff-preview-1")
    assert stored is not None
    assert stored["status"] == "preview"
    assert "We discussed the pricing constraint." not in json.dumps(stored)


def test_handoff_confirm_failure_preserves_setup_and_reconciles_retries(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    cfg, pins = _write_config(tmp_path)
    adapter = FakeAdapter()
    service = _service(adapter, tmp_path, cfg)
    caplog.set_level(logging.INFO, logger="amaryl.strategy_handles")
    direct = service.establish_session(
        binding(),
        raw_session_id=SOURCE_SID,
        title=SOURCE_TITLE,
        directory=SOURCE_DIR,
        raw_target_name=RAW_TARGET,
        upstream_ref=UPSTREAM,
    )
    source_handle = direct["session_handle"]
    service.send_prompt(source_handle, "Working turn before transfer", binding(), idempotency_key="pre-transfer")
    source_message_count = len(adapter.sessions[SOURCE_SID]["messages"])
    assert source_message_count == 3

    preview = service.establish_session(
        binding(),
        raw_session_id=SOURCE_SID,
        title=SOURCE_TITLE,
        directory=SOURCE_DIR,
        raw_target_name=RAW_TARGET,
        upstream_ref=UPSTREAM,
        transfer_only=True,
        handoff_key="handoff-lifecycle-1",
    )
    assert preview["mode"] == "handoff_preview"
    assert preview["coverage"]["messages"] == 3

    adapter.fail_import = True
    adapter.import_error_text = f"native import failed {SOURCE_SID} {SOURCE_DIR} {UPSTREAM}"
    with pytest.raises(StrategyNativeError) as failed_exc:
        service.establish_session(
            binding(),
            confirm=True,
            transfer_only=True,
            handoff_key="handoff-lifecycle-1",
        )
    assert failed_exc.value.status_code == 502
    _assert_no_raw(failed_exc.value.to_public())
    for raw in (SOURCE_SID, SOURCE_DIR, UPSTREAM):
        assert raw not in caplog.text
        assert raw not in str(failed_exc.value)
    assert adapter.create_attempts == 1
    assert adapter.import_attempts == 1
    assert adapter.import_successes == 0
    stored_failed = service.registry.get_handoff("handoff-lifecycle-1")
    assert stored_failed is not None
    assert stored_failed["status"] == "failed"
    assert stored_failed["native_destination"]["session_id"] == DEST_SID

    # Failed transfer preserves the last working source setup.
    assert service.read_session(source_handle, binding())["messages"][-1]["text"] == "Working turn before transfer"
    service.send_prompt(source_handle, "Still working after failure", binding(), idempotency_key="post-failure")
    assert len(adapter.sessions[SOURCE_SID]["messages"]) == 4

    # Retry reuses the already-created destination and imports exactly once.
    adapter.fail_import = False
    completed = service.establish_session(
        binding(),
        confirm=True,
        transfer_only=True,
        handoff_key="handoff-lifecycle-1",
        destination_title="Strategy check-in copy",
    )
    assert completed["mode"] == "handoff_complete"
    assert completed["requires_confirmation"] is False
    assert completed["reconciled"] is False
    assert completed["idempotent_replay"] is False
    assert completed["imported"] == 4
    assert completed["skipped"] == 0
    assert completed["destination"]["title"] == "Strategy check-in copy"
    assert completed["session_handle"] != source_handle
    assert adapter.create_attempts == 1
    assert adapter.import_attempts == 2
    assert adapter.import_successes == 1
    assert len(adapter.sessions[DEST_SID]["messages"]) == 4
    assert [m["text"] for m in adapter.sessions[DEST_SID]["messages"]] == [
        m["text"] for m in adapter.sessions[SOURCE_SID]["messages"]
    ]
    _assert_no_raw(completed)

    # Idempotent replay returns the same destination without re-importing.
    replay = service.establish_session(binding(), confirm=True, handoff_key="handoff-lifecycle-1")
    assert replay["mode"] == "handoff_complete"
    assert replay["idempotent_replay"] is True
    assert replay["reconciled"] is True
    assert replay["session_handle"] == completed["session_handle"]
    assert adapter.create_attempts == 1
    assert adapter.import_attempts == 2
    assert len(adapter.sessions[DEST_SID]["messages"]) == 4
    _assert_no_raw(replay)

    # Successful transfer supersedes the old source handle; native history stays.
    with pytest.raises(StrategyHandleGone) as superseded_exc:
        service.read_session(source_handle, binding())
    assert superseded_exc.value.status_code == 410
    assert len(adapter.sessions[SOURCE_SID]["messages"]) == 4
    dest_read = service.read_session(completed["session_handle"], binding())
    assert [m["text"] for m in dest_read["messages"]] == [m["text"] for m in adapter.sessions[SOURCE_SID]["messages"]]
    _assert_no_raw(dest_read)

    # Cancelling a completed handoff is refused.
    with pytest.raises(StrategyHandleConflict):
        service.cancel_handoff("handoff-lifecycle-1", binding=binding())
    # Strategy operations never touch the Execution pins file or lead resolution.
    assert pins.read_text(encoding="utf-8") == f"atlas-lead={ATLAS_SID}\nstrategy-analyst={STRAT_SID}\n"
    assert resolve_lead(cfg, "atlas-lead") == ("atlas-lead", ATLAS_SID)
    assert execution_pinned_session_map(cfg) == {ATLAS_SID: "atlas-lead"}


def test_handoff_cancel_preserves_setup_and_rejects_confirm(tmp_path: Path) -> None:
    cfg, _pins = _write_config(tmp_path)
    adapter = FakeAdapter()
    service = _service(adapter, tmp_path, cfg)
    direct = service.establish_session(
        binding(),
        raw_session_id=SOURCE_SID,
        title=SOURCE_TITLE,
        directory=SOURCE_DIR,
        raw_target_name=RAW_TARGET,
        upstream_ref=UPSTREAM,
    )
    source_handle = direct["session_handle"]
    preview = service.establish_session(
        binding(),
        raw_session_id=SOURCE_SID,
        title=SOURCE_TITLE,
        directory=SOURCE_DIR,
        raw_target_name=RAW_TARGET,
        upstream_ref=UPSTREAM,
        transfer_only=True,
        handoff_key="handoff-cancel-1",
    )
    assert preview["mode"] == "handoff_preview"
    with pytest.raises(StrategyHandleForbidden):
        service.cancel_handoff("handoff-cancel-1", binding=binding(revision="rev2"))
    cancelled = service.cancel_handoff("handoff-cancel-1", binding=binding())
    assert cancelled["mode"] == "handoff_cancelled"
    assert cancelled["cancelled"] is True
    assert cancelled["session_handle"] is None
    _assert_no_raw(cancelled)
    with pytest.raises(StrategyHandleConflict) as confirm_exc:
        service.establish_session(binding(), confirm=True, transfer_only=True, handoff_key="handoff-cancel-1")
    assert confirm_exc.value.status_code == 409
    assert adapter.create_attempts == 0
    assert adapter.import_attempts == 0
    assert service.read_session(source_handle, binding())["ok"] is True
    with pytest.raises(StrategyHandleNotFound) as unknown_exc:
        service.cancel_handoff("never-seen-key", binding=binding())
    assert unknown_exc.value.status_code == 404


def test_assets_permissions_cancel_and_stream_sanitization(tmp_path: Path) -> None:
    cfg, _pins = _write_config(tmp_path)
    adapter = FakeAdapter()
    service = _service(adapter, tmp_path, cfg)
    direct = service.establish_session(
        binding(),
        raw_session_id=SOURCE_SID,
        title=SOURCE_TITLE,
        directory=SOURCE_DIR,
        raw_target_name=RAW_TARGET,
        upstream_ref=UPSTREAM,
    )
    handle = direct["session_handle"]

    assets = service.read_assets(handle, binding())
    assert assets["ok"] is True
    assert assets["session_handle"] == handle
    assert assets["host_ref"].startswith("hh1_")
    assert len(assets["assets"]) == 1
    asset = assets["assets"][0]
    assert asset["id"].startswith("bh1_")
    assert asset["url"] == f"/api/opencode/sessions/{handle}/assets/{asset['id']}/content"
    _assert_no_raw(assets)

    blob_handle = asset["id"]
    fetched = service.fetch_asset(handle, blob_handle, binding())
    assert fetched["content"] == b"PNGDATA"
    assert fetched["mime"] == "image/png"
    assert fetched["blob_handle"] == blob_handle
    assert fetched["url"] == f"/api/opencode/sessions/{handle}/assets/{blob_handle}/content"
    _assert_no_raw({k: v for k, v in fetched.items() if k != "content"})
    assert adapter.asset_fetch_calls == [(SOURCE_SID, "blob_src01")]
    with pytest.raises(StrategyHandleNotFound):
        service.fetch_asset(handle, "bh1_" + "0" * 32, binding())
    with pytest.raises(StrategyHandleForbidden):
        service.fetch_asset(handle, blob_handle, binding(revision="rev2"))

    read = service.read_session(handle, binding())
    permission_handle = read["permissions"][0]["permission_handle"]
    assert permission_handle.startswith("pm1_")
    assert read["permissions"][0]["id"] == permission_handle
    _assert_no_raw(read)
    replied = service.reply_permission(
        handle,
        permission_handle,
        decision="once",
        message="approved",
        caller=binding(),
    )
    assert replied["decision"] == "once"
    assert replied["permission_handle"] == permission_handle
    assert adapter.permission_replies == [(SOURCE_SID, "perm_src01", "once")]
    _assert_no_raw(replied)
    with pytest.raises(StrategyHandleInvalid):
        service.reply_permission(handle, permission_handle, decision="maybe", caller=binding())
    with pytest.raises(StrategyHandleNotFound):
        service.reply_permission(handle, "pm1_" + "0" * 32, decision="once", caller=binding())

    cancelled = service.cancel_session(handle, binding())
    assert cancelled["state"] == "idle"
    assert adapter.cancel_calls == [SOURCE_SID]
    _assert_no_raw(cancelled)

    async def _collect() -> list[str]:
        frames: list[str] = []
        async for frame in service.stream_events(handle, binding(), is_disconnected=lambda: False):
            frames.append(frame)
        return frames

    frames = asyncio.run(_collect())
    assert len(frames) == 2
    stream_text = "".join(frames)
    for raw in RAW_VALUES:
        assert raw not in stream_text, f"raw value leaked into SSE frame: {raw!r}"
    assert handle in stream_text
    assert permission_handle in stream_text
    assert f"/api/opencode/sessions/{handle}/assets/" in stream_text
    assert "event: snapshot" in stream_text
    assert "event: delta" in stream_text
    for frame in frames:
        event_lines = [line for line in frame.splitlines() if line.startswith("event:")]
        assert len(event_lines) == 1
        assert event_lines[0].split(":", 1)[1].strip() in {"snapshot", "delta", "heartbeat", "error", "message", "status"}
        data_lines = [line for line in frame.splitlines() if line.startswith("data:")]
        assert data_lines
        payload = json.loads(data_lines[0].split(":", 1)[1].strip())
        assert payload["session_handle"] == handle
        _assert_no_raw(payload)


def test_strategy_isolation_guards_and_execution_state_untouched(tmp_path: Path) -> None:
    cfg, pins = _write_config(tmp_path)
    adapter = FakeAdapter()
    pins_before = pins.read_text(encoding="utf-8")

    assert execution_pinned_session_map(cfg) == {ATLAS_SID: "atlas-lead"}
    assert strategy_pin_entries(cfg) == [("atlas-lead", ATLAS_SID)]
    assert is_execution_pinned_session(cfg, ATLAS_SID) is True
    assert is_execution_owned_session(cfg, ATLAS_SID) is True
    assert is_execution_owned_session(cfg, STRAT_SID) is False
    assert is_execution_owned_session(cfg, SOURCE_SID) is False
    with pytest.raises(StrategyIsolationError) as iso_exc:
        assert_session_not_execution_owned(cfg, ATLAS_SID)
    assert iso_exc.value.status_code == 403
    assert iso_exc.value.code == "isolation_violation"
    assert ATLAS_SID not in json.dumps(iso_exc.value.to_public())
    assert_session_not_execution_owned(cfg, SOURCE_SID)
    assert resolve_lead(cfg, "atlas-lead") == ("atlas-lead", ATLAS_SID)

    assert validate_strategy_target(cfg, RAW_TARGET) == RAW_TARGET
    for bad in ("atlas-lead", "unknown-target", ""):
        with pytest.raises(StrategyIsolationError):
            validate_strategy_target(cfg, bad)

    strategy_target = strategy_opencode_target(cfg, target_name=RAW_TARGET)
    assert strategy_target.kind == "strategy"
    assert strategy_target.is_strategy is True
    assert strategy_target.upstream_base == UPSTREAM
    assert strategy_target.server_key == "local"
    assert strategy_opencode_target(cfg, target_name=RAW_TARGET, upstream_base=UPSTREAM).is_strategy is True
    with pytest.raises(StrategyIsolationError):
        strategy_opencode_target(cfg, target_name="atlas-lead")
    with pytest.raises(OpenCodeSecurityError):
        strategy_opencode_target(cfg, target_name=RAW_TARGET, upstream_base="http://example.com:4096")

    ref = NativeSessionRef(
        raw_session_id=SOURCE_SID,
        raw_target_name=RAW_TARGET,
        upstream_ref="",
        workspace_dir=SOURCE_DIR,
        app="opencode-desktop",
        kind="strategy",
    )
    from_ref = opencode_target_from_ref(ref, cfg)
    assert from_ref.kind == "strategy"
    assert from_ref.is_strategy is True
    loopback_ref = NativeSessionRef(raw_session_id=SOURCE_SID, raw_target_name="", upstream_ref=UPSTREAM)
    assert opencode_target_from_ref(loopback_ref, cfg).kind == "strategy"
    assert opencode_target_from_ref(loopback_ref, None).kind == "strategy"
    bad_target_ref = NativeSessionRef(raw_session_id=SOURCE_SID, raw_target_name="atlas-lead")
    with pytest.raises(StrategyIsolationError):
        opencode_target_from_ref(bad_target_ref, cfg)
    bad_upstream_ref = NativeSessionRef(raw_session_id=SOURCE_SID, upstream_ref="http://example.com:4096")
    with pytest.raises(OpenCodeSecurityError):
        opencode_target_from_ref(bad_upstream_ref, cfg)
    execution_target = OpenCodeTarget(upstream_base=UPSTREAM, password_file=None, server_key="local")
    assert execution_target.is_strategy is False
    with pytest.raises(StrategyIsolationError):
        OpenCodeStrategyAdapter(None, cfg, target=execution_target)  # type: ignore[arg-type]
    strategy_adapter = OpenCodeStrategyAdapter(None, cfg, target=strategy_target)  # type: ignore[arg-type]
    assert strategy_adapter._target_for(ref) is strategy_target

    service = _service(adapter, tmp_path, cfg)
    with pytest.raises(StrategyIsolationError):
        service.establish_session(
            binding(),
            raw_session_id=ATLAS_SID,
            title="Atlas execution lead",
            directory="/work/execution/atlas",
            raw_target_name=RAW_TARGET,
        )
    with pytest.raises(StrategyIsolationError):
        service.establish_session(
            binding(),
            raw_session_id=SOURCE_SID,
            title=SOURCE_TITLE,
            directory=SOURCE_DIR,
            raw_target_name="atlas-lead",
        )
    assert adapter.probe_calls == []

    direct = service.establish_session(
        binding(),
        raw_session_id=SOURCE_SID,
        title=SOURCE_TITLE,
        directory=SOURCE_DIR,
        raw_target_name=RAW_TARGET,
        upstream_ref=UPSTREAM,
    )
    _assert_no_raw(direct)
    assert pins.read_text(encoding="utf-8") == pins_before
    assert resolve_lead(cfg, "atlas-lead") == ("atlas-lead", ATLAS_SID)
    assert execution_pinned_session_map(cfg) == {ATLAS_SID: "atlas-lead"}
    assert is_execution_pinned_session(cfg, ATLAS_SID) is True
    assert is_execution_owned_session(cfg, direct["session_handle"]) is False
    assert SOURCE_SID not in pins.read_text(encoding="utf-8")
    assert direct["session_handle"] not in pins.read_text(encoding="utf-8")


def test_strategy_identity_refs_and_errors_are_opaque(tmp_path: Path) -> None:
    refs = strategy_identity_refs(
        app="opencode-desktop",
        raw_session_id=SOURCE_SID,
        session_title=SOURCE_TITLE,
        directory=SOURCE_DIR,
    )
    assert refs["binding_ref"].startswith("bs1_")
    assert refs["workspace_ref"].startswith("ws1_")
    assert refs["session_title"] == SOURCE_TITLE
    assert "directory" not in refs
    assert "session_id" not in refs
    payload = json.dumps(refs)
    for raw in (SOURCE_SID, SOURCE_DIR):
        assert raw not in payload
    assert refs["binding_ref"] == strategy_binding_ref("opencode-desktop", SOURCE_SID)
    assert refs["workspace_ref"] == strategy_workspace_ref("opencode-desktop", SOURCE_DIR)
    assert refs["binding_ref"] != strategy_binding_ref("opencode-server", SOURCE_SID)
    assert refs["workspace_ref"] != strategy_workspace_ref("opencode-server", SOURCE_DIR)
    assert strategy_identity_refs(app="opencode-desktop", raw_session_id="") == {}
    assert normalize_strategy_app(" OpenCode-Desktop ") == "opencode-desktop"
    assert normalize_strategy_app("unknown-app") == ""
    err = StrategyIsolationError("strategy isolation boundary violated")
    assert err.status_code == 403
    assert err.code == "isolation_violation"
    assert err.to_public()["ok"] is False
    assert err.to_public()["error"]["code"] == "isolation_violation"
    assert normalize_strategy_key("same-readable-key") == normalize_strategy_key("same-readable-key")
    assert normalize_strategy_key("same-readable-key").startswith(HANDOFF_KEY_PREFIX)
    assert "same-readable-key" not in normalize_strategy_key("same-readable-key")