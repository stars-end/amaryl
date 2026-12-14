"""Contracts at the native browser and local socket boundaries."""

import asyncio
import base64
import socket
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
import uvicorn
from fastapi import HTTPException

from amaryl import rexapi
from amaryl.config import BoardConfig, PairTargetConfig, load_config
from amaryl.rexapi import _session_route, launch_pair, pair_candidates
from amaryl.web.server import PairLaunchBody, create_app, run_web_server
from amaryl.web.security import payload_sha256


def test_only_the_matching_native_server_gets_a_browser_route(monkeypatch):
    cfg = load_config(demo=True)
    cfg.web_session_web_url = "https://work.example"
    row = {"session_id": "ses_demo", "opencode": {"is_desktop_ssh": True, "server": "desktop-ssh"}}
    key = base64.urlsafe_b64encode(cfg.web_session_web_url.encode()).decode().rstrip("=")
    monkeypatch.setattr(rexapi, "read_native_session", lambda oc, sid: {})
    assert "session_url" not in _session_route(cfg, row)
    monkeypatch.setattr(rexapi, "read_native_session", lambda oc, sid: {"session_title": "Test conversation", "directory": "/example"})
    assert _session_route(cfg, row)["session_url"] == f"https://work.example/server/{key}/session/ses_demo"
    assert "session_url" not in _session_route(cfg, {**row, "opencode": {"server": "other"}})
    assert not _session_route(cfg, {**row, "session_id": "../other"})


def test_configured_loopback_server_gets_browser_route_and_blocks_other_servers(monkeypatch):
    cfg = load_config(demo=True)
    cfg.web_session_web_url = "https://leads.example:8446"
    cfg.web_session_server = "http://127.0.0.1:4096"
    key = base64.urlsafe_b64encode(cfg.web_session_web_url.encode()).decode().rstrip("=")
    lead_row = {
        "session_id": "ses_lead1",
        "opencode": {"is_desktop_ssh": False, "server": "http://127.0.0.1:4096"},
    }
    monkeypatch.setattr(
        rexapi,
        "read_loopback_session",
        lambda srv, sid, _pw: {"session_title": "Lead session", "directory": "/leads/app"}
        if srv == "http://127.0.0.1:4096" and sid == "ses_lead1"
        else {},
    )
    routed = _session_route(cfg, lead_row)
    assert routed["session_url"] == f"https://leads.example:8446/server/{key}/session/ses_lead1"
    assert routed["session_title"] == "Lead session"
    assert "session_url" not in _session_route(
        cfg, {"session_id": "ses_lead1", "opencode": {"is_desktop_ssh": True, "server": "desktop-ssh"}}
    )


def test_server_receives_a_listening_owner_only_socket(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    sock_path = Path("service.sock")  # avoid the platform's absolute Unix path limit
    captured = []

    def check_socket(_server, *, sockets):
        sock, = sockets
        captured.append(Path(sock.getsockname()))
        assert sock.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN)
        assert sock_path.stat().st_mode & 0o777 == 0o600

    monkeypatch.setattr(uvicorn.Server, "run", check_socket)
    # A Unix socket is the Tailscale-allowlist path; the demo auth bypass is
    # loopback-only and refuses to bind one.
    socket_cfg = load_config(demo=True)
    socket_cfg.demo = False
    socket_cfg.web_allowed_node_keys = ["nodekey:socket-test"]
    assert run_web_server(socket_cfg, socket_path=str(sock_path)) == 0
    assert captured == [sock_path]


def test_explicit_private_pair_choices_are_validated(tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    desktop_cli = tmp_path / ".opencode" / "desktop-ssh" / "1.2.3" / "opencode"
    config = tmp_path / "config.toml"
    config.write_text(
        "\n".join(
            [
                "[pair]",
                f'desktop_cli = "{desktop_cli}"',
                'rex_session = "founder"',
                "[pair.targets.desktop]",
                'label = "Desktop pair"',
                'opencode_session_id = "ses_bound"',
                'title = "Bound task"',
                f'repo = "{repo}"',
                'tab = "desktop"',
            ]
        ),
        encoding="utf-8",
    )
    cfg = load_config(config)
    assert cfg.pair_desktop_cli == str(desktop_cli)
    assert cfg.pair_rex_session == "founder"
    assert cfg.pair_targets["desktop"].repo == repo

    bad = config.with_suffix(".bad.toml")
    bad.write_text(config.read_text().replace('"ses_bound"', '"new"'), encoding="utf-8")
    with pytest.raises(ValueError, match="opencode_session_id"):
        load_config(bad)

    missing_cli = config.with_suffix(".missing-cli.toml")
    missing_cli.write_text(
        config.read_text().replace(f'desktop_cli = "{desktop_cli}"\n', ""),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="pair.desktop_cli"):
        load_config(missing_cli)

    legacy_server = config.with_suffix(".server.toml")
    legacy_server.write_text(
        config.read_text().replace("[pair]\n", '[pair]\nserver = "http://127.0.0.1:49374"\n'),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="pair.server"):
        load_config(legacy_server)


def _pair_config(repo: Path, desktop_cli: Path, *, title: str = "Bound task") -> BoardConfig:
    return BoardConfig(
        pair_desktop_cli=str(desktop_cli),
        pair_launcher_cli="pair-launcher",
        pair_rex_session="founder",
        pair_targets={
            "desktop": PairTargetConfig(
                "desktop", "Desktop pair", "ses_bound", title, repo, "desktop"
            )
        },
    )


def test_pair_candidates_require_trusted_helper_metadata(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    desktop_cli = tmp_path / ".opencode" / "desktop-ssh" / "1.2.3" / "opencode"
    calls = []

    def fake_read_native_session(oc, expected_id):
        calls.append((dict(oc), expected_id))
        return {"session_title": "Bound task", "directory": str(repo)}

    monkeypatch.setattr(rexapi, "read_native_session", fake_read_native_session)
    cfg = _pair_config(repo, desktop_cli)
    assert pair_candidates(cfg) == {
        "available": True,
        "targets": [{"key": "desktop", "label": "Desktop pair"}],
    }
    assert calls == [
        (
            {
                "session_id": "ses_bound",
                "server": "desktop-ssh",
                "is_desktop_ssh": True,
                "bin": str(desktop_cli),
            },
            "ses_bound",
        )
    ]

    mismatched = _pair_config(repo, desktop_cli, title="Other task")
    assert pair_candidates(mismatched) == {"available": False, "targets": []}

    monkeypatch.setattr(
        rexapi,
        "read_native_session",
        lambda _oc, _expected_id: {},
    )
    assert pair_candidates(cfg) == {"available": False, "targets": []}


def test_launch_pair_fails_closed_on_mismatch_or_missing_data(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    desktop_cli = tmp_path / ".opencode" / "desktop-ssh" / "1.2.3" / "opencode"
    cfg = _pair_config(repo, desktop_cli)
    monkeypatch.setattr(rexapi, "PAIR_LAUNCH_LOCK_PATH", tmp_path / "pair-launch.lock")

    for identity in (
        {"session_title": "Other task", "directory": str(repo)},
        {},
    ):
        monkeypatch.setattr(
            rexapi,
            "read_native_session",
            lambda _oc, _expected_id, identity=identity: identity,
        )

        def fail_run(*_args, **_kwargs):
            raise AssertionError("unverified pair must not spawn")

        monkeypatch.setattr(rexapi.subprocess, "run", fail_run)
        assert launch_pair(cfg, "desktop") == {
            "ok": False,
            "message": "OpenCode session metadata does not match this pair target.",
        }


def test_launch_pair_uses_configured_launcher_arguments_and_desktop_cli(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    desktop_cli = tmp_path / ".opencode" / "desktop-ssh" / "1.2.3" / "opencode"
    cfg = _pair_config(repo, desktop_cli)
    monkeypatch.setattr(rexapi, "PAIR_LAUNCH_LOCK_PATH", tmp_path / "pair-launch.lock")
    monkeypatch.setattr(
        rexapi,
        "read_native_session",
        lambda _oc, _expected_id: {"session_title": "Bound task", "directory": str(repo)},
    )
    monkeypatch.setattr(rexapi, "_pair_conflict", lambda _cfg, _target: False)
    monkeypatch.setattr(rexapi.shutil, "which", lambda name: "/safe/pair-launcher" if name == "pair-launcher" else None)
    captured = {}

    def fake_run(argv, **kwargs):
        captured["argv"] = argv
        captured["env"] = kwargs["env"]
        captured["timeout"] = kwargs["timeout"]
        return subprocess.CompletedProcess(argv, 0)

    monkeypatch.setattr(rexapi.subprocess, "run", fake_run)
    assert launch_pair(cfg, "desktop") == {"ok": True, "message": "Pair opened with the configured native target."}
    assert captured["argv"] == ["/safe/pair-launcher", "desktop", "ses_bound", str(repo)]
    assert "--force" not in captured["argv"]
    assert captured["env"]["REX_PAIR_SESSION"] == "founder"
    assert captured["env"]["OC_DESKTOP_BIN"] == str(desktop_cli)
    assert captured["timeout"] == 15


def test_launch_pair_refuses_duplicate_even_for_agy_only_window(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    desktop_cli = tmp_path / ".opencode" / "desktop-ssh" / "1.2.3" / "opencode"
    cfg = _pair_config(repo, desktop_cli)
    monkeypatch.setattr(rexapi, "PAIR_LAUNCH_LOCK_PATH", tmp_path / "pair-launch.lock")
    monkeypatch.setattr(
        rexapi,
        "read_native_session",
        lambda _oc, _expected_id: {"session_title": "Bound task", "directory": str(repo)},
    )
    monkeypatch.setattr(
        rexapi,
        "review_targets",
        lambda _cfg: {
            "available": True,
            "targets": [
                {
                    "app": "antigravity",
                    "target_name": "desktop:agy",
                    "window_label": "desktop",
                }
            ],
        },
    )

    def fail_run(*_args, **_kwargs):
        raise AssertionError("duplicate target must not launch")

    monkeypatch.setattr(rexapi.subprocess, "run", fail_run)
    assert launch_pair(cfg, "desktop") == {
        "ok": False,
        "message": "Native OpenCode target is already open; duplicate pair refused.",
    }


def test_concurrent_pair_launch_cannot_double_spawn(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    desktop_cli = tmp_path / ".opencode" / "desktop-ssh" / "1.2.3" / "opencode"
    cfg = _pair_config(repo, desktop_cli)
    monkeypatch.setattr(rexapi, "PAIR_LAUNCH_LOCK_PATH", tmp_path / "pair-launch.lock")
    monkeypatch.setattr(
        rexapi,
        "read_native_session",
        lambda _oc, _expected_id: {"session_title": "Bound task", "directory": str(repo)},
    )
    monkeypatch.setattr(rexapi, "_pair_conflict", lambda _cfg, _target: False)
    monkeypatch.setattr(rexapi.shutil, "which", lambda _name: "/safe/pair-launcher")
    launch_started = threading.Event()
    release_launch = threading.Event()
    runs = []

    def fake_run(argv, **_kwargs):
        runs.append(argv)
        launch_started.set()
        assert release_launch.wait(2)
        return subprocess.CompletedProcess(argv, 0)

    monkeypatch.setattr(rexapi.subprocess, "run", fake_run)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(launch_pair, cfg, "desktop")
        assert launch_started.wait(2)
        second = pool.submit(launch_pair, cfg, "desktop")
        second_result = second.result()
        release_launch.set()
        first_result = first.result()

    assert first_result == {"ok": True, "message": "Pair opened with the configured native target."}
    assert second_result == {"ok": False, "message": "Pair launch already in progress."}
    assert len(runs) == 1


def test_demo_mode_never_reads_or_spawns_native_pairs(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    desktop_cli = tmp_path / ".opencode" / "desktop-ssh" / "1.2.3" / "opencode"
    cfg = BoardConfig(
        demo=True,
        pair_desktop_cli=str(desktop_cli),
        pair_targets={
            "desktop": PairTargetConfig(
                "desktop", "Desktop pair", "ses_bound", "Bound task", repo, "desktop"
            )
        },
    )

    def fail_read(_oc, _expected_id):
        raise AssertionError("demo mode must not read native sessions")

    def fail_run(*_args, **_kwargs):
        raise AssertionError("demo mode must not spawn native pairs")

    monkeypatch.setattr(rexapi, "read_native_session", fail_read)
    monkeypatch.setattr(rexapi.subprocess, "run", fail_run)
    assert pair_candidates(cfg) == {"available": False, "targets": []}
    assert launch_pair(cfg, "desktop") == {
        "ok": False,
        "message": "Native pair launch is unavailable in demo mode.",
    }


def test_pair_targets_and_webauthn_bound_pair_launch(tmp_path, monkeypatch):
    cfg = load_config(demo=True)
    cfg.web_webauthn_file = tmp_path / "missing-webauthn.json"

    async def immediate_to_thread(function, *args, **kwargs):
        return function(*args, **kwargs)

    monkeypatch.setattr(asyncio, "to_thread", immediate_to_thread)
    monkeypatch.setattr(
        rexapi,
        "pair_candidates",
        lambda _cfg: {"available": True, "targets": [{"key": "desktop", "label": "Desktop pair"}]},
    )
    launched = []
    monkeypatch.setattr(
        rexapi,
        "launch_pair",
        lambda pair_cfg, target: launched.append((pair_cfg, target))
        or {"ok": True, "message": "launched"},
    )
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    routes = {
        (route.path, frozenset(route.methods or ()))
        for route in app.routes
        if route.path in {"/api/pair-targets", "/api/pair-launch"}
    }
    assert routes == {
        ("/api/pair-targets", frozenset({"GET"})),
        ("/api/pair-launch", frozenset({"POST"})),
    }
    pair_targets_route = next(route for route in app.routes if route.path == "/api/pair-targets")
    pair_launch_route = next(route for route in app.routes if route.path == "/api/pair-launch")

    targets = asyncio.run(pair_targets_route.endpoint(object()))
    assert targets == {"available": True, "targets": [{"key": "desktop", "label": "Desktop pair"}]}

    digest = payload_sha256({"target": "desktop"})
    challenge = app.state.webauthn_guard.issue_challenge("pair_launch", "", digest)
    response = asyncio.run(
        pair_launch_route.endpoint(
            PairLaunchBody(target="desktop", challenge_id=challenge["challenge_id"]),
            object(),
        )
    )
    assert response.body.decode("utf-8") == '{"ok":true,"message":"launched"}'
    assert response.status_code == 200
    assert launched == [(cfg, "desktop")]

    desktop_digest = payload_sha256({"target": "desktop"})
    desktop_challenge = app.state.webauthn_guard.issue_challenge("pair_launch", "", desktop_digest)
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(
            pair_launch_route.endpoint(
                PairLaunchBody(target="other", challenge_id=desktop_challenge["challenge_id"]),
                object(),
            )
        )
    assert exc_info.value.status_code == 403
    assert "does not match this mutation payload" in exc_info.value.detail
    assert launched == [(cfg, "desktop")]
