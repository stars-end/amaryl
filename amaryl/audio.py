"""Voice proxy: hold-to-talk transcription and briefing readback through OpenCode.

Amaryl never sees a microphone or a speaker. The browser records with
`MediaRecorder` and posts the clip here; this module validates it strictly and
forwards it, byte for byte and in memory only, to the configured OpenCode
server's experimental endpoints:

    POST /api/experimental/generate/transcription   (multipart `file`)
    POST /api/experimental/generate/speech          (JSON `{"text": ...}`)

Audio bytes are never written to disk, cached, or logged: each request body is
read once, bounded by size, sent upstream, and dropped. A transcript is plain
text the founder reviews in the composer before anything is sent.

Both endpoints are experimental and need an audio-capable model route, so the
whole feature degrades: an upstream that is unconfigured, unreachable, too old
(404/405) or failing (5xx) becomes one clean `AudioUnavailableError` → 503,
and the UI hides its mic and Listen controls.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
import re
from typing import Any

import httpx

from .opencode_client import basic_auth_headers
from .opencode_native import OpenCodeTarget

# --- Bounds -------------------------------------------------------------------
#
# One hold-to-talk clip: long enough for a paragraph or two of dictation, short
# enough that a stuck recorder cannot push an unbounded body at the server.
MAX_AUDIO_BYTES = 25 * 1024 * 1024
# Readback text: a briefing headline plus its tracks, or a decision card. The
# upstream is asked for at most this many characters so a runaway prompt can
# never become an hour of speech.
MAX_SPEECH_CHARS = 4_000
# Upstream budgets. Speech synthesis is slower than transcription; both are
# bounded so a hung OpenCode never pins a worker.
TRANSCRIPTION_TIMEOUT_SECONDS = 60.0
SPEECH_TIMEOUT_SECONDS = 90.0

# Strict allowlist: the containers MediaRecorder can actually produce on the
# browsers Amaryl supports (webm/opus, ogg/opus, mp4/aac), plus the common
# formats a desktop file drop might carry. Anything else (video/*, text/*,
# application/octet-stream, a missing type) is rejected before it is read.
ALLOWED_AUDIO_MIMES: frozenset[str] = frozenset(
    {
        "audio/webm",
        "audio/ogg",
        "audio/mp4",
        "audio/mpeg",
        "audio/mp3",
        "audio/aac",
        "audio/flac",
        "audio/wav",
        "audio/x-wav",
        "audio/wave",
    }
)
# Normalised upstream `content-type` for an accepted browser type: OpenCode's
# transcriber sniffs by extension/type, so aliases collapse to one canonical form.
_MIME_ALIASES: dict[str, str] = {
    "audio/mp3": "audio/mpeg",
    "audio/x-wav": "audio/wav",
    "audio/wave": "audio/wav",
}
_MIME_SUFFIX: dict[str, str] = {
    "audio/webm": "webm",
    "audio/ogg": "ogg",
    "audio/mp4": "mp4",
    "audio/mpeg": "mp3",
    "audio/aac": "aac",
    "audio/flac": "flac",
    "audio/wav": "wav",
}
_MIME_RE = re.compile(r"^([!#$%&'*+\-.^_`|~0-9A-Za-z]+)/([!#$%&'*+\-.^_`|~0-9A-Za-z]+)\s*(?:;.*)?$")
_LANGUAGE_RE = re.compile(r"^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$")


class AudioError(ValueError):
    """The request itself is invalid (bad MIME, too large, empty text). Maps to 4xx."""


class AudioTooLargeError(AudioError):
    """The clip is over MAX_AUDIO_BYTES. Maps to 413 (a size problem, not a type problem)."""


class AudioUnavailableError(RuntimeError):
    """The speech endpoints are not usable right now. Maps to 503, nothing retained."""


@dataclass(frozen=True)
class AudioUpload:
    """A validated clip: its canonical MIME type and bytes, held only for the upstream call."""

    mime: str
    data: bytes

    @property
    def filename(self) -> str:
        return f"clip.{_MIME_SUFFIX.get(self.mime, 'bin')}"


def normalize_audio_mime(content_type: str | None) -> str | None:
    """Canonical allowlisted MIME for a request Content-Type, else None.

    Parameters (`;charset=...`) are tolerated; the bare type must be on the
    allowlist. Case-insensitive.
    """
    if not content_type:
        return None
    match = _MIME_RE.match(content_type.strip())
    if not match:
        return None
    mime = f"{match.group(1).lower()}/{match.group(2).lower()}"
    if mime not in ALLOWED_AUDIO_MIMES:
        return None
    return _MIME_ALIASES.get(mime, mime)


def validate_audio_upload(content_type: str | None, size: int) -> str:
    """Return the canonical MIME for an upload, or raise AudioError.

    Raised before any byte is read so an oversized or wrong-shaped body is
    refused by its declared length alone. `size` is the declared
    Content-Length (or the bytes read so far); an empty or oversized clip is
    rejected the same way as a disallowed type.
    """
    mime = normalize_audio_mime(content_type)
    if mime is None:
        raise AudioError("Audio must be a webm, ogg, mp4, mp3, aac, flac or wav recording.")
    if size <= 0:
        raise AudioError("The recording is empty.")
    if size > MAX_AUDIO_BYTES:
        raise AudioTooLargeError("The recording is too long (25 MB at most).")
    return mime


def validate_speech_text(text: Any) -> str:
    """Clean readback text: stripped, non-empty, capped at MAX_SPEECH_CHARS."""
    clean = (text if isinstance(text, str) else "").strip()
    if not clean:
        raise AudioError("Nothing to read aloud.")
    return clean[:MAX_SPEECH_CHARS]


def validate_language(raw: Any) -> str:
    """An optional BCP-47-ish language hint (`en`, `pt-BR`); empty when absent."""
    clean = (raw if isinstance(raw, str) else "").strip()
    if not clean:
        return ""
    if not _LANGUAGE_RE.fullmatch(clean):
        raise AudioError("Invalid language hint.")
    return clean


async def read_audio_body(request: Any) -> AudioUpload:
    """Validate and read one clip from a request, bounded; raise AudioError if invalid.

    The type and the declared length are checked first, so a wrong-shaped or
    oversized upload is refused before a single byte is buffered. The body is
    then streamed with the same cap, so a client that lies about
    Content-Length still cannot make the server hold more than one clip.
    The bytes live only in the returned upload, for the upstream call.
    """
    content_type = request.headers.get("content-type")
    mime = normalize_audio_mime(content_type)
    if mime is None:
        raise AudioError("Audio must be a webm, ogg, mp4, mp3, aac, flac or wav recording.")
    declared = request.headers.get("content-length")
    if declared is not None:
        try:
            declared_len = int(declared)
        except ValueError as exc:
            raise AudioError("Invalid Content-Length.") from exc
        if declared_len > MAX_AUDIO_BYTES:
            raise AudioTooLargeError("The recording is too long (25 MB at most).")
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > MAX_AUDIO_BYTES:
            raise AudioTooLargeError("The recording is too long (25 MB at most).")
        chunks.append(chunk)
    data = b"".join(chunks)
    chunks.clear()
    if not data:
        raise AudioError("The recording is empty.")
    return AudioUpload(mime=mime, data=data)


def _unavailable(context: str, exc: BaseException | None = None) -> AudioUnavailableError:
    # Never include the exception text: it can carry the upstream URL.
    detail = type(exc).__name__ if exc is not None else "no response"
    return AudioUnavailableError(f"OpenCode {context} is unavailable ({detail}).")


def _raise_upstream(resp: httpx.Response, *, context: str) -> None:
    """Map an upstream status: 404/405/5xx/401 → unavailable; other 4xx → AudioError."""
    if resp.status_code in (404, 405):
        raise AudioUnavailableError(f"OpenCode {context} is not available on this server version.")
    if resp.status_code in (401, 403):
        raise AudioUnavailableError(f"OpenCode {context} rejected authentication.")
    if resp.status_code >= 500:
        raise AudioUnavailableError(f"OpenCode {context} failed (HTTP {resp.status_code}).")
    if resp.status_code >= 400:
        raise AudioError("OpenCode could not transcribe this recording.")


def _extract_transcript(payload: Any) -> str:
    """Pull the transcript text out of an upstream JSON body, tolerating shapes.

    The documented contract is `{"data": {"text": "..."}}`. Older and newer
    builds have returned `{"text": ...}`, `{"transcript": ...}`,
    `{"data": {"transcript": ...}}` and a bare string; anything else is
    treated as an empty transcript rather than a crash.
    """
    if isinstance(payload, str):
        return payload.strip()
    if not isinstance(payload, dict):
        return ""
    node: Any = payload.get("data", payload)
    if isinstance(node, str):
        return node.strip()
    if not isinstance(node, dict):
        return ""
    for key in ("text", "transcript", "transcription"):
        value = node.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    segments = node.get("segments")
    if isinstance(segments, list):
        joined = " ".join(
            piece
            for piece in (
                seg.get("text", "").strip() if isinstance(seg, dict) else ""
                for seg in segments
            )
            if piece
        )
        if joined:
            return joined
    return ""


async def transcribe_audio(
    client: httpx.AsyncClient,
    target: OpenCodeTarget,
    upload: AudioUpload,
    *,
    language: str = "",
) -> str:
    """Forward one clip to OpenCode's transcription endpoint; return the transcript.

    The bytes go straight into the multipart body and are released with it. Any
    upstream failure raises AudioUnavailableError (→ 503) or AudioError (→ 422).
    """
    headers = basic_auth_headers(target.password_file, base_headers={"accept": "application/json"})
    base = target.upstream_base.rstrip("/")
    files = {"file": (upload.filename, upload.data, upload.mime)}
    data = {"language": language} if language else None
    try:
        resp = await client.post(
            f"{base}/api/experimental/generate/transcription",
            files=files,
            data=data,
            headers=headers,
            timeout=TRANSCRIPTION_TIMEOUT_SECONDS,
        )
    except (httpx.ConnectError, httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError) as exc:
        raise _unavailable("transcription", exc) from exc
    _raise_upstream(resp, context="transcription")
    try:
        payload = resp.json()
    except ValueError:
        payload = None
    return _extract_transcript(payload)


def _speech_content_type(resp: httpx.Response) -> str:
    ctype = (resp.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
    return ctype if ctype.startswith("audio/") else "audio/mpeg"


async def synthesize_speech(
    client: httpx.AsyncClient,
    target: OpenCodeTarget,
    text: str,
) -> tuple[bytes, str]:
    """Turn readback text into audio bytes via OpenCode's speech endpoint.

    Returns `(bytes, content_type)`. Audio bytes are returned to the caller
    for the response only; this module keeps no reference once it returns.
    """
    headers = basic_auth_headers(
        target.password_file,
        base_headers={"accept": "audio/*", "content-type": "application/json"},
    )
    base = target.upstream_base.rstrip("/")
    try:
        resp = await client.post(
            f"{base}/api/experimental/generate/speech",
            json={"text": validate_speech_text(text), "response_format": "mp3"},
            headers=headers,
            timeout=SPEECH_TIMEOUT_SECONDS,
        )
    except (httpx.ConnectError, httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError) as exc:
        raise _unavailable("speech", exc) from exc
    if resp.status_code in (404, 405):
        raise AudioUnavailableError("OpenCode speech is not available on this server version.")
    if resp.status_code in (401, 403):
        raise AudioUnavailableError("OpenCode speech rejected authentication.")
    if resp.status_code >= 500:
        raise AudioUnavailableError(f"OpenCode speech failed (HTTP {resp.status_code}).")
    if resp.status_code >= 400:
        raise AudioError("OpenCode could not read this aloud.")
    body = resp.content
    if not body:
        raise AudioUnavailableError("OpenCode speech returned no audio.")
    return body, _speech_content_type(resp)


async def audio_capabilities(client: httpx.AsyncClient | None, target: OpenCodeTarget | None) -> dict[str, Any]:
    """Whether the speech endpoints exist on this OpenCode, so the UI can hide its controls.

    Probed the way the feature uses them: an empty POST. A server that has the
    route answers with a validation error (400/415/422) or an upstream model
    error; a server too old for it answers 404 (hono's unmatched-route reply;
    405 is counted as missing too, for a router that answers method-not-allowed
    on a known path). Only "missing" or "unreachable" hides a control: a slow or
    rate-limited upstream must not make the mic flicker away. Unconfigured →
    both false. Demo mode has no upstream → both false.
    """
    if client is None or target is None or not target.upstream_base:
        return {"transcription": False, "speech": False}
    headers = basic_auth_headers(target.password_file, base_headers={"accept": "application/json"})
    base = target.upstream_base.rstrip("/")

    async def _probe(path: str, *, json_body: dict[str, Any] | None = None) -> bool:
        kwargs: dict[str, Any] = {"headers": headers, "timeout": 3.0}
        if json_body is not None:
            kwargs["json"] = json_body
        try:
            resp = await client.post(f"{base}{path}", **kwargs)
        except (httpx.ConnectError, httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError):
            return False
        return resp.status_code not in (404, 405)

    transcription, speech = await asyncio.gather(
        _probe("/api/experimental/generate/transcription"),
        _probe("/api/experimental/generate/speech", json_body={"text": ""}),
    )
    return {"transcription": transcription, "speech": speech}


__all__ = [
    "ALLOWED_AUDIO_MIMES",
    "MAX_AUDIO_BYTES",
    "MAX_SPEECH_CHARS",
    "AudioError",
    "AudioTooLargeError",
    "AudioUnavailableError",
    "AudioUpload",
    "audio_capabilities",
    "normalize_audio_mime",
    "synthesize_speech",
    "transcribe_audio",
    "validate_audio_upload",
    "read_audio_body",
    "validate_language",
    "validate_speech_text",
]
