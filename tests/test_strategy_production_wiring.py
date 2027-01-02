"""Production wiring tests for Paired Strategy discovery, AGY handoff and shares."""

from __future__ import annotations

import asyncio
import json
import re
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
    discover_agy_originals,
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

_SHARE_PROJECTS = ("asl", "prime", "domain-v3")
_SHARE_SIX_VOICES = tuple(
    f"{agent}-{pid}" for pid in _SHARE_PROJECTS for agent in ("astra", "neon")
)
_DEMO_PROJECTS = ("domain-alpha", "domain-beta", "domain-gamma")
_DEMO_SIX_VOICES = tuple(
    f"{agent}-{pid}" for pid in _DEMO_PROJECTS for agent in ("astra", "neon")
)

_SHARE_STRICT_CONFIG = f"""
[workspaces.asl]
title = "ASL"
kind = "strategy"
order = 0

[[workspaces.asl.panels]]
id = "strategy-overview"
kind = "strategy-overview"
title = "Overview"
order = 0

[workspaces.prime]
title = "Prime"
kind = "strategy"
order = 1

[[workspaces.prime.panels]]
id = "strategy-overview"
kind = "strategy-overview"
title = "Overview"
order = 0

[workspaces.{_SHARE_PROJECTS[2]}]
title = "Domain v3"
kind = "strategy"
order = 2

[[workspaces.{_SHARE_PROJECTS[2]}.panels]]
id = "strategy-overview"
kind = "strategy-overview"
title = "Overview"
order = 0

[participants.astra]
kind = "strategy"
display = "Astra"
role = "analyst"
target = "opencode"
aliases = ["opencode"]

[participants.neon]
kind = "strategy"
display = "Neon"
role = "analyst"
target = "agy"
aliases = ["agy"]
"""

_STRICT_HELPER_TEMPLATE = """#!/usr/bin/env python3
import json, re, sys
from pathlib import Path

HOMES = __HOMES__
VOICES = __VOICES__
APPS = {"opencode-desktop", "opencode-server", "antigravity-app", "agy-cli"}
args = sys.argv[1:]
log = Path(__file__).with_suffix(".log")
with log.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps(args) + "\\n")
state_path = Path(__file__).with_suffix(".state.json")
try:
    state = json.loads(state_path.read_text(encoding="utf-8"))
except Exception:
    state = {}
for key, default in (
    ("revision", 0),
    ("topics", {}),
    ("rounds", {}),
    ("captures", {}),
    ("memberships", {}),
    ("next_topic", 0),
):
    state.setdefault(key, default)

def save():
    state_path.write_text(json.dumps(state), encoding="utf-8")

def fail(msg):
    sys.stderr.write(msg + "\\n")
    sys.exit(4)

def opt(name, default=None):
    if name in args:
        idx = args.index(name)
        return args[idx + 1] if idx + 1 < len(args) else default
    return default

def opt_all(name):
    out = []
    idx = 0
    while idx < len(args):
        if args[idx] == name and idx + 1 < len(args):
            out.append(args[idx + 1])
            idx += 2
        else:
            idx += 1
    return out

def val(prefix, default=""):
    for item in args:
        if item.startswith(prefix + "="):
            return item.split("=", 1)[1]
    return default

def topic_arg():
    if "--" in args:
        rest = args[args.index("--") + 1:]
        return rest[0] if rest else ""
    return ""

def canonical_role(role):
    text = str(role or "").strip().lower()
    if not re.fullmatch(r"(astra|neon)-[a-z0-9][a-z0-9-]*", text):
        fail("invalid voice: " + text)
    if text not in VOICES:
        fail("unknown voice: " + text)
    return text

def role_slot(role):
    return canonical_role(role).split("-", 1)[1]

def check_app(value):
    if not value:
        return
    if value not in APPS:
        fail("invalid app: " + value)

def check_topic_slots(topic, roles):
    if not HOMES:
        return
    linked = state["topics"].get(topic)
    if not isinstance(linked, list):
        fail("topic homes unknown: " + topic)
    linked_slots = {str(item).strip().lower() for item in linked}
    for role in roles:
        if role_slot(role) not in linked_slots:
            fail("role slot not linked: " + role)

cmd = args[0] if args else ""
if cmd == "list":
    print(json.dumps({"homes": HOMES, "topics": []}))
elif cmd == "voices":
    print(json.dumps({"participants": [{"role": role, "display": role} for role in VOICES]}))
elif cmd == "topic":
    state["next_topic"] += 1
    topic_id = "topic-synthetic-" + str(state["next_topic"])
    state["topics"][topic_id] = opt_all("--home")
    save()
    alias = opt("--alias", "")
    print(json.dumps({"status": "created", "id": topic_id, "alias": alias}))
elif cmd == "join":
    topic = args[1] if len(args) > 1 and not args[1].startswith("-") else topic_arg()
    role = canonical_role(val("--role"))
    check_app(val("--app"))
    actor = val("--actor")
    if not topic:
        fail("join requires a topic")
    check_topic_slots(topic, [role])
    state["memberships"].setdefault(topic, {})[role] = "joined"
    save()
    print(json.dumps({"status": "joined", "topic": topic, "role": role, "actor": actor}))
elif cmd == "round":
    mode = opt("--mode", "")
    raw_participants = opt("--participants", "") or ""
    participants = [item.strip() for item in raw_participants.split(",") if item.strip()]
    if mode == "six" and not participants:
        participants = list(VOICES)
    key = opt("--key", "")
    topic = topic_arg()
    if mode not in ("named", "pair", "six"):
        fail("unsupported mode: " + mode)
    if not re.fullmatch(r"[A-Za-z0-9._:-]{1,100}", key or ""):
        fail("invalid round key: " + str(key))
    if mode == "named" and len(participants) != 1:
        fail("named requires exactly 1 participant")
    if mode == "pair" and len(participants) != 2:
        fail("pair requires exactly 2 participants")
    if mode == "six" and (len(participants) != 6 or set(participants) != set(VOICES)):
        fail("six requires all six permanent voices")
    normalized = [canonical_role(item) for item in participants]
    if not opt("--evidence", ""):
        fail("round requires evidence")
    if not opt("--question", ""):
        fail("round requires a question")
    if not opt("--summary", ""):
        fail("round requires a summary")
    if HOMES:
        check_topic_slots(topic, normalized)
    existing = state["rounds"].get(key)
    if isinstance(existing, dict):
        print(json.dumps(existing))
    else:
        state["revision"] += 1
        payload = {
            "status": "requested",
            "topic": topic,
            "round_key": key,
            "key": key,
            "round": {
                "participants": normalized,
                "mode": mode,
                "question": opt("--question", ""),
                "summary": opt("--summary", ""),
                "evidence": opt("--evidence", ""),
            },
            "revision": state["revision"],
        }
        state["rounds"][key] = payload
        save()
        print(json.dumps(payload))
elif cmd == "capture":
    key = val("--key")
    topic = topic_arg()
    role = val("--role", "")
    position = val("--position", "")
    check_app(val("--app"))
    if position not in ("agree", "amend", "object", "uncertain"):
        fail("invalid position: " + position)
    if not key:
        fail("capture requires a key")
    if not val("--summary"):
        fail("capture requires a summary")
    if not val("--evidence"):
        fail("capture requires evidence")
    if role:
        role = canonical_role(role)
        if state["memberships"].get(topic, {}).get(role) != "joined":
            fail("role '" + role + "' is not joined in topic '" + topic + "'; run join before capturing")
    existing = state["captures"].get(key)
    if isinstance(existing, dict):
        print(json.dumps(existing))
    else:
        state["revision"] += 1
        payload = {
            "status": "captured",
            "topic": topic,
            "capture_key": key,
            "key": key,
            "role": role,
            "position": position,
            "actor": val("--actor"),
            "model": val("--model"),
            "evidence": val("--evidence"),
            "SUMMARY": val("--summary"),
            "headline": val("--headline"),
            "tldr": val("--tldr"),
            "revision": state["revision"],
        }
        state["captures"][key] = payload
        save()
        print(json.dumps(payload))
elif cmd == "resume":
    topic = args[1] if len(args) > 1 else ""
    captures = state.get("resume_captures", {}).get(topic, [])
    print(json.dumps({"topic": topic, "captures": captures}))
elif cmd == "comments":
    print(json.dumps({"comments": []}))
else:
    fail("unsupported command: " + cmd)"""


def _write_strict_strategy_helper(
    tmp_path: Path,
    *,
    homes: list[dict[str, str]] | None = None,
    voices: tuple[str, ...] | list[str] | None = None,
    name: str = "fake_strategy",
) -> Path:
    script = tmp_path / name
    allowed = list(voices) if voices is not None else list(_SHARE_SIX_VOICES)
    text = _STRICT_HELPER_TEMPLATE.replace("__HOMES__", json.dumps(homes or []))
    text = text.replace("__VOICES__", json.dumps(allowed))
    script.write_text(text, encoding="utf-8")
    script.chmod(0o755)
    return script


def _helper_log(script: Path) -> list[list[str]]:
    log_path = script.with_suffix(".log")
    if not log_path.exists():
        return []
    return [
        json.loads(line)
        for line in log_path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]


def _flag_values(argv: list[str], flag: str) -> list[str]:
    return [
        argv[index + 1]
        for index, item in enumerate(argv[:-1])
        if item == flag
    ]


def _share_cfg(tmp_path: Path, text: str) -> BoardConfig:
    path = tmp_path / "config.toml"
    path.write_text(text, encoding="utf-8")
    cfg = load_config(path, demo=True)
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
    script = _write_strict_strategy_helper(
        tmp_path, homes=[{"slot": "domain-alpha"}], voices=_DEMO_SIX_VOICES
    )
    cfg = _demo_cfg(tmp_path)
    cfg.strategy_helper_cmd = [sys.executable, str(script)]
    cfg.strategy_timeout_seconds = 10
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    deliver = app.state.strategy_workspace._share_deliverer
    assert callable(deliver)
    base_share = {
        "project": "domain-alpha",
        "finding": "Alpha finding",
        "recipients": ["astra-domain-alpha"],
        "artifact_id": "",
        "topic_id": "",
        "principal": "alpha",
    }
    out1 = deliver({**base_share, "share_key": "sk_synthetic_1"})
    assert out1 == {
        "ok": True,
        "topic_id": "topic-synthetic-1",
        "round_key": "sk-synthetic-1-round",
        "round_keys": {"astra-domain-alpha": "sk-synthetic-1-round"},
        "invited_to": ["astra-domain-alpha"],
        "revision": "1",
    }
    assert "capture_key" not in out1
    out2 = deliver({**base_share, "share_key": "sk_synthetic_2"})
    assert out2["ok"] is True
    assert out2["round_key"] == "sk-synthetic-2-round"
    assert out2["round_keys"] == {"astra-domain-alpha": "sk-synthetic-2-round"}
    assert "capture_key" not in out2
    with pytest.raises(RuntimeError):
        deliver(
            {
                **base_share,
                "project": "domain-beta",
                "recipients": ["astra-domain-beta"],
                "share_key": "sk_synthetic_3",
            }
        )
    log_lines = _helper_log(script)
    topics = [a for a in log_lines if a and a[0] == "topic"]
    assert len(topics) == 3
    aliases = [a[a.index("--alias") + 1] for a in topics]
    assert aliases[0] != aliases[1] and aliases[0].startswith("strategy-domain-alpha-")
    assert _flag_values(topics[0], "--home") == ["domain-alpha"]
    assert _flag_values(topics[1], "--home") == ["domain-alpha"]
    assert _flag_values(topics[2], "--home") == []
    assert aliases[2].startswith("strategy-domain-beta-")
    assert all(a[a.index("--key") + 1].endswith("-topic") for a in topics)
    assert any(a and a[0] == "list" and "--json" in a for a in log_lines)
    rounds = [a for a in log_lines if a and a[0] == "round"]
    assert len(rounds) == 3
    assert "--mode" in rounds[0] and rounds[0][rounds[0].index("--mode") + 1] == "named"
    assert rounds[0][rounds[0].index("--participants") + 1] == "astra-domain-alpha"
    assert rounds[0][rounds[0].index("--question") + 1] == "Alpha finding"
    assert rounds[0][rounds[0].index("--summary") + 1] == "Alpha finding"
    assert rounds[0][rounds[0].index("--evidence") + 1] == "strategy-share:sk-synthetic-1"
    assert rounds[0][rounds[0].index("--key") + 1] == "sk-synthetic-1-round"
    assert rounds[0][rounds[0].index("--actor") + 1] == "alpha"
    assert "--model" not in rounds[0]
    assert "--" in rounds[0]
    assert rounds[0][rounds[0].index("--") + 1] == "topic-synthetic-1"
    captures = [a for a in log_lines if a and a[0] == "capture"]
    assert captures == []
    assert "--" in topics[0] and topics[0][-1] == "Alpha finding"
    assert "--actor" in topics[0] and topics[0][topics[0].index("--actor") + 1] == "alpha"


def test_share_deliverer_captures_only_explicit_position_with_truthful_metadata(
    tmp_path: Path,
) -> None:
    script = _write_strict_strategy_helper(tmp_path, homes=[])
    cfg = _share_cfg(tmp_path, _SHARE_STRICT_CONFIG)
    cfg.strategy_helper_cmd = [sys.executable, str(script)]
    cfg.strategy_timeout_seconds = 10
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    deliver = app.state.strategy_workspace._share_deliverer
    assert callable(deliver)
    base = {
        "project": "asl",
        "finding": "Meta finding",
        "recipients": ["astra-asl", "neon-asl"],
        "artifact_id": "art-9",
        "topic_id": "topic-existing-1",
        "principal": "alpha",
    }
    captured = deliver(
        {
            **base,
            "share_key": "sk_meta_1",
            "position": "amend",
            "model": "gpt-actual",
            "sender_role": "astra-asl",
            "app": "opencode-desktop",
        }
    )
    assert captured["capture_key"] == "sk-meta-1"
    assert captured["revision"] == "2"
    assert captured["round_key"] == "sk-meta-1-round"
    assert captured["round_keys"] == {
        "astra-asl": "sk-meta-1-round",
        "neon-asl": "sk-meta-1-round",
    }
    assert captured["invited_to"] == ["astra-asl", "neon-asl"]
    assert captured["topic_id"] == "topic-existing-1"
    no_capture = deliver({**base, "share_key": "sk_meta_2", "position": ""})
    assert "capture_key" not in no_capture
    assert no_capture["revision"] == "3"
    invalid_position = deliver({**base, "share_key": "sk_meta_3", "position": "bogus"})
    assert "capture_key" not in invalid_position
    unspecified_model = deliver(
        {
            **base,
            "share_key": "sk_meta_4",
            "position": "object",
            "model": "unspecified",
            "sender_role": "",
            "app": "",
        }
    )
    assert unspecified_model["capture_key"] == "sk-meta-4"
    assert unspecified_model["revision"] == "6"
    log_lines = _helper_log(script)
    rounds = [a for a in log_lines if a and a[0] == "round"]
    assert len(rounds) == 4
    assert rounds[0][rounds[0].index("--mode") + 1] == "pair"
    assert rounds[0][rounds[0].index("--participants") + 1] == "astra-asl,neon-asl"
    assert rounds[0][rounds[0].index("--evidence") + 1] == "art-9"
    assert rounds[0][rounds[0].index("--model") + 1] == "gpt-actual"
    assert rounds[1][rounds[1].index("--key") + 1] == "sk-meta-2-round"
    assert "--model" not in rounds[1]
    assert rounds[0][-1] == "topic-existing-1"
    joins = [a for a in log_lines if a and a[0] == "join"]
    assert len(joins) == 1
    assert joins[0][1] == "topic-existing-1"
    assert "--role=astra-asl" in joins[0]
    assert "--actor=alpha" in joins[0]
    assert "--app=opencode-desktop" in joins[0]
    assert "--json" in joins[0]
    join_index = next(i for i, a in enumerate(log_lines) if a and a[0] == "join")
    capture_index = next(i for i, a in enumerate(log_lines) if a and a[0] == "capture")
    assert join_index < capture_index
    captures = [a for a in log_lines if a and a[0] == "capture"]
    assert len(captures) == 2
    assert "--position=amend" in captures[0]
    assert "--position=agree" not in captures[0]
    assert "--role=astra-asl" in captures[0]
    assert "--actor=alpha" in captures[0]
    assert "--app=opencode-desktop" in captures[0]
    assert "--model=gpt-actual" in captures[0]
    assert "--key=sk-meta-1" in captures[0]
    assert "--summary=Meta finding" in captures[0]
    assert "--position=object" in captures[1]
    assert "--key=sk-meta-4" in captures[1]
    assert all(not arg.startswith("--model=") for arg in captures[1])
    assert all(not arg.startswith("--role=") for arg in captures[1])
    assert all(not arg.startswith("--app=") for arg in captures[1])
    assert all("--position=agree" not in arg for arg in captures)



def test_share_strict_contract_matches_real_helper(tmp_path: Path) -> None:
    homes = [{"slot": project} for project in _SHARE_PROJECTS]
    script = _write_strict_strategy_helper(tmp_path, homes=homes)
    cfg = _share_cfg(tmp_path, _SHARE_STRICT_CONFIG)
    cfg.strategy_helper_cmd = [sys.executable, str(script)]
    cfg.strategy_timeout_seconds = 10
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    service = app.state.strategy_workspace
    deliver = service._share_deliverer
    assert callable(deliver)

    def new_calls(start: int) -> list[list[str]]:
        return _helper_log(script)[start:]

    # 2 recipients -> pair; cross-slot recipients link both homes; explicit
    # position derives the canonical sender role for capture.
    before = len(_helper_log(script))
    pair_preview = service.preview_share(
        project="asl",
        client="opencode",
        finding="Pair finding",
        recipients=["neon-asl", "astra-prime"],
        position="amend",
        principal="alpha",
    )
    pair_key = pair_preview["share_key"]
    pair_out = service.confirm_share(pair_key, consent=True, principal="alpha")
    pair_calls = new_calls(before)
    pair_topics = [a for a in pair_calls if a and a[0] == "topic"]
    pair_rounds = [a for a in pair_calls if a and a[0] == "round"]
    pair_joins = [a for a in pair_calls if a and a[0] == "join"]
    pair_captures = [a for a in pair_calls if a and a[0] == "capture"]
    assert len(pair_topics) == 1
    assert _flag_values(pair_topics[0], "--home") == ["asl", "prime"]
    assert len(pair_rounds) == 1
    assert pair_rounds[0][pair_rounds[0].index("--mode") + 1] == "pair"
    assert (
        pair_rounds[0][pair_rounds[0].index("--participants") + 1]
        == "neon-asl,astra-prime"
    )
    assert pair_rounds[0][pair_rounds[0].index("--key") + 1].endswith("-round")
    assert pair_out["round_key"] == pair_out["round_keys"]["neon-asl"]
    assert pair_out["round_keys"] == {
        "neon-asl": pair_out["round_key"],
        "astra-prime": pair_out["round_key"],
    }
    assert pair_out["invited_to"] == ["neon-asl", "astra-prime"]
    assert len(pair_joins) == 1
    assert pair_joins[0][1] == pair_out["topic_id"]
    assert "--role=astra-asl" in pair_joins[0]
    assert "--actor=alpha" in pair_joins[0]
    assert "--app=opencode-desktop" in pair_joins[0]
    assert "--json" in pair_joins[0]
    assert len(pair_captures) == 1
    assert pair_calls.index(pair_joins[0]) < pair_calls.index(pair_captures[0])
    assert "--position=amend" in pair_captures[0]
    assert "--role=astra-asl" in pair_captures[0]
    assert "--actor=alpha" in pair_captures[0]
    assert "--app=opencode-desktop" in pair_captures[0]
    assert all(arg != "--role=astra" for arg in pair_captures[0])
    assert all(not arg.startswith("--model=") for arg in pair_captures[0])

    # 3 recipients -> one named round per recipient with distinct deterministic keys.
    before = len(_helper_log(script))
    triple_preview = service.preview_share(
        project="prime",
        client="agy",
        finding="Triple finding",
        recipients=["astra-asl", "neon-asl", "astra-prime"],
        principal="alpha",
    )
    triple_key = triple_preview["share_key"]
    triple_out = service.confirm_share(triple_key, consent=True, principal="alpha")
    triple_calls = new_calls(before)
    triple_topics = [a for a in triple_calls if a and a[0] == "topic"]
    triple_rounds = [a for a in triple_calls if a and a[0] == "round"]
    assert len(triple_topics) == 1
    assert _flag_values(triple_topics[0], "--home") == ["prime", "asl"]
    assert len(triple_rounds) == 3
    assert all(a[a.index("--mode") + 1] == "named" for a in triple_rounds)
    assert [a[a.index("--participants") + 1] for a in triple_rounds] == [
        "astra-asl",
        "neon-asl",
        "astra-prime",
    ]
    triple_keys = [a[a.index("--key") + 1] for a in triple_rounds]
    assert len(set(triple_keys)) == 3
    assert all(re.fullmatch(r"[A-Za-z0-9._:-]{1,100}", key) for key in triple_keys)
    assert triple_out["round_key"] == triple_keys[0]
    assert triple_out["round_keys"] == {
        "astra-asl": triple_keys[0],
        "neon-asl": triple_keys[1],
        "astra-prime": triple_keys[2],
    }
    assert triple_out["invited_to"] == ["astra-asl", "neon-asl", "astra-prime"]
    triple_statuses = {row["recipient"]: row for row in triple_out["recipient_statuses"]}
    assert triple_statuses["astra-asl"]["round_key"] == triple_keys[0]
    assert triple_statuses["neon-asl"]["round_key"] == triple_keys[1]
    assert triple_statuses["astra-prime"]["round_key"] == triple_keys[2]

    # Readback with real-helper-shaped captures: lowercase role/round_key plus
    # uppercase SUMMARY, matched per recipient against its own round key.
    state_path = script.with_suffix(".state.json")
    state = json.loads(state_path.read_text(encoding="utf-8"))
    state["resume_captures"] = {
        triple_out["topic_id"]: [
            {
                "role": "astra-asl",
                "round_key": triple_keys[1],
                "provenance": "direct",
                "relayed_from": "",
                "headline": "Wrong key headline",
                "tldr": "Wrong key tldr",
                "SUMMARY": "Wrong key summary",
                "POSITION": "agree",
                "CAPTURE_KEY": "cap-wrong",
            },
            {
                "role": "astra-asl",
                "round_key": triple_keys[0],
                "provenance": "direct",
                "relayed_from": "",
                "headline": "Astra headline",
                "tldr": "Astra tldr",
                "SUMMARY": "Astra uppercase summary",
                "POSITION": "agree",
                "CAPTURE_KEY": "cap-astra",
            },
            {
                "role": "neon-asl",
                "round_key": triple_keys[1],
                "provenance": "direct",
                "relayed_from": "",
                "headline": "Neon headline",
                "tldr": "Neon tldr",
                "SUMMARY": "Neon uppercase summary",
                "POSITION": "amend",
                "CAPTURE_KEY": "cap-neon",
            },
            {
                "role": "astra-prime",
                "round_key": triple_keys[2],
                "provenance": "relayed",
                "relayed_from": "astra-asl",
                "headline": "Relayed headline",
                "tldr": "Relayed tldr",
                "SUMMARY": "Relayed summary",
                "POSITION": "agree",
                "CAPTURE_KEY": "cap-relayed",
            },
            {
                "role": "astra-prime",
                "round_key": triple_keys[2],
                "provenance": "direct",
                "relayed_from": "",
                "headline": "Prime headline",
                "tldr": "Prime tldr",
                "SUMMARY": "Prime uppercase summary",
                "POSITION": "object",
                "CAPTURE_KEY": "cap-prime",
            },
        ]
    }
    state_path.write_text(json.dumps(state), encoding="utf-8")
    read = service.read_share(triple_key, principal="alpha")
    assert read["readback_available"] is True
    assert read["round_keys"] == triple_out["round_keys"]
    assert read["answered_by"] == ["astra-asl", "neon-asl", "astra-prime"]
    read_statuses = {row["recipient"]: row for row in read["recipient_statuses"]}
    assert read_statuses["astra-asl"]["status"] == "answered"
    assert read_statuses["astra-asl"]["reply_summary"] == "Astra uppercase summary"
    assert read_statuses["neon-asl"]["status"] == "answered"
    assert read_statuses["neon-asl"]["reply_summary"] == "Neon uppercase summary"
    assert read_statuses["astra-prime"]["status"] == "answered"
    assert read_statuses["astra-prime"]["reply_summary"] == "Prime uppercase summary"

    # 6 canonical voices -> six mode with the shared round key.
    before = len(_helper_log(script))
    six_preview = service.preview_share(
        project="asl",
        client="opencode",
        finding="Six finding",
        recipients=list(_SHARE_SIX_VOICES),
        principal="alpha",
    )
    six_key = six_preview["share_key"]
    six_out = service.confirm_share(six_key, consent=True, principal="alpha")
    six_calls = new_calls(before)
    six_rounds = [a for a in six_calls if a and a[0] == "round"]
    assert len(six_rounds) == 1
    assert six_rounds[0][six_rounds[0].index("--mode") + 1] == "six"
    six_round_key = six_rounds[0][six_rounds[0].index("--key") + 1]
    assert six_out["round_key"] == six_round_key
    assert six_out["round_keys"] == {
        role: six_round_key for role in _SHARE_SIX_VOICES
    }
    assert six_out["invited_to"] == list(_SHARE_SIX_VOICES)

    # Non-canonical recipient fails closed instead of silently inviting.
    before = len(_helper_log(script))
    bad_preview = service.preview_share(
        project="asl",
        client="opencode",
        finding="Bad role finding",
        recipients=["unmapped-role"],
        principal="alpha",
    )
    bad_key = bad_preview["share_key"]
    with pytest.raises(StrategyWorkspaceUnavailable) as excinfo:
        service.confirm_share(bad_key, consent=True, principal="alpha")
    assert excinfo.value.status_code == 503
    assert excinfo.value.payload.get("reason") == "delivery_failed"
    assert new_calls(before) == []
    stored = json.loads(service.state_path.read_text(encoding="utf-8"))
    assert stored["shares"][bad_key]["status"] != "confirmed"

    # Caller-provided topic_id is not relinked; an unlinked slot fails closed.
    before = len(_helper_log(script))
    with pytest.raises(RuntimeError):
        deliver(
            {
                "share_key": "sk_unlinked_topic",
                "project": "asl",
                "finding": "Existing topic finding",
                "recipients": ["astra-prime"],
                "topic_id": "topic-external-unlinked",
                "principal": "alpha",
            }
        )
    unlinked_calls = new_calls(before)
    assert not [a for a in unlinked_calls if a and a[0] in ("list", "topic")]
    assert [a for a in unlinked_calls if a and a[0] == "round"]


def test_share_canonicalizes_production_ui_recipients(tmp_path: Path) -> None:
    homes = [{"slot": project} for project in _SHARE_PROJECTS]
    script = _write_strict_strategy_helper(tmp_path, homes=homes)
    cfg = _share_cfg(tmp_path, _SHARE_STRICT_CONFIG)
    cfg.strategy_helper_cmd = [sys.executable, str(script)]
    cfg.strategy_timeout_seconds = 10
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    service = app.state.strategy_workspace

    before = len(_helper_log(script))
    preview = service.preview_share(
        project="asl",
        client="opencode",
        finding="Production UI finding",
        recipients=["astra", "neon"],
        position="amend",
        principal="alpha",
    )
    assert preview["recipients"] == ["astra", "neon"]
    key = preview["share_key"]
    out = service.confirm_share(key, consent=True, principal="alpha")
    assert out["recipients"] == ["astra", "neon"]
    assert out["invited_to"] == ["astra-asl", "neon-asl"]
    assert out["round_keys"] == {
        "astra-asl": out["round_key"],
        "neon-asl": out["round_key"],
    }
    calls = _helper_log(script)[before:]
    rounds = [a for a in calls if a and a[0] == "round"]
    assert len(rounds) == 1
    assert rounds[0][rounds[0].index("--mode") + 1] == "pair"
    assert rounds[0][rounds[0].index("--participants") + 1] == "astra-asl,neon-asl"
    joins = [a for a in calls if a and a[0] == "join"]
    assert len(joins) == 1
    assert "--role=astra-asl" in joins[0]
    statuses = {row["recipient"]: row for row in out["recipient_statuses"]}
    assert set(statuses) == {"astra-asl", "neon-asl"}
    assert statuses["astra-asl"]["slot"] == "asl:opencode"
    assert statuses["neon-asl"]["slot"] == "asl:agy"
    assert statuses["astra-asl"]["round_key"] == out["round_key"]
    assert statuses["neon-asl"]["round_key"] == out["round_key"]

    state_path = script.with_suffix(".state.json")
    state = json.loads(state_path.read_text(encoding="utf-8"))
    state["resume_captures"] = {
        out["topic_id"]: [
            {
                "role": "astra-asl",
                "round_key": out["round_key"],
                "provenance": "direct",
                "relayed_from": "",
                "headline": "Astra headline",
                "tldr": "Astra tldr",
                "SUMMARY": "Astra uppercase summary",
                "POSITION": "amend",
                "CAPTURE_KEY": "cap-prod-astra",
            },
            {
                "role": "neon-asl",
                "round_key": out["round_key"],
                "provenance": "direct",
                "relayed_from": "",
                "headline": "Neon headline",
                "tldr": "Neon tldr",
                "SUMMARY": "Neon uppercase summary",
                "POSITION": "agree",
                "CAPTURE_KEY": "cap-prod-neon",
            },
        ]
    }
    state_path.write_text(json.dumps(state), encoding="utf-8")
    read = service.read_share(key, principal="alpha")
    assert read["recipients"] == ["astra", "neon"]
    assert read["invited_to"] == ["astra-asl", "neon-asl"]
    assert read["answered_by"] == ["astra-asl", "neon-asl"]
    read_statuses = {row["recipient"]: row for row in read["recipient_statuses"]}
    assert read_statuses["astra-asl"]["reply_summary"] == "Astra uppercase summary"
    assert read_statuses["neon-asl"]["reply_summary"] == "Neon uppercase summary"

    before = len(_helper_log(script))
    canonical_preview = service.preview_share(
        project="asl",
        client="opencode",
        finding="Canonical recipient finding",
        recipients=["astra-prime"],
        principal="alpha",
    )
    canonical_out = service.confirm_share(
        canonical_preview["share_key"], consent=True, principal="alpha"
    )
    assert canonical_out["invited_to"] == ["astra-prime"]
    assert canonical_out["round_keys"] == {"astra-prime": canonical_out["round_key"]}
    canonical_rounds = [
        a for a in _helper_log(script)[before:] if a and a[0] == "round"
    ]
    assert len(canonical_rounds) == 1
    assert canonical_rounds[0][canonical_rounds[0].index("--mode") + 1] == "named"
    assert (
        canonical_rounds[0][canonical_rounds[0].index("--participants") + 1]
        == "astra-prime"
    )
    canonical_statuses = {
        row["recipient"]: row for row in canonical_out["recipient_statuses"]
    }
    assert canonical_statuses["astra-prime"]["slot"] == "prime:opencode"


def test_share_capture_falls_back_without_role_when_join_fails(tmp_path: Path) -> None:
    script = _write_strict_strategy_helper(tmp_path, homes=[{"slot": "asl"}])
    cfg = _share_cfg(tmp_path, _SHARE_STRICT_CONFIG)
    cfg.strategy_helper_cmd = [sys.executable, str(script)]
    cfg.strategy_timeout_seconds = 10
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    deliver = app.state.strategy_workspace._share_deliverer
    assert callable(deliver)

    out = deliver(
        {
            "share_key": "sk_join_fallback",
            "project": "domain-v3",
            "finding": "Fallback finding",
            "recipients": ["astra-asl"],
            "client": "opencode",
            "sender_role": "astra",
            "position": "agree",
            "app": "amaryl",
            "principal": "alpha",
        }
    )
    assert out["capture_key"] == "sk-join-fallback"
    calls = _helper_log(script)
    topics = [a for a in calls if a and a[0] == "topic"]
    assert len(topics) == 1
    assert _flag_values(topics[0], "--home") == ["asl"]
    joins = [a for a in calls if a and a[0] == "join"]
    assert len(joins) == 1
    assert "--role=astra-domain-v3" in joins[0]
    assert all(not arg.startswith("--app=") for arg in joins[0])
    captures = [a for a in calls if a and a[0] == "capture"]
    assert len(captures) == 1
    assert all(not arg.startswith("--role=") for arg in captures[0])
    assert all(not arg.startswith("--app=") for arg in captures[0])


def test_share_reader_falls_back_to_comments_on_resume_failure(tmp_path: Path) -> None:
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
if cmd == "resume":
    sys.exit(2)
if cmd == "comments":
    print(json.dumps({"comments": [
        {"role": "astra-asl", "round_key": "round-1", "body": "Independent reply"},
        {"role": "neon-asl", "body": "No round marker"},
    ]}))
""",
        encoding="utf-8",
    )
    script.chmod(0o755)
    cfg = _demo_cfg(tmp_path)
    cfg.strategy_helper_cmd = [sys.executable, str(script)]
    cfg.strategy_timeout_seconds = 10
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    reader = app.state.strategy_workspace._share_reader
    assert callable(reader)
    rows = reader({"topic_id": "topic-1", "round_key": "round-1"})
    assert [row["role"] for row in rows] == ["astra-asl", "neon-asl"]
    log_lines = [
        json.loads(line)
        for line in (tmp_path / "fake_strategy.log").read_text(encoding="utf-8").splitlines()
    ]
    assert [a[:2] for a in log_lines] == [["resume", "topic-1"], ["comments", "topic-1"]]
    assert all("--json" in a for a in log_lines)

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


def test_discover_agy_originals_preserves_real_host_timestamp_and_eligibility() -> None:
    import socket

    rows = [
        {
            "sessionId": "native-remote-0001",
            "title": "Remote strategy",
            "cwd": "/remote/workspace",
            "updatedAt": "2026-12-31T09:30:00Z",
            "host": "agy-remote.example",
        },
        {
            "sessionId": "native-fallback-0002",
            "title": "Fallback strategy",
            "cwd": "/remote/workspace",
            "updatedAt": "2026-12-30T08:15:00Z",
            "host": "native",
        },
        {
            "sessionId": "native-local-0003",
            "title": "Local strategy",
            "cwd": "/local/workspace",
            "updated_at": "2026-12-29T07:00:00Z",
            "host": "unknown",
        },
    ]
    discovered = discover_agy_originals(rows, host="agy-remote.example")
    assert [row["host"] for row in discovered] == [
        "agy-remote.example",
        "agy-remote.example",
        "agy-remote.example",
    ]
    assert [row["updated_at"] for row in discovered] == [
        "2026-12-31T09:30:00Z",
        "2026-12-30T08:15:00Z",
        "2026-12-29T07:00:00Z",
    ]
    for row in discovered:
        assert row["verified"] is True
        assert row["eligible"] is True

    local = discover_agy_originals([rows[2]])
    assert local[0]["host"] == socket.gethostname()
    assert local[0]["host"] not in {"", "native", "unknown"}
