"""Focused unit tests for OpenCode V2 prompt id normalization."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest

from amaryl.opencode_native import (
    OpenCodeBadRequestError,
    OpenCodeStrategyAdapter,
    OpenCodeTarget,
    normalize_opencode_prompt_id,
    send_opencode_prompt,
)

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
