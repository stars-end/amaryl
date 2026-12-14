from __future__ import annotations

from unittest.mock import patch

from amaryl import backend
from amaryl.config import BoardConfig
from amaryl.web.poller import BoardPoller


def test_gate_deps_cache_hits_and_invalidates():
    backend.clear_read_caches()
    cfg = BoardConfig(demo=False, bd_bin="bd-test-cache")
    gates = [{"id": "bd-g1", "status": "open", "await_type": "human", "updated_at": "2026-12-04T20:00:00Z"}]
    calls = 0

    def fake_bd(c, args):
        nonlocal calls
        calls += 1
        return backend._BdJsonResult(ok=True, rows=[{"id": "bd-w1", "title": "Work"}])

    with patch.object(backend, "_bd_json_result", side_effect=fake_bd):
        m1, ok1 = backend._gate_blocked_map_with_state(cfg, gates)
        m2, ok2 = backend._gate_blocked_map_with_state(cfg, gates)
        assert ok1 and ok2
        assert m1 == m2 == {"bd-g1": [{"id": "bd-w1", "title": "Work"}]}
        assert calls == 1  # 2nd read served from cache

        # updated_at bump invalidates
        gates_v2 = [{**gates[0], "updated_at": "2026-12-04T20:01:00Z"}]
        backend._gate_blocked_map_with_state(cfg, gates_v2)
        assert calls == 2

        # explicit clear invalidates
        backend.clear_read_caches("bd-g1")
        backend._gate_blocked_map_with_state(cfg, gates_v2)
        assert calls == 3


def test_poller_backs_off_when_idle_and_wakes_on_subscribe():
    cfg = BoardConfig(demo=True, refresh_seconds=15, full_refresh_seconds=60)
    poller = BoardPoller(cfg)
    idle_fast, idle_full = poller.current_intervals()
    assert idle_fast >= 90
    assert idle_full >= 300
    assert not poller._wake.is_set()

    q = poller.subscribe()
    try:
        active_fast, active_full = poller.current_intervals()
        assert active_fast == 15
        assert active_full == 60
        assert poller._wake.is_set()
    finally:
        poller.unsubscribe(q)
    assert poller.current_intervals()[0] >= 90


def test_poller_mark_answered_optimistic_updates_snapshot_and_broadcasts():
    cfg = BoardConfig(demo=True)
    poller = BoardPoller(cfg)
    poller.queue_snapshot = {
        "items": [
            {"id": "bd-g1", "title": "Approve release", "needs_you": True, "section": "NEEDS YOU"},
            {"id": "bd-g2", "title": "Other ask", "needs_you": True, "section": "NEEDS YOU"},
        ],
        "counts": {"NEEDS YOU": 2, "WAITING": 0},
        "intents": [],
        "queue_source_state": "complete",
        "as_of": "2026-12-04T20:00:00Z",
    }
    q = poller.subscribe()
    try:
        poller.mark_answered_optimistic("bd-g1", "Approve", {"state": "sending", "message": "Delivering…"})
        g1 = next(i for i in poller.queue_snapshot["items"] if i["id"] == "bd-g1")
        assert g1["needs_you"] is False
        assert g1["section"] == "WAITING"
        assert g1["answer"] == "Approve"
        assert poller.queue_snapshot["counts"]["NEEDS YOU"] == 1
        assert poller.queue_snapshot["counts"]["WAITING"] == 1
        ev_name, payload = q.get_nowait()
        assert ev_name == "queue_changed"
        assert payload["counts"]["NEEDS YOU"] == 1
    finally:
        poller.unsubscribe(q)
