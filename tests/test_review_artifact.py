"""Review artifacts: the ``*.review.json`` kind, strict publish validation, and
``GET /api/review?artifact=<id>``.

A review artifact is published through the existing ``POST /api/artifacts`` path:
the source file is named ``*.review.json`` and holds ``{guide, patch, pr?, gate?}``.
The store validates it strictly on publish and serves the stored bytes as inert
text, never as an executable document. The review route loads that artifact and
returns ``{guide, patch, session, pr?, gate?}``, taking ``session`` from the
artifact manifest's owning session and never from the file.
"""

from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from amaryl.artifacts import (
    ARTIFACT_KINDS,
    MAX_REVIEW_PATCH_BYTES,
    ArtifactStore,
    ArtifactTooLarge,
)
from amaryl.config import BoardConfig
from amaryl.web.server import create_app


def _base_cfg(tmp_path: Path, *, demo: bool = True) -> tuple[BoardConfig, Path]:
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
    return cfg, wt_art


def _demo_app(tmp_path: Path) -> tuple[Any, BoardConfig, Path]:
    cfg, wt_art = _base_cfg(tmp_path, demo=True)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    return app, cfg, wt_art


def _post_ingest(client: TestClient, files: list[str] | str, *, repo: str = "lumen-park", **extra: Any):
    entries = [files] if isinstance(files, str) else files
    body = {"repo": repo, "title": "Review artifact", "files": entries, **extra}
    return client.post("/api/artifacts", json=body)


def _guide() -> dict[str, Any]:
    return {
        "title": "Checkout flow review",
        "intent": "Read the server request path first, then the client rename.",
        "sections": [
            {
                "title": "Request path",
                "overview": "Splits tax out of the checkout total.",
                "diffs": [
                    {"file": "src/server/checkout.ts", "summary": "Computes tax in a second hunk."},
                    {"file": "src/server/pricing.ts", "summary": "Adds the flat demo tax helper."},
                ],
            }
        ],
        "unplacedFiles": ["docs/checkout-notes.md"],
    }


def _patch() -> str:
    return (
        "diff --git a/src/server/checkout.ts b/src/server/checkout.ts\n"
        "--- a/src/server/checkout.ts\n"
        "+++ b/src/server/checkout.ts\n"
        "@@ -1 +1 @@\n"
        "-const total = subtotal\n"
        "+const total = applyTax(subtotal)\n"
    )


def _review(**over: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {"guide": _guide(), "patch": _patch()}
    payload.update(over)
    return payload


def _write_review(wt_art: Path, name: str, payload: Any) -> Path:
    path = wt_art / name
    if isinstance(payload, (bytes, bytearray)):
        path.write_bytes(bytes(payload))
    elif isinstance(payload, str):
        path.write_text(payload, encoding="utf-8")
    else:
        path.write_text(json.dumps(payload), encoding="utf-8")
    return path


def _write_stored_review(
    cfg: BoardConfig,
    artifact_id: str,
    content: Any,
    *,
    owner_target: str = "lumen-park:oc",
    repo: str = "lumen-park",
    file_name: str = "review.review.json",
) -> None:
    """Write a stored artifact directly, as if an older or tampered store held it."""
    data = content if isinstance(content, (bytes, bytearray)) else json.dumps(content).encode("utf-8")
    data = bytes(data)
    sha = hashlib.sha256(data).hexdigest()
    artifact_dir = cfg.state_dir / "artifacts" / repo / artifact_id
    files_dir = artifact_dir / "files"
    files_dir.mkdir(parents=True, exist_ok=True)
    (files_dir / sha).write_bytes(data)
    manifest = {
        "id": artifact_id,
        "repo": repo,
        "ownerTarget": owner_target,
        "ownerHarness": "opencode",
        "title": "Stored review",
        "createdAt": "2026-06-01T12:00:00Z",
        "status": "ready",
        "files": [
            {
                "name": file_name,
                "path": f"files/{sha}",
                "kind": "reviewjson",
                "mime": "application/json",
                "bytes": len(data),
                "sha256": sha,
            }
        ],
        "widgets": [],
    }
    (artifact_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")


# --- the kind and its serving ------------------------------------------------


def test_reviewjson_is_a_known_text_kind_served_as_inert_text(tmp_path: Path) -> None:
    app, _cfg, wt_art = _demo_app(tmp_path)
    client = TestClient(app)
    assert "reviewjson" in ARTIFACT_KINDS
    source = _write_review(wt_art, "checkout.review.json", _review())

    resp = _post_ingest(client, str(source), ownerTarget="lumen-park:oc", ownerHarness="opencode")
    assert resp.status_code == 200, resp.text
    manifest = resp.json()
    entry = manifest["files"][0]
    assert entry["name"] == "checkout.review.json"
    assert entry["kind"] == "reviewjson"
    assert entry["mime"] == "application/json"
    assert entry["sha256"] == hashlib.sha256(source.read_bytes()).hexdigest()

    served = client.get(f"/api/artifacts/{manifest['id']}/files/checkout.review.json")
    assert served.status_code == 200
    assert served.content == source.read_bytes()
    assert served.headers["content-type"].split(";")[0] == "text/plain"
    assert served.headers["content-disposition"].startswith("inline")
    assert "sandbox" in served.headers["content-security-policy"].lower()
    assert served.headers["x-content-type-options"] == "nosniff"
    assert served.headers["referrer-policy"] == "no-referrer"


def test_review_json_content_is_sniffed_without_trusting_the_extension(tmp_path: Path) -> None:
    app, _cfg, wt_art = _demo_app(tmp_path)
    client = TestClient(app)
    source = _write_review(wt_art, "misleading.bin", _review())
    resp = _post_ingest(client, str(source))
    assert resp.status_code == 200, resp.text
    assert resp.json()["files"][0]["kind"] == "reviewjson"


def test_content_sniffed_review_beyond_the_head_is_still_strictly_validated(tmp_path: Path) -> None:
    app, _cfg, wt_art = _demo_app(tmp_path)
    client = TestClient(app)
    # A review-shaped payload larger than the 64 KB sniff head, under a non-review
    # name: content sniffing must still reject it when its guide is invalid.
    payload = _review(patch="x" * (80 * 1024))
    payload["guide"]["title"] = "x" * 121
    source = _write_review(wt_art, "misleading.bin", payload)
    resp = _post_ingest(client, str(source))
    assert resp.status_code == 422, resp.text


# --- GET /api/review?artifact=<id> -------------------------------------------


def test_api_review_loads_artifact_and_session_from_manifest(tmp_path: Path) -> None:
    app, _cfg, wt_art = _demo_app(tmp_path)
    client = TestClient(app)
    payload = _review(
        pr={"repo": "acme/widgets", "number": 42, "head_sha": "abc1234def5678abc1234def5678abc1234def56"},
        gate="bd-7777.1",
    )
    source = _write_review(wt_art, "checkout.review.json", payload)
    ingest = _post_ingest(client, str(source), ownerTarget="lumen-park:oc", ownerHarness="opencode")
    assert ingest.status_code == 200, ingest.text
    artifact_id = ingest.json()["id"]

    resp = client.get("/api/review", params={"artifact": artifact_id})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body == {
        "guide": payload["guide"],
        "patch": payload["patch"],
        "session": "lumen-park:oc",
        "pr": payload["pr"],
        "gate": "bd-7777.1",
    }
    assert resp.headers["cache-control"] == "private, no-store"
    assert resp.headers["x-content-type-options"] == "nosniff"
    assert resp.headers["referrer-policy"] == "no-referrer"


def test_api_review_omits_optional_pr_and_gate_when_absent(tmp_path: Path) -> None:
    app, _cfg, wt_art = _demo_app(tmp_path)
    client = TestClient(app)
    payload = _review()
    source = _write_review(wt_art, "plain.review.json", payload)
    artifact_id = _post_ingest(client, str(source), ownerTarget="lumen-park:oc").json()["id"]

    resp = client.get("/api/review", params={"artifact": artifact_id})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert set(body) == {"guide", "patch", "session"}
    assert body["session"] == "lumen-park:oc"
    assert body["guide"] == payload["guide"]
    assert body["patch"] == payload["patch"]


def test_api_review_session_comes_from_manifest_not_the_file(tmp_path: Path) -> None:
    app, cfg, wt_art = _demo_app(tmp_path)
    client = TestClient(app)
    # A normal publish has no file-side session at all: the manifest's ownerTarget wins.
    source = _write_review(wt_art, "plain.review.json", _review())
    artifact_id = _post_ingest(client, str(source), ownerTarget="lumen-park:oc").json()["id"]
    assert client.get("/api/review", params={"artifact": artifact_id}).json()["session"] == "lumen-park:oc"

    # Even a stored file that carries a session key cannot override the manifest; the
    # strict validator refuses the extra key, and the manifest owner remains the owner.
    stored_id = "a" * 64
    _write_stored_review(
        cfg,
        stored_id,
        _review(session="spoofed:session"),
        owner_target="manifest-owner:oc",
    )
    spoof = client.get("/api/review", params={"artifact": stored_id})
    assert spoof.status_code == 422


def test_api_review_no_artifact_keeps_no_review_loaded(tmp_path: Path) -> None:
    app, _cfg, _wt_art = _demo_app(tmp_path)
    client = TestClient(app)
    for url in ("/api/review", "/api/review?artifact="):
        resp = client.get(url)
        assert resp.status_code == 404, (url, resp.status_code, resp.text)
        assert resp.json() == {"detail": "No review loaded"}


def test_api_review_bad_and_unknown_ids(tmp_path: Path) -> None:
    app, _cfg, _wt_art = _demo_app(tmp_path)
    client = TestClient(app)
    # Traversal-like ids are refused exactly as the other artifact routes refuse them.
    for bad in ("../etc/passwd", "a/b", "a\\b"):
        resp = client.get("/api/review", params={"artifact": bad})
        assert resp.status_code == 403, (bad, resp.status_code, resp.text)
    for bad in ("not-hex", "f" * 63, "F" * 64, "f" * 65):
        resp = client.get("/api/review", params={"artifact": bad})
        assert resp.status_code == 404, (bad, resp.status_code, resp.text)
    unknown = client.get("/api/review", params={"artifact": "f" * 64})
    assert unknown.status_code == 404
    assert unknown.json() == {"detail": "Artifact not found"}


def test_api_review_wrong_kind_is_422(tmp_path: Path) -> None:
    app, _cfg, wt_art = _demo_app(tmp_path)
    client = TestClient(app)
    for name, body in (
        ("note.txt", b"plain text, not a review\n"),
        ("page.html", b"<!doctype html><html><body>hi</body></html>"),
    ):
        path = wt_art / name
        path.write_bytes(body)
        ingest = _post_ingest(client, str(path))
        assert ingest.status_code == 200, ingest.text
        artifact_id = ingest.json()["id"]
        resp = client.get("/api/review", params={"artifact": artifact_id})
        assert resp.status_code == 422, (name, resp.status_code, resp.text)


def test_api_review_stored_invalid_content_is_422(tmp_path: Path) -> None:
    app, cfg, _wt_art = _demo_app(tmp_path)
    client = TestClient(app)
    bad_guide = _guide()
    bad_guide["title"] = "x" * 121
    cases = [
        b"{not json",
        b"[]",
        _review(patch=123),
        {"guide": bad_guide, "patch": _patch()},
    ]
    for index, content in enumerate(cases):
        artifact_id = f"{index + 1:x}" * 64
        _write_stored_review(cfg, artifact_id, content)
        resp = client.get("/api/review", params={"artifact": artifact_id})
        assert resp.status_code == 422, (index, resp.status_code, resp.text)


def test_api_review_requires_caller(tmp_path: Path) -> None:
    cfg, wt_art = _base_cfg(tmp_path, demo=False)
    cfg.web_allowed_node_keys = ["nodekey:fixture"]
    hdrs = {"x-forwarded-for": "198.51.100.10"}

    def fake_whois(ip: str) -> dict[str, Any]:
        if ip != "198.51.100.10":
            raise PermissionError("unknown peer")
        return {"Node": {"Key": "nodekey:fixture"}, "UserProfile": {"LoginName": "founder"}}

    app = create_app(cfg, unsafe_demo_auth=False, whois_fn=fake_whois, start_poller=False)
    client = TestClient(app)
    source = _write_review(wt_art, "checkout.review.json", _review())
    manifest = app.state.artifact_store.ingest(
        repo="lumen-park",
        files=[str(source)],
        title="Checkout review",
        owner_target="lumen-park:oc",
        owner_harness="opencode",
    )
    artifact_id = manifest["id"]

    unauth = client.get("/api/review", params={"artifact": artifact_id})
    assert unauth.status_code in (401, 403), unauth.status_code
    assert unauth.json() != {"guide": _guide(), "patch": _patch(), "session": "lumen-park:oc"}

    resp = client.get("/api/review", params={"artifact": artifact_id}, headers=hdrs)
    assert resp.status_code == 200, resp.text
    assert resp.json()["session"] == "lumen-park:oc"


# --- strict publish validation ------------------------------------------------


@pytest.mark.parametrize(
    "mutate",
    [
        lambda p: p["guide"].pop("title"),
        lambda p: p["guide"].__setitem__("extra", "nope"),
        lambda p: p["guide"].__setitem__("title", ""),
        lambda p: p["guide"].__setitem__("title", "   "),
        lambda p: p["guide"].__setitem__("title", "x" * 121),
        lambda p: p["guide"].__setitem__("intent", "x" * 2001),
        lambda p: p["guide"]["sections"][0].pop("overview"),
        lambda p: p["guide"]["sections"][0].__setitem__("title", "x" * 121),
        lambda p: p["guide"]["sections"][0].__setitem__("overview", "x" * 2001),
        lambda p: p["guide"]["sections"][0].__setitem__("extra", "nope"),
        lambda p: p["guide"]["sections"][0]["diffs"][0].pop("summary"),
        lambda p: p["guide"]["sections"][0]["diffs"][0].__setitem__("file", "x" * 513),
        lambda p: p["guide"]["sections"][0]["diffs"][0].__setitem__("summary", "x" * 501),
        lambda p: p["guide"]["sections"][0]["diffs"][0].__setitem__("summary", ""),
        lambda p: p["guide"]["sections"][0]["diffs"][0].__setitem__("file", "a\nb"),
        lambda p: p["guide"]["sections"][0]["diffs"][0].__setitem__("file", "a\rb"),
        lambda p: p["guide"]["sections"][0]["diffs"][0].__setitem__("file", "a\x00b"),
        lambda p: p["guide"]["sections"][0]["diffs"][0].__setitem__("extra", "nope"),
        lambda p: p["guide"].__setitem__("sections", "not a list"),
        lambda p: p["guide"].__setitem__("unplacedFiles", "not a list"),
        lambda p: p["guide"].__setitem__("unplacedFiles", ["ok.ts", "bad\npath.ts"]),
        lambda p: p.__setitem__("guide", "not an object"),
        lambda p: p.pop("patch"),
        lambda p: p.__setitem__("patch", 42),
        lambda p: p.__setitem__("extra", "nope"),
        lambda p: p.__setitem__("session", "spoofed:session"),
        lambda p: p.__setitem__("pr", {"repo": "not-a-repo", "number": 1, "head_sha": "abcdef1"}),
        lambda p: p.__setitem__("pr", {"repo": "a/b/c", "number": 1, "head_sha": "abcdef1"}),
        lambda p: p.__setitem__("pr", {"repo": "acme/widgets", "number": 0, "head_sha": "abcdef1"}),
        lambda p: p.__setitem__("pr", {"repo": "acme/widgets", "number": -1, "head_sha": "abcdef1"}),
        lambda p: p.__setitem__("pr", {"repo": "acme/widgets", "number": True, "head_sha": "abcdef1"}),
        lambda p: p.__setitem__("pr", {"repo": "acme/widgets", "number": 1.5, "head_sha": "abcdef1"}),
        lambda p: p.__setitem__("pr", {"repo": "acme/widgets", "number": 1, "head_sha": "abc12"}),
        lambda p: p.__setitem__("pr", {"repo": "acme/widgets", "number": 1, "head_sha": "z" * 7}),
        lambda p: p.__setitem__("pr", {"repo": "acme/widgets", "number": 1, "head_sha": "a" * 41}),
        lambda p: p.__setitem__("pr", {"repo": "acme/widgets", "number": 1, "head_sha": "abcdef1", "extra": 1}),
        lambda p: p.__setitem__("pr", {"repo": "acme/widgets", "number": 1}),
        lambda p: p.__setitem__("pr", None),
        lambda p: p.__setitem__("gate", ""),
        lambda p: p.__setitem__("gate", "bad gate"),
        lambda p: p.__setitem__("gate", "a..b"),
        lambda p: p.__setitem__("gate", "x" * 65),
        lambda p: p.__setitem__("gate", 7),
    ],
)
def test_publish_rejects_invalid_review_content(tmp_path: Path, mutate) -> None:
    app, _cfg, wt_art = _demo_app(tmp_path)
    client = TestClient(app)
    payload = _review(
        pr={"repo": "acme/widgets", "number": 42, "head_sha": "abc1234def5678"},
        gate="bd-7777.1",
    )
    mutate(payload)
    source = _write_review(wt_art, "bad.review.json", payload)
    resp = _post_ingest(client, str(source))
    assert resp.status_code == 422, resp.text


def test_publish_rejects_proto_key_anywhere(tmp_path: Path) -> None:
    app, _cfg, wt_art = _demo_app(tmp_path)
    client = TestClient(app)
    guide = _guide()
    # Built as raw JSON so the own `__proto__` key survives to the validator.
    raw = json.dumps({"guide": guide, "patch": _patch()}).replace(
        '"title": "Checkout flow review"',
        '"title": "Checkout flow review", "__proto__": {"polluted": true}',
    )
    source = _write_review(wt_art, "proto.review.json", raw)
    resp = _post_ingest(client, str(source))
    assert resp.status_code == 422, resp.text


def test_publish_rejects_malformed_review_json_even_by_filename(tmp_path: Path) -> None:
    app, _cfg, wt_art = _demo_app(tmp_path)
    client = TestClient(app)
    for index, raw in enumerate(("{not json", "[]", '"just a string"', "{}")):
        source = _write_review(wt_art, f"bad-{index}.review.json", raw)
        resp = _post_ingest(client, str(source))
        assert resp.status_code == 422, (raw, resp.status_code, resp.text)


def test_publish_patch_size_cap_and_larger_than_text_cap(tmp_path: Path) -> None:
    app, _cfg, wt_art = _demo_app(tmp_path)
    client = TestClient(app)
    assert MAX_REVIEW_PATCH_BYTES == 2 * 1024 * 1024

    # A review patch over the 512 KB text cap but under 2 MB is admitted.
    big_ok = _review(patch="a" * (600 * 1024))
    source = _write_review(wt_art, "big-ok.review.json", big_ok)
    ok = _post_ingest(client, str(source))
    assert ok.status_code == 200, ok.text

    # A patch one byte over 2 MB is refused as too large.
    too_big = _review(patch="a" * (MAX_REVIEW_PATCH_BYTES + 1))
    source_bad = _write_review(wt_art, "too-big.review.json", too_big)
    bad = _post_ingest(client, str(source_bad))
    assert bad.status_code == 413, bad.text


def test_store_ingest_raises_too_large_for_oversized_review_patch(tmp_path: Path) -> None:
    cfg, wt_art = _base_cfg(tmp_path, demo=True)
    store = ArtifactStore(cfg)
    source = _write_review(wt_art, "too-big.review.json", _review(patch="a" * (MAX_REVIEW_PATCH_BYTES + 1)))
    with pytest.raises(ArtifactTooLarge):
        store.ingest(repo="lumen-park", files=[str(source)], title="too big")


def test_publish_accepts_review_without_optional_fields_and_with_uppercase_head(tmp_path: Path) -> None:
    app, _cfg, wt_art = _demo_app(tmp_path)
    client = TestClient(app)
    payload = _review(pr={"repo": "acme/widgets", "number": 1, "head_sha": "ABCDEF1"})
    source = _write_review(wt_art, "ok.review.json", payload)
    resp = _post_ingest(client, str(source), ownerTarget="lumen-park:oc")
    assert resp.status_code == 200, resp.text
    got = client.get("/api/review", params={"artifact": resp.json()["id"]})
    assert got.status_code == 200, got.text
    assert got.json()["pr"] == payload["pr"]
    assert "gate" not in got.json()
