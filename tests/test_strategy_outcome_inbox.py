"""Tests for accepted outcome projection into Amaryl Inbox priority tiers,
independent reader states, deduped push, and opt-in assessment.
"""
from __future__ import annotations

import pytest


def test_strategy_module_exposes_outcome_acceptance_normalization():
    from amaryl.web import strategy

    assert hasattr(strategy, "normalize_outcome_acceptance"), (
        "strategy.py must consume strategy_outcome_return_v1 / accepted_outcomes"
    )


def test_outcome_lifecycle_states_distinguish_superseded_and_late_correction():
    from amaryl.web.strategy import derive_outcome_lifecycle

    assert derive_outcome_lifecycle({"acceptance_verdict": "accepted", "bead_status": "closed"}) == "accepted"
    assert derive_outcome_lifecycle({"acceptance_verdict": "superseded"}) == "superseded"
    assert derive_outcome_lifecycle({"acceptance_verdict": "late_correction"}) == "late_correction"
    # status=closed must never be translated into accepted
    assert derive_outcome_lifecycle({"bead_status": "closed"}) != "accepted"


def test_high_priority_outcomes_excludes_routine_events():
    from amaryl.web.strategy import classify_outcome_priority

    assert classify_outcome_priority({"mode": "red_zone_gate"}) == "urgent"
    assert classify_outcome_priority({"mode": "premise_invalidated"}) == "urgent"
    assert classify_outcome_priority({"mode": "atdd", "acceptance_verdict": "accepted"}) == "high"
    assert classify_outcome_priority({"mode": "add", "acceptance_verdict": "accepted"}) == "high"
    assert classify_outcome_priority({"mode": "intermediate_experiment", "requested": True}) == "high"
    assert classify_outcome_priority({"mode": "routine_pr", "acceptance_verdict": "accepted"}) is None
    assert classify_outcome_priority({"mode": "worker_completion"}) is None
    assert classify_outcome_priority({"mode": "recoverable_failure"}) is None
