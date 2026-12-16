"""Decision card PR A: deterministic context strip and structured ask parsing."""

from __future__ import annotations

from amaryl.asks import ask_fields, decision_context, split_structured_block
from amaryl.config import BoardConfig


CFG = BoardConfig(demo=False, needs_label="needs-me")


def _issue(ask: str, metadata: dict | None = None, **extra) -> dict:
    return {
        "id": "gate-1",
        "title": "Approve the default tier?",
        "status": "open",
        "issue_type": "gate",
        "metadata": {"ask": ask, **(metadata or {})},
        **extra,
    }


def test_structured_block_is_stripped_and_parsed() -> None:
    ask = (
        "Approve the default tier?\n"
        "[decision]\n"
        "before: 60 req/min shared cap\n"
        "after: 120 req/min with per-key override\n"
        "option: Approve 120 => Lower p99 latency | tags: recommended, fast\n"
        "option: Hold => Delays rollout by one day | tags: delay, delay\n"
        "option: Not a listed option => Ignored\n"
        "evidence: pr PR #412\n"
        "evidence: spend 2 engineer-days\n"
        "evidence: image https://example.com/chart.png | tier chart\n"
        "evidence: mermaid flowchart LR; Gate --> API\n"
        "unknown: ignored\n"
        "[/decision]"
    )
    issue = _issue(
        ask,
        {
            "rec": "Approve 120",
            "options": "Approve 120|Hold|Not a listed option",  # third is listed here
            "evidence": ["legacy label that must stay unchanged"],
        },
    )
    fields = ask_fields(CFG, issue, [])
    assert "[decision]" not in fields["ask"]
    assert fields["ask_headline"] == "Approve the default tier?"
    assert fields["ask_context"] == ""
    assert fields["ask_before"] == "60 req/min shared cap"
    assert fields["ask_after"] == "120 req/min with per-key override"
    assert fields["evidence"] == ["legacy label that must stay unchanged"]
    assert fields["evidence_items"] == [
        {"kind": "pr", "text": "#412", "href": "", "caption": ""},
        {"kind": "spend", "text": "2 engineer-days", "href": "", "caption": ""},
        {
            "kind": "image",
            "text": "tier chart",
            "href": "https://example.com/chart.png",
            "caption": "tier chart",
        },
        {"kind": "mermaid", "text": "flowchart LR; Gate --> API", "href": "", "caption": ""},
    ]
    details = {row["label"]: row for row in fields["option_details"]}
    assert details["Approve 120"] == {
        "label": "Approve 120",
        "consequence": "Lower p99 latency",
        "tags": ["recommended", "fast"],
    }
    assert details["Hold"]["consequence"] == "Delays rollout by one day"
    assert details["Hold"]["tags"] == ["delay"]
    assert "Not a listed option" in details


def test_absent_block_has_no_empty_chrome_and_legacy_evidence_is_typed() -> None:
    issue = _issue(
        "Approve the default tier?",
        {
            "options": "Approve|Hold",
            "rec": "Approve",
            "evidence": [
                "PR #412 https://github.com/acme/amaryl/pull/412",
                "https://example.com/chart.png",
                "$400/month",
                "https://example.com/runbook",
                "plain note",
            ],
        },
    )
    fields = ask_fields(CFG, issue, [])
    assert fields["ask_before"] == ""
    assert fields["ask_after"] == ""
    assert fields["option_details"] == []
    assert fields["decision_context"] == {
        "repo": "",
        "epic": "",
        "epic_title": "",
        "pr": "#412",
        "pr_url": "https://github.com/acme/amaryl/pull/412",
        "blocks": 0,
        "ci": "",
        "reversibility": "",
    }
    kinds = [row["kind"] for row in fields["evidence_items"]]
    assert kinds == ["pr", "image", "spend", "link", "text"]
    assert fields["evidence"] == issue["metadata"]["evidence"]


def test_context_strip_is_deterministic_and_ci_requires_pr() -> None:
    base = _issue(
        "Approve?",
        {"repo": "helios", "epic": "Helios launch", "reversible": False, "ci": "green"},
    )
    no_pr = decision_context(base)
    assert no_pr["repo"] == "helios"
    assert no_pr["epic"] == "Helios launch"
    assert no_pr["ci"] == ""  # no PR linked -> no CI summary
    assert no_pr["reversibility"] == "irreversible"
    assert no_pr["blocks"] == 0

    linked = {
        **base,
        "metadata": {**base["metadata"], "pr_number": 412, "ci": "red"},
        "_blocked_work": [
            {"id": "w1", "status": "in_progress", "metadata": {}},
            {"id": "w2", "status": "open", "metadata": {}},
            {"id": "w3", "status": "closed", "metadata": {}},
        ],
    }
    ctx = decision_context(linked)
    assert ctx["pr"] == "#412"
    assert ctx["ci"] == "failing"
    assert ctx["blocks"] == 2
    assert decision_context(linked) == ctx  # deterministic


def test_queue_items_carry_card_fields_for_demo_gate() -> None:
    from amaryl import rexapi

    queue = rexapi.queue_items(BoardConfig(demo=True))
    gate = {item["id"]: item for item in queue["items"] if item.get("needs_you")}["demo-g1"]
    assert gate["decision_context"]["repo"] == "helios"
    assert gate["decision_context"]["pr"] == "#412"
    assert gate["decision_context"]["ci"] == "passing"
    assert gate["decision_context"]["blocks"] == 1
    assert gate["ask_before"] and gate["ask_after"]
    assert {row["label"] for row in gate["option_details"]} == set(gate["options"])
    assert {row["kind"] for row in gate["evidence_items"]} == {"image", "mermaid", "pr", "spend"}
    assert "[decision]" not in gate["ask"]


def test_split_structured_block_absent_is_identity() -> None:
    assert split_structured_block("Just a question") == ("Just a question", [])
