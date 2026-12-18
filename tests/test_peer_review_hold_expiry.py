"""Tests for review-target parsing, blocker selection, and HOLD expiry."""

from __future__ import annotations

from amaryl.backend import extract_cited_prs, extract_peer_reviews
from amaryl.config import BoardConfig
from amaryl.web.poller import serialize_board_state


def _request(text: str, created_at: str = "2026-12-10T09:00:00Z") -> dict:
    return {"author": "worker-a", "created_at": created_at, "text": text}


def _review(text: str, created_at: str = "2026-12-10T10:00:00Z") -> dict:
    return {"author": "reviewer-a", "created_at": created_at, "text": text}


def _board(reviews: list[dict], *, issue_id: str = "issue-35") -> dict:
    cfg = BoardConfig(demo=True)
    return serialize_board_state(
        cfg,
        {
            "focus_now": [
                {
                    "id": issue_id,
                    "title": "Phone trigger regression",
                    "status": "in_progress",
                    "updated_at": "2026-12-10T12:00:00Z",
                }
            ],
            "leads": [],
            "peer_reviews_by_id": {issue_id: reviews},
        },
    )


def test_extract_cited_prs_supports_urls_slugs_and_hash_numbers() -> None:
    refs = extract_cited_prs(
        "PEER_REVIEW reviewer=peer verdict=HOLD\n"
        "- Blocking https://github.com/acme/widget/pull/3462 and acme/other#99 plus PR #410"
    )
    by_num = {r["number"]: r["repo"] for r in refs}
    assert by_num == {3462: "acme/widget", 99: "acme/other", 410: ""}


def test_repro_merged_context_pr_does_not_expire_target_or_show_pass_blocker() -> None:
    comments = [
        _request("REVIEW_REQUEST for acme/widgets#35 head abc1234"),
        _review(
            "PEER_REVIEW reviewer=reviewer-a verdict=HOLD\n"
            "- PASS on desktop\n"
            "- [blocker] phone trigger regressed vs acme/widgets#34"
        ),
    ]
    checked: list[tuple[str, int]] = []

    def only_context_merged(repo: str, num: int) -> bool:
        checked.append((repo, num))
        return repo == "acme/widgets" and num == 34

    reviews = extract_peer_reviews(comments, is_pr_merged=only_context_merged)
    assert checked == [("acme/widgets", 35)]
    assert len(reviews) == 1
    rev = reviews[0]
    assert rev["verdict"] == "HOLD"
    assert not rev.get("expired")
    assert rev["target"] == {
        "repo": "acme/widgets",
        "number": 35,
        "head": "abc1234",
    }
    assert rev["pr_ref"] == "acme/widgets#35"
    assert rev["sha"] == "abc1234"
    assert rev["blockers"] == ["phone trigger regressed vs acme/widgets#34"]
    assert "phone trigger regressed" in rev["summary"]
    assert "PASS" not in rev["summary"]

    snap = _board(reviews)
    assert [h["id"] for h in snap["review_holds"]] == ["issue-35"]
    hold = snap["review_holds"][0]
    assert hold["pr_ref"] == "acme/widgets#35"
    assert hold["sha"] == "abc1234"
    assert hold["first_blocker"] == "phone trigger regressed vs acme/widgets#34"
    assert hold["blockers"] == ["phone trigger regressed vs acme/widgets#34"]
    assert "phone trigger regressed" in hold["summary"]
    assert "PASS" not in hold["summary"]
    assert snap["focus_now"][0]["latest_review"]["blockers"] == [
        "phone trigger regressed vs acme/widgets#34"
    ]

    def target_merged(repo: str, num: int) -> bool:
        return repo == "acme/widgets" and num == 35

    expired = extract_peer_reviews(comments, is_pr_merged=target_merged)
    assert expired[0]["expired"] is True
    assert expired[0]["expired_reason"] == "PR #35 merged"
    assert _board(expired)["review_holds"] == []


def test_mixed_pass_hold_bullets_keep_first_actual_failure_as_blocker() -> None:
    comments = [
        _request("REVIEW_REQUEST for acme/widgets#35 head abc1234"),
        _review(
            "PEER_REVIEW reviewer=reviewer-a verdict=HOLD\n"
            "Summary: desktop clean, phone regression remains.\n"
            "- OK desktop\n"
            "- verified login flow\n"
            "- [failing] phone trigger regressed vs acme/widgets#34"
        ),
    ]
    rev = extract_peer_reviews(comments, is_pr_merged=lambda _r, _n: False)[0]
    assert rev["blockers"] == ["phone trigger regressed vs acme/widgets#34"]
    assert rev["notes"][:2] == ["OK desktop", "verified login flow"]
    assert rev["summary"] == "desktop clean, phone regression remains."


def test_negative_merge_language_is_not_merge_evidence() -> None:
    hold = _review(
        "PEER_REVIEW reviewer=reviewer-a verdict=HOLD target=acme/widgets#35\n"
        "- [blocker] phone trigger regressed"
    )
    for text in (
        "PR #35 has not merged.",
        "PR #35 not yet merged.",
        "Do not close this before merge for PR #35.",
        "Review PR #35 before merge.",
        "PR #35 should merge after CI is green.",
    ):
        comments = [
            _request("REVIEW_REQUEST for acme/widgets#35 head abc1234"),
            hold,
            {"author": "worker-a", "created_at": "2026-12-10T11:00:00Z", "text": text},
        ]
        rev = extract_peer_reviews(comments, is_pr_merged=lambda _r, _n: False)[0]
        assert not rev.get("expired"), text

    positive = [
        _request("REVIEW_REQUEST for acme/widgets#35 head abc1234"),
        hold,
        {
            "author": "worker-a",
            "created_at": "2026-12-10T11:00:00Z",
            "text": "Merged PR #35 into main.",
        },
    ]
    rev = extract_peer_reviews(positive, is_pr_merged=lambda _r, _n: False)[0]
    assert rev.get("expired") is True
    assert rev.get("expired_reason") == "PR #35 merged"


def test_ambiguous_or_multiple_targets_never_expire_or_fabricate_target() -> None:
    ambiguous_request = _request(
        "REVIEW_REQUEST for acme/widgets#35 and acme/widgets#36 head abc1234"
    )
    hold = _review(
        "PEER_REVIEW reviewer=reviewer-a verdict=HOLD\n"
        "- [blocker] phone trigger regressed"
    )
    rev = extract_peer_reviews(
        [ambiguous_request, hold],
        is_pr_merged=lambda _r, _n: True,
    )[0]
    assert rev["target"] is None
    assert rev["pr_ref"] == "target unknown"
    assert rev["target_unknown"] is True
    assert not rev.get("expired")
    assert rev["blockers"] == ["phone trigger regressed"]

    conflicting = _review(
        "PEER_REVIEW reviewer=reviewer-a verdict=HOLD "
        "target=acme/widgets#35 pr=acme/widgets#36\n"
        "- [blocker] phone trigger regressed"
    )
    rev2 = extract_peer_reviews(
        [conflicting],
        is_pr_merged=lambda _r, _n: True,
    )[0]
    assert rev2["target"] is None
    assert rev2["pr_ref"] == "target unknown"
    assert not rev2.get("expired")

    # An incidental PR citation alone must not become the review target.
    incidental = _review(
        "PEER_REVIEW reviewer=reviewer-a verdict=HOLD\n"
        "- [blocker] phone trigger regressed vs acme/widgets#35"
    )
    rev3 = extract_peer_reviews(
        [incidental],
        is_pr_merged=lambda _r, _n: True,
    )[0]
    assert rev3["target"] is None
    assert rev3["pr_ref"] == "target unknown"
    assert not rev3.get("expired")


def test_same_number_in_other_repo_does_not_identify_or_expire_target() -> None:
    comments = [
        _request("REVIEW_REQUEST for acme/widgets#35 head abc1234"),
        _review(
            "PEER_REVIEW reviewer=reviewer-a verdict=HOLD\n"
            "- [blocker] phone trigger regressed vs acme/other#35"
        ),
        {
            "author": "worker-a",
            "created_at": "2026-12-10T11:00:00Z",
            "text": "Merged acme/other#35.",
        },
    ]
    checked: list[tuple[str, int]] = []

    def other_repo_merged(repo: str, num: int) -> bool:
        checked.append((repo, num))
        return repo == "acme/other" and num == 35

    rev = extract_peer_reviews(comments, is_pr_merged=other_repo_merged)[0]
    assert rev["target"]["repo"] == "acme/widgets"
    assert rev["target"]["number"] == 35
    assert checked == [("acme/widgets", 35)]
    assert not rev.get("expired")

    same_repo_merge = [
        *comments,
        {
            "author": "worker-a",
            "created_at": "2026-12-10T12:00:00Z",
            "text": "Merged acme/widgets#35.",
        },
    ]
    expired = extract_peer_reviews(same_repo_merge, is_pr_merged=lambda _r, _n: False)[0]
    assert expired.get("expired") is True
    assert expired.get("expired_reason") == "PR #35 merged"


def test_explicit_ship_survives_and_never_expires() -> None:
    comments = [
        _request("REVIEW_REQUEST for acme/widgets#35 head abc1234"),
        _review(
            "PEER_REVIEW reviewer=reviewer-a verdict=SHIP target=acme/widgets#35 sha=abc1234\n"
            "Summary: verified desktop and phone."
        ),
        {
            "author": "worker-a",
            "created_at": "2026-12-10T11:00:00Z",
            "text": "Merged PR #35.",
        },
    ]
    rev = extract_peer_reviews(comments, is_pr_merged=lambda _r, _n: True)[0]
    assert rev["verdict"] == "SHIP"
    assert not rev.get("expired")
    assert rev["target"]["repo"] == "acme/widgets"
    assert _board([rev])["review_holds"] == []


def test_hold_expires_when_later_comment_reports_target_pr_merged() -> None:
    comments = [
        _review(
            "PEER_REVIEW reviewer=reviewer-a verdict=HOLD target=acme/widget#3462\n"
            "- PR #3462 missing retry guard"
        ),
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


def test_hold_expires_via_pr_merge_checker_using_matching_review_request() -> None:
    comments = [
        {
            "author": "worker-1",
            "created_at": "2026-12-10T09:00:00Z",
            "text": "REVIEW_REQUEST for https://github.com/acme/widget/pull/3462",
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
        _request("REVIEW_REQUEST for acme/widget#3463 head def5678"),
        _review("PEER_REVIEW reviewer=reviewer-a verdict=HOLD\n- [blocker] acme/widget#3463 still red"),
    ]
    merged_comments = [
        _request("REVIEW_REQUEST for acme/widget#3462 head abc1234"),
        _review("PEER_REVIEW reviewer=reviewer-a verdict=HOLD\n- [blocker] acme/widget#3462 needs fix"),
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
                {"id": "issue-hold-active", "title": "Active hold", "status": "in_progress", "updated_at": "2026-12-10T12:00:00Z"},
                {"id": "issue-hold-expired", "title": "Merged PR hold", "status": "in_progress", "updated_at": "2026-12-10T12:00:00Z"},
            ],
            "leads": [],
            "peer_reviews_by_id": {
                "issue-hold-active": active_rev,
                "issue-hold-expired": expired_rev,
            },
        },
    )
    hold_ids = [h["id"] for h in snap["review_holds"]]
    assert hold_ids == ["issue-hold-active"]
    hold = snap["review_holds"][0]
    assert hold["first_blocker"] == "acme/widget#3463 still red"
    assert hold["pr_ref"] == "acme/widget#3463"
    assert hold["sha"] == "def5678"
