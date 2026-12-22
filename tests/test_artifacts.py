"""Visual Artifacts Slice A: immutable store, allowlisted ingest, caps, retention, /api/artifacts."""

from __future__ import annotations

import hashlib
import json
import os
import re
import struct
import zlib
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

import amaryl.artifacts as artifacts_mod
from amaryl.artifacts import (
    ARTIFACT_KINDS,
    ArtifactForbidden,
    ArtifactStore,
    ArtifactTooLarge,
    ArtifactUnsupported,
)
from amaryl.config import BoardConfig, load_config
from amaryl.web.server import create_app


# --- synthetic fixtures (no real paths, hosts, or secrets) -------------------


def _png_chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def png_bytes(width: int = 1, height: int = 1, *, full: bool = True) -> bytes:
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    sig = b"\x89PNG\r\n\x1a\n"
    if not full:
        return sig + _png_chunk(b"IHDR", ihdr)
    raw = b"".join(b"\x00" + b"\x00\x00\x00" * width for _ in range(height))
    return sig + _png_chunk(b"IHDR", ihdr) + _png_chunk(b"IDAT", zlib.compress(raw)) + _png_chunk(b"IEND", b"")


def jpeg_bytes(width: int = 2, height: int = 2) -> bytes:
    # Minimal SOI + SOF0 header carrying dimensions (content sniffing only).
    payload = struct.pack(">BHHB", 8, height, width, 3) + b"\x01\x11\x00\x02\x11\x00\x03\x11\x00"
    return b"\xff\xd8" + b"\xff\xc0" + struct.pack(">H", len(payload) + 2) + payload + b"\xff\xd9"


def gif_bytes(width: int = 2, height: int = 2) -> bytes:
    return b"GIF89a" + struct.pack("<HH", width, height) + b"\x00\x00\x00\x3b"


def webp_bytes(width: int = 2, height: int = 2) -> bytes:
    chunk_data = b"\x00\x00\x00\x00" + (width - 1).to_bytes(3, "little") + (height - 1).to_bytes(3, "little")
    body = b"WEBP" + b"VP8X" + struct.pack("<I", len(chunk_data)) + chunk_data
    return b"RIFF" + struct.pack("<I", len(body)) + body


def _base_cfg(tmp_path: Path, *, demo: bool = True) -> tuple[BoardConfig, Path, Path]:
    cfg = BoardConfig(demo=demo)
    cfg.state_dir = tmp_path / "state"
    cfg.credential_file = tmp_path / "config" / "board-token"
    cfg.web_webauthn_file = tmp_path / "config" / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    worktrees = tmp_path / "worktrees"
    wt_art = worktrees / "wt-1" / ".amaryl-artifacts"
    wt_art.mkdir(parents=True, exist_ok=True)
    agy = tmp_path / "agy-brain"
    agy.mkdir(exist_ok=True)
    cfg.artifacts_worktrees_dir = worktrees
    cfg.artifacts_agy_data_dir = agy
    return cfg, worktrees, agy


def _demo_app(tmp_path: Path) -> tuple[Any, BoardConfig, Path, Path]:
    cfg, worktrees, agy = _base_cfg(tmp_path, demo=True)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    return app, cfg, worktrees, agy


def _post_ingest(client: TestClient, files: list[str] | str, *, repo: str = "demo-repo", **extra: Any):
    entries = [files] if isinstance(files, str) else files
    body = {"repo": repo, "title": "Fixture artifact", "files": entries, **extra}
    return client.post("/api/artifacts", json=body)


def _manifest_keys() -> set[str]:
    return {
        "id", "repo", "ownerTarget", "ownerHarness", "title", "createdAt", "status", "files", "widgets",
    }


# --- config -----------------------------------------------------------------


def test_config_artifacts_roots_and_worktree_agy_defaults(tmp_path: Path) -> None:
    explicit = tmp_path / "explicit-root"
    explicit.mkdir()
    agy = tmp_path / "agy-root"
    agy.mkdir()
    worktrees = tmp_path / "wt"
    wt_art = worktrees / "one" / ".amaryl-artifacts"
    wt_art.mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()

    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(
        f"""
[rex]
state_dir = "{tmp_path / 'state'}"
[artifacts]
roots = ["{explicit}"]
worktrees_dir = "{worktrees}"
agy_data_dir = "{agy}"
""",
        encoding="utf-8",
    )
    cfg = load_config(cfg_path)
    assert explicit in cfg.artifacts_roots
    assert cfg.artifacts_worktrees_dir == worktrees
    assert cfg.artifacts_agy_data_dir == agy
    roots = ArtifactStore(cfg).allowed_roots()
    assert wt_art.resolve() in roots
    assert agy.resolve() in roots
    assert explicit.resolve() in roots
    assert outside.resolve() not in roots


def test_allowed_roots_discovers_two_level_worktree_roots_and_rejects_symlinks(tmp_path: Path) -> None:
    cfg, worktrees, _ = _base_cfg(tmp_path)
    two_level = worktrees / "bd-work.1" / "repo-a" / ".amaryl-artifacts"
    two_level.mkdir(parents=True)
    source = two_level / "prototype.html"
    source.write_text(
        "<!doctype html><html><body><h1>Prototype</h1><script>window.x = 1;</script></body></html>\n",
        encoding="utf-8",
    )

    outside = tmp_path / "outside"
    outside.mkdir()
    outside_file = outside / "secret.png"
    outside_file.write_bytes(png_bytes())

    # A symlinked intermediate level must not be discovered as a root.
    real_repo = tmp_path / "real-repo"
    (real_repo / ".amaryl-artifacts").mkdir(parents=True)
    (worktrees / "bd-work.2").mkdir()
    os.symlink(real_repo, worktrees / "bd-work.2" / "linked-repo")

    # A symlinked nested directory escaping the root must still be rejected.
    link_dir = two_level / "linked-dir"
    os.symlink(outside, link_dir)
    link_file = two_level / "escape.png"
    os.symlink(outside_file, link_file)

    store = ArtifactStore(cfg)
    roots = store.allowed_roots()
    assert two_level.resolve() in roots
    assert (real_repo / ".amaryl-artifacts").resolve() not in roots

    manifest = store.ingest(repo="demo-repo", files=[str(source)], title="Two-level prototype")
    assert manifest["files"][0]["kind"] == "html"
    assert manifest["files"][0]["mime"] == "text/html"

    for bad in (str(link_file), str(link_dir / "secret.png"), str(outside_file)):
        with pytest.raises(ArtifactForbidden):
            store.ingest(repo="demo-repo", files=[bad], title="bad")


def test_config_artifacts_env_overrides(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    one = tmp_path / "one"
    agy = tmp_path / "agy"
    wts = tmp_path / "wts"
    one.mkdir()
    agy.mkdir()
    wts.mkdir()
    monkeypatch.setenv("AMARYL_ARTIFACTS_ROOTS", str(one))
    monkeypatch.setenv("AMARYL_ARTIFACTS_WORKTREES_DIR", str(wts))
    monkeypatch.setenv("AMARYL_ARTIFACTS_AGY_DATA_DIR", str(agy))
    cfg = load_config(tmp_path / "missing.toml")
    assert one in cfg.artifacts_roots
    assert cfg.artifacts_worktrees_dir == wts
    assert cfg.artifacts_agy_data_dir == agy


# --- store ingest, sniffing, copy-on-ingest ---------------------------------


def test_ingest_configured_worktree_and_agy_png_manifest_and_copy(tmp_path: Path) -> None:
    cfg, worktrees, agy = _base_cfg(tmp_path)
    wt_art = worktrees / "wt-1" / ".amaryl-artifacts"
    src = wt_art / "shot.png"
    src.write_bytes(png_bytes(2, 2))
    agy_src = agy / "session-1" / "brain.png"
    agy_src.parent.mkdir(parents=True)
    agy_src.write_bytes(png_bytes(1, 1))
    store = ArtifactStore(cfg)

    m = store.ingest(
        repo="demo-repo",
        files=[str(src)],
        title="Worktree shot",
        owner_target="demo-repo:agy",
        owner_harness="agy",
        widgets=[{"kind": "table", "title": "Stats", "columns": [{"label": "A"}], "rows": [["1"]]}],
    )
    assert set(m) == _manifest_keys()
    assert re.fullmatch(r"[0-9a-f]{64}", m["id"])
    assert m["repo"] == "demo-repo"
    assert m["ownerTarget"] == "demo-repo:agy"
    assert m["ownerHarness"] == "agy"
    assert m["title"] == "Worktree shot"
    assert m["status"]
    assert m["createdAt"].endswith("Z")
    assert m["widgets"][0]["kind"] == "table"
    assert len(m["files"]) == 1
    f = m["files"][0]
    assert set(f) == {"name", "path", "kind", "mime", "bytes", "sha256"}
    assert f["name"] == "shot.png"
    assert f["kind"] == "png"
    assert f["mime"] == "image/png"
    assert f["bytes"] == len(png_bytes(2, 2))
    assert f["sha256"] == hashlib.sha256(png_bytes(2, 2)).hexdigest()
    assert not f["path"].startswith("/")
    store_dir = cfg.state_dir / "artifacts" / "demo-repo" / m["id"]
    manifest_on_disk = json.loads((store_dir / "manifest.json").read_text(encoding="utf-8"))
    assert manifest_on_disk == m
    copied = store_dir / f["path"]
    assert copied.is_file()
    assert copied.read_bytes() == png_bytes(2, 2)

    # agy configured data root ingests too
    m2 = store.ingest(repo="demo-repo", files=[str(agy_src)], title="Brain PNG")
    assert m2["files"][0]["kind"] == "png"
    assert m2["files"][0]["name"] == "brain.png"

    # Copy on ingest: editing the source after ingest cannot swap stored content.
    src.write_bytes(b"mutated-not-a-png")
    assert store.get(m["id"]) == m
    _, entry, stored = store.read_file(m["id"], "shot.png")
    assert entry["sha256"] == f["sha256"]
    assert hashlib.sha256(stored).hexdigest() == f["sha256"]
    assert stored == png_bytes(2, 2)


def test_sniffing_uses_content_not_extension_for_all_v1_kinds(tmp_path: Path) -> None:
    cfg, worktrees, _ = _base_cfg(tmp_path)
    wt_art = worktrees / "wt-1" / ".amaryl-artifacts"
    store = ArtifactStore(cfg)
    samples: dict[str, tuple[bytes, str, str]] = {
        "png": (png_bytes(), "png", "image/png"),
        "jpeg": (jpeg_bytes(), "jpeg", "image/jpeg"),
        "webp": (webp_bytes(), "webp", "image/webp"),
        "gif": (gif_bytes(), "gif", "image/gif"),
        "md": (b"# Heading\n\n- item\n", "md", "text/markdown"),
        "txt": (b"plain fixture text\n", "txt", "text/plain"),
        "html": (b"<!DOCTYPE html><html><body>hi</body></html>", "html", "text/html"),
        "mmd": (b"graph TD\n  A --> B\n", "mmd", "text/vnd.mermaid"),
        "dot": (b"digraph G {\n  A -> B;\n}\n", "dot", "text/vnd.graphviz"),
        "svg": (b'<svg viewBox="0 0 1 1"><rect width="1" height="1"/></svg>', "svg", "image/svg+xml"),
        "diagramjson": (
            b'{"version":1,"nodes":[{"id":"a","label":"A","x":0,"y":0}],"edges":[]}',
            "diagramjson",
            "application/json",
        ),
        "reviewjson": (
            json.dumps(
                {
                    "guide": {
                        "title": "Fixture review",
                        "intent": "Fixture intent.",
                        "sections": [{"title": "Chapter", "overview": "Overview.", "diffs": []}],
                        "unplacedFiles": [],
                    },
                    "patch": "diff --git a/a.txt b/a.txt\n",
                }
            ).encode("utf-8"),
            "reviewjson",
            "application/json",
        ),
        "mp4": (mp4_bytes(), "mp4", "video/mp4"),
        "webm": (webm_bytes(), "webm", "video/webm"),
        "mov": (mov_bytes(), "mov", "video/quicktime"),
    }
    assert set(samples) == set(ARTIFACT_KINDS)
    for want_kind, (data, _kind, want_mime) in samples.items():
        # Deliberately misleading extension: content decides.
        ext = ".bin" if want_kind not in {"txt", "bin"} else ".png"
        path = wt_art / f"fixture-{want_kind}{ext}"
        path.write_bytes(data)
        m = store.ingest(repo="kinds", files=[str(path)], title=want_kind)
        entry = m["files"][0]
        assert entry["kind"] == want_kind, (want_kind, entry)
        assert entry["mime"] == want_mime, (want_kind, entry)
        assert entry["sha256"] == hashlib.sha256(data).hexdigest()

    # Leading XML declarations and comments do not hide the real markup kind.
    prolog_svg = wt_art / "prolog-fixture"
    prolog_svg.write_text('<?xml version="1.0"?>\n<!-- one --><!-- two -->\n<svg></svg>', encoding="utf-8")
    prolog_html = wt_art / "prolog-fixture-2"
    prolog_html.write_text("<!-- one --><!-- two -->\n<!doctype html><p>hi</p>", encoding="utf-8")
    assert store.ingest(repo="kinds", files=[str(prolog_svg)], title="prolog-svg")["files"][0]["kind"] == "svg"
    assert store.ingest(repo="kinds", files=[str(prolog_html)], title="prolog-html")["files"][0]["kind"] == "html"


def test_magic_byte_mismatch_and_unknown_binary_rejected(tmp_path: Path) -> None:
    cfg, worktrees, _ = _base_cfg(tmp_path)
    wt_art = worktrees / "wt-1" / ".amaryl-artifacts"
    store = ArtifactStore(cfg)

    # A .png filename carrying text is sniffed as text, never served as image/png.
    fake_png = wt_art / "not-really.png"
    fake_png.write_text("plain text, not a png", encoding="utf-8")
    m = store.ingest(repo="kinds", files=[str(fake_png)], title="mismatch")
    assert m["files"][0]["kind"] == "txt"
    assert m["files"][0]["mime"] == "text/plain"

    # Unsupported binary magic/bytes are rejected rather than guessed from extension.
    bad = wt_art / "binary.png"
    bad.write_bytes(b"\x00\x01\x02\x03\x04\xff\xfe\xfdunsupported")
    with pytest.raises(ArtifactUnsupported):
        store.ingest(repo="kinds", files=[str(bad)], title="bad")


def test_ingest_rejects_traversal_symlinks_dotenv_private_keys_unconfigured_roots(tmp_path: Path) -> None:
    cfg, worktrees, agy = _base_cfg(tmp_path)
    wt_root = worktrees / "wt-1" / ".amaryl-artifacts"
    store = ArtifactStore(cfg)

    outside = tmp_path / "outside"
    outside.mkdir()
    outside_file = outside / "secret.png"
    outside_file.write_bytes(png_bytes())
    sibling_in_worktree = worktrees / "wt-1" / "secret.png"
    sibling_in_worktree.write_bytes(png_bytes())

    # Traversal (absolute/relative/backslash) -> 403
    for bad_path in (
        str(wt_root / ".." / "secret.png"),
        "../secret.png",
        "..\\secret.png",
        str(sibling_in_worktree),
        str(outside_file),
    ):
        with pytest.raises(ArtifactForbidden):
            store.ingest(repo="r", files=[bad_path], title="t")

    # Unconfigured root (hidden or not) -> 403
    hidden_outside = outside / ".hidden"
    hidden_outside.write_bytes(png_bytes())
    with pytest.raises(ArtifactForbidden):
        store.ingest(repo="r", files=[str(hidden_outside)], title="t")

    # Symlink file and symlink directory -> 403
    link_file = wt_root / "link.png"
    os.symlink(outside_file, link_file)
    with pytest.raises(ArtifactForbidden):
        store.ingest(repo="r", files=[str(link_file)], title="t")
    link_dir = wt_root / "linked-dir"
    os.symlink(outside, link_dir)
    with pytest.raises(ArtifactForbidden):
        store.ingest(repo="r", files=[str(link_dir / "secret.png")], title="t")

    # .env -> 403
    env_file = wt_root / ".env"
    env_file.write_text("SECRET=fixture\n", encoding="utf-8")
    with pytest.raises(ArtifactForbidden):
        store.ingest(repo="r", files=[str(env_file)], title="t")

    # Private key by filename and by content (assembled at runtime so the tree stays clean) -> 403
    key_name = wt_root / "deploy.key"
    key_name.write_text("fixture key material\n", encoding="utf-8")
    with pytest.raises(ArtifactForbidden):
        store.ingest(repo="r", files=[str(key_name)], title="t")
    key_body = wt_root / "notes.txt"
    marker = "-----BEGIN " + "RSA " + "PRIVATE KEY-----"
    key_body.write_text(marker + "\nMIIBfixture\n-----END " + "RSA " + "PRIVATE KEY-----\n", encoding="utf-8")
    with pytest.raises(ArtifactForbidden):
        store.ingest(repo="r", files=[str(key_body)], title="t")

    # URL / network fetch attempts are not paths -> 403
    with pytest.raises(ArtifactForbidden):
        store.ingest(repo="r", files=["https://example.com/image.png"], title="t")

    # Nothing forbidden was copied into the store.
    assert store.list() == []


def test_ingest_configured_explicit_root_and_rejects_web_socket(tmp_path: Path) -> None:
    cfg, _, _ = _base_cfg(tmp_path)
    explicit = tmp_path / "extra-root"
    explicit.mkdir()
    (explicit / "ok.txt").write_text("hello\n", encoding="utf-8")
    cfg.artifacts_roots = [explicit]
    store = ArtifactStore(cfg)
    m = store.ingest(repo="r", files=["ok.txt"], title="explicit")
    assert m["files"][0]["name"] == "ok.txt"

    # A configured socket path is never read even if it sits inside an allowed root.
    sock_path = explicit / "web.sock"
    sock_path.write_text("not-a-real-socket", encoding="utf-8")
    cfg.web_socket_path = sock_path
    with pytest.raises(ArtifactForbidden):
        store.ingest(repo="r", files=[str(sock_path)], title="socket")


def test_caps_text_image_pixels_and_artifact_total(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cfg, worktrees, _ = _base_cfg(tmp_path)
    wt_art = worktrees / "wt-1" / ".amaryl-artifacts"
    store = ArtifactStore(cfg)

    big_text = wt_art / "big.txt"
    big_text.write_bytes(b"a" * (artifacts_mod.MAX_TEXT_BYTES + 1))
    with pytest.raises(ArtifactTooLarge):
        store.ingest(repo="r", files=[str(big_text)], title="big text")

    big_image = wt_art / "big.png"
    big_image.write_bytes(png_bytes() + b"\x00" * artifacts_mod.MAX_IMAGE_BYTES)
    with pytest.raises(ArtifactTooLarge):
        store.ingest(repo="r", files=[str(big_image)], title="big image")

    huge_pixels = wt_art / "huge.png"
    huge_pixels.write_bytes(png_bytes(10000, 10000, full=False))
    with pytest.raises(ArtifactTooLarge):
        store.ingest(repo="r", files=[str(huge_pixels)], title="huge pixels")

    # Artifact total cap (monkeypatched small so the test stays light; constant is 150 MB in prod).
    assert artifacts_mod.MAX_ARTIFACT_TOTAL_BYTES == 150 * 1024 * 1024
    monkeypatch.setattr(artifacts_mod, "MAX_ARTIFACT_TOTAL_BYTES", 64)
    a = wt_art / "a.txt"
    b = wt_art / "b.txt"
    a.write_bytes(b"x" * 40)
    b.write_bytes(b"y" * 40)
    with pytest.raises(ArtifactTooLarge):
        store.ingest(repo="r", files=[str(a), str(b)], title="total")


def test_retention_prunes_age_and_count_but_keeps_source_files(tmp_path: Path) -> None:
    cfg, worktrees, _ = _base_cfg(tmp_path)
    wt_art = worktrees / "wt-1" / ".amaryl-artifacts"
    now = [datetime(2026, 11, 1, 12, 0, tzinfo=timezone.utc)]
    store = ArtifactStore(cfg, clock=lambda: now[0])

    old_src = wt_art / "old.txt"
    old_src.write_text("old content\n", encoding="utf-8")
    old_manifest = store.ingest(repo="ret", files=[str(old_src)], title="old")
    old_id = old_manifest["id"]
    now[0] = now[0] + timedelta(days=31)
    new_src = wt_art / "new.txt"
    new_src.write_text("new content\n", encoding="utf-8")
    new_manifest = store.ingest(repo="ret", files=[str(new_src)], title="new")
    assert old_id not in {m["id"] for m in store.list(repo="ret")}
    assert new_manifest["id"] in {m["id"] for m in store.list(repo="ret")}
    assert old_src.is_file() and old_src.read_text(encoding="utf-8") == "old content\n"
    assert new_src.is_file()

    # 50-per-repo cap: ingest 51 more at distinct times; only the newest 50 remain, sources untouched.
    sources: list[Path] = []
    ids: list[str] = []
    for i in range(51):
        now[0] = now[0] + timedelta(minutes=1)
        p = wt_art / f"cap-{i}.txt"
        p.write_text(f"cap content {i}\n", encoding="utf-8")
        sources.append(p)
        m = store.ingest(repo="cap", files=[str(p)], title=f"cap-{i}")
        ids.append(m["id"])
    kept = store.list(repo="cap")
    assert len(kept) == 50
    assert ids[0] not in {m["id"] for m in kept}
    assert ids[1] in {m["id"] for m in kept} or ids[-1] in {m["id"] for m in kept}
    assert all(p.is_file() for p in sources)


def test_series_versions_keep_their_own_immutable_sha256_dirs(tmp_path: Path) -> None:
    cfg, worktrees, _ = _base_cfg(tmp_path)
    wt_art = worktrees / "wt-1" / ".amaryl-artifacts"
    store = ArtifactStore(cfg)
    titles = ("Checkout flow", "Checkout flow v2", "Checkout flow (3)")
    versions: list[tuple[Path, bytes, dict[str, Any]]] = []
    for n, title in enumerate(titles, start=1):
        src = wt_art / f"checkout-v{n}.html"
        body = f"<!doctype html><html><body><h1>Version {n}</h1></body></html>\n".encode("utf-8")
        src.write_bytes(body)
        manifest = store.ingest(
            repo="lumen-park",
            files=[str(src)],
            title=title,
            owner_target="lumen-park:oc",
            owner_harness="opencode",
        )
        versions.append((src, body, manifest))

    ids = [m["id"] for _src, _body, m in versions]
    assert len(set(ids)) == 3
    assert all(set(m) == _manifest_keys() for _src, _body, m in versions)
    assert [m["title"] for _src, _body, m in versions] == list(titles)

    repo_dir = cfg.state_dir / "artifacts" / "lumen-park"
    snapshot: dict[str, tuple[bytes, bytes]] = {}
    for src, body, manifest in versions:
        digest = hashlib.sha256(body).hexdigest()
        assert manifest["files"][0]["sha256"] == digest
        assert manifest["files"][0]["path"] == f"files/{digest}"
        artifact_dir = repo_dir / manifest["id"]
        stored_file = artifact_dir / manifest["files"][0]["path"]
        assert stored_file.is_file()
        assert stored_file.read_bytes() == body
        manifest_bytes = (artifact_dir / "manifest.json").read_bytes()
        snapshot[manifest["id"]] = (manifest_bytes, stored_file.read_bytes())
        # Editing the source after ingest never mutates the stored copy.
        src.write_bytes(b"changed after ingest\n")
        assert stored_file.read_bytes() == body
        assert (artifact_dir / "manifest.json").read_bytes() == manifest_bytes

    # Each version's immutable directory and bytes survived every later ingest untouched.
    for _src, _body, manifest in versions:
        artifact_dir = repo_dir / manifest["id"]
        assert (artifact_dir / "manifest.json").read_bytes() == snapshot[manifest["id"]][0]
        assert (artifact_dir / manifest["files"][0]["path"]).read_bytes() == snapshot[manifest["id"]][1]
    # The server lists every version; collapsing the series is the client's job.
    assert {m["id"] for m in store.list(repo="lumen-park")} == set(ids)


# --- /api/artifacts ----------------------------------------------------------


def test_api_auth_required_and_headers_present(tmp_path: Path) -> None:
    cfg, _, _ = _base_cfg(tmp_path, demo=False)
    cfg.web_allowed_node_keys = ["nodekey:fixture"]
    hdrs = {"x-forwarded-for": "198.51.100.10"}

    def fake_whois(ip: str) -> dict[str, Any]:
        if ip != "198.51.100.10":
            raise PermissionError("unknown peer")
        return {"Node": {"Key": "nodekey:fixture"}, "UserProfile": {"LoginName": "founder"}}

    app = create_app(cfg, unsafe_demo_auth=False, whois_fn=fake_whois, start_poller=False)
    client = TestClient(app)

    for method, path in (
        ("get", "/api/artifacts"),
        ("get", "/api/artifacts/" + "a" * 64),
        ("post", "/api/artifacts"),
    ):
        resp = getattr(client, method)(path)
        assert resp.status_code in (401, 403), (method, path, resp.status_code)
        assert resp.headers.get("referrer-policy") == "no-referrer"
        assert resp.headers.get("x-content-type-options") == "nosniff"

    ok = client.get("/api/artifacts", headers=hdrs)
    assert ok.status_code == 200
    assert ok.json()["artifacts"] == []
    assert ok.headers["referrer-policy"] == "no-referrer"
    assert ok.headers["x-content-type-options"] == "nosniff"

    # local-only: no credentials 403, bad bearer 401, good bearer 200.
    cfg2, _, _ = _base_cfg(tmp_path, demo=False)
    cfg2.web_local_only = True
    cfg2.web_local_token = "fixture-local-token"
    app2 = create_app(cfg2, unsafe_demo_auth=False, start_poller=False)
    c2 = TestClient(app2)
    assert c2.get("/api/artifacts").status_code == 403
    assert c2.get("/api/artifacts", headers={"authorization": "Bearer wrong"}).status_code == 401
    good = c2.get("/api/artifacts", headers={"authorization": "Bearer fixture-local-token"})
    assert good.status_code == 200


def test_api_ingest_list_detail_fetch_and_safe_serving(tmp_path: Path) -> None:
    app, cfg, worktrees, agy = _demo_app(tmp_path)
    wt_art = worktrees / "wt-1" / ".amaryl-artifacts"
    client = TestClient(app)

    png_path = wt_art / "shot.png"
    png_path.write_bytes(png_bytes(2, 2))
    r = _post_ingest(client, str(png_path), repo="demo-repo", ownerTarget="demo-repo:oc", ownerHarness="opencode")
    assert r.status_code == 200, r.text
    manifest = r.json()
    assert set(manifest) == _manifest_keys()
    assert manifest["ownerTarget"] == "demo-repo:oc"
    assert manifest["ownerHarness"] == "opencode"
    for hdr in ("referrer-policy", "x-content-type-options"):
        assert r.headers[hdr] in ("no-referrer", "nosniff")
    assert r.headers["referrer-policy"] == "no-referrer"
    assert r.headers["x-content-type-options"] == "nosniff"

    listing = client.get("/api/artifacts", params={"repo": "demo-repo"})
    assert listing.status_code == 200
    assert [m["id"] for m in listing.json()["artifacts"]] == [manifest["id"]]
    assert listing.headers["referrer-policy"] == "no-referrer"
    assert listing.headers["x-content-type-options"] == "nosniff"

    detail = client.get(f"/api/artifacts/{manifest['id']}")
    assert detail.status_code == 200
    assert detail.json() == manifest
    assert detail.headers["referrer-policy"] == "no-referrer"
    assert detail.headers["x-content-type-options"] == "nosniff"

    fetched = client.get(f"/api/artifacts/{manifest['id']}/files/shot.png")
    assert fetched.status_code == 200
    assert fetched.content == png_bytes(2, 2)
    assert fetched.headers["content-type"].split(";")[0] == "image/png"
    assert fetched.headers["referrer-policy"] == "no-referrer"
    assert fetched.headers["x-content-type-options"] == "nosniff"
    assert client.get(f"/api/artifacts/{manifest['id']}/file/shot.png").status_code == 200

    # HTML and SVG are never served as executable documents.
    for name, body, _kind in (
        ("page.html", b"<!DOCTYPE html><html><body><script>alert(1)</script></body></html>", "html"),
        ("vector.svg", b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "svg"),
    ):
        p = wt_art / name
        p.write_bytes(body)
        got = _post_ingest(client, str(p), repo="demo-repo")
        assert got.status_code == 200, got.text
        mid = got.json()["id"]
        assert got.json()["files"][0]["kind"] == _kind
        served = client.get(f"/api/artifacts/{mid}/files/{name}")
        assert served.status_code == 200
        assert served.headers["content-type"].split(";")[0] == "text/plain"
        assert served.headers["content-disposition"].startswith("attachment")
        assert "sandbox" in served.headers["content-security-policy"].lower()
        assert served.headers["x-content-type-options"] == "nosniff"
        assert served.headers["referrer-policy"] == "no-referrer"
        assert served.content == body

    # Text/markdown kinds are inert text/plain too.
    md = wt_art / "note.md"
    md.write_bytes(b"# Heading\n\nbody\n")
    got = _post_ingest(client, str(md), repo="demo-repo")
    assert got.status_code == 200
    mdid = got.json()["id"]
    served_md = client.get(f"/api/artifacts/{mdid}/files/note.md")
    assert served_md.headers["content-type"].split(";")[0] == "text/plain"
    assert "sandbox" in served_md.headers["content-security-policy"].lower()

    # agy configured root PNG ingests over the API as well.
    agy_png = agy / "nested" / "brain.png"
    agy_png.parent.mkdir(parents=True)
    agy_png.write_bytes(png_bytes(1, 1))
    got_agy = _post_ingest(client, str(agy_png), repo="demo-repo")
    assert got_agy.status_code == 200
    assert got_agy.json()["files"][0]["kind"] == "png"


def test_api_lists_every_series_version_with_its_own_bytes(tmp_path: Path) -> None:
    app, _cfg, worktrees, _agy = _demo_app(tmp_path)
    wt_art = worktrees / "wt-1" / ".amaryl-artifacts"
    client = TestClient(app)
    bodies: dict[str, bytes] = {}
    manifests: list[dict[str, Any]] = []
    for n, title in enumerate(("Checkout flow", "Checkout flow", "Checkout flow (3)"), start=1):
        body = f"<!doctype html><html><body><h1>Version {n}</h1></body></html>\n".encode("utf-8")
        src = wt_art / f"checkout-v{n}.html"
        src.write_bytes(body)
        resp = _post_ingest(
            client,
            str(src),
            repo="lumen-park",
            title=title,
            ownerTarget="lumen-park:oc",
            ownerHarness="opencode",
        )
        assert resp.status_code == 200, resp.text
        manifest = resp.json()
        assert set(manifest) == _manifest_keys()
        assert manifest["files"][0]["sha256"] == hashlib.sha256(body).hexdigest()
        manifests.append(manifest)
        bodies[manifest["id"]] = body

    assert len({m["id"] for m in manifests}) == 3
    listing = client.get("/api/artifacts", params={"repo": "lumen-park"})
    assert listing.status_code == 200
    listed = {m["id"]: m for m in listing.json()["artifacts"]}
    assert set(listed) == set(bodies)
    for mid, body in bodies.items():
        manifest = listed[mid]
        assert set(manifest) == _manifest_keys()
        file_name = manifest["files"][0]["name"]
        assert manifest["files"][0]["sha256"] == hashlib.sha256(body).hexdigest()
        served = client.get(f"/api/artifacts/{mid}/files/{file_name}")
        assert served.status_code == 200
        assert served.content == body


def test_api_rejections_403_413_and_404(tmp_path: Path) -> None:
    app, _cfg, worktrees, _agy = _demo_app(tmp_path)
    wt_art = worktrees / "wt-1" / ".amaryl-artifacts"
    client = TestClient(app)

    outside = tmp_path / "outside.png"
    outside.write_bytes(png_bytes(1, 1))
    (worktrees / "wt-1" / "escape.png").write_bytes(png_bytes(1, 1))
    symlink = wt_art / "sym.png"
    os.symlink(outside, symlink)
    dotenv = wt_art / ".env"
    dotenv.write_text("FIXTURE=1\n", encoding="utf-8")
    key_file = wt_art / "id_rsa"
    key_file.write_text("fixture key material\n", encoding="utf-8")
    big = wt_art / "big.txt"
    big.write_bytes(b"a" * (artifacts_mod.MAX_TEXT_BYTES + 1))
    huge = wt_art / "huge.png"
    huge.write_bytes(png_bytes(10000, 10000, full=False))
    binary = wt_art / "blob.png"
    binary.write_bytes(b"\x00\x01\x02unknown-binary")

    for bad, expected in (
        (str(wt_art / ".." / "escape.png"), 403),
        ("../escape.png", 403),
        (str(outside), 403),
        (str(symlink), 403),
        (str(dotenv), 403),
        (str(key_file), 403),
        (str(big), 413),
        (str(huge), 413),
        (str(binary), 415),
    ):
        resp = _post_ingest(client, bad, repo="r")
        assert resp.status_code == expected, (bad, resp.status_code, resp.text)
        assert resp.headers["referrer-policy"] == "no-referrer"
        assert resp.headers["x-content-type-options"] == "nosniff"

    # Missing artifact/file and traversal-like file names.
    assert client.get("/api/artifacts/" + "f" * 64).status_code == 404
    assert client.get(f"/api/artifacts/{'f' * 64}/files/nope.png").status_code == 404
    assert client.get(f"/api/artifacts/{'f' * 64}/files/..%2F..%2Fetc%2Fpasswd").status_code in (403, 404)
    assert _post_ingest(client, "not-provided.png", repo="r").status_code in (400, 403, 404)

    # Bad repo slug and malformed bodies are 400s.
    good = wt_art / "ok.txt"
    good.write_text("ok\n", encoding="utf-8")
    assert client.post("/api/artifacts", json={"repo": "../bad", "files": [str(good)]}).status_code == 400
    assert client.post("/api/artifacts", json={"repo": "r", "files": []}).status_code == 400
    assert client.post("/api/artifacts", json={"repo": "r"}).status_code == 400


def test_api_ingest_response_and_retention_keep_sources(tmp_path: Path) -> None:
    app, _cfg, worktrees, _ = _demo_app(tmp_path)
    wt_art = worktrees / "wt-1" / ".amaryl-artifacts"
    client = TestClient(app)
    src = wt_art / "keep.txt"
    src.write_text("source stays\n", encoding="utf-8")
    r = _post_ingest(client, str(src), repo="keep")
    assert r.status_code == 200
    mid = r.json()["id"]
    store: ArtifactStore = app.state.artifact_store
    # Force age-based prune through the store's clock, then confirm source remains.
    store.clock = lambda: datetime.now(timezone.utc) + timedelta(days=31)
    removed = store.prune(repo="keep")
    assert removed == [mid]
    assert src.is_file()
    assert client.get(f"/api/artifacts/{mid}").status_code == 404


# --- Video artifacts (V2a): sniffing, 100 MB cap, Range serving ------------


def mp4_bytes(extra: bytes = b"") -> bytes:
    # ISO BMFF ftyp box: size(4) + 'ftyp' + major brand 'isom' + minor version + compatible brands.
    body = b"ftyp" + b"isom" + b"\x00\x00\x02\x00" + b"isomiso2avc1mp41"
    return struct.pack(">I", len(body) + 4) + body + extra


def mov_bytes(extra: bytes = b"") -> bytes:
    body = b"ftyp" + b"qt  " + b"\x00\x00\x00\x00" + b"qt  "
    return struct.pack(">I", len(body) + 4) + body + extra


def webm_bytes(extra: bytes = b"") -> bytes:
    # EBML header with DocType 'webm' (as written by libwebm/ffmpeg).
    header = (
        b"\x1a\x45\xdf\xa3\x9f"
        b"\x42\x86\x81\x01"
        b"\x42\xf7\x81\x01"
        b"\x42\xf2\x81\x04"
        b"\x42\xf3\x81\x08"
        b"\x42\x82\x84webm"
        b"\x42\x87\x81\x02"
        b"\x42\x85\x81\x02"
    )
    return header + extra


def test_video_kinds_are_sniffed_by_content_and_admit_over_10mb_up_to_100mb(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg, worktrees, _ = _base_cfg(tmp_path)
    wt_art = worktrees / "wt-1" / ".amaryl-artifacts"
    store = ArtifactStore(cfg)

    assert {"mp4", "webm", "mov"} <= set(ARTIFACT_KINDS)
    assert artifacts_mod.MAX_VIDEO_BYTES == 100 * 1024 * 1024

    samples = {
        "mp4": (mp4_bytes(b"\x00" * 64), "video/mp4"),
        "mov": (mov_bytes(b"\x00" * 64), "video/quicktime"),
        "webm": (webm_bytes(b"\x00" * 64), "video/webm"),
    }
    for want_kind, (data, want_mime) in samples.items():
        # Misleading extension: content decides.
        path = wt_art / f"clip-{want_kind}.txt"
        path.write_bytes(data)
        m = store.ingest(repo="video", files=[str(path)], title=want_kind)
        entry = m["files"][0]
        assert entry["kind"] == want_kind, (want_kind, entry)
        assert entry["mime"] == want_mime, (want_kind, entry)
        assert entry["bytes"] == len(data)
        assert entry["sha256"] == hashlib.sha256(data).hexdigest()

    # A video larger than the 10 MB image cap still ingests (cap is 100 MB).
    large = mp4_bytes(b"\x00" * (artifacts_mod.MAX_IMAGE_BYTES + 1024))
    assert len(large) > artifacts_mod.MAX_IMAGE_BYTES
    large_path = wt_art / "large.mp4"
    large_path.write_bytes(large)
    big_manifest = store.ingest(repo="video", files=[str(large_path)], title="large")
    assert big_manifest["files"][0]["kind"] == "mp4"
    assert big_manifest["files"][0]["bytes"] == len(large)

    # Over the (monkeypatched) video cap is rejected with 413.
    monkeypatch.setattr(artifacts_mod, "MAX_VIDEO_BYTES", 128)
    over = wt_art / "over.webm"
    over.write_bytes(webm_bytes(b"\x00" * 200))
    with pytest.raises(ArtifactTooLarge):
        store.ingest(repo="video", files=[str(over)], title="over")


def test_api_video_range_serving_and_security_headers(tmp_path: Path) -> None:
    app, _cfg, worktrees, _ = _demo_app(tmp_path)
    wt_art = worktrees / "wt-1" / ".amaryl-artifacts"
    client = TestClient(app)
    data = webm_bytes(bytes(range(256)) * 4)
    src = wt_art / "demo.webm"
    src.write_bytes(data)
    r = _post_ingest(client, str(src), repo="video-repo")
    assert r.status_code == 200, r.text
    manifest = r.json()
    mid = manifest["id"]
    url = f"/api/artifacts/{mid}/files/demo.webm"

    full = client.get(url)
    assert full.status_code == 200
    assert full.content == data
    assert full.headers["content-type"].split(";")[0] == "video/webm"
    assert full.headers["accept-ranges"] == "bytes"
    assert full.headers["content-length"] == str(len(data))
    assert full.headers["content-disposition"].startswith("inline")
    assert full.headers["referrer-policy"] == "no-referrer"
    assert full.headers["x-content-type-options"] == "nosniff"

    head = client.get(url, headers={"range": "bytes=0-9"})
    assert head.status_code == 206
    assert head.content == data[:10]
    assert head.headers["content-range"] == f"bytes 0-9/{len(data)}"
    assert head.headers["content-length"] == "10"
    assert head.headers["accept-ranges"] == "bytes"
    # Range responses must never be gzip-encoded, even when the caller accepts gzip.
    gz_head = client.get(url, headers={"range": "bytes=0-9", "accept-encoding": "gzip"})
    assert gz_head.status_code == 206
    assert gz_head.content == data[:10]
    assert "content-encoding" not in gz_head.headers

    open_ended = client.get(url, headers={"range": "bytes=100-"})
    assert open_ended.status_code == 206
    assert open_ended.content == data[100:]
    assert open_ended.headers["content-range"] == f"bytes 100-{len(data) - 1}/{len(data)}"

    suffix = client.get(url, headers={"range": "bytes=-16"})
    assert suffix.status_code == 206
    assert suffix.content == data[-16:]
    assert suffix.headers["content-range"] == f"bytes {len(data) - 16}-{len(data) - 1}/{len(data)}"

    for bad in ("bytes=999999-", "bytes=5-3", "items=0-1", "bytes=0-1,2-3"):
        invalid = client.get(url, headers={"range": bad})
        assert invalid.status_code == 416, (bad, invalid.status_code)
        assert invalid.headers["content-range"] == f"bytes */{len(data)}"
        assert invalid.headers["referrer-policy"] == "no-referrer"
        assert invalid.headers["x-content-type-options"] == "nosniff"


# --- Paused-frame PNG endpoint (V2a) ---------------------------------------


def _post_frame(client: TestClient, artifact_id: str, data: bytes, content_type: str | None = "image/png"):
    headers = {} if content_type is None else {"content-type": content_type}
    return client.post(f"/api/artifacts/{artifact_id}/frames", content=data, headers=headers)


def test_api_frame_upload_auth_type_signature_cap_traversal_and_idempotence(tmp_path: Path) -> None:
    app, cfg, worktrees, _ = _demo_app(tmp_path)
    wt_art = worktrees / "wt-1" / ".amaryl-artifacts"
    client = TestClient(app)
    src = wt_art / "clip.webm"
    src.write_bytes(webm_bytes(b"\x00" * 32))
    manifest = _post_ingest(client, str(src), repo="video-repo").json()
    mid = manifest["id"]
    store: ArtifactStore = app.state.artifact_store
    artifact_dir = cfg.state_dir / "artifacts" / "video-repo" / mid

    frame = png_bytes(2, 2)
    frame_sha = hashlib.sha256(frame).hexdigest()
    first = _post_frame(client, mid, frame)
    assert first.status_code == 200, first.text
    body = first.json()
    assert set(body) == {"frameFile", "sha256", "bytes"}
    assert body == {"frameFile": f"{frame_sha}.png", "sha256": frame_sha, "bytes": len(frame)}
    assert first.headers["referrer-policy"] == "no-referrer"
    assert first.headers["x-content-type-options"] == "nosniff"
    stored = artifact_dir / "frames" / f"{frame_sha}.png"
    assert stored.is_file()
    assert stored.read_bytes() == frame
    assert not stored.is_symlink()
    # The manifest is immutable: the frame lives beside it, not inside it.
    assert store.get(mid) == manifest

    # Repeat upload is idempotent and returns the same descriptor.
    repeat = _post_frame(client, mid, frame)
    assert repeat.status_code == 200
    assert repeat.json() == body
    assert sorted(p.name for p in (artifact_dir / "frames").iterdir()) == [f"{frame_sha}.png"]

    # A different frame gets its own sha256-named file under the same artifact.
    other = png_bytes(3, 1)
    other_sha = hashlib.sha256(other).hexdigest()
    second = _post_frame(client, mid, other)
    assert second.status_code == 200
    assert second.json()["frameFile"] == f"{other_sha}.png"
    assert (artifact_dir / "frames" / f"{other_sha}.png").read_bytes() == other

    # Only image/png is accepted (missing or other type -> 415).
    for bad_type in ("image/jpeg", "application/octet-stream", "image/pngx", None):
        resp = _post_frame(client, mid, frame, content_type=bad_type)
        assert resp.status_code == 415, (bad_type, resp.status_code, resp.text)
        assert resp.headers["referrer-policy"] == "no-referrer"
        assert resp.headers["x-content-type-options"] == "nosniff"

    # Wrong signature with the right content-type -> 415.
    for bad_sig in (b"not a png", b"\xff\xd8\xff\xe0" + b"\x00" * 16, b""):
        resp = _post_frame(client, mid, bad_sig)
        assert resp.status_code == 415, (bad_sig, resp.status_code, resp.text)

    # Oversized input -> 413, and nothing is written.
    assert artifacts_mod.MAX_FRAME_BYTES == 2 * 1024 * 1024
    too_big = b"\x89PNG\r\n\x1a\n" + b"\x00" * artifacts_mod.MAX_FRAME_BYTES
    resp = _post_frame(client, mid, too_big)
    assert resp.status_code == 413
    assert resp.headers["referrer-policy"] == "no-referrer"
    assert sorted(p.name for p in (artifact_dir / "frames").iterdir()) == sorted(
        [f"{frame_sha}.png", f"{other_sha}.png"]
    )

    # Missing / malformed artifact id and traversal attempts never write anything.
    assert _post_frame(client, "f" * 64, frame).status_code == 404
    for bad_id in ("..%2F..%2Fescape", "..%5C..%5Cescape", "a" * 63, "a" * 64 + "%2F.."):
        resp = _post_frame(client, bad_id, frame)
        assert resp.status_code in (403, 404, 405), (bad_id, resp.status_code, resp.text)
    assert _post_frame(client, "../escape", frame).status_code in (403, 404, 405)
    with pytest.raises(ArtifactForbidden):
        store.store_frame("../" + "a" * 62, frame, content_type="image/png")
    with pytest.raises(ArtifactForbidden):
        store.store_frame("a" * 32 + "/" + "a" * 31, frame, content_type="image/png")
    with pytest.raises(Exception):
        store.store_frame("f" * 64, frame, content_type="image/png")

    # Frames only exist under this artifact id; no file appeared elsewhere in the store.
    frames_dirs = list((cfg.state_dir / "artifacts").rglob("frames"))
    assert frames_dirs == [artifact_dir / "frames"]
    assert sorted(p.name for p in artifact_dir.iterdir()) == ["files", "frames", "manifest.json"]


def test_api_frame_upload_requires_same_auth_as_artifacts(tmp_path: Path) -> None:
    cfg, _, _ = _base_cfg(tmp_path, demo=False)
    cfg.web_allowed_node_keys = ["nodekey:fixture"]

    def fake_whois(ip: str) -> dict[str, Any]:
        if ip != "198.51.100.10":
            raise PermissionError("unknown peer")
        return {"Node": {"Key": "nodekey:fixture"}, "UserProfile": {"LoginName": "founder"}}

    app = create_app(cfg, unsafe_demo_auth=False, whois_fn=fake_whois, start_poller=False)
    client = TestClient(app)
    aid = "a" * 64
    resp = client.post(f"/api/artifacts/{aid}/frames", content=png_bytes(), headers={"content-type": "image/png"})
    assert resp.status_code in (401, 403)
    assert resp.headers["referrer-policy"] == "no-referrer"
    assert resp.headers["x-content-type-options"] == "nosniff"

    cfg2, _, _ = _base_cfg(tmp_path, demo=False)
    cfg2.web_local_only = True
    cfg2.web_local_token = "fixture-local-token"
    c2 = TestClient(create_app(cfg2, unsafe_demo_auth=False, start_poller=False))
    no_auth = c2.post(f"/api/artifacts/{aid}/frames", content=png_bytes(), headers={"content-type": "image/png"})
    assert no_auth.status_code == 403
    no_auth_read = c2.get(f"/api/artifacts/{aid}/frames/{'b' * 64}.png")
    assert no_auth_read.status_code == 403
    assert no_auth_read.headers["referrer-policy"] == "no-referrer"
    assert no_auth_read.headers["x-content-type-options"] == "nosniff"
    authed = c2.post(
        f"/api/artifacts/{aid}/frames",
        content=png_bytes(),
        headers={"content-type": "image/png", "authorization": "Bearer fixture-local-token"},
    )
    assert authed.status_code == 404  # authenticated, artifact absent
    authed_read = c2.get(
        f"/api/artifacts/{aid}/frames/{'b' * 64}.png",
        headers={"authorization": "Bearer fixture-local-token"},
    )
    assert authed_read.status_code == 404  # authenticated, artifact absent


def test_api_frame_read_serves_stored_png_with_containment_and_name_checks(tmp_path: Path) -> None:
    app, cfg, worktrees, _ = _demo_app(tmp_path)
    wt_art = worktrees / "wt-1" / ".amaryl-artifacts"
    client = TestClient(app)
    src = wt_art / "clip.webm"
    src.write_bytes(webm_bytes(b"\x00" * 32))
    first = _post_ingest(client, str(src), repo="video-repo", title="first").json()
    second = _post_ingest(client, str(src), repo="video-repo", title="second").json()
    mid = first["id"]
    other_id = second["id"]
    store: ArtifactStore = app.state.artifact_store
    artifact_dir = cfg.state_dir / "artifacts" / "video-repo" / mid
    other_dir = cfg.state_dir / "artifacts" / "video-repo" / other_id

    frame = png_bytes(2, 2)
    frame_sha = hashlib.sha256(frame).hexdigest()
    frame_file = f"{frame_sha}.png"
    assert _post_frame(client, mid, frame).status_code == 200
    url = f"/api/artifacts/{mid}/frames/{frame_file}"

    got = client.get(url)
    assert got.status_code == 200
    assert got.content == frame
    assert got.headers["content-type"].split(";")[0] == "image/png"
    assert got.headers["content-length"] == str(len(frame))
    assert got.headers["cache-control"] == "private, no-store"
    assert got.headers["referrer-policy"] == "no-referrer"
    assert got.headers["x-content-type-options"] == "nosniff"
    assert got.headers["content-disposition"].startswith("inline")
    # No Range on a frame: a range header is ignored, the whole PNG is returned.
    assert store.read_frame(mid, frame_file) == frame

    # Missing frame and a frame belonging to another artifact are 404, never cross-read.
    assert client.get(f"/api/artifacts/{mid}/frames/{'a' * 64}.png").status_code == 404
    assert client.get(f"/api/artifacts/{other_id}/frames/{frame_file}").status_code == 404
    assert not (other_dir / "frames").exists()

    # Bad names are refused before any filesystem walk: not 64 lowercase hex + .png.
    for bad in (
        "not-a-frame.png",
        f"{'a' * 63}.png",
        f"{'a' * 65}.png",
        f"{'A' * 64}.png",
        f"{'g' * 64}.png",
        f"{'a' * 64}.jpg",
        f"{frame_sha}.png.bak",
        "..%2Fescape.png",
    ):
        resp = client.get(f"/api/artifacts/{mid}/frames/{bad}")
        assert resp.status_code in (403, 404), (bad, resp.status_code, resp.text)
        assert resp.headers["referrer-policy"] == "no-referrer"
        assert resp.headers["x-content-type-options"] == "nosniff"
    for bad in ("..", "../escape.png", "a" * 32 + "/" + "a" * 31 + ".png", frame_sha + ".png/.."):
        with pytest.raises(ArtifactForbidden):
            store.read_frame(mid, bad)
    with pytest.raises(ArtifactForbidden):
        store.read_frame(mid, "not-a-frame.png")

    # A symlinked frame entry is refused even when its target is a valid PNG.
    outside = tmp_path / "outside.png"
    outside.write_bytes(png_bytes(3, 1))
    outside_sha = hashlib.sha256(outside.read_bytes()).hexdigest()
    symlink = artifact_dir / "frames" / f"{outside_sha}.png"
    os.symlink(outside, symlink)
    assert client.get(f"/api/artifacts/{mid}/frames/{outside_sha}.png").status_code == 403
    symlink.unlink()

    # A symlinked frames directory is refused too.
    real_frames = artifact_dir / "frames"
    moved = artifact_dir / "frames-real"
    real_frames.rename(moved)
    os.symlink(moved, real_frames)
    assert client.get(url).status_code == 403
    real_frames.unlink()
    moved.rename(real_frames)

    # A tampered file whose bytes no longer match its sha256 name fails closed.
    stored = real_frames / frame_file
    os.chmod(stored, 0o644)
    stored.write_bytes(png_bytes(4, 1))
    resp = client.get(url)
    assert resp.status_code == 500
    assert resp.headers["referrer-policy"] == "no-referrer"
    assert resp.headers["x-content-type-options"] == "nosniff"
