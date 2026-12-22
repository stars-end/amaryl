"""Immutable local visual-artifact store and allowlisted ingest.

V1 artifacts are produced by agents inside roots configured in Amaryl's config:
each worktree's ``.amaryl-artifacts/`` directory (both ``<worktrees_dir>/<child>/``
and ``<worktrees_dir>/<id>/<repo>/`` layouts), plus an optional configured
``agy`` data/brain folder (or any explicit roots). Ingest copies the source
bytes into ``<state_dir>/artifacts/<repo>/<id>/`` so later edits to the source
cannot swap content under a viewer. File types are detected from content
(magic bytes / text sniffing), never from the filename extension.

This module performs no network requests and never touches the web socket path.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import stat
import struct
import tempfile
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterable
from urllib.parse import quote

from .config import BoardConfig
from .scopes import validate_repo_slug

ARTIFACT_KINDS: tuple[str, ...] = (
    "png",
    "jpeg",
    "webp",
    "gif",
    "mp4",
    "webm",
    "mov",
    "md",
    "txt",
    "html",
    "mmd",
    "dot",
    "svg",
    "diagramjson",
    "reviewjson",
)
IMAGE_KINDS = frozenset({"png", "jpeg", "webp", "gif"})
VIDEO_KINDS = frozenset({"mp4", "webm", "mov"})
TEXT_KINDS = frozenset({"md", "txt", "html", "mmd", "dot", "svg", "diagramjson", "reviewjson"})
# SVG and HTML are never served as executable documents: they go out as
# text/plain + attachment + CSP sandbox.
DOCUMENT_KINDS = frozenset({"html", "svg"})

KIND_MIMES: dict[str, str] = {
    "png": "image/png",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
    "gif": "image/gif",
    "mp4": "video/mp4",
    "webm": "video/webm",
    "mov": "video/quicktime",
    "md": "text/markdown",
    "txt": "text/plain",
    "html": "text/html",
    "mmd": "text/vnd.mermaid",
    "dot": "text/vnd.graphviz",
    "svg": "image/svg+xml",
    "diagramjson": "application/json",
    "reviewjson": "application/json",
}

MAX_TEXT_BYTES = 512 * 1024
MAX_REVIEW_PATCH_BYTES = 2 * 1024 * 1024
MAX_REVIEW_BYTES = 8 * 1024 * 1024
MAX_IMAGE_BYTES = 10 * 1024 * 1024
MAX_IMAGE_PIXELS = 50_000_000
MAX_VIDEO_BYTES = 100 * 1024 * 1024
MAX_FRAME_BYTES = 2 * 1024 * 1024
MAX_ARTIFACT_TOTAL_BYTES = 150 * 1024 * 1024
MAX_FILES_PER_ARTIFACT = 256
MAX_WIDGETS = 64
MAX_WIDGETS_JSON_BYTES = 256 * 1024
RETENTION_DAYS = 30
RETENTION_MAX_PER_REPO = 50

ARTIFACT_ID_RE = re.compile(r"^[0-9a-f]{64}$")
_FRAME_FILE_RE = re.compile(r"^[0-9a-f]{64}\.png$")
_STATUS_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$")

# A review artifact is a JSON file whose name ends in `.review.json`. Its guide
# mirrors web/src/lib/guidedReview.ts; its patch is capped at 2 MB; its optional
# PR ref and Red Zone gate use the same shapes the web viewer accepts.
_REVIEW_FILE_SUFFIX = ".review.json"
_REVIEW_FILE_FORBIDDEN_RE = re.compile(r"[\x00\r\n]")
_REVIEW_PR_REPO_RE = re.compile(
    r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}[A-Za-z0-9])?/[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9_])?"
)
_REVIEW_HEAD_SHA_RE = re.compile(r"[0-9A-Fa-f]{7,40}")
_REVIEW_GATE_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")

# The private-key marker is assembled from fragments so this source file never
# contains the literal scanner pattern.
_PRIVATE_KEY_RE = re.compile(rb"-----" + rb"BEGIN [A-Z0-9 ]*" + rb"PRIVATE KEY-----")

_KEY_BASENAMES = ("id_rsa", "id_dsa", "id_ecdsa", "id_ed25519")
_KEY_SUFFIXES = (".pem", ".key", ".p12", ".pfx", ".ppk", ".jks", ".keystore")

_SVG_START_RE = re.compile(
    r"^(?:<!doctype\s+svg[^>]*>\s*)?<svg(?:\s|>|/)",
    re.I,
)
_HTML_START_RE = re.compile(
    r"^(?:<!doctype\s+html\b|<html[\s>]|<head[\s>]|<body[\s>]|<script[\s>]|<div[\s>]|<iframe[\s>]|<form[\s>])",
    re.I,
)


def _strip_markup_prolog(text: str) -> str:
    """Strip leading whitespace, XML declarations, and comments in linear time."""
    i = 0
    n = len(text)
    while True:
        while i < n and text[i].isspace():
            i += 1
        if text.startswith("<?xml", i):
            end = text.find("?>", i + 5)
            if end == -1:
                return text[i:]
            i = end + 2
            continue
        if text.startswith("<!--", i):
            end = text.find("-->", i + 4)
            if end == -1:
                return text[i:]
            i = end + 3
            continue
        return text[i:]
_DOT_START_RE = re.compile(
    r"^\s*(?:(?://|#|/\*)[^\n]*\n\s*)*(?:strict\s+)?(?:di)?graph\b[^{}\n]*\{",
    re.I | re.S,
)
_MMD_START_RE = re.compile(
    r"^\s*(?:%%[^\n]*\n\s*)*(?:"
    r"(?:flowchart|graph)\s+(?:TD|TB|BT|RL|LR)\b"
    r"|(?:sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|journey|gitGraph|mindmap|timeline)\b"
    r")",
    re.I,
)
_MD_SIGNAL_RE = re.compile(
    r"(?m)^(?:#{1,6}\s+\S|```|>\s+\S|[-*+]\s+\S|\d+\.\s+\S)|"
    r"\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|__[^_]+__"
)

ARTIFACT_SECURITY_HEADERS: dict[str, str] = {
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
}


class ArtifactError(Exception):
    """Base error with the HTTP status the API should return."""

    status_code = 400

    def __init__(self, message: str, *, status_code: int | None = None) -> None:
        super().__init__(message)
        if status_code is not None:
            self.status_code = status_code


class ArtifactBadRequest(ArtifactError):
    status_code = 400


class ArtifactForbidden(ArtifactError):
    status_code = 403


class ArtifactNotFound(ArtifactError):
    status_code = 404


class ArtifactTooLarge(ArtifactError):
    status_code = 413


class ArtifactUnsupported(ArtifactError):
    status_code = 415


class ArtifactRangeNotSatisfiable(ArtifactError):
    status_code = 416


class ArtifactUnprocessable(ArtifactError):
    status_code = 422


def _now_utc(clock: Callable[[], datetime] | None = None) -> datetime:
    dt = clock() if clock is not None else datetime.now(timezone.utc)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _iso_utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_created(raw: Any) -> datetime | None:
    text = str(raw or "").strip()
    if not text:
        return None
    try:
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _is_within(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def _forbidden_name(name: str) -> bool:
    low = name.lower()
    if low == ".env" or low.startswith(".env.") or low.endswith(".env"):
        return True
    if low in _KEY_BASENAMES or any(low.startswith(base + ".") for base in _KEY_BASENAMES):
        return True
    if any(low.endswith(suffix) for suffix in _KEY_SUFFIXES):
        return True
    if "private-key" in low or "private_key" in low or "privatekey" in low:
        return True
    return False


def _valid_file_name(name: str) -> bool:
    if not name or name in {".", ".."} or len(name) > 200:
        return False
    if any(ch in name for ch in ('/', '\\', '\x00')) or any(ord(ch) < 32 for ch in name):
        return False
    return True


def _sniff_image(data: bytes) -> tuple[str, str] | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png", KIND_MIMES["png"]
    if data.startswith(b"\xff\xd8\xff"):
        return "jpeg", KIND_MIMES["jpeg"]
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "gif", KIND_MIMES["gif"]
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp", KIND_MIMES["webp"]
    return None


_MP4_BRANDS = frozenset(
    {
        b"isom",
        b"iso2",
        b"iso3",
        b"iso4",
        b"iso5",
        b"iso6",
        b"iso7",
        b"iso8",
        b"mp41",
        b"mp42",
        b"mp71",
        b"avc1",
        b"dash",
        b"msnv",
        b"M4V ",
        b"m4v ",
        b"F4V ",
        b"f4v ",
        b"3gp4",
        b"3gp5",
        b"3gp6",
        b"3g2a",
    }
)
_MOV_BRANDS = frozenset({b"qt  "})
_ISO_MEDIA_ATOMS = frozenset({b"moov", b"mdat", b"wide", b"free", b"skip", b"pnot"})


def _read_ebml_vint(data: bytes, pos: int, *, keep_marker: bool) -> tuple[int, int] | None:
    if pos < 0 or pos >= len(data):
        return None
    first = data[pos]
    if first == 0:
        return None
    mask = 0x80
    length = 1
    while length <= 8 and not (first & mask):
        mask >>= 1
        length += 1
    if length > 8 or pos + length > len(data):
        return None
    if keep_marker:
        value = int.from_bytes(data[pos : pos + length], "big")
    else:
        value = first & (mask - 1)
        for offset in range(1, length):
            value = (value << 8) | data[pos + offset]
    return value, pos + length


def _ebml_doc_type(data: bytes) -> bytes | None:
    if not data.startswith(b"\x1a\x45\xdf\xa3"):
        return None
    size = _read_ebml_vint(data, 4, keep_marker=False)
    if size is None:
        return None
    header_size, pos = size
    if header_size <= 0 or header_size > 4096 or pos + header_size > len(data):
        return None
    end = pos + header_size
    while pos < end:
        id_v = _read_ebml_vint(data, pos, keep_marker=True)
        if id_v is None:
            return None
        elem_id, pos = id_v
        size_v = _read_ebml_vint(data, pos, keep_marker=False)
        if size_v is None:
            return None
        elem_size, pos = size_v
        if pos + elem_size > len(data):
            return None
        if elem_id == 0x4282:
            return data[pos : pos + elem_size]
        pos += elem_size
    return None


def _sniff_video(data: bytes) -> tuple[str, str] | None:
    """Detect MP4, MOV (ISO BMFF) and WebM (EBML DocType) from content bytes."""
    if len(data) >= 12 and data[4:8] == b"ftyp":
        major = data[8:12]
        if major in _MOV_BRANDS:
            return "mov", KIND_MIMES["mov"]
        if major in _MP4_BRANDS:
            return "mp4", KIND_MIMES["mp4"]
        box_size = int.from_bytes(data[:4], "big")
        if 16 <= box_size <= len(data):
            for offset in range(16, box_size - 3, 4):
                brand = data[offset : offset + 4]
                if brand in _MOV_BRANDS:
                    return "mov", KIND_MIMES["mov"]
                if brand in _MP4_BRANDS:
                    return "mp4", KIND_MIMES["mp4"]
        return None
    if len(data) >= 8 and data[4:8] in _ISO_MEDIA_ATOMS:
        if int.from_bytes(data[:4], "big") >= 8:
            return "mov", KIND_MIMES["mov"]
        return None
    if data.startswith(b"\x1a\x45\xdf\xa3") and _ebml_doc_type(data) == b"webm":
        return "webm", KIND_MIMES["webm"]
    return None


def _jpeg_dimensions(data: bytes) -> tuple[int, int]:
    i = 2
    size = len(data)
    sof_markers = {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}
    while i < size:
        if data[i] != 0xFF:
            i += 1
            continue
        while i < size and data[i] == 0xFF:
            i += 1
        if i >= size:
            break
        marker = data[i]
        i += 1
        if marker in (0xD8, 0xD9) or 0xD0 <= marker <= 0xD7:
            continue
        if i + 2 > size:
            break
        seg_len = struct.unpack(">H", data[i : i + 2])[0]
        if seg_len < 2 or i + seg_len > size:
            break
        if marker in sof_markers:
            if seg_len < 7:
                break
            height, width = struct.unpack(">HH", data[i + 3 : i + 7])
            return width, height
        if marker == 0xDA:
            break
        i += seg_len
    raise ArtifactUnsupported("Invalid JPEG image header")


def _webp_dimensions(data: bytes) -> tuple[int, int]:
    if len(data) < 20:
        raise ArtifactUnsupported("Invalid WebP image header")
    chunk = data[12:16]
    if chunk == b"VP8X":
        if len(data) < 30:
            raise ArtifactUnsupported("Invalid WebP image header")
        width = int.from_bytes(data[24:27], "little") + 1
        height = int.from_bytes(data[27:30], "little") + 1
        return width, height
    if chunk == b"VP8L":
        if len(data) < 25 or data[20] != 0x2F:
            raise ArtifactUnsupported("Invalid WebP image header")
        bits = int.from_bytes(data[21:25], "little")
        width = 1 + (bits & 0x3FFF)
        height = 1 + ((bits >> 14) & 0x3FFF)
        return width, height
    if chunk == b"VP8 ":
        if len(data) < 30 or data[23:26] != b"\x9d\x01\x2a":
            raise ArtifactUnsupported("Invalid WebP image header")
        width = struct.unpack("<H", data[26:28])[0] & 0x3FFF
        height = struct.unpack("<H", data[28:30])[0] & 0x3FFF
        return width, height
    raise ArtifactUnsupported("Unsupported WebP image chunk")


def image_dimensions(kind: str, data: bytes) -> tuple[int, int]:
    """Return (width, height) for a sniffed V1 image kind, or reject the header."""
    if kind == "png":
        if len(data) < 24 or data[12:16] != b"IHDR":
            raise ArtifactUnsupported("Invalid PNG image header")
        width, height = struct.unpack(">II", data[16:24])
    elif kind == "jpeg":
        width, height = _jpeg_dimensions(data)
    elif kind == "gif":
        if len(data) < 10:
            raise ArtifactUnsupported("Invalid GIF image header")
        width, height = struct.unpack("<HH", data[6:10])
    elif kind == "webp":
        width, height = _webp_dimensions(data)
    else:
        raise ArtifactUnsupported("Unsupported image kind")
    if width <= 0 or height <= 0:
        raise ArtifactUnsupported("Invalid image dimensions")
    return width, height


def _looks_like_diagram_json(text: str) -> bool:
    """Whether the bytes are a JSON object shaped like an editable diagram.

    Sniffing stays content-only (never the filename): any JSON object naming a
    version plus nodes or edges is the diagram kind, even when the body is
    hostile or oversized. The web viewer validates it strictly and refuses it
    with a readable error; the store still serves it as inert text.
    """
    stripped = text.lstrip()
    if not stripped.startswith("{"):
        return False
    try:
        obj = json.loads(stripped)
    except (ValueError, RecursionError):
        return False
    if not isinstance(obj, dict):
        return False
    return "version" in obj and ("nodes" in obj or "edges" in obj)


def _looks_like_review_json(text: str) -> bool:
    """Whether the bytes are a JSON object carrying a guided review's two core keys.

    Sniffing stays content-only: any JSON object naming both `guide` and `patch`
    is the review kind. The strict validator then decides whether it may be
    published or served.
    """
    stripped = text.lstrip()
    if not stripped.startswith("{"):
        return False
    try:
        obj = json.loads(stripped)
    except (ValueError, RecursionError):
        return False
    return isinstance(obj, dict) and "guide" in obj and "patch" in obj


def _review_fail(path: str, message: str) -> None:
    raise ArtifactUnprocessable(f"Invalid review artifact: {path}: {message}")


def _js_string_length(value: str) -> int:
    """String length as JavaScript counts it (UTF-16 code units)."""
    return len(value) + sum(1 for ch in value if ord(ch) > 0xFFFF)


def _review_exact_record(value: Any, path: str, allowed: tuple[str, ...]) -> dict[str, Any]:
    if not isinstance(value, dict):
        _review_fail(path, "must be an object")
    if "__proto__" in value:
        _review_fail(path, "forbidden __proto__ key")
    for key in value:
        if not isinstance(key, str):
            _review_fail(path, "symbol keys are not allowed")
        if key not in allowed:
            _review_fail(f"{path}.{key}", "unexpected key")
    for key in allowed:
        if key not in value:
            _review_fail(f"{path}.{key}", "missing key")
    return value


def _review_text(value: Any, path: str, max_length: int) -> str:
    if not isinstance(value, str):
        _review_fail(path, "must be a string")
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        _review_fail(path, "must be valid UTF-8 text")
    if value.strip() == "":
        _review_fail(path, "must be a non-empty string")
    if _js_string_length(value) > max_length:
        _review_fail(path, f"must be at most {max_length} characters")
    return value


def _review_file_path(value: Any, path: str) -> str:
    file = _review_text(value, path, 512)
    if _REVIEW_FILE_FORBIDDEN_RE.search(file):
        _review_fail(path, "must be a single-line path")
    return file


def _validate_review_guide(value: Any) -> dict[str, Any]:
    record = _review_exact_record(value, "guide", ("title", "intent", "sections", "unplacedFiles"))
    title = _review_text(record["title"], "guide.title", 120)
    intent = _review_text(record["intent"], "guide.intent", 2000)
    raw_sections = record["sections"]
    if not isinstance(raw_sections, list):
        _review_fail("guide.sections", "must be an array")
    sections: list[dict[str, Any]] = []
    for index, entry in enumerate(raw_sections):
        path = f"guide.sections[{index}]"
        section = _review_exact_record(entry, path, ("title", "overview", "diffs"))
        section_title = _review_text(section["title"], f"{path}.title", 120)
        overview = _review_text(section["overview"], f"{path}.overview", 2000)
        raw_diffs = section["diffs"]
        if not isinstance(raw_diffs, list):
            _review_fail(f"{path}.diffs", "must be an array")
        diffs: list[dict[str, Any]] = []
        for diff_index, diff_entry in enumerate(raw_diffs):
            diff_path = f"{path}.diffs[{diff_index}]"
            diff = _review_exact_record(diff_entry, diff_path, ("file", "summary"))
            diffs.append(
                {
                    "file": _review_file_path(diff["file"], f"{diff_path}.file"),
                    "summary": _review_text(diff["summary"], f"{diff_path}.summary", 500),
                }
            )
        sections.append({"title": section_title, "overview": overview, "diffs": diffs})
    raw_unplaced = record["unplacedFiles"]
    if not isinstance(raw_unplaced, list):
        _review_fail("guide.unplacedFiles", "must be an array")
    unplaced = [_review_file_path(entry, f"guide.unplacedFiles[{index}]") for index, entry in enumerate(raw_unplaced)]
    return {"title": title, "intent": intent, "sections": sections, "unplacedFiles": unplaced}


def _validate_review_pr(value: Any) -> dict[str, Any]:
    record = _review_exact_record(value, "pr", ("repo", "number", "head_sha"))
    repo = record["repo"]
    if not isinstance(repo, str) or not _REVIEW_PR_REPO_RE.fullmatch(repo):
        _review_fail("pr.repo", "must be owner/name")
    number = record["number"]
    if isinstance(number, bool) or not isinstance(number, int) or number <= 0:
        _review_fail("pr.number", "must be a positive integer")
    head_sha = record["head_sha"]
    if not isinstance(head_sha, str) or not _REVIEW_HEAD_SHA_RE.fullmatch(head_sha):
        _review_fail("pr.head_sha", "must be 7-40 hex characters")
    return {"repo": repo, "number": number, "head_sha": head_sha}


def _validate_review_gate(value: Any) -> str:
    if not isinstance(value, str) or ".." in value or not _REVIEW_GATE_RE.fullmatch(value):
        _review_fail("gate", "must be a gate id")
    return value


def _review_pr_ref(payload: dict[str, Any]) -> dict[str, Any] | None:
    """`{repo, number}` of the PR a validated review is about, or None when it names none.

    Only these two fields, straight from the payload `_validate_review_pr` already
    accepted: they are what a PR link carries, and nothing else about the PR goes
    on a listing. The reviewed head stays in the stored file.
    """
    pr = payload.get("pr")
    if not isinstance(pr, dict):
        return None
    return {"repo": pr["repo"], "number": pr["number"]}


def validate_review_payload(payload: Any) -> dict[str, Any]:
    """Validate one `{guide, patch, pr?, gate?}` review payload strictly.

    Mirrors `validateGuide` in web/src/lib/guidedReview.ts: exact keys on every
    object, no `__proto__`, plain non-empty capped strings, single-line file
    paths, plus the patch and PR/gate rules. Raises `ArtifactUnprocessable`
    (422) on any shape error and `ArtifactTooLarge` (413) when the patch is
    over 2 MB.
    """
    if not isinstance(payload, dict):
        _review_fail("review", "must be an object")
    if "__proto__" in payload:
        _review_fail("review", "forbidden __proto__ key")
    for key in payload:
        if not isinstance(key, str):
            _review_fail("review", "symbol keys are not allowed")
        if key not in ("guide", "patch", "pr", "gate"):
            _review_fail(f"review.{key}", "unexpected key")
    for required in ("guide", "patch"):
        if required not in payload:
            _review_fail(f"review.{required}", "missing key")
    guide = _validate_review_guide(payload["guide"])
    patch = payload["patch"]
    if not isinstance(patch, str):
        _review_fail("review.patch", "must be a string")
    try:
        patch_bytes = len(patch.encode("utf-8"))
    except UnicodeEncodeError:
        _review_fail("review.patch", "must be valid UTF-8 text")
    if patch_bytes > MAX_REVIEW_PATCH_BYTES:
        raise ArtifactTooLarge("Review patch exceeds the 2 MB cap")
    out: dict[str, Any] = {"guide": guide, "patch": patch}
    if "pr" in payload:
        out["pr"] = _validate_review_pr(payload["pr"])
    if "gate" in payload:
        out["gate"] = _validate_review_gate(payload["gate"])
    return out


def _parse_review_bytes(data: bytes) -> dict[str, Any]:
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ArtifactUnprocessable("Invalid review artifact: must be UTF-8 JSON") from exc
    if text.startswith("\ufeff"):
        text = text[1:]
    try:
        payload = json.loads(text)
    except (ValueError, RecursionError) as exc:
        raise ArtifactUnprocessable("Invalid review artifact: malformed JSON") from exc
    return validate_review_payload(payload)


def _sniff_text(data: bytes) -> tuple[str, str]:
    if _PRIVATE_KEY_RE.search(data):
        raise ArtifactForbidden("Private key material cannot be ingested")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ArtifactUnsupported("Unsupported binary content") from exc
    if "\x00" in text:
        raise ArtifactUnsupported("Unsupported binary content")
    controls = sum(1 for ch in text if ord(ch) < 32 and ch not in "\t\n\r\f\b")
    if controls > max(2, len(text) // 50):
        raise ArtifactUnsupported("Unsupported binary content")
    text = text.lstrip("\ufeff")
    markup = _strip_markup_prolog(text)
    if _SVG_START_RE.match(markup):
        return "svg", KIND_MIMES["svg"]
    if _HTML_START_RE.match(markup):
        return "html", KIND_MIMES["html"]
    if _looks_like_review_json(text):
        # Content-sniffed reviews get the same strict validation as named ones.
        _parse_review_bytes(data)
        return "reviewjson", KIND_MIMES["reviewjson"]
    if _looks_like_diagram_json(text):
        return "diagramjson", KIND_MIMES["diagramjson"]
    if _DOT_START_RE.match(text):
        return "dot", KIND_MIMES["dot"]
    if _MMD_START_RE.match(text):
        return "mmd", KIND_MIMES["mmd"]
    if _MD_SIGNAL_RE.search(text):
        return "md", KIND_MIMES["md"]
    return "txt", KIND_MIMES["txt"]


def sniff_content(data: bytes) -> tuple[str, str]:
    """Detect a V1 kind and declared MIME from bytes (never from an extension)."""
    image = _sniff_image(data)
    if image is not None:
        return image
    video = _sniff_video(data)
    if video is not None:
        return video
    return _sniff_text(data)


@dataclass(slots=True)
class ArtifactSource:
    path: Path
    name: str
    data: bytes
    kind: str
    mime: str
    sha256: str
    bytes: int
    #: For a `reviewjson` file, the pull request the review is about (`repo`, `number`),
    #: taken from the bytes the store just validated; None for every other kind and for a
    #: review that names no PR. Recorded on the file record so the listing alone can match
    #: a PR link to its review; the reviewed head stays in the file.
    review_pr: dict[str, Any] | None = None


class ArtifactStore:
    """Filesystem-backed immutable store rooted at ``<state_dir>/artifacts``."""

    def __init__(
        self,
        cfg: BoardConfig,
        *,
        store_dir: Path | None = None,
        allowed_roots_fn: Callable[[], Iterable[Path]] | None = None,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self.cfg = cfg
        self.store_dir = Path(store_dir) if store_dir is not None else (cfg.state_dir / "artifacts")
        self._allowed_roots_fn = allowed_roots_fn
        self.clock = clock

    # --- allowlisted roots -------------------------------------------------

    def allowed_roots(self) -> list[Path]:
        """Canonical configured ingest roots, recomputed so new worktrees appear."""
        if self._allowed_roots_fn is not None:
            raw: list[Any] = list(self._allowed_roots_fn())
        else:
            cfg = self.cfg
            raw = []
            raw.extend(cfg.artifacts_roots)
            worktrees_dir = (
                cfg.artifacts_worktrees_dir
                or cfg.workers_local_base_dir
                or (cfg.state_dir / "worktrees")
            )
            try:
                if worktrees_dir.is_dir() and not worktrees_dir.is_symlink():
                    for child in sorted(worktrees_dir.iterdir()):
                        if not (child.is_dir() and not child.is_symlink()):
                            continue
                        candidate = child / ".amaryl-artifacts"
                        if candidate.is_dir() and not candidate.is_symlink():
                            raw.append(candidate)
                        try:
                            grandchildren = sorted(child.iterdir())
                        except OSError:
                            continue
                        for grandchild in grandchildren:
                            if not (grandchild.is_dir() and not grandchild.is_symlink()):
                                continue
                            nested_candidate = grandchild / ".amaryl-artifacts"
                            if nested_candidate.is_dir() and not nested_candidate.is_symlink():
                                raw.append(nested_candidate)
            except OSError:
                pass
            for target in cfg.pair_targets.values():
                try:
                    candidate = target.repo / ".amaryl-artifacts"
                    if candidate.is_dir() and not candidate.is_symlink():
                        raw.append(candidate)
                except OSError:
                    pass
            if cfg.cwd:
                candidate = Path(cfg.cwd) / ".amaryl-artifacts"
                if candidate.is_dir() and not candidate.is_symlink():
                    raw.append(candidate)
            if cfg.artifacts_agy_data_dir is not None:
                raw.append(cfg.artifacts_agy_data_dir)
        roots: list[Path] = []
        seen: set[Path] = set()
        for item in raw:
            if item is None:
                continue
            try:
                path = Path(item).expanduser()
                if not path.is_dir():
                    continue
                resolved = Path(os.path.realpath(path))
                if not resolved.is_dir():
                    continue
            except OSError:
                continue
            if resolved not in seen:
                seen.add(resolved)
                roots.append(resolved)
        return roots

    @staticmethod
    def _web_socket_paths(cfg: BoardConfig) -> set[Path]:
        paths: set[Path] = set()
        for candidate in (cfg.web_socket_path, cfg.resolved_web_socket):
            if candidate is None:
                continue
            try:
                paths.add(Path(os.path.abspath(os.path.realpath(candidate))))
                paths.add(Path(os.path.abspath(candidate)))
            except OSError:
                continue
        return paths

    def _resolve_source(self, raw: Any) -> Path:
        if not isinstance(raw, (str, os.PathLike)):
            raise ArtifactBadRequest("Each artifact file must be a path string")
        try:
            raw_s = os.fspath(raw)
        except TypeError as exc:
            raise ArtifactBadRequest("Each artifact file must be a path string") from exc
        if not isinstance(raw_s, str) or not raw_s.strip():
            raise ArtifactBadRequest("Artifact file path cannot be empty")
        if "\x00" in raw_s or "\n" in raw_s or "\r" in raw_s:
            raise ArtifactForbidden("Invalid artifact file path")
        if re.match(r"^[A-Za-z][A-Za-z0-9+.-]*://", raw_s):
            raise ArtifactForbidden("Network paths cannot be ingested")
        if ".." in raw_s.replace("\\", "/").split("/"):
            raise ArtifactForbidden("Path traversal is not allowed")

        roots = self.allowed_roots()
        if not roots:
            raise ArtifactForbidden("No configured artifact ingest roots are available")

        raw_path = Path(raw_s)
        chosen: Path | None = None
        if raw_path.is_absolute():
            abs_raw = Path(os.path.abspath(raw_s))
            containing = [root for root in roots if _is_within(abs_raw, root)]
            if not containing:
                raise ArtifactForbidden("Path is outside configured artifact roots")
            chosen = abs_raw
        else:
            existing: list[Path] = []
            for root in roots:
                candidate = root / raw_s
                if os.path.lexists(candidate):
                    existing.append(candidate)
            if not existing:
                raise ArtifactNotFound("Source file was not found in configured artifact roots")
            chosen = existing[0]

        root = next((r for r in roots if _is_within(chosen, r)), None)
        if root is None:
            raise ArtifactForbidden("Path is outside configured artifact roots")
        try:
            rel = chosen.relative_to(root)
        except ValueError as exc:
            raise ArtifactForbidden("Path is outside configured artifact roots") from exc

        cur = root
        for part in rel.parts:
            cur = cur / part
            try:
                st = os.lstat(cur)
            except FileNotFoundError as exc:
                raise ArtifactNotFound("Source file was not found") from exc
            except OSError as exc:
                raise ArtifactForbidden("Source path is not accessible") from exc
            if stat.S_ISLNK(st.st_mode):
                raise ArtifactForbidden("Symlink paths are not allowed")
            if cur != chosen and stat.S_ISSOCK(st.st_mode):
                raise ArtifactForbidden("Socket paths cannot be ingested")
        try:
            st = os.lstat(chosen)
        except OSError as exc:
            raise ArtifactForbidden("Source path is not accessible") from exc
        if stat.S_ISLNK(st.st_mode):
            raise ArtifactForbidden("Symlink paths are not allowed")
        if stat.S_ISSOCK(st.st_mode):
            raise ArtifactForbidden("Socket paths cannot be ingested")
        if not stat.S_ISREG(st.st_mode):
            raise ArtifactForbidden("Only regular files can be ingested")

        real = Path(os.path.realpath(chosen))
        if not _is_within(real, root):
            raise ArtifactForbidden("Path escapes configured artifact roots")
        if real in self._web_socket_paths(self.cfg) or Path(os.path.abspath(chosen)) in self._web_socket_paths(self.cfg):
            raise ArtifactForbidden("The web socket path cannot be ingested")
        if _forbidden_name(chosen.name):
            raise ArtifactForbidden("Forbidden source file cannot be ingested")
        return chosen

    # --- reading, sniffing, caps ------------------------------------------

    def _read_source(self, path: Path, *, name: str | None = None) -> ArtifactSource:
        file_name = name if name is not None else path.name
        try:
            lst = os.lstat(path)
        except OSError as exc:
            raise ArtifactNotFound("Source file is not readable") from exc
        if lst.st_size > MAX_VIDEO_BYTES:
            raise ArtifactTooLarge("File exceeds the maximum ingest size")
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        try:
            fd = os.open(path, flags)
        except OSError as exc:
            raise ArtifactForbidden("Source file cannot be opened safely") from exc
        try:
            fst = os.fstat(fd)
            if not stat.S_ISREG(fst.st_mode):
                raise ArtifactForbidden("Only regular files can be ingested")
            with os.fdopen(fd, "rb") as handle:
                fd = -1
                head = handle.read(min(fst.st_size, 65536))
                image = _sniff_image(head)
                video = None if image is not None else _sniff_video(head)
                review_pr: dict[str, Any] | None = None
                if image is not None:
                    if fst.st_size > MAX_IMAGE_BYTES:
                        raise ArtifactTooLarge("Image exceeds the 10 MB cap")
                    data = head + handle.read(MAX_IMAGE_BYTES + 1 - len(head))
                    if len(data) > MAX_IMAGE_BYTES:
                        raise ArtifactTooLarge("Image exceeds the 10 MB cap")
                    if _PRIVATE_KEY_RE.search(data):
                        raise ArtifactForbidden("Private key material cannot be ingested")
                    kind, mime = image
                    width, height = image_dimensions(kind, data)
                    if width * height > MAX_IMAGE_PIXELS:
                        raise ArtifactTooLarge("Image exceeds the 50 MP cap")
                elif video is not None:
                    if fst.st_size > MAX_VIDEO_BYTES:
                        raise ArtifactTooLarge("Video exceeds the 100 MB cap")
                    data = head + handle.read(MAX_VIDEO_BYTES + 1 - len(head))
                    if len(data) > MAX_VIDEO_BYTES:
                        raise ArtifactTooLarge("Video exceeds the 100 MB cap")
                    if _PRIVATE_KEY_RE.search(head):
                        raise ArtifactForbidden("Private key material cannot be ingested")
                    kind, mime = video
                else:
                    # A review artifact is named `*.review.json` and validated strictly on
                    # publish; a small unnamed file whose content carries both core keys is
                    # sniffed as a review too, never trusted on its extension.
                    review_candidate = file_name.endswith(_REVIEW_FILE_SUFFIX)
                    if not review_candidate and fst.st_size <= len(head):
                        try:
                            head_text = head.decode("utf-8").lstrip("\ufeff")
                        except UnicodeDecodeError:
                            head_text = ""
                        review_candidate = _looks_like_review_json(head_text)
                    if review_candidate:
                        if fst.st_size > MAX_REVIEW_BYTES:
                            raise ArtifactTooLarge("Review artifact exceeds the 8 MB cap")
                        data = head + handle.read(MAX_REVIEW_BYTES + 1 - len(head))
                        if len(data) > MAX_REVIEW_BYTES:
                            raise ArtifactTooLarge("Review artifact exceeds the 8 MB cap")
                        if _PRIVATE_KEY_RE.search(data):
                            raise ArtifactForbidden("Private key material cannot be ingested")
                        review_payload = _parse_review_bytes(data)
                        kind, mime = "reviewjson", KIND_MIMES["reviewjson"]
                        review_pr = _review_pr_ref(review_payload)
                    else:
                        if fst.st_size > MAX_TEXT_BYTES:
                            raise ArtifactTooLarge("Text artifact exceeds the 512 KB cap")
                        data = head + handle.read(MAX_TEXT_BYTES + 1 - len(head))
                        if len(data) > MAX_TEXT_BYTES:
                            raise ArtifactTooLarge("Text artifact exceeds the 512 KB cap")
                        kind, mime = _sniff_text(data)
        finally:
            if fd >= 0:
                os.close(fd)
        return ArtifactSource(
            path=path,
            name=file_name,
            data=data,
            kind=kind,
            mime=mime,
            sha256=hashlib.sha256(data).hexdigest(),
            bytes=len(data),
            review_pr=review_pr,
        )

    # --- ingest ------------------------------------------------------------

    def ingest(
        self,
        *,
        repo: str,
        files: Any,
        title: str = "",
        owner_target: str = "",
        owner_harness: str = "",
        status: str = "ready",
        widgets: Any = None,
    ) -> dict[str, Any]:
        try:
            safe_repo = validate_repo_slug(repo)
        except ValueError as exc:
            raise ArtifactBadRequest(str(exc)) from exc

        entries: list[Any]
        if isinstance(files, (str, os.PathLike)):
            entries = [files]
        elif isinstance(files, (list, tuple)):
            entries = list(files)
        else:
            raise ArtifactBadRequest("files must be a non-empty list of paths")
        if not entries:
            raise ArtifactBadRequest("At least one artifact file is required")
        if len(entries) > MAX_FILES_PER_ARTIFACT:
            raise ArtifactTooLarge("Too many files in one artifact")

        raw_paths: list[tuple[Any, str | None]] = []
        for entry in entries:
            if isinstance(entry, dict):
                raw_path = (
                    entry.get("path")
                    or entry.get("source")
                    or entry.get("source_path")
                    or entry.get("sourcePath")
                )
                override = entry.get("name")
                if override is not None and (not isinstance(override, str) or not _valid_file_name(override)):
                    raise ArtifactBadRequest("Invalid artifact file name")
            else:
                raw_path = entry
                override = None
            if raw_path is None:
                raise ArtifactBadRequest("Each artifact file needs a path")
            raw_paths.append((raw_path, override))

        resolved = [(self._resolve_source(raw), override) for raw, override in raw_paths]
        total_expected = 0
        for path, _override in resolved:
            try:
                total_expected += os.lstat(path).st_size
            except OSError as exc:
                raise ArtifactNotFound("Source file is not readable") from exc
        if total_expected > MAX_ARTIFACT_TOTAL_BYTES:
            raise ArtifactTooLarge("Artifact total exceeds the 150 MB cap")

        sources: list[ArtifactSource] = []
        seen_names: set[str] = set()
        total_bytes = 0
        for path, override in resolved:
            source = self._read_source(path, name=override)
            if override is not None:
                source.name = override
            if not _valid_file_name(source.name):
                raise ArtifactBadRequest("Invalid artifact file name")
            if _forbidden_name(source.name):
                raise ArtifactForbidden("Forbidden source file cannot be ingested")
            if source.name in seen_names:
                raise ArtifactBadRequest("Duplicate artifact file name")
            seen_names.add(source.name)
            total_bytes += source.bytes
            if total_bytes > MAX_ARTIFACT_TOTAL_BYTES:
                raise ArtifactTooLarge("Artifact total exceeds the 150 MB cap")
            sources.append(source)

        clean_title = self._clean_meta(title, 200, "title") or sources[0].name
        clean_owner_target = self._clean_meta(owner_target, 200, "ownerTarget")
        clean_owner_harness = self._clean_meta(owner_harness, 100, "ownerHarness")
        clean_status = self._clean_meta(status, 32, "status") or "ready"
        if not _STATUS_RE.fullmatch(clean_status):
            raise ArtifactBadRequest("Invalid artifact status")

        if widgets is None:
            widgets_list: list[Any] = []
        elif isinstance(widgets, list):
            widgets_list = widgets
        else:
            raise ArtifactBadRequest("widgets must be a list")
        if len(widgets_list) > MAX_WIDGETS:
            raise ArtifactBadRequest("Too many widgets")
        try:
            widgets_json = json.dumps(widgets_list, allow_nan=False, separators=(",", ":"), ensure_ascii=False)
        except (TypeError, ValueError) as exc:
            raise ArtifactBadRequest("widgets must be JSON-serializable") from exc
        if len(widgets_json.encode("utf-8")) > MAX_WIDGETS_JSON_BYTES:
            raise ArtifactTooLarge("widgets payload is too large")

        file_records = [
            {
                "name": source.name,
                "path": f"files/{source.sha256}",
                "kind": source.kind,
                "mime": source.mime,
                "bytes": source.bytes,
                "sha256": source.sha256,
                # A review's PR, on the listing, for the clients that match a PR link to its
                # review without opening every artifact. Not part of the content id: an
                # artifact stored before this field existed keeps its id.
                **({"pr": source.review_pr} if source.review_pr is not None else {}),
            }
            for source in sources
        ]
        artifact_id = self._content_id(
            repo=safe_repo,
            owner_target=clean_owner_target,
            owner_harness=clean_owner_harness,
            title=clean_title,
            status=clean_status,
            files=file_records,
            widgets=widgets_list,
        )

        repo_dir = self.store_dir / safe_repo
        if repo_dir.is_symlink():
            raise ArtifactForbidden("Artifact store path is not a directory")
        repo_dir.mkdir(parents=True, exist_ok=True)
        if not repo_dir.is_dir():
            raise ArtifactError("Artifact store path is not a directory")
        final_dir = repo_dir / artifact_id
        if final_dir.exists():
            if final_dir.is_symlink() or not final_dir.is_dir():
                raise ArtifactError("Artifact store entry is invalid")
            existing = self._read_manifest(final_dir)
            if existing is None or existing.get("id") != artifact_id:
                raise ArtifactError("Artifact store entry is corrupt")
            self.prune(repo=safe_repo)
            return existing

        created = _iso_utc(_now_utc(self.clock))
        manifest: dict[str, Any] = {
            "id": artifact_id,
            "repo": safe_repo,
            "ownerTarget": clean_owner_target,
            "ownerHarness": clean_owner_harness,
            "title": clean_title,
            "createdAt": created,
            "status": clean_status,
            "files": file_records,
            "widgets": widgets_list,
        }

        tmp_dir = Path(tempfile.mkdtemp(prefix=".ingest-", dir=str(repo_dir)))
        try:
            files_dir = tmp_dir / "files"
            files_dir.mkdir(mode=0o755)
            for source in sources:
                target = tmp_dir / "files" / source.sha256
                if not target.exists():
                    self._write_readonly(target, source.data)
            self._write_readonly(
                tmp_dir / "manifest.json",
                (json.dumps(manifest, indent=2, ensure_ascii=False) + "\n").encode("utf-8"),
            )
            os.chmod(tmp_dir, 0o755)
            try:
                os.rename(tmp_dir, final_dir)
                tmp_dir = None
            except OSError:
                if final_dir.is_dir() and not final_dir.is_symlink():
                    existing = self._read_manifest(final_dir)
                    if existing is not None and existing.get("id") == artifact_id:
                        self.prune(repo=safe_repo)
                        return existing
                raise
        finally:
            if tmp_dir is not None:
                self._remove_tree(tmp_dir)

        self.prune(repo=safe_repo)
        return manifest

    @staticmethod
    def _clean_meta(value: Any, max_len: int, field: str) -> str:
        if value is None:
            return ""
        if not isinstance(value, str):
            raise ArtifactBadRequest(f"{field} must be a string")
        if "\x00" in value:
            raise ArtifactBadRequest(f"{field} contains invalid characters")
        cleaned = value.strip()
        if len(cleaned) > max_len:
            raise ArtifactBadRequest(f"{field} is too long")
        return cleaned

    @staticmethod
    def _content_id(
        *,
        repo: str,
        owner_target: str,
        owner_harness: str,
        title: str,
        status: str,
        files: list[dict[str, Any]],
        widgets: list[Any],
    ) -> str:
        payload = {
            "repo": repo,
            "ownerTarget": owner_target,
            "ownerHarness": owner_harness,
            "title": title,
            "status": status,
            # `pr` on a review file record is a derived read of the stored bytes and is left
            # out here, so the id is the id of the artifact's content alone.
            "files": [{k: v for k, v in record.items() if k != "pr"} for record in files],
            "widgets": widgets,
        }
        raw = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        return hashlib.sha256(raw).hexdigest()

    @staticmethod
    def _write_readonly(path: Path, data: bytes) -> None:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o444)
        try:
            with os.fdopen(fd, "wb") as handle:
                fd = -1
                handle.write(data)
        finally:
            if fd >= 0:
                os.close(fd)
        try:
            os.chmod(path, 0o444)
        except OSError:
            pass

    # --- list / detail / file fetch ---------------------------------------

    @staticmethod
    def _read_manifest(artifact_dir: Path) -> dict[str, Any] | None:
        path = artifact_dir / "manifest.json"
        try:
            if path.is_symlink() or not path.is_file():
                return None
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        if not isinstance(data, dict):
            return None
        if not isinstance(data.get("files"), list) or not isinstance(data.get("widgets"), list):
            return None
        return data

    def list(self, repo: str | None = None) -> list[dict[str, Any]]:
        base = self.store_dir
        if not base.is_dir():
            return []
        if repo is not None:
            try:
                safe_repo = validate_repo_slug(repo)
            except ValueError as exc:
                raise ArtifactBadRequest(str(exc)) from exc
            self.prune(repo=safe_repo)
            repo_dirs = [base / safe_repo]
        else:
            self.prune()
            repo_dirs = []
            try:
                for child in base.iterdir():
                    if child.is_dir() and not child.is_symlink():
                        try:
                            validate_repo_slug(child.name)
                        except ValueError:
                            continue
                        repo_dirs.append(child)
            except OSError:
                return []
        out: list[dict[str, Any]] = []
        for repo_dir in repo_dirs:
            if repo_dir.is_symlink() or not repo_dir.is_dir():
                continue
            try:
                children = list(repo_dir.iterdir())
            except OSError:
                continue
            for child in children:
                if child.is_symlink() or not child.is_dir() or not ARTIFACT_ID_RE.fullmatch(child.name):
                    continue
                manifest = self._read_manifest(child)
                if (
                    manifest is not None
                    and manifest.get("id") == child.name
                    and manifest.get("repo") == repo_dir.name
                ):
                    out.append(manifest)
        out.sort(key=lambda item: (str(item.get("createdAt") or ""), str(item.get("id") or "")), reverse=True)
        return out

    def _artifact_dir(self, artifact_id: str) -> tuple[Path, dict[str, Any]]:
        if not isinstance(artifact_id, str) or ".." in artifact_id or "/" in artifact_id or "\\" in artifact_id:
            raise ArtifactForbidden("Invalid artifact id")
        if not ARTIFACT_ID_RE.fullmatch(artifact_id):
            raise ArtifactNotFound("Artifact not found")
        base = self.store_dir
        if base.is_dir():
            try:
                repo_dirs = list(base.iterdir())
            except OSError:
                repo_dirs = []
            for repo_dir in repo_dirs:
                if not repo_dir.is_dir() or repo_dir.is_symlink():
                    continue
                candidate = repo_dir / artifact_id
                if not candidate.is_dir() or candidate.is_symlink():
                    continue
                manifest = self._read_manifest(candidate)
                if (
                    manifest is not None
                    and manifest.get("id") == artifact_id
                    and manifest.get("repo") == repo_dir.name
                ):
                    return candidate, manifest
        raise ArtifactNotFound("Artifact not found")

    def get(self, artifact_id: str) -> dict[str, Any]:
        return self._artifact_dir(artifact_id)[1]

    def load_review(self, artifact_id: str) -> dict[str, Any]:
        """Load one stored `*.review.json` artifact for `GET /api/review?artifact=`.

        Returns `{guide, patch, session, pr?, gate?}`. `session` is the manifest's
        owning session (`ownerTarget`), never a value from the file. A missing
        artifact is 404; a non-review artifact or invalid stored content is 422.
        """
        _artifact_dir, manifest = self._artifact_dir(artifact_id)
        entry = next(
            (
                item
                for item in manifest.get("files") or []
                if isinstance(item, dict) and item.get("kind") == "reviewjson"
            ),
            None,
        )
        if entry is None:
            raise ArtifactUnprocessable("Artifact is not a review")
        entry_name = entry.get("name")
        if not isinstance(entry_name, str) or not entry_name:
            raise ArtifactUnprocessable("Artifact is not a review")
        _manifest, stored_entry, data = self.read_file(artifact_id, entry_name)
        if stored_entry.get("kind") != "reviewjson":
            raise ArtifactUnprocessable("Artifact is not a review")
        try:
            payload = _parse_review_bytes(data)
        except ArtifactTooLarge as exc:
            raise ArtifactUnprocessable(str(exc)) from exc
        owner = manifest.get("ownerTarget")
        out: dict[str, Any] = {
            "guide": payload["guide"],
            "patch": payload["patch"],
            "session": owner if isinstance(owner, str) else "",
        }
        if "pr" in payload:
            out["pr"] = payload["pr"]
        if "gate" in payload:
            out["gate"] = payload["gate"]
        return out

    def read_file(self, artifact_id: str, file_name: str) -> tuple[dict[str, Any], dict[str, Any], bytes]:
        if not isinstance(file_name, str) or not file_name:
            raise ArtifactBadRequest("Artifact file name is required")
        if ".." in file_name or "/" in file_name or "\\" in file_name or "\x00" in file_name:
            raise ArtifactForbidden("Invalid artifact file name")
        artifact_dir, manifest = self._artifact_dir(artifact_id)
        entry = next(
            (
                item
                for item in manifest.get("files") or []
                if isinstance(item, dict)
                and (item.get("name") == file_name or item.get("sha256") == file_name)
            ),
            None,
        )
        if entry is None:
            raise ArtifactNotFound("Artifact file not found")
        rel = str(entry.get("path") or "")
        parts = Path(rel).parts
        if not rel.startswith("files/") or ".." in parts or rel.startswith("/"):
            raise ArtifactForbidden("Invalid stored artifact path")
        path = artifact_dir / rel
        if path.is_symlink() or not path.is_file():
            raise ArtifactNotFound("Artifact file not found")
        real_dir = Path(os.path.realpath(artifact_dir))
        real_file = Path(os.path.realpath(path))
        if not _is_within(real_file, real_dir):
            raise ArtifactForbidden("Artifact file escapes its store directory")
        try:
            data = path.read_bytes()
        except OSError as exc:
            raise ArtifactNotFound("Artifact file not found") from exc
        if len(data) != int(entry.get("bytes") or -1) or hashlib.sha256(data).hexdigest() != entry.get("sha256"):
            raise ArtifactError("Stored artifact failed its integrity check", status_code=500)
        return manifest, entry, data

    def store_frame(
        self,
        artifact_id: str,
        data: bytes,
        *,
        content_type: str = "image/png",
    ) -> dict[str, Any]:
        """Store a paused-frame PNG beside one artifact, content-addressed by sha256.

        Accepts only image/png whose bytes carry the PNG signature, caps the body at
        2 MB, writes under ``<artifact>/frames/<sha256>.png`` only, and is idempotent:
        the same bytes return the same descriptor without rewriting the file.
        """
        media_type = content_type.split(";", 1)[0].strip().lower() if isinstance(content_type, str) else ""
        if media_type != "image/png":
            raise ArtifactUnsupported("Frame uploads must be image/png")
        if not isinstance(data, (bytes, bytearray)):
            raise ArtifactBadRequest("Frame body must be bytes")
        raw = bytes(data)
        if len(raw) > MAX_FRAME_BYTES:
            raise ArtifactTooLarge("Frame exceeds the 2 MB cap")
        if not raw.startswith(b"\x89PNG\r\n\x1a\n"):
            raise ArtifactUnsupported("Frame is not a PNG image")

        artifact_dir, _manifest = self._artifact_dir(artifact_id)
        real_store = Path(os.path.realpath(self.store_dir))
        real_artifact = Path(os.path.realpath(artifact_dir))
        if not _is_within(real_artifact, real_store) or real_artifact == real_store:
            raise ArtifactForbidden("Artifact directory escapes the store")
        frames_dir = artifact_dir / "frames"
        if frames_dir.is_symlink():
            raise ArtifactForbidden("Artifact frame path is not a directory")
        try:
            frames_dir.mkdir(mode=0o755, exist_ok=True)
        except OSError as exc:
            raise ArtifactError("Artifact frame directory cannot be created") from exc
        if not frames_dir.is_dir():
            raise ArtifactError("Artifact frame path is not a directory")
        real_frames = Path(os.path.realpath(frames_dir))
        if not _is_within(real_frames, real_artifact) or real_frames == real_artifact:
            raise ArtifactForbidden("Artifact frame path escapes its artifact")

        sha256 = hashlib.sha256(raw).hexdigest()
        frame_file = f"{sha256}.png"
        target = frames_dir / frame_file
        if target.is_symlink():
            raise ArtifactForbidden("Artifact frame path is not a regular file")
        if os.path.lexists(target):
            if not target.is_file():
                raise ArtifactError("Artifact frame store entry is invalid")
            real_target = Path(os.path.realpath(target))
            if not _is_within(real_target, real_frames):
                raise ArtifactForbidden("Artifact frame escapes its artifact")
            try:
                existing = target.read_bytes()
            except OSError as exc:
                raise ArtifactError("Artifact frame store entry is unreadable") from exc
            if existing != raw:
                raise ArtifactError("Artifact frame store entry is corrupt", status_code=500)
            return {"frameFile": frame_file, "sha256": sha256, "bytes": len(raw)}

        real_target = Path(os.path.realpath(target))
        if not _is_within(real_target, real_frames):
            raise ArtifactForbidden("Artifact frame escapes its artifact")
        try:
            self._write_readonly(target, raw)
        except FileExistsError:
            try:
                existing = target.read_bytes()
            except OSError as exc:
                raise ArtifactError("Artifact frame store entry is unreadable") from exc
            if existing != raw:
                raise ArtifactError("Artifact frame store entry is corrupt", status_code=500)
        except OSError as exc:
            raise ArtifactError("Artifact frame could not be stored") from exc
        return {"frameFile": frame_file, "sha256": sha256, "bytes": len(raw)}

    def read_frame(self, artifact_id: str, frame_file: str) -> bytes:
        """Read one stored paused-frame PNG beside an artifact.

        The name must be exactly 64 lowercase hex characters + ``.png``; the
        path must stay inside this artifact's own ``frames`` directory, with no
        symlinks on the frame or the directory, and the bytes must match the
        sha256 the name encodes.
        """
        if not isinstance(frame_file, str) or not frame_file:
            raise ArtifactBadRequest("Artifact frame name is required")
        if ".." in frame_file or "/" in frame_file or "\\" in frame_file or "\x00" in frame_file:
            raise ArtifactForbidden("Invalid artifact frame name")
        if not _FRAME_FILE_RE.fullmatch(frame_file):
            raise ArtifactForbidden("Invalid artifact frame name")
        artifact_dir, _manifest = self._artifact_dir(artifact_id)
        real_store = Path(os.path.realpath(self.store_dir))
        real_artifact = Path(os.path.realpath(artifact_dir))
        if not _is_within(real_artifact, real_store) or real_artifact == real_store:
            raise ArtifactForbidden("Artifact directory escapes the store")
        frames_dir = artifact_dir / "frames"
        if frames_dir.is_symlink():
            raise ArtifactForbidden("Artifact frame path is not a directory")
        if not frames_dir.is_dir():
            raise ArtifactNotFound("Artifact frame not found")
        real_frames = Path(os.path.realpath(frames_dir))
        if not _is_within(real_frames, real_artifact) or real_frames == real_artifact:
            raise ArtifactForbidden("Artifact frame path escapes its artifact")
        target = frames_dir / frame_file
        if target.is_symlink():
            raise ArtifactForbidden("Artifact frame path is not a regular file")
        if not target.is_file():
            raise ArtifactNotFound("Artifact frame not found")
        real_target = Path(os.path.realpath(target))
        if not _is_within(real_target, real_frames):
            raise ArtifactForbidden("Artifact frame escapes its artifact")
        try:
            data = target.read_bytes()
        except OSError as exc:
            raise ArtifactNotFound("Artifact frame not found") from exc
        if (
            len(data) > MAX_FRAME_BYTES
            or not data.startswith(b"\x89PNG\r\n\x1a\n")
            or hashlib.sha256(data).hexdigest() + ".png" != frame_file
        ):
            raise ArtifactError("Stored artifact frame failed its integrity check", status_code=500)
        return data

    # --- retention ---------------------------------------------------------

    def prune(self, *, repo: str | None = None, now: datetime | None = None) -> list[str]:
        """Prune store copies older than 30 days or beyond the last 50 per repo.

        Only directories under this store are removed; source files in ingest
        roots are never touched.
        """
        now_dt = _now_utc(self.clock) if now is None else (
            now.replace(tzinfo=timezone.utc) if now.tzinfo is None else now.astimezone(timezone.utc)
        )
        cutoff = now_dt - timedelta(days=RETENTION_DAYS)
        base = self.store_dir
        if not base.is_dir():
            return []
        if repo is not None:
            try:
                safe_repo = validate_repo_slug(repo)
            except ValueError as exc:
                raise ArtifactBadRequest(str(exc)) from exc
            repo_dirs = [base / safe_repo]
        else:
            try:
                repo_dirs = [p for p in base.iterdir() if p.is_dir() and not p.is_symlink()]
            except OSError:
                return []
        removed: list[str] = []
        for repo_dir in repo_dirs:
            if repo_dir.is_symlink() or not repo_dir.is_dir():
                continue
            entries: list[tuple[datetime | None, str, Path]] = []
            try:
                children = list(repo_dir.iterdir())
            except OSError:
                continue
            for child in children:
                if child.is_symlink() or not child.is_dir() or not ARTIFACT_ID_RE.fullmatch(child.name):
                    continue
                manifest = self._read_manifest(child)
                if (
                    manifest is None
                    or manifest.get("id") != child.name
                    or manifest.get("repo") != repo_dir.name
                ):
                    continue
                entries.append((_parse_created(manifest.get("createdAt")), child.name, child))
            entries.sort(key=lambda item: (item[0] or datetime.min.replace(tzinfo=timezone.utc), item[1]), reverse=True)
            for index, (created, artifact_id, path) in enumerate(entries):
                too_old = created is not None and created < cutoff
                if index >= RETENTION_MAX_PER_REPO or too_old:
                    if self._remove_tree(path):
                        removed.append(artifact_id)
        return removed

    def _remove_tree(self, path: Path) -> bool:
        try:
            real_base = Path(os.path.realpath(self.store_dir))
            real_path = Path(os.path.realpath(path))
        except OSError:
            return False
        if not _is_within(real_path, real_base) or real_path == real_base:
            return False
        try:
            if path.is_symlink():
                path.unlink()
                return True
            if not path.is_dir():
                return False
            for root, dirs, files in os.walk(path):
                if not os.path.islink(root):
                    try:
                        os.chmod(root, 0o755)
                    except OSError:
                        pass
                for dname in dirs:
                    dpath = os.path.join(root, dname)
                    if os.path.islink(dpath):
                        continue
                    try:
                        os.chmod(dpath, 0o755)
                    except OSError:
                        pass
                for fname in files:
                    fpath = os.path.join(root, fname)
                    if os.path.islink(fpath):
                        continue
                    try:
                        os.chmod(fpath, 0o644)
                    except OSError:
                        pass
            shutil.rmtree(path, ignore_errors=False)
            return True
        except OSError:
            return False


def resolve_byte_range(value: str | None, total: int) -> tuple[int, int] | None:
    """Resolve one HTTP Range header against a file of ``total`` bytes.

    Returns an inclusive (start, end) span, None when no Range header was sent,
    and raises ``ArtifactRangeNotSatisfiable`` for malformed or unsatisfiable ranges.
    """
    if value is None or not value.strip():
        return None
    header = value.strip()
    unit, sep, spec = header.partition("=")
    if not sep or unit.strip().lower() != "bytes":
        raise ArtifactRangeNotSatisfiable("Invalid Range header")
    spec = spec.strip()
    if not spec or "," in spec or "-" not in spec:
        raise ArtifactRangeNotSatisfiable("Invalid Range header")
    start_s, _, end_s = spec.partition("-")
    if total <= 0:
        raise ArtifactRangeNotSatisfiable("Requested range not satisfiable")
    if start_s == "":
        if not end_s.isdigit():
            raise ArtifactRangeNotSatisfiable("Invalid Range header")
        suffix = int(end_s)
        if suffix <= 0:
            raise ArtifactRangeNotSatisfiable("Requested range not satisfiable")
        return max(0, total - suffix), total - 1
    if not start_s.isdigit():
        raise ArtifactRangeNotSatisfiable("Invalid Range header")
    start = int(start_s)
    if end_s == "":
        end = total - 1
    else:
        if not end_s.isdigit():
            raise ArtifactRangeNotSatisfiable("Invalid Range header")
        end = int(end_s)
    if start >= total or end < start:
        raise ArtifactRangeNotSatisfiable("Requested range not satisfiable")
    return start, min(end, total - 1)


def serving_content(entry: dict[str, Any]) -> tuple[str, dict[str, str]]:
    """Return the safe Content-Type and per-kind response headers for a stored file."""
    kind = str(entry.get("kind") or "")
    name = str(entry.get("name") or "artifact")
    ascii_name = name.encode("ascii", "replace").decode("ascii")
    ascii_name = ascii_name.replace('"', "'").replace("\r", "").replace("\n", "")
    quoted = quote(name, safe="")
    if kind in IMAGE_KINDS or kind in VIDEO_KINDS:
        content_type = KIND_MIMES.get(kind, "application/octet-stream")
        disposition = f'inline; filename="{ascii_name}"; filename*=UTF-8\'\'{quoted}'
    elif kind in DOCUMENT_KINDS:
        content_type = "text/plain; charset=utf-8"
        disposition = f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{quoted}'
    else:
        content_type = "text/plain; charset=utf-8"
        disposition = f'inline; filename="{ascii_name}"; filename*=UTF-8\'\'{quoted}'
    headers = {
        "Content-Disposition": disposition,
        "Content-Security-Policy": "sandbox; default-src 'none'",
        **ARTIFACT_SECURITY_HEADERS,
    }
    return content_type, headers
