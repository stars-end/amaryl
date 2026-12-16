"""bd-l0134.4: local-only, non-PII UI usage telemetry, daily rollup, and overdue nudges."""

from __future__ import annotations

import json
import os
import re
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from amaryl.config import BoardConfig
from amaryl.ui_telemetry import (
    MAX_BODY_BYTES,
    ROUTE_POLICY,
    UiTelemetryError,
    UiTelemetryStore,
    parse_events_payload,
)
from amaryl.web.server import create_app


def _view_exit(route: str = "needs", subtab: str = "overview", **extra) -> dict:
    return {"type": "view_exit", "route": route, "subtab": subtab, "active_ms": 1500, "source": "nav", **extra}


def _badge(route: str, subtab: str, count: int = 3) -> dict:
    return {"type": "badge_seen", "route": route, "subtab": subtab, "count": count, "ms_visible": 1200}


# --- Validation -------------------------------------------------------------


def test_parse_accepts_every_event_shape() -> None:
    events = parse_events_payload(
        json.dumps(
            {
                "events": [
                    {"type": "view_enter", "route": "home", "subtab": "overview", "active_ms": 0, "source": "initial"},
                    _view_exit(),
                    {"type": "pane_focus", "slot": "left", "target_kind": "agy", "active_ms": 900},
                    _badge("issues", "triage"),
                    {"type": "action", "name": "answer", "phase": "ok", "latency_ms": 220},
                    {"type": "layout", "mode": "wide", "feed_docked": True, "tiles": 2},
                ]
            }
        )
    )
    assert [e["type"] for e in events] == ["view_enter", "view_exit", "pane_focus", "badge_seen", "action", "layout"]


@pytest.mark.parametrize(
    "bad",
    [
        {"type": "view_exit", "route": "needs", "subtab": "overview", "active_ms": 1, "source": "nav", "q": "x=1"},
        {"type": "view_exit", "route": "needs", "subtab": "overview", "active_ms": 1, "source": "nav", "title": "Session"},
        {"type": "view_exit", "route": "https://example.com", "subtab": "overview", "active_ms": 1, "source": "nav"},
        {"type": "view_exit", "route": "needs", "subtab": "overview", "active_ms": 1, "source": "nav", "url": "http://x"},
        {"type": "screen_view", "route": "needs"},
        {"type": "view_exit", "route": "needs", "subtab": "nope", "active_ms": 1, "source": "nav"},
        {"type": "view_exit", "route": "needs", "subtab": "overview", "active_ms": -1, "source": "nav"},
        {"type": "view_exit", "route": "needs", "subtab": "overview", "active_ms": 1, "source": "nav", "text": "free text"},
        {"type": "action", "name": "anything goes", "phase": "ok", "latency_ms": 1},
        {"type": "badge_seen", "route": "needs", "subtab": "overview", "count": 1, "ms_visible": 999},
        {"type": "layout", "mode": "wide", "feed_docked": "yes", "tiles": 2},
        {"type": "pane_focus", "slot": "left", "target_kind": "worker", "active_ms": 1, "repo": "example-repo"},
        {"type": "pane_focus", "slot": "slot5", "target_kind": "agy", "active_ms": 1},
        {"type": "layout", "mode": "quad", "feed_docked": True, "tiles": 4},
        {"type": "view_exit", "route": "needs", "subtab": "overview", "active_ms": 1, "source": "nav", "lead": "x"},
        {"type": "view_exit", "route": "needs", "subtab": "overview", "source": "nav"},  # missing active_ms
        {"route": "needs", "subtab": "overview", "active_ms": 1, "source": "nav"},  # missing type
    ],
)
def test_parse_rejects_unknown_or_unsafe(bad: dict) -> None:
    with pytest.raises(UiTelemetryError):
        parse_events_payload([bad])


def test_parse_accepts_four_slot_events() -> None:
    """The ultrawide four-slot layout reports slot3/slot4 and four tiles; left/right/single stay valid."""
    events = parse_events_payload(
        [
            {"type": "pane_focus", "slot": "slot3", "target_kind": "agy", "active_ms": 10},
            {"type": "pane_focus", "slot": "slot4", "target_kind": "agy", "active_ms": 20},
            {"type": "pane_focus", "slot": "left", "target_kind": "opencode_lead", "active_ms": 30},
            {"type": "pane_focus", "slot": "right", "target_kind": "worker", "active_ms": 40},
            {"type": "layout", "mode": "ultra", "feed_docked": True, "tiles": 4},
            {"type": "layout", "mode": "ultra", "feed_docked": True, "tiles": 2},
        ]
    )
    assert [e["slot"] for e in events if e["type"] == "pane_focus"] == ["slot3", "slot4", "left", "right"]
    assert [e["tiles"] for e in events if e["type"] == "layout"] == [4, 2]


def test_parse_rejects_malformed_payloads() -> None:
    for raw in ("not json", "[]extra", '{"events": {}, "x": 1}', '{"events": "a"}', "42"):
        with pytest.raises(UiTelemetryError):
            parse_events_payload(raw)
    with pytest.raises(UiTelemetryError):
        parse_events_payload([_view_exit()] * 201)


# --- Store, retention, export, wipe -------------------------------------------


def test_store_records_prunes_exports_and_wipes(tmp_path: Path) -> None:
    store = UiTelemetryStore(tmp_path)
    now = datetime(2026, 12, 15, 12, 0, tzinfo=timezone.utc)
    assert store.record([_view_exit()], now=now) == 1
    old = now - timedelta(days=91)
    assert store.record([_view_exit(route="issues", subtab="triage")], now=old) == 1
    assert store.db_path.exists()
    assert store.db_path.stat().st_mode & 0o777 == 0o600

    daily = store.rollup(now=now)["daily"]
    # Rollup happens after pruning, so the 91-day-old row is gone.
    assert [d["route"] for d in daily] == ["needs"]
    assert daily[0]["active_ms"] == 1500

    exported = store.export_data(now=now)
    row = exported["events"][0]
    assert set(row) == {"type", "route", "subtab", "source", "active_ms", "day", "received_at"}
    assert exported["view_daily"] and exported["retention_days"] == 90

    assert store.wipe() == 1
    assert store.export_data(now=now)["events"] == []


def test_demo_and_kill_switch_store_nothing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    demo = UiTelemetryStore(tmp_path / "demo", demo=True)
    assert demo.record([_view_exit()]) == 0
    assert not demo.db_path.exists()

    monkeypatch.setenv("AMARYL_UI_TELEMETRY", "0")
    off = UiTelemetryStore(tmp_path / "off")
    assert not off.is_enabled()
    assert off.record([_view_exit()]) == 0
    assert not off.db_path.exists()

    monkeypatch.setenv("AMARYL_UI_TELEMETRY", "1")
    on = UiTelemetryStore(tmp_path / "on")
    assert on.record([_view_exit()]) == 1


# --- Daily rollup + overdue routes -------------------------------------------


def test_overdue_routes_follow_route_policy(tmp_path: Path) -> None:
    store = UiTelemetryStore(tmp_path)
    now = datetime(2026, 12, 15, 12, 0, tzinfo=timezone.utc)
    assert store.overdue_routes(now=now) == []

    # A needs signal today with no Needs visit today -> overdue (threshold 0).
    store.record([_badge("needs", "overview", count=2)], now=now)
    due = store.overdue_routes(now=now)
    assert [d["id"] for d in due] == ["needs"]
    assert due[0]["reason"] == "overdue" and due[0]["signal_count"] == 2

    # Visiting Needs today clears it.
    store.record([{"type": "view_enter", "route": "needs", "subtab": "overview", "active_ms": 0, "source": "nav"}], now=now)
    assert store.overdue_routes(now=now) == []

    # Issues: signal exists but only visited 2 days ago -> not yet (threshold 3).
    store.record([_badge("issues", "triage", count=5)], now=now)
    store.record(
        [{"type": "view_enter", "route": "issues", "subtab": "triage", "active_ms": 0, "source": "nav"}],
        now=now - timedelta(days=2),
    )
    assert store.overdue_routes(now=now) == []
    # Back-date the visit to 3 days ago -> stale-unread.
    store.wipe()
    store.record([_badge("issues", "triage", count=5)], now=now)
    store.record(
        [{"type": "view_enter", "route": "issues", "subtab": "triage", "active_ms": 0, "source": "nav"}],
        now=now - timedelta(days=3),
    )
    assert [d["id"] for d in store.overdue_routes(now=now)] == ["issues"]

    # Evals: no signal required. Never visited, but telemetry is new -> no nudge yet.
    store.wipe()
    store.record([_view_exit("home", "overview")], now=now)
    assert store.overdue_routes(now=now) == []
    # Once telemetry has existed for 7 days without an Evals visit -> stale-unread.
    store.wipe()
    store.record([_view_exit("home", "overview")], now=now - timedelta(days=7))
    due = store.overdue_routes(now=now)
    assert [d["id"] for d in due] == ["evals"]
    assert due[0]["reason"] == "stale_unread" and due[0]["days_since_visit"] == 7
    # Visiting Evals 6 days ago keeps it fresh.
    store.record(
        [{"type": "view_enter", "route": "fleet", "subtab": "evals", "active_ms": 0, "source": "nav"}],
        now=now - timedelta(days=6),
    )
    assert store.overdue_routes(now=now) == []

    assert [p["threshold_days"] for p in ROUTE_POLICY] == [0, 3, 7]


def test_db_file_is_private_from_creation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The file is created 0600 by open(2), not chmod'ed after connect, so even a
    permissive umask never leaves a window where it is group/world readable."""
    prev_umask = os.umask(0)
    seen_modes: list[int] = []

    real_connect = sqlite3.connect

    def spying_connect(*args, **kwargs):  # noqa: ANN001, ANN002
        # By the time SQLite opens the path, the file must already exist with 0600.
        seen_modes.append(os.stat(args[0]).st_mode & 0o777)
        return real_connect(*args, **kwargs)

    try:
        monkeypatch.setattr(sqlite3, "connect", spying_connect)
        store = UiTelemetryStore(tmp_path / "fresh")
        assert not store.db_path.exists()
        assert store.record([_view_exit()]) == 1
    finally:
        os.umask(prev_umask)
    assert seen_modes and all(m == 0o600 for m in seen_modes), seen_modes
    assert store.db_path.stat().st_mode & 0o777 == 0o600


def test_export_schema_has_no_identifier_columns(tmp_path: Path) -> None:
    store = UiTelemetryStore(tmp_path)
    store.record([_view_exit()])
    exported = store.export_data()
    assert exported["events"]
    for event in exported["events"]:
        assert "repo" not in event and "lead" not in event
    with sqlite3.connect(store.db_path) as conn:
        cols = {r[1] for r in conn.execute("PRAGMA table_info(ui_events)")}
    assert "repo" not in cols and "lead" not in cols


# --- HTTP surface ------------------------------------------------------------


def _client(tmp_path: Path, *, demo: bool = False) -> TestClient:
    if demo:
        cfg = BoardConfig(demo=True, state_dir=tmp_path / "state")
        return TestClient(create_app(cfg, unsafe_demo_auth=True, start_poller=False))
    # Non-demo: loopback local-only bearer token (the real non-demo auth path).
    tmp_path.mkdir(parents=True, exist_ok=True)
    token_file = tmp_path / "local-token"
    token_file.write_text("test-local-token\n")
    token_file.chmod(0o600)
    cfg = BoardConfig(
        state_dir=tmp_path / "state",
        web_local_only=True,
        web_local_token_file=token_file,
        web_local_token="test-local-token",
    )
    client = TestClient(create_app(cfg, start_poller=False))
    client.headers["Authorization"] = "Bearer test-local-token"
    return client


def test_api_records_and_exports(tmp_path: Path) -> None:
    with _client(tmp_path) as client:
        status = client.get("/api/ui-telemetry").json()
        assert status["enabled"] is True and status["retention_days"] == 90
        assert status["overdue"] == []

        resp = client.post("/api/ui-events", json={"events": [_view_exit()]})
        assert resp.status_code == 200 and resp.json() == {"ok": True, "received": 1, "stored": 1}

        bad = client.post("/api/ui-events", json={"events": [{"type": "view_exit", "title": "s"}]})
        assert bad.status_code == 400

        exported = client.get("/api/ui-telemetry/export").json()
        assert exported["events"] and "repo" not in json.dumps(exported) and "lead" not in json.dumps(exported)

        assert client.delete("/api/ui-telemetry").json() == {"ok": True, "deleted": 1}
        assert client.get("/api/ui-telemetry/export").json()["events"] == []


def test_api_rejects_oversized_bodies_before_reading(tmp_path: Path) -> None:
    with _client(tmp_path) as client:
        # Declared Content-Length over the cap: rejected before any body is read.
        too_big = b"x" * (MAX_BODY_BYTES + 1)
        resp = client.post(
            "/api/ui-events",
            content=too_big,
            headers={"Content-Type": "application/json"},
        )
        assert resp.status_code == 413

        # Under the cap on the wire but still bounded by the same cap when streamed
        # with no Content-Length: a chunked body larger than the cap is cut off at 413.
        def body():  # noqa: ANN202
            for _ in range(MAX_BODY_BYTES // 1024 + 2):
                yield b"[" * 1024

        resp = client.post("/api/ui-events", content=body(), headers={"Content-Type": "application/json"})
        assert resp.status_code == 413
        # Nothing from either attempt was stored.
        assert client.get("/api/ui-telemetry/export").json()["events"] == []


def test_api_demo_and_kill_switch_store_nothing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    with _client(tmp_path, demo=True) as client:
        assert client.get("/api/ui-telemetry").json()["enabled"] is False
        assert client.post("/api/ui-events", json={"events": [_view_exit()]}).json()["stored"] == 0
        assert client.get("/api/ui-telemetry/export").json()["events"] == []
    assert not (tmp_path / "state" / "ui-telemetry.sqlite3").exists()

    monkeypatch.setenv("AMARYL_UI_TELEMETRY", "0")
    with _client(tmp_path / "off") as client:
        assert client.get("/api/ui-telemetry").json()["enabled"] is False
        assert client.post("/api/ui-events", json={"events": [_view_exit()]}).json()["stored"] == 0
    assert not (tmp_path / "off" / "state" / "ui-telemetry.sqlite3").exists()


def test_telemetry_modules_make_no_external_requests() -> None:
    """Telemetry is host-local only: no URL literals beyond the same-origin endpoint."""
    root = Path(__file__).resolve().parent.parent
    sources = {
        "amaryl/ui_telemetry.py": (root / "amaryl" / "ui_telemetry.py").read_text(),
        "amaryl/web/server.py": (root / "amaryl" / "web" / "server.py").read_text(),
        "web/src/lib/telemetry.ts": (root / "web" / "src" / "lib" / "telemetry.ts").read_text(),
    }
    assert (root / "web" / "src" / "lib" / "telemetry.ts").is_file()
    url_re = re.compile(r"https?://[^\s\"'<>)]+|www\.[a-z0-9.-]+\.[a-z]{2,}", re.I)
    for name, text in sources.items():
        if name == "amaryl/web/server.py":
            # Only inspect the telemetry block of the server module.
            text = text[text.index("Local-only UI usage telemetry"): text.index("PWA Web Push endpoints")]
        assert not url_re.search(text), f"{name} references an external URL"
    client_src = sources["web/src/lib/telemetry.ts"]
    assert "/api/ui-events" in client_src and "sendBeacon" in client_src
    assert "http" not in client_src.replace("XMLHttpRequest", "")
