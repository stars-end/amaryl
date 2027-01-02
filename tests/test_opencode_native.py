"""Focused unit tests for OpenCode V2 prompt id normalization."""

from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from amaryl.config import load_config
from amaryl.opencode_client import basic_auth_header
from amaryl.opencode_native import (
    OpenCodeBadRequestError,
    OpenCodeSecurityError,
    OpenCodeStrategyAdapter,
    OpenCodeTarget,
    OpenCodeUnavailableError,
    normalize_opencode_prompt_id,
    send_opencode_prompt,
    strategy_opencode_target,
)
from amaryl.session_identity import StrategyIsolationError

TARGET = OpenCodeTarget(
    upstream_base="http://opencode.invalid",
    password_file=None,
    server_key="local",
    kind="strategy",
)
SID = "ses_demo1"
HK1_ID = "hk1_" + "a1b2c3d4" * 4


def _mock_client(seen: list[dict[str, Any]]) -> httpx.AsyncClient:
    def handler(request: httpx.Request) -> httpx.Response:
        payload = json.loads(request.content.decode("utf-8")) if request.content else None
        seen.append({"method": request.method, "path": request.url.path, "json": payload})
        if request.method == "POST" and request.url.path.endswith("/prompt"):
            return httpx.Response(200, json={"id": "msg_reply1"})
        return httpx.Response(200, json={"data": {}})

    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


def test_normalize_prompt_id_helper() -> None:
    assert normalize_opencode_prompt_id(HK1_ID) == f"msg_{HK1_ID}"
    assert normalize_opencode_prompt_id("msg_demo1") == "msg_demo1"
    assert normalize_opencode_prompt_id("msg_hk1_demo") == "msg_hk1_demo"
    assert normalize_opencode_prompt_id("") == ""
    assert normalize_opencode_prompt_id("   ") == ""
    with pytest.raises(OpenCodeBadRequestError):
        normalize_opencode_prompt_id("hk1_/bad")
    with pytest.raises(OpenCodeBadRequestError):
        normalize_opencode_prompt_id("a" * 125)


def test_send_prompt_normalizes_hk1_id() -> None:
    seen: list[dict[str, Any]] = []

    async def run() -> None:
        async with _mock_client(seen) as client:
            await send_opencode_prompt(client, TARGET, SID, text="hello", id=HK1_ID)

    _run(run())
    assert len(seen) == 1
    assert seen[0]["path"] == f"/api/session/{SID}/prompt"
    assert seen[0]["json"]["id"] == f"msg_{HK1_ID}"
    assert seen[0]["json"]["text"] == "hello"


def test_send_prompt_normalizes_hk1_message_id() -> None:
    seen: list[dict[str, Any]] = []

    async def run() -> None:
        async with _mock_client(seen) as client:
            await send_opencode_prompt(client, TARGET, SID, text="hello", message_id=HK1_ID)

    _run(run())
    assert len(seen) == 1
    assert seen[0]["json"]["id"] == f"msg_{HK1_ID}"


def test_adapter_send_prompt_normalizes_hk1_idempotency_key() -> None:
    seen: list[dict[str, Any]] = []

    async def run() -> None:
        async with _mock_client(seen) as client:
            adapter = OpenCodeStrategyAdapter(client, target=TARGET)
            await adapter.send_prompt(
                None,
                SID,
                text="hello",
                idempotency_key=HK1_ID,
                delivery="queue",
            )

    _run(run())
    assert len(seen) == 1
    assert seen[0]["path"] == f"/api/session/{SID}/prompt"
    assert seen[0]["json"]["id"] == f"msg_{HK1_ID}"
    assert seen[0]["json"]["delivery"] == "queue"


def test_send_prompt_preserves_existing_msg_prefix() -> None:
    for existing in ("msg_demo1", "msg_hk1_demo"):
        seen: list[dict[str, Any]] = []

        async def run(value: str = existing) -> None:
            async with _mock_client(seen) as client:
                await send_opencode_prompt(client, TARGET, SID, text="hello", id=value)

        _run(run())
        assert len(seen) == 1
        assert seen[0]["json"]["id"] == existing
        assert not seen[0]["json"]["id"].startswith("msg_msg_")


def test_send_prompt_omits_empty_id() -> None:
    for kwargs in ({}, {"id": ""}, {"message_id": ""}):
        seen: list[dict[str, Any]] = []

        async def run(extra: dict[str, str] = kwargs) -> None:
            async with _mock_client(seen) as client:
                await send_opencode_prompt(client, TARGET, SID, text="hello", **extra)

        _run(run())
        assert len(seen) == 1
        assert "id" not in seen[0]["json"]


@pytest.mark.parametrize("bad_id", ["hk1_/bad", "bad id!", "a" * 125, "a" * 128])
def test_send_prompt_rejects_invalid_or_overlong_id_without_request(bad_id: str) -> None:
    seen: list[dict[str, Any]] = []

    async def run() -> None:
        async with _mock_client(seen) as client:
            with pytest.raises(OpenCodeBadRequestError):
                await send_opencode_prompt(client, TARGET, SID, text="hello", id=bad_id)

    _run(run())
    assert seen == []


def _write_strategy_config(tmp_path: Path, *, service_json: str = "service.json") -> Path:
    path = tmp_path / "config.toml"
    path.write_text(
        f"""
[participants.strategy-analyst]
kind = "strategy"
display = "Strategy Analyst"

[targets.strategy-analyst]
kind = "strategy"
service_json = "{service_json}"
""",
        encoding="utf-8",
    )
    return path


def _write_service_json(path: Path, *, url: str, password: str | None = "pw-one") -> None:
    payload: dict[str, Any] = {"id": "svc-1", "version": "2.6.7", "url": url, "pid": 1234}
    if password is not None:
        payload["password"] = password
    path.write_text(json.dumps(payload), encoding="utf-8")


def _base_cfg(tmp_path: Path) -> Any:
    cfg = load_config(_write_strategy_config(tmp_path), demo=True)
    cfg.demo = False
    cfg.state_dir = tmp_path / "state"
    cfg.web_session_server = "http://127.0.0.1:4096"
    return cfg


def test_service_json_strategy_target_reads_dynamic_url_and_password(tmp_path: Path) -> None:
    cfg = _base_cfg(tmp_path)
    service_path = tmp_path / "service.json"
    _write_service_json(service_path, url="http://127.0.0.1:4100", password="pw-one")

    assert cfg.targets["strategy-analyst"].kind == "strategy"
    assert cfg.targets["strategy-analyst"].service_json == service_path
    assert cfg.target_service_json == {"strategy-analyst": service_path}

    target = strategy_opencode_target(cfg, target_name="strategy-analyst")
    assert target.upstream_base == "http://127.0.0.1:4100"
    assert target.password_file is None
    assert target.password == "pw-one"
    assert target.server_key == "local"
    assert target.kind == "strategy"
    assert target.is_strategy is True
    assert target.service_json == service_path
    expected = "Basic " + base64.b64encode(b"opencode:pw-one").decode("ascii")
    assert target.auth_headers() == {"Authorization": expected}
    assert "pw-one" not in repr(target)

    # The descriptor is re-read on each resolution: rotated password and port apply.
    _write_service_json(service_path, url="http://127.0.0.1:4101", password="pw-two")
    rotated = strategy_opencode_target(cfg, target_name="strategy-analyst")
    assert rotated.upstream_base == "http://127.0.0.1:4101"
    assert rotated.password == "pw-two"
    assert rotated.auth_headers()["Authorization"] == "Basic " + base64.b64encode(
        b"opencode:pw-two"
    ).decode("ascii")


def test_basic_auth_header_inline_password_uses_fixed_opencode_username() -> None:
    header = basic_auth_header(password="secret")
    assert header == "Basic " + base64.b64encode(b"opencode:secret").decode("ascii")
    assert basic_auth_header(password="") == "Basic " + base64.b64encode(b"opencode:").decode("ascii")
    assert basic_auth_header() is None


def test_service_json_strategy_target_rejects_execution_and_unsafe_endpoints(
    tmp_path: Path,
) -> None:
    cfg = _base_cfg(tmp_path)
    service_path = tmp_path / "service.json"

    for url in ("http://127.0.0.1:4096", "http://127.0.0.1:4097"):
        _write_service_json(service_path, url=url)
        with pytest.raises(StrategyIsolationError):
            strategy_opencode_target(cfg, target_name="strategy-analyst")

    for url in (
        "http://example.com:4100",
        "http://127.0.0.1:4100/path",
        "http://127.0.0.1",
        "not-a-url",
    ):
        _write_service_json(service_path, url=url)
        with pytest.raises(OpenCodeSecurityError):
            strategy_opencode_target(cfg, target_name="strategy-analyst")

    # Worker-pool hosts/URLs stay execution-only.
    pool_state = tmp_path / "hosts.json"
    pool_state.write_text(
        json.dumps(
            {
                "hosts": {
                    "worker1": {
                        "name": "worker1",
                        "url": "http://127.0.0.1:4100",
                        "state": "ACTIVE",
                        "healthy": True,
                    }
                }
            }
        ),
        encoding="utf-8",
    )
    cfg.web_worker_pool_state = pool_state
    _write_service_json(service_path, url="http://127.0.0.1:4100")
    with pytest.raises(StrategyIsolationError):
        strategy_opencode_target(cfg, target_name="strategy-analyst")
    _write_service_json(service_path, url="http://127.0.0.1:4102")
    with pytest.raises(StrategyIsolationError):
        strategy_opencode_target(cfg, target_name="strategy-analyst", pool_host="worker1")
    with pytest.raises(StrategyIsolationError):
        strategy_opencode_target(cfg, target_name="strategy-analyst", server="worker1")

    # A configured Execution server on the same origin also blocks reuse.
    cfg.web_worker_pool_state = None
    cfg.web_session_server = "http://127.0.0.1:4103"
    _write_service_json(service_path, url="http://127.0.0.1:4103")
    with pytest.raises(StrategyIsolationError):
        strategy_opencode_target(cfg, target_name="strategy-analyst")


def test_service_json_strategy_target_fails_closed_on_bad_descriptor(tmp_path: Path) -> None:
    cfg = _base_cfg(tmp_path)
    service_path = tmp_path / "service.json"

    with pytest.raises(OpenCodeUnavailableError):
        strategy_opencode_target(cfg, target_name="strategy-analyst")

    service_path.write_text("{not json", encoding="utf-8")
    with pytest.raises(OpenCodeUnavailableError):
        strategy_opencode_target(cfg, target_name="strategy-analyst")

    service_path.write_text(json.dumps(["not", "an", "object"]), encoding="utf-8")
    with pytest.raises(OpenCodeUnavailableError):
        strategy_opencode_target(cfg, target_name="strategy-analyst")

    _write_service_json(service_path, url="http://127.0.0.1:4100", password=None)
    service_path.write_text(
        json.dumps({"id": "svc-1", "version": "2.6.7", "url": "http://127.0.0.1:4100", "pid": -1}),
        encoding="utf-8",
    )
    with pytest.raises(OpenCodeUnavailableError):
        strategy_opencode_target(cfg, target_name="strategy-analyst")

    service_path.write_text(
        json.dumps(
            {
                "id": "svc-1",
                "version": "2.6.7",
                "url": "http://127.0.0.1:4100",
                "pid": 1,
                "password": 42,
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(OpenCodeSecurityError):
        strategy_opencode_target(cfg, target_name="strategy-analyst")


def test_service_json_strategy_target_upstream_override_rules(tmp_path: Path) -> None:
    cfg = _base_cfg(tmp_path)
    service_path = tmp_path / "service.json"
    _write_service_json(service_path, url="http://127.0.0.1:4100")

    assert (
        strategy_opencode_target(
            cfg, target_name="strategy-analyst", upstream_base="http://127.0.0.1:4100"
        ).upstream_base
        == "http://127.0.0.1:4100"
    )
    assert (
        strategy_opencode_target(
            cfg, target_name="strategy-analyst", server="http://127.0.0.1:4100"
        ).upstream_base
        == "http://127.0.0.1:4100"
    )
    with pytest.raises(StrategyIsolationError):
        strategy_opencode_target(
            cfg, target_name="strategy-analyst", upstream_base="http://127.0.0.1:4096"
        )
    with pytest.raises(OpenCodeSecurityError):
        strategy_opencode_target(
            cfg, target_name="strategy-analyst", upstream_base="http://127.0.0.1:4101"
        )
    with pytest.raises(OpenCodeSecurityError):
        strategy_opencode_target(
            cfg, target_name="strategy-analyst", upstream_base="http://example.com:4100"
        )


def test_config_rejects_service_json_on_execution_or_invalid_values(tmp_path: Path) -> None:
    for index, body in enumerate(
        (
            '[targets.atlas]\nkind = "execution"\nservice_json = "service.json"\n',
            '[targets.atlas]\nservice_json = "service.json"\n',
            '[targets.strategy-analyst]\nkind = "strategy"\nservice_json = ""\n',
            '[targets.strategy-analyst]\nkind = "strategy"\nservice_json = 7\n',
            '[targets.strategy-analyst]\nkind = "strategy"\nservice_json = "bad\\u0000path"\n',
        )
    ):
        path = tmp_path / f"bad-{index}.toml"
        path.write_text(body, encoding="utf-8")
        with pytest.raises(Exception):
            load_config(path, demo=True)


def test_config_resolves_relative_and_tilde_service_json_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = _write_strategy_config(tmp_path, service_json="nested/service.json")
    cfg = load_config(path, demo=True)
    assert cfg.target_service_json["strategy-analyst"] == tmp_path / "nested" / "service.json"

    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    path = tmp_path / "tilde.toml"
    path.write_text(
        """
[targets.strategy-analyst]
kind = "strategy"
service_json = "~/.local/state/opencode/service.json"
""",
        encoding="utf-8",
    )
    cfg = load_config(path, demo=True)
    assert cfg.target_service_json["strategy-analyst"] == (
        home / ".local" / "state" / "opencode" / "service.json"
    )
