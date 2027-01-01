"""Production wiring tests for Paired Strategy discovery, AGY handoff and shares."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient

from amaryl.agy_acp import AgyAcpManager
from amaryl.config import BoardConfig, PairTargetConfig, load_config
from amaryl.strategy_agy_handoff import (
    StrategyAgyHandoff,
    StrategyHandoffStore,
    build_handoff_preview,
)
from amaryl.web.security import payload_sha256
from amaryl.web.server import create_app
from amaryl.web.strategy_workspaces import (
    StrategyWorkspaceError,
    StrategyWorkspaceService,
    StrategyWorkspaceUnavailable,
    discover_desktop_cli_originals,
    discover_opencode_originals,
    discover_opencode_sessions,
)


def _demo_cfg(tmp_path: Path) -> BoardConfig:
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    return cfg


def _signed_post(
    client: TestClient,
    method: str,
    path: str,
    *,
    action: str,
    issue_id: str,
    body: dict[str, Any] | None = None,
) -> Any:
    payload = dict(body or {})
    digest = payload_sha256(
        {k: v for k, v in payload.items() if k not in ("challenge_id", "webauthn")}
    )
    ch = client.post(
        "/api/auth/challenge",
        json={"action": action, "issue_id": issue_id, "payload_sha256": digest},
    )
    assert ch.status_code == 200, ch.text
    cid = str(ch.json()["challenge_id"])
    return client.request(method, path, json={**payload, "challenge_id": cid})


def test_confirm_share_fails_closed_without_deliverer(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    service = StrategyWorkspaceService(cfg=cfg, state_dir=tmp_path / "svc-none")
    preview = service.preview_share(
        project="domain-alpha",
        client="agy",
        finding="Alpha finding",
        recipients=["beta"],
        principal="alpha",
    )
    key = preview["share_key"]
    with pytest.raises(StrategyWorkspaceUnavailable) as excinfo:
        service.confirm_share(key, consent=True, principal="alpha")
    assert excinfo.value.status_code == 503
    assert excinfo.value.payload.get("reason") == "delivery_failed"
    stored = json.loads(service.state_path.read_text(encoding="utf-8"))
    assert stored["shares"][key]["status"] != "confirmed"

    def failing(_share: Any) -> dict[str, Any]:
        raise RuntimeError("helper exploded")

    broken = StrategyWorkspaceService(
        cfg=cfg, state_dir=tmp_path / "svc-broken", share_deliverer=failing
    )
    broken_preview = broken.preview_share(
        project="domain-alpha",
        client="agy",
        finding="Alpha finding",
        recipients=["beta"],
        principal="alpha",
    )
    with pytest.raises(StrategyWorkspaceUnavailable) as excinfo2:
        broken.confirm_share(broken_preview["share_key"], consent=True, principal="alpha")
    assert excinfo2.value.status_code == 503
    assert excinfo2.value.payload.get("reason") == "delivery_failed"
    broken_state = json.loads(broken.state_path.read_text(encoding="utf-8"))
    assert broken_state["shares"][broken_preview["share_key"]]["status"] != "confirmed"

    calls: list[dict[str, Any]] = []

    def deliver(share: Any) -> dict[str, Any]:
        calls.append(dict(share))
        return {
            "ok": True,
            "topic_id": "topic-1",
            "capture_key": "ck-1",
            "revision": "r1",
        }

    working = StrategyWorkspaceService(
        cfg=cfg, state_dir=tmp_path / "svc-ok", share_deliverer=deliver
    )
    ok_preview = working.preview_share(
        project="domain-alpha",
        client="agy",
        finding="Alpha finding",
        recipients=["beta"],
        principal="alpha",
    )
    ok_key = ok_preview["share_key"]
    first = working.confirm_share(ok_key, consent=True, principal="alpha")
    assert first["shared"] is True
    assert first["topic_id"] == "topic-1"
    assert first["capture_key"] == "ck-1"
    assert first["capture_revision"] == "r1"
    assert first["receipt"]["revision"] == "r1"
    assert first["revision"] != "r1"
    assert first["revision"] == first["strategy_sessions"]["revision"]
    assert working.snapshot()["revision"] == first["revision"]
    assert first["idempotent_replay"] is False
    second = working.confirm_share(ok_key, consent=True, principal="alpha")
    assert second["shared"] is True
    assert second["idempotent_replay"] is True
    assert second["topic_id"] == "topic-1"
    assert second["capture_key"] == "ck-1"
    assert second["capture_revision"] == "r1"
    assert second["revision"] == first["revision"]
    assert len(calls) == 1


def test_create_app_wires_discovery_and_share_deliverer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(_demo_cfg(tmp_path), unsafe_demo_auth=True, start_poller=False)
    service = app.state.strategy_workspace
    assert service._discovery is not None
    assert service._share_deliverer is not None
    monkeypatch.setattr(
        service,
        "_discovery",
        lambda **_kwargs: [
            {
                "client": "opencode",
                "app": "OpenCode",
                "raw_session_id": "ses_canary_123",
                "title": "Synthetic",
                "directory": "/synthetic",
                "target_name": "astra",
                "upstream_ref": "http://127.0.0.1:4096",
                "verified": True,
                "eligible": True,
            }
        ],
    )
    client = TestClient(app)
    resp = _signed_post(
        client,
        "POST",
        "/api/strategy/workspaces/originals/scan",
        action="strategy_workspace_scan_originals",
        issue_id="domain-alpha",
        body={"project": "domain-alpha", "client": "opencode"},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["originals"], body
    assert body["originals"][0]["handle"].startswith("hk1_")
    assert "ses_canary_123" not in resp.text
    assert "ses_canary_123" not in client.get("/api/strategy/workspaces").text


def test_list_saved_conversations_unscoped_calls_session_list_without_cwd() -> None:
    captured: dict[str, Any] = {}

    async def noop() -> None:
        return None

    async def rpc_call(method: str, params: dict[str, Any], *, timeout: float = 0.0) -> dict[str, Any]:
        captured["method"] = method
        captured["params"] = params
        captured["timeout"] = timeout
        return {
            "sessions": [
                {
                    "sessionId": "sid-1",
                    "cwd": "/x",
                    "title": "T",
                    "updatedAt": "2026-01-01T00:00:00Z",
                }
            ]
        }

    fake = SimpleNamespace(
        cfg=SimpleNamespace(demo=False),
        _ensure_process=noop,
        _rpc_call=rpc_call,
    )
    rows = asyncio.run(AgyAcpManager.list_saved_conversations_unscoped(fake))
    assert captured["method"] == "session/list"
    assert captured["params"] == {}
    assert rows == [
        {
            "sessionId": "sid-1",
            "cwd": "/x",
            "title": "T",
            "updatedAt": "2026-01-01T00:00:00Z",
        }
    ]


def test_handoff_confirm_uses_unscoped_list_when_cwd_list_empty(tmp_path: Path) -> None:
    attached: list[dict[str, Any]] = []

    class FakeManager:
        def __init__(self) -> None:
            self._sessions: dict[str, Any] = {}

        async def list_saved_conversations_for_cwd(self, cwd: str) -> list[dict[str, Any]]:
            return []

        async def list_saved_conversations_unscoped(self) -> list[dict[str, Any]]:
            return [
                {
                    "sessionId": "sid-transferred-1",
                    "cwd": "/elsewhere",
                    "title": "Transferred",
                    "updatedAt": "",
                }
            ]

        async def attach_handoff_session(
            self,
            target: str,
            *,
            cwd: str = "",
            session_id: str = "",
            handoff: Any = None,
            label: str = "",
            title: str = "",
        ) -> dict[str, Any]:
            attached.append(
                {
                    "target": target,
                    "cwd": cwd,
                    "session_id": session_id,
                    "label": label,
                    "title": title,
                }
            )
            return {"session_id": session_id, "handoff": handoff}

    handoff = object.__new__(StrategyAgyHandoff)
    handoff.scope = SimpleNamespace(workspace_dir=tmp_path / "scope-workspace")
    handoff.manager = FakeManager()
    handoff.store = StrategyHandoffStore(tmp_path / "registry.json")
    thread = {
        "thread_id": "thread-transferred-001",
        "title": "Transferred planning",
        "messages": [{"role": "user", "text": "hello"}],
    }
    preview = handoff.preview(thread, source_host="native", source_app="antigravity-app")
    result = asyncio.run(
        handoff.confirm(preview, source_thread=thread, native_session_id="sid-transferred-1")
    )
    assert result["ok"] is True
    record = handoff.store.get(preview["handoff_key"])
    assert record is not None
    assert record["status"] == "imported"
    assert attached and attached[0]["session_id"] == "sid-transferred-1"


def test_confirm_import_resolves_raw_session_id_server_side(tmp_path: Path) -> None:
    captured: dict[str, Any] = {}

    class FakeHandoff:
        def preview(
            self,
            thread: Any,
            *,
            source_host: str = "",
            source_app: str = "",
            destination_target: str = "",
        ) -> dict[str, Any]:
            return build_handoff_preview(
                thread,
                source_host=source_host,
                source_app=source_app,
                destination_target=destination_target,
            )

        async def confirm(
            self,
            raw_preview: Any,
            *,
            source_thread: Any,
            target_name: str = "",
            native_session_id: str = "",
        ) -> dict[str, Any]:
            captured["native_session_id"] = native_session_id
            captured["source_thread"] = source_thread
            captured["target_name"] = target_name
            return {
                "ok": True,
                "target_name": target_name or "strategy-00000000:agy",
                "session_id": native_session_id,
                "preview": raw_preview,
                "handoff": {"handoff_key": (raw_preview or {}).get("handoff_key")},
                "snapshot": {"session_id": native_session_id},
                "record": {"status": "imported"},
            }

    service = StrategyWorkspaceService(
        cfg=_demo_cfg(tmp_path),
        state_dir=tmp_path / "svc-import",
        agy_factory=lambda: FakeHandoff(),
    )
    registered = service.register_original(
        client="agy",
        app="antigravity-app",
        raw_session_id="sid-server-1",
        title="Alpha planning",
        host="native",
        source_thread={
            "thread_id": "sid-server-1",
            "title": "Alpha planning",
            "messages": [{"role": "user", "text": "hi"}],
        },
    )
    handle = registered["original"]["handle"]
    preview = service.preview_import(
        handle, project="domain-alpha", client="agy", principal="alpha"
    )
    result = service.confirm_import(
        preview["handoff_key"], principal="alpha", native_session_id=""
    )
    assert result["mode"] == "handoff_complete"
    assert captured["native_session_id"] == "sid-server-1"

def test_discover_opencode_originals_excludes_execution_sessions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = _demo_cfg(tmp_path)
    cfg.demo = False
    cfg.web_session_server = "http://127.0.0.1:4096"
    pw = tmp_path / "pw"
    pw.write_text("secret\n", encoding="utf-8")
    pw.chmod(0o600)
    cfg.web_session_password_file = pw
    pins = tmp_path / "pins"
    pins.write_text("synthetic-lead=ses_pin-0001\n", encoding="utf-8")
    cfg.web_session_pins_file = pins
    cfg.target_kinds = {"synthetic-strategy": "strategy"}
    cfg.pair_targets = {
        "pair-a": PairTargetConfig(
            key="pair-a",
            label="Pair A",
            opencode_session_id="ses_pair-0001",
            title="Pair",
            repo=tmp_path,
            tab="a",
        )
    }
    payload = {
        "data": [
            {
                "id": "ses_elig-0001",
                "title": "Eligible chat",
                "location": {"directory": "/synthetic/project"},
            },
            {"id": "ses_pin-0001", "title": "Pinned lead"},
            {"id": "ses_pair-0001", "title": "Pair target"},
            {"id": "ses_work-0001", "agent": "worker", "title": "worker synthetic"},
        ]
    }

    class _Resp:
        def __enter__(self) -> "_Resp":
            return self

        def __exit__(self, *a: Any) -> bool:
            return False

        def read(self) -> bytes:
            return json.dumps(payload).encode("utf-8")

    monkeypatch.setattr(
        "amaryl.web.strategy_workspaces.urllib.request.urlopen", lambda *a, **k: _Resp()
    )
    rows = discover_opencode_originals(cfg)
    assert [r["raw_session_id"] for r in rows] == ["ses_elig-0001"]
    assert rows[0]["directory"] == "/synthetic/project"
    assert rows[0]["client"] == "opencode" and rows[0]["target_name"] == "synthetic-strategy"
    meta = discover_opencode_sessions(cfg)
    assert [r["raw_session_id"] for r in meta["originals"]] == ["ses_elig-0001"]
    assert set(meta["excluded_ids"]) == {"ses_pin-0001", "ses_pair-0001", "ses_work-0001"}
    assert set(meta["server_ids"]) == {
        "ses_elig-0001",
        "ses_pin-0001",
        "ses_pair-0001",
        "ses_work-0001",
    }


def test_discover_desktop_cli_originals_parses_and_falls_back(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = _demo_cfg(tmp_path)
    cfg.demo = False
    cfg.pair_desktop_cli = "/synthetic/opencode"
    cfg.target_kinds = {"synthetic-strategy": "strategy"}
    monkeypatch.setattr(
        "amaryl.web.strategy_workspaces.subprocess.run",
        lambda *a, **k: SimpleNamespace(
            returncode=0,
            stdout=json.dumps(
                [
                    {
                        "id": "ses_desk-0001",
                        "title": "Desktop chat",
                        "directory": "/synthetic/desktop",
                    },
                    {
                        "id": "ses_workdesk-0001",
                        "title": "worker synthetic-task synthetic",
                        "directory": "/synthetic/desktop",
                    },
                ]
            ),
            stderr="",
        ),
    )
    rows = discover_desktop_cli_originals(cfg)
    assert len(rows) == 1
    assert rows[0]["raw_session_id"] == "ses_desk-0001"
    assert rows[0]["directory"] == "/synthetic/desktop"
    assert rows[0]["upstream_ref"] == ""
    assert rows[0]["eligible"] is True
    assert discover_desktop_cli_originals(cfg, exclude_ids={"ses_desk-0001"}) == []
    unreachable = discover_desktop_cli_originals(cfg, server_ids={"ses_other-0001"})
    assert len(unreachable) == 1
    assert unreachable[0]["eligible"] is False and unreachable[0]["reason"]
    reachable = discover_desktop_cli_originals(cfg, server_ids={"ses_desk-0001"})
    assert len(reachable) == 1 and reachable[0]["eligible"] is True

    import subprocess as _subprocess

    def _boom(*a: Any, **k: Any) -> Any:
        raise _subprocess.TimeoutExpired(cmd="x", timeout=3)

    monkeypatch.setattr("amaryl.web.strategy_workspaces.subprocess.run", _boom)
    assert discover_desktop_cli_originals(cfg) == []
    monkeypatch.setattr(
        "amaryl.web.strategy_workspaces.subprocess.run",
        lambda *a, **k: SimpleNamespace(returncode=1, stdout="", stderr="boom"),
    )
    assert discover_desktop_cli_originals(cfg) == []


def test_share_deliverer_links_provisioned_home_and_uses_unique_alias(tmp_path: Path) -> None:
    script = tmp_path / "fake_strategy"
    script.write_text(
        """#!/usr/bin/env python3
import json, sys
from pathlib import Path
args = sys.argv[1:]
log = Path(__file__).with_suffix(".log")
with log.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps(args) + "\\n")
cmd = args[0] if args else ""
if cmd == "list":
    print(json.dumps({"homes": [{"slot": "domain-alpha"}], "topics": []}))
elif cmd == "topic":
    alias = args[args.index("--alias") + 1] if "--alias" in args else ""
    print(json.dumps({"status": "created", "id": "topic-synthetic-1", "alias": alias}))
elif cmd == "capture":
    key = args[args.index("--key") + 1] if "--key" in args else ""
    print(json.dumps({"status": "captured", "target": "topic-synthetic-1", "key": key, "revision": 3}))
""",
        encoding="utf-8",
    )
    script.chmod(0o755)
    cfg = _demo_cfg(tmp_path)
    cfg.strategy_helper_cmd = [sys.executable, str(script)]
    cfg.strategy_timeout_seconds = 10
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    deliver = app.state.strategy_workspace._share_deliverer
    assert callable(deliver)
    base_share = {
        "project": "domain-alpha",
        "finding": "Alpha finding",
        "recipients": ["beta"],
        "artifact_id": "",
        "topic_id": "",
        "principal": "alpha",
    }
    out1 = deliver({**base_share, "share_key": "sk_synthetic_1"})
    assert out1 == {
        "ok": True,
        "topic_id": "topic-synthetic-1",
        "capture_key": "sk-synthetic-1",
        "revision": "3",
    }
    out2 = deliver({**base_share, "share_key": "sk_synthetic_2"})
    assert out2["ok"] is True
    out3 = deliver({**base_share, "project": "domain-beta", "share_key": "sk_synthetic_3"})
    assert out3["ok"] is True
    log_lines = [
        json.loads(line)
        for line in (tmp_path / "fake_strategy.log").read_text(encoding="utf-8").splitlines()
    ]
    topics = [a for a in log_lines if a and a[0] == "topic"]
    assert len(topics) == 3
    aliases = [a[a.index("--alias") + 1] for a in topics]
    assert aliases[0] != aliases[1] and aliases[0].startswith("strategy-domain-alpha-")
    assert "--home" in topics[0] and topics[0][topics[0].index("--home") + 1] == "domain-alpha"
    assert "--home" in topics[1]
    assert "--home" not in topics[2] and aliases[2].startswith("strategy-domain-beta-")
    assert all(a[a.index("--key") + 1].endswith("-topic") for a in topics)
    assert any(a and a[0] == "list" and "--json" in a for a in log_lines)
    captures = [a for a in log_lines if a and a[0] == "capture"]
    capture_keys = [
        next((arg.split("=", 1)[1] for arg in a if arg.startswith("--key=")), "")
        for a in captures
    ]
    assert len(captures) == 3 and capture_keys[0] == "sk-synthetic-1"
    assert "--" in topics[0] and topics[0][-1] == "Alpha finding"
    assert "--actor" in topics[0] and topics[0][topics[0].index("--actor") + 1] == "alpha"
    assert "--summary=Alpha finding" in captures[0]


def test_scan_originals_keeps_global_originals_unscoped(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    service = StrategyWorkspaceService(
        cfg=cfg,
        state_dir=tmp_path / "svc-scan",
        discovery=lambda **_kwargs: [
            {
                "client": "opencode",
                "app": "OpenCode",
                "raw_session_id": "ses_global-0001",
                "title": "Global chat",
                "directory": "/synthetic/project",
                "target_name": "synthetic-strategy",
                "upstream_ref": "http://127.0.0.1:4096",
                "verified": True,
                "eligible": True,
            }
        ],
    )
    first = service.scan_originals(client="opencode", project="domain-alpha")
    handle = first["originals"][0]["handle"]
    assert handle.startswith("hk1_")
    state = json.loads(service.state_path.read_text(encoding="utf-8"))
    assert state["originals"][handle]["project"] == ""
    alpha = service.list_originals(client="opencode", project="domain-alpha")
    beta = service.list_originals(client="opencode", project="domain-beta")
    assert [item["handle"] for item in alpha["originals"]] == [handle]
    assert [item["handle"] for item in beta["originals"]] == [handle]
    again = service.scan_originals(client="opencode", project="domain-beta")
    assert again["originals"][0]["handle"] == handle
    with pytest.raises(StrategyWorkspaceError) as excinfo:
        service.preview_import(handle, project="domain-beta", client="opencode", principal="beta")
    assert excinfo.value.status_code != 403
