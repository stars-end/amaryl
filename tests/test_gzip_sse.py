"""Tests for SSE-safe GZip middleware in Amaryl Web."""

from __future__ import annotations

import asyncio
import gzip
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.testclient import TestClient

from amaryl.config import BoardConfig, load_config
from amaryl.web.server import _SseSafeGZipMiddleware, create_app


def _demo_cfg(tmp_path: Path) -> BoardConfig:
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    return cfg


def test_gzip_compresses_large_json_and_skips_small_responses(tmp_path: Path) -> None:
    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    # Small payload (< 1024 bytes): not compressed
    small = client.get("/api/health", headers={"Accept-Encoding": "gzip"})
    assert small.status_code == 200
    assert small.headers.get("content-encoding") is None

    # Large payload (>= 1024 bytes): /api/board demo payload is compressed with gzip
    large = client.get("/api/board", headers={"Accept-Encoding": "gzip"})
    assert large.status_code == 200
    assert large.headers.get("content-encoding") == "gzip"
    assert "focus_now" in large.json()


def test_gzip_middleware_never_buffers_or_compresses_sse_streams() -> None:
    """Verify SSE chunks flush immediately before the stream ends, with no gzip encoding."""

    async def _run() -> None:
        inner = FastAPI()
        inner.add_middleware(_SseSafeGZipMiddleware, minimum_size=1024, compresslevel=5)

        release_second = asyncio.Event()
        first_chunk_payload = "event: snapshot\ndata: " + ("a" * 2048) + "\n\n"
        second_chunk_payload = "event: delta\ndata: done\n\n"

        @inner.get("/api/agy/sessions/demo/events")
        async def _sse_by_path() -> StreamingResponse:
            async def _gen():
                yield first_chunk_payload
                await release_second.wait()
                yield second_chunk_payload

            return StreamingResponse(_gen(), media_type="text/event-stream")

        @inner.get("/api/custom-sse")
        async def _sse_by_accept() -> StreamingResponse:
            async def _gen():
                yield first_chunk_payload
                await release_second.wait()
                yield second_chunk_payload

            return StreamingResponse(_gen(), media_type="text/event-stream")

        for path, accept in (
            ("/api/agy/sessions/demo/events", "*/*"),
            ("/api/agy/sessions/demo/events", "text/event-stream"),
            ("/api/custom-sse", "text/event-stream"),
            ("/api/custom-sse", "*/*"),
        ):
            release_second.clear()
            disconnect = asyncio.Event()
            received_start: dict | None = None
            body_chunks: list[bytes] = []
            got_first_body = asyncio.Event()

            async def receive():
                # Block like a real ASGI server until the client disconnects
                await disconnect.wait()
                return {"type": "http.disconnect"}

            async def send(message: dict):
                nonlocal received_start
                if message["type"] == "http.response.start":
                    received_start = message
                elif message["type"] == "http.response.body":
                    chunk = message.get("body", b"")
                    if chunk:
                        body_chunks.append(chunk)
                        got_first_body.set()

            scope = {
                "type": "http",
                "asgi": {"version": "3.0"},
                "http_version": "1.1",
                "method": "GET",
                "scheme": "http",
                "path": path,
                "raw_path": path.encode("ascii"),
                "query_string": b"",
                "headers": [
                    (b"accept-encoding", b"gzip"),
                    (b"accept", accept.encode("ascii")),
                ],
                "client": ("127.0.0.1", 12345),
                "server": ("127.0.0.1", 8787),
            }

            task = asyncio.create_task(inner(scope, receive, send))
            # First chunk MUST flush before release_second is ever set (proving zero buffering!)
            await asyncio.wait_for(got_first_body.wait(), timeout=2.0)
            assert received_start is not None
            hdrs = {k.decode("latin1").lower(): v.decode("latin1") for k, v in received_start["headers"]}
            assert "content-encoding" not in hdrs, f"SSE unexpectedly compressed for {path} ({accept})"
            assert "text/event-stream" in hdrs.get("content-type", "")
            assert body_chunks[0].decode("utf-8") == first_chunk_payload

            release_second.set()
            await asyncio.wait_for(task, timeout=2.0)
            combined = b"".join(body_chunks).decode("utf-8")
            assert combined == first_chunk_payload + second_chunk_payload

    asyncio.run(_run())


def test_gzip_middleware_compresses_large_asgi_response_with_valid_gzip_bytes() -> None:
    async def _run() -> None:
        inner = FastAPI()
        inner.add_middleware(_SseSafeGZipMiddleware, minimum_size=1024, compresslevel=5)

        @inner.get("/api/big")
        async def _big() -> JSONResponse:
            return JSONResponse({"data": "hello-world-" * 300})

        headers_out: dict[str, str] = {}
        body_out = bytearray()

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message: dict):
            if message["type"] == "http.response.start":
                for k, v in message["headers"]:
                    headers_out[k.decode("latin1").lower()] = v.decode("latin1")
            elif message["type"] == "http.response.body":
                body_out.extend(message.get("body", b""))

        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "GET",
            "scheme": "http",
            "path": "/api/big",
            "raw_path": b"/api/big",
            "query_string": b"",
            "headers": [(b"accept-encoding", b"gzip")],
            "client": ("127.0.0.1", 12345),
            "server": ("127.0.0.1", 8787),
        }

        await inner(scope, receive, send)
        assert headers_out.get("content-encoding") == "gzip"
        decompressed = gzip.decompress(bytes(body_out)).decode("utf-8")
        assert "hello-world-" in decompressed
        assert len(body_out) < len(decompressed) // 4

    asyncio.run(_run())


def test_spa_cache_headers_and_build_version_header(tmp_path: Path) -> None:
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text(
        '<!doctype html><html><head><meta name="amaryl-build" content="abc12345de" />'
        '<script type="module" src="/assets/index-abc12345de.js"></script></head><body></body></html>',
        encoding="utf-8",
    )
    (dist / "sw.js").write_text("const CACHE = 'amaryl-shell-abc12345de';\n", encoding="utf-8")
    (dist / "manifest.webmanifest").write_text('{"name":"Amaryl"}', encoding="utf-8")
    (dist / "assets" / "index-abc12345de.js").write_text("console.log('ok');\n", encoding="utf-8")

    cfg = _demo_cfg(tmp_path)
    app = create_app(cfg, unsafe_demo_auth=True, static_dir=dist, start_poller=False)
    client = TestClient(app)

    for path in ("/", "/sw.js", "/manifest.webmanifest", "/sessions/demo"):
        resp = client.get(path)
        assert resp.status_code == 200, path
        cc = resp.headers.get("cache-control", "")
        assert "no-cache" in cc and "no-store" in cc, (path, cc)
        assert resp.headers.get("x-amaryl-build") == "abc12345de", path

    asset = client.get("/assets/index-abc12345de.js")
    assert asset.status_code == 200
    assert "immutable" in asset.headers.get("cache-control", "")
    assert asset.headers.get("x-amaryl-build") == "abc12345de"

    health = client.get("/api/health")
    assert health.status_code == 200
    assert health.headers.get("x-amaryl-build") == "abc12345de"
    assert health.json().get("build") == "abc12345de"

