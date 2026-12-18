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
        # PR B: receipt strip and diff-impact bar; absent means no chrome.
        "target_env": "",
        "spend_cap": None,
        "spend_used": None,
        "pr_additions": None,
        "pr_deletions": None,
        "pr_files": None,
        "key_hunk": "",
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


def test_image_evidence_role_tags_before_and_after_screenshots() -> None:
    issue = _issue(
        "Ship it?\n[decision]\n"
        "evidence: image before https://example.com/before.png | old form\n"
        "evidence: image after https://example.com/after.png\n"
        "evidence: image https://example.com/plain.png\n"
        "[/decision]",
    )
    rows = ask_fields(CFG, issue, [])["evidence_items"]
    assert [row.get("role") for row in rows] == ["before", "after", None]
    assert rows[0]["href"] == "https://example.com/before.png"
    assert rows[0]["caption"] == "old form"
    assert "role" not in rows[2]


def test_decision_context_receipt_and_diff_impact() -> None:
    issue = _issue(
        "Ship it?",
        {
            "pr": "#412",
            "ci": "green",
            "reversible": False,
            "target_env": "production",
            "spend_cap": 400,
            "spend_used": 120.5,
            "pr_additions": 84,
            "pr_deletions": 19,
            "pr_files": 6,
            "pr_key_hunk": "- old\n+ new",
        },
    )
    ctx = decision_context(issue)
    assert ctx["target_env"] == "production"
    assert (ctx["spend_cap"], ctx["spend_used"]) == (400.0, 120.5)
    assert (ctx["pr_additions"], ctx["pr_deletions"], ctx["pr_files"]) == (84, 19, 6)
    assert ctx["key_hunk"] == "- old\n+ new"
    assert ctx["reversibility"] == "irreversible"
    # Negative or junk numbers are ignored rather than rendered.
    junk = decision_context(_issue("x", {"pr_additions": -3, "pr_files": "many"}))
    assert (junk["pr_additions"], junk["pr_files"]) == (None, None)


def test_spend_cap_from_evidence_line_when_metadata_is_absent() -> None:
    issue = _issue("Ship it?\n[decision]\nevidence: spend cap $400, used $120 so far\n[/decision]")
    ctx = ask_fields(CFG, issue, [])["decision_context"]
    assert (ctx["spend_cap"], ctx["spend_used"]) == (400.0, 120.0)


def test_demo_fixtures_carry_one_ask_per_visual_block() -> None:
    """PR B demo fixtures: an ask for the screenshot compare, the receipt, the diagram+diff, the option cards."""
    from amaryl import rexapi

    queue = rexapi.queue_items(BoardConfig(demo=True))
    asks = {item["id"]: item for item in queue["items"] if item.get("needs_you")}
    assert {"demo-g1", "demo-g2", "demo-g3", "demo-g4"} <= set(asks)

    g1 = asks["demo-g1"]
    images = [row for row in g1["evidence_items"] if row["kind"] == "image"]
    assert [row.get("role") for row in images] == ["before", "after"]
    assert all(str(row["href"]).startswith("https://") for row in images)
    assert g1["decision_context"]["pr_additions"] == 84
    assert g1["decision_context"]["pr_deletions"] == 19
    assert g1["decision_context"]["pr_files"] == 6
    assert g1["decision_context"]["key_hunk"].startswith("@@")

    g2 = asks["demo-g2"]
    assert g2["red_zone"]
    assert g2["decision_context"]["target_env"] == "production"
    assert g2["decision_context"]["spend_cap"] == 400.0
    assert g2["decision_context"]["spend_used"] == 120.0
    assert g2["decision_context"]["reversibility"] == "irreversible"

    g3 = asks["demo-g3"]
    assert any(row["kind"] == "mermaid" and "flowchart" in row["text"] for row in g3["evidence_items"])
    assert g3["decision_context"]["pr"] == "#931"
    assert g3["decision_context"]["ci"] == "passing"
    assert g3["decision_context"]["pr_additions"] == 212
    assert g3["decision_context"]["key_hunk"]

    g4 = asks["demo-g4"]
    assert len(g4["options"]) == 3
    assert all(row["consequence"] and row["tags"] for row in g4["option_details"])
    assert g4["rec_index"] == 0


# --- Founder decision-card contract v1.1 metadata -----------------------------


def _v11_metadata(**overrides) -> dict:
    meta = {
        "feng_ask": (
            "Approve deleting the stale production index?\n"
            "[decision]\n"
            "before: 40 GB index\n"
            "after: 4 GB index\n"
            "option: Approve delete => Reclaims 36 GB | tags: recommended, destructive\n"
            "option: Keep index => No change | tags: safe\n"
            "evidence: pr PR #412\n"
            "[/decision]"
        ),
        "feng_rec": "Approve delete",
        "feng_options": "Approve delete|Keep index",
        "evidence": "PR #412 https://github.com/acme/amaryl/pull/412",
        "red_zone": "Production delete",
        "zone_class": "prod_delete",
        "feng_intents": '{"Approve delete": "stop", "Keep index": "defer"}',
        "subject": '{"pr": "#412", "head": "abc123def"}',
    }
    meta.update(overrides)
    return meta


def _v11_issue(metadata: dict | None = None) -> dict:
    """Fixture shape: v1.1 gate metadata uses feng_ask/feng_rec/feng_options only."""
    issue = _issue("Approve deleting the stale production index?", _v11_metadata(**(metadata or {})))
    issue["metadata"].pop("ask", None)
    return issue


def test_v11_card_metadata_parses_zone_subject_and_per_option_intents() -> None:
    fields = ask_fields(CFG, _v11_issue(), [])
    assert fields["zone_class"] == "prod_delete"
    assert fields["subject"] == {"pr": "#412", "head": "abc123def"}
    assert fields["option_intents"] == {"Approve delete": "stop", "Keep index": "defer"}
    assert fields["intents"] == fields["option_intents"]
    details = {row["label"]: row for row in fields["option_details"]}
    assert details["Approve delete"]["intent"] == "stop"
    assert details["Keep index"]["intent"] == "defer"
    assert details["Approve delete"]["consequence"] == "Reclaims 36 GB"
    assert fields["decision_context"]["pr"] == "#412"
    assert "[decision]" not in fields["ask"]


def test_v11_product_semantics_has_empty_red_zone_and_optional_fields() -> None:
    issue = _v11_issue({"zone_class": "product_semantics", "red_zone": "", "evidence": "none"})
    fields = ask_fields(CFG, issue, [])
    assert fields["zone_class"] == "product_semantics"
    assert fields["red_zone"] == ""
    assert fields["options"] == ["Approve delete", "Keep index"]


def test_legacy_only_card_still_parses_without_v11_fields() -> None:
    issue = _issue(
        "Approve the rollout?",
        {
            "ask": "Approve the rollout?",
            "rec": "Yes",
            "options": "Yes|No",
            "evidence": "https://example.com/run/1",
            "red_zone": "",
        },
    )
    fields = ask_fields(CFG, issue, [])
    assert fields["options"] == ["Yes", "No"]
    assert fields["zone_class"] == ""
    assert fields["subject"] == {"pr": "", "head": ""}
    assert fields["option_intents"] == {}
    assert all("intent" not in row for row in fields["option_details"])


def test_malformed_v11_json_is_ignored_without_breaking_the_card() -> None:
    issue = _v11_issue({
        "feng_intents": "{not-json",
        "subject": '["not", "an", "object"]',
        "zone_class": "unknown_zone",
    })
    fields = ask_fields(CFG, issue, [])
    assert fields["zone_class"] == ""
    assert fields["subject"] == {"pr": "", "head": ""}
    assert fields["option_intents"] == {}
    assert fields["options"] == ["Approve delete", "Keep index"]
    assert fields["rec_index"] == 0
    assert "[decision]" not in fields["ask"]

    bad_values = _v11_issue({
        "feng_intents": '{"Approve delete": 7, "Keep index": "launch"}',
        "subject": '{"pr": 412, "head": ["abc"]}',
    })
    values = ask_fields(CFG, bad_values, [])
    assert values["option_intents"] == {}
    assert values["subject"] == {"pr": "412", "head": ""}
