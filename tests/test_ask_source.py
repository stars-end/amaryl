"""Where an ask's question comes from: structured fields, a prose founder-ask comment, or nothing."""

from __future__ import annotations

from amaryl.asks import ask_fields, detail_ask, founder_ask_comment, recorded_answer
from amaryl.config import BoardConfig

CFG = BoardConfig(actor="founder-board", owner_name="Alex")
ISSUE = {"id": "x-1", "title": "Expanded eval evidence", "labels": ["needs-human"], "metadata": {}}


def _c(cid: str, at: str, text: str, author: str = "codex:worker") -> dict:
    return {"id": cid, "created_at": f"2026-12-01T{at}:00Z", "author": author, "text": text}


HANDBACK = _c("c3", "20:52", "Handback. Tests passed. The founder ask is comment c2 and needs-human is on.")
PROSE_ASK = _c("c2", "20:19", "Founder ask for #3215. Alex, please approve or decline:\n\n1. Approve the PROD migration.")
RECEIPT = _c("c1", "05:17", "Lead receipt. The grant still needs Alex's exact approval.")


def test_prose_ask_comment_wins_over_newer_handback_that_points_at_it() -> None:
    found = founder_ask_comment(CFG, [RECEIPT, PROSE_ASK, HANDBACK])
    assert found and found["id"] == "c2"
    assert found["text"].startswith("Founder ask for #3215")
    assert "\n\n1. Approve" in found["text"], "line breaks survive for numbered asks"


def test_a_newer_review_that_mentions_the_ask_does_not_replace_it() -> None:
    review = _c("c4", "20:55", "Lead review: content accepted. The founder ask above is the only open decision.")
    assert founder_ask_comment(CFG, [PROSE_ASK, review])["id"] == "c2"


def test_ask_fields_report_the_comment_source_and_permission_kind() -> None:
    fields = ask_fields(CFG, ISSUE, [RECEIPT, PROSE_ASK, HANDBACK])
    assert fields["ask_source"] == "comment"
    assert fields["ask_comment"]["id"] == "c2"
    assert fields["ask_kind"] == "permission"
    assert fields["ask_headline"] == "Expanded eval evidence"
    assert fields["options"] == []


def test_an_ask_with_no_question_anywhere_is_none_not_its_title() -> None:
    fields = ask_fields(CFG, ISSUE, [_c("c1", "01:00", "Export job writes one file per night.")])
    assert fields["ask_source"] == "none"
    assert fields["ask_comment"] is None


def test_structured_fields_win_and_skip_comments() -> None:
    issue = {**ISSUE, "metadata": {"ask": "Raise the cache to 2 GB?", "options": "Yes|No"}}
    fields = ask_fields(CFG, issue, [PROSE_ASK])
    assert fields["ask_source"] == "structured"
    assert fields["ask_comment"] is None
    assert fields["ask"] == "Raise the cache to 2 GB?"


def test_an_answer_closes_earlier_asks() -> None:
    answer = _c("c4", "23:12", "ALEX_ANSWER_V2 requested_by=alex\nBead: x-1\nAnswer: ok", author="founder-board")
    assert founder_ask_comment(CFG, [PROSE_ASK, answer]) is None
    later = _c("c5", "23:30", "Founder ask: please approve the second grant too.")
    assert founder_ask_comment(CFG, [PROSE_ASK, answer, later])["id"] == "c5"


def test_detail_shows_the_ask_that_was_answered_and_the_answer_text() -> None:
    answer = _c("c4", "23:12", "ALEX_ANSWER_V2 requested_by=alex\nBead: x-1\nAnswer: ok", author="founder-board")
    result = detail_ask(CFG, ISSUE, [RECEIPT, PROSE_ASK, HANDBACK, answer])
    assert result["ask"]["ask_source"] == "comment"
    assert result["ask"]["ask_comment"]["id"] == "c2"
    assert result["answer"]["text"] == "ok"


def test_recorded_answer_reads_the_default_template_body() -> None:
    written = _c("c9", "10:00", "HUMAN_ANSWER actor=founder-board\nIssue: x-1\nDecline\nToo broad.", author="founder-board")
    nudge = _c("c10", "11:00", "NUDGE to=lead actor=founder-board\nIssue: x-1\nping", author="founder-board")
    assert recorded_answer(CFG, [written, nudge])["text"] == "Decline\nToo broad."
