"""Focused unit tests for sanitized Rex terminal HTML capture and input helpers."""

from __future__ import annotations

from amaryl import config, rexapi


def test_sanitize_terminal_html_preserves_colors_and_strips_scripts() -> None:
    raw = (
        '<div style="font-family: monospace; white-space: pre; position: fixed">'
        '<div style="display: inline; color: rgb(122, 162, 247); font-weight: bold;" onclick="alert(1)">'
        'Antigravity &lt;CLI&gt;</div>'
        '<script>alert("xss")</script>'
        '<a href="javascript:evil()">click</a>'
        '</div>'
    )
    clean = rexapi.sanitize_terminal_html(raw)
    assert "color: rgb(122, 162, 247)" in clean
    assert "font-weight: bold" in clean
    assert "position" not in clean
    assert "onclick" not in clean
    assert "<script" not in clean
    assert "<a " not in clean
    assert "Antigravity &lt;CLI&gt;" in clean


def test_pane_screen_and_input_demo_mode() -> None:
    cfg = config.BoardConfig(demo=True)
    screen = rexapi.pane_screen(cfg, "session-a:agy")
    assert screen is not None
    assert screen["target"] == "session-a:agy"
    assert "Antigravity CLI" in screen["html"]

    assert rexapi.pane_screen(cfg, "nonexistent") is None
    assert rexapi.pane_input(cfg, "session-a:agy", text="hello")["ok"] is True
    assert rexapi.pane_input(cfg, "nonexistent", text="hello")["ok"] is False


def test_pane_screen_reuses_server_cached_inventory(monkeypatch) -> None:
    from fastapi.testclient import TestClient
    from amaryl.web.server import create_app

    cfg = config.BoardConfig(demo=True)
    calls = 0
    real_review_targets = rexapi.review_targets

    def counted_review_targets(c):
        nonlocal calls
        calls += 1
        return real_review_targets(c)

    monkeypatch.setattr(rexapi, "review_targets", counted_review_targets)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    assert client.get("/api/review-targets").status_code == 200
    assert client.get("/api/pane-screen/session-a:agy").status_code == 200
    assert client.get("/api/pane-screen/session-a:agy").status_code == 200
    assert client.post("/api/pane-input/session-a:agy", json={"text": "hi"}).status_code == 200
    assert calls == 1


def test_review_targets_synthesizes_pinned_leads_without_rex_tab(tmp_path, monkeypatch) -> None:
    pins = tmp_path / "tab-sessions"
    pins.write_text(
        "\n".join(
            [
                "# Pinned leads",
                "alpha=ses_alpha_live",
                "beta=ses_beta_missing",
                "bad name=ses_ignored",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    pw = tmp_path / "password"
    pw.write_text("secret\n", encoding="utf-8")

    cfg = config.BoardConfig(
        demo=False,
        web_session_server="http://127.0.0.1:4096",
        web_session_web_url="https://leads.example:8446",
        web_session_password_file=pw,
        # No worker pool: outside demo mode this would otherwise fall back to the host's
        # ~/.local/state/worker-pool/hosts.json and, if a live worker answers there, add a
        # "remote-workers" target to what is meant to be a fully synthetic inventory.
        web_worker_pool_state=tmp_path / "no-worker-pool" / "hosts.json",
    )
    monkeypatch.setattr(rexapi, "_resolve_review_cmd", lambda _cfg: None)
    monkeypatch.setattr(rexapi, "opencode_answers", lambda _origin: True)
    # Every loopback probe is synthetic: a host running an OpenCode server on the
    # configured port must not be able to answer (or refuse) this test's reads.
    monkeypatch.setattr(
        rexapi,
        "read_loopback_session",
        lambda _srv, sid, _pw: {"session_id": sid, "session_title": f"{sid} title", "directory": "/synthetic"},
    )
    monkeypatch.setattr(
        rexapi,
        "list_loopback_sessions",
        lambda _srv, _ids, _pw: {
            "ses_alpha_live": {"session_id": "ses_alpha_live", "title": "alpha · lead", "active": True, "updated": 10}
        },
    )
    monkeypatch.setattr(
        rexapi,
        "list_loopback_workers",
        lambda _srv, _pids, _pw: {
            "ses_alpha_live": [
                {"session_id": "ses_w1", "parent_id": "ses_alpha_live", "bead": "bd-1", "title": "worker bd-1", "active": True, "updated": 11}
            ]
        },
    )

    res = rexapi.review_targets(cfg)
    assert res["available"] is True
    assert res["opencode"] == "ok"
    by_name = {t["target_name"]: t for t in res["targets"]}
    assert set(by_name) == {"alpha", "beta"}

    alpha = by_name["alpha"]
    assert alpha["state"] == "working"
    assert alpha["session_id"] == "ses_alpha_live"
    # Routed through the configured https web origin; the title comes from the session inventory.
    assert alpha["session_url"].startswith("https://leads.example:8446/server/")
    assert alpha["session_url"].endswith("/session/ses_alpha_live")
    assert alpha["session_title"] == "alpha · lead"
    assert len(alpha["workers"]) == 1
    assert alpha["workers"][0]["session_id"] == "ses_w1"

    beta = by_name["beta"]
    assert beta["pin_state"] == "missing"
    assert beta["delivery_mode"] == "none"
    assert "session_url" not in beta
