"""Focused contracts for the trusted desktop-SSH session identity reader."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any

import pytest

from amaryl import session_identity


@pytest.fixture
def trusted_cli(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "opencode"
    version_dir = root / "2.4.2"
    version_dir.mkdir(parents=True)
    cli = version_dir / "opencode"
    cli.write_text("#!/bin/sh\n", encoding="utf-8")
    cli.chmod(0o755)
    monkeypatch.setattr(session_identity, "OPENCODE_ROOT", root)
    session_identity._CACHE.clear()
    return cli


def _oc(cli: Path, session_id: str = "ses_public_fixture") -> dict[str, Any]:
    return {
        "bin": str(cli),
        "server": "desktop-ssh",
        "is_desktop_ssh": True,
        "session_id": session_id,
    }


def test_read_native_session_uses_exact_id_api_request(
    trusted_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    captured: dict[str, object] = {}

    def fake_run(argv: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        captured["argv"] = argv
        captured["timeout"] = kwargs["timeout"]
        captured["capture_output"] = kwargs["capture_output"]
        captured["text"] = kwargs["text"]
        captured["check"] = kwargs["check"]
        return subprocess.CompletedProcess(
            argv,
            0,
            stdout=json.dumps(
                {
                    "data": {
                        "id": "ses_public_fixture",
                        "title": "Public fixture title",
                        "location": {
                            "directory": "/tmp/public-fixture",
                            "unused": "ignored",
                        },
                        "unused": "ignored",
                    }
                }
            ),
            stderr="",
        )

    monkeypatch.setattr(session_identity.subprocess, "run", fake_run)
    assert session_identity.read_native_session(
        _oc(trusted_cli), "ses_public_fixture"
    ) == {
        "session_title": "Public fixture title",
        "directory": "/tmp/public-fixture",
    }
    assert captured["argv"] == [
        str(trusted_cli),
        "api",
        "GET",
        "/api/session/ses_public_fixture",
    ]
    assert captured["timeout"] == 10
    assert captured["capture_output"] is True
    assert captured["text"] is True
    assert captured["check"] is False


def test_read_native_session_requires_exact_official_response_shape(
    trusted_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    payloads = [
        {
            "data": {
                "id": "ses_other_fixture",
                "title": "Fixture",
                "location": {"directory": "/tmp/fixture"},
            }
        },
        {
            "data": {
                "id": "ses_public_fixture",
                "title": "",
                "location": {"directory": "/tmp/fixture"},
            }
        },
        {
            "data": {
                "id": "ses_public_fixture",
                "title": "Fixture",
                "location": {"directory": ""},
            }
        },
        {
            "data": {
                "id": "ses_public_fixture",
                "title": "Fixture",
                "location": "/tmp/fixture",
            }
        },
        {"data": "not-an-object"},
        ["not-an-object"],
        {
            "data": {
                "id": "ses_public_fixture",
                "title": "Fixture",
                "directory": "/tmp/fixture",
            }
        },
    ]
    calls: list[list[str]] = []

    def fake_run(argv: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
        calls.append(argv)
        payload = payloads[len(calls) - 1]
        return subprocess.CompletedProcess(argv, 0, stdout=json.dumps(payload), stderr="")

    monkeypatch.setattr(session_identity.subprocess, "run", fake_run)
    for payload in payloads:
        session_identity._CACHE.clear()
        assert session_identity.read_native_session(_oc(trusted_cli), "ses_public_fixture") == {}, payload
    assert len(calls) == len(payloads)


def test_read_native_session_requires_exact_inventory_identity(
    trusted_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fail_run(*_args: object, **_kwargs: object) -> subprocess.CompletedProcess[str]:
        raise AssertionError("identity mismatch must not call the CLI")

    monkeypatch.setattr(session_identity.subprocess, "run", fail_run)
    valid_oc = _oc(trusted_cli)
    assert session_identity.read_native_session(valid_oc, "ses_other_fixture") == {}
    assert session_identity.read_native_session(
        {**valid_oc, "session_id": "ses_other_fixture"}, "ses_public_fixture"
    ) == {}
    assert session_identity.read_native_session(
        {**valid_oc, "server": "other"}, "ses_public_fixture"
    ) == {}
    assert session_identity.read_native_session(
        {**valid_oc, "is_desktop_ssh": False}, "ses_public_fixture"
    ) == {}


def test_read_native_session_rejects_untrusted_cli_paths(
    trusted_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fail_run(*_args: object, **_kwargs: object) -> subprocess.CompletedProcess[str]:
        raise AssertionError("untrusted paths must not call the CLI")

    monkeypatch.setattr(session_identity.subprocess, "run", fail_run)
    root = session_identity.OPENCODE_ROOT
    bad_version = root / "latest" / "opencode"
    bad_version.parent.mkdir(parents=True, exist_ok=True)
    bad_version.write_text("#!/bin/sh\n", encoding="utf-8")
    bad_version.chmod(0o755)
    outside = root.parent / "unmanaged-opencode"
    outside.write_text("#!/bin/sh\n", encoding="utf-8")
    outside.chmod(0o755)
    linked = trusted_cli.with_name("linked")
    linked.symlink_to(trusted_cli)

    inside_target = root / "2.4.3"
    inside_target.mkdir()
    linked_version = root / "2.4.4"
    linked_version.symlink_to(inside_target, target_is_directory=True)

    escaped = root.parent / "escaped-opencode"
    escaped.mkdir()
    escaped_cli = escaped / "opencode"
    escaped_cli.write_text("#!/bin/sh\n", encoding="utf-8")
    escaped_cli.chmod(0o755)
    escaped_version = root / "2.4.5"
    escaped_version.symlink_to(escaped, target_is_directory=True)

    raw_bins = [
        str(bad_version),
        str(outside),
        str(linked),
        str(trusted_cli.parent),
        str(linked_version / "opencode"),
        str(escaped_version / "opencode"),
        str(root / "2.4.2" / ".." / "escaped-opencode" / "opencode"),
    ]
    for raw_bin in raw_bins:
        assert session_identity.read_native_session(_oc(Path(raw_bin)), "ses_public_fixture") == {}

    for mode in (0o775, 0o707):
        trusted_cli.chmod(mode)
        assert session_identity.read_native_session(_oc(trusted_cli), "ses_public_fixture") == {}


def test_read_native_session_caches_one_sanitized_result(
    trusted_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[list[str]] = []

    def fake_run(argv: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
        calls.append(argv)
        return subprocess.CompletedProcess(
            argv,
            0,
            stdout=json.dumps(
                {
                    "data": {
                        "id": "ses_public_fixture",
                        "title": "Cached fixture",
                        "location": {"directory": "/tmp/cached-fixture"},
                    }
                }
            ),
            stderr="",
        )

    monkeypatch.setattr(session_identity.subprocess, "run", fake_run)
    expected = {"session_title": "Cached fixture", "directory": "/tmp/cached-fixture"}
    assert session_identity.read_native_session(_oc(trusted_cli), "ses_public_fixture") == expected
    assert session_identity.read_native_session(_oc(trusted_cli), "ses_public_fixture") == expected
    assert calls and len(calls) == 1


def test_read_native_session_caches_refusals_without_retry(
    trusted_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[list[str]] = []

    def fake_run(argv: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
        calls.append(argv)
        return subprocess.CompletedProcess(argv, 1, stdout="", stderr="native refusal")

    monkeypatch.setattr(session_identity.subprocess, "run", fake_run)
    assert session_identity.read_native_session(_oc(trusted_cli), "ses_public_fixture") == {}
    assert session_identity.read_native_session(_oc(trusted_cli), "ses_public_fixture") == {}
    assert calls and len(calls) == 1


def test_negative_cache_is_time_bounded(
    trusted_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[list[str]] = []
    clocks = iter((100.0, 105.0, 110.1))

    def fake_run(argv: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
        calls.append(argv)
        return subprocess.CompletedProcess(argv, 1, stdout="", stderr="native refusal")

    monkeypatch.setattr(session_identity.subprocess, "run", fake_run)
    monkeypatch.setattr(session_identity.time, "monotonic", lambda: next(clocks))
    assert session_identity.read_native_session(_oc(trusted_cli), "ses_public_fixture") == {}
    assert session_identity.read_native_session(_oc(trusted_cli), "ses_public_fixture") == {}
    assert session_identity.read_native_session(_oc(trusted_cli), "ses_public_fixture") == {}
    assert calls and len(calls) == 2


def test_negative_cache_is_entry_bounded(
    trusted_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(session_identity, "CACHE_MAX_ENTRIES", 2)

    def fake_run(argv: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
        return subprocess.CompletedProcess(argv, 1, stdout="", stderr="native refusal")

    monkeypatch.setattr(session_identity.subprocess, "run", fake_run)
    for index in range(4):
        session_id = f"ses_public_fixture_{index}"
        assert session_identity.read_native_session(_oc(trusted_cli, session_id), session_id) == {}
    assert len(session_identity._CACHE) <= 2
    assert all(result is None for _expires_at, result in session_identity._CACHE.values())


def test_read_native_session_ignores_wrong_inventory_type(
    trusted_cli: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fail_run(*_args: object, **_kwargs: object) -> subprocess.CompletedProcess[str]:
        raise AssertionError("invalid input must not call the CLI")

    monkeypatch.setattr(session_identity.subprocess, "run", fail_run)
    assert session_identity.read_native_session({"bin": str(trusted_cli)}, "ses_public_fixture") == {}
    assert session_identity.read_native_session({"bin": None}, "") == {}


def test_read_loopback_session_rejects_non_loopback_and_parses_official_shape(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    session_identity._CACHE.clear()
    pw_file = tmp_path / "password"
    pw_file.write_text("demo-secret\n", encoding="utf-8")

    # Non-loopback or malformed URLs must never make network calls
    def fail_open(*_args: object, **_kwargs: object):
        raise AssertionError("non-loopback URL must not be opened")

    monkeypatch.setattr(session_identity.urllib.request, "urlopen", fail_open)
    assert session_identity.read_loopback_session("https://remote.example:4096", "ses_demo", pw_file) == {}
    assert session_identity.read_loopback_session("http://10.0.0.1:4096", "ses_demo", pw_file) == {}
    assert session_identity.read_loopback_session("http://127.0.0.1:4096", "../bad", pw_file) == {}

    captured: dict[str, object] = {}

    class _FakeResp:
        def __enter__(self):
            return self
        def __exit__(self, *_exc):
            return False
        def read(self) -> bytes:
            return json.dumps({
                "data": {
                    "id": "ses_loopback1",
                    "title": "Lead Alpha",
                    "location": {"directory": "/tmp/lead-alpha"},
                }
            }).encode("utf-8")

    def fake_open(req, timeout=5):
        captured["url"] = req.full_url
        captured["auth"] = req.get_header("Authorization")
        captured["timeout"] = timeout
        return _FakeResp()

    monkeypatch.setattr(session_identity.urllib.request, "urlopen", fake_open)
    out = session_identity.read_loopback_session("http://127.0.0.1:4096", "ses_loopback1", pw_file)
    assert out == {"session_title": "Lead Alpha", "directory": "/tmp/lead-alpha"}
    assert captured["url"] == "http://127.0.0.1:4096/api/session/ses_loopback1"
    assert str(captured["auth"]).startswith("Basic ")


def test_list_loopback_workers_groups_active_and_recent_children(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    session_identity._WORKERS_CACHE.clear()
    pw_file = tmp_path / "password"
    pw_file.write_text("demo-secret\n", encoding="utf-8")

    # Non-loopback rejected
    assert session_identity.list_loopback_workers("https://remote.example:4096", {"ses_lead"}, pw_file) == {}

    class _Resp:
        def __init__(self, payload: object) -> None:
            self._payload = payload
        def __enter__(self):
            return self
        def __exit__(self, *_exc):
            return False
        def read(self) -> bytes:
            return json.dumps(self._payload).encode("utf-8")

    def fake_open(req, timeout=5):
        if req.full_url.endswith("/api/session/active"):
            return _Resp({"data": {"ses_w1": {"type": "running"}}})
        if req.full_url.endswith("/api/experimental/job"):
            return _Resp({"data": []})
        if req.full_url.endswith(("/api/permission", "/api/question")):
            return _Resp({"data": []})
        if req.full_url.endswith("/api/session"):
            return _Resp({
                "data": [
                    {
                        "id": "ses_w1",
                        "parentID": "ses_lead",
                        "title": "worker bd-demo1",
                        "metadata": {"bead": "bd-demo1"},
                        "time": {"updated": 200},
                    },
                    {
                        "id": "ses_w2",
                        "parentID": "ses_lead",
                        "title": "worker bd-demo2",
                        "metadata": {"bead": "bd-demo2"},
                        "time": {"updated": 100},
                    },
                    {
                        "id": "ses_other",
                        "parentID": "ses_unrelated",
                        "title": "worker bd-other",
                        "time": {"updated": 50},
                    },
                ]
            })
        raise AssertionError(f"unexpected url: {req.full_url}")

    monkeypatch.setattr(session_identity.urllib.request, "urlopen", fake_open)
    grouped = session_identity.list_loopback_workers("http://127.0.0.1:4096", {"ses_lead"}, pw_file)
    assert list(grouped.keys()) == ["ses_lead"]
    assert [w["session_id"] for w in grouped["ses_lead"]] == ["ses_w1", "ses_w2"]
    assert grouped["ses_lead"][0]["active"] is True
    assert grouped["ses_lead"][0]["bead"] == "bd-demo1"
    assert grouped["ses_lead"][1]["active"] is False
    assert grouped["ses_lead"][1]["bead"] == "bd-demo2"


def test_loopback_inventory_caches_404_on_legacy_v1_prompt_endpoints(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    session_identity._WORKERS_CACHE.clear()
    session_identity._V1_PROMPT_UNSUPPORTED_CACHE.clear()
    pw_file = tmp_path / "password"
    pw_file.write_text("demo-secret\n", encoding="utf-8")

    class _Resp:
        def __init__(self, payload: object) -> None:
            self._payload = payload
        def __enter__(self):
            return self
        def __exit__(self, *_exc):
            return False
        def read(self) -> bytes:
            return json.dumps(self._payload).encode("utf-8")

    calls: list[str] = []

    def fake_open(req, timeout=5):
        calls.append(req.full_url)
        if req.full_url.endswith(("/api/permission", "/api/question")):
            raise session_identity.urllib.error.HTTPError(
                req.full_url, 404, "Not Found", hdrs=None, fp=None
            )
        if req.full_url.endswith("/api/session/active"):
            return _Resp({"data": {}})
        if req.full_url.endswith("/api/experimental/job"):
            return _Resp({"data": []})
        if req.full_url.endswith("/api/session"):
            return _Resp({"data": []})
        raise AssertionError(f"unexpected url: {req.full_url}")

    monkeypatch.setattr(session_identity.urllib.request, "urlopen", fake_open)
    session_identity.list_loopback_workers("http://127.0.0.1:4096", {"ses_lead"}, pw_file)
    assert sum(1 for u in calls if u.endswith("/api/permission")) == 1
    assert sum(1 for u in calls if u.endswith("/api/question")) == 1

    # Bust inventory cache and poll again: 404 v1 endpoints must be skipped cleanly.
    session_identity._WORKERS_CACHE.clear()
    session_identity.list_loopback_workers("http://127.0.0.1:4096", {"ses_lead"}, pw_file)
    assert sum(1 for u in calls if u.endswith("/api/permission")) == 1
    assert sum(1 for u in calls if u.endswith("/api/question")) == 1


def test_list_loopback_workers_keeps_all_active_children_over_eight(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    session_identity._WORKERS_CACHE.clear()
    pw_file = tmp_path / "password"
    pw_file.write_text("demo-secret\n", encoding="utf-8")

    class _Resp:
        def __init__(self, payload: object) -> None:
            self._payload = payload
        def __enter__(self):
            return self
        def __exit__(self, *_exc):
            return False
        def read(self) -> bytes:
            return json.dumps(self._payload).encode("utf-8")

    sessions = [
        {
            "id": f"ses_a{i:02d}",
            "parentID": "ses_lead",
            "title": f"worker bd-a{i:02d}",
            "metadata": {"bead": f"bd-a{i:02d}"},
            "time": {"updated": 500 - i},
        }
        for i in range(12)
    ] + [
        {
            "id": f"ses_r{i:02d}",
            "parentID": "ses_lead",
            "title": f"worker bd-r{i:02d}",
            "metadata": {"bead": f"bd-r{i:02d}"},
            "time": {"updated": 100 - i},
        }
        for i in range(5)
    ]

    def fake_open(req, timeout=5):
        if req.full_url.endswith("/api/session/active"):
            return _Resp({"data": {f"ses_a{i:02d}": {"type": "running"} for i in range(12)}})
        if req.full_url.endswith("/api/experimental/job"):
            return _Resp({"data": []})
        if req.full_url.endswith(("/api/permission", "/api/question")):
            return _Resp({"data": []})
        if req.full_url.endswith("/api/session"):
            return _Resp({"data": sessions})
        raise AssertionError(f"unexpected url: {req.full_url}")

    monkeypatch.setattr(session_identity.urllib.request, "urlopen", fake_open)
    grouped = session_identity.list_loopback_workers("http://127.0.0.1:4096", {"ses_lead"}, pw_file)
    rows = grouped["ses_lead"]
    assert sum(1 for w in rows if w["active"]) == 12
    assert sum(1 for w in rows if not w["active"]) == 3
    assert len(rows) == 15


def test_loopback_inventory_unions_running_job_sessions_into_active_ids(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    session_identity._WORKERS_CACHE.clear()
    pw_file = tmp_path / "password"
    pw_file.write_text("demo-secret\n", encoding="utf-8")

    class _Resp:
        def __init__(self, payload: object) -> None:
            self._payload = payload
        def __enter__(self):
            return self
        def __exit__(self, *_exc):
            return False
        def read(self) -> bytes:
            return json.dumps(self._payload).encode("utf-8")

    def fake_open(req, timeout=5):
        if req.full_url.endswith("/api/session/active"):
            # The job endpoint reports a running worker that /api/session/active omits.
            return _Resp({"data": {"ses_w1": {"type": "running"}}})
        if req.full_url.endswith("/api/experimental/job"):
            return _Resp({"data": [
                {"id": "job_1", "sessionID": "ses_job_running", "status": "running"},
                {"id": "job_2", "sessionID": "ses_job_done", "status": "completed"},
            ]})
        if req.full_url.endswith(("/api/permission", "/api/question")):
            return _Resp({"data": []})
        if req.full_url.endswith("/api/session"):
            return _Resp({"data": [
                {"id": "ses_w1", "parentID": "ses_lead", "title": "worker bd-one", "metadata": {"bead": "bd-one"}, "time": {"updated": 300}},
                {"id": "ses_job_running", "parentID": "ses_lead", "title": "worker bd-two", "metadata": {"bead": "bd-two"}, "time": {"updated": 200}},
                {"id": "ses_job_done", "parentID": "ses_lead", "title": "worker bd-three", "metadata": {"bead": "bd-three"}, "time": {"updated": 100}},
            ]})
        raise AssertionError(f"unexpected url: {req.full_url}")

    monkeypatch.setattr(session_identity.urllib.request, "urlopen", fake_open)
    grouped = session_identity.list_loopback_workers("http://127.0.0.1:4096", {"ses_lead"}, pw_file)
    by_sid = {w["session_id"]: w for w in grouped["ses_lead"]}
    assert by_sid["ses_w1"]["active"] is True
    assert by_sid["ses_job_running"]["active"] is True
    assert by_sid["ses_job_done"]["active"] is False


def test_loopback_inventory_ignores_job_endpoint_failures(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    session_identity._WORKERS_CACHE.clear()
    pw_file = tmp_path / "password"
    pw_file.write_text("demo-secret\n", encoding="utf-8")

    class _Resp:
        def __init__(self, payload: object) -> None:
            self._payload = payload
        def __enter__(self):
            return self
        def __exit__(self, *_exc):
            return False
        def read(self) -> bytes:
            return json.dumps(self._payload).encode("utf-8")

    def fake_open(req, timeout=5):
        if req.full_url.endswith("/api/session/active"):
            return _Resp({"data": {"ses_w1": {"type": "running"}}})
        if req.full_url.endswith("/api/experimental/job"):
            raise session_identity.urllib.error.HTTPError(
                req.full_url, 404, "Not Found", hdrs=None, fp=None
            )
        if req.full_url.endswith(("/api/permission", "/api/question")):
            return _Resp({"data": []})
        if req.full_url.endswith("/api/session"):
            return _Resp({"data": [
                {"id": "ses_w1", "parentID": "ses_lead", "title": "worker bd-one", "metadata": {"bead": "bd-one"}, "time": {"updated": 300}},
            ]})
        raise AssertionError(f"unexpected url: {req.full_url}")

    monkeypatch.setattr(session_identity.urllib.request, "urlopen", fake_open)
    grouped = session_identity.list_loopback_workers("http://127.0.0.1:4096", {"ses_lead"}, pw_file)
    assert [w["session_id"] for w in grouped["ses_lead"]] == ["ses_w1"]
    assert grouped["ses_lead"][0]["active"] is True


def test_participant_kind_is_authoritative_and_strategy_actions_fail_closed() -> None:
    from amaryl.config import BoardConfig, ParticipantConfig

    cfg = BoardConfig()
    cfg.participants = {
        "atlas": ParticipantConfig(id="atlas", kind="execution", lead="atlas", target="atlas"),
        "analyst": ParticipantConfig(id="analyst", kind="strategy", lead="analyst", target="analyst"),
        "conflict": ParticipantConfig(id="conflict", kind="strategy", lead="conflict"),
    }
    cfg.target_kinds = {"atlas": "execution", "analyst": "strategy", "conflict": "execution"}

    assert session_identity.normalize_participant_kind(" Strategy ") == "strategy"
    assert session_identity.normalize_participant_kind("bogus") is None
    assert session_identity.resolve_target_kind(cfg, "atlas") == "execution"
    assert session_identity.resolve_target_kind(cfg, "analyst") == "strategy"
    # Conflicting target/participant records fail closed to strategy.
    assert session_identity.resolve_target_kind(cfg, "conflict") == "strategy"
    assert session_identity.is_strategy_target(cfg, "analyst") is True
    assert session_identity.is_strategy_target(cfg, "atlas") is False

    session_identity.assert_execution_target_allowed(cfg, "atlas", action="prompt")
    with pytest.raises(session_identity.StrategyTargetError, match="kind='strategy'"):
        session_identity.assert_execution_target_allowed(cfg, "analyst", action="lead prompt")

    annotated = session_identity.annotate_target_kind(cfg, {"target_name": "analyst"})
    assert annotated["kind"] == "strategy"
    assert session_identity.participant_record(cfg, "analyst")["kind"] == "strategy"
