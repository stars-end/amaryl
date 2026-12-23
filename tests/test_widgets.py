"""Widget protocol v1 (strict ``amaryl-widget`` fenced JSON blocks).

Covers the parser, the published JSON Schema file, and the two assistant-message
boundaries that attach widgets (agy ACP and OpenCode)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from amaryl import widgets as W
from amaryl.agy_acp import AgySessionRecord
from amaryl.opencode_native import normalize_opencode_messages_payload

SCHEMA_PATH = Path(W.__file__).resolve().parent / "schemas" / "amaryl-widget-v1.schema.json"


def fence(obj: object) -> str:
    return "```amaryl-widget\n" + json.dumps(obj) + "\n```"


def choices(title: str = "Ship it?") -> dict:
    return {"kind": "choices", "title": title, "prompt": "Pick one",
            "options": [{"label": "Ship", "detail": "Fast"}, {"label": "Hold"}]}


VALID: dict[str, dict] = {
    "choices": choices(),
    "compare": {"kind": "compare", "title": "A vs B", "columns": [{"label": "Before"}, {"label": "After"}],
                "rows": [{"label": "Speed", "left": "1.2s", "right": "0.4s"}]},
    "table": {"kind": "table", "title": "Runs", "columns": [{"label": "Suite"}, {"label": "Time", "align": "right"}],
              "rows": [["unit", 12], ["e2e", 140.5], ["smoke", None]]},
    "diagram": {"kind": "diagram", "title": "Flow", "source": "graph LR\n  A[Ask] --> B[Answer]"},
    "gallery": {"kind": "gallery", "title": "Shots",
                "items": [{"src": "https://example.com/a.png", "caption": "Before"}, {"src": "https://example.com/b.png"}]},
    "kpi_strip": {
        "kind": "kpi_strip",
        "title": "Release pulse",
        "items": [
            {"label": "Deploy cost", "value": 1234.5, "unit": "usd", "delta": "-8.1% vs last", "tone": "live"},
            {"label": "Error rate", "value": 0.7, "unit": "percent", "delta": "+0.2 pt", "tone": "attn"},
            {"label": "Smoke runs", "value": 128, "unit": "count", "delta": "steady", "tone": "neutral", "detail": "last 24h"},
            {"label": "p95 latency", "value": 1500, "unit": "duration_ms", "delta": "+300 ms", "tone": "risk"},
            {"label": "Status", "value": "green", "delta": "all clear"},
        ],
    },
    "chart": {
        "kind": "chart",
        "title": "Release latency",
        "chart_type": "line",
        "unit": "duration_ms",
        "labels": ["Mon", "Tue", "Wed", "Thu"],
        "series": [
            {"name": "p50", "values": [1200, 1150, None, 1080], "tone": "accent"},
            {"name": "p95", "values": [2400, 2300, 2250, 2100], "tone": "live"},
        ],
        "reference_line": {"value": 2000, "label": "SLO"},
    },
    "diff": {
        "kind": "diff",
        "title": "Retry policy",
        "path": "src/retry.py",
        "language": "python",
        "mode": "unified",
        "hunks": [
            {
                "header": "@@ -1,3 +1,4 @@",
                "lines": [
                    {"op": "ctx", "text": "def retry(attempt):"},
                    {"op": "del", "text": "    return attempt"},
                    {"op": "add", "text": "    return min(attempt, 3)"},
                ],
            }
        ],
    },
    "checklist": {
        "kind": "checklist",
        "title": "Release steps",
        "items": [
            {"label": "Unit tests pass", "status": "done", "note": "412 passed in 3.1s"},
            {"label": "Integration suite queued", "status": "pending"},
            {"label": "Waiting on security sign-off", "status": "blocked", "note": "Owner review pending"},
            {"label": "Canary rollout", "status": "failed", "note": "Replica lag peaked at 4.2s"},
            {"label": "Docs refresh", "status": "skipped"},
        ],
    },
}


# --- valid examples of every kind ---

@pytest.mark.parametrize("kind", sorted(VALID))
def test_every_kind_parses(kind: str) -> None:
    text = "Here you go.\n\n" + fence(VALID[kind]) + "\n\nDone."
    res = W.extract_widgets(text)
    assert [w.widget["kind"] for w in res.widgets] == [kind]
    assert res.rejections == []
    assert res.widgets[0].widget == VALID[kind]


def test_multiple_widgets_keep_document_order() -> None:
    text = "\n".join(fence(VALID[k]) for k in ("table", "choices", "diagram"))
    res = W.extract_widgets(text)
    assert [w.widget["kind"] for w in res.widgets] == ["table", "choices", "diagram"]
    assert [w.index for w in res.widgets] == [0, 1, 2]


def test_plain_markdown_and_other_fences_are_untouched() -> None:
    text = "```python\nprint('amaryl-widget')\n```\n\n```amaryl-ui\n{}\n```\n\nno widgets here"
    res = W.extract_widgets(text)
    assert res.widgets == [] and res.rejections == []


def test_validate_widget_accepts_each_kind() -> None:
    for obj in VALID.values():
        assert W.validate_widget(obj) == obj


# --- rejections ---

def test_oversize_block_is_rejected_before_parsing() -> None:
    obj = choices()
    obj["prompt"] = "x" * (W.WIDGET_BLOCK_MAX_BYTES + 100)
    res = W.extract_widgets(fence(obj))
    assert res.widgets == []
    assert res.rejections[0].reason == "oversize"


def test_unknown_kind_is_rejected() -> None:
    res = W.extract_widgets(fence({"kind": "iframe", "src": "https://example.com"}))
    assert res.widgets == []
    assert res.rejections[0].reason == "unknown_kind"
    with pytest.raises(W.WidgetError, match="unknown kind"):
        W.validate_widget({"kind": "iframe"})


def test_missing_kind_is_rejected() -> None:
    with pytest.raises(W.WidgetError):
        W.validate_widget({"title": "no kind"})


@pytest.mark.parametrize("kind", sorted(VALID))
def test_extra_fields_are_rejected_for_every_kind(kind: str) -> None:
    obj = {**VALID[kind], "onclick": "alert(1)"}
    with pytest.raises(W.WidgetError, match="unexpected field"):
        W.validate_widget(obj)
    res = W.extract_widgets(fence(obj))
    assert res.widgets == []
    assert res.rejections[0].reason == "extra_field"


def test_nested_extra_field_is_rejected() -> None:
    obj = choices()
    obj["options"][0]["html"] = "<b>Ship</b>"
    with pytest.raises(W.WidgetError, match="unexpected field"):
        W.validate_widget(obj)


@pytest.mark.parametrize("payload", [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "<div onclick=\"go()\">hi</div>",
    "see <a href=\"javascript:alert(1)\">this</a>",
])
def test_raw_html_and_script_in_strings_are_rejected(payload: str) -> None:
    for kind in ("choices", "table", "compare"):
        obj = json.loads(json.dumps(VALID[kind]))
        if kind == "choices":
            obj["prompt"] = payload
        elif kind == "table":
            obj["rows"] = [[payload, 1]]
        else:
            obj["rows"][0]["left"] = payload
        with pytest.raises(W.WidgetError):
            W.validate_widget(obj)
    res = W.extract_widgets(fence({"kind": "choices", "prompt": payload,
                                   "options": [{"label": "a"}, {"label": "b"}]}))
    assert res.widgets == []
    assert res.rejections[0].reason in ("raw_html", "script")


def test_diagram_source_refuses_script_and_click_javascript() -> None:
    for source in ("<script>alert(1)</script>", "graph LR\n A-->B\nclick A \"javascript:alert(1)\"",
                   "graph LR\n A --> B\n click B href \"javascript:x\""):
        with pytest.raises(W.WidgetError):
            W.validate_widget({"kind": "diagram", "source": source})


@pytest.mark.parametrize("src", [
    "http://example.com/a.png", "data:image/svg+xml,<svg onload=alert(1)>", "//example.com/a.png",
    "javascript:alert(1)", "/local/a.png", "https:///a.png", "https://example.com/a b.png",
])
def test_gallery_refuses_non_https_and_malformed_sources(src: str) -> None:
    with pytest.raises(W.WidgetError):
        W.validate_widget({"kind": "gallery", "items": [{"src": src}]})


def test_gallery_refuses_userinfo_control_chars_and_invalid_ports() -> None:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    for src in ("https://example.com:443/a.png", "https://example.com:65535/a.png", "https://example.com/a@b/c.png"):
        obj = {"kind": "gallery", "items": [{"src": src}]}
        assert W.validate_widget(obj) == obj
        assert W.validate_against_schema(obj, schema) == [], src
    for src in (
        "https://user@example.com/a.png",
        "https://user:pass@example.com/a.png",
        "https://@example.com/a.png",
        "https://example.com/a\x00.png",
        "https://example.com/a\x1f.png",
        "https://example.com/a\x7f.png",
        "https://example.com:0/a.png",
        "https://example.com:65536/a.png",
        "https://example.com:99999/a.png",
        "https://example.com:abc/a.png",
    ):
        obj = {"kind": "gallery", "items": [{"src": src}]}
        assert W.validate_against_schema(obj, schema), src
        with pytest.raises(W.WidgetError):
            W.validate_widget(obj)


def test_invalid_json_is_rejected() -> None:
    for body in ("{not json", '{"kind":"choices",', '[]', '"text"', '{"kind":"choices","kind":"table"}',
                 '{"kind":"choices","prompt":NaN,"options":[{"label":"a"},{"label":"b"}]}'):
        res = W.extract_widgets("```amaryl-widget\n" + body + "\n```")
        assert res.widgets == [], body
        assert res.rejections[0].reason == "invalid_json"


def test_shape_rules_are_enforced() -> None:
    bad = [
        {"kind": "choices", "prompt": "p", "options": [{"label": "only one"}]},        # too few options
        {"kind": "compare", "columns": [{"label": "a"}], "rows": []},                  # needs two columns
        {"kind": "table", "columns": [{"label": "a"}, {"label": "b"}], "rows": [["x"]]},  # ragged row
        {"kind": "gallery", "items": []},                                             # empty
        {"kind": "diagram", "source": ""},                                            # empty
        {"kind": "choices", "prompt": "p", "options": [{"label": "a"}, {"label": "b"}], "multiple": "yes"},
    ]
    for obj in bad:
        with pytest.raises(W.WidgetError):
            W.validate_widget(obj)


def test_too_many_widgets_in_one_message() -> None:
    text = "\n".join(fence(choices(f"q{i}")) for i in range(W.WIDGETS_PER_MESSAGE_MAX + 2))
    res = W.extract_widgets(text)
    assert len(res.widgets) == W.WIDGETS_PER_MESSAGE_MAX
    assert len(res.rejections) == 2
    assert {r.reason for r in res.rejections} == {"too_many_widgets"}


def test_unclosed_fence_is_not_a_widget() -> None:
    res = W.extract_widgets("```amaryl-widget\n" + json.dumps(choices()) + "\n\nstill open")
    assert res.widgets == [] and res.rejections == []


def test_kpi_strip_accepts_each_unit_and_tone() -> None:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    for unit in W.KPI_UNITS:
        obj = {"kind": "kpi_strip", "title": "Units", "items": [{"label": "Metric", "value": 12, "unit": unit}]}
        assert W.validate_widget(obj) == obj
        assert W.validate_against_schema(obj, schema) == [], unit
    for tone in W.KPI_TONES:
        obj = {
            "kind": "kpi_strip",
            "items": [{"label": "Metric", "value": "ok", "delta": "steady", "tone": tone, "detail": "notes"}],
        }
        assert W.validate_widget(obj) == obj
        assert W.validate_against_schema(obj, schema) == [], tone


def test_kpi_strip_is_closed_at_every_depth() -> None:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    good = json.loads(json.dumps(VALID["kpi_strip"]))
    bad = [
        {**good, "onclick": "alert(1)"},
        {**good, "items": [{**good["items"][0], "html": "<b>x</b>"}]},
        {"kind": "kpi_strip", "items": []},
        {"kind": "kpi_strip", "items": [{"label": "x", "value": 1}] * 7},
        {"kind": "kpi_strip", "items": [{"label": "x"}]},
        {"kind": "kpi_strip", "items": [{"label": "x", "value": True}]},
        {"kind": "kpi_strip", "items": [{"label": "x", "value": None}]},
        {"kind": "kpi_strip", "items": [{"label": "x", "value": 1, "unit": "bytes"}]},
        {"kind": "kpi_strip", "items": [{"label": "x", "value": 1, "tone": "good"}]},
        {"kind": "kpi_strip", "title": "<script>alert(1)</script>", "items": [{"label": "x", "value": 1}]},
        {"kind": "kpi_strip", "items": [{"label": "<b>x</b>", "value": 1}]},
        {"kind": "kpi_strip", "items": [{"label": "x", "value": "see javascript:alert(1)"}]},
        {"kind": "kpi_strip", "items": [{"label": "x", "value": 1, "delta": "&amp;"}]},
        {"kind": "kpi_strip", "items": [{"label": "x", "value": 1, "detail": "<img src=x onerror=alert(1)>"}]},
    ]
    for obj in bad:
        assert W.validate_against_schema(obj, schema), obj
        with pytest.raises(W.WidgetError):
            W.validate_widget(obj)


def test_kpi_strip_rejects_non_finite_numbers() -> None:
    for value in (float("nan"), float("inf"), float("-inf")):
        obj = {"kind": "kpi_strip", "items": [{"label": "Metric", "value": value}]}
        with pytest.raises(W.WidgetError, match="finite number"):
            W.validate_widget(obj)


def test_kpi_strip_is_validated_through_extraction() -> None:
    text = "Numbers.\n\n" + fence(VALID["kpi_strip"]) + "\n\n"
    res = W.extract_widgets(text)
    assert [w.widget["kind"] for w in res.widgets] == ["kpi_strip"]
    assert res.rejections == []
    rejected = W.extract_widgets(fence({"kind": "kpi_strip", "items": [{"label": "x", "value": 1}] * 7}))
    assert rejected.widgets == []
    assert rejected.rejections[0].reason == "schema"


def test_chart_accepts_each_type_unit_and_tone() -> None:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    for chart_type in W.CHART_TYPES:
        obj = {
            "kind": "chart",
            "chart_type": chart_type,
            "labels": ["A", "B"],
            "series": [{"name": "Runs", "values": [1, 2]}],
        }
        assert W.validate_widget(obj) == obj
        assert W.validate_against_schema(obj, schema) == [], chart_type
    for unit in W.KPI_UNITS:
        obj = {
            "kind": "chart",
            "chart_type": "bar",
            "unit": unit,
            "labels": ["A", "B"],
            "series": [{"name": "Runs", "values": [1, None]}],
        }
        assert W.validate_widget(obj) == obj
        assert W.validate_against_schema(obj, schema) == [], unit
    for tone in W.CHART_TONES:
        obj = {
            "kind": "chart",
            "chart_type": "line",
            "labels": ["A", "B"],
            "series": [{"name": "Runs", "values": [1, None], "tone": tone}],
            "reference_line": {"value": 1.5, "label": "Target"},
        }
        assert W.validate_widget(obj) == obj
        assert W.validate_against_schema(obj, schema) == [], tone


def test_chart_is_closed_at_every_depth() -> None:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    good = json.loads(json.dumps(VALID["chart"]))
    bad = [
        {**good, "onclick": "alert(1)"},
        {**good, "series": [{**good["series"][0], "html": "<b>x</b>"}]},
        {**good, "reference_line": {**good["reference_line"], "dashed": True}},
        {"kind": "chart"},
        {**good, "chart_type": "pie"},
        {**good, "unit": "bytes"},
        {**good, "labels": "Mon"},
        {**good, "labels": ["only one"], "series": [{"name": "p50", "values": [1]}]},
        {**good, "labels": [f"d{i}" for i in range(25)], "series": [{"name": "p50", "values": list(range(25))}]},
        {**good, "labels": ["Mon", None, "Wed", "Thu"]},
        {**good, "series": []},
        {**good, "series": [{"name": f"s{i}", "values": [1, 2, 3, 4]} for i in range(5)]},
        {**good, "series": [{"name": "p50"}]},
        {**good, "series": [{"name": "p50", "values": [1, 2, 3, True]}]},
        {**good, "series": [{"name": "p50", "values": [1, 2, 3, "4"]}]},
        {**good, "series": [{"name": "p50", "values": [1, 2, 3, 4], "tone": "good"}]},
        {**good, "series": [{"name": "", "values": [1, 2, 3, 4]}]},
        {**good, "series": [{"name": "<b>x</b>", "values": [1, 2, 3, 4]}]},
        {**good, "title": "<script>alert(1)</script>"},
        {**good, "title": "&amp;"},
        {**good, "labels": ["Mon", "<b>Tue</b>", "Wed", "Thu"]},
        {**good, "labels": ["Mon", "see javascript:alert(1)", "Wed", "Thu"]},
        {**good, "labels": ["Mon", "&amp;", "Wed", "Thu"]},
        {**good, "reference_line": None},
        {**good, "reference_line": {"value": 1}},
        {**good, "reference_line": {"label": "SLO"}},
        {**good, "reference_line": {"value": True, "label": "SLO"}},
        {**good, "reference_line": {"value": "2000", "label": "SLO"}},
        {**good, "reference_line": {"value": 2000, "label": "<img src=x onerror=alert(1)>"}},
        {**good, "reference_line": {"value": 2000, "label": ""}},
    ]
    for obj in bad:
        assert W.validate_against_schema(obj, schema), obj
        with pytest.raises(W.WidgetError):
            W.validate_widget(obj)
    # Series/label length match is a cross-field rule JSON Schema cannot state.
    for obj in (
        {**good, "series": [{"name": "p50", "values": [1, 2, 3]}]},
        {**good, "series": [{"name": "p50", "values": [1, 2, 3, 4, 5]}]},
        {**good, "series": [{"name": "p50", "values": [1, 2, 3, 4]}, {"name": "p95", "values": [1, 2]}]},
    ):
        with pytest.raises(W.WidgetError):
            W.validate_widget(obj)


def test_chart_rejects_non_finite_numbers() -> None:
    for value in (float("nan"), float("inf"), float("-inf")):
        obj = {
            "kind": "chart",
            "chart_type": "line",
            "labels": ["A", "B"],
            "series": [{"name": "Runs", "values": [1, value]}],
        }
        with pytest.raises(W.WidgetError, match="finite number"):
            W.validate_widget(obj)
        with_ref = {
            "kind": "chart",
            "chart_type": "line",
            "labels": ["A", "B"],
            "series": [{"name": "Runs", "values": [1, 2]}],
            "reference_line": {"value": value, "label": "Target"},
        }
        with pytest.raises(W.WidgetError, match="finite number"):
            W.validate_widget(with_ref)


def test_chart_is_validated_through_extraction() -> None:
    text = "Trend.\n\n" + fence(VALID["chart"]) + "\n\n"
    res = W.extract_widgets(text)
    assert [w.widget["kind"] for w in res.widgets] == ["chart"]
    assert res.rejections == []
    rejected = W.extract_widgets(
        fence({
            "kind": "chart",
            "chart_type": "line",
            "labels": ["A", "B"],
            "series": [{"name": "Runs", "values": [1]}],
        })
    )
    assert rejected.widgets == []
    assert rejected.rejections[0].reason == "schema"


def test_diff_accepts_each_mode_op_and_language() -> None:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    for language in W.DIFF_LANGUAGES:
        obj = {
            "kind": "diff",
            "mode": "unified",
            "language": language,
            "hunks": [{"lines": [{"op": "ctx", "text": "unchanged"}]}],
        }
        assert W.validate_widget(obj) == obj
        assert W.validate_against_schema(obj, schema) == [], language
    for op in W.DIFF_OPS:
        obj = {"kind": "diff", "mode": "unified", "hunks": [{"lines": [{"op": op, "text": "line"}]}]}
        assert W.validate_widget(obj) == obj
        assert W.validate_against_schema(obj, schema) == [], op
    before_after = {
        "kind": "diff",
        "title": "Config",
        "path": "config/retry.json",
        "language": "json",
        "mode": "before_after",
        "before": '{"attempts": 1}',
        "after": '{"attempts": 3}',
    }
    assert W.validate_widget(before_after) == before_after
    assert W.validate_against_schema(before_after, schema) == []


def test_diff_is_closed_at_every_depth() -> None:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    good = json.loads(json.dumps(VALID["diff"]))
    before_after = {
        "kind": "diff",
        "mode": "before_after",
        "before": "old",
        "after": "new",
    }
    bad = [
        {**good, "onclick": "alert(1)"},
        {**good, "hunks": [{**good["hunks"][0], "extra": 1}]},
        {**good, "hunks": [{**good["hunks"][0], "lines": [{**good["hunks"][0]["lines"][0], "html": "<b>x</b>"}]}]},
        {**good, "mode": "side_by_side"},
        {"kind": "diff", "mode": "unified", "hunks": [{"lines": [{"op": "modify", "text": "x"}]}]},
        {"kind": "diff", "mode": "unified", "language": "rust", "hunks": [{"lines": [{"op": "ctx", "text": "x"}]}]},
        {"kind": "diff", "mode": "unified"},
        {"kind": "diff", "mode": "unified", "hunks": []},
        {"kind": "diff", "mode": "unified", "hunks": [{"lines": []}]},
        {
            "kind": "diff",
            "mode": "unified",
            "hunks": [{"lines": [{"op": "ctx", "text": "x"}]}] * 21,
        },
        {"kind": "diff", "mode": "unified", "hunks": [{"lines": [{"op": "ctx", "text": "x" * 401}]}]},
        {"kind": "diff", "mode": "unified", "hunks": [{"lines": [{"op": "ctx", "text": True}]}]},
        {"kind": "diff", "mode": "unified", "hunks": [{"lines": [{"op": "ctx", "text": 7}]}]},
        {"kind": "diff", "mode": "unified", "hunks": [{"lines": [{"op": "ctx", "text": None}]}]},
        {"kind": "diff", "mode": "before_after", "before": "old"},
        {"kind": "diff", "mode": "before_after", "after": "new"},
        {"kind": "diff", "mode": "before_after", "before": True, "after": "new"},
        {"kind": "diff", "mode": "before_after", "before": "old", "after": 1},
        {"kind": "diff", "mode": "before_after", "before": "", "after": "new"},
        {"kind": "diff", "mode": "before_after", "before": "   ", "after": "new"},
        {"kind": "diff", "mode": "before_after", "before": "x" * 4001, "after": "new"},
        {"kind": "diff", "mode": "before_after", "before": "old", "after": "new", "hunks": []},
        {**before_after, "hunks": [{"lines": [{"op": "ctx", "text": "x"}]}]},
        {**good, "before": "old"},
        {**good, "after": "new"},
        {**good, "title": "<script>alert(1)</script>"},
        {**good, "title": "&amp;"},
        {**good, "path": "<img src=x onerror=alert(1)>"},
        {**good, "path": "see javascript:alert(1)"},
        {**good, "hunks": [{**good["hunks"][0], "header": "<b>@@ -1 +1 @@"}]},
        {**good, "title": True},
        {**good, "path": 7},
    ]
    for obj in bad:
        assert W.validate_against_schema(obj, schema), obj
        with pytest.raises(W.WidgetError):
            W.validate_widget(obj)
    # Total lines across hunks (<= 200) is a cross-field rule JSON Schema cannot state.
    too_many = {
        "kind": "diff",
        "mode": "unified",
        "hunks": [
            {"lines": [{"op": "ctx", "text": "x"}] * 100},
            {"lines": [{"op": "ctx", "text": "y"}] * 101},
        ],
    }
    with pytest.raises(W.WidgetError):
        W.validate_widget(too_many)


def test_diff_line_text_and_before_after_allow_literal_markup() -> None:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    unified = {
        "kind": "diff",
        "mode": "unified",
        "hunks": [
            {
                "lines": [
                    {"op": "del", "text": "<script>alert(1)</script>"},
                    {"op": "add", "text": "<img src=x onerror=alert(1)>"},
                    {"op": "ctx", "text": "see javascript:alert(1) &amp;"},
                ]
            }
        ],
    }
    before_after = {
        "kind": "diff",
        "mode": "before_after",
        "before": "<b>before</b>",
        "after": "<script>alert(1)</script>",
    }
    for obj in (unified, before_after):
        assert W.validate_widget(obj) == obj
        assert W.validate_against_schema(obj, schema) == [], obj


def test_diff_is_validated_through_extraction() -> None:
    text = "Patch.\n\n" + fence(VALID["diff"]) + "\n\n"
    res = W.extract_widgets(text)
    assert [w.widget["kind"] for w in res.widgets] == ["diff"]
    assert res.rejections == []
    for obj in (
        {"kind": "diff", "mode": "unified", "hunks": [{"lines": [{"op": "add"}]}]},
        {"kind": "diff", "mode": "before_after", "before": "old"},
        {"kind": "diff", "mode": "unified", "title": "<b>bad</b>", "hunks": [{"lines": [{"op": "ctx", "text": "x"}]}]},
    ):
        rejected = W.extract_widgets(fence(obj))
        assert rejected.widgets == []
        assert rejected.rejections[0].reason in ("schema", "raw_html")


def test_checklist_accepts_each_status_and_bounds() -> None:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    for status in W.CHECKLIST_STATUSES:
        obj = {"kind": "checklist", "items": [{"label": "Step", "status": status}]}
        assert W.validate_widget(obj) == obj
        assert W.validate_against_schema(obj, schema) == [], status
    maxed = {
        "kind": "checklist",
        "title": "All the steps",
        "items": [
            {
                "label": "x" * W.MAX_CHECKLIST_LABEL_CHARS,
                "status": "done",
                "note": "y" * W.MAX_CHECKLIST_NOTE_CHARS,
            }
        ] * W.MAX_CHECKLIST_ITEMS,
    }
    assert W.validate_widget(maxed) == maxed
    assert W.validate_against_schema(maxed, schema) == []
    literal = {
        "kind": "checklist",
        "title": "a & b and 3 > 2",
        "items": [{"label": "check a + b", "status": "pending", "note": "1 + 2 and 3 > 2"}],
    }
    assert W.validate_widget(literal) == literal
    assert W.validate_against_schema(literal, schema) == []
    assert [w.widget["kind"] for w in W.extract_widgets(fence(VALID["checklist"])).widgets] == ["checklist"]


def test_checklist_is_closed_at_every_depth() -> None:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    good = json.loads(json.dumps(VALID["checklist"]))
    empty_items = {"kind": "checklist", "items": [{"label": "Step", "status": "done"}]}
    bad = [
        {**good, "onclick": "alert(1)"},
        {**good, "id": "widget-id-not-allowed"},
        {**good, "items": [{**good["items"][0], "extra": 1}]},
        {**good, "items": [{**good["items"][0], "detail": "old field", "meta": "old field"}]},
        {"kind": "checklist", "items": []},
        {"kind": "checklist", "items": [{"label": "Step", "status": "done"}] * 31},
        {"kind": "checklist"},
        {"kind": "checklist", "items": "not a list"},
        {"kind": "checklist", "items": ["not an object"]},
        {"kind": "checklist", "items": [{"label": "Step"}]},
        {"kind": "checklist", "items": [{"status": "done"}]},
        {"kind": "checklist", "items": [{"label": "Step", "status": "complete"}]},
        {"kind": "checklist", "items": [{"label": "Step", "status": "pass"}]},
        {"kind": "checklist", "items": [{"label": "Step", "status": True}]},
        {"kind": "checklist", "items": [{"label": "Step", "status": 7}]},
        {"kind": "checklist", "items": [{"label": "Step", "status": None}]},
        {"kind": "checklist", "items": [{"label": "", "status": "done"}]},
        {"kind": "checklist", "items": [{"label": "   ", "status": "done"}]},
        {"kind": "checklist", "items": [{"label": True, "status": "done"}]},
        {"kind": "checklist", "items": [{"label": 7, "status": "done"}]},
        {"kind": "checklist", "items": [{"label": "x" * (W.MAX_CHECKLIST_LABEL_CHARS + 1), "status": "done"}]},
        {"kind": "checklist", "items": [{"label": "Step", "status": "done", "note": ""}]},
        {"kind": "checklist", "items": [{"label": "Step", "status": "done", "note": "   "}]},
        {"kind": "checklist", "items": [{"label": "Step", "status": "done", "note": True}]},
        {"kind": "checklist", "items": [{"label": "Step", "status": "done", "note": 7}]},
        {"kind": "checklist", "items": [{"label": "Step", "status": "done", "note": "x" * (W.MAX_CHECKLIST_NOTE_CHARS + 1)}]},
        {"kind": "checklist", "title": "<script>alert(1)</script>", "items": [{"label": "Step", "status": "done"}]},
        {"kind": "checklist", "title": "&amp;", "items": [{"label": "Step", "status": "done"}]},
        {"kind": "checklist", "title": True, "items": [{"label": "Step", "status": "done"}]},
        {"kind": "checklist", "items": [{"label": "<img src=x onerror=alert(1)>", "status": "done"}]},
        {"kind": "checklist", "items": [{"label": "<script>alert(1)</script>", "status": "done"}]},
        {"kind": "checklist", "items": [{"label": "Step", "status": "done", "note": "see javascript:alert(1)"}]},
        {"kind": "checklist", "items": [{"label": "Step", "status": "done", "note": "<b>bold</b>"}]},
    ]
    for obj in bad:
        assert W.validate_against_schema(obj, schema), obj
        with pytest.raises(W.WidgetError):
            W.validate_widget(obj)
    for obj in (
        {"kind": "checklist", "items": [{"label": "Step", "status": "complete"}]},
        {"kind": "checklist", "items": [{"label": "<b>bad</b>", "status": "done"}]},
    ):
        rejected = W.extract_widgets(fence(obj))
        assert rejected.widgets == []
        assert rejected.rejections[0].reason in ("schema", "raw_html")


def test_fence_scan_matches_the_markdown_parser() -> None:
    # Indented openers and closes are fences; a longer backtick run is a different fence
    # (the client reads its language as "`amaryl-widget"), so it is never a widget.
    good = "  ```amaryl-widget\n" + json.dumps(choices()) + "\n   ```"
    assert [w.widget["kind"] for w in W.extract_widgets(good).widgets] == ["choices"]
    for text in ("````amaryl-widget\n{}\n````", "```amaryl-widget-extra\n{}\n```",
                 "text ```amaryl-widget\n{}\n```", "~~~amaryl-widget\n{}\n~~~"):
        assert W.extract_widgets(text) == W.ExtractResult(), text


# --- the published schema ---

def test_schema_file_is_versioned_and_matches_the_validator() -> None:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    assert schema["$id"].endswith("/amaryl-widget-v1.schema.json")
    assert schema["$schema"] == "https://json-schema.org/draft/2020-12/schema"
    # The discriminator sits on each branch; together they are exactly the v1 kinds.
    refs = [b["$ref"].rsplit("/", 1)[1] for b in schema["oneOf"]]
    kinds = sorted(schema["$defs"][name]["properties"]["kind"]["const"] for name in refs)
    assert kinds == sorted(VALID)
    for obj in VALID.values():
        assert W.validate_against_schema(obj, schema) == []


def test_schema_rejects_what_the_parser_rejects() -> None:
    """The published file is the producer contract: every rule it can state, it states.

    One rule JSON Schema cannot state: a table row must have exactly one cell per
    column (no cross-field count). The server validator enforces it regardless
    (test_shape_rules_are_enforced).
    """
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    bad = [{"kind": "iframe"}, {"kind": "choices", "prompt": "p", "options": [{"label": "a"}, {"label": "b"}], "x": 1},
           {"kind": "table", "columns": [{"label": "a"}], "rows": [["x", "y"]], "extra": 1},
           {"kind": "gallery", "items": [{"src": "http://example.com/a.png"}]},
           {"kind": "diagram", "source": "<script>alert(1)</script>"}]
    for obj in bad:
        assert W.validate_against_schema(obj, schema), obj


def test_boolean_cells_validate_against_schema_and_validator() -> None:
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    table = {"kind": "table", "columns": [{"label": "Flag"}, {"label": "Count"}], "rows": [["on", True], ["off", False]]}
    compare = {
        "kind": "compare",
        "columns": [{"label": "Before"}, {"label": "After"}],
        "rows": [{"label": "Enabled", "left": False, "right": True}],
    }
    for obj in (table, compare):
        assert W.validate_widget(obj) == obj
        assert W.validate_against_schema(obj, schema) == []


def test_examples_file_validates_against_the_schema() -> None:
    examples = json.loads(SCHEMA_PATH.with_name("amaryl-widget-v1.examples.json").read_text(encoding="utf-8"))
    assert sorted(examples) == sorted(VALID)
    for obj in examples.values():
        assert W.validate_widget(obj) == obj


# --- assistant message boundaries ---

def _msg(text: str) -> dict:
    return {"id": "m1", "role": "assistant", "text": text, "thoughts": "", "tools": [], "at": "2026-12-18T00:00:00Z"}


def test_agy_assistant_message_carries_widgets() -> None:
    rec = AgySessionRecord(target_name="demo-target", cwd="/repo")
    rec.messages.append(_msg(fence(VALID["choices"])))
    rec.messages.append({"id": "u1", "role": "user", "text": fence(VALID["choices"]), "at": ""})
    page = rec.get_messages_page()
    assert [w["widget"]["kind"] for w in page["messages"][0]["widgets"]] == ["choices"]
    assert "widgets" not in page["messages"][1]  # user text is never promoted
    snap = rec.to_snapshot()
    assert snap["messages"][0]["widgets"] == page["messages"][0]["widgets"]


def test_agy_invalid_widget_is_not_promoted() -> None:
    rec = AgySessionRecord(target_name="demo-target", cwd="/repo")
    rec.messages.append(_msg(fence({"kind": "script", "src": "x"}) + "\n" + fence(VALID["table"])))
    msg = rec.get_messages_page()["messages"][0]
    assert [w["widget"]["kind"] for w in msg["widgets"]] == ["table"]
    assert msg["widget_rejections"] == [{"index": 0, "reason": "unknown_kind"}]


def test_opencode_assistant_message_carries_widgets() -> None:
    text = fence(VALID["gallery"])
    payload = normalize_opencode_messages_payload(
        session_id="demo-session", server_key="local", raw_messages=[
            {"id": "u1", "type": "user", "text": text},
            {"id": "a1", "type": "assistant", "content": [{"type": "text", "text": "before"}, {"type": "text", "text": text}]},
        ],
    )
    assert payload["messages"][0]["role"] == "user" and "widgets" not in payload["messages"][0]
    assert [w["widget"]["kind"] for w in payload["messages"][1]["widgets"]] == ["gallery"]


# --- compaction must not mutate the stored message ---

def _sample_messages() -> list[dict]:
    long_thoughts = "t" * 20_000
    tool = {"id": "t1", "name": "read", "title": "Read file", "kind": "read", "status": "completed",
            "input": "x" * 9000, "output": "o" * 9000, "summary": "s", "diffs": []}
    return [
        {"id": "u1", "role": "user", "text": "hello", "tools": [], "at": "2026-12-18T00:00:00Z"},
        {"id": "a1", "role": "assistant", "text": "plain reply", "thoughts": long_thoughts, "tools": [tool], "at": ""},
        {"id": "a2", "role": "assistant", "text": fence(VALID["choices"]), "thoughts": long_thoughts, "tools": [tool], "at": ""},
    ]


def test_compact_message_never_mutates_its_input() -> None:
    import copy

    from amaryl.agy_acp import _compact_message

    for msg in _sample_messages():
        before = copy.deepcopy(msg)
        out = _compact_message(msg, keep_full_diffs=False)
        assert msg == before, msg["id"]
        assert out is not msg
        assert out["tools"] is not msg["tools"]
    assert [m["id"] for m in _sample_messages()] == ["u1", "a1", "a2"]


def test_compact_message_still_compacts_and_attaches_widgets() -> None:
    from amaryl.agy_acp import _compact_message

    msgs = _sample_messages()
    assert len(_compact_message(msgs[1], keep_full_diffs=False)["thoughts"]) < 20_000
    assert "widgets" in _compact_message(msgs[2], keep_full_diffs=False)
    assert _compact_message(msgs[1], keep_full_diffs=True)["thoughts"] == msgs[1]["thoughts"]


def test_attach_widgets_returns_a_new_dict_or_an_untouched_original() -> None:
    msg = {"role": "assistant", "text": fence(VALID["table"])}
    out = W.attach_widgets(msg)
    assert out is not msg and "widgets" not in msg
    plain = {"role": "user", "text": fence(VALID["table"])}
    assert W.attach_widgets(plain) is plain
