"""The bound-answer e2e fixture is a card the real validator accepts unchanged.

``web/e2e/bindingFixture.json`` is the one source of the interactive binding (Group C)
artifacts the Playwright fixture server puts on its two bound gates' ``decision_view``.
The e2e proves the card sends the exact ``[bindings]`` body for those gates, so the gate
must be a card the server really would serve: a validator that dropped or rewrote the
artifact would leave the e2e asserting a body no real card can produce. This runs the real
``build_decision_view`` over the fixture's own bytes, against the gate's own option labels,
and pins the view to what the fixture server serves.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from amaryl import decision_artifacts as D
from amaryl.config import BoardConfig

E2E_DIR = Path(__file__).resolve().parent.parent / "web" / "e2e"
BINDING_FIXTURE = E2E_DIR / "bindingFixture.json"

# Each bound gate: the fixture id -> the gate's card options, exactly as its queue row
# declares them. `bind_options` must match one of these labels literally.
BOUND_GATES = {
    "fx-gate-bind-slider": ["Raise the cap", "Hold the cap", "Defer"],
    "fx-gate-bind-matrix": ["Cut over the key", "Keep the old key"],
}

#: The artifact each gate's card carries, and the option it binds.
EXPECTED_BIND = {
    "fx-gate-bind-slider": ("fx-bind-slider", "Raise the cap"),
    "fx-gate-bind-matrix": ("fx-bind-matrix", "Cut over the key"),
}


def _artifacts() -> dict:
    raw = json.loads(BINDING_FIXTURE.read_text(encoding="utf-8"))
    return {key: value for key, value in raw.items() if not key.startswith("_")}


def _gate_issue(artifact: dict, options: list[str]) -> dict:
    meta = {
        "options": options,
        "decision_artifacts": json.dumps([artifact], separators=(",", ":"), sort_keys=True),
    }
    return {"id": "gate-1", "title": "A fixture gate", "status": "open", "metadata": meta}


@pytest.mark.parametrize("gate_id", sorted(BOUND_GATES))
def test_bound_gate_artifact_validates_unchanged(gate_id: str) -> None:
    artifact_id, bound_option = EXPECTED_BIND[gate_id]
    artifact = _artifacts()[artifact_id]
    view = D.build_decision_view(
        BoardConfig(demo=False), _gate_issue(artifact, BOUND_GATES[gate_id]), issue_id=gate_id
    )

    # Nothing dropped, nothing rewritten, no warning: exactly the card the e2e renders.
    assert view is not None
    assert view["warnings"] == []
    assert view["artifacts"] == [artifact]
    assert view["resolved_live"] == {}
    # The artifact binds one of the gate's own options, by its exact label.
    assert artifact["bind_options"] == [bound_option]
    assert bound_option in BOUND_GATES[gate_id]
    # The payload keys the e2e asserts are the artifact's own, as the card sends them flat.
    keys = (
        [p["key"] for p in artifact["params"]] if artifact["kind"] == "param_picker" else [i["key"] for i in artifact["items"]]
    )
    assert len(keys) == len(set(keys)) > 1


def test_bound_gate_layout_is_the_server_one_column_fallback() -> None:
    # The gate declares no layout of its own, so the server serves its one-column fallback.
    # The fixture server serves that same shape; pin the two together so they cannot drift.
    artifact = _artifacts()["fx-bind-slider"]
    view = D.build_decision_view(
        BoardConfig(demo=False), _gate_issue(artifact, BOUND_GATES["fx-gate-bind-slider"]), issue_id="g"
    )
    assert view["layout"] == D._fallback_layout(["fx-bind-slider"])


def test_the_two_bound_artifacts_cannot_share_one_card() -> None:
    # Why the e2e has two gates and not one card with both blocks: the validator keeps at
    # most one interactive binding artifact per card and drops the rest. The e2e's
    # "slider gate" and "matrix gate" mirror that; a single combined card never could.
    artifacts = _artifacts()
    view = D.build_decision_view(
        BoardConfig(demo=False),
        _gate_issue_pair(artifacts["fx-bind-slider"], artifacts["fx-bind-matrix"]),
        issue_id="g",
    )
    assert [a["id"] for a in view["artifacts"]] == ["fx-bind-slider"]
    assert len(view["warnings"]) == 1 and "at most 1 interactive" in view["warnings"][0]


def _gate_issue_pair(first: dict, second: dict) -> dict:
    meta = {
        "options": ["Raise the cap", "Cut over the key"],
        "decision_artifacts": json.dumps([first, second], separators=(",", ":"), sort_keys=True),
    }
    return {"id": "gate-1", "title": "A fixture gate", "status": "open", "metadata": meta}
