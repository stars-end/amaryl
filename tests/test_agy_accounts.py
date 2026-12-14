"""Tests for 1-click Antigravity (agy) multi-account switcher across config, ACP, usage, CLI, and Web API."""

from __future__ import annotations

import asyncio
import json
import os
import stat
import sys
import tempfile
import textwrap
import threading
import time
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from amaryl.acp_client import RemoteAgyAcpClient
from amaryl.acp_daemon import _make_acp_uvicorn_server, create_acp_app
from amaryl.agy_accounts import (
    MAX_CARRYOVER_MESSAGES,
    MAX_CARRYOVER_PROMPT_CHARS,
    build_carryover_entry,
    read_active_account_id,
    read_carryover_store,
    resolve_active_account,
    scrub_carryover_secrets,
    write_active_account_state,
)
from amaryl.agy_acp import AgyAcpManager
from amaryl.cli import main as cli_main
from amaryl.config import AgyAccountConfig, BoardConfig, load_config, validate_agy_app_data_dir
from amaryl.usage import UsageTracker, poll_agy_usage_for_dir
from amaryl.web.security import payload_sha256
from amaryl.web.server import create_app


FAKE_AGY_BIN_SCRIPT = textwrap.dedent(
    """\
    #!/usr/bin/env python3
    import json
    import os
    import sys
    from pathlib import Path

    argv = sys.argv[1:]
    log_path = os.environ.get("FAKE_AGY_LOG", "")
    if log_path:
        with open(log_path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"argv": argv, "home": os.environ.get("HOME", ""), "pid": os.getpid()}) + "\\n")

    if argv[:2] == ["usage", "--json"]:
        home = Path(os.environ.get("HOME", ""))
        cli_dir = home / ".gemini" / "antigravity-cli"
        target = str(cli_dir.resolve()) if cli_dir.exists() else ""
        if "antigravity-unauth" in target or (cli_dir / "unauth").exists():
            sys.stdout.write("Error: Please sign in to view account usage.\\n")
            sys.exit(1)
        if "antigravity-secondary" in target:
            g5h, g7d, c5h, c7d = 0.94, 0.86, 1.0, 0.92
        else:
            g5h, g7d, c5h, c7d = 0.68, 0.12, 1.0, 0.75
        payload = {
            "status": "SUCCESS",
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "buckets": [
                                {"id": "gemini-5h", "window": "5h", "remaining_fraction": g5h, "reset_time": "2026-12-09T12:00:00Z"},
                                {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": g7d, "reset_time": "2026-12-12T12:00:00Z"},
                            ],
                        },
                        {
                            "name": "Claude and GPT models",
                            "buckets": [
                                {"id": "3p-5h", "window": "5h", "remaining_fraction": c5h, "reset_time": "2026-12-09T12:00:00Z"},
                                {"id": "3p-weekly", "window": "weekly", "remaining_fraction": c7d, "reset_time": "2026-12-12T12:00:00Z"},
                            ],
                        },
                    ]
                },
            },
        }
        sys.stdout.write(json.dumps(payload) + "\\n")
        sys.exit(0)

    if argv and argv[0] == "acp" and "--login" in argv:
        sys.stdout.write("LOGIN_OK " + " ".join(argv) + "\\n")
        sys.exit(0)

    if argv and argv[0] == "acp" and "--stdio" in argv:
        app_dir = "antigravity-cli"
        if "--app-data-dir" in argv:
            idx = argv.index("--app-data-dir")
            if idx + 1 < len(argv):
                app_dir = argv[idx + 1]
        counter = 0
        pid = os.getpid()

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
                emit({
                    "jsonrpc": "2.0",
                    "id": mid,
                    "result": {
                        "protocolVersion": 1,
                        "agentInfo": {"name": f"Fake ACP ({app_dir})", "version": "1.0.0"},
                        "agentCapabilities": {"loadSession": True},
                    },
                })
            elif method == "session/new":
                counter += 1
                sid = f"sid-{app_dir}-{pid}-{counter:03d}"
                emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": sid, "configOptions": []}})
            elif method == "session/load":
                sid = params.get("sessionId", "")
                replay_path = os.environ.get("FAKE_AGY_REPLAY_JSON", "")
                replays = {}
                if replay_path and Path(replay_path).is_file():
                    replays = json.loads(Path(replay_path).read_text(encoding="utf-8"))
                if sid in replays:
                    for item in replays[sid]:
                        upd_kind = "user_message_chunk" if item.get("role") == "user" else "agent_message_chunk"
                        emit({
                            "jsonrpc": "2.0",
                            "method": "session/update",
                            "params": {
                                "sessionId": sid,
                                "update": {"sessionUpdate": upd_kind, "content": {"type": "text", "text": item.get("text", "")}},
                            },
                        })
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": sid, "configOptions": []}})
                elif not sid.startswith(f"sid-{app_dir}-"):
                    emit({"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": "Session not found"}})
                else:
                    emit({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": sid, "configOptions": []}})
            elif method == "session/list":
                emit({
                    "jsonrpc": "2.0",
                    "id": mid,
                    "result": {"sessions": [{"sessionId": f"saved-{app_dir}-1", "cwd": params.get("cwd", "/tmp"), "title": f"{app_dir} saved"}]},
                })
            elif method == "session/set_config_option":
                emit({"jsonrpc": "2.0", "id": mid, "result": {"configOptions": []}})
            elif method == "session/prompt":
                sid = params.get("sessionId", "")
                blocks = params.get("prompt") or []
                prompt_text = " ".join(b.get("text", "") for b in blocks if b.get("type") == "text")
                plog = os.environ.get("FAKE_AGY_PROMPT_LOG", "")
                if plog:
                    with open(plog, "a", encoding="utf-8") as pfh:
                        pfh.write(json.dumps({"app_dir": app_dir, "sid": sid, "prompt": prompt_text}) + "\\n")
                if os.environ.get("FAKE_AGY_ECHO_USER", "") == "1" and prompt_text:
                    emit({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {"sessionId": sid, "update": {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": prompt_text}}},
                    })
                emit({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": f"reply from {app_dir} pid={pid}"}}},
                })
                emit({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn"}})
            elif mid is not None:
                emit({"jsonrpc": "2.0", "id": mid, "result": {}})
        sys.exit(0)

    sys.stderr.write(f"Unsupported args: {argv}\\n")
    sys.exit(2)
    """
)


def _write_fake_agy(tmp_path: Path) -> Path:
    bin_path = tmp_path / "fake-agy"
    bin_path.write_text(FAKE_AGY_BIN_SCRIPT, encoding="utf-8")
    os.chmod(bin_path, 0o755)
    return bin_path


def _make_cfg(
    tmp_path: Path,
    *,
    agy_bin: str = "agy",
    demo: bool = False,
    with_accounts: bool = True,
    repo_dir: Path | None = None,
) -> BoardConfig:
    accounts = (
        {
            "primary": AgyAccountConfig(id="primary", label="Primary", app_data_dir="antigravity-cli"),
            "secondary": AgyAccountConfig(id="secondary", label="Secondary", app_data_dir="antigravity-secondary"),
        }
        if with_accounts
        else {}
    )
    targets = {"workspace:agy": repo_dir} if repo_dir is not None else {}
    return BoardConfig(
        demo=demo,
        state_dir=tmp_path / "state",
        credential_file=tmp_path / "board-token",
        web_webauthn_file=tmp_path / "webauthn.json",
        web_rp_id="localhost",
        web_origin="http://127.0.0.1:8787",
        agy_enabled=True,
        agy_bin=agy_bin,
        agy_sessions_file=tmp_path / "agy-sessions.json",
        agy_control_socket=tmp_path / "agy-acp.sock",
        agy_default_account="primary" if with_accounts else "",
        agy_accounts=accounts,
        agy_targets=targets,
    )


def test_config_parses_agy_accounts_and_rejects_traversal(tmp_path: Path) -> None:
    state_dir = tmp_path / "custom-state"
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(
        f"""
[rex]
state_dir = "{state_dir}"

[agy]
default_account = "secondary"

[agy.accounts.primary]
label = "Primary"

[agy.accounts.secondary]
label = "Secondary"
app_data_dir = "antigravity-secondary"
""",
        encoding="utf-8",
    )
    cfg = load_config(cfg_path)
    assert cfg.agy_default_account == "secondary"
    assert cfg.agy_account_state_file == state_dir / "agy-account.json"
    assert list(cfg.agy_accounts.keys()) == ["primary", "secondary"]
    assert cfg.agy_accounts["primary"].app_data_dir == "antigravity-cli"
    assert cfg.agy_accounts["secondary"].label == "Secondary"
    assert cfg.agy_accounts["secondary"].app_data_dir == "antigravity-secondary"
    assert read_active_account_id(cfg) == "secondary"

    # Reject path traversal and unsafe app_data_dir values
    for bad in ("../evil", "..", ".", "a/b", "a\\b", "/etc/passwd", "", "foo..bar", "has space"):
        with pytest.raises(ValueError, match="app_data_dir"):
            validate_agy_app_data_dir(bad)

        bad_cfg = tmp_path / "bad.toml"
        bad_cfg.write_text(
            f'[agy.accounts.secondary]\nlabel = "Secondary"\napp_data_dir = {json.dumps(bad)}\n',
            encoding="utf-8",
        )
        with pytest.raises(ValueError, match="app_data_dir"):
            load_config(bad_cfg)

    # Reject unknown default_account when accounts are configured
    unknown_default = tmp_path / "unknown_default.toml"
    unknown_default.write_text(
        '[agy]\ndefault_account = "missing"\n[agy.accounts.primary]\nlabel = "Primary"\n',
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="default_account"):
        load_config(unknown_default)


def test_agy_acp_command_backward_compat_and_switch_account_recycles_workers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_agy = _write_fake_agy(tmp_path)
    log_file = tmp_path / "agy-invocations.jsonl"
    monkeypatch.setenv("FAKE_AGY_LOG", str(log_file))

    repo_dir = tmp_path / "workspace"
    repo_dir.mkdir()

    # 1. Unconfigured accounts: zero --app-data-dir flag passed (100% backward compatible)
    unconf = _make_cfg(tmp_path / "unconf", agy_bin=str(fake_agy), with_accounts=False, repo_dir=repo_dir)
    mgr_plain = AgyAcpManager(unconf, enable_control_socket=False)
    cmd_plain = mgr_plain._build_acp_command()
    assert "--app-data-dir" not in cmd_plain
    assert mgr_plain.list_accounts() == {"ok": True, "active_account": "", "accounts": []}

    # 2. Configured accounts: passes --app-data-dir, recycles process & clears stale session IDs on switch
    cfg = _make_cfg(tmp_path / "conf", agy_bin=str(fake_agy), with_accounts=True, repo_dir=repo_dir)

    async def _run() -> None:
        mgr = AgyAcpManager(cfg, enable_control_socket=False)
        await mgr.start()
        try:
            assert ["--app-data-dir", "antigravity-cli"] == [
                mgr._build_acp_command()[mgr._build_acp_command().index("--app-data-dir")],
                mgr._build_acp_command()[mgr._build_acp_command().index("--app-data-dir") + 1],
            ]

            sub_target = mgr.subscribe("workspace:agy")
            sub_global = mgr.subscribe_session_events()

            snap1 = await mgr.get_session("workspace:agy", wait_for_load=True)
            sid1 = snap1["session_id"]
            assert sid1.startswith("sid-antigravity-cli-")
            pid1 = mgr._proc.pid if mgr._proc else None
            assert pid1 is not None

            # Switch to secondary
            res = await mgr.switch_account("secondary")
            assert res["ok"] is True
            assert res["switched"] is True
            assert res["active_account"] == "secondary"
            assert cfg.agy_account_state_file.is_file()
            assert stat.S_IMODE(cfg.agy_account_state_file.stat().st_mode) == 0o600
            persisted = json.loads(cfg.agy_account_state_file.read_text(encoding="utf-8"))
            assert persisted["active_account"] == "secondary"

            # Command updated to new --app-data-dir and subprocess recycled with new PID
            cmd2 = mgr._build_acp_command()
            idx = cmd2.index("--app-data-dir")
            assert cmd2[idx + 1] == "antigravity-secondary"
            pid2 = mgr._proc.pid if mgr._proc else None
            assert pid2 is not None and pid2 != pid1

            # Wait for subscribed target background load on the new account
            for _ in range(60):
                cur = await mgr.get_session("workspace:agy", ensure_loaded=False)
                if cur["loaded"] and cur["session_id"].startswith("sid-antigravity-secondary-"):
                    break
                await asyncio.sleep(0.05)
            assert cur["session_id"] != sid1
            assert cur["session_id"].startswith("sid-antigravity-secondary-")

            # SSE target subscriber received snapshot & global subscriber received account_switched
            target_events: list[tuple[str, dict[str, Any]]] = []
            while not sub_target.empty():
                target_events.append(sub_target.get_nowait())  # type: ignore[arg-type]
            assert any(ev == "snapshot" and pl.get("session_id") != sid1 for ev, pl in target_events)

            global_events: list[dict[str, Any]] = []
            while not sub_global.empty():
                item = sub_global.get_nowait()
                if item:
                    global_events.append(item)
            assert any(ev.get("kind") == "account_switched" and ev.get("account_id") == "secondary" for ev in global_events)

            # Saved conversations list queries the new --app-data-dir process
            saved = await mgr.list_saved_conversations("workspace:agy")
            assert saved and saved[0]["sessionId"] == "saved-antigravity-secondary-1"

            # Unknown account raises ValueError
            with pytest.raises(ValueError, match="Unknown Antigravity account"):
                await mgr.switch_account("nonexistent")
        finally:
            await mgr.stop()

        # New manager restart picks up persisted active account from agy-account.json
        mgr_restarted = AgyAcpManager(cfg, enable_control_socket=False)
        assert mgr_restarted.active_account_id == "secondary"
        assert resolve_active_account(cfg).app_data_dir == "antigravity-secondary"  # type: ignore[union-attr]

    asyncio.run(_run())


def test_acp_daemon_and_remote_client_account_switching(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    fake_agy = _write_fake_agy(tmp_path)
    monkeypatch.setenv("FAKE_AGY_LOG", str(tmp_path / "daemon-agy.jsonl"))
    repo_dir = tmp_path / "workspace"
    repo_dir.mkdir()

    with tempfile.TemporaryDirectory(prefix="amaryl-acct-daemon-", dir="/tmp") as sock_dir:
        sock = Path(sock_dir) / "agy-acp.sock"
        cfg = _make_cfg(tmp_path, agy_bin=str(fake_agy), with_accounts=True, repo_dir=repo_dir)
        cfg.agy_mode = "daemon"
        cfg.agy_control_socket = sock

        app = create_acp_app(cfg)
        server = _make_acp_uvicorn_server(app, log_level="error", timeout_graceful_shutdown=3)
        import socket as pysock

        listener = pysock.socket(pysock.AF_UNIX, pysock.SOCK_STREAM)
        old_umask = os.umask(0o177)
        try:
            listener.bind(str(sock))
        finally:
            os.umask(old_umask)
        os.chmod(sock, 0o600)
        listener.listen()

        thread = threading.Thread(target=lambda: asyncio.run(server.serve(sockets=[listener])), daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 8.0
            while time.monotonic() < deadline and not sock.exists():
                time.sleep(0.05)

            async def _exercise() -> None:
                client = RemoteAgyAcpClient(cfg, socket_path=sock, sync_interval=1.0)
                await client.start()
                try:
                    acct_list = await client.refresh_accounts()
                    assert acct_list["active_account"] == "primary"
                    assert [a["id"] for a in acct_list["accounts"]] == ["primary", "secondary"]

                    switched = await client.switch_account("secondary")
                    assert switched["active_account"] == "secondary"
                    assert client.active_account_id == "secondary"

                    # Send a turn on secondary, switch back to primary -> carry_over attaches and clears via RemoteAgyAcpClient
                    await client.send_prompt("workspace:agy", "Remote client carry-over turn", source="web")
                    for _ in range(50):
                        cur = await client.get_session("workspace:agy", ensure_loaded=False)
                        if cur["state"] == "idle" and len(cur["messages"]) >= 2:
                            break
                        await asyncio.sleep(0.04)
                    switched_back = await client.switch_account("primary", carry_over=True)
                    assert switched_back["active_account"] == "primary"
                    assert "workspace:agy" in switched_back["carried_over_targets"]

                    snap_after = await client.get_session("workspace:agy", wait_for_load=True)
                    assert snap_after["carry_over"] is not None
                    assert snap_after["carry_over"]["from_account"] == "secondary"
                    cleared = await client.clear_carryover("workspace:agy")
                    assert cleared["cleared"] is True
                    assert cleared["carry_over"] is None

                    # Invalid account propagates ValueError (HTTP 400)
                    with pytest.raises(ValueError, match="Unknown Antigravity account"):
                        await client.switch_account("bogus")
                finally:
                    await client.stop()

            asyncio.run(_exercise())
        finally:
            app.state.agy_manager.notify_shutdown()
            server.should_exit = True
            thread.join(timeout=8.0)
            listener.close()


def test_usage_multi_account_ephemeral_home_polling_and_never_reads_tokens(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_home = tmp_path / "home"
    (fake_home / ".gemini" / "antigravity-cli").mkdir(parents=True)
    (fake_home / ".gemini" / "antigravity-secondary").mkdir(parents=True)
    (fake_home / ".config").mkdir(parents=True)
    # Place an unreadable 0000 decoy token file to guarantee Python never opens or reads token files
    decoy_token = fake_home / ".gemini" / "antigravity-secondary" / "antigravity-oauth-token"
    decoy_token.write_text("do-not-touch", encoding="utf-8")
    os.chmod(decoy_token, 0o000)

    monkeypatch.setenv("HOME", str(fake_home))
    fake_agy = _write_fake_agy(tmp_path)
    inv_log = tmp_path / "usage-calls.jsonl"
    monkeypatch.setenv("FAKE_AGY_LOG", str(inv_log))

    cfg = _make_cfg(tmp_path, agy_bin=str(fake_agy), with_accounts=True)
    cfg.agy_accounts["unauth"] = AgyAccountConfig(id="unauth", label="Unauth", app_data_dir="antigravity-unauth")
    (fake_home / ".gemini" / "antigravity-unauth").mkdir(parents=True)

    # Direct poll for secondary uses ephemeral 0700 HOME and cleans it up immediately
    before_tmp = set(Path(tempfile.gettempdir()).glob("amaryl-agy-usage-*"))
    sec_parsed = poll_agy_usage_for_dir(str(fake_agy), app_data_dir="antigravity-secondary")
    after_tmp = set(Path(tempfile.gettempdir()).glob("amaryl-agy-usage-*"))
    assert before_tmp == after_tmp  # ephemeral HOME removed immediately
    assert sec_parsed["available"] is True
    assert sec_parsed["groups"][0]["windows"][1]["left_pct"] == 86

    calls = [json.loads(line) for line in inv_log.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert calls[-1]["home"] != str(fake_home)

    # UsageTracker returns active primary quota in usage.agy + all configured accounts in accounts[]
    tracker = UsageTracker(cfg)
    snap1 = tracker.snapshot(force=True)
    assert snap1["agy"]["active_account"] == "primary"
    assert snap1["agy"]["groups"][0]["windows"][1]["left_pct"] == 12
    by_id = {a["id"]: a for a in snap1["agy"]["accounts"]}
    assert by_id["primary"]["signed_in"] is True
    assert by_id["primary"]["gemini_weekly_pct"] == 12
    assert by_id["secondary"]["signed_in"] is True
    assert by_id["secondary"]["gemini_weekly_pct"] == 86
    assert by_id["secondary"]["claude_weekly_pct"] == 92
    assert by_id["unauth"]["signed_in"] is False

    # Switch persisted state to secondary and invalidate cache -> main usage.agy reflects secondary
    write_active_account_state(cfg, "secondary")
    tracker.invalidate_agy()
    snap2 = tracker.snapshot(force=False)
    assert snap2["agy"]["active_account"] == "secondary"
    assert snap2["agy"]["groups"][0]["windows"][1]["left_pct"] == 86

    # Restore perms so pytest tmp cleanup succeeds cleanly
    os.chmod(decoy_token, 0o600)


def test_web_api_agy_accounts_and_webauthn_guard(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    fake_home = tmp_path / "home"
    (fake_home / ".gemini" / "antigravity-cli").mkdir(parents=True)
    (fake_home / ".gemini" / "antigravity-secondary").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(fake_home))

    fake_agy = _write_fake_agy(tmp_path)
    repo_dir = tmp_path / "workspace"
    repo_dir.mkdir()

    # 1. Fail-closed WebAuthn check when enrolled/non-demo
    with tempfile.TemporaryDirectory(prefix="amaryl-sec-", dir="/tmp") as sock_dir:
        secure_cfg = _make_cfg(tmp_path / "sec", agy_bin=str(fake_agy), demo=False, with_accounts=True, repo_dir=repo_dir)
        secure_cfg.web_allowed_node_keys = ["nodekey:founder"]
        secure_cfg.agy_mode = "embedded"
        secure_cfg.agy_control_socket = Path(sock_dir) / "agy-acp.sock"
        secure_app = create_app(
            secure_cfg,
            unsafe_demo_auth=False,
            whois_fn=lambda _ip: {"Node": {"Key": "nodekey:founder"}, "UserProfile": {"LoginName": "founder"}},
            start_poller=False,
        )
        with TestClient(secure_app) as sc:
            hdrs = {"x-forwarded-for": "198.51.100.10"}
            # Missing / invalid challenge_id rejected with 403
            r_no_ch = sc.post("/api/agy/account", headers=hdrs, json={"account_id": "secondary", "challenge_id": ""})
            assert r_no_ch.status_code == 403

    # 2. Demo-auth challenge-bound switch + cache invalidation + /api/usage reflection
    cfg = _make_cfg(tmp_path / "live", agy_bin=str(fake_agy), demo=True, with_accounts=True, repo_dir=repo_dir)
    cfg.agy_mode = "embedded"
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        r_get = client.get("/api/agy/accounts")
        assert r_get.status_code == 200
        d_get = r_get.json()
        assert d_get["active_account"] == "primary"
        assert [a["id"] for a in d_get["accounts"]] == ["primary", "secondary"]
        assert d_get["accounts"][0]["gemini_weekly_pct"] == 8
        assert d_get["accounts"][1]["gemini_weekly_pct"] == 86

        # Challenge bound to primary, tampered body sends secondary -> 403 and burns challenge
        bad_digest = payload_sha256({"account_id": "primary"})
        bad_ch = client.post(
            "/api/auth/challenge",
            json={"action": "agy_account", "issue_id": "", "payload_sha256": bad_digest},
        )
        assert bad_ch.status_code == 200
        tampered = client.post(
            "/api/agy/account",
            json={"account_id": "secondary", "challenge_id": bad_ch.json()["challenge_id"]},
        )
        assert tampered.status_code == 403

        # Valid challenge switches cleanly and updates /api/usage + /api/agy/accounts
        digest = payload_sha256({"account_id": "secondary"})
        ch = client.post(
            "/api/auth/challenge",
            json={"action": "agy_account", "issue_id": "", "payload_sha256": digest},
        )
        assert ch.status_code == 200
        switched = client.post(
            "/api/agy/account",
            json={"account_id": "secondary", "challenge_id": ch.json()["challenge_id"]},
        )
        assert switched.status_code == 200
        s_json = switched.json()
        assert s_json["ok"] is True
        assert s_json["active_account"] == "secondary"

        usage_after = client.get("/api/usage").json()
        assert usage_after["agy"]["active_account"] == "secondary"
        assert usage_after["agy"]["groups"][0]["windows"][1]["left_pct"] == 86

        # Unknown account ID with valid challenge -> 400
        bad_acct_digest = payload_sha256({"account_id": "unknown"})
        bad_acct_ch = client.post(
            "/api/auth/challenge",
            json={"action": "agy_account", "issue_id": "", "payload_sha256": bad_acct_digest},
        ).json()["challenge_id"]
        r_unknown = client.post(
            "/api/agy/account",
            json={"account_id": "unknown", "challenge_id": bad_acct_ch},
        )
        assert r_unknown.status_code == 400


def test_cli_acp_account_status_use_and_login(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    fake_agy = _write_fake_agy(tmp_path)
    inv_log = tmp_path / "cli-agy.jsonl"
    monkeypatch.setenv("FAKE_AGY_LOG", str(inv_log))

    state_dir = tmp_path / "state"
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(
        f"""
[rex]
state_dir = "{state_dir}"

[agy]
bin = "{fake_agy}"
control_socket = "{tmp_path / 'agy-acp.sock'}"
default_account = "primary"

[agy.accounts.primary]
label = "Primary"
app_data_dir = "antigravity-cli"

[agy.accounts.secondary]
label = "Secondary"
app_data_dir = "antigravity-secondary"
""",
        encoding="utf-8",
    )

    # 1. status --json
    rc_status = cli_main(["acp", "account", "status", "--config", str(cfg_path), "--json"])
    assert rc_status == 0
    out_status = json.loads(capsys.readouterr().out)
    assert out_status["active_account"] == "primary"
    assert [a["id"] for a in out_status["accounts"]] == ["primary", "secondary"]

    # 2. use secondary (offline state file persistence)
    rc_use = cli_main(["acp", "account", "use", "secondary", "--config", str(cfg_path), "--json"])
    assert rc_use == 0
    out_use = json.loads(capsys.readouterr().out)
    assert out_use["active_account"] == "secondary"
    assert json.loads((state_dir / "agy-account.json").read_text(encoding="utf-8"))["active_account"] == "secondary"

    # 3. login secondary invokes unmodified `agy acp --app-data-dir antigravity-secondary --login`
    rc_login = cli_main(["acp", "account", "login", "secondary", "--config", str(cfg_path)])
    assert rc_login == 0
    calls = [json.loads(line) for line in inv_log.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert calls[-1]["argv"] == ["acp", "--app-data-dir", "antigravity-secondary", "--login"]

    # 4. Unknown account exits 1
    rc_bad = cli_main(["acp", "account", "use", "missing", "--config", str(cfg_path)])
    assert rc_bad == 1
    capsys.readouterr()


def test_carryover_secret_scrubbing_and_budgeted_truncation() -> None:
    tok_ghp = "ghp_" + "AbCdEf1234567890abcd12"
    tok_pat = "github_pat_" + "1234567890abcdef123456"
    tok_sk = "sk-" + "TestSecretKey1234567890abcd"
    tok_bearer = "Bearer " + "eyJhbGciOiJIUzI1NiJ9.payload.sig"

    scrubbed = scrub_carryover_secrets(
        f"Authorization: {tok_bearer}\nGH={tok_ghp}\nPAT={tok_pat}\nOPENAI={tok_sk}\nKeep Bearer of news"
    )
    assert tok_ghp not in scrubbed
    assert tok_pat not in scrubbed
    assert tok_sk not in scrubbed
    assert "eyJhbGciOiJIUzI1NiJ9" not in scrubbed
    assert "Bearer of news" in scrubbed

    # 16 turns with empty/tool-only noise -> keeps last 12 non-empty, preserves Bead/PR/paths, <= 12,000 chars
    raw_msgs: list[dict[str, Any]] = [
        {"role": "assistant", "text": "   ", "tools": [{"id": "t1"}]},
    ]
    for i in range(16):
        role = "user" if i % 2 == 0 else "assistant"
        filler = "log output line\n" * 160
        raw_msgs.append({
            "role": role,
            "text": (
                f"Turn {i} request start.\n"
                f"{filler}"
                f"Updated amaryl/agy_acp.py for bd-12ab.{i} and PR #31.\n"
                f"Token leak {tok_ghp} should disappear.\n"
                f"Conclusion {i}: verified clean."
            ),
        })

    entry = build_carryover_entry(
        from_account="primary",
        from_label="Primary",
        to_account="secondary",
        from_session_id="sid-pri-1",
        from_title="Long thread",
        raw_messages=raw_msgs,
    )
    assert entry is not None
    assert entry["turn_count"] == MAX_CARRYOVER_MESSAGES
    assert len(entry["messages"]) == MAX_CARRYOVER_MESSAGES
    assert "Turn 4 request start." in entry["messages"][0]["text"]
    assert "Turn 15 request start." in entry["messages"][-1]["text"]
    assert tok_ghp not in entry["handoff_prompt"]
    assert len(entry["handoff_prompt"]) <= MAX_CARRYOVER_PROMPT_CHARS
    assert "amaryl/agy_acp.py" in entry["handoff_prompt"]
    assert "bd-12ab.15" in entry["handoff_prompt"]
    assert "PR #31" in entry["handoff_prompt"]
    assert "Conclusion 15: verified clean." in entry["handoff_prompt"]


def test_account_switch_carryover_lifecycle_lazy_inject_and_chained_switches(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_agy = _write_fake_agy(tmp_path)
    prompt_log = tmp_path / "prompts.jsonl"
    replay_file = tmp_path / "replays.json"
    monkeypatch.setenv("FAKE_AGY_PROMPT_LOG", str(prompt_log))
    monkeypatch.setenv("FAKE_AGY_ECHO_USER", "1")
    monkeypatch.setenv("FAKE_AGY_REPLAY_JSON", str(replay_file))

    repo_active = tmp_path / "repo-active"
    repo_idle = tmp_path / "repo-idle"
    repo_unhydrated = tmp_path / "repo-unhydrated"
    for p in (repo_active, repo_idle, repo_unhydrated):
        p.mkdir()

    cfg = _make_cfg(tmp_path, agy_bin=str(fake_agy), with_accounts=True)
    cfg.agy_accounts["tertiary"] = AgyAccountConfig(
        id="tertiary", label="Tertiary", app_data_dir="antigravity-tertiary"
    )
    cfg.agy_targets = {
        "active:agy": repo_active,
        "idle:agy": repo_idle,
        "unhydrated:agy": repo_unhydrated,
    }
    # Pre-seed persisted session_id for unhydrated:agy to verify pre-switch hydration
    replay_file.write_text(
        json.dumps({
            "sid-antigravity-cli-preloaded": [
                {"role": "user", "text": "Unhydrated prior ask"},
                {"role": "assistant", "text": "Unhydrated prior answer"},
            ]
        }),
        encoding="utf-8",
    )
    (cfg.resolved_agy_sessions_file).write_text(
        json.dumps({
            "version": 1,
            "account_id": "primary",
            "sessions": [
                {
                    "target_name": "unhydrated:agy",
                    "cwd": str(repo_unhydrated),
                    "session_id": "sid-antigravity-cli-preloaded",
                    "title": "Saved unhydrated",
                }
            ],
        }),
        encoding="utf-8",
    )

    tok_sk = "sk-" + "SecretShouldBeScrubbed12345"

    async def _run() -> None:
        mgr = AgyAcpManager(cfg, enable_control_socket=False)
        await mgr.start()
        try:
            # Populate active:agy with one real turn on primary (idle:agy stays 0 turns; unhydrated:agy not opened yet)
            await mgr.send_prompt("active:agy", f"Check bd-99 with key {tok_sk}", source="web")
            for _ in range(50):
                s = await mgr.get_session("active:agy", ensure_loaded=False)
                if s["state"] == "idle" and len(s["messages"]) >= 2:
                    break
                await asyncio.sleep(0.04)

            prompts_before_switch = len(prompt_log.read_text(encoding="utf-8").splitlines())

            # 1. Switch primary -> secondary (default carry_over=True)
            sw1 = await mgr.switch_account("secondary")
            assert sw1["switched"] is True
            assert sw1["carry_over"] is True
            assert set(sw1["carried_over_targets"]) == {"active:agy", "unhydrated:agy"}

            # Zero LLM turns dispatched during switch!
            prompts_after_switch = len(prompt_log.read_text(encoding="utf-8").splitlines())
            assert prompts_after_switch == prompts_before_switch

            # Verify agy-carryover.json persisted with 0600 perms and secret scrubbed
            co_file = cfg.agy_carryover_file
            assert co_file.is_file()
            assert stat.S_IMODE(co_file.stat().st_mode) == 0o600
            stored = read_carryover_store(cfg)
            assert set(stored.keys()) == {"active:agy", "unhydrated:agy"}
            assert stored["active:agy"]["from_account"] == "primary"
            assert stored["active:agy"]["from_label"] == "Primary"
            assert stored["active:agy"]["to_account"] == "secondary"
            assert tok_sk not in stored["active:agy"]["handoff_prompt"]
            assert "bd-99" in stored["active:agy"]["handoff_prompt"]
            assert stored["unhydrated:agy"]["turn_count"] == 2

            # Snapshots and /messages expose carry_over metadata for active & unhydrated, None for idle
            snap_sec = await mgr.get_session("active:agy", wait_for_load=True)
            assert snap_sec["messages"] == []
            assert snap_sec["carry_over"] is not None
            assert snap_sec["carry_over"]["from_label"] == "Primary"
            assert snap_sec["carry_over"]["to_label"] == "Secondary"
            assert len(snap_sec["carry_over"]["preview_messages"]) == 2
            page_sec = await mgr.get_messages("active:agy")
            assert page_sec["carry_over"]["from_account"] == "primary"
            snap_idle = await mgr.get_session("idle:agy", wait_for_load=True)
            assert snap_idle["carry_over"] is None

            # 2. Chained switch: secondary -> tertiary -> primary with 0 new turns on unhydrated:agy
            sw2 = await mgr.switch_account("tertiary")
            assert sw2["switched"] is True
            stored_after_t = read_carryover_store(cfg)
            assert stored_after_t["unhydrated:agy"]["from_account"] == "primary"
            assert stored_after_t["unhydrated:agy"]["to_account"] == "tertiary"

            # Switching back to primary when carry-over is active starts a FRESH session (not old stale session_id!)
            sw3 = await mgr.switch_account("primary")
            assert sw3["switched"] is True
            snap_back = await mgr.get_session("unhydrated:agy", wait_for_load=True)
            assert snap_back["session_id"] != "sid-antigravity-cli-preloaded"
            assert snap_back["messages"] == []
            assert snap_back["carry_over"]["from_label"] == "Primary"
            assert snap_back["carry_over"]["to_account"] == "primary"

            # 3. First prompt on active:agy injects carry-over ONCE, keeps visible user bubble clean & dedupes echo
            res_first = await mgr.send_prompt("active:agy", "What is next?", source="web")
            assert res_first["message"]["text"] == "What is next?"
            assert res_first["message"]["carried_over_from"] == "Primary"
            assert res_first["message"]["carried_over_turns"] == 2
            for _ in range(50):
                cur = await mgr.get_session("active:agy", ensure_loaded=False)
                if cur["state"] == "idle" and len(cur["messages"]) >= 2:
                    break
                await asyncio.sleep(0.04)

            assert cur["carry_over"] is not None
            assert cur["carry_over"]["consumed"] is True
            assert cur["carry_over"]["to_session_id"] == cur["session_id"]
            assert len(cur["carry_over"]["preview_messages"]) == 2
            page_after = await mgr.get_messages("active:agy")
            assert page_after["carry_over"] is not None
            assert page_after["carry_over"]["consumed"] is True
            assert page_after["carry_over"]["to_session_id"] == cur["session_id"]
            user_msgs = [m for m in cur["messages"] if m["role"] == "user"]
            assert len(user_msgs) == 1  # echoed user_message_chunk deduplicated!
            assert user_msgs[0]["text"] == "What is next?"
            assert "[Account Switch Context Carry-Over]" not in user_msgs[0]["text"]

            logged_prompts = [json.loads(line) for line in prompt_log.read_text(encoding="utf-8").splitlines() if line.strip()]
            first_acp_prompt = logged_prompts[-1]["prompt"]
            assert "[Account Switch Context Carry-Over]" in first_acp_prompt
            assert "Check bd-99" in first_acp_prompt
            assert "What is next?" in first_acp_prompt
            assert tok_sk not in first_acp_prompt
            stored_after_first = read_carryover_store(cfg)
            assert "active:agy" in stored_after_first
            assert stored_after_first["active:agy"]["consumed"] is True
            assert stored_after_first["active:agy"]["to_session_id"] == cur["session_id"]

            # 4. Second prompt does NOT re-inject carry-over, while visual preview remains visible
            res_second = await mgr.send_prompt("active:agy", "Follow-up question", source="web")
            assert "carried_over_from" not in res_second["message"]
            for _ in range(50):
                cur2 = await mgr.get_session("active:agy", ensure_loaded=False)
                if cur2["state"] == "idle" and len(cur2["messages"]) >= 4:
                    break
                await asyncio.sleep(0.04)
            assert cur2["carry_over"] is not None
            assert cur2["carry_over"]["consumed"] is True
            assert cur2["carry_over"]["to_session_id"] == cur2["session_id"]
            logged_prompts_2 = [json.loads(line) for line in prompt_log.read_text(encoding="utf-8").splitlines() if line.strip()]
            assert "[Account Switch Context Carry-Over]" not in logged_prompts_2[-1]["prompt"]
            assert logged_prompts_2[-1]["prompt"] == "Follow-up question"

            # 4b. Starting a fresh thread ('new') clears consumed carry-over
            fresh = await mgr.switch_conversation("active:agy", "new")
            assert fresh["carry_over"] is None
            assert "active:agy" not in read_carryover_store(cfg)

            # 5. carry_over=False clears pending carry-overs
            sw_no_co = await mgr.switch_account("secondary", carry_over=False)
            assert sw_no_co["carry_over"] is False
            assert sw_no_co["carried_over_targets"] == []
            assert read_carryover_store(cfg) == {}
        finally:
            await mgr.stop()

    asyncio.run(_run())


def test_web_api_carryover_preview_clear_webauthn_and_switch_flag(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_home = tmp_path / "home"
    (fake_home / ".gemini" / "antigravity-cli").mkdir(parents=True)
    (fake_home / ".gemini" / "antigravity-secondary").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(fake_home))

    fake_agy = _write_fake_agy(tmp_path)
    repo_dir = tmp_path / "workspace"
    repo_dir.mkdir()

    # 1. Fail-closed WebAuthn check on DELETE /api/agy/sessions/{target}/carryover
    with tempfile.TemporaryDirectory(prefix="amaryl-co-sec-", dir="/tmp") as sock_dir:
        secure_cfg = _make_cfg(tmp_path / "sec", agy_bin=str(fake_agy), demo=False, with_accounts=True, repo_dir=repo_dir)
        secure_cfg.web_allowed_node_keys = ["nodekey:founder"]
        secure_cfg.agy_mode = "embedded"
        secure_cfg.agy_control_socket = Path(sock_dir) / "agy-acp.sock"
        secure_app = create_app(
            secure_cfg,
            unsafe_demo_auth=False,
            whois_fn=lambda _ip: {"Node": {"Key": "nodekey:founder"}, "UserProfile": {"LoginName": "founder"}},
            start_poller=False,
        )
        with TestClient(secure_app) as sc:
            r_del = sc.request(
                "DELETE",
                "/api/agy/sessions/workspace:agy/carryover",
                headers={"x-forwarded-for": "198.51.100.10"},
                json={"challenge_id": ""},
            )
            assert r_del.status_code == 403

    # 2. Demo mode switch carries over 2 demo turns, shows preview, supports DELETE clear and carry_over=False
    cfg = _make_cfg(tmp_path / "demo", agy_bin=str(fake_agy), demo=True, with_accounts=True, repo_dir=repo_dir)
    cfg.agy_mode = "embedded"
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        ch_sw = client.post(
            "/api/auth/challenge",
            json={"action": "agy_account", "issue_id": "", "payload_sha256": payload_sha256({"account_id": "secondary"})},
        ).json()["challenge_id"]
        res_sw = client.post(
            "/api/agy/account",
            json={"account_id": "secondary", "carry_over": True, "challenge_id": ch_sw},
        )
        assert res_sw.status_code == 200
        assert "session-a:agy" in res_sw.json()["carried_over_targets"]

        snap = client.get("/api/agy/sessions/session-a:agy").json()
        assert snap["messages"] == []
        assert snap["carry_over"]["from_label"] == "Primary"
        assert snap["carry_over"]["turn_count"] == 2
        assert len(snap["carry_over"]["preview_messages"]) == 2

        msgs_page = client.get("/api/agy/sessions/session-a:agy/messages").json()
        assert msgs_page["carry_over"]["from_account"] == "primary"

        # Tampered challenge target on DELETE -> 403
        bad_del_ch = client.post(
            "/api/auth/challenge",
            json={"action": "agy_carryover_clear", "issue_id": "other:agy", "payload_sha256": payload_sha256({"target": "other:agy"})},
        ).json()["challenge_id"]
        r_bad_del = client.request(
            "DELETE",
            "/api/agy/sessions/session-a:agy/carryover",
            json={"challenge_id": bad_del_ch},
        )
        assert r_bad_del.status_code == 403

        # Valid challenge clears carry_over
        del_ch = client.post(
            "/api/auth/challenge",
            json={"action": "agy_carryover_clear", "issue_id": "session-a:agy", "payload_sha256": payload_sha256({"target": "session-a:agy"})},
        ).json()["challenge_id"]
        r_ok_del = client.request(
            "DELETE",
            "/api/agy/sessions/session-a:agy/carryover",
            json={"challenge_id": del_ch},
        )
        assert r_ok_del.status_code == 200
        assert r_ok_del.json()["cleared"] is True
        assert r_ok_del.json()["carry_over"] is None


def test_cli_acp_account_carryover_and_no_carry_over_flag(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    fake_home = tmp_path / "home"
    (fake_home / ".gemini" / "antigravity-cli").mkdir(parents=True)
    (fake_home / ".gemini" / "antigravity-secondary").mkdir(parents=True)
    # Unreadable 0000 decoy token file ensures CLI carryover never touches OAuth tokens
    decoy_token = fake_home / ".gemini" / "antigravity-cli" / "antigravity-oauth-token"
    decoy_token.write_text("do-not-touch", encoding="utf-8")
    os.chmod(decoy_token, 0o000)
    monkeypatch.setenv("HOME", str(fake_home))

    fake_agy = _write_fake_agy(tmp_path)
    replay_file = tmp_path / "cli-replays.json"
    replay_file.write_text(
        json.dumps({
            "saved-antigravity-cli-1": [
                {"role": "user", "text": "Start PR #31 carryover work"},
                {"role": "assistant", "text": "Implemented PR #31 in amaryl/agy_acp.py."},
            ]
        }),
        encoding="utf-8",
    )
    monkeypatch.setenv("FAKE_AGY_REPLAY_JSON", str(replay_file))

    repo = tmp_path / "workspace"
    repo.mkdir()
    state_dir = tmp_path / "state"
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(
        f"""
[rex]
state_dir = "{state_dir}"

[agy]
bin = "{fake_agy}"
control_socket = "{tmp_path / 'agy-acp.sock'}"
default_account = "secondary"

[agy.accounts.primary]
label = "Primary"
app_data_dir = "antigravity-cli"

[agy.accounts.secondary]
label = "Secondary"
app_data_dir = "antigravity-secondary"

[agy.targets]
"workspace:agy" = "{repo}"
""",
        encoding="utf-8",
    )

    try:
        # Seed carry-over from primary into currently active secondary via unmodified `agy acp --app-data-dir antigravity-cli`
        rc_co = cli_main(["acp", "account", "carryover", "--from", "primary", "--config", str(cfg_path), "--json"])
        assert rc_co == 0
        out_co = json.loads(capsys.readouterr().out)
        assert out_co["ok"] is True
        assert out_co["seeded_targets"] == ["workspace:agy"]

        co_path = state_dir / "agy-carryover.json"
        assert co_path.is_file()
        assert stat.S_IMODE(co_path.stat().st_mode) == 0o600
        co_data = json.loads(co_path.read_text(encoding="utf-8"))
        assert co_data["workspace:agy"]["from_account"] == "primary"
        assert co_data["workspace:agy"]["to_account"] == "secondary"
        assert "Start PR #31 carryover work" in co_data["workspace:agy"]["handoff_prompt"]

        # Switching with --no-carry-over clears persisted carry-overs
        rc_use_no = cli_main(["acp", "account", "use", "primary", "--no-carry-over", "--config", str(cfg_path), "--json"])
        assert rc_use_no == 0
        out_no = json.loads(capsys.readouterr().out)
        assert out_no["active_account"] == "primary"
        assert out_no["carry_over"] is False
        assert json.loads(co_path.read_text(encoding="utf-8")) == {}
    finally:
        os.chmod(decoy_token, 0o600)
