"""Hermetic tests for mobile/PWA transport helpers: gzip SSE, ETag catalogs, pools."""

from __future__ import annotations

import asyncio
import zlib
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
import httpx
import pytest

from amaryl.config import BoardConfig, load_config
from amaryl.opencode_native import (
    OPENCODE_KEEPALIVE_SECONDS,
    OpenCodeBadRequestError,
    OpenCodeCatalogCache,
    OpenCodeEventHub,
    OpenCodeNotFoundError,
    OpenCodeTarget,
    opencode_etag_matches,
    opencode_http_limits,
    validate_catalog_resource,
)
from amaryl.web.server import create_app


def _target(base: str = "http://opencode.test") -> OpenCodeTarget:
    return OpenCodeTarget(upstream_base=base, password_file=None, server_key="local")


def _demo_cfg(tmp_path: Path) -> BoardConfig:
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    return cfg


class _GzipSSEStream(httpx.AsyncByteStream):
    """Stream gzip frames with Z_SYNC_FLUSH so each SSE frame crosses the wire as it is written."""

    def __init__(self, first: bytes, second: bytes, release: asyncio.Event) -> None:
        self._first = first
        self._second = second
        self._release = release
        self._zip = zlib.compressobj(5, zlib.DEFLATED, 16 + zlib.MAX_WBITS)

    async def __aiter__(self):
        yield self._zip.compress(self._first) + self._zip.flush(zlib.Z_SYNC_FLUSH)
        await self._release.wait()
        yield self._zip.compress(self._second) + self._zip.flush(zlib.Z_FINISH)

    async def aclose(self) -> None:
        pass


def _delta_event(delta: str) -> bytes:
    payload = (
        '{"type":"session.text.delta","data":{"sessionID":"ses_gzip",'
        '"assistantMessageID":"msg_gzip","ordinal":0,"delta":"' + delta + '"}}'
    )
    return f"event: session.text.delta\ndata: {payload}\n\n".encode("utf-8")


def test_opencode_http_limits_match_60s_keepalive() -> None:
    limits = opencode_http_limits()
    assert limits.keepalive_expiry == OPENCODE_KEEPALIVE_SECONDS == 60.0
    assert limits.max_connections >= 8
    assert limits.max_keepalive_connections >= 4
    # httpx exposes the effective pool settings; confirm they are applied.
    client = httpx.AsyncClient(limits=limits)
    try:
        pool = client._transport._pool  # type: ignore[attr-defined]
        assert pool._keepalive_expiry == 60.0
    finally:
        asyncio.run(client.aclose())


def test_event_hub_requests_gzip_and_decodes_frames_incrementally() -> None:
    async def _run() -> None:
        release = asyncio.Event()
        seen_headers: list[dict[str, str]] = []

        async def handler(request: httpx.Request) -> httpx.Response:
            seen_headers.append({k.lower(): v for k, v in request.headers.items()})
            stream = _GzipSSEStream(_delta_event("HELLO"), _delta_event("SECOND"), release)
            return httpx.Response(
                200,
                headers={
                    "content-type": "text/event-stream",
                    "content-encoding": "gzip",
                },
                stream=stream,
            )

        stream_client = httpx.AsyncClient(
            transport=httpx.MockTransport(handler),
            timeout=httpx.Timeout(connect=2.0, read=None, write=2.0, pool=2.0),
        )
        hub = OpenCodeEventHub(
            stream_client,
            reconnect_initial_seconds=0.01,
            reconnect_max_seconds=0.05,
        )
        target = _target()
        try:
            queue = hub.subscribe(target)
            first = await asyncio.wait_for(queue.get(), timeout=2.0)
            assert first[1]["data"]["delta"] == "HELLO"
            assert seen_headers and seen_headers[0].get("accept-encoding") == "gzip"
            assert seen_headers[0].get("accept") == "text/event-stream"

            # The second frame must still be pending: the stream is genuinely incremental.
            with pytest.raises(asyncio.TimeoutError):
                await asyncio.wait_for(queue.get(), timeout=0.05)
            release.set()
            second = await asyncio.wait_for(queue.get(), timeout=2.0)
            assert second[1]["data"]["delta"] == "SECOND"
            await hub.unsubscribe(target, queue)
        finally:
            release.set()
            await hub.aclose()
            await stream_client.aclose()

    asyncio.run(_run())


def test_event_hub_falls_back_to_identity_when_upstream_rejects_gzip() -> None:
    async def _run() -> None:
        seen_encodings: list[str] = []

        async def handler(request: httpx.Request) -> httpx.Response:
            encoding = request.headers.get("accept-encoding", "")
            seen_encodings.append(encoding)
            if "gzip" in encoding.lower():
                return httpx.Response(406, json={"error": "gzip not supported"})
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                content=_delta_event("PLAIN"),
            )

        stream_client = httpx.AsyncClient(
            transport=httpx.MockTransport(handler),
            timeout=httpx.Timeout(connect=2.0, read=None, write=2.0, pool=2.0),
        )
        hub = OpenCodeEventHub(
            stream_client,
            reconnect_initial_seconds=0.01,
            reconnect_max_seconds=0.05,
        )
        try:
            queue = hub.subscribe(_target())
            item = await asyncio.wait_for(queue.get(), timeout=2.0)
            assert item[1]["data"]["delta"] == "PLAIN"
            assert len(seen_encodings) >= 2
            assert "gzip" in seen_encodings[0].lower()
            assert all("gzip" not in enc.lower() for enc in seen_encodings[1:])
            await hub.unsubscribe(_target(), queue)
        finally:
            await hub.aclose()
            await stream_client.aclose()

    asyncio.run(_run())


def _catalog_handler(state: dict[str, Any]):
    async def handler(request: httpx.Request) -> httpx.Response:
        state.setdefault("requests", []).append(
            {
                "path": request.url.path,
                "if_none_match": request.headers.get("if-none-match"),
                "accept_encoding": request.headers.get("accept-encoding"),
            }
        )
        path = request.url.path
        if path == "/api/config":
            etag = 'W/"cfg-1"'
            if request.headers.get("if-none-match") == etag:
                return httpx.Response(304, headers={"etag": etag})
            return httpx.Response(
                200,
                headers={"etag": etag, "content-type": "application/json"},
                content=b'{"data":{"theme":"dark"}}',
            )
        if path == "/api/model":
            return httpx.Response(
                200,
                headers={"content-type": "application/json"},
                content=b'{"data":[{"id":"m1"}]}',
            )
        if path == "/api/provider":
            return httpx.Response(
                200,
                headers={"etag": 'W/"prov-1"', "content-type": "application/json"},
                content=b'{"data":[{"id":"p1"}]}',
            )
        if path == "/api/skill":
            return httpx.Response(404, json={"error": "not found"})
        return httpx.Response(200, json={"data": []})

    return handler


def test_catalog_cache_forwards_weak_etag_and_short_circuits_304() -> None:
    async def _run() -> None:
        state: dict[str, Any] = {}
        client = httpx.AsyncClient(transport=httpx.MockTransport(_catalog_handler(state)))
        cache = OpenCodeCatalogCache(client)
        try:
            first = await cache.fetch(_target(), "config")
            assert first.status_code == 200
            assert first.etag == 'W/"cfg-1"'
            assert b'"theme":"dark"' in first.body
            assert state["requests"][0]["path"] == "/api/config"
            assert state["requests"][0]["accept_encoding"] == "gzip"

            second = await cache.fetch(_target(), "config", if_none_match='W/"cfg-1"')
            assert second.status_code == 304
            assert second.etag == 'W/"cfg-1"'
            assert second.body == b""
            # Short-circuit: no extra upstream round trip for the cached match.
            assert len(state["requests"]) == 1

            # Different ETag gets the cached body (still no upstream round trip).
            third = await cache.fetch(_target(), "config", if_none_match='W/"other"')
            assert third.status_code == 200
            assert third.body == first.body
            assert len(state["requests"]) == 1
        finally:
            await client.aclose()

    asyncio.run(_run())


def test_catalog_cache_revalidates_expired_entry_and_handles_upstream_304() -> None:
    async def _run() -> None:
        state: dict[str, Any] = {}
        client = httpx.AsyncClient(transport=httpx.MockTransport(_catalog_handler(state)))
        cache = OpenCodeCatalogCache(client, ttl_seconds=0.0)
        try:
            first = await cache.fetch(_target(), "config")
            assert first.status_code == 200
            # Expired: conditional revalidation sends If-None-Match upstream.
            not_modified = await cache.fetch(_target(), "config", if_none_match='W/"cfg-1"')
            assert not_modified.status_code == 304
            assert len(state["requests"]) == 2
            assert state["requests"][1]["if_none_match"] == 'W/"cfg-1"'

            # With no client If-None-Match, the upstream 304 still yields the cached 200 body.
            refreshed = await cache.fetch(_target(), "config")
            assert refreshed.status_code == 200
            assert b'"theme":"dark"' in refreshed.body
            assert state["requests"][2]["if_none_match"] == 'W/"cfg-1"'
        finally:
            await client.aclose()

    asyncio.run(_run())


def test_catalog_cache_synthesizes_weak_etag_when_upstream_omits_one() -> None:
    async def _run() -> None:
        state: dict[str, Any] = {}
        client = httpx.AsyncClient(transport=httpx.MockTransport(_catalog_handler(state)))
        cache = OpenCodeCatalogCache(client)
        try:
            first = await cache.fetch(_target(), "model")
            assert first.status_code == 200
            assert first.etag.startswith('W/"')
            assert opencode_etag_matches(first.etag, first.etag)
            assert opencode_etag_matches(f'W/"{first.etag[3:-1]}"', first.etag)
            second = await cache.fetch(_target(), "model", if_none_match=first.etag)
            assert second.status_code == 304
            assert len(state["requests"]) == 1
        finally:
            await client.aclose()

    asyncio.run(_run())


def test_catalog_cache_bounds_entries_and_surfaces_unsupported_resources() -> None:
    async def _run() -> None:
        state: dict[str, Any] = {}
        client = httpx.AsyncClient(transport=httpx.MockTransport(_catalog_handler(state)))
        cache = OpenCodeCatalogCache(client, max_entries=2)
        try:
            for resource in ("config", "model", "provider"):
                await cache.fetch(_target(), resource)
            assert cache.size == 2
            # config was evicted (oldest) and must refetch upstream.
            count = len(state["requests"])
            await cache.fetch(_target(), "config")
            assert len(state["requests"]) == count + 1
            assert cache.size == 2

            with pytest.raises(OpenCodeNotFoundError):
                await cache.fetch(_target(), "skill")
            with pytest.raises(OpenCodeBadRequestError):
                await cache.fetch(_target(), "sessions")
        finally:
            await client.aclose()

    asyncio.run(_run())


def test_catalog_cache_serves_stale_body_when_upstream_unreachable() -> None:
    async def _run() -> None:
        calls = 0

        async def handler(request: httpx.Request) -> httpx.Response:
            nonlocal calls
            calls += 1
            if calls == 1:
                return httpx.Response(
                    200,
                    headers={"etag": 'W/"cfg-1"', "content-type": "application/json"},
                    content=b'{"data":{"theme":"dark"}}',
                )
            raise httpx.ConnectError("upstream down", request=request)

        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        cache = OpenCodeCatalogCache(client, ttl_seconds=0.0)
        try:
            first = await cache.fetch(_target(), "config")
            assert first.status_code == 200
            stale = await cache.fetch(_target(), "config")
            assert stale.status_code == 200
            assert stale.body == first.body
            assert stale.etag == 'W/"cfg-1"'
            match = await cache.fetch(_target(), "config", if_none_match='W/"cfg-1"')
            assert match.status_code == 304
        finally:
            await client.aclose()

    asyncio.run(_run())


def test_catalog_resource_validation_is_strict() -> None:
    for resource in ("config", "model", "provider", "agent", "skill", "project", "location"):
        assert validate_catalog_resource(resource) == resource
    for bad in ("", "sessions", "../config", "config/extra"):
        with pytest.raises(OpenCodeBadRequestError):
            validate_catalog_resource(bad)


def test_web_server_catalog_route_returns_weak_etag_and_304(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    first = client.get("/api/opencode/catalog/config")
    assert first.status_code == 200
    etag = first.headers.get("etag", "")
    assert etag.startswith('W/"')
    assert "no-cache" in first.headers.get("cache-control", "")
    assert first.json()["data"]["theme"] == "demo"

    second = client.get("/api/opencode/catalog/config", headers={"If-None-Match": etag})
    assert second.status_code == 304
    assert second.content == b""
    assert second.headers.get("etag") == etag

    for resource in ("model", "provider", "agent", "skill", "project", "location"):
        resp = client.get(f"/api/opencode/catalog/{resource}")
        assert resp.status_code == 200, resource
        assert resp.headers.get("etag", "").startswith('W/"')

    bad = client.get("/api/opencode/catalog/sessions")
    assert bad.status_code == 400

    # Server's OpenCode clients use the 60s keep-alive pool limits.
    pool = app.state.opencode_client._transport._pool
    stream_pool = app.state.opencode_stream_client._transport._pool
    assert pool._keepalive_expiry == 60.0
    assert stream_pool._keepalive_expiry == 60.0
