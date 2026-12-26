"""Unit tests for the AGY `gh` merge-guard launch env and chair map in agy_acp."""

from __future__ import annotations

import asyncio
import json
import os
import stat
import sys
import textwrap
from pathlib import Path

import pytest

from amaryl.agy_acp import (
    AgyAcpManager,
    acp_launch_env,
    agy_chair_map_path,
    agy_gh_shim_dir,
    fetch_latest_conversations_for_account,
)
from amaryl.config import AgyAccountConfig, BoardConfig


FAKE_ACP_SCRIPT = textwrap.dedent(
    """\
    import json, os, sys

    dump_path = os.environ.get("FAKE_ACP_ENV_DUMP")
    if dump_path:
        with open(dump_path, "w", encoding="utf-8") as fh:
            json.dump(
                {
                    "AMARYL_AGY_ACP": os.environ.get("AMARYL_AGY_ACP", ""),
                    "AMARYL_AGY_CHAIR_MAP": os.environ.get("AMARYL_AGY_CHAIR_MAP", ""),
                    "PATH": os.environ.get("PATH", ""),
                },
                fh,
            )

    sessions = {}
    counter = 0

    def emit(obj):
        sys.stdout.write(json.dumps(obj) + "\\n")
        sys.stdout.flush()

    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        msg = json.loads(raw)
        mid = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") or {}
        if method == "initialize":
            emit({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": 1, "agentInfo": {"name": "Fake ACP", "version": "1.0"}}})
        elif method == "session/new":
            counter += 1
            sid = f"fake-sid-{counter:04d}"
            sessions[sid] = params.get("cwd", "/tmp")
            emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": sid, "configOptions": []}})
        elif method == "session/load":
            sid = params.get("sessionId", "")
            emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": sid, "configOptions": []}})
        elif method == "session/close":
            emit({"jsonrpc": "2.0", "id": mid, "result": {}})
        elif method == "session/list":
            emit({"jsonrpc": "2.0", "id": mid, "result": {"sessions": []}})
        else:
            emit({"jsonrpc": "2.0", "id": mid, "result": {}})
    """
)


def _install_fake_gh_shim(home: Path) -> Path:
    shim_dir = home / ".local" / "share" / "opencode-server" / "agy-bin"
    shim_dir.mkdir(parents=True, exist_ok=True)
    gh = shim_dir / "gh"
    gh.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    gh.chmod(0o755)
    return shim_dir


def test_acp_launch_env_prepends_gh_shim_only_when_gh_is_executable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.delenv("AMARYL_AGY_CHAIR_MAP", raising=False)
    state_dir = tmp_path / "state"
    cfg = BoardConfig(state_dir=state_dir)

    base_env = cfg.agent_env()
    env = acp_launch_env(cfg)
    assert env["PATH"] == base_env["PATH"]
    assert env["AMARYL_AGY_ACP"] == "1"
    assert env["AMARYL_AGY_CHAIR_MAP"] == str(state_dir / "agy-chair-map.json")
    # Worker/lead environments stay untouched.
    assert "AMARYL_AGY_ACP" not in base_env
    assert "AMARYL_AGY_CHAIR_MAP" not in base_env

    shim_dir = agy_gh_shim_dir(home)
    assert shim_dir == home / ".local" / "share" / "opencode-server" / "agy-bin"
    shim_dir.mkdir(parents=True)
    gh = shim_dir / "gh"
    gh.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    gh.chmod(0o644)
    assert acp_launch_env(cfg)["PATH"] == base_env["PATH"]  # non-executable shim is ignored

    gh.chmod(0o755)
    env = acp_launch_env(cfg)
    assert env["PATH"] == f"{shim_dir}{os.pathsep}{base_env['PATH']}"
    assert cfg.agent_env()["PATH"] == base_env["PATH"]
    assert "AMARYL_AGY_ACP" not in cfg.agent_env()


def test_agy_chair_map_path_defaults_to_home_state_and_honors_override(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.delenv("AMARYL_AGY_CHAIR_MAP", raising=False)
    cfg = BoardConfig()
    default_path = home / ".local/state/amaryl" / "agy-chair-map.json"
    assert cfg.state_dir == home / ".local/state/amaryl"
    assert agy_chair_map_path(cfg) == default_path
    assert acp_launch_env(cfg)["AMARYL_AGY_CHAIR_MAP"] == str(default_path)

    custom = tmp_path / "custom" / "chairs.json"
    monkeypatch.setenv("AMARYL_AGY_CHAIR_MAP", str(custom))
    assert agy_chair_map_path(cfg) == custom
    assert acp_launch_env(cfg)["AMARYL_AGY_CHAIR_MAP"] == str(custom)


def test_fetch_latest_conversations_uses_acp_launch_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    shim_dir = _install_fake_gh_shim(home)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.delenv("AMARYL_AGY_CHAIR_MAP", raising=False)
    repo = tmp_path / "workspace"
    repo.mkdir()
    cfg = BoardConfig(
        state_dir=tmp_path / "state",
        agy_accounts={
            "primary": AgyAccountConfig(id="primary", label="Primary", app_data_dir="primary-dir"),
        },
    )
    captured: dict[str, object] = {}

    async def fake_exec(*cmd: object, **kwargs: object) -> object:
        captured["env"] = kwargs.get("env")
        raise RuntimeError("captured")

    monkeypatch.setattr(asyncio, "create_subprocess_exec", fake_exec)
    with pytest.raises(RuntimeError, match="captured"):
        asyncio.run(
            fetch_latest_conversations_for_account(
                cfg,
                from_account_id="primary",
                to_account_id="primary",
                target_cwds={"alpha:agy": str(repo)},
                command=[sys.executable, "-c", "pass"],
            )
        )
    env = captured["env"]
    assert isinstance(env, dict)
    assert env["AMARYL_AGY_ACP"] == "1"
    assert env["AMARYL_AGY_CHAIR_MAP"] == str(tmp_path / "state" / "agy-chair-map.json")
    assert env["PATH"].startswith(f"{shim_dir}{os.pathsep}")


def test_manager_maintains_chair_map_on_launch_create_load_remove_and_account_switch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    shim_dir = _install_fake_gh_shim(home)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.delenv("AMARYL_AGY_CHAIR_MAP", raising=False)
    state_dir = tmp_path / "state"
    env_dump = tmp_path / "acp-env.json"
    monkeypatch.setenv("FAKE_ACP_ENV_DUMP", str(env_dump))

    repos = tmp_path / "repos"
    repos.mkdir()
    repo_a = repos / "alpha"
    repo_b = repos / "assistant"
    repo_c = repos / "scratch"
    for d in (repo_a, repo_b, repo_c):
        d.mkdir()
    link_a = repos / "alpha-link"
    link_a.symlink_to(repo_a)

    script = tmp_path / "fake_acp.py"
    script.write_text(FAKE_ACP_SCRIPT, encoding="utf-8")

    cfg = BoardConfig(
        demo=False,
        state_dir=state_dir,
        credential_file=tmp_path / "board-token",
        agy_enabled=True,
        agy_sessions_file=tmp_path / "agy-sessions.json",
        agy_queue_db=tmp_path / "acp-queue.sqlite",
        agy_default_model="",
        agy_default_thought_level="",
        agy_targets={"alpha:agy": link_a, "assistant:agy": repo_b},
        agy_accounts={
            "primary": AgyAccountConfig(id="primary", label="Primary", app_data_dir="primary-dir"),
            "secondary": AgyAccountConfig(id="secondary", label="Secondary", app_data_dir="secondary-dir"),
        },
        agy_default_account="primary",
    )
    map_path = state_dir / "agy-chair-map.json"

    async def _run() -> None:
        mgr = AgyAcpManager(cfg, command=[sys.executable, str(script)], enable_control_socket=False)
        await mgr.start()
        try:
            await mgr.get_session("alpha:agy", wait_for_load=True)

            launched_env = json.loads(env_dump.read_text(encoding="utf-8"))
            assert launched_env["AMARYL_AGY_ACP"] == "1"
            assert launched_env["AMARYL_AGY_CHAIR_MAP"] == str(map_path)
            assert launched_env["PATH"].startswith(f"{shim_dir}{os.pathsep}")

            assert map_path.exists()
            assert stat.S_IMODE(map_path.stat().st_mode) == 0o600
            expected_configured = {
                str(repo_a.resolve()): "alpha:agy",
                str(repo_b.resolve()): "assistant:agy",
            }
            assert json.loads(map_path.read_text(encoding="utf-8")) == expected_configured
            assert list(state_dir.glob(".*.tmp")) == []

            created = await mgr.create_session(str(repo_c), label="Scratch")
            adhoc_target = created["target_name"]
            mapping = json.loads(map_path.read_text(encoding="utf-8"))
            assert mapping[str(repo_c.resolve())] == adhoc_target
            assert mapping[str(repo_a.resolve())] == "alpha:agy"
            assert stat.S_IMODE(map_path.stat().st_mode) == 0o600

            # A missing map is repaired by the next session load.
            map_path.unlink()
            await mgr._ensure_loaded(mgr._sessions["alpha:agy"])
            mapping = json.loads(map_path.read_text(encoding="utf-8"))
            assert mapping[str(repo_a.resolve())] == "alpha:agy"
            assert mapping[str(repo_c.resolve())] == adhoc_target

            # Deleting an ad-hoc session removes its mapping and keeps configured chairs.
            await mgr.delete_session(adhoc_target)
            mapping = json.loads(map_path.read_text(encoding="utf-8"))
            assert str(repo_c.resolve()) not in mapping
            assert mapping == expected_configured

            # Account switch rebuilds sessions from config and refreshes the map.
            adhoc2 = await mgr.create_session(str(repo_c), label="Scratch two")
            mapping = json.loads(map_path.read_text(encoding="utf-8"))
            assert mapping[str(repo_c.resolve())] == adhoc2["target_name"]
            switched = await mgr.switch_account("secondary", carry_over=False)
            assert switched["switched"] is True
            mapping = json.loads(map_path.read_text(encoding="utf-8"))
            assert mapping == expected_configured
            assert stat.S_IMODE(map_path.stat().st_mode) == 0o600
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_demo_manager_does_not_write_chair_map(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.delenv("AMARYL_AGY_CHAIR_MAP", raising=False)
    cfg = BoardConfig(demo=True, state_dir=tmp_path / "state")

    async def _run() -> None:
        mgr = AgyAcpManager(cfg, enable_control_socket=False)
        await mgr.start()
        try:
            await mgr.create_session(str(tmp_path), label="Demo")
        finally:
            await mgr.stop()

    asyncio.run(_run())
    assert not (tmp_path / "state" / "agy-chair-map.json").exists()
