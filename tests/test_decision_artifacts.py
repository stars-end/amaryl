"""Decision Artifact v1: strict schema, fail-closed validation, layout fallback, live hydration."""

from __future__ import annotations

import copy
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from amaryl.config import BoardConfig
from amaryl.web.server import create_app

SCHEMA_PATH = Path(__file__).resolve().parent.parent / "amaryl" / "schemas" / "decision-artifact-v1.schema.json"
FIXTURE_PATH = Path(__file__).resolve().parent / "fixtures" / "decision-card-v1.2-full.json"


def _issue(artifacts, layout=None, *, issue_id="gate-1", demo_meta=None):
    meta = dict(demo_meta or {})
    meta["decision_artifacts"] = json.dumps(artifacts, separators=(",", ":"), sort_keys=True)
    if layout is not None:
        meta["decision_layout"] = json.dumps(layout, separators=(",", ":"), sort_keys=True)
    return {"id": issue_id, "title": "Approve the change?", "status": "open", "metadata": meta}


COMPARE_TWO = {
    "id": "cmp1",
    "kind": "compare",
    "title": "Before and after",
    "columns": [{"label": "Before"}, {"label": "After"}],
    "rows": [
        {"label": "Latency", "left": "210 ms", "right": "160 ms"},
        {"label": "Cap", "left": "60", "right": "120"},
    ],
    "highlight_diff": True,
}

VALID = {
    "table": {
        "id": "tbl1",
        "kind": "table",
        "title": "Runs",
        "columns": [{"label": "Suite"}, {"label": "Time", "align": "right"}],
        "rows": [["unit", 12], ["e2e", 140.5], ["smoke", None]],
        "sortable": True,
    },
    "compare": COMPARE_TWO,
    "diagram": {
        "id": "diag1",
        "kind": "diagram",
        "title": "Flow",
        "source": "flowchart LR\n  Ask --> Answer",
    },
    "gallery": {
        "id": "gal1",
        "kind": "gallery",
        "title": "Shots",
        "items": [
            {"src": "https://example.com/before.png", "caption": "Before", "role": "before"},
            {"src": "https://example.com/after.png", "caption": "After", "role": "after"},
        ],
        "compare_slider": True,
    },
    "live_pool": {"id": "pool1", "kind": "live_pool", "title": "Pool", "scope": "all"},
    "live_quota": {
        "id": "quota1",
        "kind": "live_quota",
        "title": "Quotas",
        "providers": ["claude", "openai"],
    },
    "live_evals": {
        "id": "evals1",
        "kind": "live_evals",
        "title": "Model quality",
        "window": "24h",
        "arms": ["provider-a/coder-flash-4"],
    },
    "live_shipping": {"id": "ship1", "kind": "live_shipping", "title": "Shipping", "repo": "helios"},
    "live_bead_tree": {"id": "tree1", "kind": "live_bead_tree", "title": "Work tree", "root_id": "demo-g1"},
    "param_picker": {
        "id": "pick1",
        "kind": "param_picker",
        "title": "Budget",
        "bind_options": ["Approve", "Hold"],
        "params": [
            {
                "key": "amount",
                "label": "Amount",
                "type": "int",
                "min": 0,
                "max": 500,
                "step": 10,
                "default": 180,
                "unit": "USD",
            },
            {"key": "dry_run", "label": "Dry run", "type": "bool", "default": True},
            {"key": "mode", "label": "Mode", "type": "enum", "choices": ["safe", "fast"], "default": "safe"},
        ],
        "derived": [
            {
                "key": "new_cap",
                "label": "New cap",
                "format": "usd",
                "warn_above": 400,
                "warn_below": 0,
                "expr": {"op": "add", "args": [{"ref": "amount"}, 10]},
            },
            {
                "key": "capped",
                "label": "Capped",
                "format": "number",
                "expr": {"op": "min", "args": [{"ref": "amount"}, 500]},
            },
        ],
    },
    "approval_matrix": {
        "id": "appr1",
        "kind": "approval_matrix",
        "title": "Approvals",
        "bind_options": ["Approve", "Hold"],
        "items": [
            {"key": "security", "label": "Security", "detail": "Reviewed the diff", "default": "approve"},
            {"key": "ops", "label": "Ops", "default": "hold"},
        ],
    },
    "kpi_strip": {
        "id": "kpi1",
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
        "id": "chart1",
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
        "id": "diff1",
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
        "id": "checklist1",
        "kind": "checklist",
        "title": "Release checks",
        "items": [
            {"label": "Unit tests pass", "status": "done", "note": "412 passed in 3.1s"},
            {"label": "Integration suite queued", "status": "pending"},
            {"label": "Waiting on security sign-off", "status": "blocked", "note": "Owner review pending"},
            {"label": "Canary rollout", "status": "failed", "note": "Replica lag peaked at 4.2s"},
            {"label": "Docs refresh", "status": "skipped"},
        ],
    },
}

# Card option metadata as the producer/Amaryl store it: pipe-delimited labels (or a
# list of strings / {label} objects when a fixture supplies structured options).
GROUP_C_META = {"options": "Approve|Hold"}


# --- schema vs validator agreement ------------------------------------------------


def test_schema_file_lists_every_artifact_kind() -> None:
    from amaryl import decision_artifacts as D

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    assert schema["$schema"] == "https://json-schema.org/draft/2020-12/schema"
    assert schema["$id"].endswith("/decision-artifact-v1.schema.json")
    refs = [b["$ref"].rsplit("/", 1)[1] for b in schema["oneOf"]]
    kinds = sorted(schema["$defs"][name]["properties"]["kind"]["const"] for name in refs)
    assert kinds == sorted(D.ARTIFACT_KINDS)
    assert sorted(VALID) == sorted(D.ARTIFACT_KINDS)
    for artifact in VALID.values():
        assert D.validate_artifact(artifact) == artifact
        assert D.validate_against_schema(artifact, schema) == []


@pytest.mark.parametrize("kind", sorted(VALID))
def test_every_kind_rejects_extra_fields_at_every_depth(kind: str) -> None:
    from amaryl import decision_artifacts as D

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    obj = copy.deepcopy(VALID[kind])
    obj["onclick"] = "alert(1)"
    with pytest.raises(D.DecisionArtifactError, match="unexpected field"):
        D.validate_artifact(obj)
    assert D.validate_against_schema(obj, schema), kind


def test_columns_accept_optional_typed_unit() -> None:
    from amaryl import decision_artifacts as D

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    table = {
        "id": "units-table",
        "kind": "table",
        "columns": [
            {"label": "Cost", "align": "right", "unit": "usd"},
            {"label": "Share", "unit": "percent"},
            {"label": "Runs", "unit": "count"},
            {"label": "Latency", "unit": "duration_ms"},
        ],
        "rows": [[12.5, 42, 1200, 1500], ["n/a", None, 0, 90000]],
    }
    compare = {
        "id": "units-compare",
        "kind": "compare",
        "columns": [{"label": "Before", "unit": "duration_ms"}, {"label": "After", "unit": "duration_ms"}],
        "rows": [
            {"label": "p95", "left": 1200, "right": 450},
            [2500, 800],
        ],
    }
    for artifact in (table, compare):
        assert D.validate_artifact(artifact) == artifact
        assert D.validate_against_schema(artifact, schema) == []

    # Unknown units and non-string units are refused by both the validator and the schema.
    for bad_unit in ("USD", "bytes", "", None, 3, ["usd"]):
        for artifact in (
            {
                "id": "bad-unit-table",
                "kind": "table",
                "columns": [{"label": "Cost", "unit": bad_unit}],
                "rows": [[1]],
            },
            {
                "id": "bad-unit-compare",
                "kind": "compare",
                "columns": [{"label": "Before", "unit": "count"}, {"label": "After", "unit": bad_unit}],
                "rows": [[1, 2]],
            },
        ):
            assert D.validate_against_schema(artifact, schema), bad_unit
            with pytest.raises(D.DecisionArtifactError):
                D.validate_artifact(artifact)


def test_kpi_strip_accepts_each_unit_and_tone() -> None:
    from amaryl import decision_artifacts as D

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    for unit in D.COLUMN_UNITS:
        artifact = {"id": "kpi1", "kind": "kpi_strip", "items": [{"label": "Metric", "value": 12, "unit": unit}]}
        assert D.validate_artifact(artifact) == artifact
        assert D.validate_against_schema(artifact, schema) == [], unit
    for tone in ("neutral", "live", "attn", "risk"):
        artifact = {
            "id": "kpi1",
            "kind": "kpi_strip",
            "items": [{"label": "Metric", "value": "ok", "delta": "steady", "tone": tone, "detail": "notes"}],
        }
        assert D.validate_artifact(artifact) == artifact
        assert D.validate_against_schema(artifact, schema) == [], tone


def test_kpi_strip_is_closed_and_rejects_bad_shapes_and_markup() -> None:
    from amaryl import decision_artifacts as D

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    good = copy.deepcopy(VALID["kpi_strip"])
    bad = [
        {key: val for key, val in good.items() if key != "id"},
        {**good, "onclick": "alert(1)"},
        {**good, "items": [{**good["items"][0], "html": "<b>x</b>"}]},
        {**good, "items": []},
        {**good, "items": [{"label": "x", "value": 1}] * 7},
        {**good, "items": [{"label": "x"}]},
        {**good, "items": [{"label": "x", "value": True}]},
        {**good, "items": [{"label": "x", "value": None}]},
        {**good, "items": [{"label": "x", "value": 1, "unit": "bytes"}]},
        {**good, "items": [{"label": "x", "value": 1, "tone": "good"}]},
        {**good, "title": "<script>alert(1)</script>"},
        {**good, "items": [{"label": "<b>x</b>", "value": 1}]},
        {**good, "items": [{"label": "x", "value": "see javascript:alert(1)"}]},
        {**good, "items": [{"label": "x", "value": 1, "delta": "&amp;"}]},
        {**good, "items": [{"label": "x", "value": 1, "detail": "<img src=x onerror=alert(1)>"}]},
    ]
    for obj in bad:
        assert D.validate_against_schema(obj, schema), obj
        with pytest.raises(D.DecisionArtifactError):
            D.validate_artifact(obj)


def test_kpi_strip_rejects_non_finite_numbers() -> None:
    from amaryl import decision_artifacts as D

    for value in (float("nan"), float("inf"), float("-inf")):
        artifact = {"id": "kpi1", "kind": "kpi_strip", "items": [{"label": "Metric", "value": value}]}
        with pytest.raises(D.DecisionArtifactError, match="finite number"):
            D.validate_artifact(artifact)


def test_chart_accepts_each_type_unit_and_tone() -> None:
    from amaryl import decision_artifacts as D
    from amaryl import widgets as W

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    for chart_type in W.CHART_TYPES:
        artifact = {
            "id": "chart1",
            "kind": "chart",
            "chart_type": chart_type,
            "labels": ["A", "B"],
            "series": [{"name": "Runs", "values": [1, 2]}],
        }
        assert D.validate_artifact(artifact) == artifact
        assert D.validate_against_schema(artifact, schema) == [], chart_type
    for unit in D.COLUMN_UNITS:
        artifact = {
            "id": "chart1",
            "kind": "chart",
            "chart_type": "bar",
            "unit": unit,
            "labels": ["A", "B"],
            "series": [{"name": "Runs", "values": [1, None]}],
        }
        assert D.validate_artifact(artifact) == artifact
        assert D.validate_against_schema(artifact, schema) == [], unit
    for tone in W.CHART_TONES:
        artifact = {
            "id": "chart1",
            "kind": "chart",
            "chart_type": "line",
            "labels": ["A", "B"],
            "series": [{"name": "Runs", "values": [1, None], "tone": tone}],
            "reference_line": {"value": 1.5, "label": "Target"},
        }
        assert D.validate_artifact(artifact) == artifact
        assert D.validate_against_schema(artifact, schema) == [], tone


def test_chart_is_closed_and_rejects_bad_shapes_and_markup() -> None:
    from amaryl import decision_artifacts as D

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    good = copy.deepcopy(VALID["chart"])
    bad = [
        {key: val for key, val in good.items() if key != "id"},
        {**good, "onclick": "alert(1)"},
        {**good, "series": [{**good["series"][0], "html": "<b>x</b>"}]},
        {**good, "reference_line": {**good["reference_line"], "dashed": True}},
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
        assert D.validate_against_schema(obj, schema), obj
        with pytest.raises(D.DecisionArtifactError):
            D.validate_artifact(obj)
    # Series/label length match is a cross-field rule JSON Schema cannot state.
    for obj in (
        {**good, "series": [{"name": "p50", "values": [1, 2, 3]}]},
        {**good, "series": [{"name": "p50", "values": [1, 2, 3, 4, 5]}]},
        {**good, "series": [{"name": "p50", "values": [1, 2, 3, 4]}, {"name": "p95", "values": [1, 2]}]},
    ):
        with pytest.raises(D.DecisionArtifactError):
            D.validate_artifact(obj)


def test_chart_rejects_non_finite_numbers() -> None:
    from amaryl import decision_artifacts as D

    for value in (float("nan"), float("inf"), float("-inf")):
        artifact = {
            "id": "chart1",
            "kind": "chart",
            "chart_type": "line",
            "labels": ["A", "B"],
            "series": [{"name": "Runs", "values": [1, value]}],
        }
        with pytest.raises(D.DecisionArtifactError, match="finite number"):
            D.validate_artifact(artifact)
        with_ref = {
            "id": "chart1",
            "kind": "chart",
            "chart_type": "line",
            "labels": ["A", "B"],
            "series": [{"name": "Runs", "values": [1, 2]}],
            "reference_line": {"value": value, "label": "Target"},
        }
        with pytest.raises(D.DecisionArtifactError, match="finite number"):
            D.validate_artifact(with_ref)


def test_diff_accepts_each_mode_op_and_language() -> None:
    from amaryl import decision_artifacts as D
    from amaryl import widgets as W

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    for language in W.DIFF_LANGUAGES:
        artifact = {
            "id": "diff1",
            "kind": "diff",
            "mode": "unified",
            "language": language,
            "hunks": [{"lines": [{"op": "ctx", "text": "unchanged"}]}],
        }
        assert D.validate_artifact(artifact) == artifact
        assert D.validate_against_schema(artifact, schema) == [], language
    for op in W.DIFF_OPS:
        artifact = {"id": "diff1", "kind": "diff", "mode": "unified", "hunks": [{"lines": [{"op": op, "text": "line"}]}]}
        assert D.validate_artifact(artifact) == artifact
        assert D.validate_against_schema(artifact, schema) == [], op
    before_after = {
        "id": "diff1",
        "kind": "diff",
        "path": "config/retry.json",
        "language": "json",
        "mode": "before_after",
        "before": '{"attempts": 1}',
        "after": '{"attempts": 3}',
    }
    assert D.validate_artifact(before_after) == before_after
    assert D.validate_against_schema(before_after, schema) == []


def test_diff_is_closed_and_rejects_bad_shapes_and_markup() -> None:
    from amaryl import decision_artifacts as D

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    good = copy.deepcopy(VALID["diff"])
    before_after = {
        "id": "diff2",
        "kind": "diff",
        "mode": "before_after",
        "before": "old",
        "after": "new",
    }
    bad = [
        {key: val for key, val in good.items() if key != "id"},
        {**good, "onclick": "alert(1)"},
        {**good, "hunks": [{**good["hunks"][0], "extra": 1}]},
        {**good, "hunks": [{**good["hunks"][0], "lines": [{**good["hunks"][0]["lines"][0], "html": "<b>x</b>"}]}]},
        {**good, "mode": "side_by_side"},
        {"id": "diff1", "kind": "diff", "mode": "unified", "hunks": [{"lines": [{"op": "modify", "text": "x"}]}]},
        {"id": "diff1", "kind": "diff", "mode": "unified", "language": "rust", "hunks": [{"lines": [{"op": "ctx", "text": "x"}]}]},
        {"id": "diff1", "kind": "diff", "mode": "unified"},
        {"id": "diff1", "kind": "diff", "mode": "unified", "hunks": []},
        {"id": "diff1", "kind": "diff", "mode": "unified", "hunks": [{"lines": []}]},
        {"id": "diff1", "kind": "diff", "mode": "unified", "hunks": [{"lines": [{"op": "ctx", "text": "x"}]}] * 21},
        {"id": "diff1", "kind": "diff", "mode": "unified", "hunks": [{"lines": [{"op": "ctx", "text": "x" * 401}]}]},
        {"id": "diff1", "kind": "diff", "mode": "unified", "hunks": [{"lines": [{"op": "ctx", "text": True}]}]},
        {"id": "diff1", "kind": "diff", "mode": "unified", "hunks": [{"lines": [{"op": "ctx", "text": 7}]}]},
        {"id": "diff1", "kind": "diff", "mode": "unified", "hunks": [{"lines": [{"op": "ctx", "text": None}]}]},
        {"id": "diff1", "kind": "diff", "mode": "before_after", "before": "old"},
        {"id": "diff1", "kind": "diff", "mode": "before_after", "after": "new"},
        {"id": "diff1", "kind": "diff", "mode": "before_after", "before": True, "after": "new"},
        {"id": "diff1", "kind": "diff", "mode": "before_after", "before": "old", "after": 1},
        {"id": "diff1", "kind": "diff", "mode": "before_after", "before": "", "after": "new"},
        {"id": "diff1", "kind": "diff", "mode": "before_after", "before": "   ", "after": "new"},
        {"id": "diff1", "kind": "diff", "mode": "before_after", "before": "x" * 4001, "after": "new"},
        {"id": "diff1", "kind": "diff", "mode": "before_after", "before": "old", "after": "new", "hunks": []},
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
        {**good, "id": "Bad-ID"},
    ]
    for obj in bad:
        assert D.validate_against_schema(obj, schema), obj
        with pytest.raises(D.DecisionArtifactError):
            D.validate_artifact(obj)
    too_many = {
        "id": "diff1",
        "kind": "diff",
        "mode": "unified",
        "hunks": [
            {"lines": [{"op": "ctx", "text": "x"}] * 100},
            {"lines": [{"op": "ctx", "text": "y"}] * 101},
        ],
    }
    with pytest.raises(D.DecisionArtifactError):
        D.validate_artifact(too_many)


def test_diff_line_text_and_before_after_allow_literal_markup() -> None:
    from amaryl import decision_artifacts as D

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    for artifact in (
        {
            "id": "diff1",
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
        },
        {
            "id": "diff2",
            "kind": "diff",
            "mode": "before_after",
            "before": "<b>before</b>",
            "after": "<script>alert(1)</script>",
        },
    ):
        assert D.validate_artifact(artifact) == artifact
        assert D.validate_against_schema(artifact, schema) == [], artifact


def test_diff_artifact_renders_in_decision_view() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False)
    artifacts = [copy.deepcopy(VALID["diff"])]
    view = D.build_decision_view(cfg, _issue(artifacts, _layout_one_row(["diff1"])), issue_id="gate-1")
    assert view is not None
    assert [a["kind"] for a in view["artifacts"]] == ["diff"]
    assert view["warnings"] == []


def test_checklist_accepts_each_status_and_bounds() -> None:
    from amaryl import decision_artifacts as D
    from amaryl import widgets as W

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    for status in W.CHECKLIST_STATUSES:
        artifact = {"id": "check1", "kind": "checklist", "items": [{"label": "Step", "status": status}]}
        assert D.validate_artifact(artifact) == artifact
        assert D.validate_against_schema(artifact, schema) == [], status
    maxed = {
        "id": "checkmax",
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
    assert D.validate_artifact(maxed) == maxed
    assert D.validate_against_schema(maxed, schema) == []
    literal = {
        "id": "checklit",
        "kind": "checklist",
        "title": "a & b and 3 > 2",
        "items": [{"label": "check a + b", "status": "pending", "note": "1 + 2 and 3 > 2"}],
    }
    assert D.validate_artifact(literal) == literal
    assert D.validate_against_schema(literal, schema) == []


def test_checklist_is_closed_and_rejects_bad_shapes_and_markup() -> None:
    from amaryl import decision_artifacts as D
    from amaryl import widgets as W

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    good = copy.deepcopy(VALID["checklist"])
    bad = [
        {key: val for key, val in good.items() if key != "id"},
        {**good, "id": "Bad-ID"},
        {**good, "onclick": "alert(1)"},
        {**good, "items": [{**good["items"][0], "extra": 1}]},
        {**good, "items": [{**good["items"][0], "detail": "old field", "meta": "old field"}]},
        {"id": "check1", "kind": "checklist", "items": []},
        {"id": "check1", "kind": "checklist", "items": [{"label": "Step", "status": "done"}] * 31},
        {"id": "check1", "kind": "checklist"},
        {"id": "check1", "kind": "checklist", "items": "not a list"},
        {"id": "check1", "kind": "checklist", "items": ["not an object"]},
        {"id": "check1", "kind": "checklist", "items": [{"label": "Step"}]},
        {"id": "check1", "kind": "checklist", "items": [{"status": "done"}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": "Step", "status": "complete"}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": "Step", "status": "pass"}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": "Step", "status": True}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": "Step", "status": 7}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": "Step", "status": None}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": "", "status": "done"}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": "   ", "status": "done"}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": True, "status": "done"}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": 7, "status": "done"}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": "x" * (W.MAX_CHECKLIST_LABEL_CHARS + 1), "status": "done"}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": "Step", "status": "done", "note": ""}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": "Step", "status": "done", "note": True}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": "Step", "status": "done", "note": 7}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": "Step", "status": "done", "note": "x" * (W.MAX_CHECKLIST_NOTE_CHARS + 1)}]},
        {**good, "title": "<script>alert(1)</script>"},
        {**good, "title": "&amp;"},
        {**good, "title": True},
        {"id": "check1", "kind": "checklist", "items": [{"label": "<img src=x onerror=alert(1)>", "status": "done"}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": "<script>alert(1)</script>", "status": "done"}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": "Step", "status": "done", "note": "see javascript:alert(1)"}]},
        {"id": "check1", "kind": "checklist", "items": [{"label": "Step", "status": "done", "note": "<b>bold</b>"}]},
    ]
    for obj in bad:
        assert D.validate_against_schema(obj, schema), obj
        with pytest.raises(D.DecisionArtifactError):
            D.validate_artifact(obj)


def test_checklist_artifact_renders_in_decision_view() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False)
    artifacts = [copy.deepcopy(VALID["checklist"])]
    view = D.build_decision_view(cfg, _issue(artifacts, _layout_one_row(["checklist1"])), issue_id="gate-1")
    assert view is not None
    assert [a["kind"] for a in view["artifacts"]] == ["checklist"]
    assert view["warnings"] == []


def test_boolean_cells_are_valid_in_table_and_compare() -> None:
    from amaryl import decision_artifacts as D

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    table = {
        "id": "bool-table",
        "kind": "table",
        "columns": [{"label": "Flag"}, {"label": "Count"}],
        "rows": [["on", True], ["off", False]],
    }
    compare = {
        "id": "bool-compare",
        "kind": "compare",
        "columns": [{"label": "Before"}, {"label": "After"}],
        "rows": [
            {"label": "Enabled", "left": False, "right": True},
            [True, False],
        ],
    }
    for artifact in (table, compare):
        assert D.validate_artifact(artifact) == artifact
        assert D.validate_against_schema(artifact, schema) == []


def test_live_provider_and_arm_filters_accept_empty_and_reject_over_eight() -> None:
    from amaryl import decision_artifacts as D

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    for kind, field in (("live_quota", "providers"), ("live_evals", "arms")):
        artifact = {"id": "x1", "kind": kind, field: []}
        assert D.validate_artifact(artifact) == artifact
        assert D.validate_against_schema(artifact, schema) == []
        too_many = copy.deepcopy(artifact)
        too_many[field] = [f"item-{i}" for i in range(9)]
        assert D.validate_against_schema(too_many, schema)
        with pytest.raises(D.DecisionArtifactError):
            D.validate_artifact(too_many)


def test_gallery_src_rejects_userinfo_control_chars_and_invalid_ports() -> None:
    from amaryl import decision_artifacts as D

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    for src in (
        "https://example.com:443/a.png",
        "https://example.com:65535/a.png",
        "https://example.com/a@b/c.png",
    ):
        artifact = {"id": "g1", "kind": "gallery", "items": [{"src": src}]}
        assert D.validate_artifact(artifact) == artifact
        assert D.validate_against_schema(artifact, schema) == []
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
        artifact = {"id": "g1", "kind": "gallery", "items": [{"src": src}]}
        assert D.validate_against_schema(artifact, schema), src
        with pytest.raises(D.DecisionArtifactError):
            D.validate_artifact(artifact)


def test_schema_rejects_what_the_validator_rejects() -> None:
    from amaryl import decision_artifacts as D

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    bad = [
        {"id": "x1", "kind": "iframe"},
        {"id": "Bad-ID", "kind": "diagram", "source": "flowchart LR\n A --> B"},
        {"id": "x" * 33, "kind": "diagram", "source": "flowchart LR\n A --> B"},
        {"id": "x1", "kind": "table", "columns": [{"label": "a"}], "rows": [["<script>alert(1)</script>"]]},
        {"id": "x1", "kind": "gallery", "items": [{"src": "http://example.com/a.png"}]},
        {"id": "x1", "kind": "gallery", "items": [{"src": "data:image/svg+xml,<svg onload=alert(1)>"}]},
        {"id": "x1", "kind": "diagram", "source": "click A \"javascript:alert(1)\""},
        {"id": "x1", "kind": "table", "columns": [{"label": "a", "x": 1}], "rows": [[1]]},
        {"id": "x1", "kind": "compare", "columns": [{"label": "only one"}], "rows": [["a"]]},
        {"id": "x1", "kind": "live_evals", "window": "30d"},
        {"id": "x1", "kind": "live_pool", "scope": "all", "extra": True},
        {"id": "x1", "kind": "live_quota", "providers": ["p"] * 9},
        {"id": "x1", "kind": "live_shipping", "repo": "<b>x</b>"},
        {"id": "x1", "kind": "live_bead_tree", "root_id": "../bad"},
    ]
    for obj in bad:
        assert D.validate_against_schema(obj, schema), obj
        with pytest.raises(D.DecisionArtifactError):
            D.validate_artifact(obj)


def test_validator_enforces_cross_field_rules_schema_cannot_state() -> None:
    from amaryl import decision_artifacts as D

    ragged_table = copy.deepcopy(VALID["table"])
    ragged_table["rows"] = [["x"]]
    with pytest.raises(D.DecisionArtifactError):
        D.validate_artifact(ragged_table)
    array_compare = copy.deepcopy(VALID["compare"])
    array_compare["columns"] = [{"label": "A"}, {"label": "B"}, {"label": "C"}]
    array_compare["rows"] = [["one", "two", "three"]]
    assert D.validate_artifact(array_compare) == array_compare
    bad_compare_len = copy.deepcopy(array_compare)
    bad_compare_len["rows"] = [["one", "two"]]
    with pytest.raises(D.DecisionArtifactError):
        D.validate_artifact(bad_compare_len)
    object_row_with_three = copy.deepcopy(VALID["compare"])
    object_row_with_three["columns"] = [{"label": "Plan"}, {"label": "Cap"}, {"label": "Risk"}]
    object_row_with_three["rows"] = [{"label": "Proposed", "left": "$380", "right": "medium"}]
    assert D.validate_artifact(object_row_with_three) == object_row_with_three
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    assert D.validate_against_schema(object_row_with_three, schema) == []
    missing_right = copy.deepcopy(VALID["compare"])
    missing_right["rows"] = [{"label": "Proposed", "left": "$380"}]
    with pytest.raises(D.DecisionArtifactError):
        D.validate_artifact(missing_right)
    bad_matrix = copy.deepcopy(VALID["approval_matrix"])
    bad_matrix["items"] = [{"key": "only", "label": "Only", "default": "approve"}]
    with pytest.raises(D.DecisionArtifactError):
        D.validate_artifact(bad_matrix)


# --- metadata parsing, layout validation and fallback ------------------------------


def _layout_one_row(ids, *, columns=1, ratio=None):
    row = {"type": "GridRow", "columns": columns, "children": [f"a{i}" for i in range(len(ids))]}
    if ratio:
        row["ratio"] = ratio
    elements = {
        "root": {"type": "Canvas", "children": ["row"]},
        "row": row,
    }
    for i, aid in enumerate(ids):
        elements[f"a{i}"] = {"type": "Artifact", "artifact_ref": aid, "children": []}
    return {"catalog_version": "decision-card-layout.v1", "root": "root", "elements": elements}


def test_valid_layout_is_preserved_and_inline_artifacts_are_not_hydrated() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False)
    artifacts = [copy.deepcopy(VALID["table"]), copy.deepcopy(VALID["diagram"])]
    layout = _layout_one_row(["tbl1", "diag1"], columns=2, ratio="2:1")
    view = D.build_decision_view(cfg, _issue(artifacts, layout), issue_id="gate-1")
    assert view is not None
    assert view["layout"] == layout
    assert [a["id"] for a in view["artifacts"]] == ["tbl1", "diag1"]
    assert view["resolved_live"] == {}
    assert view["warnings"] == []


def test_absent_metadata_key_returns_no_decision_view() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False)
    legacy = {"id": "g1", "metadata": {"ask": "Ship?", "rec": "Ship"}}
    assert D.build_decision_view(cfg, legacy, issue_id="g1") is None
    assert D.decision_artifact_summary(legacy) == {
        "artifact_count": 0,
        "has_live_artifacts": False,
        "has_interactive_binding": False,
    }


def test_metadata_absent_layout_uses_single_column_fallback_without_warning() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False)
    artifacts = [copy.deepcopy(VALID["table"]), copy.deepcopy(VALID["compare"])]
    view = D.build_decision_view(cfg, _issue(artifacts), issue_id="gate-1")
    assert view["warnings"] == []
    layout = view["layout"]
    assert layout["catalog_version"] == D.LAYOUT_CATALOG_VERSION
    root = layout["elements"][layout["root"]]
    assert root["type"] == "Canvas" and len(root["children"]) == 1
    row = layout["elements"][root["children"][0]]
    assert row["type"] == "GridRow" and row["columns"] == 1
    placed = [layout["elements"][n]["artifact_ref"] for n in row["children"]]
    assert placed == ["tbl1", "cmp1"]


def test_invalid_layout_falls_back_to_artifact_order_with_warning() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False)
    artifacts = [copy.deepcopy(VALID["table"]), copy.deepcopy(VALID["diagram"])]
    base = _layout_one_row(["tbl1", "diag1"], columns=2)
    bad_layouts = []
    # cycle
    cyc = copy.deepcopy(base)
    cyc["elements"]["a0"]["children"] = ["root"]
    bad_layouts.append(cyc)
    # orphan node
    orphan = copy.deepcopy(base)
    orphan["elements"]["ghost"] = {"type": "Artifact", "artifact_ref": "diag1", "children": []}
    bad_layouts.append(orphan)
    # unknown artifact_ref
    unknown = copy.deepcopy(base)
    unknown["elements"]["a1"]["artifact_ref"] = "missing-id"
    bad_layouts.append(unknown)
    # duplicate artifact_ref
    dup = copy.deepcopy(base)
    dup["elements"]["a1"]["artifact_ref"] = "tbl1"
    bad_layouts.append(dup)
    # too many nodes
    many = copy.deepcopy(base)
    for i in range(D.MAX_LAYOUT_NODES):
        many["elements"][f"extra{i}"] = {"type": "Canvas", "children": []}
    many["elements"]["root"]["children"].append("extra0")
    bad_layouts.append(many)
    # bad catalog / bad node / artifact children / bad ratio
    bad_cat = copy.deepcopy(base)
    bad_cat["catalog_version"] = "other"
    bad_layouts.append(bad_cat)
    bad_span = copy.deepcopy(base)
    bad_span["elements"]["a0"]["span"] = 3
    bad_layouts.append(bad_span)
    bad_ratio = copy.deepcopy(base)
    bad_ratio["elements"]["row"]["ratio"] = "3:1"
    bad_layouts.append(bad_ratio)
    art_children = copy.deepcopy(base)
    art_children["elements"]["a0"]["children"] = ["a1"]
    bad_layouts.append(art_children)
    bad_cols = copy.deepcopy(base)
    bad_cols["elements"]["row"]["columns"] = 3
    bad_layouts.append(bad_cols)
    # root must be named "root" and be a Canvas
    renamed_root = copy.deepcopy(base)
    renamed_root["elements"]["canvas"] = renamed_root["elements"].pop("root")
    renamed_root["root"] = "canvas"
    bad_layouts.append(renamed_root)
    non_canvas_root = copy.deepcopy(base)
    non_canvas_root["elements"]["root"] = {"type": "GridRow", "columns": 1, "children": ["row"]}
    bad_layouts.append(non_canvas_root)
    # duplicate children and multi-parent nodes (an artifact must never render twice)
    duplicate_child = copy.deepcopy(base)
    duplicate_child["elements"]["root"]["children"] = ["row", "row"]
    bad_layouts.append(duplicate_child)
    multi_parent = copy.deepcopy(base)
    multi_parent["elements"]["root"]["children"] = ["row", "a0"]
    bad_layouts.append(multi_parent)
    for idx, layout in enumerate(bad_layouts):
        view = D.build_decision_view(cfg, _issue(artifacts, layout), issue_id="gate-1")
        assert view["warnings"], idx
        row = view["layout"]["elements"]["row"]
        assert row["columns"] == 1, idx
        placed = [view["layout"]["elements"][n]["artifact_ref"] for n in row["children"]]
        assert placed == ["tbl1", "diag1"], idx


def test_oversize_layout_and_invalid_json_fail_closed_with_warning() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False)
    artifacts = [copy.deepcopy(VALID["table"])]
    meta = {
        "decision_artifacts": json.dumps(artifacts),
        "decision_layout": json.dumps(_layout_one_row(["tbl1"])) + " " * (D.MAX_LAYOUT_BYTES + 10),
    }
    view = D.build_decision_view(cfg, {"id": "g1", "metadata": meta}, issue_id="g1")
    assert view["warnings"]
    assert view["layout"]["elements"]["row"]["columns"] == 1
    meta["decision_layout"] = "{not json"
    view = D.build_decision_view(cfg, {"id": "g1", "metadata": meta}, issue_id="g1")
    assert view["warnings"]
    assert view["layout"]["elements"]["row"]["columns"] == 1


def test_invalid_artifacts_drop_individually_with_warnings_never_crash() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False)
    good = copy.deepcopy(VALID["table"])
    bad = copy.deepcopy(VALID["diagram"])
    bad["source"] = "<script>alert(1)</script>"
    dup = copy.deepcopy(good)
    raw = [
        good,
        bad,
        dup,
        *[
            {"id": f"t{i}", "kind": "table", "columns": [{"label": "A"}], "rows": [[i]]}
            for i in range(10)
        ],
    ]
    issue = {"id": "g1", "metadata": {"decision_artifacts": json.dumps(raw)}}
    view = D.build_decision_view(cfg, issue, issue_id="g1")
    assert view is not None
    assert [a["id"] for a in view["artifacts"]] == ["tbl1", "t0", "t1", "t2", "t3", "t4", "t5", "t6"]
    assert len(view["warnings"]) >= 4  # bad artifact, duplicate id, and dropped extras
    assert view["layout"]["elements"]["row"]["columns"] == 1
    assert [view["layout"]["elements"][n]["artifact_ref"] for n in view["layout"]["elements"]["row"]["children"]] == [
        a["id"] for a in view["artifacts"]
    ]


def test_malformed_and_oversize_artifact_metadata_fail_closed() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False)
    for raw in ("{not json", '"text"', json.dumps({"not": "a list"})):
        view = D.build_decision_view(cfg, {"id": "g1", "metadata": {"decision_artifacts": raw}}, issue_id="g1")
        assert view["artifacts"] == []
        assert view["layout"] is None
        assert view["resolved_live"] == {}
        assert view["warnings"]
    huge = json.dumps({"id": "x", "kind": "diagram", "source": "x" * (D.MAX_ARTIFACTS_BYTES + 10)})
    view = D.build_decision_view(cfg, {"id": "g1", "metadata": {"decision_artifacts": huge}}, issue_id="g1")
    assert view["artifacts"] == []
    assert view["warnings"]


def test_group_c_artifacts_validate_and_pass_through_without_hydration() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False)
    for kind, artifact_id in (("param_picker", "pick1"), ("approval_matrix", "appr1")):
        artifact = copy.deepcopy(VALID[kind])
        issue = _issue([artifact], _layout_one_row([artifact_id]), demo_meta=GROUP_C_META)
        view = D.build_decision_view(cfg, issue, issue_id="g1")
        assert view is not None
        assert view["warnings"] == []
        assert view["artifacts"] == [artifact]
        assert view["layout"]["elements"]["root"]["type"] == "Canvas"
        assert view["resolved_live"] == {}
        assert D.decision_artifact_summary(issue) == {
            "artifact_count": 1,
            "has_live_artifacts": False,
            "has_interactive_binding": True,
        }


@pytest.mark.parametrize(
    "meta",
    [
        {"options": "Approve|Hold"},
        {"options": " Approve | Hold "},
        {"feng_options": "Approve | Hold"},
        {"options": ["Approve", "Hold"]},
        {"options": [{"label": "Approve"}, {"label": "Hold"}]},
    ],
)
def test_group_c_bind_options_match_card_option_labels(meta) -> None:
    from amaryl import decision_artifacts as D

    artifact = copy.deepcopy(VALID["param_picker"])
    view = D.build_decision_view(
        BoardConfig(demo=False), _issue([artifact], demo_meta=meta), issue_id="g1"
    )
    assert view["warnings"] == []
    assert [a["id"] for a in view["artifacts"]] == ["pick1"]


def test_group_c_bind_options_accept_squashed_label_custom_key_and_reject_unknown() -> None:
    from amaryl import decision_artifacts as D

    artifact = copy.deepcopy(VALID["param_picker"])
    artifact["bind_options"] = ["Run once"]
    view = D.build_decision_view(
        BoardConfig(demo=False),
        _issue([artifact], demo_meta={"options": [{"label": "Run  once"}]}),
        issue_id="g1",
    )
    assert view["warnings"] == []
    assert [a["id"] for a in view["artifacts"]] == ["pick1"]

    cfg = BoardConfig(demo=False, options_meta_key="human_options")
    view = D.build_decision_view(
        cfg, _issue([artifact], demo_meta={"human_options": "Run once|Defer"}), issue_id="g1"
    )
    assert view["warnings"] == []
    assert [a["id"] for a in view["artifacts"]] == ["pick1"]

    bad = copy.deepcopy(VALID["param_picker"])
    bad["bind_options"] = ["Not an option"]
    view = D.build_decision_view(
        BoardConfig(demo=False), _issue([bad], demo_meta=GROUP_C_META), issue_id="g1"
    )
    assert view["artifacts"] == []
    assert len(view["warnings"]) == 1 and "bind_options" in view["warnings"][0]


def test_at_most_one_interactive_artifact_per_card() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False)
    picker = copy.deepcopy(VALID["param_picker"])
    matrix = copy.deepcopy(VALID["approval_matrix"])
    view = D.build_decision_view(cfg, _issue([picker, matrix], demo_meta=GROUP_C_META), issue_id="g1")
    assert [a["id"] for a in view["artifacts"]] == ["pick1"]
    assert len(view["warnings"]) == 1
    assert "at most 1 interactive" in view["warnings"][0]

    reversed_view = D.build_decision_view(
        cfg, _issue([matrix, picker], demo_meta=GROUP_C_META), issue_id="g1"
    )
    assert [a["id"] for a in reversed_view["artifacts"]] == ["appr1"]
    assert len(reversed_view["warnings"]) == 1
    assert "at most 1 interactive" in reversed_view["warnings"][0]

    second = copy.deepcopy(picker)
    second["id"] = "pick2"
    view3 = D.build_decision_view(cfg, _issue([picker, second], demo_meta=GROUP_C_META), issue_id="g1")
    assert [a["id"] for a in view3["artifacts"]] == ["pick1"]
    assert any("at most 1 interactive" in w for w in view3["warnings"])


def test_group_c_shapes_reject_invented_and_malformed_fields() -> None:
    from amaryl import decision_artifacts as D

    base = copy.deepcopy(VALID["param_picker"])
    matrix = copy.deepcopy(VALID["approval_matrix"])

    def picker(**over):
        obj = copy.deepcopy(base)
        obj.update(over)
        return obj

    def matrix_with(**over):
        obj = copy.deepcopy(matrix)
        obj.update(over)
        return obj

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    schema_bad = [
        picker(target="region"),
        {k: v for k, v in base.items() if k != "title"},
        picker(params=[{"name": "region", "label": "Region", "options": ["us-west"]}]),
        picker(params=[{"key": "p", "label": "P", "type": "int"}]),
        picker(derived=[{"key": "d", "label": "D", "format": "cad", "expr": 1}]),
        picker(derived=[{"key": "d", "label": "D", "format": "int", "expr": {"ref": "amount", "extra": 1}}]),
        picker(derived=[{"key": "d", "label": "D", "format": "int", "expr": {"op": "pow", "args": [1, 2]}}]),
        picker(derived=[{"key": "d", "label": "D", "format": "int", "expr": {"op": "round", "args": [1, 2]}}]),
        picker(derived=[{"key": "d", "label": "D", "format": "int", "expr": {"live_ref": "Bad.x"}}]),
        picker(derived=[{"key": "d", "label": "D", "format": "int", "expr": {"live_ref": "quota.bad field"}}]),
        picker(derived=[{"key": "d", "label": "D", "format": "int", "expr": {"live_ref": "quota." + "x" * 500}}]),
        picker(bind_options=[]),
        picker(bind_options="Approve"),
        matrix_with(columns=[{"label": "Security"}], rows=[["required"]], policy="x", required_approvals=1),
        {k: v for k, v in matrix.items() if k != "title"},
        matrix_with(items=[{"key": "only", "label": "Only", "default": "approve"}]),
        matrix_with(items=[{"key": "a", "label": "A", "default": "maybe"}, {"key": "b", "label": "B", "default": "hold"}]),
        matrix_with(
            items=[
                {"key": "a", "label": "A", "default": "approve", "extra": 1},
                {"key": "b", "label": "B", "default": "hold"},
            ]
        ),
    ]
    for obj in schema_bad:
        assert D.validate_against_schema(obj, schema), obj
        with pytest.raises(D.DecisionArtifactError):
            D.validate_artifact(obj)

    validator_only_bad = [
        picker(params=[{"key": "p", "label": "P", "type": "int", "min": 5, "max": 1, "default": 3}]),
        picker(params=[{"key": "p", "label": "P", "type": "int", "step": 0, "default": 3}]),
        picker(params=[{"key": "p", "label": "P", "type": "int", "min": 1.5, "default": 1}]),
        picker(params=[{"key": "p", "label": "P", "type": "int", "default": True}]),
        picker(params=[{"key": "p", "label": "P", "type": "number", "default": "x"}]),
        picker(params=[{"key": "p", "label": "P", "type": "bool", "default": 1}]),
        picker(params=[{"key": "p", "label": "P", "type": "enum", "default": "a"}]),
        picker(params=[{"key": "p", "label": "P", "type": "enum", "choices": ["a"], "default": "b"}]),
        picker(params=[]),
        picker(
            params=[{"key": f"p{i}", "label": "P", "type": "int", "default": 1} for i in range(7)]
        ),
        picker(
            params=[
                {"key": "p", "label": "P", "type": "int", "default": 1},
                {"key": "p", "label": "Q", "type": "int", "default": 2},
            ]
        ),
        picker(params=[{"key": "p", "label": "P", "type": "magic", "default": 1}]),
        picker(params=[{"key": "p", "label": "", "type": "int", "default": 1}]),
        picker(derived=[{"key": "d", "label": "D", "format": "int", "warn_above": "high", "expr": 1}]),
        picker(
            derived=[
                {"key": "d", "label": "D", "format": "int", "expr": 1},
                {"key": "d", "label": "E", "format": "int", "expr": 1},
            ]
        ),
        picker(derived=[{"key": f"d{i}", "label": "D", "format": "int", "expr": 1} for i in range(7)]),
        picker(derived=[{"key": "d", "label": "D", "format": "int"}]),
        matrix_with(items=[]),
        matrix_with(
            items=[{"key": f"k{i}", "label": "L", "default": "approve"} for i in range(17)]
        ),
        matrix_with(
            items=[
                {"key": "a", "label": "A", "default": "approve"},
                {"key": "a", "label": "B", "default": "hold"},
            ]
        ),
        matrix_with(
            items=[
                {"key": "a", "label": "A", "detail": "", "default": "approve"},
                {"key": "b", "label": "B", "default": "hold"},
            ]
        ),
    ]
    for obj in validator_only_bad:
        with pytest.raises(D.DecisionArtifactError):
            D.validate_artifact(obj)


def test_param_picker_live_ref_requires_live_artifact_in_same_card() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False)
    picker = copy.deepcopy(VALID["param_picker"])
    picker["derived"] = [
        {
            "key": "cap",
            "label": "Cap",
            "format": "number",
            "expr": {"live_ref": "quota.remaining"},
        }
    ]
    live = copy.deepcopy(VALID["live_quota"])
    live["id"] = "quota"
    view = D.build_decision_view(
        cfg, _issue([picker, live], demo_meta=GROUP_C_META), issue_id="g1"
    )
    assert view["warnings"] == []
    assert [a["id"] for a in view["artifacts"]] == ["pick1", "quota"]

    view = D.build_decision_view(cfg, _issue([picker], demo_meta=GROUP_C_META), issue_id="g1")
    assert [a["id"] for a in view["artifacts"]] == []
    assert view["warnings"]

    table = copy.deepcopy(VALID["table"])
    table["id"] = "quota"
    view = D.build_decision_view(
        cfg, _issue([picker, table], demo_meta=GROUP_C_META), issue_id="g1"
    )
    assert [a["id"] for a in view["artifacts"]] == ["quota"]
    assert any("live_ref" in w for w in view["warnings"])

    for bad_ref in ("quota", "quota.", "quota.bad field", 5):
        bad = copy.deepcopy(picker)
        bad["derived"][0]["expr"] = {"live_ref": bad_ref}
        view = D.build_decision_view(
            cfg, _issue([bad, live], demo_meta=GROUP_C_META), issue_id="g1"
        )
        assert [a["id"] for a in view["artifacts"]] == ["quota"], bad_ref
        assert view["warnings"], bad_ref


def test_param_picker_safe_expr_rules() -> None:
    from amaryl import decision_artifacts as D

    def expr_art(expr, params=None):
        return {
            "id": "pick",
            "kind": "param_picker",
            "title": "Pick",
            "params": params
            or [
                {"key": "p", "label": "P", "type": "int", "default": 1},
                {"key": "b", "label": "B", "type": "bool", "default": True},
            ],
            "derived": [{"key": "d", "label": "D", "format": "int", "expr": expr}],
        }

    for valid in (
        3,
        1.5,
        {"ref": "p"},
        {"ref": "b"},
        {"op": "round", "args": [1]},
        {"op": "ceil", "args": [{"ref": "p"}]},
        {"op": "floor", "args": [1]},
        {"op": "sub", "args": [1, 2]},
        {"op": "div", "args": [1, 2]},
        {"op": "add", "args": [1, 2]},
        {"op": "mul", "args": [1, 2]},
        {"op": "min", "args": [1, 2]},
        {"op": "max", "args": [1, 2, 3]},
    ):
        assert D.validate_artifact(expr_art(valid))["derived"][0]["expr"] == valid

    enum_params = [
        {"key": "mode", "label": "Mode", "type": "enum", "choices": ["safe", "fast"], "default": "safe"}
    ]
    bad_exprs = [
        {"ref": "missing"},
        {"ref": ""},
        {"ref": 1},
        {"op": "pow", "args": [1, 2]},
        {"op": "add", "args": []},
        {"op": "add", "args": 1},
        {"op": "add", "args": [1]},
        {"op": "sub", "args": [1]},
        {"op": "sub", "args": [1, 2, 3]},
        {"op": "div", "args": [1]},
        {"op": "round", "args": [1, 2]},
        {"op": "ceil", "args": []},
        {"ref": "p", "op": "add"},
        {"ref": "p", "extra": 1},
        {"op": "add", "args": [1, 2], "extra": 1},
        {"live_ref": "quota"},
        {"live_ref": "Bad.x"},
        {"live_ref": "quota." + "x" * 500},
        True,
        "1",
        None,
        [1],
    ]
    for bad in bad_exprs:
        with pytest.raises(D.DecisionArtifactError):
            D.validate_artifact(expr_art(bad))

    with pytest.raises(D.DecisionArtifactError, match="enum"):
        D.validate_artifact(expr_art({"ref": "mode"}, params=enum_params))

    def nested(depth: int):
        expr: object = 1
        for _ in range(depth - 1):
            expr = {"op": "add", "args": [expr, 1]}
        return expr

    assert D.validate_artifact(expr_art(nested(6)))
    with pytest.raises(D.DecisionArtifactError):
        D.validate_artifact(expr_art(nested(7)))
    assert D.validate_artifact(expr_art({"op": "add", "args": [1] * 31}))
    with pytest.raises(D.DecisionArtifactError):
        D.validate_artifact(expr_art({"op": "add", "args": [1] * 32}))

    # Context-aware checks: live_ref must name a live artifact in the same card.
    live_picker = expr_art({"live_ref": "quota.remaining"})
    D.validate_artifact(live_picker, live_ids={"quota"})
    with pytest.raises(D.DecisionArtifactError, match="live_ref"):
        D.validate_artifact(live_picker, live_ids={"other"})


def test_producer_full_v1_2_card_round_trips_with_zero_warnings() -> None:
    from amaryl import decision_artifacts as D

    card = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
    artifacts = card["artifacts"]
    layout = card["layout"]
    labels = [opt["label"] if isinstance(opt, dict) else opt for opt in card["options"]]
    cfg = BoardConfig(demo=True)
    for meta in (
        {
            "decision_artifacts": json.dumps(artifacts, separators=(",", ":"), sort_keys=True),
            "decision_layout": json.dumps(layout, separators=(",", ":"), sort_keys=True),
            "feng_options": " | ".join(labels),
        },
        {
            "decision_artifacts": json.dumps(artifacts, separators=(",", ":"), sort_keys=True),
            "decision_layout": json.dumps(layout, separators=(",", ":"), sort_keys=True),
            "options": card["options"],
        },
    ):
        view = D.build_decision_view(cfg, {"id": "v12", "metadata": meta}, issue_id="v12")
        assert view is not None
        assert view["warnings"] == []
        assert [a["id"] for a in view["artifacts"]] == [a["id"] for a in artifacts]
        assert view["layout"] == layout
        assert {a["kind"] for a in view["artifacts"]} >= {
            "table",
            "compare",
            "diagram",
            "gallery",
            "live_pool",
            "live_quota",
            "live_evals",
            "param_picker",
        }
        live_ids = {a["id"] for a in artifacts if a["kind"] in D.LIVE_KINDS}
        assert set(view["resolved_live"]) == live_ids

    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    live_ids = {a["id"] for a in artifacts if a["kind"] in D.LIVE_KINDS}
    option_labels = set(labels) | {" ".join(label.split()) for label in labels}
    for artifact in artifacts:
        assert D.validate_artifact(artifact, live_ids=live_ids, option_labels=option_labels) == artifact
        assert D.validate_against_schema(artifact, schema) == []


# --- live resolvers ----------------------------------------------------------------


def _view_issue(artifacts, layout=None, issue_id="gate-1"):
    return _issue(artifacts, layout or _layout_one_row([a["id"] for a in artifacts]), issue_id=issue_id)


def _worker_pool_state_file(tmp_path: Path, *, updated_at: str | None = None) -> Path:
    pool_file = tmp_path / "pool" / "hosts.json"
    pool_file.parent.mkdir(parents=True, exist_ok=True)
    stamp = updated_at or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    payload = {
        "version": 1,
        "backend": "colab",
        "auto_boot": True,
        "cu_floor": 100.0,
        "last_cu_balance": 842.5,
        "max_vms": 3,
        "max_workers_per_host": 4,
        "failover_order": ["colab", "local"],
        "updated_at": stamp,
        "hosts": {
            "worker-1": {
                "name": "worker-1",
                "slot": 1,
                "backend": "colab",
                "state": "ACTIVE",
                "healthy": True,
                "active_workers": 2,
                "max_workers": 4,
                "born_at": stamp,
                "url": "http://127.0.0.1:4101",
                "remote_worktree_root": "/root/private-worktrees",
                "tunnel_pid": 98765,
            },
            "worker-2": {
                "name": "worker-2",
                "slot": 2,
                "backend": "colab",
                "state": "STOPPED",
                "healthy": False,
                "active_workers": 0,
                "max_workers": 4,
                "stop_reason": "idle_timeout",
            },
        },
    }
    pool_file.write_text(json.dumps(payload), encoding="utf-8")
    return pool_file


def _local_workers_state(state_dir: Path) -> None:
    state_dir.mkdir(parents=True, exist_ok=True)
    (state_dir / "local-workers.json").write_text(
        json.dumps({
            "local-1": {
                "session_id": "local-1",
                "bead_id": "bd-local-1",
                "state": "done",
            }
        }),
        encoding="utf-8",
    )


def test_live_pool_hydrates_worker_pool_state_fields_and_scopes(tmp_path: Path) -> None:
    from amaryl import decision_artifacts as D

    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    pool_file = _worker_pool_state_file(tmp_path, updated_at=stamp)
    state_dir = tmp_path / "state"
    _local_workers_state(state_dir)
    cfg = BoardConfig(demo=False, state_dir=state_dir, web_worker_pool_state=pool_file)
    base_art = copy.deepcopy(VALID["live_pool"])

    all_res = D.resolve_live_artifact(cfg, base_art, issue_id="gate-1")
    assert all_res["status"] == "ok"
    assert all_res["as_of"] == stamp
    assert all_res["cu_balance"] == 842.5
    assert all_res["cu_floor"] == 100.0
    assert all_res["max_vms"] == 3
    assert all_res["max_workers_per_host"] == 4
    assert all_res["active_count"] == 1
    assert all_res["total_active_workers"] == 2
    assert [h["name"] for h in all_res["hosts"]] == ["worker-1", "worker-2"]
    for host in all_res["hosts"]:
        assert "url" not in host
        assert "remote_worktree_root" not in host
        assert "tunnel_pid" not in host
    assert all_res["host"]["memory"]["total_gb"] > 0
    assert any(w["backend"] == "local" and w["bead_id"] == "bd-local-1" for w in all_res["workers"])
    assert all_res["counts"]["total"] == len(all_res["workers"])

    colab_art = copy.deepcopy(base_art)
    colab_art["scope"] = "colab"
    colab = D.resolve_live_artifact(cfg, colab_art, issue_id="gate-1")
    assert colab["status"] == "ok"
    assert colab["as_of"] == stamp
    for key in (
        "cu_balance",
        "cu_floor",
        "max_vms",
        "max_workers_per_host",
        "active_count",
        "total_active_workers",
        "hosts",
    ):
        assert key in colab
    assert colab["cu_balance"] == 842.5
    assert colab["total_active_workers"] == 2
    assert colab["hosts"] and all(h["backend"] == "colab" for h in colab["hosts"])
    assert "host" not in colab
    assert "workers" not in colab or all(w["backend"] == "colab" for w in colab["workers"])

    local_art = copy.deepcopy(base_art)
    local_art["scope"] = "local"
    local = D.resolve_live_artifact(cfg, local_art, issue_id="gate-1")
    assert local["status"] == "ok"
    assert local["as_of"] == stamp
    assert local["workers"] and all(w["backend"] == "local" for w in local["workers"])
    assert local["host"]["memory"]["total_gb"] > 0
    assert "hosts" not in local
    assert "cu_balance" not in local

    missing_local_cfg = BoardConfig(
        demo=False,
        state_dir=state_dir,
        web_worker_pool_state=tmp_path / "no-pool" / "hosts.json",
    )
    missing_local = D.resolve_live_artifact(missing_local_cfg, local_art, issue_id="gate-1")
    assert missing_local["status"] == "unavailable" and missing_local["reason"]
    assert set(missing_local) == {"status", "reason"}


def test_live_pool_unavailable_when_pool_state_missing_unreadable_or_stale(tmp_path: Path) -> None:
    from amaryl import decision_artifacts as D

    state_dir = tmp_path / "state"
    _local_workers_state(state_dir)
    art = copy.deepcopy(VALID["live_pool"])

    missing_cfg = BoardConfig(
        demo=False,
        state_dir=state_dir,
        web_worker_pool_state=tmp_path / "pool" / "missing.json",
    )
    missing = D.resolve_live_artifact(missing_cfg, art, issue_id="gate-1")
    assert missing["status"] == "unavailable" and missing["reason"]

    bad_file = tmp_path / "pool-bad" / "hosts.json"
    bad_file.parent.mkdir(parents=True, exist_ok=True)
    bad_file.write_text("{not valid json", encoding="utf-8")
    unreadable_cfg = BoardConfig(demo=False, state_dir=state_dir, web_worker_pool_state=bad_file)
    unreadable = D.resolve_live_artifact(unreadable_cfg, art, issue_id="gate-1")
    assert unreadable["status"] == "unavailable" and unreadable["reason"]

    stale_stamp = (datetime.now(timezone.utc) - timedelta(hours=48)).strftime("%Y-%m-%dT%H:%M:%SZ")
    stale_file = _worker_pool_state_file(tmp_path / "stale", updated_at=stale_stamp)
    stale_cfg = BoardConfig(demo=False, state_dir=state_dir, web_worker_pool_state=stale_file)
    stale = D.resolve_live_artifact(stale_cfg, art, issue_id="gate-1")
    assert stale["status"] == "unavailable" and stale["reason"]

    for res in (missing, unreadable, stale):
        assert set(res) == {"status", "reason"}
        for key in (
            "cu_balance",
            "cu_floor",
            "max_vms",
            "max_workers_per_host",
            "active_count",
            "total_active_workers",
            "hosts",
        ):
            assert key not in res


def test_live_pool_demo_happy_and_scopes() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=True)
    issue = _issue([copy.deepcopy(VALID["live_pool"])])
    view = D.build_decision_view(cfg, issue, issue_id="gate-1")
    resolved = view["resolved_live"]["pool1"]
    assert resolved["status"] == "ok"
    assert resolved["as_of"]
    assert resolved["counts"]["total"] == len(resolved["workers"]) >= 2
    assert any(w["backend"] == "local" for w in resolved["workers"])
    assert any(w["backend"] == "colab" for w in resolved["workers"])
    assert resolved["host"]["memory"]["total_gb"] > 0

    local = copy.deepcopy(VALID["live_pool"])
    local["scope"] = "local"
    only_local = D.resolve_live_artifact(cfg, local, issue_id="gate-1")
    assert only_local["status"] == "ok"
    assert only_local["workers"] and all(w["backend"] == "local" for w in only_local["workers"])
    colab = copy.deepcopy(VALID["live_pool"])
    colab["scope"] = "colab"
    only_colab = D.resolve_live_artifact(cfg, colab, issue_id="gate-1")
    assert only_colab["status"] == "ok"
    assert only_colab["workers"] and all(w["backend"] == "colab" for w in only_colab["workers"])


def test_live_pool_unavailable_on_reader_failure_or_missing_snapshot() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False)
    art = copy.deepcopy(VALID["live_pool"])

    def boom():
        raise RuntimeError("no host reader")

    res = D.resolve_live_artifact(cfg, art, issue_id="gate-1", readers={"host_status": boom})
    assert res["status"] == "unavailable" and res["reason"]
    res = D.resolve_live_artifact(cfg, art, issue_id="gate-1", readers={"host_status": lambda: {"hostname": "x"}})
    assert res["status"] == "unavailable" and res["reason"]
    res = D.resolve_live_artifact(
        cfg,
        art,
        issue_id="gate-1",
        readers={
            "host_status": lambda: {"as_of": "2026-01-01T00:00:00Z", "hostname": "h", "memory": {}},
            "workers": boom,
        },
    )
    assert res["status"] == "unavailable" and res["reason"]


def test_live_pool_colab_scope_non_demo_never_calls_network() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False, workers_adapter="colab", workers_colab_endpoint_url="https://example.com/workers")
    art = copy.deepcopy(VALID["live_pool"])
    art["scope"] = "colab"
    res = D.resolve_live_artifact(cfg, art, issue_id="gate-1")
    assert res["status"] == "unavailable"
    assert res["reason"]


def test_live_quota_demo_happy_filter_and_unavailable() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=True)
    view = D.build_decision_view(cfg, _view_issue([copy.deepcopy(VALID["live_quota"])]), issue_id="gate-1")
    resolved = view["resolved_live"]["quota1"]
    assert resolved["status"] == "ok"
    assert resolved["as_of"]
    assert [p["id"] for p in resolved["providers"]] == ["claude", "openai"]
    assert all(p["windows"] for p in resolved["providers"])

    no_filter = copy.deepcopy(VALID["live_quota"])
    no_filter.pop("providers")
    all_rows = D.resolve_live_artifact(cfg, no_filter, issue_id="gate-1")
    assert all_rows["status"] == "ok"
    assert len(all_rows["providers"]) >= 2

    missing_provider = copy.deepcopy(VALID["live_quota"])
    missing_provider["providers"] = ["nonexistent"]
    res = D.resolve_live_artifact(cfg, missing_provider, issue_id="gate-1")
    assert res["status"] == "unavailable" and res["reason"]

    unavailable_snap = {"as_of": "2026-01-01T00:00:00Z", "gateway": {"available": False, "providers": []}}
    res = D.resolve_live_artifact(
        cfg,
        copy.deepcopy(VALID["live_quota"]),
        issue_id="gate-1",
        readers={"usage": lambda: unavailable_snap},
    )
    assert res["status"] == "unavailable" and res["reason"]

    def boom():
        raise RuntimeError("no usage reader")

    res = D.resolve_live_artifact(cfg, copy.deepcopy(VALID["live_quota"]), issue_id="gate-1", readers={"usage": boom})
    assert res["status"] == "unavailable" and res["reason"]


def test_live_quota_non_demo_without_gateway_is_unavailable() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False)
    res = D.resolve_live_artifact(cfg, copy.deepcopy(VALID["live_quota"]), issue_id="gate-1")
    assert res["status"] == "unavailable" and res["reason"]


def test_live_evals_demo_happy_arm_filter_and_unavailable() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=True)
    art = copy.deepcopy(VALID["live_evals"])
    art["window"] = "7d"
    art.pop("arms")
    view = D.build_decision_view(cfg, _view_issue([art]), issue_id="gate-1")
    resolved = view["resolved_live"]["evals1"]
    assert resolved["status"] == "ok"
    assert resolved["as_of"]
    assert resolved["window"] == "7d"
    assert resolved["summary"]["total_calls"] > 0
    assert resolved["arms"] and resolved["arms"][0]["model"]

    filtered = copy.deepcopy(VALID["live_evals"])
    filtered["arms"] = ["provider-b/glm-coder-5"]
    res = D.resolve_live_artifact(cfg, filtered, issue_id="gate-1")
    assert res["status"] == "ok"
    assert [a["model"] for a in res["arms"]] == ["provider-b/glm-coder-5"]

    missing = copy.deepcopy(VALID["live_evals"])
    missing["arms"] = ["unknown-arm"]
    res = D.resolve_live_artifact(cfg, missing, issue_id="gate-1")
    assert res["status"] == "unavailable" and res["reason"]

    empty_snapshot = {
        "window": "24h",
        "generated_at": "2026-01-01T00:00:00Z",
        "sources": {
            "ledger": {"configured": False, "row_count": 0, "total_rows": 0},
            "routing": {"configured": False, "files_scanned": 0},
            "summary": {"configured": False, "used": False},
        },
        "summary": {"total_calls": 0},
        "workers": [],
    }
    res = D.resolve_live_artifact(
        cfg,
        copy.deepcopy(VALID["live_evals"]),
        issue_id="gate-1",
        readers={"evals": lambda window: empty_snapshot},
    )
    assert res["status"] == "unavailable" and res["reason"]

    fill = {"window": "24h", "generated_at": "2026-01-01T00:00:00Z", "sources": {"routing": {"files_scanned": 2}},
            "summary": {"total_calls": 5, "total_errors": 1}, "workers": [{"model": "provider-a/coder-flash-4", "beads": 3, "merged": 2, "first_pass_pct": 66.7}]}
    res = D.resolve_live_artifact(
        cfg,
        copy.deepcopy(VALID["live_evals"]),
        issue_id="gate-1",
        readers={"evals": lambda window: fill},
    )
    assert res["status"] == "ok"
    assert res["summary"]["total_calls"] == 5
    assert "median_ttft_ms" not in res["summary"]  # never fabricated zeros


def test_live_shipping_demo_happy_and_unavailable() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=True)
    view = D.build_decision_view(cfg, _view_issue([copy.deepcopy(VALID["live_shipping"])]), issue_id="gate-1")
    resolved = view["resolved_live"]["ship1"]
    assert resolved["status"] == "ok"
    assert resolved["as_of"]
    assert resolved["shipping_status"] == "red"
    assert "waterfall" in resolved["primitives"]
    assert resolved["repo"] == "helios"

    class MissingReader:
        def snapshot(self, window):
            return {"available": False, "reason": "missing", "window": window, "snapshot": None}

    res = D.resolve_live_artifact(
        cfg,
        copy.deepcopy(VALID["live_shipping"]),
        issue_id="gate-1",
        readers={"shipping": MissingReader()},
    )
    assert res["status"] == "unavailable"
    assert res["reason"] == "missing"

    class NoStampReader:
        def snapshot(self, window):
            return {"available": True, "reason": None, "window": window, "snapshot": {"status": "ok"}}

    res = D.resolve_live_artifact(
        cfg,
        copy.deepcopy(VALID["live_shipping"]),
        issue_id="gate-1",
        readers={"shipping": NoStampReader()},
    )
    assert res["status"] == "unavailable" and res["reason"]


def test_live_shipping_non_demo_missing_file_is_unavailable(tmp_path) -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False)
    cfg.shipping_speed_dir = tmp_path / "missing-shipping"
    res = D.resolve_live_artifact(cfg, copy.deepcopy(VALID["live_shipping"]), issue_id="gate-1")
    assert res["status"] == "unavailable" and res["reason"]


def test_live_bead_tree_demo_happy_and_unavailable() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=True)
    art = copy.deepcopy(VALID["live_bead_tree"])
    art["root_id"] = "demo-g1"
    res = D.resolve_live_artifact(cfg, art, issue_id="demo-g1")
    assert res["status"] == "ok"
    assert res["as_of"]
    ids = [n["id"] for n in res["nodes"]]
    assert res["root_id"] == "demo-g1"
    assert ids[0] == "demo-g1"
    assert "demo-101" in ids and "demo-100" in ids
    assert next(n for n in res["nodes"] if n["id"] == "demo-101")["parent"] == "demo-g1"
    assert next(n for n in res["nodes"] if n["id"] == "demo-100")["parent"] == "demo-101"

    missing = copy.deepcopy(VALID["live_bead_tree"])
    missing["root_id"] = "does-not-exist"
    res = D.resolve_live_artifact(cfg, missing, issue_id="demo-g1")
    assert res["status"] == "unavailable" and res["reason"]

    def boom(root_id):
        raise RuntimeError("bd failed")

    res = D.resolve_live_artifact(
        cfg,
        copy.deepcopy(VALID["live_bead_tree"]),
        issue_id="demo-g1",
        readers={"bead_tree": boom},
    )
    assert res["status"] == "unavailable" and res["reason"]


def test_build_decision_view_hydrates_every_live_artifact_and_marks_failures() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=True)
    arts = [
        copy.deepcopy(VALID["compare"]),
        copy.deepcopy(VALID["live_evals"]),
        copy.deepcopy(VALID["live_pool"]),
        copy.deepcopy(VALID["live_quota"]),
        copy.deepcopy(VALID["live_shipping"]),
        copy.deepcopy(VALID["live_bead_tree"]),
    ]
    evals_snap = {
        "window": "24h",
        "generated_at": "2026-01-01T00:00:00Z",
        "demo": True,
        "summary": {"total_calls": 4},
        "workers": [{"model": "provider-a/coder-flash-4", "beads": 2, "merged": 2, "first_pass_pct": 100.0}],
    }

    def boom():
        raise RuntimeError("gone")

    view = D.build_decision_view(
        cfg,
        _view_issue(arts),
        issue_id="demo-g1",
        readers={"evals": lambda window: evals_snap, "usage": boom},
    )
    rl = view["resolved_live"]
    assert set(rl) == {"evals1", "pool1", "quota1", "ship1", "tree1"}
    assert rl["evals1"]["status"] == "ok" and rl["evals1"]["as_of"] == "2026-01-01T00:00:00Z"
    assert rl["quota1"]["status"] == "unavailable" and rl["quota1"]["reason"]
    for entry in rl.values():
        if entry["status"] == "ok":
            assert entry["as_of"]
        else:
            assert entry["status"] == "unavailable" and entry["reason"]
    assert "cmp1" not in rl


def test_resolve_live_artifact_never_raises_on_unknown_or_broken_reader() -> None:
    from amaryl import decision_artifacts as D

    cfg = BoardConfig(demo=False)
    assert D.resolve_live_artifact(cfg, {"id": "x", "kind": "live_pool"}, readers={"host_status": 42})["status"] == "unavailable"
    assert D.resolve_live_artifact(cfg, {"id": "x", "kind": "nope"})["status"] == "unavailable"


# --- queue stays lightweight -------------------------------------------------------


def test_queue_items_carry_only_lightweight_artifact_flags(monkeypatch) -> None:
    from amaryl import decision_artifacts as D
    from amaryl import rexapi

    def must_not_hydrate(*args, **kwargs):
        raise AssertionError("queue hydration must not run")

    monkeypatch.setattr(D, "resolve_live_artifact", must_not_hydrate)
    monkeypatch.setattr(D, "build_decision_view", must_not_hydrate)
    queue = rexapi.queue_items(BoardConfig(demo=True))
    needs = [i for i in queue["items"] if i.get("needs_you")]
    for row in needs:
        assert "artifact_count" in row and "has_live_artifacts" in row and "has_interactive_binding" in row
        assert "decision_view" not in row and "resolved_live" not in row
    by_id = {row["id"]: row for row in needs}
    g1 = by_id["demo-g1"]
    assert g1["artifact_count"] == 4
    assert g1["has_live_artifacts"] is True
    assert g1["has_interactive_binding"] is False
    g4 = by_id["demo-g4"]
    assert g4["artifact_count"] == 0
    assert g4["has_live_artifacts"] is False
    assert g4["has_interactive_binding"] is False
    assert "decision_view" not in json.dumps(queue)


def test_summary_flags_interactive_and_live_kinds() -> None:
    from amaryl import decision_artifacts as D

    meta_issue = _issue(
        [copy.deepcopy(VALID["param_picker"]), copy.deepcopy(VALID["live_pool"])],
        demo_meta=GROUP_C_META,
    )
    assert D.decision_artifact_summary(meta_issue) == {
        "artifact_count": 2,
        "has_live_artifacts": True,
        "has_interactive_binding": True,
    }


# --- demo data + detail endpoint ---------------------------------------------------


def _demo_client(tmp_path: Path) -> TestClient:
    cfg = BoardConfig(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    return TestClient(app)


def test_demo_detail_returns_validated_hydrated_decision_views(tmp_path: Path) -> None:
    client = _demo_client(tmp_path)

    g1 = client.get("/api/detail/demo-g1").json()
    assert "decision_view" in g1
    view = g1["decision_view"]
    assert [a["kind"] for a in view["artifacts"]] == ["compare", "live_evals", "gallery", "diagram"]
    assert view["warnings"] == []
    layout = view["layout"]
    assert layout["catalog_version"] == "decision-card-layout.v1"
    grid_rows = [n for n in layout["elements"].values() if n.get("type") == "GridRow" and n.get("columns") == 2]
    assert grid_rows, "demo-g1 shows a GridRow(compare + live_evals)"
    placed = {layout["elements"][n]["artifact_ref"] for n in grid_rows[0]["children"]}
    assert placed == {"tier-compare", "evals-24h"}
    evals = view["resolved_live"]["evals-24h"]
    assert evals["status"] == "ok" and evals["as_of"] and evals["summary"]["total_calls"] > 0
    assert evals["window"] == "24h"

    g2 = client.get("/api/detail/demo-g2").json()["decision_view"]
    assert [a["kind"] for a in g2["artifacts"]] == ["live_quota", "live_shipping"]
    assert g2["resolved_live"]["quota-gateway"]["status"] == "ok"
    assert g2["resolved_live"]["quota-gateway"]["as_of"]
    assert g2["resolved_live"]["shipping-24h"]["status"] == "ok"
    assert g2["resolved_live"]["shipping-24h"]["as_of"]

    g3 = client.get("/api/detail/demo-g3").json()["decision_view"]
    assert {"live_pool", "live_bead_tree", "table"} <= {a["kind"] for a in g3["artifacts"]}
    assert g3["resolved_live"]["pool-status"]["status"] == "ok"
    assert g3["resolved_live"]["pool-status"]["as_of"]
    tree = g3["resolved_live"]["tree-atlas"]
    assert tree["status"] == "ok" and tree["as_of"]
    assert "demo-101" in [n["id"] for n in tree["nodes"]]

    # Legacy card without the metadata keys stays unchanged: no decision_view key.
    g4 = client.get("/api/detail/demo-g4").json()
    assert "decision_view" not in g4


def test_demo_queue_stays_lightweight_with_artifact_flags(tmp_path: Path) -> None:
    client = _demo_client(tmp_path)
    queue = client.get("/api/queue").json()
    assert "resolved_live" not in json.dumps(queue)
    g1 = next(i for i in queue["items"] if i["id"] == "demo-g1")
    assert g1["artifact_count"] == 4
    assert g1["has_live_artifacts"] is True
    assert g1["has_interactive_binding"] is False
    assert "decision_view" not in g1
    g4 = next(i for i in queue["items"] if i["id"] == "demo-g4")
    assert g4["artifact_count"] == 0


def test_detail_endpoint_survives_invalid_artifact_metadata(tmp_path: Path, monkeypatch) -> None:
    import amaryl.web.server as server_mod
    from amaryl import backend as backend_mod

    cfg = BoardConfig(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    monkeypatch.setattr(
        server_mod,
        "fetch_detail",
        lambda c, iid: {
            "issue": {
                "id": iid,
                "title": "Broken metadata?",
                "status": "open",
                "metadata": {
                    "decision_artifacts": json.dumps(
                        [
                            {"id": "bad1", "kind": "diagram", "source": "<script>alert(1)</script>"},
                            copy.deepcopy(VALID["table"]),
                        ]
                    ),
                    "decision_layout": "{not json",
                },
            },
            "comments": [],
            "peer_reviews": [],
            "blocked_by": [],
            "blocks": [],
        },
    )
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)
    res = client.get("/api/detail/demo-g1")
    assert res.status_code == 200
    view = res.json()["decision_view"]
    assert [a["id"] for a in view["artifacts"]] == ["tbl1"]
    assert len(view["warnings"]) >= 2
    assert view["layout"]["elements"]["row"]["columns"] == 1
    assert isinstance(backend_mod.fetch_detail, object)
