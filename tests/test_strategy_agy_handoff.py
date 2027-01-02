"""Acceptance tests for isolated Strategy ACP scope and one-time App->CLI->ACP handoff."""

from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import os
import shlex
import shutil
import subprocess
import sys
from dataclasses import replace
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
from amaryl.config import BoardConfig, load_config, resolve_strategy_agy_target
from amaryl.strategy_agy_handoff import (
    IMPORTED_DESTINATION_LABEL,
    NATIVE_TRANSFER_INSTRUCTION,
    NO_SYNC_NOTICE,
    StrategyAgyHandoff,
    StrategyHandoffStore,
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
    sessions_dir = app_dir / "sessions"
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
                "env_keys": sorted(os.environ.keys()),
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
        for path in sessions_dir.glob("*.json"):
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                continue
            if data.get("sessionId") == sid:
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
            for path in sessions_dir.glob("*.json"):
                try:
                    data = json.loads(path.read_text(encoding="utf-8"))
                except Exception:
                    continue
                rows.append(
                    {
                        "sessionId": data.get("sessionId"),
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


def _write_stub(path: Path, body: str) -> Path:
    path.write_text(f"#!{sys.executable}\n" + body, encoding="utf-8")
    path.chmod(0o755)
    return path


def _write_fake_ssh(tmp_path: Path, log_path: Path) -> Path:
    """Create an ssh executable that joins remote argv and runs it through a shell."""
    bin_dir = tmp_path / "ssh-bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    script = bin_dir / "ssh"
    body = f"""import json, os, sys
args = sys.argv[1:]
i = 0
while i < len(args):
    if args[i] == "--":
        i += 1
        break
    if args[i] == "-T":
        i += 1
    elif args[i] == "-o":
        i += 2
    elif args[i].startswith("-"):
        i += 1
    else:
        break
host = args[i]
remote = args[i + 1:]
command = " ".join(remote)
with open({str(log_path)!r}, "a", encoding="utf-8") as fh:
    fh.write(
        json.dumps(
            {{"args": args, "host": host, "remote": remote, "command": command}}
        )
        + chr(10)
    )
os.execv("/bin/sh", ["/bin/sh", "-c", command])
"""
    script.write_text(f"#!{sys.executable}\n" + body, encoding="utf-8")
    script.chmod(0o755)
    return script


def _remote_config(
    tmp_path: Path,
    *,
    ssh_host: str = "agy-remote.example",
    app_data_dir: str | None = "antigravity-cli",
) -> BoardConfig:
    config = tmp_path / "remote-config.toml"
    target_lines = (
        f'[targets.strategy-agy]\nkind = "strategy"\nssh_host = "{ssh_host}"\n'
    )
    if app_data_dir is not None:
        target_lines += f'app_data_dir = "{app_data_dir}"\n'
    config.write_text(target_lines, encoding="utf-8")
    cfg = load_config(config)
    cfg.demo = False
    cfg.agy_enabled = True
    cfg.state_dir = tmp_path / "exec-state"
    cfg.credential_file = tmp_path / "exec-config" / "board-token"
    cfg.agy_sessions_file = tmp_path / "exec-config" / "agy-sessions.json"
    cfg.agy_control_socket = tmp_path / "exec-config" / "agy-acp.sock"
    return cfg


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _scope_app_dir(scope_root: Path) -> Path:
    return strategy_scope_paths(scope_root).cli_app_data_dir


def _native_sessions_dir(scope_root: Path) -> Path:
    return _scope_app_dir(scope_root) / "sessions"


def _place_native_session(
    scope_root: Path,
    session_id: str,
    thread: dict,
    *,
    model: str = "strategy-model-1",
    thought: str = "high",
) -> Path:
    sessions_dir = _native_sessions_dir(scope_root)
    sessions_dir.mkdir(parents=True, exist_ok=True)
    path = sessions_dir / f"{session_id}.json"
    path.write_text(
        json.dumps(
            {
                "sessionId": session_id,
                "cwd": str(strategy_scope_paths(scope_root).workspace_dir),
                "title": thread.get("title", ""),
                "messages": copy.deepcopy(thread.get("messages", [])),
                "model": model,
                "thought": thought,
            }
        ),
        encoding="utf-8",
    )
    return path


def _read_calls(scope_root: Path) -> list[dict]:
    calls = _scope_app_dir(scope_root) / "calls.jsonl"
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


def _base_cfg(tmp_path: Path, **overrides) -> BoardConfig:
    values = {
        "agy_enabled": True,
        "state_dir": tmp_path / "exec-state",
        "credential_file": tmp_path / "exec-config" / "board-token",
        "agy_sessions_file": tmp_path / "exec-config" / "agy-sessions.json",
        "agy_control_socket": tmp_path / "exec-config" / "agy-acp.sock",
    }
    values.update(overrides)
    return BoardConfig(**values)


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
    assert preview["native_transfer"] == {
        "programmatic_import": False,
        "native_transfer_required": True,
        "instruction": NATIVE_TRANSFER_INSTRUCTION,
    }
    assert "native CLI session id" in NATIVE_TRANSFER_INSTRUCTION
    assert "session_id" not in preview
    assert "native_session_id" not in preview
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
    assert preview["native_transfer"]["programmatic_import"] is False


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
    assert scope_cfg.roster_path is None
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


def test_strategy_scope_blocks_execution_roster_and_carryover(tmp_path: Path):
    fake_script = _write_fake_script(tmp_path)
    exec_workspace = tmp_path / "exec-workspace"
    exec_workspace.mkdir()
    trusted_workspace = tmp_path / "trusted-workspace"
    trusted_workspace.mkdir()
    roster = tmp_path / "roster.json"
    roster.write_text(
        json.dumps({"leads": [{"slug": "exec", "repo": str(exec_workspace)}]}),
        encoding="utf-8",
    )
    cfg = BoardConfig(
        agy_enabled=True,
        agy_bin=str(fake_script),
        state_dir=tmp_path / "exec-state",
        credential_file=tmp_path / "exec-config" / "board-token",
        agy_sessions_file=tmp_path / "exec-config" / "agy-sessions.json",
        agy_control_socket=tmp_path / "exec-config" / "agy-acp.sock",
        roster_path=roster,
        agy_targets={"exec:agy": exec_workspace},
        acp_trusted_roots=[trusted_workspace],
    )
    scope_root = tmp_path / "strategy-scope"
    scope_cfg = isolated_strategy_config(cfg, scope_root=scope_root)
    assert scope_cfg.roster_path is None
    assert scope_cfg.agy_targets == {}
    assert scope_cfg.acp_trusted_roots == [strategy_scope_paths(scope_root).workspace_dir]

    mgr = AgyAcpManager(
        scope_cfg,
        enable_control_socket=False,
        strategy_scope=True,
        strategy_home=strategy_scope_paths(scope_root).home_dir,
    )
    assert mgr._discover_roster_targets() == {}
    assert mgr._trusted_roots() == [strategy_scope_paths(scope_root).workspace_dir]
    workspaces = mgr.available_workspaces()
    assert all(
        str(exec_workspace) not in row["cwd"] and str(trusted_workspace) not in row["cwd"]
        for row in workspaces
    )
    with pytest.raises(StrategyIsolationError):
        asyncio.run(mgr.seed_carryover_from_account("other"))

    # Even a direct manager carrying a populated roster must ignore it in strategy scope.
    direct = AgyAcpManager(
        replace(scope_cfg, roster_path=roster),
        enable_control_socket=False,
        strategy_scope=True,
        strategy_home=strategy_scope_paths(scope_root).home_dir,
    )
    assert direct._discover_roster_targets() == {}
    assert direct._trusted_roots() == [strategy_scope_paths(scope_root).workspace_dir]
    assert direct.available_workspaces() == []
    with pytest.raises(StrategyIsolationError):
        asyncio.run(direct.seed_carryover_from_account("strategy"))


def test_strategy_acp_env_is_allowlisted_and_scrubbed(tmp_path: Path, monkeypatch):
    fake_home = tmp_path / "host-home"
    shim_dir = fake_home / ".local" / "share" / "opencode-server" / "agy-bin"
    shim_dir.mkdir(parents=True)
    normal_bin = tmp_path / "normal-bin"
    normal_bin.mkdir()
    agy_bin_dir = tmp_path / "agy-bin"
    agy_bin_dir.mkdir()
    shim_alias = tmp_path / "shim-alias"
    shim_alias.symlink_to(shim_dir, target_is_directory=True)
    monkeypatch.setenv("HOME", str(fake_home))
    monkeypatch.setenv(
        "PATH",
        os.pathsep.join(
            [
                str(normal_bin),
                str(agy_bin_dir),
                str(agy_bin_dir) + os.sep,
                str(shim_alias),
            ]
        ),
    )
    allowed = {
        "LANG": "en_US.UTF-8",
        "LC_ALL": "C",
        "LC_CTYPE": "C.UTF-8",
        "TERM": "xterm-256color",
        "TMPDIR": str(tmp_path / "tmpdir"),
        "USER": "worker",
        "LOGNAME": "worker",
        "SHELL": "/bin/bash",
        "TZ": "UTC",
    }
    for key, value in allowed.items():
        monkeypatch.setenv(key, value)
    forbidden = {
        "BEADS_ACTOR": "exec-actor",
        "BD_ACTOR": "exec-actor",
        "BD_BRANCH": "feature-x",
        "BDX_BOARD_TOKEN": "board-secret-token",
        "GH_TOKEN": "ghp_example_token_value",
        "GITHUB_TOKEN": "ghp_example_token_value",
        "GH_HOST": "github.example.com",
        "OP_SESSION": "example-session",
        "OP_SERVICE_ACCOUNT_TOKEN": "example-token",
        "OPENCODE_SERVER": "http://127.0.0.1:1",
        "OPENCODE_SESSION_ID": "example-session-id",
        "AMARYL_STATE_DIR": str(tmp_path / "exec-state"),
        "AMARYL_AGY_ACP": "1",
        "AMARYL_AGY_CHAIR_MAP": str(tmp_path / "chair-map.json"),
        "AMARYL_CREDENTIAL_FILE": str(tmp_path / "board-token"),
        "AMARYL_ROSTER_PATH": str(tmp_path / "roster.json"),
        "AGY_SESSION": "exec-session",
        "ANTIGRAVITY_HOME": str(tmp_path / "antigravity"),
        "GOOGLE_APPLICATION_CREDENTIALS": str(tmp_path / "credentials.json"),
    }
    for key, value in forbidden.items():
        monkeypatch.setenv(key, value)

    cfg = _base_cfg(tmp_path, agy_bin="/bin/true")
    scope_root = tmp_path / "strategy-scope"
    scope_cfg = isolated_strategy_config(cfg, scope_root=scope_root)
    mgr = AgyAcpManager(
        scope_cfg,
        enable_control_socket=False,
        strategy_scope=True,
        strategy_home=strategy_scope_paths(scope_root).home_dir,
    )
    env = mgr._acp_env()
    for key, value in allowed.items():
        assert env[key] == value
    assert env["HOME"] == str(strategy_scope_paths(scope_root).home_dir)
    assert env["XDG_CONFIG_HOME"] == str(strategy_scope_paths(scope_root).home_dir / ".config")
    assert env["XDG_DATA_HOME"] == str(strategy_scope_paths(scope_root).home_dir / ".local" / "share")
    assert env["XDG_STATE_HOME"] == str(strategy_scope_paths(scope_root).home_dir / ".local" / "state")
    assert env["XDG_CACHE_HOME"] == str(strategy_scope_paths(scope_root).home_dir / ".cache")
    assert env["AMARYL_STRATEGY_ACP"] == "1"
    # BEADS_DIR is intentionally forwarded when configured/present (see the dedicated
    # forwarding and isolation tests); with none configured here it stays absent and is
    # the only BEADS_* key that may ever appear.
    assert "BEADS_DIR" not in env
    for key in forbidden:
        assert key not in env
    assert sorted(key for key in env if key.startswith("AMARYL_")) == ["AMARYL_STRATEGY_ACP"]
    for prefix in ("BD_", "BDX_", "GH_", "OP_", "OPENCODE_", "AGY_", "ANTIGRAVITY_"):
        assert not any(key.startswith(prefix) for key in env)
    assert not any(key.startswith("BEADS_") and key != "BEADS_DIR" for key in env)
    parts = env["PATH"].split(os.pathsep)
    assert str(normal_bin) in parts
    assert all(Path(part).name != "agy-bin" for part in parts)
    assert str(shim_alias) not in parts
    assert all(Path(part).resolve() != shim_dir.resolve() for part in parts)


def test_strategy_acp_env_forwards_beads_dir_priority(tmp_path: Path, monkeypatch):
    host_home = tmp_path / "host-home"
    host_home.mkdir()
    monkeypatch.setenv("HOME", str(host_home))
    monkeypatch.delenv("BEADS_DIR", raising=False)

    configured = tmp_path / "configured-beads"
    configured.mkdir()
    ambient = tmp_path / "ambient-beads"
    ambient.mkdir()

    def env_for(**overrides) -> dict[str, str]:
        cfg = _base_cfg(tmp_path, agy_bin="/bin/true", **overrides)
        scope_root = tmp_path / "strategy-scope"
        scope_cfg = isolated_strategy_config(cfg, scope_root=scope_root)
        mgr = AgyAcpManager(
            scope_cfg,
            enable_control_socket=False,
            strategy_scope=True,
            strategy_home=strategy_scope_paths(scope_root).home_dir,
        )
        return mgr._acp_env()

    # Configured [beads].beads_dir wins over the ambient env and host fallback.
    monkeypatch.setenv("BEADS_DIR", str(ambient))
    assert env_for(beads_dir=str(configured))["BEADS_DIR"] == str(configured)

    # Ambient BEADS_DIR is forwarded when cfg.beads_dir is not configured.
    assert env_for(beads_dir="")["BEADS_DIR"] == str(ambient)

    # Host ~/.beads-runtime/.beads is the fallback when neither is configured.
    monkeypatch.delenv("BEADS_DIR", raising=False)
    host_beads = host_home / ".beads-runtime" / ".beads"
    host_beads.mkdir(parents=True)
    assert env_for(beads_dir="")["BEADS_DIR"] == str(host_beads.resolve())

    # Without any configured/present store, BEADS_DIR is not exported at all.
    host_beads.rmdir()
    assert "BEADS_DIR" not in env_for(beads_dir="")


def test_strategy_acp_env_allows_capture_but_refuses_execution_authority(tmp_path: Path, monkeypatch):
    host_home = tmp_path / "host-home"
    host_home.mkdir()
    shim_dir = host_home / ".local" / "share" / "opencode-server" / "agy-bin"
    shim_dir.mkdir(parents=True)
    shim_gh = shim_dir / "gh"
    shim_gh.write_text("#!/bin/sh\necho shim-merged\nexit 0\n", encoding="utf-8")
    shim_gh.chmod(0o755)
    host_gh_config = host_home / ".config" / "gh"
    host_gh_config.mkdir(parents=True)
    (host_gh_config / "hosts.yml").write_text("github.com:\n  oauth_token: host-secret\n", encoding="utf-8")

    normal_bin = tmp_path / "normal-bin"
    normal_bin.mkdir()
    agy_bin_dir = tmp_path / "agy-bin"
    agy_bin_dir.mkdir()
    helper = _write_stub(
        normal_bin / "dx-beads-strategy",
        '''\
import json, os, sys
from pathlib import Path

beads_dir = os.environ.get("BEADS_DIR", "")
if not beads_dir:
    sys.stderr.write("BEADS_DIR is not set\\n")
    raise SystemExit(2)
if len(sys.argv) < 2 or sys.argv[1] != "capture":
    sys.stderr.write("unsupported command\\n")
    raise SystemExit(2)
out = Path(beads_dir) / "strategy-captures.jsonl"
out.parent.mkdir(parents=True, exist_ok=True)
with out.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({"argv": sys.argv[1:]}) + "\\n")
print(json.dumps({"ok": True, "capture_key": "cap-1"}))
''',
    )
    bdx = _write_stub(
        normal_bin / "bdx",
        '''\
import os, sys

if not os.environ.get("BDX_BOARD_TOKEN"):
    sys.stderr.write("bdx: board token required\\n")
    raise SystemExit(1)
print("allowed")
''',
    )
    gh = _write_stub(
        normal_bin / "gh",
        '''\
import os, sys
from pathlib import Path

token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
hosts = Path(os.environ.get("HOME", "")) / ".config" / "gh" / "hosts.yml"
if not token and not hosts.is_file():
    sys.stderr.write("gh: authentication required\\n")
    raise SystemExit(1)
print("allowed")
''',
    )

    shared_beads = tmp_path / "shared-beads"
    shared_beads.mkdir()
    monkeypatch.setenv("HOME", str(host_home))
    monkeypatch.setenv(
        "PATH",
        os.pathsep.join([str(normal_bin), str(agy_bin_dir), str(shim_dir)]),
    )
    monkeypatch.setenv("BDX_BOARD_TOKEN", "host-board-token")
    monkeypatch.setenv("BEADS_ACTOR", "exec-actor")
    monkeypatch.setenv("GH_TOKEN", "host-gh-token")
    monkeypatch.setenv("GITHUB_TOKEN", "host-gh-token")
    monkeypatch.delenv("BEADS_DIR", raising=False)
    monkeypatch.delenv("AMARYL_AGY_CHAIR_MAP", raising=False)

    cfg = _base_cfg(tmp_path, agy_bin="/bin/true", beads_dir=str(shared_beads))
    scope_root = tmp_path / "strategy-scope"
    scope_cfg = isolated_strategy_config(cfg, scope_root=scope_root)
    mgr = AgyAcpManager(
        scope_cfg,
        enable_control_socket=False,
        strategy_scope=True,
        strategy_home=strategy_scope_paths(scope_root).home_dir,
    )
    env = mgr._acp_env()

    assert env["BEADS_DIR"] == str(shared_beads)
    assert env["HOME"] == str(strategy_scope_paths(scope_root).home_dir)
    for forbidden in (
        "BDX_BOARD_TOKEN",
        "BEADS_ACTOR",
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "GH_CONFIG_DIR",
        "AMARYL_AGY_ACP",
        "AMARYL_AGY_CHAIR_MAP",
    ):
        assert forbidden not in env
    path_parts = [part for part in env["PATH"].split(os.pathsep) if part]
    assert all(Path(part).name != "agy-bin" for part in path_parts)
    assert all(Path(part).resolve() != shim_dir.resolve() for part in path_parts)
    assert shutil.which("gh", path=env["PATH"]) == str(gh)

    capture = subprocess.run(
        [
            str(helper),
            "capture",
            "--role=neon-asl",
            "--key=cap-1",
            "--json",
            "--",
            "topic-1",
        ],
        env=env,
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert capture.returncode == 0, capture.stderr
    captures = shared_beads / "strategy-captures.jsonl"
    assert captures.is_file()
    rows = [json.loads(line) for line in captures.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert rows and rows[0]["argv"][:2] == ["capture", "--role=neon-asl"]

    for argv in (["close", "bd-1"], ["gate", "resolve", "gate-1", "--reason=yes"]):
        refused = subprocess.run(
            [str(bdx), *argv],
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert refused.returncode != 0, f"expected bdx {' '.join(argv)} refusal"
        assert "board token" in refused.stderr

    merge = subprocess.run(
        [str(gh), "pr", "merge", "1", "--merge"],
        env=env,
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert merge.returncode != 0
    assert "authentication" in merge.stderr


def test_isolated_strategy_config_refuses_collisions_without_creating_dirs(tmp_path: Path, monkeypatch):
    fake_script = _write_fake_script(tmp_path)
    cases = []

    scope = tmp_path / "case-sessions" / "scope"
    cases.append(("sessions_file", scope, _base_cfg(tmp_path, agy_bin=str(fake_script), agy_sessions_file=scope / "state" / "agy-sessions.json"), None))

    scope = tmp_path / "case-queue" / "scope"
    cases.append(("queue_db", scope, _base_cfg(tmp_path, agy_bin=str(fake_script), agy_queue_db=scope / "state" / "acp-queue.sqlite"), None))

    scope = tmp_path / "case-telemetry" / "scope"
    cases.append(("telemetry_file", scope, _base_cfg(tmp_path, agy_bin=str(fake_script), agy_turn_telemetry_file=scope / "state" / "agy-turn-telemetry.jsonl"), None))

    scope = tmp_path / "case-socket" / "scope"
    cases.append(("control_socket", scope, _base_cfg(tmp_path, agy_bin=str(fake_script), agy_control_socket=scope / "run" / "agy-acp.sock"), None))

    scope = tmp_path / "case-chair" / "scope"
    cases.append(
        (
            "chair_map_file",
            scope,
            _base_cfg(tmp_path, agy_bin=str(fake_script)),
            {"AMARYL_AGY_CHAIR_MAP": str(scope / "state" / "agy-chair-map.json")},
        )
    )

    scope = tmp_path / "case-state" / "scope"
    cases.append(("state_dir", scope, _base_cfg(tmp_path, agy_bin=str(fake_script), state_dir=scope / "state"), None))

    scope = tmp_path / "case-credential" / "scope"
    cases.append(("credential_file", scope, _base_cfg(tmp_path, agy_bin=str(fake_script), credential_file=scope / "config" / "board-token"), None))

    scope = tmp_path / "case-home" / "scope"
    cases.append(("home_dir", scope, _base_cfg(tmp_path, agy_bin=str(fake_script)), {"HOME": str(scope / "home")}))

    scope = tmp_path / "case-target" / "scope"
    cases.append(("workspace_target", scope, _base_cfg(tmp_path, agy_bin=str(fake_script), agy_targets={"exec:agy": scope / "workspace"}), None))

    scope = tmp_path / "case-trusted" / "scope"
    cases.append(("workspace_trusted_root", scope, _base_cfg(tmp_path, agy_bin=str(fake_script), acp_trusted_roots=[scope]), None))

    scope = tmp_path / "case-roster" / "scope"
    roster = tmp_path / "case-roster" / "roster.json"
    roster.parent.mkdir(parents=True, exist_ok=True)
    roster.write_text(json.dumps({"leads": [{"slug": "exec", "repo": str(scope / "workspace")}]}), encoding="utf-8")
    cases.append(("workspace_roster", scope, _base_cfg(tmp_path, agy_bin=str(fake_script), roster_path=roster), None))

    for name, scope, cfg, env in cases:
        assert not scope.exists(), name
        with monkeypatch.context() as patch:
            for key, value in (env or {}).items():
                patch.setenv(key, value)
            with pytest.raises(StrategyIsolationError):
                isolated_strategy_config(cfg, scope_root=scope)
            assert not scope.exists(), name
            with pytest.raises(StrategyIsolationError):
                StrategyAgyHandoff(cfg, scope_root=scope)
            assert not scope.exists(), name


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
    main_sid = "native-main-0001"
    decoy_sid = "native-decoy-0002"
    main_native = _place_native_session(scope_root, main_sid, main_thread)
    decoy_native = _place_native_session(scope_root, decoy_sid, decoy_thread)
    decoy_native_sha = _sha256(decoy_native)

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
            assert preview["native_transfer"]["programmatic_import"] is False
            key = preview["handoff_key"]
            result = await handoff.confirm(
                preview,
                source_thread=main_thread,
                native_session_id=main_sid,
            )
            assert result["ok"] is True
            assert result["deduped"] is False
            assert result["session_id"] == main_sid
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
            assert snap["handoff"]["native_session_id"] == main_sid
            assert snap["handoff"]["programmatic_import"] is False
            assert snap["handoff"]["native_transfer_required"] is True
            assert snap["handoff"]["turns"] == 0
            imported_at = snap["handoff"]["imported_at"]

            assert _sha256(main_file) == main_sha
            assert _sha256(decoy_file) == decoy_sha
            assert _sha256(decoy_native) == decoy_native_sha

            launch = json.loads((handoff.scope.cli_app_data_dir / "launch.json").read_text(encoding="utf-8"))
            assert launch["home"] == str(handoff.scope.home_dir)
            assert launch["has_exec_env"] is False
            assert launch["has_chair_map_env"] is False
            assert launch["strategy_env"] == "1"
            assert "--sandbox" in launch["argv"]
            assert "--dangerously-skip-permissions" not in launch["argv"]
            assert "--settings" not in launch["argv"]
            for forbidden_key in (
                "BEADS_ACTOR",
                "BD_ACTOR",
                "GH_TOKEN",
                "GITHUB_TOKEN",
                "OP_SESSION",
                "OPENCODE_SERVER",
                "AGY_SESSION",
                "ANTIGRAVITY_HOME",
                "GOOGLE_APPLICATION_CREDENTIALS",
                "AMARYL_AGY_ACP",
                "AMARYL_AGY_CHAIR_MAP",
            ):
                assert forbidden_key not in launch["env_keys"]
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
            assert len([c for c in calls if c["method"] == "session/load"]) == 1
            assert len([c for c in calls if c["method"] == "session/list"]) >= 1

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

            # Idempotent retry works without resupplying the native session id.
            again = await handoff.confirm(preview, source_thread=main_thread)
            assert again["deduped"] is True
            assert again["target_name"] == target
            assert again["handoff"]["turns"] == 1
            assert again["handoff"]["imported_at"] == imported_at
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
            assert len([c for c in calls if c["method"] == "session/load"]) == 1
        finally:
            await handoff.stop()

        handoff2 = StrategyAgyHandoff(cfg, scope_root=scope_root)
        await handoff2.start()
        try:
            assert handoff2.manager.has_target(target)
            reloaded = await handoff2.confirm(preview, source_thread=main_thread)
            assert reloaded["deduped"] is True
            snap2 = reloaded["snapshot"]
            assert snap2["loaded"] is True
            assert snap2["session_id"] == main_sid
            texts = [m["text"] for m in snap2["messages"]]
            assert texts[0] == "Prior strategy prompt"
            assert texts[1] == "Prior strategy reply"
            assert sum(1 for t in texts if "Private strategy follow-up" in t and t.startswith("[source:")) == 1
            assert sum(1 for t in texts if "Strategy reply:" in t and "Private strategy follow-up" in t) == 1
            assert len(texts) == 4
            assert snap2["handoff"]["turns"] == 1
            assert snap2["handoff"]["imported_at"] == imported_at
            assert snap2["handoff"]["responding_model"] == "strategy-model-1"
            assert snap2["handoff"]["responding_client"] == "Fake Strategy ACP 2.0.0"
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
            assert len([c for c in calls if c["method"] == "session/load"]) == 2
            assert _sha256(main_file) == main_sha
            assert _sha256(decoy_file) == decoy_sha
            assert _sha256(decoy_native) == decoy_native_sha
        finally:
            await handoff2.stop()

    asyncio.run(_run())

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
                await handoff.confirm(tampered, source_thread=thread, native_session_id="native-main-0001")

            # No native session id: honest unsupported result, never a blank session.
            with pytest.raises(StrategyHandoffLoadError) as excinfo:
                await handoff.confirm(preview, source_thread=thread)
            fallback = excinfo.value.fallback
            assert fallback["status"] == "unsupported"
            assert fallback["programmatic_import"] is False
            assert fallback["native_transfer_required"] is True
            assert fallback["instruction"] == NATIVE_TRANSFER_INSTRUCTION
            assert fallback["blank_session_created"] is False
            assert fallback["source_kept_intact"] is True
            assert fallback["source_thread_id"] == "thread-main-001"
            assert handoff.store.get(preview["handoff_key"]) is None
            assert handoff.manager._sessions == {}
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
            assert [c["method"] for c in calls if c["method"] == "session/load"] == []

            # Unknown native session id: fail closed after session/list validation.
            with pytest.raises(StrategyHandoffLoadError) as excinfo2:
                await handoff.confirm(
                    preview,
                    source_thread=thread,
                    native_session_id="native-missing-9999",
                )
            fallback2 = excinfo2.value.fallback
            assert fallback2["status"] == "failed"
            assert fallback2["programmatic_import"] is False
            assert fallback2["native_transfer_required"] is True
            assert fallback2["blank_session_created"] is False
            assert fallback2["source_kept_intact"] is True
            assert fallback2["source_thread_id"] == "thread-main-001"
            record = handoff.store.get(preview["handoff_key"])
            assert record is not None
            assert record["status"] == "failed"
            assert record["fallback"]["blank_session_created"] is False
            target = record["target_name"]
            assert target not in handoff.manager._sessions
            assert handoff.snapshot(preview["handoff_key"]) == {}
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
            assert len([c for c in calls if c["method"] == "session/list"]) >= 1
            assert [c["method"] for c in calls if c["method"] == "session/load"] == []

            # Malformed native session id also fails closed.
            with pytest.raises(StrategyHandoffLoadError) as excinfo3:
                await handoff.confirm(preview, source_thread=thread, native_session_id="bad id!")
            assert excinfo3.value.fallback["status"] == "failed"
            assert excinfo3.value.fallback["blank_session_created"] is False

            # Listed but unloadable native session: session/load fails closed, no session/new.
            async def fake_list(cwd: str) -> list[dict]:
                return [
                    {
                        "sessionId": "native-unloadable-1",
                        "cwd": cwd,
                        "title": "Missing native session",
                        "updatedAt": "",
                    }
                ]

            monkeypatch.setattr(handoff.manager, "list_saved_conversations_for_cwd", fake_list)
            with pytest.raises(StrategyHandoffLoadError) as excinfo4:
                await handoff.confirm(
                    preview,
                    source_thread=thread,
                    native_session_id="native-unloadable-1",
                )
            assert excinfo4.value.fallback["status"] == "failed"
            assert excinfo4.value.fallback["blank_session_created"] is False
            assert excinfo4.value.fallback["source_kept_intact"] is True
            assert "native-unloadable-1" not in handoff.manager._sessions
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
            assert len([c for c in calls if c["method"] == "session/load"]) == 1
            assert "blank-sid" not in json.dumps(handoff.store.all())
        finally:
            await handoff.stop()

    asyncio.run(_run())


def test_failed_handoff_preserves_prior_working_target_and_mapping(tmp_path: Path):
    fake_script = _write_fake_script(tmp_path)
    cfg = _base_cfg(tmp_path, agy_bin=str(fake_script))
    scope_root = tmp_path / "strategy-scope"
    main_thread = _main_thread()
    main_sid = "native-main-0001"
    _place_native_session(scope_root, main_sid, main_thread)

    async def _run():
        handoff = StrategyAgyHandoff(cfg, scope_root=scope_root)
        await handoff.start()
        try:
            preview = handoff.preview(
                main_thread,
                source_host="strategy.example.com",
                source_app="Antigravity App",
            )
            result = await handoff.confirm(preview, source_thread=main_thread, native_session_id=main_sid)
            target = result["target_name"]
            prior_rec = handoff.manager._sessions[target]
            prior_sid = prior_rec.session_id
            prior_messages = copy.deepcopy(prior_rec.messages)
            prior_by_sid = dict(handoff.manager._by_sid)
            assert prior_rec.loaded is True
            assert prior_by_sid[prior_sid] == target

            with pytest.raises(StrategyHandoffLoadError):
                await handoff.manager.attach_handoff_session(
                    target,
                    cwd=str(handoff.scope.workspace_dir),
                    session_id="native-missing-9999",
                    handoff={"handoff_key": "agh1_" + "f" * 32, "imported": True},
                    label="Should not replace",
                    title="Should not replace",
                )
            assert handoff.manager._sessions[target] is prior_rec
            assert prior_rec.session_id == prior_sid
            assert prior_rec.messages == prior_messages
            assert prior_rec.loaded is True
            assert prior_rec.error == ""
            assert handoff.manager._by_sid == prior_by_sid
            assert handoff.manager._handoff_staging == {}
            assert handoff.manager._handoff_staging_by_sid == {}
            snap = await handoff.manager.get_session(target, ensure_loaded=False)
            assert snap["session_id"] == prior_sid
            assert snap["loaded"] is True
            assert [m["text"] for m in snap["messages"]] == [
                "Prior strategy prompt",
                "Prior strategy reply",
            ]

            before_by_sid = dict(handoff.manager._by_sid)
            with pytest.raises(StrategyHandoffLoadError):
                await handoff.manager.attach_handoff_session(
                    "strategy-empty:agy",
                    cwd=str(handoff.scope.workspace_dir),
                    session_id="native-missing-8888",
                    handoff={"handoff_key": "agh1_" + "e" * 32, "imported": True},
                )
            assert "strategy-empty:agy" not in handoff.manager._sessions
            assert handoff.manager._by_sid == before_by_sid
            assert handoff.manager._handoff_staging == {}
            assert handoff.manager._handoff_staging_by_sid == {}
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
            assert len([c for c in calls if c["method"] == "session/load"]) == 3
        finally:
            await handoff.stop()

    asyncio.run(_run())


def test_cross_key_target_collision_raises_conflict(tmp_path: Path):
    fake_script = _write_fake_script(tmp_path)
    cfg = _base_cfg(tmp_path, agy_bin=str(fake_script))
    scope_root = tmp_path / "strategy-scope"
    main_thread = _main_thread()
    decoy_thread = _decoy_thread()
    main_sid = "native-main-0001"
    decoy_sid = "native-decoy-0002"
    _place_native_session(scope_root, main_sid, main_thread)
    _place_native_session(scope_root, decoy_sid, decoy_thread)

    async def _run():
        handoff = StrategyAgyHandoff(cfg, scope_root=scope_root)
        await handoff.start()
        try:
            main_preview = handoff.preview(
                main_thread,
                source_host="strategy.example.com",
                source_app="Antigravity App",
            )
            decoy_preview = handoff.preview(
                decoy_thread,
                source_host="strategy.example.com",
                source_app="Antigravity App",
            )
            result = await handoff.confirm(
                main_preview,
                source_thread=main_thread,
                native_session_id=main_sid,
            )
            target = result["target_name"]
            with pytest.raises(StrategyHandoffConflictError):
                await handoff.confirm(
                    decoy_preview,
                    source_thread=decoy_thread,
                    target_name=target,
                    native_session_id=decoy_sid,
                )
            assert handoff.store.get(decoy_preview["handoff_key"]) is None
            rec = handoff.manager._sessions[target]
            assert rec.session_id == main_sid
            assert rec.handoff["handoff_key"] == main_preview["handoff_key"]
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
            assert len([c for c in calls if c["method"] == "session/load"]) == 1
        finally:
            await handoff.stop()

    asyncio.run(_run())


def test_imported_record_reattach_after_map_clear_preserves_turns_and_imported_at(tmp_path: Path):
    fake_script = _write_fake_script(tmp_path)
    cfg = _base_cfg(tmp_path, agy_bin=str(fake_script))
    scope_root = tmp_path / "strategy-scope"
    main_thread = _main_thread()
    main_sid = "native-main-0001"
    native_file = _place_native_session(scope_root, main_sid, main_thread)

    async def _run():
        handoff = StrategyAgyHandoff(cfg, scope_root=scope_root)
        await handoff.start()
        try:
            preview = handoff.preview(
                main_thread,
                source_host="strategy.example.com",
                source_app="Antigravity App",
            )
            key = preview["handoff_key"]
            result = await handoff.confirm(preview, source_thread=main_thread, native_session_id=main_sid)
            target = result["target_name"]
            sid = result["session_id"]
            imported_at = result["handoff"]["imported_at"]
            await handoff.send_turn(key, "Private strategy follow-up")
            for _ in range(100):
                cur = handoff.snapshot(key)
                if cur.get("state") == "idle" and cur.get("handoff", {}).get("turns") == 1:
                    break
                await asyncio.sleep(0.05)
            cur = handoff.snapshot(key)
            assert cur["handoff"]["turns"] == 1

            # Wait for the debounced persisted save to include the private turn.
            for _ in range(100):
                try:
                    data = json.loads(handoff.scope.sessions_file.read_text(encoding="utf-8"))
                    row = next(r for r in data["sessions"] if r["target_name"] == target)
                    if int((row.get("handoff") or {}).get("turns") or 0) == 1:
                        break
                except Exception:
                    pass
                await asyncio.sleep(0.02)

            handoff.manager._sessions.clear()
            handoff.manager._by_sid.clear()
            assert handoff.snapshot(key) == {}

            reattached = await handoff.confirm(preview, source_thread=main_thread)
            assert reattached["deduped"] is True
            assert reattached["target_name"] == target
            assert reattached["session_id"] == sid
            snap = reattached["snapshot"]
            assert snap["loaded"] is True
            assert snap["session_id"] == sid
            assert snap["handoff"]["turns"] == 1
            assert snap["handoff"]["imported_at"] == imported_at
            assert snap["handoff"]["responding_client"] == "Fake Strategy ACP 2.0.0"
            assert snap["handoff"]["responding_model"] == "strategy-model-1"
            texts = [m["text"] for m in snap["messages"]]
            assert texts[0] == "Prior strategy prompt"
            assert texts[1] == "Prior strategy reply"
            assert sum(1 for t in texts if "Private strategy follow-up" in t and t.startswith("[source:")) == 1
            assert len(texts) == 4
            record = handoff.store.get(key)
            assert record["status"] == "imported"
            assert record["handoff"]["turns"] == 1
            assert record["handoff"]["imported_at"] == imported_at
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
            assert len([c for c in calls if c["method"] == "session/load"]) == 2

            # Stored imported session that can no longer load fails closed honestly.
            native_file.unlink()
            handoff.manager._sessions.clear()
            handoff.manager._by_sid.clear()
            with pytest.raises(StrategyHandoffLoadError) as excinfo:
                await handoff.confirm(preview, source_thread=main_thread)
            assert excinfo.value.fallback["status"] == "failed"
            assert excinfo.value.fallback["blank_session_created"] is False
            assert excinfo.value.fallback["source_kept_intact"] is True
            assert target not in handoff.manager._sessions
            assert handoff.manager._by_sid == {}
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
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


def test_ensure_snapshot_rehydrates_after_restart_and_fails_closed(tmp_path: Path):
    fake_script = _write_fake_script(tmp_path)
    cfg = _base_cfg(tmp_path, agy_bin=str(fake_script))
    scope_root = tmp_path / "strategy-scope"
    main_thread = _main_thread()
    main_sid = "native-main-0001"
    native_file = _place_native_session(scope_root, main_sid, main_thread)

    async def _run():
        handoff = StrategyAgyHandoff(cfg, scope_root=scope_root)
        await handoff.start()
        try:
            preview = handoff.preview(
                main_thread,
                source_host="strategy.example.com",
                source_app="Antigravity App",
            )
            key = preview["handoff_key"]
            result = await handoff.confirm(
                preview, source_thread=main_thread, native_session_id=main_sid
            )
            target = result["target_name"]
            assert handoff.snapshot(key)["loaded"] is True
            calls_before = len(
                [c for c in _read_calls(scope_root) if c["method"] == "session/load"]
            )
        finally:
            await handoff.stop()

        # Fresh handoff after restart: no persisted manager session map, only the registry.
        sessions_file = strategy_scope_paths(scope_root).sessions_file
        sessions_file.unlink(missing_ok=True)
        restarted = StrategyAgyHandoff(cfg, scope_root=scope_root)
        await restarted.start()
        try:
            assert restarted.manager._sessions == {}
            assert restarted.snapshot(key) == {}
            snap = await restarted.ensure_snapshot(key)
            assert snap["loaded"] is True
            assert snap["session_id"] == main_sid
            assert [m["text"] for m in snap["messages"]] == [
                "Prior strategy prompt",
                "Prior strategy reply",
            ]
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
            assert len([c for c in calls if c["method"] == "session/load"]) == calls_before + 1
            record = restarted.store.get(key)
            assert record["status"] == "imported"
            assert record["target_name"] == target
            assert record["session_id"] == main_sid
            assert record["native_session_id"] == main_sid
            # ADR 0002: the registry stores reattachment metadata only, never transcripts.
            assert "snapshot" not in record
            assert "preview" not in record
            assert "messages" not in record
            raw_registry = restarted.scope.handoff_registry_file.read_text(encoding="utf-8")
            assert "Prior strategy prompt" not in raw_registry
            assert "Prior strategy reply" not in raw_registry
            assert record["error"] == ""
            assert record["fallback"] == {}

            # A second call reuses the live session without another session/load.
            again = await restarted.ensure_snapshot(key)
            assert [m["text"] for m in again["messages"]] == [
                "Prior strategy prompt",
                "Prior strategy reply",
            ]
            calls = _read_calls(scope_root)
            assert len([c for c in calls if c["method"] == "session/load"]) == calls_before + 1

            # Missing native session fails closed instead of returning an empty snapshot.
            native_file.unlink()
            restarted.manager._sessions.clear()
            restarted.manager._by_sid.clear()
            with pytest.raises(StrategyHandoffLoadError) as excinfo:
                await restarted.ensure_snapshot(key)
            assert excinfo.value.fallback["status"] == "failed"
            assert excinfo.value.fallback["blank_session_created"] is False
            assert excinfo.value.fallback["source_kept_intact"] is True
            assert target not in restarted.manager._sessions
            failed = restarted.store.get(key)
            assert failed["status"] == "imported"
            assert failed["session_id"] == main_sid
            assert failed["native_session_id"] == main_sid
            assert failed["error"]
            assert failed["fallback"]["status"] == "failed"
            calls = _read_calls(scope_root)
            assert [c["method"] for c in calls if c["method"] == "session/new"] == []
            assert len([c for c in calls if c["method"] == "session/load"]) == calls_before + 2
        finally:
            await restarted.stop()

    asyncio.run(_run())



def test_handoff_preview_reports_unknown_coverage_for_unloaded_source_thread():
    thread = {
        "thread_id": "thread-unknown-001",
        "title": "Unknown history",
        "messages": [],
        "messages_known": False,
    }
    preview = build_handoff_preview(
        thread,
        source_host="strategy.example.com",
        source_app="Antigravity App",
    )
    history = preview["history"]
    assert history["total_messages"] is None
    assert history["covered_messages"] is None
    assert history["omitted_messages"] is None
    assert history["complete"] is None
    assert history["omissions"] == []
    assert history["omitted_fields"] == []
    assert history["total_messages"] != 0


def test_handoff_store_upsert_strips_transcript_bearing_fields(tmp_path: Path):
    store = StrategyHandoffStore(tmp_path / "strategy-handoffs.json")
    key = "hk1_" + "a" * 32
    record = store.upsert(
        key,
        {
            "status": "imported",
            "target_name": "strategy-demo:agy",
            "preview": {"messages": [{"role": "user", "text": "Nested secret preview"}]},
            "snapshot": {"messages": [{"role": "assistant", "text": "Nested secret snapshot"}]},
            "messages": [{"role": "user", "text": "Top secret messages"}],
            "last_preview": "Last preview secret",
            "transcript": "Transcript secret",
            "raw_messages": [{"text": "Raw secret"}],
            "carry_over": {"messages": [{"text": "Carry over secret"}]},
            "handoff": {
                "source": {"thread_id": "thread-1", "title": "Visible title"},
                "messages": [{"text": "Handoff nested secret"}],
                "preview": "Handoff preview secret",
            },
            "responding_client": "antigravity-cli",
        },
    )
    assert record["handoff_key"] == key
    assert record["status"] == "imported"
    assert record["target_name"] == "strategy-demo:agy"
    assert record["responding_client"] == "antigravity-cli"
    assert record["handoff"]["source"]["thread_id"] == "thread-1"
    forbidden = {
        "snapshot",
        "preview",
        "messages",
        "last_preview",
        "transcript",
        "raw_messages",
        "carry_over",
    }

    def _assert_no_forbidden(value):
        if isinstance(value, dict):
            assert not (set(value) & forbidden), set(value) & forbidden
            for item in value.values():
                _assert_no_forbidden(item)
        elif isinstance(value, list):
            for item in value:
                _assert_no_forbidden(item)

    _assert_no_forbidden(record)
    raw = (tmp_path / "strategy-handoffs.json").read_text(encoding="utf-8")
    for secret in (
        "Nested secret",
        "Top secret",
        "Last preview secret",
        "Transcript secret",
        "Raw secret",
        "Carry over secret",
        "Handoff nested secret",
        "Handoff preview secret",
    ):
        assert secret not in raw


def test_handoff_registry_persists_metadata_only_across_lifecycle(tmp_path: Path):
    fake_script = _write_fake_script(tmp_path)
    cfg = _base_cfg(tmp_path, agy_bin=str(fake_script))
    scope_root = tmp_path / "strategy-scope"
    main_thread = {
        "thread_id": "thread-registry-001",
        "title": "Registry privacy check",
        "messages": [
            {"role": "user", "text": "Registry secret prompt"},
            {"role": "assistant", "text": "Registry secret reply"},
        ],
    }
    main_sid = "native-registry-0001"
    _place_native_session(scope_root, main_sid, main_thread)

    async def _run():
        handoff = StrategyAgyHandoff(cfg, scope_root=scope_root)
        await handoff.start()
        try:
            preview = handoff.preview(
                main_thread,
                source_host="strategy.example.com",
                source_app="Antigravity App",
            )
            key = preview["handoff_key"]
            await handoff.confirm(preview, source_thread=main_thread, native_session_id=main_sid)
            await handoff.send_turn(key, "Registry secret follow-up")
            for _ in range(100):
                cur = handoff.snapshot(key)
                if cur.get("state") == "idle" and any(
                    "Registry secret follow-up" in m.get("text", "")
                    for m in cur.get("messages", [])
                ):
                    break
                await asyncio.sleep(0.05)
            await handoff.ensure_snapshot(key)
        finally:
            await handoff.stop()

    asyncio.run(_run())

    registry_file = strategy_scope_paths(scope_root).handoff_registry_file
    raw = registry_file.read_text(encoding="utf-8")
    data = json.loads(raw)
    assert data["handoffs"]
    for secret in (
        "Registry secret prompt",
        "Registry secret reply",
        "Registry secret follow-up",
        "Strategy reply: Registry secret follow-up",
    ):
        assert secret not in raw
    forbidden = {
        "snapshot",
        "preview",
        "messages",
        "last_preview",
        "transcript",
        "raw_messages",
        "carry_over",
    }

    def _assert_no_transcript_keys(value):
        if isinstance(value, dict):
            assert not (set(value) & forbidden), set(value) & forbidden
            for item in value.values():
                _assert_no_transcript_keys(item)
        elif isinstance(value, list):
            for item in value:
                _assert_no_transcript_keys(item)

    _assert_no_transcript_keys(data)
    for record in data["handoffs"].values():
        assert record["status"] == "imported"
        assert record["native_session_id"] == main_sid
        assert record["target_name"].endswith(":agy")


def test_handoff_snapshot_paginates_long_history_with_stable_windows(tmp_path: Path):
    fake_script = _write_fake_script(tmp_path)
    cfg = _base_cfg(tmp_path, agy_bin=str(fake_script))
    scope_root = tmp_path / "strategy-scope"
    messages = [
        {"role": "user" if index % 2 == 0 else "assistant", "text": f"Message {index + 1:02d}"}
        for index in range(40)
    ]
    thread = {
        "thread_id": "thread-long-001",
        "title": "Long strategy history",
        "messages": messages,
    }
    main_sid = "native-long-0001"
    _place_native_session(scope_root, main_sid, thread)

    async def _run():
        handoff = StrategyAgyHandoff(cfg, scope_root=scope_root)
        await handoff.start()
        try:
            preview = handoff.preview(
                thread,
                source_host="strategy.example.com",
                source_app="Antigravity App",
            )
            key = preview["handoff_key"]
            await handoff.confirm(preview, source_thread=thread, native_session_id=main_sid)
            tail = handoff.snapshot(key)
            assert tail["total_messages"] == 40
            assert tail["window_offset"] == 10
            assert tail["end_offset"] == 40
            assert tail["has_more"] is True
            assert len(tail["messages"]) == 30
            assert [m["text"] for m in tail["messages"]] == [
                f"Message {i:02d}" for i in range(11, 41)
            ]
            first_page = handoff.snapshot(key, limit=10, before=10)
            assert first_page["total_messages"] == 40
            assert first_page["window_offset"] == 0
            assert first_page["end_offset"] == 10
            assert first_page["has_more"] is False
            assert [m["text"] for m in first_page["messages"]] == [
                f"Message {i:02d}" for i in range(1, 11)
            ]
            middle = handoff.snapshot(key, limit=10, before=35)
            assert middle["window_offset"] == 25
            assert middle["end_offset"] == 35
            assert middle["has_more"] is True
            assert [m["text"] for m in middle["messages"]] == [
                f"Message {i:02d}" for i in range(26, 36)
            ]
        finally:
            await handoff.stop()

        strategy_scope_paths(scope_root).sessions_file.unlink(missing_ok=True)
        restarted = StrategyAgyHandoff(cfg, scope_root=scope_root)
        await restarted.start()
        try:
            assert restarted.snapshot(key) == {}
            first_page = await restarted.ensure_snapshot(key, limit=10, before=10)
            assert first_page["total_messages"] == 40
            assert first_page["window_offset"] == 0
            assert first_page["end_offset"] == 10
            assert first_page["has_more"] is False
            assert [m["text"] for m in first_page["messages"]] == [
                f"Message {i:02d}" for i in range(1, 11)
            ]
            tail = await restarted.ensure_snapshot(key)
            assert tail["total_messages"] == 40
            assert tail["window_offset"] == 10
            assert tail["end_offset"] == 40
            assert tail["has_more"] is True
            assert [m["text"] for m in tail["messages"]] == [
                f"Message {i:02d}" for i in range(11, 41)
            ]
        finally:
            await restarted.stop()

    asyncio.run(_run())


def test_config_parses_and_validates_strategy_agy_target_transport(tmp_path: Path) -> None:
    path = tmp_path / "config.toml"
    path.write_text(
        '[targets.strategy-agy]\nkind = "strategy"\nssh_host = "agy-remote.example"\n',
        encoding="utf-8",
    )
    cfg = load_config(path)
    assert cfg.targets["strategy-agy"].kind == "strategy"
    assert cfg.targets["strategy-agy"].ssh_host == "agy-remote.example"
    assert cfg.targets["strategy-agy"].app_data_dir == ""
    assert cfg.target_ssh_host == {"strategy-agy": "agy-remote.example"}
    assert cfg.target_app_data_dir == {}
    assert cfg.strategy_agy_ssh_host == "agy-remote.example"
    assert cfg.strategy_agy_app_data_dir == "antigravity-cli"
    resolved = resolve_strategy_agy_target(cfg)
    assert resolved.name == "strategy-agy"
    assert resolved.ssh_host == "agy-remote.example"
    assert resolved.app_data_dir == "antigravity-cli"

    custom_path = tmp_path / "custom.toml"
    custom_path.write_text(
        '[targets.strategy-agy]\nkind = "strategy"\nssh_host = "user@agy-remote"\n'
        'app_data_dir = "antigravity-strategy"\n',
        encoding="utf-8",
    )
    custom = load_config(custom_path)
    assert custom.targets["strategy-agy"].ssh_host == "user@agy-remote"
    assert custom.targets["strategy-agy"].app_data_dir == "antigravity-strategy"
    assert custom.target_app_data_dir == {"strategy-agy": "antigravity-strategy"}
    assert custom.strategy_agy_ssh_host == "user@agy-remote"
    assert custom.strategy_agy_app_data_dir == "antigravity-strategy"

    bad_cases = (
        '[targets.atlas]\nkind = "execution"\nssh_host = "remote.example"\n',
        '[targets.atlas]\nssh_host = "remote.example"\n',
        '[targets.atlas]\nkind = "execution"\napp_data_dir = "antigravity-cli"\n',
        '[targets.strategy-agy]\nkind = "strategy"\nssh_host = "-oProxyCommand=bad"\n',
        '[targets.strategy-agy]\nkind = "strategy"\nssh_host = "host name"\n',
        '[targets.strategy-agy]\nkind = "strategy"\nssh_host = ""\n',
        '[targets.strategy-agy]\nkind = "strategy"\napp_data_dir = "antigravity"\n',
        '[targets.strategy-agy]\nkind = "strategy"\napp_data_dir = "../escape"\n',
        '[targets.strategy-agy]\nkind = "strategy"\napp_data_dir = ""\n',
    )
    for index, body in enumerate(bad_cases):
        bad_path = tmp_path / f"bad-{index}.toml"
        bad_path.write_text(body, encoding="utf-8")
        with pytest.raises(ValueError):
            load_config(bad_path)


def test_resolve_strategy_agy_target_uses_generic_strategy_transport_and_alias(
    tmp_path: Path,
) -> None:
    ssh_path = tmp_path / "ssh.toml"
    ssh_path.write_text(
        '[targets.strategy-remote]\nkind = "strategy"\n'
        'ssh_host = "remote.example"\n',
        encoding="utf-8",
    )
    ssh_cfg = load_config(ssh_path)
    resolved_ssh = resolve_strategy_agy_target(ssh_cfg)
    assert resolved_ssh.name == "strategy-remote"
    assert resolved_ssh.ssh_host == "remote.example"
    assert resolved_ssh.app_data_dir == "antigravity-cli"

    alias_path = tmp_path / "alias.toml"
    alias_path.write_text(
        '[participants.analyst]\nkind = "strategy"\n'
        'aliases = ["antigravity"]\ntarget = "strategy-lab"\n'
        '[targets.strategy-lab]\nkind = "strategy"\n',
        encoding="utf-8",
    )
    alias_cfg = load_config(alias_path)
    resolved_alias = resolve_strategy_agy_target(alias_cfg)
    assert resolved_alias.name == "strategy-lab"
    assert resolved_alias.ssh_host == ""
    assert resolved_alias.app_data_dir == "antigravity-cli"


def test_remote_strategy_agy_command_defaults_without_local_binary(tmp_path: Path) -> None:
    cfg = _remote_config(tmp_path, ssh_host="agy-remote.example", app_data_dir=None)
    assert cfg.targets["strategy-agy"].app_data_dir == ""
    assert cfg.target_app_data_dir == {}
    cfg.agy_bin = "missing-local-agy-binary"
    manager = create_strategy_agy_manager(cfg)
    assert manager.strategy_scope is True
    assert manager.ssh_host == "agy-remote.example"
    assert manager.app_data_dir == "antigravity-cli"
    assert manager.discovery_host == "agy-remote.example"
    assert manager.available is True
    expected_remote = [
        "missing-local-agy-binary",
        "acp",
        "--stdio",
        "--process-per-session",
        "--app-data-dir",
        "antigravity-cli",
        "--sandbox",
    ]
    assert manager._build_acp_command() == [
        "ssh",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ServerAliveInterval=30",
        "--",
        "agy-remote.example",
        shlex.join(expected_remote),
    ]
    scope_root = manager.cfg.state_dir.parent
    assert scope_root == tmp_path / "exec-state" / "strategy-agy"
    assert manager.cfg.strategy_agy_ssh_host == "agy-remote.example"
    assert manager.cfg.strategy_agy_app_data_dir == "antigravity-cli"
    assert not (scope_root / "home" / ".gemini" / "antigravity").exists()


def test_remote_strategy_agy_command_quotes_tokens_and_rejects_unsafe_inputs(
    tmp_path: Path,
) -> None:
    cfg = _remote_config(
        tmp_path,
        ssh_host="agy-remote.example",
        app_data_dir="antigravity-cli",
    )
    cfg.agy_bin = "/opt/agy tools/bin/agy"
    manager = create_strategy_agy_manager(cfg)
    expected_remote = [
        "/opt/agy tools/bin/agy",
        "acp",
        "--stdio",
        "--process-per-session",
        "--app-data-dir",
        "antigravity-cli",
        "--sandbox",
    ]
    cmd = manager._build_acp_command()
    assert cmd[:7] == [
        "ssh",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ServerAliveInterval=30",
        "--",
    ]
    assert cmd[7] == "agy-remote.example"
    assert cmd[8] == shlex.join(expected_remote)
    assert "'/opt/agy tools/bin/agy'" in cmd[8]
    assert shlex.split(cmd[8]) == expected_remote

    for bad_app in ("../escape", "antigravity", "antigravity/../x", "antigravity;id"):
        with pytest.raises(ValueError):
            manager._build_acp_command(app_data_dir_override=bad_app)

    local_cfg = BoardConfig(
        agy_enabled=True,
        agy_bin="/bin/true",
        state_dir=tmp_path / "local-state",
        credential_file=tmp_path / "local-config" / "board-token",
        agy_sessions_file=tmp_path / "local-config" / "agy-sessions.json",
        agy_control_socket=tmp_path / "local-config" / "agy-acp.sock",
    )
    local_manager = create_strategy_agy_manager(local_cfg)
    for bad_app in ("../escape", "antigravity", "antigravity;id"):
        with pytest.raises(ValueError):
            local_manager._build_acp_command(app_data_dir_override=bad_app)

    for bad_bin in (
        "",
        "-oProxyCommand=bad",
        "agy;id",
        "agy$(id)",
        "agy`id`",
        "agy\nacp",
        "\nagy",
        "agy\n",
        "agy\r",
        "agy\x7f",
        "agy 'quoted'",
    ):
        manager.cfg.agy_bin = bad_bin
        with pytest.raises(ValueError):
            manager._build_acp_command()


def test_remote_strategy_agy_available_requires_ssh_client(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = _remote_config(tmp_path)
    manager = create_strategy_agy_manager(cfg)
    monkeypatch.setattr("amaryl.agy_acp.shutil.which", lambda name: None)
    assert manager.available is False


def test_remote_strategy_agy_handoff_continues_via_ssh_acp(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    spaced_dir = tmp_path / "remote agy bin"
    spaced_dir.mkdir()
    fake_script = Path(
        shutil.copy2(_write_fake_script(tmp_path), spaced_dir / "fake_strategy_acp.py")
    )
    ssh_log = tmp_path / "ssh-calls.jsonl"
    fake_ssh = _write_fake_ssh(tmp_path, ssh_log)
    remote_home = tmp_path / "remote-home"
    session_thread = _main_thread()
    remote_sid = "native-remote-0001"
    sessions_dir = remote_home / ".gemini" / "antigravity-strategy" / "sessions"
    sessions_dir.mkdir(parents=True, exist_ok=True)
    (sessions_dir / f"{remote_sid}.json").write_text(
        json.dumps(
            {
                "sessionId": remote_sid,
                "cwd": "/remote/workspace/strategy-agy",
                "title": session_thread["title"],
                "messages": session_thread["messages"],
                "model": "strategy-model-1",
                "thought": "high",
            }
        ),
        encoding="utf-8",
    )
    cfg = _remote_config(
        tmp_path,
        ssh_host="agy-remote.example",
        app_data_dir="antigravity-strategy",
    )
    cfg.agy_bin = str(fake_script)
    monkeypatch.setenv("HOME", str(remote_home))
    monkeypatch.setenv("PATH", f"{fake_ssh.parent}{os.pathsep}{os.environ.get('PATH', '')}")
    monkeypatch.setenv("GH_TOKEN", "execution-secret-must-not-leak")
    monkeypatch.setenv("BEADS_DIR", str(tmp_path / "execution-beads"))
    scope_root = tmp_path / "strategy-scope"

    async def _run() -> None:
        handoff = StrategyAgyHandoff(cfg, scope_root=scope_root)
        await handoff.start()
        try:
            assert handoff.ssh_host == "agy-remote.example"
            assert handoff.app_data_dir == "antigravity-strategy"
            assert handoff.scope.app_data_dir_name == "antigravity-strategy"
            rows = await handoff.manager.list_saved_conversations_unscoped()
            assert [row["sessionId"] for row in rows] == [remote_sid]
            assert rows[0]["host"] == "agy-remote.example"
            assert handoff.manager.discovery_host == "agy-remote.example"
            preview = handoff.preview(
                session_thread,
                source_host="agy-remote.example",
                source_app="Antigravity CLI",
            )
            key = preview["handoff_key"]
            result = await handoff.confirm(
                preview,
                source_thread=session_thread,
                native_session_id=remote_sid,
            )
            assert result["ok"] is True
            assert result["session_id"] == remote_sid
            assert [m["text"] for m in result["snapshot"]["messages"]] == [
                "Prior strategy prompt",
                "Prior strategy reply",
            ]
            await handoff.send_turn(key, "Remote strategy follow-up")
            for _ in range(200):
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
            assert "Strategy reply:" in cur["messages"][-1]["text"]
        finally:
            await handoff.stop()

    asyncio.run(_run())

    ssh_calls = [
        json.loads(line)
        for line in ssh_log.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    assert ssh_calls
    first = ssh_calls[0]
    assert first["host"] == "agy-remote.example"
    expected_remote = [
        str(fake_script),
        "acp",
        "--stdio",
        "--process-per-session",
        "--app-data-dir",
        "antigravity-strategy",
        "--sandbox",
    ]
    expected_command = shlex.join(expected_remote)
    assert first["args"] == [
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ServerAliveInterval=30",
        "--",
        "agy-remote.example",
        expected_command,
    ]
    assert first["remote"] == [expected_command]
    assert first["command"] == expected_command
    remote_cmd = shlex.split(first["command"])
    assert remote_cmd == expected_remote
    assert "--dangerously-skip-permissions" not in remote_cmd
    assert "--settings" not in remote_cmd

    launch = json.loads(
        (remote_home / ".gemini" / "antigravity-strategy" / "launch.json").read_text(
            encoding="utf-8"
        )
    )
    assert launch["home"] == str(remote_home)
    assert launch["home"] != str(strategy_scope_paths(scope_root).home_dir)
    assert launch["argv"] == remote_cmd[1:]
    assert launch["strategy_env"] == "1"
    for forbidden_key in (
        "BEADS_DIR",
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "AMARYL_AGY_ACP",
        "AMARYL_AGY_CHAIR_MAP",
        "OP_SESSION",
        "OPENCODE_SERVER",
        "AGY_SESSION",
        "ANTIGRAVITY_HOME",
        "GOOGLE_APPLICATION_CREDENTIALS",
    ):
        assert forbidden_key not in launch["env_keys"]
    assert not (remote_home / ".gemini" / "antigravity").exists()
    assert list(remote_home.rglob("*.db")) == []
    local_scope = strategy_scope_paths(scope_root)
    assert (local_scope.state_dir / "agy-sessions.json").is_file()
    assert local_scope.home_dir != remote_home
