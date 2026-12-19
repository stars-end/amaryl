"""Decision Artifact v1: strict schema, fail-closed validation, layout fallback, live hydration."""

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from amaryl.config import BoardConfig
from amaryl.web.server import create_app

SCHEMA_PATH = Path(__file__).resolve().parent.parent / "amaryl" / "schemas" / "decision-artifact-v1.schema.json"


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
        "title": "Region",
        "params": [{"name": "region", "label": "Region", "options": ["us-west", "eu-west"]}],
    },
    "approval_matrix": {
        "id": "appr1",
        "kind": "approval_matrix",
        "title": "Approvals",
        "columns": [{"label": "Security"}, {"label": "Ops"}],
        "rows": [["required", "required"], ["pending", "approved"]],
        "required_approvals": 2,
        "policy": "Two approvals needed",
    },
}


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
    object_row_with_three["columns"] = [{"label": "A"}, {"label": "B"}, {"label": "C"}]
    with pytest.raises(D.DecisionArtifactError):
        D.validate_artifact(object_row_with_three)
    bad_matrix = copy.deepcopy(VALID["approval_matrix"])
    bad_matrix["rows"] = [["only one"]]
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
    artifacts = [copy.deepcopy(VALID["param_picker"]), copy.deepcopy(VALID["approval_matrix"])]
    view = D.build_decision_view(cfg, _issue(artifacts, _layout_one_row(["pick1", "appr1"], columns=2)), issue_id="g1")
    assert [a["kind"] for a in view["artifacts"]] == ["param_picker", "approval_matrix"]
    assert view["resolved_live"] == {}
    summary = D.decision_artifact_summary(_issue(artifacts))
    assert summary == {
        "artifact_count": 2,
        "has_live_artifacts": False,
        "has_interactive_binding": True,
    }


# --- live resolvers ----------------------------------------------------------------


def _view_issue(artifacts, layout=None, issue_id="gate-1"):
    return _issue(artifacts, layout or _layout_one_row([a["id"] for a in artifacts]), issue_id=issue_id)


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

    meta_issue = _issue([copy.deepcopy(VALID["param_picker"]), copy.deepcopy(VALID["live_pool"])])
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
