"""The one GitHub CLI read, and the PR status the guided review verdict gate consumes.

``github_pr_view`` is the single owner of ``gh pr view``: the same argument
validation everywhere, a 3s timeout, no shell, and a typed result that carries
its own failure instead of raising. ``_is_github_pr_merged`` stays fail-open on
top of it, and ``GET /api/review/pr-status`` fails CLOSED: any lookup error or
timeout is ``ci: unknown``, which the viewer treats as "do not approve".
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from amaryl import backend
from amaryl.backend import GithubPrStatus, _is_github_pr_merged, github_pr_view
from amaryl.config import BoardConfig
from amaryl.web.server import create_app

REPO = "acme/widgets"


class _Recorder:
    """Stands in for ``subprocess.run`` and records every call it saw."""

    def __init__(self, *, returncode: int = 0, stdout: str = "", raise_exc: BaseException | None = None) -> None:
        self.calls: list[dict[str, Any]] = []
        self.returncode = returncode
        self.stdout = stdout
        self.raise_exc = raise_exc

    def __call__(self, args: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        self.calls.append({"args": list(args), **kwargs})
        if self.raise_exc is not None:
            raise self.raise_exc
        return subprocess.CompletedProcess(args, self.returncode, stdout=self.stdout, stderr="")


def _status_json(**over: Any) -> str:
    body: dict[str, Any] = {
        "state": "OPEN",
        "mergedAt": None,
        "headRefOid": "d" * 40,
        "statusCheckRollup": [
            {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "SUCCESS", "name": "build"},
            {"__typename": "StatusContext", "state": "SUCCESS", "context": "ci/amaryl"},
        ],
    }
    body.update(over)
    return json.dumps(body)


@pytest.fixture(autouse=True)
def _clean_cache() -> None:
    backend._PR_MERGE_CACHE.clear()


# --- the shared helper -------------------------------------------------------------------


@pytest.mark.parametrize(
    ("repo", "number"),
    [
        ("", 1),
        ("   ", 1),
        ("acme", 1),
        ("acme/", 1),
        ("/widgets", 1),
        ("acme//widgets", 1),
        ("acme/widgets/extra", 1),
        ("acme/..", 1),
        ("acme/-widgets", 1),
        ("acme/widgets-", 1),
        ("acme/widgets\n", 1),
        ("acme/wi dgets", 1),
        ("acme/widgets;rm -rf /", 1),
        ("--help", 1),
        (REPO, 0),
        (REPO, -3),
        (REPO, True),
        (REPO, "42"),
        (REPO, 4.0),
    ],
)
def test_github_pr_view_rejects_bad_arguments_without_running_gh(
    repo: str, number: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    rec = _Recorder(stdout=_status_json())
    monkeypatch.setattr(backend.subprocess, "run", rec)
    result = github_pr_view(repo, number)
    assert result.ok is False
    assert result.error == "invalid_arguments"
    assert rec.calls == []


def test_github_pr_view_keeps_a_mixed_case_repo_exactly_as_written(monkeypatch: pytest.MonkeyPatch) -> None:
    """GitHub owner and repository names are case-insensitive but preserve case; the
    value must reach `gh --repo` byte-for-byte, never lowercased or rewritten."""
    rec = _Recorder(stdout=_status_json())
    monkeypatch.setattr(backend.subprocess, "run", rec)
    assert github_pr_view("Acme/Widgets", 42).ok is True
    (call,) = rec.calls
    assert call["args"][5] == "Acme/Widgets"


def test_github_pr_view_runs_gh_without_a_shell_and_parses_a_passing_pr(monkeypatch: pytest.MonkeyPatch) -> None:
    rec = _Recorder(stdout=_status_json())
    monkeypatch.setattr(backend.subprocess, "run", rec)
    result = github_pr_view(REPO, 42)
    assert result.ok is True
    assert result.state == "OPEN"
    assert result.merged is False
    assert result.head_sha == "d" * 40
    assert result.ci == "passing"
    assert result.failing_count == 0
    assert result.pending_count == 0
    (call,) = rec.calls
    assert call["args"] == ["gh", "pr", "view", "42", "--repo", REPO, "--json", "state,mergedAt,headRefOid,statusCheckRollup"]
    assert call["timeout"] == 3.0
    assert call["shell"] is False
    assert call["check"] is False
    assert call["capture_output"] is True


def test_github_pr_view_does_not_inherit_stdin(monkeypatch: pytest.MonkeyPatch) -> None:
    rec = _Recorder(stdout=_status_json())
    monkeypatch.setattr(backend.subprocess, "run", rec)
    github_pr_view(REPO, 42)
    (call,) = rec.calls
    assert call["stdin"] is subprocess.DEVNULL


def test_github_pr_view_counts_failing_and_pending_checks(monkeypatch: pytest.MonkeyPatch) -> None:
    rec = _Recorder(
        stdout=_status_json(
            statusCheckRollup=[
                {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "FAILURE"},
                {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "FAILURE"},
                {"__typename": "CheckRun", "status": "IN_PROGRESS", "conclusion": ""},
                {"__typename": "CheckRun", "status": "QUEUED", "conclusion": ""},
                {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "SUCCESS"},
                {"__typename": "StatusContext", "state": "ERROR"},
                {"__typename": "StatusContext", "state": "PENDING"},
                {"__typename": "StatusContext", "state": "EXPECTED"},
            ]
        )
    )
    monkeypatch.setattr(backend.subprocess, "run", rec)
    result = github_pr_view(REPO, 42)
    assert result.ok is True
    assert result.ci == "failing"
    assert result.failing_count == 3
    assert result.pending_count == 4


def test_github_pr_view_reports_pending_when_only_queued_checks_remain(monkeypatch: pytest.MonkeyPatch) -> None:
    rec = _Recorder(
        stdout=_status_json(
            statusCheckRollup=[{"__typename": "CheckRun", "status": "QUEUED", "conclusion": ""}],
        )
    )
    monkeypatch.setattr(backend.subprocess, "run", rec)
    result = github_pr_view(REPO, 42)
    assert result.ok is True
    assert result.ci == "pending"
    assert result.failing_count == 0
    assert result.pending_count == 1


def test_github_pr_view_treats_no_checks_as_passing(monkeypatch: pytest.MonkeyPatch) -> None:
    rec = _Recorder(stdout=_status_json(statusCheckRollup=[]))
    monkeypatch.setattr(backend.subprocess, "run", rec)
    result = github_pr_view(REPO, 42)
    assert result.ok is True
    assert result.ci == "passing"
    assert result.failing_count == 0
    assert result.pending_count == 0


def test_github_pr_view_reports_merged_state(monkeypatch: pytest.MonkeyPatch) -> None:
    rec = _Recorder(stdout=_status_json(state="MERGED", mergedAt="2026-12-21T01:00:00Z"))
    monkeypatch.setattr(backend.subprocess, "run", rec)
    result = github_pr_view(REPO, 42)
    assert result.ok is True
    assert result.state == "MERGED"
    assert result.merged is True


@pytest.mark.parametrize("code", (1, 2, 127))
def test_github_pr_view_is_not_ok_on_a_nonzero_exit(code: int, monkeypatch: pytest.MonkeyPatch) -> None:
    rec = _Recorder(returncode=code, stdout=_status_json())
    monkeypatch.setattr(backend.subprocess, "run", rec)
    result = github_pr_view(REPO, 42)
    assert result.ok is False
    assert result.error == "gh_failed"
    assert result.head_sha == ""


def test_github_pr_view_is_not_ok_on_empty_output(monkeypatch: pytest.MonkeyPatch) -> None:
    rec = _Recorder(returncode=0, stdout="  \n")
    monkeypatch.setattr(backend.subprocess, "run", rec)
    result = github_pr_view(REPO, 42)
    assert result.ok is False
    assert result.ci == "unknown"


def test_github_pr_view_is_not_ok_on_a_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    rec = _Recorder(raise_exc=subprocess.TimeoutExpired(cmd=["gh"], timeout=3.0))
    monkeypatch.setattr(backend.subprocess, "run", rec)
    result = github_pr_view(REPO, 42)
    assert result.ok is False
    assert result.error == "timeout"
    assert result.ci == "unknown"
    assert result.head_sha == ""


@pytest.mark.parametrize(
    "stdout",
    ["not json", "[]", '"a string"', "null", '{"state": "OPEN", "headRefOid": 12}', '{"state": {"x": 1}}', "{'state': 1}"],
)
def test_github_pr_view_is_not_ok_on_bad_json(stdout: str, monkeypatch: pytest.MonkeyPatch) -> None:
    rec = _Recorder(returncode=0, stdout=stdout)
    monkeypatch.setattr(backend.subprocess, "run", rec)
    result = github_pr_view(REPO, 42)
    assert result.ok is False
    assert result.error == "bad_output"
    assert result.ci == "unknown"
    assert result.head_sha == ""


def test_github_pr_view_is_not_ok_when_gh_cannot_start(monkeypatch: pytest.MonkeyPatch) -> None:
    rec = _Recorder(raise_exc=FileNotFoundError("gh"))
    monkeypatch.setattr(backend.subprocess, "run", rec)
    result = github_pr_view(REPO, 42)
    assert result.ok is False
    assert result.error == "os_error"
    assert result.ci == "unknown"


# --- _is_github_pr_merged stays fail-open on top of the helper ----------------------------


def test_is_github_pr_merged_reads_merged_state_through_the_helper(monkeypatch: pytest.MonkeyPatch) -> None:
    rec = _Recorder(stdout=_status_json(state="MERGED", mergedAt="2026-12-21T01:00:00Z"))
    monkeypatch.setattr(backend.subprocess, "run", rec)
    assert _is_github_pr_merged(REPO, 7) is True
    (call,) = rec.calls
    assert call["args"][:5] == ["gh", "pr", "view", "7", "--repo"]


def test_is_github_pr_merged_reads_closed_and_open_as_not_merged(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(backend.subprocess, "run", _Recorder(stdout=_status_json(state="CLOSED")))
    assert _is_github_pr_merged(REPO, 7) is False
    monkeypatch.setattr(backend.subprocess, "run", _Recorder(stdout=_status_json(state="OPEN")))
    assert _is_github_pr_merged(REPO, 8) is False


@pytest.mark.parametrize(
    "rec",
    [
        _Recorder(returncode=1),
        _Recorder(raise_exc=subprocess.TimeoutExpired(cmd=["gh"], timeout=3.0)),
        _Recorder(stdout="garbage"),
        _Recorder(raise_exc=FileNotFoundError("gh")),
    ],
)
def test_is_github_pr_merged_fails_open(rec: _Recorder, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(backend.subprocess, "run", rec)
    assert _is_github_pr_merged(REPO, 7) is False


def test_is_github_pr_merged_caches_a_merged_result_and_retries_a_miss(monkeypatch: pytest.MonkeyPatch) -> None:
    merged = _Recorder(stdout=_status_json(state="MERGED", mergedAt="2026-12-21T01:00:00Z"))
    monkeypatch.setattr(backend.subprocess, "run", merged)
    assert _is_github_pr_merged(REPO, 7) is True
    assert _is_github_pr_merged(REPO, 7) is True
    assert len(merged.calls) == 1  # merged is sticky
    miss = _Recorder(returncode=1)
    monkeypatch.setattr(backend.subprocess, "run", miss)
    assert _is_github_pr_merged(REPO, 8) is False
    assert _is_github_pr_merged(REPO, 8) is False
    assert len(miss.calls) == 1  # a miss is cached for the TTL too


def test_is_github_pr_merged_rejects_bad_arguments_without_running_gh(monkeypatch: pytest.MonkeyPatch) -> None:
    rec = _Recorder(stdout=_status_json(state="MERGED", mergedAt="x"))
    monkeypatch.setattr(backend.subprocess, "run", rec)
    assert _is_github_pr_merged("acme", 7) is False
    assert _is_github_pr_merged(REPO, 0) is False
    assert rec.calls == []


def test_github_pr_status_is_a_frozen_typed_result() -> None:
    result = GithubPrStatus(ok=False, error="timeout")
    assert result.ci == "unknown"
    assert result.merged is False
    with pytest.raises(AttributeError):
        result.ok = True  # type: ignore[misc]


# --- GET /api/review/pr-status ------------------------------------------------------------


def _cfg(tmp_path: Path, *, local_only: bool = False) -> BoardConfig:
    cfg = BoardConfig(demo=False)
    cfg.state_dir = tmp_path / "state"
    cfg.credential_file = tmp_path / "config" / "board-token"
    cfg.web_webauthn_file = tmp_path / "config" / "webauthn.json"
    cfg.web_rp_id = "localhost"
    cfg.web_origin = "http://127.0.0.1:8787"
    cfg.web_allowed_node_keys = ["nodekey:fixture"]
    if local_only:
        cfg.web_local_only = True
        cfg.web_local_token = "fixture-local-token"
    return cfg


def _whois(ip: str) -> dict[str, Any]:
    if ip != "198.51.100.10":
        raise PermissionError("unknown peer")
    return {"Node": {"Key": "nodekey:fixture"}, "UserProfile": {"LoginName": "founder"}}


def _client(tmp_path: Path, *, local_only: bool = False) -> tuple[TestClient, dict[str, str]]:
    cfg = _cfg(tmp_path, local_only=local_only)
    app = create_app(cfg, unsafe_demo_auth=False, whois_fn=_whois, start_poller=False)
    if local_only:
        return TestClient(app), {"authorization": "Bearer fixture-local-token"}
    return TestClient(app), {"x-forwarded-for": "198.51.100.10"}


def test_pr_status_requires_a_caller(tmp_path: Path) -> None:
    client, _ = _client(tmp_path)
    resp = client.get("/api/review/pr-status", params={"repo": REPO, "number": "42"})
    assert resp.status_code in (401, 403), resp.status_code
    assert "head_sha" not in resp.json()


@pytest.mark.parametrize(
    ("params", "fragment"),
    [
        ({"number": "42"}, "repo"),
        ({"repo": "", "number": "42"}, "repo"),
        ({"repo": "acme", "number": "42"}, "repo"),
        ({"repo": "acme/widgets/extra", "number": "42"}, "repo"),
        # `Acme/Widgets` is a legitimate owner/name and is accepted as written (it is
        # covered by the happy path), so it is not in this rejection list.
        ({"repo": "acme/..", "number": "42"}, "repo"),
        ({"repo": "acme/-widgets", "number": "42"}, "repo"),
        ({"repo": "acme/wi dgets", "number": "42"}, "repo"),
        ({"repo": "acme/widgets;rm", "number": "42"}, "repo"),
        ({"repo": REPO + "\n", "number": "42"}, "repo"),
        ({"repo": REPO}, "number"),
        ({"repo": REPO, "number": ""}, "number"),
        ({"repo": REPO, "number": "0"}, "number"),
        ({"repo": REPO, "number": "-1"}, "number"),
        ({"repo": REPO, "number": "1.5"}, "number"),
        ({"repo": REPO, "number": "4 2"}, "number"),
        ({"repo": REPO, "number": "abc"}, "number"),
        ({"repo": REPO, "number": "42;rm -rf"}, "number"),
        ({"repo": REPO, "number": "--export"}, "number"),
    ],
)
def test_pr_status_rejects_bad_repo_or_number_without_running_gh(
    tmp_path: Path, params: dict[str, str], fragment: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    rec = _Recorder(stdout=_status_json())
    monkeypatch.setattr(backend.subprocess, "run", rec)
    client, hdrs = _client(tmp_path)
    resp = client.get("/api/review/pr-status", params=params, headers=hdrs)
    assert resp.status_code == 422, (resp.status_code, resp.text)
    assert fragment in resp.text
    assert rec.calls == []


def test_pr_status_happy_path_returns_head_and_ci_counts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    rec = _Recorder(
        stdout=_status_json(
            headRefOid="abc1234def5678abc1234def5678abc1234def56",
            statusCheckRollup=[
                {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "FAILURE"},
                {"__typename": "CheckRun", "status": "IN_PROGRESS", "conclusion": ""},
                {"__typename": "CheckRun", "status": "COMPLETED", "conclusion": "SUCCESS"},
            ],
        )
    )
    monkeypatch.setattr(backend.subprocess, "run", rec)
    client, hdrs = _client(tmp_path)
    resp = client.get("/api/review/pr-status", params={"repo": REPO, "number": "42"}, headers=hdrs)
    assert resp.status_code == 200, resp.text
    assert resp.headers["cache-control"] == "private, no-store"
    assert resp.json() == {
        "head_sha": "abc1234def5678abc1234def5678abc1234def56",
        "ci": "failing",
        "failing_count": 1,
        "pending_count": 1,
    }
    (call,) = rec.calls
    assert call["args"] == ["gh", "pr", "view", "42", "--repo", REPO, "--json", "state,mergedAt,headRefOid,statusCheckRollup"]
    assert call["timeout"] == 3.0


def test_pr_status_passing_and_pending_rollups(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    client, hdrs = _client(tmp_path)
    monkeypatch.setattr(backend.subprocess, "run", _Recorder(stdout=_status_json()))
    ok = client.get("/api/review/pr-status", params={"repo": REPO, "number": "42"}, headers=hdrs).json()
    assert (ok["ci"], ok["failing_count"], ok["pending_count"]) == ("passing", 0, 0)

    monkeypatch.setattr(
        backend.subprocess,
        "run",
        _Recorder(stdout=_status_json(statusCheckRollup=[{"__typename": "CheckRun", "status": "QUEUED", "conclusion": ""}])),
    )
    pending = client.get("/api/review/pr-status", params={"repo": REPO, "number": "42"}, headers=hdrs).json()
    assert (pending["ci"], pending["failing_count"], pending["pending_count"]) == ("pending", 0, 1)


def test_pr_status_fails_closed_when_gh_fails(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    client, hdrs = _client(tmp_path)
    for rec in (
        _Recorder(returncode=1, stdout="gh: no pull request"),
        _Recorder(raise_exc=subprocess.TimeoutExpired(cmd=["gh"], timeout=3.0)),
        _Recorder(stdout="not json"),
        _Recorder(raise_exc=FileNotFoundError("gh")),
    ):
        monkeypatch.setattr(backend.subprocess, "run", rec)
        resp = client.get("/api/review/pr-status", params={"repo": REPO, "number": "42"}, headers=hdrs)
        assert resp.status_code == 200, resp.text
        assert resp.json() == {"head_sha": "", "ci": "unknown", "failing_count": 0, "pending_count": 0}


def test_pr_status_accepts_the_local_only_bearer_token(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(backend.subprocess, "run", _Recorder(stdout=_status_json(headRefOid="a" * 40)))
    client, hdrs = _client(tmp_path, local_only=True)
    assert client.get("/api/review/pr-status", params={"repo": REPO, "number": "42"}).status_code == 403
    resp = client.get("/api/review/pr-status", params={"repo": REPO, "number": "42"}, headers=hdrs)
    assert resp.status_code == 200
    assert resp.json()["head_sha"] == "a" * 40


def test_pr_status_is_get_only(tmp_path: Path) -> None:
    client, hdrs = _client(tmp_path)
    for method in ("post", "put", "delete", "patch"):
        resp = getattr(client, method)("/api/review/pr-status?repo=acme%2Fwidgets&number=42", headers=hdrs)
        assert resp.status_code == 405, (method, resp.status_code)


def test_pr_status_passes_the_validated_values_to_gh_and_nothing_else(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The endpoint is the only caller whose repo comes from a query string. What reaches
    `subprocess.run` must be exactly the fixed `gh pr view` command with the validated
    values in their own arguments, and `shell`/`stdin` must stay locked down."""
    seen: list[dict[str, Any]] = []

    def fake_run(args: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen.append({"args": list(args), **kwargs})
        return subprocess.CompletedProcess(args, 0, stdout=_status_json(), stderr="")

    monkeypatch.setattr(backend.subprocess, "run", fake_run)
    client, hdrs = _client(tmp_path)
    resp = client.get("/api/review/pr-status", params={"repo": "Acme/Widgets", "number": "7"}, headers=hdrs)
    assert resp.status_code == 200
    (call,) = seen
    assert call["args"] == [
        "gh", "pr", "view", "7", "--repo", "Acme/Widgets", "--json", "state,mergedAt,headRefOid,statusCheckRollup",
    ]
    assert call["shell"] is False
    assert call["stdin"] is subprocess.DEVNULL
    assert call["timeout"] == 3.0


def test_pr_status_bad_values_never_reach_subprocess_run(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[list[str]] = []
    monkeypatch.setattr(
        backend.subprocess,
        "run",
        lambda args, **_kw: (seen.append(list(args)), subprocess.CompletedProcess(args, 1))[1],
    )
    client, hdrs = _client(tmp_path)
    resp = client.get("/api/review/pr-status", params={"repo": "acme/widgets;rm -rf /", "number": "7"}, headers=hdrs)
    assert resp.status_code == 422
    resp = client.get("/api/review/pr-status", params={"repo": "--export", "number": "7"}, headers=hdrs)
    assert resp.status_code == 422
    assert seen == []
