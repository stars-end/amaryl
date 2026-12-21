"""A published review names its pull request in the artifact listing.

The review's `pr` ref lives inside the stored `*.review.json` bytes, so a client
that only reads `GET /api/artifacts` (the Inbox, a PR link) cannot match a PR to
its review without opening every artifact. Ingest therefore records the ref it
already validated on the review file record, and only `repo` and `number` (the
two fields a link carries); the reviewed head stays in the file, which the
review viewer reads through `/api/review`.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from amaryl.config import BoardConfig
from amaryl.web.server import create_app

REPO = "lumen-park"
PR = {"repo": "acme-co/widgets", "number": 412, "head_sha": "0123456789abcdef0123456789abcdef01234567"}


def _demo_app(tmp_path: Path) -> tuple[TestClient, BoardConfig, Path]:
    cfg = BoardConfig(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.credential_file = tmp_path / "config" / "board-token"
    cfg.web_webauthn_file = tmp_path / "config" / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    wt_art = tmp_path / "worktrees" / "wt-1" / ".amaryl-artifacts"
    wt_art.mkdir(parents=True, exist_ok=True)
    cfg.artifacts_worktrees_dir = tmp_path / "worktrees"
    cfg.artifacts_agy_data_dir = tmp_path / "agy-brain"
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    return TestClient(app), cfg, wt_art


def _review(**over: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "guide": {
            "title": "Checkout flow review",
            "intent": "Read the server request path first.",
            "sections": [{"title": "Request path", "overview": "Splits tax out.", "diffs": [{"file": "src/server/checkout.ts", "summary": "Adds tax."}]}],
            "unplacedFiles": ["docs/checkout-notes.md"],
        },
        "patch": "diff --git a/src/server/checkout.ts b/src/server/checkout.ts\n--- a/src/server/checkout.ts\n+++ b/src/server/checkout.ts\n@@ -1 +1 @@\n-old\n+new\n",
    }
    payload.update(over)
    return payload


def _write_review(wt_art: Path, name: str, payload: Any) -> Path:
    path = wt_art / name
    path.write_text(payload if isinstance(payload, str) else json.dumps(payload), encoding="utf-8")
    return path


def _publish(client: TestClient, wt_art: Path, name: str, payload: dict[str, Any], **extra: Any) -> Any:
    source = _write_review(wt_art, name, payload)
    return client.post(
        "/api/artifacts",
        json={"repo": REPO, "title": "Checkout flow review", "ownerTarget": "lumen-park:oc", "files": [str(source)], **extra},
    )


def _listing(client: TestClient) -> list[dict[str, Any]]:
    resp = client.get("/api/artifacts")
    assert resp.status_code == 200
    return resp.json()["artifacts"]


def _review_entry(manifest: dict[str, Any]) -> dict[str, Any]:
    (entry,) = [f for f in manifest["files"] if f["kind"] == "reviewjson"]
    return entry


def test_review_file_record_carries_pr_repo_and_number(tmp_path: Path) -> None:
    client, _cfg, wt_art = _demo_app(tmp_path)
    manifest = _publish(client, wt_art, "checkout.review.json", _review(pr=PR)).json()
    entry = _review_entry(manifest)
    assert entry["pr"] == {"repo": "acme-co/widgets", "number": 412}


def test_pr_is_read_from_the_listing_without_opening_the_artifact(tmp_path: Path) -> None:
    client, _cfg, wt_art = _demo_app(tmp_path)
    _publish(client, wt_art, "checkout.review.json", _review(pr=PR))
    _publish(client, wt_art, "pricing.review.json", _review(pr={**PR, "number": 413}), title="Pricing review")
    listed = _listing(client)
    assert len(listed) == 2
    by_number = {_review_entry(m)["pr"]["number"]: m for m in listed}
    assert set(by_number) == {412, 413}
    # The manifest's own keys are unchanged; `pr` is a field of the file record.
    assert set(by_number[412]) == {
        "id", "repo", "ownerTarget", "ownerHarness", "title", "createdAt", "status", "files", "widgets",
    }


def test_review_without_pr_has_no_pr_on_its_file_record(tmp_path: Path) -> None:
    client, _cfg, wt_art = _demo_app(tmp_path)
    manifest = _publish(client, wt_art, "checkout.review.json", _review()).json()
    assert "pr" not in _review_entry(manifest)


def test_pr_is_never_taken_from_the_request_body(tmp_path: Path) -> None:
    client, _cfg, wt_art = _demo_app(tmp_path)
    resp = _publish(client, wt_art, "checkout.review.json", _review(), pr=PR)
    assert resp.status_code == 200
    assert "pr" not in _review_entry(resp.json())


def test_pr_belongs_to_the_review_file_record_alone(tmp_path: Path) -> None:
    """A file beside the review, in the same artifact, is not about the PR and carries no `pr`."""
    client, _cfg, wt_art = _demo_app(tmp_path)
    review = _write_review(wt_art, "checkout.review.json", _review(pr=PR))
    notes = wt_art / "review-notes.md"
    notes.write_text("# Review notes\n\nRead the request path first.\n", encoding="utf-8")
    resp = client.post(
        "/api/artifacts",
        json={"repo": REPO, "title": "Checkout flow review", "ownerTarget": "lumen-park:oc", "files": [str(notes), str(review)]},
    )
    assert resp.status_code == 200, resp.text
    files = resp.json()["files"]
    assert [f["name"] for f in files] == ["review-notes.md", "checkout.review.json"]
    assert [f["kind"] for f in files] == ["md", "reviewjson"]
    # The notes file comes first, so a record reading its neighbour's PR would show here.
    assert "pr" not in files[0]
    assert files[1]["pr"] == {"repo": PR["repo"], "number": PR["number"]}
    # The listing answers the same two records, in the same order.
    (listed,) = _listing(client)
    assert [(f["name"], f.get("pr")) for f in listed["files"]] == [
        ("review-notes.md", None),
        ("checkout.review.json", {"repo": PR["repo"], "number": PR["number"]}),
    ]


@pytest.mark.parametrize(
    "mutate",
    [
        lambda p: p.__setitem__("pr", "acme-co/widgets#412"),
        lambda p: p.__setitem__("pr", {"repo": "acme-co/widgets", "number": 412}),
        lambda p: p.__setitem__("pr", {"repo": "acme-co/widgets", "number": 0, "head_sha": "abcdef1"}),
        lambda p: p.__setitem__("pr", {"repo": "acme-co/widgets", "number": 412, "head_sha": "abc", "extra": 1}),
    ],
    ids=["not-an-object", "no-head", "zero-number", "short-head-and-extra-key"],
)
def test_no_pr_is_recorded_unless_the_stored_review_names_a_valid_one(tmp_path: Path, mutate: Any) -> None:
    """The listing's `pr` is a read of bytes the store validated, so an invalid one is never recorded."""
    client, _cfg, wt_art = _demo_app(tmp_path)
    payload = _review()
    mutate(payload)
    resp = _publish(client, wt_art, "checkout.review.json", payload)
    assert resp.status_code == 422, resp.text
    assert _listing(client) == []


def test_invalid_pr_still_refuses_the_publish(tmp_path: Path) -> None:
    client, _cfg, wt_art = _demo_app(tmp_path)
    resp = _publish(client, wt_art, "checkout.review.json", _review(pr={**PR, "number": 0}))
    assert resp.status_code == 422
    assert _listing(client) == []


def test_file_record_pr_shape_matches_the_reviewed_pr(tmp_path: Path) -> None:
    client, _cfg, wt_art = _demo_app(tmp_path)
    manifest = _publish(client, wt_art, "checkout.review.json", _review(pr=PR)).json()
    review = client.get("/api/review", params={"artifact": manifest["id"]}).json()
    recorded = _review_entry(manifest)["pr"]
    assert recorded["repo"] == review["pr"]["repo"]
    assert recorded["number"] == review["pr"]["number"]
    # The head is not in the listing: it belongs to the review viewer.
    assert "head_sha" not in recorded
    assert review["pr"]["head_sha"] == PR["head_sha"]


def test_stored_manifest_and_republish_carry_the_same_pr(tmp_path: Path) -> None:
    client, cfg, wt_art = _demo_app(tmp_path)
    source = _write_review(wt_art, "checkout.review.json", _review(pr=PR))
    body = {"repo": REPO, "title": "Checkout flow review", "ownerTarget": "lumen-park:oc", "files": [str(source)]}
    first = client.post("/api/artifacts", json=body).json()
    recorded = {"repo": PR["repo"], "number": PR["number"]}
    assert _review_entry(first)["pr"] == recorded
    # The manifest on disk is what the listing answers, and it is what a re-publish returns.
    on_disk = json.loads((cfg.state_dir / "artifacts" / REPO / first["id"] / "manifest.json").read_text(encoding="utf-8"))
    assert _review_entry(on_disk)["pr"] == recorded
    assert _review_entry(client.post("/api/artifacts", json=body).json())["pr"] == recorded


def test_pr_is_not_part_of_the_content_id(tmp_path: Path) -> None:
    """The id is the hash of the artifact's content alone, exactly as it was before `pr` existed.

    Computed here from the stored manifest with `pr` removed, so an artifact published
    before this field was recorded keeps its id and is never re-ingested as a new one.
    """
    client, cfg, wt_art = _demo_app(tmp_path)
    manifest = _publish(client, wt_art, "checkout.review.json", _review(pr=PR)).json()
    entry = dict(_review_entry(manifest))
    entry.pop("pr")
    payload = {
        "repo": manifest["repo"],
        "ownerTarget": manifest["ownerTarget"],
        "ownerHarness": manifest["ownerHarness"],
        "title": manifest["title"],
        "status": manifest["status"],
        "files": [entry],
        "widgets": manifest["widgets"],
    }
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    assert manifest["id"] == hashlib.sha256(raw).hexdigest()
    assert (cfg.state_dir / "artifacts" / REPO / manifest["id"]).is_dir()
