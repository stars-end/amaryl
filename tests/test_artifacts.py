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
