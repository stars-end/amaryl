"""Focused unit tests for sanitized Rex terminal HTML capture and input helpers."""

from __future__ import annotations

import subprocess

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


# What the real CLI prints for `rex version`: the release on the first line, then its
# build facts. (`rex --version` is NOT a flag it knows: see `_FakeRex`.)
REX_VERSION_OUTPUT = "rex 1.0.2\ncommit: 9f3c1ab\nbuilt: 2026-12-20\n"


class _FakeRex:
    """A fake `rex` CLI with the real one's shape. `version` is what `rex version`
    prints; `submit` is whether `send --submit` is accepted. `rex --version` is refused
    the way the real CLI refuses a flag it does not know (exit 2, no version), so a probe
    that still relies on it cannot pass by accident. Every call is recorded as
    `(argv, kwargs)`."""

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
        if argv == ["rex", "version"]:
            return _sp.CompletedProcess(argv, 0, self.version, "")
        if argv == ["rex", "--version"]:
            return _sp.CompletedProcess(argv, 2, "", "Error: unknown flag: --version\n")
        if "--submit" in argv and not self.submit:
            # The real CLI's wording for a flag it does not know (see `test_rex_supports_atomic_submit_asks_the_version_subcommand_not_the_flag`):
            # a usage error; nothing was typed.
            return _sp.CompletedProcess(argv, 2, "", "Error: unknown flag: --submit\n")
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
    """The calls that reached the pane: everything but the `rex version` probe."""
    return [argv for argv, _ in fake.calls if argv != ["rex", "version"]]


def test_pane_input_uses_one_atomic_submit_call_on_a_capable_rex(monkeypatch) -> None:
    fake = _FakeRex(version="rex 1.0.2\n")
    send = _patched_pane_input(monkeypatch, fake)

    assert send(text="ship it")["ok"] is True

    # Exactly one call reaches the pane, and it is the atomic one: text and submit together.
    assert _pane_calls(fake) == [
        ["rex", "--autostart=false", "send", "--submit", "-s", "founder", "-b", "demo-agy", "--", "ship it"]
    ]
    # The version probe is the real CLI's subcommand, never the flag it refuses.
    assert [argv for argv, _ in fake.calls][:1] == [["rex", "version"]]
    # The response names the path, so a live readback can prove which one ran.
    assert send(text="ship it") == {"ok": True, "target": "session-a:agy", "method": "submit"}


def test_pane_input_atomic_submit_keeps_multiline_payloads_whole(monkeypatch) -> None:
    fake = _FakeRex(version="Rex Server 1.0.2-preview.3\n")
    send = _patched_pane_input(monkeypatch, fake)
    text = "first line\n\n- item two\n\tindented third"

    assert send(text=text)["ok"] is True

    ((pane_argv, kwargs),) = [c for c in fake.calls if c[0] != ["rex", "version"]]
    assert pane_argv[-1] == text  # embedded newlines, the blank line and tabs: one argv element, verbatim
    assert pane_argv[3] == "--submit" and pane_argv[-2] == "--"
    # No shell, so nothing in the text can be read as a flag or a command.
    assert kwargs.get("shell") in (None, False)
    # Nothing is sent a second time: no separate Enter, no retry through the two-step path.
    assert sum(1 for argv in _pane_calls(fake) if "send-key" in argv) == 0


def test_pane_input_empty_text_is_a_bare_atomic_enter(monkeypatch) -> None:
    """Empty text is a bare Enter through the same single call: `--submit` with no text
    argument, never an empty-string argument and never a separate `send-key Enter`.

    With no text argument `rex send` reads its text from stdin, so the call must find
    stdin closed: with the server's stdin inherited it would sit and wait for EOF until
    the 4s timeout, and the Enter would never arrive."""
    fake = _FakeRex(version=REX_VERSION_OUTPUT)
    send = _patched_pane_input(monkeypatch, fake)

    assert send(text="")["ok"] is True

    ((pane_argv, kwargs),) = [c for c in fake.calls if c[0] != ["rex", "version"]]
    assert pane_argv == [
        "rex", "--autostart=false", "send", "--submit", "-s", "founder", "-b", "demo-agy",
    ]
    assert kwargs.get("stdin") == subprocess.DEVNULL
    # The empty send took the one-call path, not the two-step one.
    assert not any("send-key" in argv for argv, _ in fake.calls)


def test_pane_input_never_leaves_rex_waiting_on_stdin(monkeypatch) -> None:
    """Every call that reaches a pane closes stdin: an empty two-step Enter on an older
    Rex, a text-only send, and a control key all run the same `rex send` family, and none
    of them should be able to block on a stdin that never reaches EOF."""
    older = _FakeRex(version="rex 1.0.1\ncommit: 1a2b3c4\nbuilt: 2026-11-02\n", submit=False)
    send = _patched_pane_input(monkeypatch, older)

    assert send(text="")["ok"] is True  # the older Rex: a bare Enter through send-key
    assert send(text="draft only", press_enter=False)["ok"] is True
    assert send(key="C-c")["ok"] is True

    pane_calls = [c for c in older.calls if c[0] != ["rex", "version"]]
    assert len(pane_calls) == 3
    assert all(kwargs.get("stdin") == subprocess.DEVNULL for _, kwargs in pane_calls)


def test_pane_input_whitespace_only_text_is_typed_verbatim(monkeypatch) -> None:
    """Whitespace is something the composer typed (a deliberate blank line, say): it is
    the text argument, not treated as empty."""
    fake = _FakeRex(version=REX_VERSION_OUTPUT)
    send = _patched_pane_input(monkeypatch, fake)

    assert send(text="   \n")["ok"] is True

    assert _pane_calls(fake) == [
        ["rex", "--autostart=false", "send", "--submit", "-s", "founder", "-b", "demo-agy", "--", "   \n"],
    ]


def test_pane_input_press_enter_false_sends_text_without_submitting(monkeypatch) -> None:
    fake = _FakeRex(version=REX_VERSION_OUTPUT)
    send = _patched_pane_input(monkeypatch, fake)

    assert send(text="draft only", press_enter=False)["ok"] is True

    ((pane_argv, _),) = [c for c in fake.calls if c[0] != ["rex", "version"]]
    assert pane_argv == [
        "rex", "--autostart=false", "send", "-s", "founder", "-b", "demo-agy", "--", "draft only",
    ]


def test_pane_input_truncates_text_before_the_atomic_submit(monkeypatch) -> None:
    """The 4000-character composer bound holds on the atomic path too."""
    fake = _FakeRex(version=REX_VERSION_OUTPUT)
    send = _patched_pane_input(monkeypatch, fake)

    assert send(text="x" * 5000)["ok"] is True

    ((pane_argv, _),) = [c for c in fake.calls if c[0] != ["rex", "version"]]
    assert pane_argv[-2] == "--" and len(pane_argv[-1]) == 4000


@pytest.mark.parametrize(
    "version",
    [
        REX_VERSION_OUTPUT,  # the real `rex version`: release, commit, build date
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
    # The real CLI's subcommand, asked once; `--version`, which it refuses, is never tried
    # once the subcommand has answered.
    assert [argv for argv, _ in fake.calls] == [["rex", "version"]]


@pytest.mark.parametrize(
    "version",
    [
        "rex 1.0.1\ncommit: 1a2b3c4\nbuilt: 2026-11-02\n",  # the installed server may still be 1.0.1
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


def test_rex_version_reads_the_real_subcommands_output() -> None:
    """`rex version` prints the release first and its build facts after it; the release
    is the version, whichever line a build fact lands on."""
    assert rexapi.rex_version(REX_VERSION_OUTPUT) == (1, 0, 2)
    assert rexapi.rex_version("rex 1.0.1\ncommit: 1a2b3c4\nbuilt: 2026-11-02\n") == (1, 0, 1)
    assert rexapi.rex_version("rex dev\ncommit: 1a2b3c4\nbuilt: 2026-11-02\n") is None
    # Only the release line is read: a build fact shaped like a version (a dotted build
    # date) must not turn a dev build into a "newer" one.
    assert rexapi.rex_version("rex dev\ncommit: 1a2b3c4\nbuilt: 2026.12.20\n") is None


def test_rex_supports_atomic_submit_asks_the_version_subcommand_not_the_flag(monkeypatch) -> None:
    """The regression this guards: the probe used to run `rex --version`, which the real
    CLI refuses (`Error: unknown flag: --version`, exit 2, no version). The capability
    then stayed False on every real Rex and the atomic submit never activated. `rex version`
    is the subcommand that answers."""
    fake = _FakeRex(version=REX_VERSION_OUTPUT)
    _patched_pane_input(monkeypatch, fake)

    assert rexapi.rex_supports_atomic_submit() is True
    assert [argv for argv, _ in fake.calls] == [["rex", "version"]]


def test_rex_supports_atomic_submit_falls_back_to_the_version_flag_only_when_the_subcommand_fails(
    monkeypatch,
) -> None:
    """A build without the `version` subcommand (older or differently built) is still asked
    for `--version`; a version found there counts, and nothing is tried a third time."""
    import subprocess as _sp

    class _NoVersionSubcommand(_FakeRex):
        def __call__(self, argv, **kwargs):
            argv = list(argv)
            if argv == ["rex", "version"]:
                self.calls.append((argv, dict(kwargs)))
                return _sp.CompletedProcess(argv, 1, "", "Error: unknown command \"version\"\n")
            return super().__call__(argv, **kwargs)

    class _FlagPrintsVersion(_NoVersionSubcommand):
        def __call__(self, argv, **kwargs):
            argv = list(argv)
            if argv == ["rex", "--version"]:
                self.calls.append((argv, dict(kwargs)))
                return _sp.CompletedProcess(argv, 0, "rex 1.0.2\n", "")
            return super().__call__(argv, **kwargs)

    refuses_both = _NoVersionSubcommand(version=REX_VERSION_OUTPUT)
    _patched_pane_input(monkeypatch, refuses_both)
    assert rexapi.rex_supports_atomic_submit() is False
    assert [argv for argv, _ in refuses_both.calls] == [["rex", "version"], ["rex", "--version"]]

    flag_answers = _FlagPrintsVersion()
    _patched_pane_input(monkeypatch, flag_answers)
    assert rexapi.rex_supports_atomic_submit() is True
    assert [argv for argv, _ in flag_answers.calls] == [["rex", "version"], ["rex", "--version"]]


def test_rex_supports_atomic_submit_ignores_a_version_the_subcommand_prints_while_failing(monkeypatch) -> None:
    """Only a `rex version` that exits 0 is believed: a build that prints a release line on
    its way to an error has not said which server is running."""
    import subprocess as _sp

    class _FailsWithVersion(_FakeRex):
        def __call__(self, argv, **kwargs):
            argv = list(argv)
            if argv == ["rex", "version"]:
                self.calls.append((argv, dict(kwargs)))
                return _sp.CompletedProcess(argv, 1, "rex 1.0.2\n", "Error: server not running\n")
            return super().__call__(argv, **kwargs)

    fake = _FailsWithVersion()
    _patched_pane_input(monkeypatch, fake)
    assert rexapi.rex_supports_atomic_submit() is False
    assert rexapi._REX_SUBMIT_CAPABLE is False  # settled, not left to be asked again per send


def test_rex_supports_atomic_submit_is_false_without_a_rex_binary(monkeypatch) -> None:
    fake = _FakeRex(missing=True)
    _patched_pane_input(monkeypatch, fake)
    assert rexapi.rex_supports_atomic_submit() is False


def test_rex_supports_atomic_submit_probes_the_version_once_per_process(monkeypatch) -> None:
    fake = _FakeRex(version=REX_VERSION_OUTPUT)
    _patched_pane_input(monkeypatch, fake)

    assert rexapi.rex_supports_atomic_submit() is True
    assert rexapi.rex_supports_atomic_submit() is True
    assert [argv for argv, _ in fake.calls] == [["rex", "version"]]


def test_pane_input_falls_back_to_send_then_enter_on_an_older_rex(monkeypatch) -> None:
    fake = _FakeRex(version="rex 1.0.1\ncommit: 1a2b3c4\nbuilt: 2026-11-02\n", submit=False)
    send = _patched_pane_input(monkeypatch, fake)

    result = send(text="hello")
    assert result["ok"] is True

    # The existing behaviour, unchanged: paste, then a separate Enter key.
    assert _pane_calls(fake) == [
        ["rex", "--autostart=false", "send", "-s", "founder", "-b", "demo-agy", "--", "hello"],
        ["rex", "--autostart=false", "send-key", "-s", "founder", "-b", "demo-agy", "Enter"],
    ]
    assert result == {"ok": True, "target": "session-a:agy", "method": "send-enter"}


def test_pane_input_falls_back_when_a_newer_rex_rejects_submit_and_nothing_was_typed(monkeypatch) -> None:
    """1.0.2 by version but `--submit` refused (a build without the flag): the refusal
    is a usage error that typed nothing, so the text still goes out through the two-step path."""
    fake = _FakeRex(version=REX_VERSION_OUTPUT, submit=False)
    send = _patched_pane_input(monkeypatch, fake)

    assert send(text="hello")["ok"] is True

    calls = _pane_calls(fake)
    assert calls[0][3] == "--submit"  # tried atomically first
    assert calls[1:] == [
        ["rex", "--autostart=false", "send", "-s", "founder", "-b", "demo-agy", "--", "hello"],
        ["rex", "--autostart=false", "send-key", "-s", "founder", "-b", "demo-agy", "Enter"],
    ]
    # The refusal is remembered: the next send goes straight to the two-step path, once.
    fake.calls.clear()
    assert send(text="again")["ok"] is True
    assert rexapi.rex_supports_atomic_submit() is False
    assert _pane_calls(fake) == [
        ["rex", "--autostart=false", "send", "-s", "founder", "-b", "demo-agy", "--", "again"],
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
            if argv == ["rex", "version"]:
                return _sp.CompletedProcess(argv, 0, REX_VERSION_OUTPUT, "")
            raise _sp.TimeoutExpired(argv, 4)

    fake = _TimedOut()
    send = _patched_pane_input(monkeypatch, fake)

    result = send(text="hello")

    assert result["ok"] is False
    assert result["detail"].startswith("Rex send failed")
    assert _pane_calls(fake) == [
        ["rex", "--autostart=false", "send", "--submit", "-s", "founder", "-b", "demo-agy", "--", "hello"]
    ]


def test_pane_input_does_not_resend_when_the_atomic_submit_fails_with_a_non_usage_error(monkeypatch) -> None:
    """A non-zero exit that is not the unknown-flag usage error: the text may be in the
    pane already, so the two-step path is not tried."""
    import subprocess as _sp

    class _Refused(_FakeRex):
        def __call__(self, argv, **kwargs):
            argv = list(argv)
            self.calls.append((argv, dict(kwargs)))
            if argv == ["rex", "version"]:
                return _sp.CompletedProcess(argv, 0, REX_VERSION_OUTPUT, "")
            return _sp.CompletedProcess(argv, 1, "", "error: session not found")

    fake = _Refused()
    send = _patched_pane_input(monkeypatch, fake)

    result = send(text="hello")

    assert result["ok"] is False
    assert "session not found" in result["detail"]
    assert len(_pane_calls(fake)) == 1


@pytest.mark.parametrize(
    "message",
    [
        "--force",  # a long flag Rex does not take: an unknown-flag error, or worse, one it does
        "-rf /",  # a short-flag cluster that reads as a command of its own
        "-",  # a bare dash
        "----",  # dashes past the separator
        "\n--submit",  # a leading newline keeps the text from being a flag even without `--`
    ],
)
@pytest.mark.parametrize("path", ["submit", "send-enter"])
def test_pane_input_passes_a_message_that_starts_with_a_dash_as_text(monkeypatch, message: str, path: str) -> None:
    """`--` ends the flags before the text, on both paths: a message that begins with `-`
    is typed into the pane instead of being read as an option. Without it `rex send
    --submit -s founder -b demo-agy --force` would be a command, not a message."""
    fake = _FakeRex(
        version=REX_VERSION_OUTPUT if path == "submit" else "rex 1.0.1\n",
        submit=path == "submit",
    )
    send = _patched_pane_input(monkeypatch, fake)

    assert send(text=message) == {"ok": True, "target": "session-a:agy", "method": path}

    sent = _pane_calls(fake)
    # One send carries the text, and on the two-step path exactly one Enter follows it.
    (send_argv,) = [argv for argv in sent if argv[2] == "send"]
    assert len(sent) == (1 if path == "submit" else 2)
    if path == "send-enter":
        assert sent[1][2] == "send-key" and sent[1][-1] == "Enter"
    # The separator sits right before the text, after every option Rex is given.
    assert send_argv[-2:] == ["--", message]
    assert "--" not in send_argv[:-2]


def test_pane_input_key_path_is_unchanged_and_allowlisted(monkeypatch) -> None:
    fake = _FakeRex(version=REX_VERSION_OUTPUT)
    send = _patched_pane_input(monkeypatch, fake)

    assert send(key="C-c") == {"ok": True, "target": "session-a:agy", "key": "C-c", "method": "key"}
    assert send(key="Enter")["ok"] is True
    assert send(key="C-w")["ok"] is False  # not allowlisted: nothing runs

    # Keys keep their own path: a plain send-key, no version probe and no submit flag.
    assert [argv for argv, _ in fake.calls] == [
        ["rex", "--autostart=false", "send-key", "-s", "founder", "-b", "demo-agy", "C-c"],
        ["rex", "--autostart=false", "send-key", "-s", "founder", "-b", "demo-agy", "Enter"],
    ]


def _guarded_pane_input(
    monkeypatch,
    fake: _FakeRex,
    live_targets: list[dict],
    *,
    live_session: str = "founder",
    inventory: dict | None = None,
):
    from amaryl import config as _config

    monkeypatch.setattr(rexapi, "_REX_SUBMIT_CAPABLE", None)
    monkeypatch.setattr(rexapi.subprocess, "run", fake)
    monkeypatch.setattr(
        rexapi,
        "review_targets",
        lambda _cfg: {"available": True, "session": live_session, "targets": live_targets},
    )
    cached = inventory if inventory is not None else _live_inventory()
    return lambda **kw: rexapi.pane_input(
        _config.BoardConfig(demo=False), "session-a:agy", inventory=cached, **kw
    )


def test_pane_input_guard_refuses_blocked_exited_and_pid_changed_panes(monkeypatch) -> None:
    fake = _FakeRex(version=REX_VERSION_OUTPUT)
    live = [{
        "target_name": "session-a:agy",
        "app": "antigravity",
        "block_id": "demo-agy",
        "state": "idle",
        "pid": 4242,
    }]
    send = _guarded_pane_input(monkeypatch, fake, live)

    # Matching expected state and PID allows the paste.
    ok = send(text="hello", expected_state="idle", expected_pid=4242)
    assert ok["ok"] is True
    assert len(_pane_calls(fake)) == 1
    fake.calls.clear()

    # Blocked/permission state refuses with a structured conflict and types nothing.
    live[0].update(state="blocked", pid=4242)
    blocked = send(text="hello", expected_state="idle", expected_pid=4242)
    assert blocked["ok"] is False
    assert blocked["conflict"] is True
    assert blocked["status"] == 409
    assert blocked["conflict_type"] == "pane_blocked"
    assert blocked["live_state"] == "blocked"
    assert blocked["draft_preserved"] is True
    assert _pane_calls(fake) == []

    # A permission attention flag is also a blocked pane.
    live[0].update(state="working", needs_attention="permission")
    attention = send(text="hello", expected_state="working")
    assert attention["conflict"] is True
    assert attention["conflict_type"] == "pane_blocked"
    assert _pane_calls(fake) == []

    # Exited pane (missing from the fresh inventory) refuses.
    live.clear()
    exited = send(text="hello", expected_state="idle", expected_pid=4242)
    assert exited["conflict"] is True and exited["conflict_type"] == "pane_exited"
    assert _pane_calls(fake) == []

    # PID/process change refuses even when the state string matches.
    live.append({
        "target_name": "session-a:agy",
        "app": "antigravity",
        "block_id": "demo-agy",
        "state": "idle",
        "pid": 9001,
    })
    changed = send(text="hello", expected_state="idle", expected_pid=4242)
    assert changed["conflict"] is True and changed["conflict_type"] == "pane_pid_changed"
    assert changed["live_pid"] == 9001
    assert _pane_calls(fake) == []

    # State shift with the same PID refuses with a state conflict.
    live[0]["state"] = "working"
    shifted = send(text="hello", expected_state="idle", expected_pid=9001)
    assert shifted["conflict"] is True and shifted["conflict_type"] == "pane_state_changed"
    assert _pane_calls(fake) == []

    # Legacy callers that omit the guard fields keep working even if the live pane is busy.
    live[0]["state"] = "blocked"
    legacy = send(text="hello")
    assert legacy["ok"] is True
    assert len(_pane_calls(fake)) == 1


def test_pane_input_api_forwards_guard_fields_and_returns_409_conflict(monkeypatch) -> None:
    from fastapi.testclient import TestClient
    from amaryl.web.server import create_app

    cfg = config.BoardConfig(demo=True)
    seen: list[dict] = []

    def fake_pane_input(_cfg, target, **kwargs):
        seen.append({"target": target, **kwargs})
        if kwargs.get("expected_state") == "idle" and kwargs.get("expected_pid") == 4242:
            return {
                "ok": False,
                "conflict": True,
                "status": 409,
                "conflict_type": "pane_blocked",
                "detail": "Live pane is blocked.",
                "target": target,
                "draft_preserved": True,
            }
        return {"ok": True, "target": target, "method": "submit"}

    monkeypatch.setattr(rexapi, "pane_input", fake_pane_input)
    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    client = TestClient(app)

    resp = client.post(
        "/api/pane-input/session-a:agy",
        json={"text": "draft to keep", "expected_state": "idle", "expected_pid": 4242},
    )
    assert resp.status_code == 409
    body = resp.json()
    assert body["conflict"] is True and body["draft_preserved"] is True
    assert body["conflict_type"] == "pane_blocked"
    (call,) = seen
    assert call["expected_state"] == "idle" and call["expected_pid"] == 4242

    # Omitting the guard fields keeps the legacy request shape and 200 path.
    seen.clear()
    legacy = client.post("/api/pane-input/session-a:agy", json={"text": "hi"})
    assert legacy.status_code == 200
    (legacy_call,) = seen
    assert "expected_state" not in legacy_call and "expected_pid" not in legacy_call


def test_pane_input_guard_refuses_when_live_probe_is_unreadable(monkeypatch) -> None:
    fake = _FakeRex(version=REX_VERSION_OUTPUT)
    send = _guarded_pane_input(monkeypatch, fake, [])
    monkeypatch.setattr(
        rexapi,
        "review_targets",
        lambda _cfg: {
            "available": True,
            "session": "founder",
            "targets": [{
                "target_name": "session-a:agy",
                "app": "antigravity",
                "block_id": "demo-agy",
                "state": "idle",
                "stale": True,
                "last_seen_at": "2026-12-01T12:00:00Z",
            }],
            "rex_source": {"state": "degraded", "degraded": True},
        },
    )
    result = send(text="hello", expected_state="idle", expected_pid=4242)
    assert result["ok"] is False
    assert result["conflict"] is True
    assert result["conflict_type"] == "pane_unreadable"
    assert _pane_calls(fake) == []


def test_pane_input_guard_pastes_using_the_fresh_live_session_and_block(monkeypatch) -> None:
    fake = _FakeRex(version=REX_VERSION_OUTPUT)
    live = [{
        "target_name": "session-a:agy",
        "app": "antigravity",
        "block_id": "fresh-block",
        "state": "idle",
        "pid": 4242,
    }]
    send = _guarded_pane_input(monkeypatch, fake, live, live_session="fresh-session")

    ok = send(text="fresh hello", expected_state="idle", expected_pid=4242)
    assert ok["ok"] is True
    (pane_argv,) = _pane_calls(fake)
    assert pane_argv == [
        "rex", "--autostart=false", "send", "--submit",
        "-s", "fresh-session", "-b", "fresh-block", "--", "fresh hello",
    ]
    assert "founder" not in pane_argv and "demo-agy" not in pane_argv


def test_pane_input_guard_reports_exited_pane_even_when_cached_inventory_is_stale(monkeypatch) -> None:
    fake = _FakeRex(version=REX_VERSION_OUTPUT)
    cached = {"available": True, "session": "founder", "targets": []}
    send = _guarded_pane_input(monkeypatch, fake, [], inventory=cached)

    exited = send(text="draft to keep", expected_state="idle", expected_pid=4242)
    assert exited["ok"] is False
    assert exited["conflict"] is True
    assert exited["status"] == 409
    assert exited["draft_preserved"] is True
    assert exited["conflict_type"] == "pane_exited"
    assert _pane_calls(fake) == []


def test_pane_input_api_returns_409_when_guarded_pane_exited(tmp_path, monkeypatch) -> None:
    from fastapi.testclient import TestClient
    from amaryl.web.server import create_app

    monkeypatch.setattr(rexapi, "_REX_SUBMIT_CAPABLE", None)
    monkeypatch.setattr(
        rexapi,
        "review_targets",
        lambda _cfg: {"available": True, "session": "founder", "targets": []},
    )
    cfg = config.BoardConfig(
        demo=False,
        state_dir=tmp_path / "state",
        alerts_dir=tmp_path / "alerts",
        web_webauthn_file=tmp_path / "webauthn.json",
        web_rp_id="board.example.com",
        web_origin="https://board.example.com",
        web_allowed_node_keys=["nodekey:founder-a"],
        web_local_only=True,
        web_local_token="local-tok",
        web_worker_pool_state=tmp_path / "no-worker-pool" / "hosts.json",
        web_session_pins_file=tmp_path / "no-pins",
        agy_enabled=False,
    )
    app = create_app(cfg, unsafe_demo_auth=False, start_poller=False)
    with TestClient(app) as client:
        resp = client.post(
            "/api/pane-input/session-a:agy",
            headers={"Authorization": "Bearer local-tok"},
            json={"text": "draft to keep", "expected_state": "idle", "expected_pid": 4242},
        )
    assert resp.status_code == 409
    body = resp.json()
    assert body["conflict"] is True and body["draft_preserved"] is True
    assert body["conflict_type"] == "pane_exited"
