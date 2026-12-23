"""Focused unit tests for sanitized Rex terminal HTML capture and input helpers."""

from __future__ import annotations

import pytest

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


def test_pane_input_api_reports_the_submit_method(monkeypatch) -> None:
    """The route returns `method` as the pane helper reported it, so a readback against a
    live Rex can tell the atomic path from the two-step one. The helper itself is covered
    above; here it is replaced so the route is what is under test, not auth or Rex."""
    from fastapi.testclient import TestClient
    from amaryl.web.server import create_app

    cfg = config.BoardConfig(demo=True)
    seen: list[dict] = []

    def fake_pane_input(_cfg, target, **kwargs):
        seen.append({"target": target, **kwargs})
        return {"ok": True, "target": target, "method": "submit"}

    monkeypatch.setattr(rexapi, "pane_input", fake_pane_input)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    resp = client.post("/api/pane-input/session-a:agy", json={"text": "hi", "press_enter": True})

    assert resp.status_code == 200
    assert resp.json() == {"ok": True, "target": "session-a:agy", "method": "submit"}
    # One request, one call to the helper: the composer's text and its Enter travel together.
    (call,) = seen
    assert call["target"] == "session-a:agy" and call["text"] == "hi" and call["key"] == ""
    assert call["press_enter"] is True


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

# ---- Atomic `rex send --submit` -------------------------------------------------------
#
# The composer used to send text and Enter as two independent `rex` processes with a
# fixed sleep between them: a slow paste let Enter land before the text (a dropped
# submit) and a multiline payload could be split by the program's own newline handling.
# A Rex server that supports `send --submit` takes text and Enter in one call instead.
# Every test here fakes `subprocess.run`: none depends on a live Rex session.


class _FakeRex:
    """A fake `rex` CLI. `version` is what `rex --version` prints; `submit` is whether
    `send --submit` is accepted. Every call is recorded as `(argv, kwargs)`."""

    def __init__(self, *, version: str = "", submit: bool = True, missing: bool = False) -> None:
        self.version = version
        self.submit = submit
        self.missing = missing
        self.calls: list[tuple[list[str], dict]] = []

    def __call__(self, argv, **kwargs):
        import subprocess as _sp

        argv = list(argv)
        self.calls.append((argv, dict(kwargs)))
        if self.missing:
            raise FileNotFoundError("rex")
        if argv == ["rex", "--version"]:
            return _sp.CompletedProcess(argv, 0, self.version, "")
        if "--submit" in argv and not self.submit:
            # What a CLI prints for a flag it does not know: a usage error; nothing was typed.
            return _sp.CompletedProcess(
                argv, 2, "", "error: unexpected argument '--submit' found\nUsage: rex send [OPTIONS] <TEXT>\n"
            )
        return _sp.CompletedProcess(argv, 0, "", "")


def _live_inventory() -> dict:
    return {
        "available": True,
        "session": "founder",
        "targets": [
            {
                "target_name": "session-a:agy",
                "window_label": "session-a",
                "block_id": "demo-agy",
                "app": "antigravity",
                "state": "idle",
            }
        ],
    }


def _patched_pane_input(monkeypatch, fake: _FakeRex):
    """`pane_input` against the synthetic inventory and `fake`, with the capability cache cleared."""
    from amaryl import config as _config

    monkeypatch.setattr(rexapi, "_REX_SUBMIT_CAPABLE", None)
    monkeypatch.setattr(rexapi.subprocess, "run", fake)
    return lambda **kw: rexapi.pane_input(
        _config.BoardConfig(demo=False), "session-a:agy", inventory=_live_inventory(), **kw
    )


def _pane_calls(fake: _FakeRex) -> list[list[str]]:
    """The calls that reached the pane: everything but the `rex --version` probe."""
    return [argv for argv, _ in fake.calls if argv != ["rex", "--version"]]


def test_pane_input_uses_one_atomic_submit_call_on_a_capable_rex(monkeypatch) -> None:
    fake = _FakeRex(version="rex 1.0.2\n")
    send = _patched_pane_input(monkeypatch, fake)

    assert send(text="ship it")["ok"] is True

    # Exactly one call reaches the pane, and it is the atomic one: text and submit together.
    assert _pane_calls(fake) == [
        ["rex", "--autostart=false", "send", "--submit", "-s", "founder", "-b", "demo-agy", "ship it"]
    ]
    # The response names the path, so a live readback can prove which one ran.
    assert send(text="ship it") == {"ok": True, "target": "session-a:agy", "method": "submit"}


def test_pane_input_atomic_submit_keeps_multiline_payloads_whole(monkeypatch) -> None:
    fake = _FakeRex(version="Rex Server 1.0.2-preview.3\n")
    send = _patched_pane_input(monkeypatch, fake)
    text = "first line\n\n- item two\n\tindented third"

    assert send(text=text)["ok"] is True

    ((pane_argv, kwargs),) = [c for c in fake.calls if c[0] != ["rex", "--version"]]
    assert pane_argv[-1] == text  # embedded newlines, the blank line and tabs: one argv element, verbatim
    assert pane_argv[3] == "--submit"
    # No shell, so nothing in the text can be read as a flag or a command.
    assert kwargs.get("shell") in (None, False)
    # Nothing is sent a second time: no separate Enter, no retry through the two-step path.
    assert sum(1 for argv in _pane_calls(fake) if "send-key" in argv) == 0


def test_pane_input_empty_text_is_a_bare_atomic_enter(monkeypatch) -> None:
    """Empty text is a bare Enter through the same single call: `--submit` with no text
    argument, never an empty-string argument and never a separate `send-key Enter`."""
    fake = _FakeRex(version="rex 1.0.2\n")
    send = _patched_pane_input(monkeypatch, fake)

    assert send(text="")["ok"] is True

    assert _pane_calls(fake) == [
        ["rex", "--autostart=false", "send", "--submit", "-s", "founder", "-b", "demo-agy"],
    ]


def test_pane_input_whitespace_only_text_is_typed_verbatim(monkeypatch) -> None:
    """Whitespace is something the composer typed (a deliberate blank line, say): it is
    the text argument, not treated as empty."""
    fake = _FakeRex(version="rex 1.0.2\n")
    send = _patched_pane_input(monkeypatch, fake)

    assert send(text="   \n")["ok"] is True

    assert _pane_calls(fake) == [
        ["rex", "--autostart=false", "send", "--submit", "-s", "founder", "-b", "demo-agy", "   \n"],
    ]


def test_pane_input_press_enter_false_sends_text_without_submitting(monkeypatch) -> None:
    fake = _FakeRex(version="rex 1.0.2\n")
    send = _patched_pane_input(monkeypatch, fake)

    assert send(text="draft only", press_enter=False)["ok"] is True

    ((pane_argv, _),) = [c for c in fake.calls if c[0] != ["rex", "--version"]]
    assert pane_argv == ["rex", "--autostart=false", "send", "-s", "founder", "-b", "demo-agy", "draft only"]


def test_pane_input_truncates_text_before_the_atomic_submit(monkeypatch) -> None:
    """The 4000-character composer bound holds on the atomic path too."""
    fake = _FakeRex(version="rex 1.0.2\n")
    send = _patched_pane_input(monkeypatch, fake)

    assert send(text="x" * 5000)["ok"] is True

    ((pane_argv, _),) = [c for c in fake.calls if c[0] != ["rex", "--version"]]
    assert len(pane_argv[-1]) == 4000


@pytest.mark.parametrize(
    "version",
    [
        "rex 1.0.2\n",
        "rex 1.0.2 (built 2026-12-20)\n",
        "Rex Server 1.0.2-preview.1\n",
        "rex version 1.0.2-preview.3+abc123\n",
        "1.0.2\n",
        "rex 1.1.0\n",
        "rex 2.0.0\n",
    ],
)
def test_rex_supports_atomic_submit_on_1_0_2_or_newer(monkeypatch, version: str) -> None:
    fake = _FakeRex(version=version)
    _patched_pane_input(monkeypatch, fake)
    assert rexapi.rex_supports_atomic_submit() is True
    assert [argv for argv, _ in fake.calls] == [["rex", "--version"]]


@pytest.mark.parametrize(
    "version",
    [
        "rex 1.0.1\n",  # the installed server may still be 1.0.1
        "rex 1.0.1-preview.9\n",
        "rex 1.0.0\n",
        "rex 0.9.14\n",
        "rex 1.0\n",
        "rex 1\n",
        "rex dev\n",  # no version in the output at all
        "",
        "not-a-version 9\n",
        "rex 1.0.1.9999\n",  # a fourth part is not a bump to 1.0.2
        "rex 0.10.2\n",  # 0.10 < 1.0: minor 10 does not outrank major 1
    ],
)
def test_rex_does_not_report_atomic_submit_before_1_0_2_or_without_a_version(monkeypatch, version: str) -> None:
    fake = _FakeRex(version=version)
    _patched_pane_input(monkeypatch, fake)
    assert rexapi.rex_supports_atomic_submit() is False


def test_rex_supports_atomic_submit_is_false_without_a_rex_binary(monkeypatch) -> None:
    fake = _FakeRex(missing=True)
    _patched_pane_input(monkeypatch, fake)
    assert rexapi.rex_supports_atomic_submit() is False


def test_rex_supports_atomic_submit_probes_the_version_once_per_process(monkeypatch) -> None:
    fake = _FakeRex(version="rex 1.0.2\n")
    _patched_pane_input(monkeypatch, fake)

    assert rexapi.rex_supports_atomic_submit() is True
    assert rexapi.rex_supports_atomic_submit() is True
    assert [argv for argv, _ in fake.calls] == [["rex", "--version"]]


def test_pane_input_falls_back_to_send_then_enter_on_an_older_rex(monkeypatch) -> None:
    fake = _FakeRex(version="rex 1.0.1\n", submit=False)
    send = _patched_pane_input(monkeypatch, fake)

    result = send(text="hello")
    assert result["ok"] is True

    # The existing behaviour, unchanged: paste, then a separate Enter key.
    assert _pane_calls(fake) == [
        ["rex", "--autostart=false", "send", "-s", "founder", "-b", "demo-agy", "hello"],
        ["rex", "--autostart=false", "send-key", "-s", "founder", "-b", "demo-agy", "Enter"],
    ]
    assert result == {"ok": True, "target": "session-a:agy", "method": "send-enter"}


def test_pane_input_falls_back_when_a_newer_rex_rejects_submit_and_nothing_was_typed(monkeypatch) -> None:
    """1.0.2 by version but `--submit` refused (a build without the flag): the refusal
    is a usage error that typed nothing, so the text still goes out through the two-step path."""
    fake = _FakeRex(version="rex 1.0.2\n", submit=False)
    send = _patched_pane_input(monkeypatch, fake)

    assert send(text="hello")["ok"] is True

    calls = _pane_calls(fake)
    assert calls[0][3] == "--submit"  # tried atomically first
    assert calls[1:] == [
        ["rex", "--autostart=false", "send", "-s", "founder", "-b", "demo-agy", "hello"],
        ["rex", "--autostart=false", "send-key", "-s", "founder", "-b", "demo-agy", "Enter"],
    ]
    # The refusal is remembered: the next send goes straight to the two-step path, once.
    fake.calls.clear()
    assert send(text="again")["ok"] is True
    assert rexapi.rex_supports_atomic_submit() is False
    assert _pane_calls(fake) == [
        ["rex", "--autostart=false", "send", "-s", "founder", "-b", "demo-agy", "again"],
        ["rex", "--autostart=false", "send-key", "-s", "founder", "-b", "demo-agy", "Enter"],
    ]


def test_pane_input_does_not_resend_when_the_atomic_submit_fails_after_running(monkeypatch) -> None:
    """A failure that is not a usage refusal (the command ran, then timed out) may already
    have typed the text: report it and never send the same text a second time."""
    import subprocess as _sp

    class _TimedOut(_FakeRex):
        def __call__(self, argv, **kwargs):
            argv = list(argv)
            self.calls.append((argv, dict(kwargs)))
            if argv == ["rex", "--version"]:
                return _sp.CompletedProcess(argv, 0, "rex 1.0.2\n", "")
            raise _sp.TimeoutExpired(argv, 4)

    fake = _TimedOut()
    send = _patched_pane_input(monkeypatch, fake)

    result = send(text="hello")

    assert result["ok"] is False
    assert result["detail"].startswith("Rex send failed")
    assert _pane_calls(fake) == [["rex", "--autostart=false", "send", "--submit", "-s", "founder", "-b", "demo-agy", "hello"]]


def test_pane_input_does_not_resend_when_the_atomic_submit_fails_with_a_non_usage_error(monkeypatch) -> None:
    """A non-zero exit that is not the unknown-flag usage error: the text may be in the
    pane already, so the two-step path is not tried."""
    import subprocess as _sp

    class _Refused(_FakeRex):
        def __call__(self, argv, **kwargs):
            argv = list(argv)
            self.calls.append((argv, dict(kwargs)))
            if argv == ["rex", "--version"]:
                return _sp.CompletedProcess(argv, 0, "rex 1.0.2\n", "")
            return _sp.CompletedProcess(argv, 1, "", "error: session not found")

    fake = _Refused()
    send = _patched_pane_input(monkeypatch, fake)

    result = send(text="hello")

    assert result["ok"] is False
    assert "session not found" in result["detail"]
    assert len(_pane_calls(fake)) == 1


def test_pane_input_key_path_is_unchanged_and_allowlisted(monkeypatch) -> None:
    fake = _FakeRex(version="rex 1.0.2\n")
    send = _patched_pane_input(monkeypatch, fake)

    assert send(key="C-c") == {"ok": True, "target": "session-a:agy", "key": "C-c", "method": "key"}
    assert send(key="Enter")["ok"] is True
    assert send(key="C-w")["ok"] is False  # not allowlisted: nothing runs

    # Keys keep their own path: a plain send-key, no version probe and no submit flag.
    assert [argv for argv, _ in fake.calls] == [
        ["rex", "--autostart=false", "send-key", "-s", "founder", "-b", "demo-agy", "C-c"],
        ["rex", "--autostart=false", "send-key", "-s", "founder", "-b", "demo-agy", "Enter"],
    ]
