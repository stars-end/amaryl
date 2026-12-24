"""Voice proxy: strict audio MIME/size bounds, the OpenCode speech/transcription
forwarding, and the graceful 503 degradation when the endpoints are missing.

Covers amaryl/audio.py (pure validation and the upstream mapping) and the three
/api/audio/* routes (what the composer's mic and the Listen button call).
"""

from __future__ import annotations

import asyncio
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import logging
from pathlib import Path
import threading
from typing import Any

from fastapi.testclient import TestClient
import httpx
import pytest

from amaryl import audio
from amaryl.audio import (
    ALLOWED_AUDIO_MIMES,
    MAX_AUDIO_BYTES,
    AudioError,
    AudioTooLargeError,
    AudioUnavailableError,
    AudioUpload,
    _extract_transcript,
    audio_capabilities,
    normalize_audio_mime,
    read_audio_body,
    synthesize_speech,
    transcribe_audio,
    validate_language,
    validate_speech_text,
)
from amaryl.config import BoardConfig
from amaryl.opencode_client import clear_password_cache
from amaryl.opencode_native import OpenCodeTarget
from amaryl.web.server import create_app, notify_app_shutdown


_PEER_HEADERS = {"X-Forwarded-For": "192.0.2.50"}


def _stub_whois(_ip: str) -> dict[str, Any]:
    return {"Node": {"Key": "nodekey:test-1"}, "UserProfile": {"LoginName": "owner@example.com"}}


# --- Pure validation -----------------------------------------------------------


@pytest.mark.parametrize(
    "ctype, expected",
    [
        ("audio/webm", "audio/webm"),
        ("audio/webm;codecs=opus", "audio/webm"),
        ("AUDIO/OGG", "audio/ogg"),
        ("audio/mp4", "audio/mp4"),
        ("audio/x-wav", "audio/wav"),
        ("audio/wave", "audio/wav"),
        ("audio/mp3", "audio/mpeg"),
        ("audio/mpeg", "audio/mpeg"),
        ("video/webm", None),
        ("application/octet-stream", None),
        ("text/plain", None),
        ("audio/", None),
        ("", None),
        (None, None),
        ("audio/webm; boundary=x y z", "audio/webm"),
        ("audio/webm extra", None),
    ],
)
def test_normalize_audio_mime_is_a_strict_allowlist(ctype: str | None, expected: str | None) -> None:
    assert normalize_audio_mime(ctype) == expected


def test_every_allowed_mime_normalizes_to_itself() -> None:
    for mime in ALLOWED_AUDIO_MIMES:
        assert normalize_audio_mime(mime) in ALLOWED_AUDIO_MIMES


def test_validate_language_accepts_bcp47_and_rejects_junk() -> None:
    assert validate_language("") == ""
    assert validate_language(None) == ""
    assert validate_language(" en ") == "en"
    assert validate_language("pt-BR") == "pt-BR"
    assert validate_language("zh-Hans-CN") == "zh-Hans-CN"
    for bad in ("e", "english!", "en;drop", "a" * 40, "en_US"):
        with pytest.raises(AudioError):
            validate_language(bad)
    # A non-string (a malformed query) reads as absent, never as an error.
    assert validate_language(7) == ""


def test_validate_speech_text_strips_caps_and_rejects_empty() -> None:
    assert validate_speech_text("  hello  ") == "hello"
    with pytest.raises(AudioError):
        validate_speech_text("   ")
    with pytest.raises(AudioError):
        validate_speech_text(None)
    assert len(validate_speech_text("x" * 10_000)) == audio.MAX_SPEECH_CHARS


@pytest.mark.parametrize(
    "payload, expected",
    [
        ({"data": {"text": " Hello "}}, "Hello"),
        ({"text": "Hello"}, "Hello"),
        ({"transcript": "Hello"}, "Hello"),
        ({"data": {"transcription": "Hello"}}, "Hello"),
        ("Hello", "Hello"),
        ({"data": {"segments": [{"text": "a"}, {"text": " b"}]}}, "a b"),
        ({"data": {}}, ""),
        ({}, ""),
        (None, ""),
        ([], ""),
        ({"data": {"text": 42}}, ""),
    ],
)
def test_extract_transcript_tolerates_upstream_shapes(payload: Any, expected: str) -> None:
    assert _extract_transcript(payload) == expected


# --- Upstream forwarding (no HTTP server: a mock transport) --------------------


class _Transport:
    """Records what the proxy sent upstream and answers a canned response."""

    def __init__(self, handler) -> None:
        self.requests: list[httpx.Request] = []
        self._handler = handler

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        return self._handler(request)


def _client(handler) -> tuple[httpx.AsyncClient, _Transport]:
    transport = _Transport(handler)
    return httpx.AsyncClient(transport=httpx.MockTransport(transport)), transport


def _target(base: str = "http://127.0.0.1:4096") -> OpenCodeTarget:
    return OpenCodeTarget(upstream_base=base, password_file=None, server_key="local")


def test_transcribe_forwards_multipart_and_returns_text() -> None:
    seen: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["path"] = request.url.path
        seen["method"] = request.method
        seen["accept"] = request.headers.get("accept")
        seen["ctype"] = request.headers.get("content-type", "")
        seen["body"] = request.content
        return httpx.Response(200, json={"data": {"text": "Ship it behind a flag."}})

    client, _ = _client(handler)
    # A WebM clip starts with its EBML magic; the proxy must pass it byte for byte.
    clip = b"\x1a\x45\xdf\xa3fake-webm"
    upload = AudioUpload(mime="audio/webm", data=clip)
    transcript = asyncio.run(transcribe_audio(client, _target(), upload, language="en"))
    assert transcript == "Ship it behind a flag."
    assert seen["path"] == "/api/experimental/generate/transcription"
    assert seen["method"] == "POST"
    assert seen["accept"] == "application/json"
    assert seen["ctype"].startswith("multipart/form-data; boundary=")
    # The clip travels as a file part with its type and a language field, byte for byte.
    body: bytes = seen["body"]
    assert b'name="file"; filename="clip.webm"' in body
    assert b"Content-Type: audio/webm" in body
    assert clip in body
    assert b'name="language"' in body
    assert b"\r\n\r\nen\r\n" in body

def test_transcribe_without_language_sends_no_language_field() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert b'name="language"' not in request.content
        return httpx.Response(200, json={"data": {"text": "ok"}})

    client, _ = _client(handler)
    assert asyncio.run(transcribe_audio(client, _target(), AudioUpload("audio/ogg", b"OggS"))) == "ok"


@pytest.mark.parametrize("status", [404, 405, 500, 502, 503])
def test_transcribe_maps_missing_or_failing_upstream_to_unavailable(status: int) -> None:
    client, _ = _client(lambda request: httpx.Response(status, json={"error": "nope"}))
    with pytest.raises(AudioUnavailableError):
        asyncio.run(transcribe_audio(client, _target(), AudioUpload("audio/webm", b"x")))


@pytest.mark.parametrize("status", [401, 403])
def test_transcribe_maps_auth_rejection_to_unavailable(status: int) -> None:
    client, _ = _client(lambda request: httpx.Response(status))
    with pytest.raises(AudioUnavailableError):
        asyncio.run(transcribe_audio(client, _target(), AudioUpload("audio/webm", b"x")))


def test_transcribe_maps_bad_audio_4xx_to_audio_error() -> None:
    client, _ = _client(lambda request: httpx.Response(400, json={"message": "cannot decode"}))
    with pytest.raises(AudioError):
        asyncio.run(transcribe_audio(client, _target(), AudioUpload("audio/webm", b"x")))


def test_transcribe_treats_non_json_success_as_empty_transcript() -> None:
    client, _ = _client(lambda request: httpx.Response(200, text="not json"))
    assert asyncio.run(transcribe_audio(client, _target(), AudioUpload("audio/webm", b"x"))) == ""


def test_unreachable_upstream_is_unavailable_and_leaks_no_url() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused to http://127.0.0.1:4096 secret", request=request)

    client, _ = _client(handler)
    with pytest.raises(AudioUnavailableError) as info:
        asyncio.run(transcribe_audio(client, _target(), AudioUpload("audio/webm", b"x")))
    assert "4096" not in str(info.value)
    assert "secret" not in str(info.value)
    assert "ConnectError" in str(info.value)


def test_synthesize_speech_posts_text_and_returns_audio_bytes() -> None:
    seen: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["path"] = request.url.path
        seen["json"] = json.loads(request.content)
        seen["accept"] = request.headers.get("accept")
        return httpx.Response(200, content=b"ID3\x03fake-mp3", headers={"content-type": "audio/mpeg"})

    client, _ = _client(handler)
    data, ctype = asyncio.run(synthesize_speech(client, _target(), "  Brief for Widgets  "))
    assert data == b"ID3\x03fake-mp3"
    assert ctype == "audio/mpeg"
    assert seen["path"] == "/api/experimental/generate/speech"
    assert seen["json"] == {"text": "Brief for Widgets", "response_format": "mp3"}
    assert seen["accept"] == "audio/*"


def test_synthesize_speech_defaults_content_type_when_upstream_omits_it() -> None:
    client, _ = _client(lambda request: httpx.Response(200, content=b"mp3"))
    _, ctype = asyncio.run(synthesize_speech(client, _target(), "hi"))
    assert ctype == "audio/mpeg"


@pytest.mark.parametrize("status", [404, 405, 500, 503])
def test_synthesize_speech_maps_missing_or_failing_upstream_to_unavailable(status: int) -> None:
    client, _ = _client(lambda request: httpx.Response(status))
    with pytest.raises(AudioUnavailableError):
        asyncio.run(synthesize_speech(client, _target(), "hi"))


def test_synthesize_speech_rejects_empty_audio_as_unavailable() -> None:
    client, _ = _client(lambda request: httpx.Response(200, content=b""))
    with pytest.raises(AudioUnavailableError):
        asyncio.run(synthesize_speech(client, _target(), "hi"))


def test_synthesize_speech_rejects_empty_text_before_calling_upstream() -> None:
    client, transport = _client(lambda request: httpx.Response(200, content=b"x"))
    with pytest.raises(AudioError):
        asyncio.run(synthesize_speech(client, _target(), "   "))
    assert transport.requests == []


def test_capabilities_probe_hides_only_missing_or_unreachable() -> None:
    def live(request: httpx.Request) -> httpx.Response:
        # An empty POST to a live route: validation error, not 404.
        return httpx.Response(400, json={"message": "file is required"})

    client, transport = _client(live)
    assert asyncio.run(audio_capabilities(client, _target())) == {"transcription": True, "speech": True}
    assert sorted(r.url.path for r in transport.requests) == [
        "/api/experimental/generate/speech",
        "/api/experimental/generate/transcription",
    ]

    old, _ = _client(lambda request: httpx.Response(404))
    assert asyncio.run(audio_capabilities(old, _target())) == {"transcription": False, "speech": False}

    def unreachable(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    down, _ = _client(unreachable)
    assert asyncio.run(audio_capabilities(down, _target())) == {"transcription": False, "speech": False}
    assert asyncio.run(audio_capabilities(None, None)) == {"transcription": False, "speech": False}
    # Demo targets have no upstream base: nothing to probe, both hidden.
    demo = OpenCodeTarget(upstream_base="", password_file=None, server_key="local", demo=True)
    assert asyncio.run(audio_capabilities(client, demo)) == {"transcription": False, "speech": False}


# --- Routes: a mock OpenCode server behind the real app -------------------------


def _make_audio_server(*, modes: dict[str, int] | None = None) -> tuple[ThreadingHTTPServer, threading.Thread, list[dict[str, Any]]]:
    """A stub OpenCode: answers each experimental route per `modes` (default 200)."""
    recorded: list[dict[str, Any]] = []
    modes = dict(modes or {})

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send(self, code: int, body: bytes = b"", ctype: str = "application/json") -> None:
            self.send_response(code)
            if body:
                self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            if body:
                self.wfile.write(body)

        def do_POST(self) -> None:  # noqa: D102
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b""
            path = self.path.split("?", 1)[0]
            recorded.append({"path": path, "length": length, "ctype": self.headers.get("Content-Type", "")})
            code = modes.get(path, 200)
            if code != 200:
                self._send(code, json.dumps({"message": "stub"}).encode())
                return
            if path == "/api/experimental/generate/transcription":
                self._send(200, json.dumps({"data": {"text": "Ship the retry patch behind a flag."}}).encode())
                return
            if path == "/api/experimental/generate/speech":
                self._send(200, b"ID3stub-audio", ctype="audio/mpeg")
                return
            self._send(404, b"{\"message\":\"not found\"}")

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, thread, recorded


def _app(tmp_path: Path, port: int, *, demo: bool = False) -> Any:
    clear_password_cache()
    pw = tmp_path / "oc.pw"
    pw.write_text("audio-pw\n", encoding="utf-8")
    cfg = BoardConfig(
        demo=demo,
        agy_enabled=False,
        credential_file=tmp_path / "board-token",
        web_webauthn_file=tmp_path / "webauthn.json",
        web_allowed_node_keys=["nodekey:test-1"],
        web_session_server=f"http://127.0.0.1:{port}",
        web_session_password_file=pw,
    )
    # Demo auth bypass is only legal in demo mode; otherwise the stub whois lets the
    # caller in as an allowed node, exactly as the OpenCode pane tests do.
    return create_app(
        cfg,
        unsafe_demo_auth=demo,
        start_poller=False,
        whois_fn=_stub_whois,
    )

def _closed(app: Any) -> None:
    try:
        notify_app_shutdown(app)
    except Exception:
        pass


def test_routes_transcribe_a_clip_and_read_text_aloud(tmp_path: Path) -> None:
    srv, th, recorded = _make_audio_server()
    try:
        app = _app(tmp_path, srv.server_port)
        with TestClient(app, headers=_PEER_HEADERS) as client:
            clip = b"\x1a\x45\xdf\xa3stub-webm-bytes"
            r = client.post(
                "/api/audio/transcription?language=en",
                content=clip,
                headers={"content-type": "audio/webm;codecs=opus"},
            )
            assert r.status_code == 200, r.text
            assert r.json() == {"ok": True, "text": "Ship the retry patch behind a flag."}
            assert r.headers.get("cache-control") == "no-store"

            r = client.post("/api/audio/speech", json={"text": "  Brief for Widgets.  "})
            assert r.status_code == 200, r.text
            assert r.content == b"ID3stub-audio"
            assert r.headers.get("content-type", "").startswith("audio/mpeg")
            assert "no-store" in r.headers.get("cache-control", "")

            caps = client.get("/api/audio/capabilities")
            assert caps.status_code == 200
            assert caps.json() == {"transcription": True, "speech": True}

        posts = [x for x in recorded if x["path"].startswith("/api/experimental/")]
        # The clip and the readback are the two sequential calls above, in order. The capabilities
        # probe then sends one empty POST per route, concurrently (asyncio.gather), so which of the
        # two lands first at the upstream is not something the route promises: compare that pair
        # as a multiset.
        assert [x["path"] for x in posts[:2]] == [
            "/api/experimental/generate/transcription",
            "/api/experimental/generate/speech",
        ]
        assert sorted(x["path"] for x in posts[2:]) == [
            "/api/experimental/generate/speech",
            "/api/experimental/generate/transcription",
        ]
        assert len(posts) == 4
        # The clip reached the upstream whole (multipart framing adds a little around it).
        assert posts[0]["ctype"].startswith("multipart/form-data")
        assert posts[0]["length"] > len(clip)
        assert posts[1]["ctype"].startswith("application/json")
        _closed(app)
    finally:
        srv.shutdown()
        srv.server_close()
        th.join(timeout=2)


@pytest.mark.parametrize(
    "ctype, body, status",
    [
        ("video/webm", b"x", 415),
        ("application/octet-stream", b"x", 415),
        ("text/plain", b"x", 415),
        ("", b"x", 415),
        ("audio/webm", b"", 415),
        ("audio/webm", b"x" * (MAX_AUDIO_BYTES + 1), 413),
    ],
)
def test_routes_reject_bad_mime_empty_and_oversized_uploads(tmp_path: Path, ctype: str, body: bytes, status: int) -> None:
    srv, th, recorded = _make_audio_server()
    try:
        app = _app(tmp_path, srv.server_port)
        with TestClient(app, headers=_PEER_HEADERS) as client:
            headers = {"content-type": ctype} if ctype else {}
            r = client.post("/api/audio/transcription", content=body, headers=headers)
            assert r.status_code == status, r.text
            assert "detail" in r.json()
        # Nothing was forwarded upstream: every rejection happens before the proxy call.
        assert [x for x in recorded if x["path"].startswith("/api/experimental/")] == []
        _closed(app)
    finally:
        srv.shutdown()
        srv.server_close()
        th.join(timeout=2)


def test_routes_reject_bad_language_and_empty_speech_text(tmp_path: Path) -> None:
    srv, th, recorded = _make_audio_server()
    try:
        app = _app(tmp_path, srv.server_port)
        with TestClient(app, headers=_PEER_HEADERS) as client:
            r = client.post(
                "/api/audio/transcription?language=en;drop",
                content=b"x",
                headers={"content-type": "audio/webm"},
            )
            assert r.status_code == 400
            r = client.post("/api/audio/speech", json={"text": "   "})
            assert r.status_code == 400
            r = client.post("/api/audio/speech", json={"text": ""})
            assert r.status_code == 400
        assert [x for x in recorded if x["path"].startswith("/api/experimental/")] == []
        _closed(app)
    finally:
        srv.shutdown()
        srv.server_close()
        th.join(timeout=2)


@pytest.mark.parametrize("mode", ["missing", "failing", "unreachable", "unconfigured"])
def test_routes_degrade_to_a_clean_503(mode: str, tmp_path: Path) -> None:
    """404/405, 5xx, a refused connection and no configured server all answer one clean 503."""
    srv = th = None
    app = None
    try:
        if mode == "unreachable":
            # A port nothing listens on: bind, read it, close.
            import socket

            s = socket.socket()
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
            s.close()
            app = _app(tmp_path, port)
        elif mode == "unconfigured":
            # Demo mode with no [web].session_server: nothing to forward to.
            clear_password_cache()
            cfg = BoardConfig(
                demo=True,
                agy_enabled=False,
                credential_file=tmp_path / "board-token",
                web_webauthn_file=tmp_path / "webauthn.json",
            )
            app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
        else:
            modes = {
                "missing": {"/api/experimental/generate/transcription": 404, "/api/experimental/generate/speech": 404},
                "failing": {"/api/experimental/generate/transcription": 503, "/api/experimental/generate/speech": 500},
            }[mode]
            srv, th, recorded = _make_audio_server(modes=modes)
            app = _app(tmp_path, srv.server_port)
        with TestClient(app, headers=_PEER_HEADERS) as client:
            r = client.post("/api/audio/transcription", content=b"x", headers={"content-type": "audio/webm"})
            assert r.status_code == 503, r.text
            r = client.post("/api/audio/speech", json={"text": "Brief"})
            assert r.status_code == 503, r.text
            caps = client.get("/api/audio/capabilities")
            assert caps.status_code == 200
            if mode in ("missing", "unreachable", "unconfigured"):
                assert caps.json() == {"transcription": False, "speech": False}, caps.text
            else:
                # A failing-but-present upstream keeps the controls: the founder can retry.
                assert caps.json() == {"transcription": True, "speech": True}, caps.text
        _closed(app)
    finally:
        if srv is not None:
            srv.shutdown()
            srv.server_close()
            th.join(timeout=2)

def test_routes_reject_unknown_pool_host_without_touching_upstream(tmp_path: Path) -> None:
    srv, th, recorded = _make_audio_server()
    try:
        app = _app(tmp_path, srv.server_port)
        with TestClient(app, headers=_PEER_HEADERS) as client:
            r = client.post("/api/audio/transcription?pool_host=nope-1", content=b"x", headers={"content-type": "audio/webm"})
            assert r.status_code == 404
            r = client.get("/api/audio/capabilities?pool_host=nope-1")
            assert r.status_code == 200 and r.json() == {"transcription": False, "speech": False}
        assert [x for x in recorded if x["path"].startswith("/api/experimental/")] == []
        _closed(app)
    finally:
        srv.shutdown()
        srv.server_close()
        th.join(timeout=2)


def test_routes_never_log_or_retain_audio_bytes(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    """No log line or temp file ever carries the clip or the synthesized audio."""
    srv, th, recorded = _make_audio_server()
    try:
        app = _app(tmp_path, srv.server_port)
        marker = b"\x1a\x45\xdf\xa3SECRET-CLIP-MARKER-7f3a"
        with caplog.at_level(logging.DEBUG), TestClient(app, headers=_PEER_HEADERS) as client:
            r = client.post("/api/audio/transcription", content=marker, headers={"content-type": "audio/webm"})
            assert r.status_code == 200
            r = client.post("/api/audio/speech", json={"text": "SECRET-BRIEF-TEXT"})
            assert r.status_code == 200
            assert r.content == b"ID3stub-audio"
        logged = caplog.text
        # The clip bytes are opaque binary; neither their base64 nor their printable marker may appear.
        assert "SECRET-CLIP-MARKER" not in logged
        assert base64.b64encode(marker).decode() not in logged
        assert "ID3stub-audio" not in logged
        # And nothing was written under the app's state dir or tmp_path besides config.
        written = [p for p in tmp_path.rglob("*") if p.is_file() and p.suffix not in {".pw"} and p.name not in {"board-token", "webauthn.json"}]
        for path in written:
            try:
                if marker in path.read_bytes():
                    pytest.fail(f"audio bytes retained at {path.name}")
            except OSError:
                pass
        _closed(app)
    finally:
        srv.shutdown()
        srv.server_close()
        th.join(timeout=2)


def test_read_audio_body_enforces_bounds_while_streaming() -> None:
    class _Req:
        def __init__(self, chunks: list[bytes], ctype: str | None, length: str | None) -> None:
            self.chunks = chunks
            self.headers = {"content-type": ctype} if ctype else {}
            if length is not None:
                self.headers["content-length"] = length

        async def stream(self):
            for chunk in self.chunks:
                yield chunk

    good = asyncio.run(read_audio_body(_Req([b"ab", b"cd"], "audio/webm", "4")))
    assert good == AudioUpload(mime="audio/webm", data=b"abcd")
    # A declared length over the cap is refused before any chunk is read.
    # A declared length over the cap is a 413-sized problem, not a type problem.
    with pytest.raises(AudioTooLargeError):
        asyncio.run(read_audio_body(_Req([b"x"], "audio/webm", str(MAX_AUDIO_BYTES + 1))))
    # A lying client: no length, but the stream runs past the cap.: no length, but the stream runs past the cap.
    big = b"x" * (MAX_AUDIO_BYTES // 2 + 1)
    with pytest.raises(AudioTooLargeError):
        asyncio.run(read_audio_body(_Req([big, big], "audio/webm", None)))
    with pytest.raises(AudioError):
        asyncio.run(read_audio_body(_Req([b""], "audio/webm", "0")))  # empty clip
    with pytest.raises(AudioError):
        asyncio.run(read_audio_body(_Req([b"x"], "video/webm", "1")))
