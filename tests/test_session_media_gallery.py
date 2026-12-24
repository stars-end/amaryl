"""Session media gallery: the OpenCode session_asset index proxy, its normalization and fallbacks."""

from __future__ import annotations

import asyncio
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import threading
from typing import Any
from urllib.parse import parse_qs, urlsplit

from fastapi.testclient import TestClient
import httpx
import pytest

from amaryl import opencode_native
from amaryl.config import BoardConfig
from amaryl.web.server import create_app


def _asset(asset_id: str, **over: Any) -> dict[str, Any]:
    row = {
        "id": asset_id,
        "sessionID": "ses_media_1",
        "messageID": "msg_a1",
        "source": "tool",
        "type": "image",
        "mime": "image/png",
        "name": None,
        "key": "file:local:/fixtures/shot.png",
        "blobID": f"blob_{asset_id}",
        "path": "/fixtures/shot.png",
        "environmentID": "local",
        "bytes": 73,
        "size": {"width": 640, "height": 480},
        "time": {"created": 1733700000000, "updated": 1733700001000},
    }
    row.update(over)
    return row


def test_normalize_session_assets_keeps_only_safe_rows_and_proxies_urls() -> None:
    raw = [
        _asset("msg_a1:file:0"),
        _asset("msg_a1:file:0"),  # the same file in two slots: kept once
        _asset("msg_a1:file:1", type="document", mime="application/pdf", name=None, path="/fixtures/notes.pdf"),
        _asset("bad id with spaces"),
        _asset("msg_a1:file:2", type="spreadsheet"),  # not an asset type
        _asset("msg_a1:file:3", mime="text/html</script>"),  # unsafe mime is dropped, row kept
        _asset("msg_a1:file:4", blobID=None),  # a reply only names a file that no longer exists
        {"id": "msg_a1:file:5", "type": "video"},  # a dict that is not a valid row
        "not-a-row",
    ]
    page = opencode_native.normalize_session_assets(
        raw,
        {"next": "12.34"},
        {"image": 2, "document": 1, "video": -1, "audio": "x"},
        session_id="ses_media_1",
        server_key="local",
    )
    assert page["available"] is True
    assert page["has_more"] is True
    assert page["cursor"] == "12.34"
    assert page["counts"] == {"image": 2, "document": 1}
    ids = [a["id"] for a in page["assets"]]
    assert ids == ["msg_a1:file:0", "msg_a1:file:1", "msg_a1:file:3", "msg_a1:file:4", "msg_a1:file:5"]
    shot = page["assets"][0]
    # The browser never gets the OpenCode host's path: bytes resolve through Amaryl's blob proxy.
    assert shot["url"] == "/api/opencode/sessions/ses_media_1/assets/blob_msg_a1:file:0/content"
    assert "path" not in shot and "environmentID" not in shot
    assert shot["name"] == "shot.png"
    assert shot["created_at"] == "2024-12-08T23:20:00Z"
    assert shot["mime"] == "image/png"
    # Upstream's `size` is an image's pixel box and `bytes` its length: the gallery reserves
    # the box before a thumbnail loads and labels the length.
    assert shot["bytes"] == 73 and shot["width"] == 640 and shot["height"] == 480
    doc = page["assets"][1]
    assert doc["type"] == "document" and doc["name"] == "notes.pdf"
    assert page["assets"][2]["mime"] is None
    assert page["assets"][3]["url"] is None
    video = page["assets"][4]
    assert video["source"] == "tool" and video["name"] == "video asset" and video["created_at"] is None
    # A row with no box or length (a bare index entry) carries nulls, never invented numbers.
    assert video["bytes"] is None and video["width"] is None and video["height"] is None
    clip = opencode_native.normalize_session_assets(
        [_asset("msg_a1:file:9", type="video", mime="video/mp4", size=None, durationMs=4210)],
        None,
        None,
        session_id="ses_media_1",
        server_key="local",
    )["assets"][0]
    assert clip["duration_ms"] == 4210 and clip["width"] is None
    # A dropped row from the index without a cursor or counts pages out cleanly.
    last = opencode_native.normalize_session_assets(None, None, None, session_id="ses_media_1", server_key="local")
    assert last == {
        "session_id": "ses_media_1",
        "server": "local",
        "assets": [],
        "has_more": False,
        "cursor": None,
        "counts": {},
        "available": True,
    }


def _target(tmp_path: Path) -> tuple[opencode_native.OpenCodeTarget, Path]:
    pw_file = tmp_path / "password"
    pw_file.write_text("secret\n", encoding="utf-8")
    return (
        opencode_native.OpenCodeTarget(
            server_key="local",
            upstream_base="http://127.0.0.1:4096",
            password_file=pw_file,
        ),
        pw_file,
    )


def test_fetch_session_assets_pages_with_filters_and_cursor(tmp_path: Path) -> None:
    target, _pw = _target(tmp_path)
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        assert request.headers["authorization"] == "Basic " + base64.b64encode(b"opencode:secret").decode()
        page_no = parse_qs(urlsplit(str(request.url)).query, keep_blank_values=True).get("cursor", [""])[0]
        if page_no == "7.7":
            return httpx.Response(200, json={"data": [_asset("msg_a1:file:9")], "cursor": {"next": None}})
        return httpx.Response(
            200,
            json={
                "data": [_asset("msg_a1:file:0"), _asset("msg_a1:file:1")],
                "cursor": {"next": "7.7"},
                "counts": {"image": 3, "video": 0, "audio": 0, "document": 0},
            },
        )

    async def _run() -> list[dict[str, Any]]:
        transport = httpx.MockTransport(handler)
        async with httpx.AsyncClient(transport=transport) as client:
            first = await opencode_native.fetch_opencode_session_assets(
                client, target, "ses_media_1", types=("image", "video"), limit=2, counts=True
            )
            second = await opencode_native.fetch_opencode_session_assets(
                client, target, "ses_media_1", types=("image", "video"), limit=2, cursor=first["cursor"]
            )
            return [first, second]

    first, second = asyncio.run(_run())
    assert urlsplit(seen[0]).path == "/api/experimental/session/ses_media_1/asset"
    q0 = parse_qs(urlsplit(seen[0]).query)
    assert q0["limit"] == ["2"] and q0["order"] == ["desc"] and q0["counts"] == ["true"]
    assert q0["type"] == ["image", "video"] and "cursor" not in q0
    assert first["assets"][0]["id"] == "msg_a1:file:0"
    assert first["has_more"] is True and first["cursor"] == "7.7"
    assert first["counts"] == {"image": 3, "video": 0, "audio": 0, "document": 0}
    q1 = parse_qs(urlsplit(seen[1]).query)
    assert q1["cursor"] == ["7.7"]
    # A cursor page must repeat the filters it was minted with, never the type list again.
    assert "type" not in q1 and q1["limit"] == ["2"] and q1["order"] == ["desc"]
    assert second["assets"][0]["id"] == "msg_a1:file:9"
    assert second["has_more"] is False and second["cursor"] is None


@pytest.mark.parametrize(
    ("status", "expected_status"),
    [(404, 404), (405, 405), (503, 503), (501, 501), (401, 401)],
)
def test_fetch_session_assets_falls_back_when_the_index_is_missing_or_off(
    tmp_path: Path, status: int, expected_status: int
) -> None:
    """404: an older server without the route. 503: the session_asset flag is off. 401: bad auth upstream."""
    target, _pw = _target(tmp_path)

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(status, json={"error": "SessionNotFoundError"})

    async def _run() -> dict[str, Any]:
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await opencode_native.fetch_opencode_session_assets(client, target, "ses_media_1")

    page = asyncio.run(_run())
    assert page == opencode_native.unavailable_session_assets("ses_media_1", "local", expected_status)
    assert page["available"] is False and page["assets"] == [] and page["status"] == expected_status


def test_fetch_session_assets_raises_typed_errors(tmp_path: Path) -> None:
    target, _pw = _target(tmp_path)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/ses_bad_1/asset"):
            return httpx.Response(400, json={"message": "Expected SessionAsset.Type"})
        return httpx.Response(200, text="<html>not json</html>")

    async def _run() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            with pytest.raises(opencode_native.OpenCodeUpstreamError) as bad:
                await opencode_native.fetch_opencode_session_assets(client, target, "ses_bad_1", types=("sheet",))
            assert bad.value.status_code == 400
            with pytest.raises(opencode_native.OpenCodeUpstreamError):
                await opencode_native.fetch_opencode_session_assets(client, target, "ses_media_1")
            with pytest.raises(opencode_native.OpenCodeBadRequestError):
                await opencode_native.fetch_opencode_session_assets(client, target, "not a session")

    asyncio.run(_run())


def test_fetch_blob_content_proxies_bytes_with_a_safe_media_type(tmp_path: Path) -> None:
    target, _pw = _target(tmp_path)
    png = bytes.fromhex("89504e470d0a1a0a")

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/experimental/blob/blob_1/content"
        return httpx.Response(200, content=png, headers={"content-type": "image/png; charset=binary"})

    def html_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text="<script>alert(1)</script>", headers={"content-type": "text/html"})

    async def _run() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            content, mime = await opencode_native.fetch_opencode_blob_content(client, target, "ses_media_1", "blob_1")
            assert content == png and mime == "image/png"
        async with httpx.AsyncClient(transport=httpx.MockTransport(html_handler)) as client:
            with pytest.raises(opencode_native.OpenCodeUpstreamError):
                await opencode_native.fetch_opencode_blob_content(client, target, "ses_media_1", "blob_1")
            with pytest.raises(opencode_native.OpenCodeBadRequestError):
                await opencode_native.fetch_opencode_blob_content(client, target, "ses_media_1", "../etc/passwd")

    asyncio.run(_run())


def test_fetch_blob_content_caps_the_bytes_it_buffers(tmp_path: Path) -> None:
    """A blob is streamed under a byte cap: one byte past the cap is refused with a 413, never buffered."""
    target, _pw = _target(tmp_path)
    cap = opencode_native.MAX_ASSET_CONTENT_BYTES
    assert cap == 40 * 1024 * 1024
    seen: list[str] = []

    class OverCapStream(httpx.AsyncByteStream):
        """Chunked body with no length: more than the cap is offered, a bounded read must refuse it."""

        async def __aiter__(self):
            block = b"\x00" * (4 * 1024 * 1024)
            for _ in range((cap // len(block)) + 2):
                yield block

    class EndlessStream(httpx.AsyncByteStream):
        """A body that never ends: the reader must stop pulling at the cap and release the stream."""

        def __init__(self) -> None:
            self.served = 0
            self.closed = False

        async def __aiter__(self):
            block = b"\x00" * (64 * 1024)
            while True:
                self.served += len(block)
                yield block

        async def aclose(self) -> None:
            self.closed = True

    endless = EndlessStream()

    class CutStream(httpx.AsyncByteStream):
        """A body the upstream cuts off after its first chunk (a truncated chunked read)."""

        async def __aiter__(self):
            yield b"\x89PNG\r\n\x1a\n"
            raise httpx.RemoteProtocolError("peer closed connection without sending the full body")

    def handler(request: httpx.Request) -> httpx.Response:
        name = request.url.path.rsplit("/", 2)[1]
        seen.append(name)
        if name == "blob_endless":
            return httpx.Response(200, stream=endless, headers={"content-type": "image/png"})
        if name == "blob_cut_midbody":
            return httpx.Response(200, stream=CutStream(), headers={"content-type": "image/png"})
        if name == "blob_bad_encoding":
            return httpx.Response(
                200,
                content=b"not gzip",
                headers={"content-type": "image/png", "content-encoding": "gzip"},
            )
        if name == "blob_at_cap":
            # Exactly the cap is still one asset.
            return httpx.Response(200, content=b"\x01" * cap, headers={"content-type": "image/png"})
        if name == "blob_over_cap":
            return httpx.Response(200, stream=OverCapStream(), headers={"content-type": "image/png"})
        if name == "blob_declared_huge":
            # A declared length past the cap is refused before a byte of the body is read.
            return httpx.Response(200, headers={"content-type": "image/png", "content-length": str(cap + 1)})
        raise AssertionError(f"unexpected blob {name}")

    async def _run() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            content, mime = await opencode_native.fetch_opencode_blob_content(client, target, "ses_media_1", "blob_at_cap")
            assert len(content) == cap and mime == "image/png"
            with pytest.raises(opencode_native.OpenCodeUpstreamError) as streamed:
                await opencode_native.fetch_opencode_blob_content(client, target, "ses_media_1", "blob_over_cap")
            assert streamed.value.status_code == 413
            with pytest.raises(opencode_native.OpenCodeUpstreamError) as declared:
                await opencode_native.fetch_opencode_blob_content(client, target, "ses_media_1", "blob_declared_huge")
            assert declared.value.status_code == 413
            # The body is read by Amaryl itself now, so an upstream that dies mid-stream is a
            # reachable failure: it must resolve to the same clean "unavailable" as a server that
            # never answered, never escape as a raw transport error (a 500).
            with pytest.raises(opencode_native.OpenCodeUnavailableError):
                await opencode_native.fetch_opencode_blob_content(client, target, "ses_media_1", "blob_cut_midbody")
            # A body whose claimed compression cannot be decoded fails the same way.
            with pytest.raises(opencode_native.OpenCodeUnavailableError):
                await opencode_native.fetch_opencode_blob_content(client, target, "ses_media_1", "blob_bad_encoding")
            # The cap is a bound on memory, not only on the status: against a body that never ends
            # the reader pulls no more than one chunk past the cap, then releases the stream.
            with pytest.raises(opencode_native.OpenCodeUpstreamError) as endless_refused:
                await opencode_native.fetch_opencode_blob_content(client, target, "ses_media_1", "blob_endless")
            assert endless_refused.value.status_code == 413

    asyncio.run(_run())
    assert seen == [
        "blob_at_cap",
        "blob_over_cap",
        "blob_declared_huge",
        "blob_cut_midbody",
        "blob_bad_encoding",
        "blob_endless",
    ]
    assert cap < endless.served <= cap + 1024 * 1024, f"pulled {endless.served} bytes from an endless body (cap {cap})"
    assert endless.closed, "the upstream stream was not released once the cap was crossed"


# --- Route-level: the auth guard, the demo fallback and the proxied headers -------------------


def _make_media_server(*, asset_status: int) -> tuple[ThreadingHTTPServer, threading.Thread, list[dict[str, Any]]]:
    recorded: list[dict[str, Any]] = []

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send(self, code: int, body: bytes, content_type: str) -> None:
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            if body:
                self.wfile.write(body)

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            recorded.append({"path": self.path, "auth": self.headers.get("Authorization", "")})
            if path == "/api/session/active":
                return self._send(200, b'{"data": {}}', "application/json")
            if path.endswith("/asset"):
                return self._send(asset_status, b'{"data": []}', "application/json")
            if path.endswith("/blob_svg_1/content"):
                return self._send(200, b"<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>", "image/svg+xml")
            if path.endswith("/blob_huge_nolen/content"):
                # Chunked, no Content-Length: more than the cap ever reaches the socket, so only a
                # bounded read can end this request cheaply.
                return self._send_chunked_over_cap()
            if path.endswith("/blob_cut/content"):
                return self._send_cut_mid_body()
            if path.endswith("/content"):
                return self._send(200, b"\x89PNG\r\n\x1a\n", "image/png")
            return self._send(404, b'{"error": "not found"}', "application/json")

        def _send_chunked_over_cap(self) -> None:
            cap = opencode_native.MAX_ASSET_CONTENT_BYTES
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            block = b"\x00" * (1024 * 1024)
            try:
                for _ in range((cap // len(block)) + 3):
                    self.wfile.write(f"{len(block):x}\r\n".encode("ascii") + block + b"\r\n")
                self.wfile.write(b"0\r\n\r\n")
            except (BrokenPipeError, ConnectionResetError):
                # Expected: the proxy closes the connection as soon as it crosses the cap.
                pass

        def _send_cut_mid_body(self) -> None:
            # One chunk, then the socket closes with no terminating chunk: an upstream that dies
            # while it is still sending.
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            self.wfile.write(b"8\r\n\x89PNG\r\n\x1a\n\r\n")
            self.wfile.flush()
            self.close_connection = True
            try:
                self.connection.shutdown(1)
            except OSError:
                pass

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, thread, recorded


def _stub_whois(_ip: str) -> dict[str, Any]:
    return {"Node": {"Key": "nodekey:test-1"}, "UserProfile": {"LoginName": "owner@example.com"}}


_PEER_HEADERS = {"X-Forwarded-For": "192.0.2.50"}


def _app_for(tmp_path: Path, upstream: ThreadingHTTPServer, password: str | None) -> Any:
    pw_file: Path | None = None
    if password is not None:
        pw_file = tmp_path / "oc.pw"
        pw_file.write_text(f"{password}\n", encoding="utf-8")
    cfg = BoardConfig(
        demo=False,
        agy_enabled=False,
        credential_file=tmp_path / "board-token",
        web_webauthn_file=tmp_path / "webauthn.json",
        web_session_server=f"http://127.0.0.1:{upstream.server_port}",
        web_session_password_file=pw_file,
        web_allowed_node_keys=["nodekey:test-1"],
    )
    return create_app(cfg, unsafe_demo_auth=False, start_poller=False, whois_fn=_stub_whois)


def test_assets_route_requires_a_caller(tmp_path: Path) -> None:
    cfg = BoardConfig(demo=True, credential_file=tmp_path / "board-token", web_webauthn_file=tmp_path / "webauthn.json")
    app = create_app(cfg, unsafe_demo_auth=False, start_poller=False)
    with TestClient(app) as client:
        # No caller identity: the same guard the other OpenCode session routes sit behind.
        assert client.get("/api/opencode/sessions/ses_media_1/assets").status_code in (401, 403)
        assert client.get("/api/opencode/sessions/ses_media_1/assets/blob_1/content").status_code in (401, 403)


def test_assets_route_serves_an_empty_fallback_page_in_demo(tmp_path: Path) -> None:
    cfg = BoardConfig(demo=True, credential_file=tmp_path / "board-token", web_webauthn_file=tmp_path / "webauthn.json")
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        res = client.get("/api/opencode/sessions/ses_media_1/assets")
        assert res.status_code == 200
        assert res.headers["cache-control"] == "private, no-store"
        assert res.json() == {
            "session_id": "ses_media_1",
            "server": "local",
            "assets": [],
            "has_more": False,
            "cursor": None,
            "counts": {},
            "available": False,
            "status": 404,
        }
        assert client.get("/api/opencode/sessions/ses_media_1/assets").status_code == 200


def test_assets_route_rejects_bad_input_before_calling_upstream(tmp_path: Path) -> None:
    srv, thread, recorded = _make_media_server(asset_status=200)
    try:
        app = _app_for(tmp_path, srv, password=None)
        with TestClient(app, headers=_PEER_HEADERS) as client:
            assert client.get("/api/opencode/sessions/not%20a%20session/assets").status_code == 400
            assert client.get("/api/opencode/sessions/ses_media_1/assets", params={"cursor": "x" * 65}).status_code == 400
            assert client.get("/api/opencode/sessions/ses_media_1/assets/not%20a%20blob/content").status_code == 400
        assert recorded == []
    finally:
        srv.shutdown()
        thread.join(timeout=3)


def test_assets_route_normalizes_upstream_pages_and_blob_headers(tmp_path: Path) -> None:
    srv, thread, recorded = _make_media_server(asset_status=200)
    try:
        app = _app_for(tmp_path, srv, password="route-secret")
        with TestClient(app, headers=_PEER_HEADERS) as client:
            res = client.get(
                "/api/opencode/sessions/ses_media_1/assets",
                params=[("type", "image"), ("type", "sheet"), ("type", "video"), ("order", "asc"), ("counts", "true"), ("limit", 5)],
            )
            assert res.status_code == 200, res.text
            body = res.json()
            assert body["available"] is True and body["assets"] == [] and body["session_id"] == "ses_media_1"
            asset_call = [r for r in recorded if r["path"].startswith("/api/experimental/session/ses_media_1/asset")][0]
            query = parse_qs(urlsplit(asset_call["path"]).query)
            # Unknown types never reach upstream; the valid ones do, deduplicated and in a stable order.
            assert query["type"] == ["image", "video"]
            assert query["order"] == ["asc"] and query["limit"] == ["5"] and query["counts"] == ["true"]
            assert asset_call["auth"] == "Basic " + base64.b64encode(b"opencode:route-secret").decode()

            blob = client.get("/api/opencode/sessions/ses_media_1/assets/blob_1/content")
            assert blob.status_code == 200
            assert blob.content == b"\x89PNG\r\n\x1a\n"
            assert blob.headers["content-type"] == "image/png"
            assert blob.headers["x-content-type-options"] == "nosniff"
            assert blob.headers["cache-control"] == "private, max-age=3600"
            # Served inline and same-origin, and a blob may be SVG: sandboxed like an artifact frame.
            assert blob.headers["content-security-policy"] == "sandbox; default-src 'none'"
            assert recorded[-1]["path"] == "/api/experimental/blob/blob_1/content"
            # An SVG asset (scriptable when navigated to) goes out with the same sandbox.
            svg = client.get("/api/opencode/sessions/ses_media_1/assets/blob_svg_1/content")
            assert svg.status_code == 200 and svg.headers["content-type"] == "image/svg+xml"
            assert svg.headers["content-security-policy"] == "sandbox; default-src 'none'"
            # A blob larger than the cap, streamed chunked with no length, is refused with a 413 (a
            # clean error) rather than buffered until the process runs out of memory.
            huge = client.get("/api/opencode/sessions/ses_media_1/assets/blob_huge_nolen/content")
            assert huge.status_code == 413, huge.text[:200]
            # An upstream that dies mid-body is the same "cannot reach" as one that never answered:
            # a clean 503, never a 500 from a raw transport error escaping the streaming read.
            cut = client.get("/api/opencode/sessions/ses_media_1/assets/blob_cut/content")
            assert cut.status_code == 503, (cut.status_code, cut.text[:200])
    finally:
        srv.shutdown()
        thread.join(timeout=3)


@pytest.mark.parametrize("asset_status", [404, 503])
def test_assets_route_maps_a_missing_or_disabled_index_to_a_fallback_page(tmp_path: Path, asset_status: int) -> None:
    srv, thread, recorded = _make_media_server(asset_status=asset_status)
    try:
        app = _app_for(tmp_path, srv, password=None)
        with TestClient(app, headers=_PEER_HEADERS) as client:
            res = client.get("/api/opencode/sessions/ses_media_1/assets")
            assert res.status_code == 200, res.text
            assert res.json()["available"] is False and res.json()["status"] == asset_status
            assert len([r for r in recorded if r["path"].startswith("/api/experimental/")]) == 1
    finally:
        srv.shutdown()
        thread.join(timeout=3)
