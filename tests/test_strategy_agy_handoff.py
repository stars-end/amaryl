"""Acceptance tests for isolated Strategy ACP scope and one-time App->CLI->ACP handoff."""

from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import os
import stat
import sys
from pathlib import Path

import pytest

from amaryl.acp_client import RemoteAgyAcpClient, create_strategy_agy_manager
from amaryl.agy_acp import (
    AgyAcpManager,
    AgySessionRecord,
    StrategyHandoffConflictError,
    StrategyHandoffLoadError,
    StrategyIsolationError,
    agy_chair_map_path,
)
from amaryl.config import BoardConfig
from amaryl.strategy_agy_handoff import (
    IMPORTED_DESTINATION_LABEL,
    NO_SYNC_NOTICE,
    StrategyAgyHandoff,
    build_handoff_preview,
    handoff_key_for,
    isolated_strategy_config,
    strategy_scope_paths,
)


FAKE_STRATEGY_ACP = r'''
import json
import os
import sys
from pathlib import Path


def main():
    args = sys.argv[1:]
    app_data_name = ""
    for i, arg in enumerate(args):
        if arg == "--app-data-dir" and i + 1 < len(args):
            app_data_name = args[i + 1]
    home = Path(os.environ.get("HOME") or str(Path.home()))
    app_dir = home / ".gemini" / app_data_name
    imports_dir = app_dir / "strategy-imports"
    sessions_dir = app_dir / "sessions"
    imports_dir.mkdir(parents=True, exist_ok=True)
    sessions_dir.mkdir(parents=True, exist_ok=True)
    calls_path = app_dir / "calls.jsonl"
    (app_dir / "launch.json").write_text(
        json.dumps(
            {
                "argv": args,
                "home": str(home),
                "has_exec_env": "AMARYL_AGY_ACP" in os.environ,
                "has_chair_map_env": "AMARYL_AGY_CHAIR_MAP" in os.environ,
                "strategy_env": os.environ.get("AMARYL_STRATEGY_ACP", ""),
                "path": os.environ.get("PATH", ""),
            }
        ),
        encoding="utf-8",
    )
    counter = 0

    def log(method, params):
        with calls_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"method": method, "params": params}) + "\n")

    def emit(obj):
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

    def config_options(model="strategy-model-1", thought="high"):
        return [
            {
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": model,
                "options": [
                    {"value": "strategy-model-1", "name": "Strategy Model 1"},
                    {"value": "strategy-model-2", "name": "Strategy Model 2"},
                ],
            },
            {
                "id": "thought_level",
                "name": "Thinking",
                "category": "thought_level",
                "type": "select",
                "currentValue": thought,
                "options": [{"value": "low", "name": "Low"}, {"value": "high", "name": "High"}],
            },
        ]

    def find_session(sid):
        for path in list(imports_dir.glob("*.json")) + list(sessions_dir.glob("*.json")):
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                continue
            if data.get("cli_session_id") == sid or data.get("sessionId") == sid:
                return path, data
        return None, None

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        msg = json.loads(line)
        mid = msg.get("id")
        method = msg.get("method", "")
        params = msg.get("params") or {}
        if method == "initialize":
            log(method, params)
            emit(
                {
                    "jsonrpc": "2.0",
                    "id": mid,
                    "result": {
                        "protocolVersion": 1,
                        "agentInfo": {"name": "Fake Strategy ACP", "version": "2.0.0"},
                        "agentCapabilities": {"loadSession": True},
                    },
                }
            )
        elif method == "session/new":
            log(method, params)
            counter += 1
            sid = "blank-sid-%04d" % counter
            (sessions_dir / (sid + ".json")).write_text(
                json.dumps(
                    {
                        "sessionId": sid,
                        "cwd": params.get("cwd", ""),
                        "title": "Blank",
                        "messages": [],
                        "model": "strategy-model-1",
                        "thought": "high",
                    }
                ),
                encoding="utf-8",
            )
            emit(
                {
                    "jsonrpc": "2.0",
                    "id": mid,
                    "result": {"sessionId": sid, "configOptions": config_options()},
                }
            )
        elif method == "session/load":
            log(method, params)
            sid = params.get("sessionId", "")
            path, data = find_session(sid)
            if data is None:
                emit(
                    {
                        "jsonrpc": "2.0",
                        "id": mid,
                        "error": {"code": -32002, "message": "Session not found"},
                    }
                )
                continue
            for item in data.get("messages", []):
                kind = "user_message_chunk" if item.get("role") == "user" else "agent_message_chunk"
                emit(
                    {
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": kind,
                                "content": {"type": "text", "text": item.get("text", "")},
                            },
                        },
                    }
                )
            emit(
                {
                    "jsonrpc": "2.0",
                    "id": mid,
                    "result": {
                        "sessionId": sid,
                        "configOptions": config_options(
                            data.get("model", "strategy-model-1"),
                            data.get("thought", "high"),
                        ),
                    },
                }
            )
        elif method == "session/list":
            log(method, params)
            rows = []
            for path in imports_dir.glob("*.json"):
                try:
                    data = json.loads(path.read_text(encoding="utf-8"))
                except Exception:
                    continue
                rows.append(
                    {
                        "sessionId": data.get("cli_session_id"),
                        "cwd": params.get("cwd", ""),
                        "title": data.get("title", ""),
                        "updatedAt": "2026-12-31T00:00:00Z",
                    }
                )
            emit({"jsonrpc": "2.0", "id": mid, "result": {"sessions": rows}})
        elif method == "session/set_config_option":
            log(method, params)
            sid = params.get("sessionId", "")
            path, data = find_session(sid)
            if data is not None:
                if params.get("configId") == "model":
                    data["model"] = params.get("value", data.get("model"))
                if params.get("configId") == "thought_level":
                    data["thought"] = params.get("value", data.get("thought"))
                path.write_text(json.dumps(data), encoding="utf-8")
                emit(
                    {
                        "jsonrpc": "2.0",
                        "id": mid,
                        "result": {
                            "configOptions": config_options(
                                data.get("model", "strategy-model-1"),
                                data.get("thought", "high"),
                            )
                        },
                    }
                )
            else:
                emit(
                    {
                        "jsonrpc": "2.0",
                        "id": mid,
                        "result": {"configOptions": config_options()},
                    }
                )
        elif method == "session/prompt":
            log(method, params)
            sid = params.get("sessionId", "")
            text = " ".join(
                block.get("text", "")
                for block in (params.get("prompt") or [])
                if block.get("type") == "text"
            )
            path, data = find_session(sid)
            if data is None:
                emit(
                    {
                        "jsonrpc": "2.0",
                        "id": mid,
                        "error": {"code": -32002, "message": "Session not found"},
                    }
                )
                continue
            data.setdefault("messages", []).append({"role": "user", "text": text})
            reply = "Strategy reply: " + text
            data["messages"].append({"role": "assistant", "text": reply})
            path.write_text(json.dumps(data), encoding="utf-8")
            emit(
                {
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": reply},
                        },
                    },
                }
            )
            emit(
                {
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {
                            "sessionUpdate": "session_info_update",
                            "title": data.get("title", ""),
                        },
                    },
                }
            )
            emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
        elif method == "session/cancel":
            log(method, params)
        else:
            log(method, params)
            if mid is not None:
                emit({"jsonrpc": "2.0", "id": mid, "result": {}})


if __name__ == "__main__":
    main()
'''


def _write_fake_script(tmp_path: Path) -> Path:
    script = tmp_path / "fake_strategy_acp.py"
    script.write_text(f"#!{sys.executable}\n" + FAKE_STRATEGY_ACP, encoding="utf-8")
    script.chmod(0o755)
    return script


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _read_calls(scope_root: Path) -> list[dict]:
    app_dir = strategy_scope_paths(scope_root).cli_app_data_dir
    calls = app_dir / "calls.jsonl"
    if not calls.is_file():
        return []
    return [json.loads(line) for line in calls.read_text(encoding="utf-8").splitlines() if line.strip()]


def _main_thread() -> dict:
    return {
        "thread_id": "thread-main-001",
        "title": "Quarterly strategy sync",
        "messages": [
            {"role": "user", "text": "Prior strategy prompt"},
            {"role": "assistant", "text": "Prior strategy reply"},
        ],
    }


def _decoy_thread() -> dict:
    return {
        "thread_id": "thread-decoy-002",
        "title": "Quarterly strategy sync",
        "messages": [
            {"role": "user", "text": "Decoy prompt must stay untouched"},
            {"role": "assistant", "text": "Decoy reply"},
        ],
    }


def test_handoff_preview_metadata_and_stable_idempotent_key():
    thread = _main_thread()
    original = copy.deepcopy(thread)
    preview = build_handoff_preview(
        thread,
        source_host="strategy.example.com",
        source_app="Antigravity App",
    )
    preview_again = build_handoff_preview(
        thread,
        source_host="strategy.example.com",
        source_app="Antigravity App",
    )
    decoy_preview = build_handoff_preview(
        _decoy_thread(),
        source_host="strategy.example.com",
        source_app="Antigravity App",
    )
    assert preview == preview_again
    assert preview["handoff_key"] == handoff_key_for(
        source_host="strategy.example.com",
        source_app="Antigravity App",
        source_thread_id="thread-main-001",
    )
    assert preview["handoff_key"].startswith("agh1_")
    assert decoy_preview["handoff_key"] != preview["handoff_key"]
    assert decoy_preview["source"]["title"] == preview["source"]["title"] == "Quarterly strategy sync"

    assert preview["transfer_mode"] == "one-time"
    assert preview["confirmation_required"] is True
    assert preview["source"] == {
        "host": "strategy.example.com",
        "app": "Antigravity App",
        "thread_id": "thread-main-001",
        "title": "Quarterly strategy sync",
        "kept_intact": True,
    }
    assert preview["destination"]["harness"] == "agy-acp"
    assert preview["destination"]["scope"] == "isolated-strategy"
    assert preview["destination"]["label"] == IMPORTED_DESTINATION_LABEL
    assert preview["destination"]["imported"] is True
    assert preview["history"]["total_messages"] == 2
    assert preview["history"]["covered_messages"] == 2
    assert preview["history"]["omitted_messages"] == 0
    assert preview["history"]["complete"] is True
    assert preview["no_sync_notice"] == NO_SYNC_NOTICE
    assert "never sync back" in preview["no_sync_notice"]
    assert preview["source_kept_intact"] is True
    assert thread == original


def test_handoff_preview_reports_history_omissions():
    thread = {
        "thread_id": "thread-mixed-003",
        "title": "Mixed history",
        "messages": [
            {"role": "user", "text": "keep me"},
            {"role": "assistant", "text": "kept reply"},
            {"role": "system", "text": "internal system note"},
            {"role": "assistant", "text": "   "},
            {"role": "user", "text": "with attachment", "attachments": ["file-1"]},
        ],
    }
    preview = build_handoff_preview(
        thread,
        source_host="strategy.example.com",
        source_app="Antigravity App",
    )
    history = preview["history"]
    assert history["total_messages"] == 5
    assert history["covered_messages"] == 3
    assert history["omitted_messages"] == 2
    assert history["complete"] is False
    reasons = {(item.get("index"), item.get("reason")) for item in history["omissions"]}
    assert (2, "unsupported_role") in reasons
    assert (3, "empty_text") in reasons
    assert "attachments" in history["omitted_fields"]


def test_strategy_scope_isolation_config_command_and_env(tmp_path: Path):
    fake_script = _write_fake_script(tmp_path)
    exec_workspace = tmp_path / "exec-workspace"
    exec_workspace.mkdir()
    cfg = BoardConfig(
        agy_enabled=True,
        agy_mode="daemon",
        agy_bin=str(fake_script),
        agy_sandbox=False,
        agy_dangerously_skip_permissions=True,
        agy_settings_file=tmp_path / "exec-settings.json",
        state_dir=tmp_path / "exec-state",
        credential_file=tmp_path / "exec-config" / "board-token",
        agy_sessions_file=tmp_path / "exec-config" / "agy-sessions.json",
        agy_control_socket=tmp_path / "exec-config" / "agy-acp.sock",
        agy_targets={"exec:agy": exec_workspace},
    )
    mgr = create_strategy_agy_manager(cfg)
    assert isinstance(mgr, AgyAcpManager)
    assert not isinstance(mgr, RemoteAgyAcpClient)
    assert mgr.strategy_scope is True
    scope_cfg = mgr.cfg
    assert scope_cfg.agy_mode == "embedded"
    assert scope_cfg.agy_sandbox is True
    assert scope_cfg.agy_dangerously_skip_permissions is False
    assert scope_cfg.agy_settings_file is None
    assert scope_cfg.agy_sessions_file != cfg.resolved_agy_sessions_file
    assert scope_cfg.agy_control_socket != cfg.resolved_agy_control_socket
    assert scope_cfg.agy_queue_db != cfg.resolved_agy_queue_db
    assert scope_cfg.agy_turn_telemetry_file != cfg.resolved_agy_turn_telemetry_file
    assert scope_cfg.agy_targets == {}
    assert list(scope_cfg.agy_accounts) == ["strategy"]
    assert scope_cfg.agy_accounts["strategy"].app_data_dir == "antigravity-cli"
    assert scope_cfg.state_dir.is_relative_to(scope_cfg.state_dir.parent)
    scope_root = scope_cfg.state_dir.parent
    assert scope_cfg.resolved_agy_sessions_file.is_relative_to(scope_root)
    assert scope_cfg.resolved_agy_control_socket.is_relative_to(scope_root)

    cmd = mgr._build_acp_command()
    assert cmd[0] == str(fake_script)
    assert "--sandbox" in cmd
    assert "--dangerously-skip-permissions" not in cmd
    assert "--settings" not in cmd
    assert "--app-data-dir" in cmd
    assert cmd[cmd.index("--app-data-dir") + 1] == "antigravity-cli"

    env = mgr._acp_env()
    assert env["HOME"] == str(scope_root / "home")
    assert env["XDG_CONFIG_HOME"] == str(scope_root / "home" / ".config")
    assert env["XDG_STATE_HOME"] == str(scope_root / "home" / ".local" / "state")
    assert "AMARYL_AGY_ACP" not in env
    assert "AMARYL_AGY_CHAIR_MAP" not in env
    assert env["AMARYL_STRATEGY_ACP"] == "1"
    assert "agy-bin" not in env.get("PATH", "")

    with pytest.raises(StrategyIsolationError):
        asyncio.run(mgr.switch_account("strategy"))
    mgr._refresh_chair_map()
    assert not agy_chair_map_path(cfg).exists()
    assert not (scope_root / "state" / "agy-chair-map.json").exists()

    # Explicit collision with Execution paths is refused.
    colliding = isolated_strategy_config(
        cfg,
        scope_root=tmp_path / "exec-config",
    )
    assert colliding.resolved_agy_sessions_file != cfg.resolved_agy_sessions_file
    bad_cfg = BoardConfig(
        agy_enabled=True,
        state_dir=tmp_path / "exec-state",
        credential_file=tmp_path / "exec-config" / "board-token",
        agy_sessions_file=tmp_path / "collide" / "state" / "agy-sessions.json",
        agy_control_socket=tmp_path / "collide" / "run" / "agy-acp.sock",
    )
    with pytest.raises(StrategyIsolationError):
        isolated_strategy_config(bad_cfg, scope_root=tmp_path / "collide")


def test_one_time_handoff_private_turn_restart_and_decoy_isolation(tmp_path: Path):
    fake_script = _write_fake_script(tmp_path)
    exec_workspace = tmp_path / "exec-workspace"
    exec_workspace.mkdir()
    exec_state = tmp_path / "exec-state"
    exec_state.mkdir()
    exec_config_dir = tmp_path / "exec-config"
    exec_config_dir.mkdir()
    exec_sessions = exec_config_dir / "agy-sessions.json"
    exec_sessions.write_text(
        json.dumps(
            {
                "version": 1,
                "sessions": [
                    {
                        "target_name": "exec:agy",
                        "cwd": str(exec_workspace),
                        "session_id": "exec-session-1",
                        "title": "Execution chair",
                        "adhoc": False,
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    exec_socket = exec_config_dir / "agy-acp.sock"
    exec_socket.write_text("execution-socket-sentinel", encoding="utf-8")
    cfg = BoardConfig(
        agy_enabled=True,
        agy_mode="daemon",
        agy_bin=str(fake_script),
        agy_sandbox=False,
        agy_dangerously_skip_permissions=True,
        agy_settings_file=tmp_path / "exec-settings.json",
        state_dir=exec_state,
        credential_file=exec_config_dir / "board-token",
        agy_sessions_file=exec_sessions,
        agy_control_socket=exec_socket,
        agy_targets={"exec:agy": exec_workspace},
    )
    exec_chair_map = agy_chair_map_path(cfg)
    exec_chair_map.write_text('{"sentinel": "exec"}', encoding="utf-8")
    exec_before = {
        "sessions": _sha256(exec_sessions),
        "socket": _sha256(exec_socket),
        "chair_map": _sha256(exec_chair_map),
    }
    exec_mgr = AgyAcpManager(cfg, enable_control_socket=False)
    assert asyncio.run(exec_mgr.get_session("exec:agy", ensure_loaded=False))["session_id"] == "exec-session-1"

    # Disposable App export with a same-title decoy thread.
    app_dir = tmp_path / "app-export"
    app_dir.mkdir()
    main_thread = _main_thread()
    decoy_thread = _decoy_thread()
    main_file = app_dir / "thread-main-001.json"
    decoy_file = app_dir / "thread-decoy-002.json"
    main_file.write_text(json.dumps(main_thread), encoding="utf-8")
    decoy_file.write_text(json.dumps(decoy_thread), encoding="utf-8")
    main_sha = _sha256(main_file)
    decoy_sha = _sha256(decoy_file)

    scope_root = tmp_path / "strategy-scope"

    async def _run():
        handoff = StrategyAgyHandoff(cfg, scope_root=scope_root)
        await handoff.start()
        try:
            preview = handoff.preview(
                main_thread,
                source_host="strategy.example.com",
                source_app="Antigravity App",
            )
            decoy_preview = handoff.preview(
                decoy_thread,
                source_host="strategy.example.com",
                source_app="Antigravity App",
            )
            assert preview["handoff_key"] != decoy_preview["handoff_key"]
            key = preview["handoff_key"]
            result = await handoff.confirm(preview, source_thread=main_thread)
            assert result["ok"] is True
            assert result["deduped"] is False
            assert result["session_id"].startswith("agy-import-")
            target = result["target_name"]
            snap = result["snapshot"]
            assert snap["loaded"] is True
            assert [m["text"] for m in snap["messages"]] == [
                "Prior strategy prompt",
                "Prior strategy reply",
            ]
            assert snap["imported"] is True
            assert snap["label"].startswith("Imported")
            assert snap["handoff"]["imported"] is True
            assert snap["handoff"]["destination_label"] == "Imported"
            assert snap["handoff"]["responding_client"] == ""
            assert snap["handoff"]["responding_model"] == ""
            assert snap["handoff"]["source"]["thread_id"] == "thread-main-001"

            # One-time CLI import: only the selected thread, decoy never imported.
            imports_dir = handoff.scope.cli_imports_dir
            assert sorted(p.name for p in imports_dir.glob("*.json")) == [f"{key}.json"]
            assert not (imports_dir / f"{decoy_preview['handoff_key']}.json").exists()
            assert _sha256(main_file) == main_sha
            assert _sha256(decoy_file) == decoy_sha

            launch = json.loads((handoff.scope.cli_app_data_dir / "launch.json").read_text(encoding="utf-8"))
            assert launch["home"] == str(handoff.scope.home_dir)
            assert launch["has_exec_env"] is False
            assert launch["has_chair_map_env"] is False
            assert launch["strategy_env"] == "1"
            assert "--sandbox" in launch["argv"]
            assert "--dangerously-skip-permissions" not in launch["argv"]
            assert "--settings" not in launch["argv"]
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
            assert len([c for c in calls if c["method"] == "session/load"]) == 1

            # One private strategy turn.
            await handoff.send_turn(key, "Private strategy follow-up")
            for _ in range(100):
                cur = handoff.snapshot(key)
                if cur.get("state") == "idle" and any(
                    m.get("role") == "assistant" and "Strategy reply:" in m.get("text", "")
                    for m in cur.get("messages", [])
                ):
                    break
                await asyncio.sleep(0.05)
            cur = handoff.snapshot(key)
            assert cur["state"] == "idle"
            assert cur["handoff"]["turns"] == 1
            assert cur["handoff"]["responding_client"] == "Fake Strategy ACP 2.0.0"
            assert cur["handoff"]["responding_model"] == "strategy-model-1"
            assert cur["handoff"]["destination_label"] == "Imported"
            last = cur["messages"][-1]
            assert last["role"] == "assistant"
            assert "Strategy reply:" in last["text"]
            assert last["attribution"] == {
                "imported": True,
                "destination_label": "Imported",
                "client": "Fake Strategy ACP 2.0.0",
                "model": "strategy-model-1",
            }
            assert sum(1 for m in cur["messages"] if "Private strategy follow-up" in m.get("text", "")) == 2

            # Retry does not duplicate the import or reload the session.
            again = await handoff.confirm(preview, source_thread=main_thread)
            assert again["deduped"] is True
            assert again["target_name"] == target
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
            assert len([c for c in calls if c["method"] == "session/load"]) == 1
            assert sorted(p.name for p in imports_dir.glob("*.json")) == [f"{key}.json"]
        finally:
            await handoff.stop()

        # Restart: saved session reloads once with prior context + private turn, no App reopen.
        handoff2 = StrategyAgyHandoff(cfg, scope_root=scope_root)
        await handoff2.start()
        try:
            assert handoff2.manager.has_target(target)
            reloaded = await handoff2.confirm(preview, source_thread=main_thread)
            assert reloaded["deduped"] is True
            snap2 = reloaded["snapshot"]
            assert snap2["loaded"] is True
            assert snap2["session_id"] == result["session_id"]
            texts = [m["text"] for m in snap2["messages"]]
            assert texts[0] == "Prior strategy prompt"
            assert texts[1] == "Prior strategy reply"
            assert sum(1 for t in texts if "Private strategy follow-up" in t and t.startswith("[source:")) == 1
            assert sum(1 for t in texts if "Strategy reply:" in t and "Private strategy follow-up" in t) == 1
            assert len(texts) == 4
            assert snap2["handoff"]["responding_model"] == "strategy-model-1"
            assert snap2["handoff"]["responding_client"] == "Fake Strategy ACP 2.0.0"
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
            assert len([c for c in calls if c["method"] == "session/load"]) == 2
            assert _sha256(main_file) == main_sha
            assert _sha256(decoy_file) == decoy_sha
        finally:
            await handoff2.stop()

    asyncio.run(_run())

    # Execution state, socket, chair map and live snapshot untouched.
    assert _sha256(exec_sessions) == exec_before["sessions"]
    assert _sha256(exec_socket) == exec_before["socket"]
    assert _sha256(exec_chair_map) == exec_before["chair_map"]
    assert asyncio.run(exec_mgr.get_session("exec:agy", ensure_loaded=False))["session_id"] == "exec-session-1"
    assert exec_mgr.active_account_id == ""


def test_missing_saved_session_fails_closed_without_blank_chat(tmp_path: Path, monkeypatch):
    fake_script = _write_fake_script(tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    cfg = BoardConfig(
        agy_enabled=True,
        agy_bin=str(fake_script),
        state_dir=tmp_path / "exec-state",
        credential_file=tmp_path / "exec-config" / "board-token",
        agy_sessions_file=tmp_path / "exec-config" / "agy-sessions.json",
        agy_control_socket=tmp_path / "exec-config" / "agy-acp.sock",
        agy_targets={"exec:agy": workspace},
    )
    scope_root = tmp_path / "strategy-scope"
    thread = _main_thread()

    async def _run():
        handoff = StrategyAgyHandoff(cfg, scope_root=scope_root)
        await handoff.start()
        try:
            preview = handoff.preview(
                thread,
                source_host="strategy.example.com",
                source_app="Antigravity App",
            )
            tampered = copy.deepcopy(preview)
            tampered["handoff_key"] = "agh1_" + "0" * 32
            with pytest.raises(StrategyHandoffConflictError):
                await handoff.confirm(tampered, source_thread=thread)

            # Simulate a missing CLI import target: confirm reports honest failure/fallback.
            import amaryl.strategy_agy_handoff as handoff_mod

            monkeypatch.setattr(
                handoff_mod,
                "import_source_thread_to_cli",
                lambda *args, **kwargs: {
                    "path": tmp_path / "missing-import.json",
                    "cli_session_id": "agy-import-missing",
                    "created": False,
                },
            )
            with pytest.raises(StrategyHandoffLoadError) as excinfo:
                await handoff.confirm(preview, source_thread=thread)
            fallback = excinfo.value.fallback
            assert fallback["status"] == "failed"
            assert fallback["blank_session_created"] is False
            assert fallback["source_kept_intact"] is True
            assert fallback["source_thread_id"] == "thread-main-001"
            assert fallback["retry_allowed"] is True
            record = handoff.store.get(preview["handoff_key"])
            assert record is not None
            assert record["status"] == "failed"
            assert record["fallback"]["blank_session_created"] is False
            target = record["target_name"]
            snap = handoff.snapshot(preview["handoff_key"])
            assert snap["loaded"] is False
            assert snap["messages"] == []
            assert snap["error"]
            assert "blank replacement" in snap["error"] or "could not be loaded" in snap["error"]
            assert "blank-sid" not in snap["session_id"]
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
            assert len([c for c in calls if c["method"] == "session/load"]) == 1

            # Further prompts on the failed handoff also fail closed, never creating blank chat.
            with pytest.raises(StrategyHandoffLoadError):
                await handoff.manager.send_prompt(target, "Should not create a blank chat")
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
            assert handoff.snapshot(preview["handoff_key"])["messages"] == []
        finally:
            await handoff.stop()

    asyncio.run(_run())


def test_normal_non_handoff_load_still_falls_back_to_session_new(tmp_path: Path, monkeypatch):
    fake_script = _write_fake_script(tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setenv("HOME", str(tmp_path / "normal-home"))
    cfg = BoardConfig(
        agy_enabled=True,
        state_dir=tmp_path / "normal-state",
        credential_file=tmp_path / "normal-config" / "board-token",
        agy_sessions_file=tmp_path / "normal-config" / "agy-sessions.json",
        agy_control_socket=tmp_path / "normal-config" / "agy-acp.sock",
        agy_targets={"normal:agy": workspace},
    )

    async def _run():
        mgr = AgyAcpManager(cfg, command=[sys.executable, str(fake_script)], enable_control_socket=False)
        try:
            rec = AgySessionRecord(
                target_name="normal:agy",
                cwd=str(workspace),
                session_id="missing-old",
            )
            mgr._sessions["normal:agy"] = rec
            await mgr._ensure_loaded(rec)
            assert rec.session_id == "blank-sid-0001"
            assert rec.loaded is True
            assert rec.handoff is None
        finally:
            await mgr.stop()

    asyncio.run(_run())
