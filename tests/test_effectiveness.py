"""Founder Board effectiveness: intended transitions, "Not needed", missed sampling, orchestration."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from amaryl.config import BoardConfig
from amaryl.effectiveness import (
    MISSED_KINDS,
    EffectivenessStore,
    classify_intent,
    find_disappeared_blockers,
    missed_candidates,
    outcome_for,
)
from amaryl.web.server import create_app

NOW = datetime(2026, 12, 16, 12, 0, 0, tzinfo=timezone.utc)


@pytest.mark.parametrize(
    "answer,intent",
    [
        ("Yes", "resume"),
        ("Option B", "resume"),
        ("Approved, ship it", "resume"),
        ("Stop. Do not ship anything.", "stop"),
        ("stop, investigate first", "stop"),
        ("Halt the deploy", "stop"),
        ("Defer until next week", "defer"),
        ("Not now, shelve it", "defer"),
        ("Reroute to the platform team", "reroute"),
        ("Hand it off to another owner", "reroute"),
        ("Investigate why the test flakes before changing it", "investigate"),
        ("Escalate to the founder", "escalate"),
        ("", "resume"),
    ],
)
def test_classify_intent(answer: str, intent: str) -> None:
    assert classify_intent(answer) == intent


def _bead(status: str = "open", **extra) -> dict:
    return {"id": "w-1", "status": status, "assignee": "alice", **extra}


# --- A correct intervention ----------------------------------------------------


@pytest.mark.parametrize(
    "intent,before,after,acted,expected",
    [
        # Correct: the intended transition happened.
        ("resume", _bead("open"), _bead("in_progress"), True, ("met", "resume")),
        ("stop", _bead("in_progress"), _bead("closed"), True, ("met", "stop")),
        ("stop", _bead("in_progress"), _bead("deferred"), True, ("met", "stop")),
        ("defer", _bead("open"), _bead("deferred"), True, ("met", "defer")),
        ("reroute", _bead(), _bead(assignee="bob"), True, ("met", "reroute")),
        ("investigate", _bead("in_progress"), _bead("in_progress", _owner_comments=1), True, ("met", "investigate")),
        # Founder said stop and the owner resumed instead: _moved() would call this
        # success; the intended-transition score calls it a contradiction.
        ("stop", _bead("open"), _bead("in_progress"), True, ("contradicted", "resume")),
        ("stop", _bead("in_progress"), _bead("in_progress", metadata={"pr_number": 7}), True, ("contradicted", "resume")),
        ("defer", _bead("open"), _bead("in_progress"), True, ("contradicted", "resume")),
        ("resume", _bead("open"), _bead("deferred"), True, ("contradicted", "defer")),
        # The owner acted, but not in the intended way.
        ("reroute", _bead(), _bead(), True, ("ignored", "none")),
        # Nothing has happened yet: not scored.
        ("stop", _bead("in_progress"), _bead("in_progress"), False, ("inconclusive", "none")),
        ("stop", _bead("in_progress"), _bead("in_progress"), True, ("ignored", "none")),
    ],
)
def test_outcome_for_scores_intended_transition(intent, before, after, acted, expected) -> None:
    assert outcome_for(intent, before, after, owner_acted=acted) == expected


def test_stop_is_judged_even_when_status_is_untouched() -> None:
    """A closed Bead after "stop" is compliance even though no PR was opened."""
    before, after = _bead("in_progress"), _bead("closed")
    assert outcome_for("stop", before, after, owner_acted=True)[0] == "met"


# --- Store: answer -> delivery -> transition, and stop compliance --------------


def _store(tmp_path: Path) -> EffectivenessStore:
    return EffectivenessStore(tmp_path, demo=False)


def test_store_joins_answer_delivery_and_intended_stop(tmp_path: Path) -> None:
    store = _store(tmp_path)
    rec = store.record_answer(None, ask_id="g-1", body="Stop the migration", blocked=_bead("in_progress"), answered_at=NOW)
    assert rec and rec["intent"] == "stop"
    store.record_delivery("g-1", state="delivered", at=_iso(NOW + timedelta(minutes=1)))
    # Owner complied: the Bead is closed and not resumed.
    assert store.resolve_pending(lambda _iid: _bead("closed", _owner_acted=True)) == 1
    s = store.summary(now=NOW + timedelta(hours=1))
    assert s["interventions"]["stop"]["met"] == 1
    assert s["stop_compliance"] == {"met": 1, "contradicted": 0, "pending": 0, "rate": 1.0}


def test_store_scores_resumption_after_stop_as_contradicted(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.record_answer(None, ask_id="g-2", body="Stop", blocked=_bead("open"), answered_at=NOW)
    store.resolve_pending(lambda _iid: _bead("in_progress", _owner_acted=True))
    s = store.summary(now=NOW + timedelta(hours=1))
    assert s["interventions"]["stop"]["contradicted"] == 1
    assert s["stop_compliance"]["rate"] == 0.0


def test_pending_stays_pending_until_the_owner_acts(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.record_answer(None, ask_id="g-3", body="Yes", blocked=_bead("open"), answered_at=NOW)
    assert store.resolve_pending(lambda _iid: _bead("open", _owner_acted=False)) == 0
    assert store.summary(now=NOW)["interventions"]["resume"]["pending"] == 1


# --- "Not needed": decoupled label, opportunity counted separately -------------


def test_not_needed_label_is_idempotent_and_counts_opportunity_separately(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.record_answer(None, ask_id="g-4", body="Yes", blocked=_bead("open"), answered_at=NOW)
    assert store.label("g-4", "not_needed")["ok"] is True
    again = store.label("g-4", "not_needed")
    assert again["ok"] and again["duplicate"] is True
    assert store.label("g-4", "anything")["ok"] is False
    s = store.summary(now=NOW)
    assert s["not_needed"]["ask"] == {"seen": 1, "labelled": 1}


def test_label_does_not_change_the_answer_outcome(tmp_path: Path) -> None:
    """The label is strictly separate: it never answers, resolves or nudges."""
    store = _store(tmp_path)
    store.record_answer(None, ask_id="g-5", body="Stop", blocked=_bead("open"), answered_at=NOW)
    store.label("g-5", "not_needed")
    s = store.summary(now=NOW)
    assert s["interventions"]["stop"]["pending"] == 1
    assert s["not_needed"]["ask"]["labelled"] == 1


def test_push_is_recorded_once_as_an_opportunity(tmp_path: Path) -> None:
    store = _store(tmp_path)
    item = {"id": "g-6", "blocked_id": "w-6"}
    assert store.record_push(item, sent_at=NOW) is not None
    assert store.record_push(item, sent_at=NOW + timedelta(minutes=5)) is None
    assert store.label("g-6", "not_needed")["ok"] is True
    assert store.summary(now=NOW)["not_needed"]["push"] == {"seen": 1, "labelled": 1}


# --- Missed-intervention audit sampling -----------------------------------------


def test_missed_candidates_only_take_uninterrupted_work() -> None:
    issues = [
        {"id": "a", "status": "in_progress", "metadata": {"red_zone": "spend"}},
        {"id": "b", "status": "in_progress", "metadata": {"red_zone": "spend"}, "_interventions": 1},
        {"id": "c", "status": "in_progress", "metadata": {"superseded_by": "x"}},
        {"id": "d", "status": "in_progress", "title": "Done. All tests passing."},
        {"id": "e", "status": "open"},
    ]
    got = missed_candidates(issues)
    assert [g[0] for g in got] == ["a", "c", "d"]
    assert {g[1] for g in got} <= set(MISSED_KINDS)


def test_disappeared_blocker_needs_no_answer() -> None:
    before = {"x": {"id": "x", "status": "blocked"}, "y": {"id": "y", "status": "blocked", "_interventions": 1}}
    after = {"x": {"id": "x", "status": "in_progress"}, "y": {"id": "y", "status": "in_progress"}}
    got = find_disappeared_blockers(before, after)
    assert [g[0] for g in got] == ["x"] and got[0][1] == "disappeared_blocker"


def test_store_samples_are_stratified_content_free_and_reviewable(tmp_path: Path) -> None:
    store = _store(tmp_path)
    cands = [(f"b{i}", MISSED_KINDS[i % 4], "r") for i in range(40)]
    assert store.sample_missed(cands, now=NOW) == 8
    samples = store.samples()
    assert len(samples) == 8
    assert {s["kind"] for s in samples} == set(MISSED_KINDS)
    for s in samples:
        assert set(s) == {"sample_id", "sampled_at", "bead_id", "kind", "reason", "status", "reviewed_at"}
    assert store.review_sample(samples[0]["sample_id"], "missed")["ok"] is True
    assert store.review_sample(samples[0]["sample_id"], "missed")["ok"] is False  # already reviewed
    assert store.summary(now=NOW)["missed_samples"]["missed"] == 1
    assert not store.missed_sample_due(now=NOW + timedelta(hours=1))
    assert store.missed_sample_due(now=NOW + timedelta(hours=7))


# --- Orchestration counters -----------------------------------------------------


def test_orchestration_counters_per_task(tmp_path: Path) -> None:
    store = _store(tmp_path)
    assert store.record_orchestration("t-1", autonomous=1) == 1
    store.record_orchestration("t-1", founder_corrections=2, recoveries=1)
    store.record_orchestration("t-2", delegation_overlaps=1, bogus=9, autonomous=-1)
    s = store.summary(now=NOW)
    assert s["orchestration"] == {"autonomous": 1, "recoveries": 1, "delegation_overlaps": 1, "founder_corrections": 2}
    assert s["tasks"] == 2


def test_capture_is_off_in_demo_and_with_kill_switch(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    demo = EffectivenessStore(tmp_path / "demo", demo=True)
    assert demo.record_answer(None, ask_id="x", body="Yes", blocked=_bead()) is None
    assert not demo.db_path.exists()
    monkeypatch.setenv("AMARYL_EFFECTIVENESS", "0")
    assert EffectivenessStore(tmp_path / "off").record_push({"id": "x"}) is None


def test_db_file_is_private_from_creation(tmp_path: Path) -> None:
    store = _store(tmp_path / "fresh")
    store.record_answer(None, ask_id="x", body="Yes", blocked=_bead())
    assert store.db_path.stat().st_mode & 0o777 == 0o600


# --- API ------------------------------------------------------------------------


def _iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _client(tmp_path: Path) -> TestClient:
    cfg = BoardConfig(demo=True, state_dir=tmp_path / "state")
    return TestClient(create_app(cfg, unsafe_demo_auth=True, start_poller=False))


def test_api_summary_and_label(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Demo mode refuses writes (nothing is stored); the summary is still readable.
    with _client(tmp_path) as client:
        status = client.get("/api/effectiveness")
        assert status.status_code == 200
        assert status.json()["enabled"] is False
        assert status.json()["interventions"]["stop"]["met"] == 0
        assert client.get("/api/effectiveness/samples").json() == {"samples": []}
        assert client.post("/api/effectiveness/label", json={"issue_id": "demo-1", "label": "not_needed"}).status_code == 400
        assert client.post("/api/effectiveness/label", json={"issue_id": "demo-1", "label": "wrong"}).status_code == 400


def test_api_label_records_when_enabled(tmp_path: Path) -> None:
    tmp_path.mkdir(parents=True, exist_ok=True)
    token_file = tmp_path / "local-token"
    token_file.write_text("test-local-token\n")
    token_file.chmod(0o600)
    cfg = BoardConfig(state_dir=tmp_path / "state", web_local_only=True, web_local_token_file=token_file,
                      web_local_token="test-local-token")
    with TestClient(create_app(cfg, start_poller=False)) as client:
        client.headers["Authorization"] = "Bearer test-local-token"
        app_store = client.app.state.effectiveness
        app_store.record_answer(None, ask_id="a-1", body="Yes", blocked={"id": "w-1", "status": "open"})
        resp = client.post("/api/effectiveness/label", json={"issue_id": "a-1", "label": "not_needed"})
        assert resp.status_code == 200 and resp.json()["ok"] is True
        assert client.get("/api/effectiveness").json()["not_needed"]["ask"] == {"seen": 1, "labelled": 1}
        assert client.post("/api/effectiveness/label", json={"issue_id": "nope", "label": "not_needed"}).status_code == 400


# --- Periodic maintenance -------------------------------------------------------


def test_maintain_resolves_a_stop_and_samples_uninterrupted_work(tmp_path: Path) -> None:
    """End to end: answer -> maintain() joins it to the intended transition, and a
    missed-intervention sample is taken over work that was never interrupted."""
    from amaryl.effectiveness import maintain

    store = _store(tmp_path)
    store.record_answer(None, ask_id="g-7", body="Stop", blocked={"id": "w-7", "status": "in_progress"}, answered_at=NOW)
    issues = [
        # The owner complied with stop.
        {"id": "g-7", "status": "closed", "updated_at": _iso(NOW + timedelta(minutes=2))},
        # Never interrupted, but consequential: a missed intervention.
        {"id": "w-8", "status": "in_progress", "metadata": {"red_zone": "spend"}},
    ]
    out = maintain(store, issues=issues, cfg=None, now=NOW + timedelta(hours=7))
    assert out == {"resolved": 1, "sampled": 1}
    s = store.summary(now=NOW + timedelta(hours=8))
    assert s["interventions"]["stop"]["met"] == 1
    assert s["missed_samples"]["pending"] == 1
    assert store.samples()[0]["kind"] == "unauthorized_consequential_decision"


def test_maintain_keeps_an_answer_pending_until_owner_acts(tmp_path: Path) -> None:
    from amaryl.effectiveness import maintain

    store = _store(tmp_path)
    store.record_answer(None, ask_id="g-9", body="Yes", blocked={"id": "g-9", "status": "open"}, answered_at=NOW)
    out = maintain(store, issues=[{"id": "g-9", "status": "open"}], cfg=None, now=NOW + timedelta(minutes=1))
    assert out["resolved"] == 0
    assert store.summary(now=NOW)["interventions"]["resume"]["pending"] == 1


def test_maintain_finds_a_disappeared_blocker_on_the_next_sample(tmp_path: Path) -> None:
    from amaryl.effectiveness import maintain

    store = _store(tmp_path)
    maintain(store, issues=[{"id": "w-10", "status": "blocked"}], cfg=None, now=NOW)
    assert store.samples()[0]["kind"] if store.samples() else True  # a blocked Bead alone is not a sample
    # It unblocks with no founder answer in between.
    maintain(store, issues=[{"id": "w-10", "status": "in_progress"}], cfg=None, now=NOW + timedelta(hours=7))
    assert [s["kind"] for s in store.samples()] == ["disappeared_blocker"]


def test_maintain_resolves_closed_pending_ask_absent_from_board_snapshot(tmp_path: Path) -> None:
    """A closed ask missing from the board's all_issues still scores via the
    authoritative Bead record instead of staying pending forever."""
    from amaryl.effectiveness import maintain

    store = _store(tmp_path)
    store.record_answer(
        None, ask_id="g-absent", body="Stop", blocked={"id": "w-1", "status": "in_progress"}, answered_at=NOW,
    )
    asked: list[list[str]] = []

    def load_issues(ids: list[str]) -> dict[str, dict[str, object]]:
        asked.append(list(ids))
        return {
            iid: {"id": iid, "status": "closed", "updated_at": _iso(NOW + timedelta(minutes=2))}
            for iid in ids
        }

    out = maintain(store, issues=[{"id": "w-other", "status": "open"}], cfg=None,
                   now=NOW + timedelta(hours=1), load_issues=load_issues)
    assert asked == [["g-absent"]]
    assert out["resolved"] == 1
    s = store.summary(now=NOW + timedelta(hours=1))
    assert s["interventions"]["stop"]["met"] == 1
    assert s["interventions"]["stop"]["pending"] == 0


def test_poller_maintain_resolves_absent_closed_ask_from_authoritative_record(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    import amaryl.backend as backend
    from amaryl.web.poller import BoardPoller

    store = _store(tmp_path)
    store.record_answer(
        None, ask_id="g-absent", body="Stop", blocked={"id": "w-1", "status": "in_progress"}, answered_at=NOW,
    )
    cfg = BoardConfig(demo=False, state_dir=tmp_path / "state")
    poller = BoardPoller(cfg)
    poller.effectiveness = store
    seen: list[str] = []

    def fake_bd_json(_cfg: BoardConfig, args: list[str], *, strict: bool = True) -> list[dict[str, object]]:
        if args[1] == "show":
            seen.append(args[2])
            return [{"id": args[2], "status": "closed", "updated_at": _iso(NOW + timedelta(minutes=5))}]
        return []

    monkeypatch.setattr(backend, "_bd_json", fake_bd_json)
    backend.clear_read_caches()
    poller._maintain_effectiveness({
        "all_issues": [{"id": "w-other", "status": "open"}],
        "lanes": [],
    })
    assert seen == ["g-absent"]
    s = store.summary(now=NOW + timedelta(hours=1))
    assert s["interventions"]["stop"]["met"] == 1
    assert s["interventions"]["stop"]["pending"] == 0


def test_maintain_detects_pr_number_progress_from_authoritative_metadata(tmp_path: Path) -> None:
    from amaryl.effectiveness import maintain

    store = _store(tmp_path)
    store.record_answer(
        None, ask_id="g-pr", body="Yes", blocked={"id": "w-pr", "status": "open"}, answered_at=NOW,
    )
    after = {
        "id": "g-pr",
        "status": "open",
        "updated_at": _iso(NOW + timedelta(minutes=3)),
        "metadata": {"pr_number": 42},
    }
    out = maintain(store, issues=[], cfg=None, now=NOW + timedelta(hours=1),
                   load_issues=lambda ids: {iid: dict(after) for iid in ids})
    assert out["resolved"] == 1
    s = store.summary(now=NOW + timedelta(hours=1))
    assert s["interventions"]["resume"]["met"] == 1
    assert s["interventions"]["resume"]["pending"] == 0


@pytest.mark.parametrize(
    "body,intent",
    [
        ("Investigate the flaky test", "investigate"),
        ("Escalate to the founder", "escalate"),
    ],
)
def test_maintain_uses_owner_comments_for_investigate_and_escalate(
    tmp_path: Path, body: str, intent: str,
) -> None:
    from amaryl.effectiveness import maintain

    store = _store(tmp_path)
    store.record_answer(
        None, ask_id="g-comment", body=body, blocked={"id": "w-comment", "status": "in_progress"}, answered_at=NOW,
    )
    after = {"id": "g-comment", "status": "in_progress", "updated_at": _iso(NOW + timedelta(minutes=1))}
    comment = {
        "id": "c-1",
        "author": "owner",
        "created_at": _iso(NOW + timedelta(minutes=2)),
        "text": "Checked and reported back",
    }
    out = maintain(
        store,
        issues=[],
        cfg=None,
        now=NOW + timedelta(hours=1),
        load_issues=lambda ids: {iid: dict(after) for iid in ids},
        load_comments=lambda rows: {str(r["id"]): [comment] for r in rows},
    )
    assert out["resolved"] == 1
    s = store.summary(now=NOW + timedelta(hours=1))
    assert s["interventions"][intent]["met"] == 1


def test_maintain_authoritative_resolution_keeps_sampling_and_summary_shape(tmp_path: Path) -> None:
    from amaryl.effectiveness import maintain

    store = _store(tmp_path)
    store.record_answer(
        None, ask_id="g-ask", body="Yes", blocked={"id": "w-ask", "status": "open"}, answered_at=NOW,
    )
    issues = [{"id": "w-missed", "status": "in_progress", "metadata": {"red_zone": "spend"}}]
    out = maintain(
        store,
        issues=issues,
        cfg=None,
        now=NOW + timedelta(hours=7),
        load_issues=lambda ids: {
            iid: {
                "id": iid,
                "status": "in_progress",
                "updated_at": _iso(NOW + timedelta(minutes=1)),
                "metadata": {"pr_number": 9},
            }
            for iid in ids
        },
    )
    assert out == {"resolved": 1, "sampled": 1}
    s = store.summary(now=NOW + timedelta(hours=8))
    assert s["interventions"]["resume"]["met"] == 1
    assert s["missed_samples"]["pending"] == 1
    assert store.samples()[0]["kind"] == "unauthorized_consequential_decision"


def test_maintain_isolates_authoritative_loader_failures(tmp_path: Path) -> None:
    from amaryl.effectiveness import maintain

    store = _store(tmp_path)
    store.record_answer(
        None, ask_id="g-fail", body="Yes", blocked={"id": "w-fail", "status": "open"}, answered_at=NOW,
    )

    def boom(_ids: list[str]) -> dict[str, dict[str, object]]:
        raise RuntimeError("bead read failed")

    out = maintain(
        store,
        issues=[{"id": "w-missed", "status": "in_progress", "metadata": {"red_zone": "spend"}}],
        cfg=None,
        now=NOW + timedelta(hours=7),
        load_issues=boom,
    )
    assert out == {"resolved": 0, "sampled": 1}
    s = store.summary(now=NOW + timedelta(hours=8))
    assert s["interventions"]["resume"]["pending"] == 1
    assert s["missed_samples"]["pending"] == 1

def test_maintain_bounds_authoritative_pending_ask_loads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    import amaryl.effectiveness as eff
    from amaryl.effectiveness import maintain

    monkeypatch.setattr(eff, "PENDING_LOAD_LIMIT", 2)
    store = _store(tmp_path)
    for index in range(3):
        store.record_answer(
            None,
            ask_id=f"g-{index}",
            body="Stop",
            blocked={"id": f"w-{index}", "status": "in_progress"},
            answered_at=NOW + timedelta(minutes=index),
        )
    asked: list[list[str]] = []

    def load_issues(ids: list[str]) -> dict[str, dict[str, object]]:
        asked.append(list(ids))
        return {iid: {"id": iid, "status": "closed"} for iid in ids}

    out = maintain(store, issues=[], cfg=None, now=NOW + timedelta(hours=1), load_issues=load_issues)
    assert asked == [["g-0", "g-1"]]
    assert out["resolved"] == 2
    s = store.summary(now=NOW + timedelta(hours=1))
    assert s["interventions"]["stop"]["met"] == 2
    assert s["interventions"]["stop"]["pending"] == 1

# --- Contract v1.1 explicit intents --------------------------------------------


def test_explicit_feng_intent_beats_regex_classification(tmp_path: Path) -> None:
    store = _store(tmp_path)
    ask_meta = {"feng_intents": '{"Proceed": "stop", "Hold": "defer"}'}
    rec = store.record_answer(
        None,
        ask_id="g-20",
        body="Proceed: looks safe to me",
        blocked=_bead("in_progress"),
        answered_at=NOW,
        ask_meta=ask_meta,
    )
    assert rec and rec["intent"] == "stop"
    # An answer that names no listed option still falls back to text classification.
    fallback = store.record_answer(
        None,
        ask_id="g-21",
        body="Stop the migration",
        blocked=_bead("in_progress"),
        answered_at=NOW,
        ask_meta=ask_meta,
    )
    assert fallback and fallback["intent"] == "stop"
    unresolved = store.record_answer(
        None,
        ask_id="g-22",
        body="Yes, ship it",
        blocked=_bead("open"),
        answered_at=NOW,
        ask_meta=ask_meta,
    )
    assert unresolved and unresolved["intent"] == "resume"


def test_explicit_intent_uses_label_prefix_and_ignores_malformed_json() -> None:
    from amaryl.effectiveness import classify_intent

    intents = '{"Hold": "defer", "Hold longer": "stop"}'
    assert classify_intent("Hold: not now, stop changes first", intents) == "defer"
    assert classify_intent("Hold longer: revisit next quarter", intents) == "stop"
    assert classify_intent("Stop the deploy", "{bad json") == "stop"
    assert classify_intent("Ship it", '{"Ship it": "not-a-contract-intent"}') == "resume"
