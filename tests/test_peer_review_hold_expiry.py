"""Tests for auto-expiring stale PEER_REVIEW HOLD cards after cited PRs merge."""

from __future__ import annotations

from amaryl.backend import extract_cited_prs, extract_peer_reviews
from amaryl.config import BoardConfig
from amaryl.web.poller import serialize_board_state


def test_extract_cited_prs_supports_urls_slugs_and_hash_numbers() -> None:
    refs = extract_cited_prs(
        "PEER_REVIEW reviewer=peer verdict=HOLD\n"
        "- Blocking https://github.com/acme/widget/pull/3462 and acme/other#99 plus PR #410"
    )
    by_num = {r["number"]: r["repo"] for r in refs}
    assert by_num == {3462: "acme/widget", 99: "acme/other", 410: ""}


def test_hold_expires_when_later_comment_reports_cited_pr_merged() -> None:
    comments = [
        {
            "author": "reviewer-a",
            "created_at": "2026-12-10T10:00:00Z",
            "text": "PEER_REVIEW reviewer=reviewer-a verdict=HOLD\n- PR #3462 missing retry guard",
        },
        {
            "author": "lead-a",
            "created_at": "2026-12-10T11:30:00Z",
            "text": "Fixed retry guard and merged PR #3462 into main.",
        },
    ]
    reviews = extract_peer_reviews(comments)
    assert len(reviews) == 1
    assert reviews[0]["verdict"] == "HOLD"
    assert reviews[0]["expired"] is True
    assert reviews[0]["expired_reason"] == "PR #3462 merged"


def test_hold_expires_via_pr_merge_checker_using_inferred_repo_from_thread() -> None:
    comments = [
        {
            "author": "worker-1",
            "created_at": "2026-12-10T09:00:00Z",
            "text": "Opened https://github.com/acme/widget/pull/3462 for review.",
        },
        {
            "author": "reviewer-a",
            "created_at": "2026-12-10T10:00:00Z",
            "text": "PEER_REVIEW reviewer=reviewer-a verdict=HOLD\n- PR #3462 needs null guard",
        },
    ]
    checked: list[tuple[str, int]] = []

    def fake_merged(repo: str, num: int) -> bool:
        checked.append((repo, num))
        return repo == "acme/widget" and num == 3462

    reviews = extract_peer_reviews(comments, is_pr_merged=fake_merged)
    assert checked == [("acme/widget", 3462)]
    assert reviews[0]["expired"] is True
    assert reviews[0]["expired_reason"] == "PR #3462 merged"


def test_unmerged_hold_stays_active_and_poller_omits_expired_holds() -> None:
    active_comments = [
        {
            "author": "reviewer-a",
            "created_at": "2026-12-10T10:00:00Z",
            "text": "PEER_REVIEW reviewer=reviewer-a verdict=HOLD\n- acme/widget#3463 still red",
        }
    ]
    merged_comments = [
        {
            "author": "reviewer-a",
            "created_at": "2026-12-10T10:00:00Z",
            "text": "PEER_REVIEW reviewer=reviewer-a verdict=HOLD\n- acme/widget#3462 needs fix",
        },
        {
            "author": "lead-a",
            "created_at": "2026-12-10T11:00:00Z",
            "text": "Merged PR #3462.",
        },
    ]
    active_rev = extract_peer_reviews(active_comments, is_pr_merged=lambda _r, _n: False)
    expired_rev = extract_peer_reviews(merged_comments, is_pr_merged=lambda _r, _n: False)
    assert not active_rev[0].get("expired")
    assert expired_rev[0].get("expired") is True

    cfg = BoardConfig(demo=True)
    snap = serialize_board_state(
        cfg,
        {
            "focus_now": [
                {"id": "demo-hold-active", "title": "Active hold", "status": "in_progress", "updated_at": "2026-12-10T12:00:00Z"},
                {"id": "demo-hold-expired", "title": "Merged PR hold", "status": "in_progress", "updated_at": "2026-12-10T12:00:00Z"},
            ],
            "leads": [],
            "peer_reviews_by_id": {
                "demo-hold-active": active_rev,
                "demo-hold-expired": expired_rev,
            },
        },
    )
    hold_ids = [h["id"] for h in snap["review_holds"]]
    assert hold_ids == ["demo-hold-active"]
