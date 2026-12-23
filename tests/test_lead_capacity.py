"""Lead capacity: coding workers, PRs waiting in CI or the merge queue, and deferred holds.

A lead's slot count used to be `len(live_actors)`: in-progress Beads with a live
claim. The moment a worker pushed its pull request and stopped, the Bead lost its
claim and vanished from the count, so a lead whose whole team had PRs sitting in
CI or the merge queue read as idle. Deferred Beads were filtered out before the
leads were built, so a lead holding five deferred items looked the same as one
holding none.

Every id here is invented; nothing refers to a real tracker, repo or person.
"""

from __future__ import annotations

import json
import subprocess
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest

from amaryl import backend
from amaryl.config import BoardConfig, LeadMetaConfig
from amaryl.web.poller import serialize_board_state

NOW = datetime(2031, 3, 4, 12, 0, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def _clean_open_pr_cache() -> None:
    backend.clear_read_caches()
    yield
    backend.clear_read_caches()


def _iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _live(iid: str, **over: Any) -> dict[str, Any]:
    """An in-progress Bead a worker is coding right now: a live lease and a fresh heartbeat."""
    return {
        "id": iid,
        "title": f"Working on {iid}",
        "status": "in_progress",
        "assignee": "agent:coder-a",
        "metadata": {"lead": "north-lane"},
        "updated_at": _iso(NOW - timedelta(minutes=5)),
        "heartbeat_at": _iso(NOW - timedelta(minutes=2)),
        "lease_expires_at": _iso(NOW + timedelta(minutes=10)),
        **over,
    }


def _pr_open(iid: str, *, lead: str = "north-lane", **over: Any) -> dict[str, Any]:
    """An in-progress Bead whose pull request is open: the worker has pushed and stopped coding."""
    return {
        "id": iid,
        "title": f"Pull request for {iid}",
        "status": "in_progress",
        "assignee": "agent:coder-b",
        "metadata": {"lead": lead},
        "updated_at": _iso(NOW - timedelta(hours=6)),
        **over,
    }


def _assemble(tmp_path: Path, *, wip: list[dict[str, Any]], deferred: list[dict[str, Any]] | None = None,
              roster: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    cfg = BoardConfig(demo=False, state_dir=tmp_path / "state")
    kwargs: dict[str, Any] = {} if deferred is None else {"deferred": deferred}
    return backend._assemble_state(
        cfg,
        now=NOW,
        human_gates=[],
        human_labeled=[],
        extra_needs=[],
        focus_labeled=[],
        wip=wip,
        unassigned=[],
        all_open=[],
        stale_1d=[],
        blocked=[],
        closed=[],
        roster=roster if roster is not None else [
            {"slug": "north", "lead": "north-lane", "role": "lead", "sessions": []},
            {"slug": "south", "lead": "south-lane", "role": "lead", "sessions": []},
        ],
        roster_source={"configured": True, "rows": 2},
        roster_error=None,
        lead_status={"leads": []},
        lead_status_error=None,
        specs=[],
        comments_by_id={},
        recent=[],
        gated_ids=set(),
        gate_links={},
        **kwargs,
    )


def _assemble_with_cfg(cfg: BoardConfig, tmp_path: Path, **kw: Any) -> dict[str, Any]:
    """`_assemble` against a board config of the caller's choosing."""
    kw.setdefault("deferred", None)
    return backend._assemble_state(
        cfg, now=NOW, human_gates=[], human_labeled=[], extra_needs=[], focus_labeled=[],
        wip=kw["wip"], unassigned=[], all_open=[], stale_1d=[], blocked=[], closed=[],
        roster=kw["roster"], roster_source={}, roster_error=None, lead_status={"leads": []},
        lead_status_error=None, specs=[], comments_by_id={}, recent=[], gated_ids=set(), gate_links={},
    )


def _lead(state: dict[str, Any], slug: str) -> dict[str, Any]:
    return next(l for l in state["leads"] if l["roster"]["slug"] == slug)


def test_open_pr_is_read_from_the_bead_itself() -> None:
    """`pr_url` / `pull_url` (the fields the board already reads for a PR link) mark an open PR."""
    assert backend.has_open_pr({"pr_url": "https://git.example.org/sandbox/relay/pull/17"})
    assert backend.has_open_pr({"pull_url": "https://git.example.org/sandbox/relay/pull/18"})
    assert backend.has_open_pr({"pr_number": 19})
    # A merged or closed PR is not an open one, and a Bead with no PR is not either.
    assert not backend.has_open_pr({"pr_url": "https://git.example.org/sandbox/relay/pull/20", "pr_state": "merged"})
    assert not backend.has_open_pr({"pr_url": "https://git.example.org/sandbox/relay/pull/21", "pr_state": "closed"})
    assert not backend.has_open_pr({"id": "cap-1", "status": "in_progress"})
    assert not backend.has_open_pr({"pr_url": "", "pr_number": None})


def test_prs_in_ci_or_merge_queue_count_as_lead_capacity(tmp_path: Path) -> None:
    """Two coding, two waiting on CI / the merge queue: four slots taken, none of them stale."""
    state = _assemble(tmp_path, wip=[
        _live("cap-code-1"),
        _live("cap-code-2", assignee="agent:coder-b"),
        _pr_open("cap-pr-1", pr_url="https://git.example.org/sandbox/relay/pull/31"),
        _pr_open("cap-pr-2", pr_url="https://git.example.org/sandbox/relay/pull/32"),
    ])
    lead = _lead(state, "north")
    assert lead["coding_workers"] == 2
    assert lead["pr_pending"] == 2
    assert lead["deferred_holds"] == 0
    # The slot count a lead actually has taken: coding plus PRs still waiting to land.
    assert lead["active_workers"] == 4
    # A PR waiting on CI is not a worker who went quiet.
    assert lead["stale_workers"] == 0
    assert lead["state"] == "working"


def test_pr_wait_counts_once_per_lead_not_per_pull_request(tmp_path: Path) -> None:
    """Three open PRs on one lead are three items waiting; a lead with none of its own is unaffected."""
    state = _assemble(tmp_path, wip=[
        _pr_open("cap-pr-a", pr_url="https://git.example.org/sandbox/relay/pull/41"),
        _pr_open("cap-pr-b", pr_url="https://git.example.org/sandbox/relay/pull/42"),
        _pr_open("cap-pr-c", pull_url="https://git.example.org/sandbox/relay/pull/43"),
        _pr_open("cap-pr-south", lead="south-lane", pr_url="https://git.example.org/sandbox/relay/pull/44"),
    ])
    assert _lead(state, "north")["pr_pending"] == 3
    assert _lead(state, "south")["pr_pending"] == 1


def test_open_pr_is_waiting_even_while_the_heartbeat_is_fresh(tmp_path: Path) -> None:
    """The production case: a worker pushes its PR and its heartbeat is still warm while CI runs.

    Read as a claim, this Bead looks like a coder; read as a PR, it is a slot waiting on CI.
    The PR wins, so it is never counted as coding and never double-counted.
    """
    state = _assemble(tmp_path, wip=[
        _live("cap-code-fresh"),
        _pr_open("cap-pr-fresh", pr_url="https://git.example.org/sandbox/relay/pull/45",
                 heartbeat_at=_iso(NOW - timedelta(minutes=1)),
                 lease_expires_at=_iso(NOW + timedelta(minutes=10))),
    ])
    lead = _lead(state, "north")
    assert lead["coding_workers"] == 1
    assert lead["pr_pending"] == 1
    assert lead["active_workers"] == 2
    assert lead["stale_workers"] == 0


def test_merged_pr_does_not_hold_a_slot(tmp_path: Path) -> None:
    state = _assemble(tmp_path, wip=[
        _pr_open("cap-pr-merged", pr_url="https://git.example.org/sandbox/relay/pull/51", pr_state="merged"),
    ])
    lead = _lead(state, "north")
    assert lead["pr_pending"] == 0
    assert lead["active_workers"] == 0


def test_slots_are_the_sum_of_coding_and_pr_waits(tmp_path: Path) -> None:
    """One Bead is one slot: the two active counts always add up to the slot count, item for item.

    Two Beads on the same worker are two slots, not one: coding counts items, never actors,
    so it can be added to the PR wait and still equal `active_workers`.
    """
    state = _assemble(tmp_path, wip=[
        _live("cap-same-1"),
        _live("cap-same-2"),
        _live("cap-same-3", assignee="agent:coder-b"),
        _pr_open("cap-pr-x", pr_url="https://git.example.org/sandbox/relay/pull/55"),
        _pr_open("cap-pr-y", pr_url="https://git.example.org/sandbox/relay/pull/56"),
    ])
    lead = _lead(state, "north")
    assert lead["coding_workers"] == 3
    assert lead["pr_pending"] == 2
    assert lead["active_workers"] == lead["coding_workers"] + lead["pr_pending"] == 5


def test_stock_fallback_leads_carry_the_same_three_counts(tmp_path: Path) -> None:
    """With no roster plugin, in-progress work is grouped by assignee; the counts still add up."""
    wip = [
        _live("cap-fb-code", assignee="agent:fb-worker"),
        _pr_open("cap-fb-pr", assignee="agent:fb-worker", pr_url="https://git.example.org/sandbox/relay/pull/57"),
    ]
    deferred = [
        {"id": "cap-fb-def", "title": "Held", "status": "deferred", "assignee": "agent:fb-worker", "updated_at": _iso(NOW)},
        {"id": "cap-fb-other", "title": "Held by someone else", "status": "deferred", "assignee": "agent:fb-other", "updated_at": _iso(NOW)},
    ]
    state = _assemble(tmp_path, wip=wip, deferred=deferred, roster=[])
    assert state["leads_mode"] == "assignee_fallback"
    worker = next(l for l in state["leads"] if l["roster"]["lead"] == "agent:fb-worker")
    assert worker["coding_workers"] == 1
    assert worker["pr_pending"] == 1
    assert worker["active_workers"] == 2
    assert worker["stale_workers"] == 0
    assert worker["deferred_holds"] == 1


def test_deferred_beads_are_counted_as_holds_per_lead(tmp_path: Path) -> None:
    """Deferred Beads sit outside the active lists; the lead row reports how many it is holding."""
    deferred = [
        {"id": "cap-def-1", "title": "Deferred one", "status": "deferred", "metadata": {"lead": "north-lane"}, "updated_at": _iso(NOW - timedelta(days=1))},
        {"id": "cap-def-2", "title": "Deferred two", "status": "deferred", "metadata": {"lead": "north-lane"}, "updated_at": _iso(NOW - timedelta(days=2))},
        {"id": "cap-def-3", "title": "Deferred three", "status": "deferred", "metadata": {"lead": "north-lane"}, "updated_at": _iso(NOW - timedelta(days=3))},
        {"id": "cap-def-south", "title": "Deferred south", "status": "deferred", "metadata": {"lead": "south-lane"}, "updated_at": _iso(NOW)},
        # Closed is not deferred: it is not a hold.
        {"id": "cap-closed-1", "title": "Closed, not held", "status": "closed", "metadata": {"lead": "north-lane"}, "updated_at": _iso(NOW)},
    ]
    state = _assemble(tmp_path, wip=[_live("cap-code-9")], deferred=deferred)
    north = _lead(state, "north")
    assert north["deferred_holds"] == 3
    # A hold is not a slot: deferred work is parked, not being coded or waiting to land.
    assert north["active_workers"] == 1
    assert _lead(state, "south")["deferred_holds"] == 1


def test_deferred_holds_are_matched_by_label_and_assignee_like_other_work(tmp_path: Path) -> None:
    """A deferred Bead reaches its lead by any of the three routes `issue_matches_lead` knows."""
    roster = [
        {"slug": "harbor", "lead": "harbor-lane", "role": "lead", "labels": ["harbor"], "sessions": ["ses_harbor_coder"]},
    ]
    deferred = [
        {"id": "cap-lbl-1", "title": "By label", "status": "deferred", "labels": ["harbor"], "updated_at": _iso(NOW)},
        {"id": "cap-asn-1", "title": "By assignee session", "status": "deferred", "assignee": "agent:worker:ses_harbor_coder", "updated_at": _iso(NOW)},
        {"id": "cap-oth-1", "title": "Someone else's", "status": "deferred", "metadata": {"lead": "elsewhere"}, "updated_at": _iso(NOW)},
    ]
    state = _assemble(tmp_path, wip=[], deferred=deferred, roster=roster)
    assert _lead(state, "harbor")["deferred_holds"] == 2


def test_paused_and_coordinator_leads_report_no_capacity(tmp_path: Path) -> None:
    """Like `active_workers`, a paused lead or a coordinator holds no slots and no PR waits."""
    roster = [
        {"slug": "paused-lead", "lead": "paused-lane", "role": "lead", "paused": True, "sessions": []},
        {"slug": "coord", "lead": "coord-lane", "role": "coordinator", "sessions": []},
    ]
    state = _assemble(tmp_path, wip=[
        _pr_open("cap-pr-p", lead="paused-lane", pr_url="https://git.example.org/sandbox/relay/pull/61"),
        _live("cap-code-p", metadata={"lead": "coord-lane"}),
    ], deferred=[
        {"id": "cap-def-p", "title": "Held by a paused lead", "status": "deferred", "metadata": {"lead": "paused-lane"}, "updated_at": _iso(NOW)},
    ], roster=roster)
    paused = _lead(state, "paused-lead")
    assert paused["coding_workers"] is None and paused["pr_pending"] is None and paused["deferred_holds"] is None
    coord = _lead(state, "coord")
    assert coord["coding_workers"] is None and coord["pr_pending"] is None and coord["deferred_holds"] is None


def test_board_snapshot_carries_the_three_counts(tmp_path: Path) -> None:
    """The web board payload exposes each count separately, beside the existing slot count."""
    state = _assemble(tmp_path, wip=[
        _live("cap-code-1"),
        _pr_open("cap-pr-1", pr_url="https://git.example.org/sandbox/relay/pull/71"),
        _pr_open("cap-pr-2", pr_url="https://git.example.org/sandbox/relay/pull/72"),
    ], deferred=[
        {"id": "cap-def-1", "title": "Deferred one", "status": "deferred", "metadata": {"lead": "north-lane"}, "updated_at": _iso(NOW)},
    ])
    cfg = BoardConfig(demo=False, state_dir=tmp_path / "state")
    board = serialize_board_state(cfg, state)
    north = next(l for l in board["leads"] if l["slug"] == "north")
    assert north["coding_workers"] == 1
    assert north["pr_pending"] == 2
    assert north["deferred_holds"] == 1
    assert north["active_workers"] == 3
    assert north["paused"] is False


def test_board_snapshot_marks_a_paused_lead_so_the_ui_gives_it_no_breakdown_row(tmp_path: Path) -> None:
    """A paused lead's counts are null on the wire, and the row says it is paused: no slot, no row."""
    state = _assemble(tmp_path, wip=[], roster=[
        {"slug": "north", "lead": "north-lane", "role": "lead", "sessions": []},
        {"slug": "resting", "lead": "resting-lane", "role": "lead", "paused": True, "sessions": []},
    ])
    cfg = BoardConfig(demo=False, state_dir=tmp_path / "state")
    board = serialize_board_state(cfg, state)
    resting = next(l for l in board["leads"] if l["slug"] == "resting")
    assert resting["paused"] is True
    assert resting["coding_workers"] is None and resting["pr_pending"] is None and resting["deferred_holds"] is None


def test_board_snapshot_capacity_defaults_when_a_state_row_lacks_the_fields(tmp_path: Path) -> None:
    """A snapshot produced before the counts existed still serializes: coding falls back to the slot count."""
    cfg = BoardConfig(demo=False, state_dir=tmp_path / "state")
    board = serialize_board_state(cfg, {
        "leads": [{
            "roster": {"slug": "north", "lead": "north-lane", "role": "lead"},
            "state": "working",
            "active_workers": 2,
            "active_workers_estimate": True,
            "stale_workers": 0,
            "current": None,
        }],
    })
    north = board["leads"][0]
    assert north["coding_workers"] == 2
    assert north["pr_pending"] == 0
    assert north["deferred_holds"] == 0


# --- GitHub-derived open PRs and repo-scoped lead attribution ---


class _GhRecorder:
    """Stand-in for subprocess.run, answering the board's one bounded `gh pr list` read."""

    def __init__(
        self,
        rows: list[dict[str, Any]] | None = None,
        *,
        returncode: int = 0,
        stdout: str | None = None,
        raise_exc: BaseException | None = None,
    ) -> None:
        self.calls: list[dict[str, Any]] = []
        self.rows = rows or []
        self.returncode = returncode
        self.stdout = json.dumps(self.rows) if stdout is None else stdout
        self.raise_exc = raise_exc

    def __call__(self, args: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        self.calls.append({"args": list(args), **kwargs})
        if self.raise_exc is not None:
            raise self.raise_exc
        return subprocess.CompletedProcess(args, self.returncode, stdout=self.stdout, stderr="")


def _open_pr(number: int, head: str) -> dict[str, Any]:
    return {
        "number": number,
        "headRefName": head,
        "url": f"https://git.example.org/sandbox/relay/pull/{number}",
    }


def test_github_open_pr_branches_count_as_lead_capacity_without_prefix_collisions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Real Beads carry no PR fields: an open branch feature-<id>[-suffix] is the PR."""
    repo = "acme-atelier/widgets"
    roster = [{"slug": "harbor", "lead": "harbor-lane", "role": "lead", "repos": [repo], "sessions": []}]
    wip = [
        _live("syn-code", metadata={"lead": "harbor-lane", "repo": repo}),
        _live("syn-8", metadata={"lead": "harbor-lane", "repo": repo}),
        _pr_open("syn-7.1", metadata={"lead": "harbor-lane", "repo": repo}),
        _pr_open("syn-7.11", metadata={"lead": "harbor-lane", "repo": repo}),
    ]
    rec = _GhRecorder([
        _open_pr(201, "feature-syn-7.1-r2"),
        _open_pr(202, "feature-syn-7.11"),
        # A branch for syn-81 must not also match syn-8.
        _open_pr(203, "feature-syn-81"),
    ])
    monkeypatch.setattr(backend.subprocess, "run", rec)

    state = _assemble(tmp_path, wip=wip, roster=roster)
    lead = _lead(state, "harbor")
    assert lead["coding_workers"] == 2
    assert lead["pr_pending"] == 2
    assert lead["active_workers"] == 4
    assert lead["stale_workers"] == 0

    assert len(rec.calls) == 1
    call = rec.calls[0]
    assert call["args"][:3] == ["gh", "pr", "list"]
    assert call["args"][call["args"].index("--state") + 1] == "open"
    assert "number,headRefName,url" in call["args"]
    assert repo in call["args"]
    assert call["shell"] is False
    assert call["check"] is False
    assert call["timeout"] <= 10.0

    # A second refresh inside the short TTL reuses the cached read.
    again = _assemble(tmp_path, wip=wip, roster=roster)
    assert _lead(again, "harbor")["pr_pending"] == 2
    assert len(rec.calls) == 1


@pytest.mark.parametrize("failure", ["missing", "timeout", "exit", "bad_json"])
def test_gh_open_pr_read_failure_falls_back_to_bead_pr_fields(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    repo = "acme-atelier/api"
    roster = [{"slug": "harbor", "lead": "harbor-lane", "role": "lead", "repo": repo, "sessions": []}]
    wip = [
        _pr_open("syn-field", metadata={"lead": "harbor-lane", "repo": repo},
                 pr_url="https://git.example.org/sandbox/relay/pull/301"),
        _pr_open("syn-gh-only", metadata={"lead": "harbor-lane", "repo": repo}),
    ]
    if failure == "missing":
        rec = _GhRecorder(raise_exc=FileNotFoundError("gh"))
    elif failure == "timeout":
        rec = _GhRecorder(raise_exc=subprocess.TimeoutExpired(cmd=["gh"], timeout=3.0))
    elif failure == "exit":
        rec = _GhRecorder(returncode=1, stdout="failure")
    else:
        rec = _GhRecorder(stdout="{not json")
    monkeypatch.setattr(backend.subprocess, "run", rec)

    state = _assemble(tmp_path, wip=wip, roster=roster)
    lead = _lead(state, "harbor")
    assert lead["pr_pending"] == 1
    assert lead["coding_workers"] == 0
    assert lead["active_workers"] == 1
    assert len(rec.calls) == 1


def test_bead_top_level_pr_fields_remain_a_fallback_when_github_has_no_matching_branch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = "acme-atelier/reports"
    roster = [{"slug": "harbor", "lead": "harbor-lane", "role": "lead", "repo": repo, "sessions": []}]
    wip = [
        _pr_open("syn-legacy", metadata={"lead": "harbor-lane", "repo": repo},
                 pr_url="https://git.example.org/sandbox/relay/pull/302"),
    ]
    rec = _GhRecorder([])
    monkeypatch.setattr(backend.subprocess, "run", rec)
    state = _assemble(tmp_path, wip=wip, roster=roster)
    assert _lead(state, "harbor")["pr_pending"] == 1


def test_issue_matches_lead_requires_a_repo_match_before_a_generic_label() -> None:
    widgets = {
        "slug": "harbor", "lead": "harbor-lane", "role": "lead",
        "labels": ["shared-work"], "repo": "acme-atelier/widgets", "sessions": [],
    }
    api = {
        "slug": "foundry", "lead": "foundry-lane", "role": "lead",
        "labels": ["shared-work"], "repos": ["acme-atelier/api"], "sessions": [],
    }
    # Owner/name and bare repo names normalise to the same repo in either direction.
    assert backend.issue_matches_lead({"labels": ["shared-work"], "metadata": {"repo": "widgets"}}, widgets)
    assert backend.issue_matches_lead({"labels": ["shared-work"], "metadata": {"repo": "acme-atelier/api"}}, api)
    assert backend.issue_matches_lead(
        {"labels": ["shared-work"], "metadata": {"repo": "widgets"}},
        {**widgets, "repo": "widgets"},
    )
    # A different repo carrying the same generic label belongs to neither lead.
    other = {"labels": ["shared-work"], "metadata": {"repo": "acme-atelier/reports"}}
    assert not backend.issue_matches_lead(other, widgets)
    assert not backend.issue_matches_lead(other, api)
    # Same bare name under a different owner is still a different repo.
    assert not backend.issue_matches_lead(
        {"labels": ["shared-work"], "metadata": {"repo": "other-org/widgets"}}, widgets
    )
    # Without metadata.repo the old label route still applies.
    assert backend.issue_matches_lead({"labels": ["shared-work"]}, widgets)
    # An explicit metadata.lead match is not a label fallback and still wins.
    assert backend.issue_matches_lead(
        {"metadata": {"lead": "harbor-lane", "repo": "acme-atelier/api"}}, widgets
    )


def test_cross_repo_generic_label_does_not_steal_lead_capacity(tmp_path: Path) -> None:
    roster = [
        {
            "slug": "harbor", "lead": "harbor-lane", "role": "lead",
            "labels": ["shared-work"], "repo": "acme-atelier/widgets", "sessions": [],
        },
        {
            "slug": "foundry", "lead": "foundry-lane", "role": "lead",
            "labels": ["shared-work"], "repos": ["acme-atelier/api"], "sessions": [],
        },
    ]
    wip = [
        _live("syn-widgets", metadata={"repo": "acme-atelier/widgets"}, labels=["shared-work"]),
        _live("syn-api", metadata={"repo": "acme-atelier/api"}, labels=["shared-work"], assignee="agent:coder-b"),
    ]
    state = _assemble(tmp_path, wip=wip, roster=roster)
    assert _lead(state, "harbor")["coding_workers"] == 1
    assert _lead(state, "foundry")["coding_workers"] == 1


# --- Real board shape: bare repo names, generic labels, no metadata.lead ---
#
# Roster rows declare a repo as a bare name plus labels. Beads carry
# `metadata.repo` as a bare name, often only a generic label (or none), and no
# `metadata.lead`. Only one full owner/name slug is known to the board.


def _bare_roster() -> list[dict[str, Any]]:
    return [
        {"slug": "harbor", "lead": "harbor-lane", "role": "lead", "repo": "widgets",
         "labels": ["coding"], "sessions": []},
        {"slug": "foundry", "lead": "foundry-lane", "role": "lead", "repo": "gears",
         "labels": ["coding"], "sessions": []},
    ]


def _one_full_slug_cfg(tmp_path: Path, repo: str) -> BoardConfig:
    """The board knows exactly one full owner/name slug, from a configured web lead."""
    return BoardConfig(
        demo=False, state_dir=tmp_path / "state",
        web_leads={"board": LeadMetaConfig(slug="board", lead="board-lane", repo=repo)},
    )


def test_bare_repo_names_resolve_to_one_known_owner_and_are_all_queried(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Two bare-name repos under the one owner the board knows: both are read, each once."""
    cfg = _one_full_slug_cfg(tmp_path, "fabric-shed/tools")
    roster = _bare_roster()
    wip = [
        _live("real-1", metadata={"repo": "widgets"}, labels=["coding"]),
        _live("real-2", metadata={"repo": "gears"}, labels=["coding"]),
    ]
    rec = _GhRecorder([_open_pr(401, "feature-real-2")])
    monkeypatch.setattr(backend.subprocess, "run", rec)

    repos = backend._board_known_repos(cfg, wip, roster, in_progress=wip)
    # The board's own one full slug is known too; the two bare names resolve under its owner.
    assert sorted(repos) == ["fabric-shed/gears", "fabric-shed/tools", "fabric-shed/widgets"]

    state = _assemble_with_cfg(cfg, tmp_path, wip=wip, roster=roster)
    assert _lead(state, "harbor")["coding_workers"] == 1
    assert _lead(state, "foundry")["pr_pending"] == 1
    assert _lead(state, "foundry")["coding_workers"] == 0

    asked = sorted(c["args"][c["args"].index("--repo") + 1] for c in rec.calls)
    assert asked == ["fabric-shed/gears", "fabric-shed/tools", "fabric-shed/widgets"]


def test_configured_web_lead_repo_resolves_a_bare_name_before_the_single_owner(
    tmp_path: Path
) -> None:
    """A web lead that names `owner/name` resolves its own bare name even with other owners about."""
    cfg = BoardConfig(
        demo=False, state_dir=tmp_path / "state",
        web_leads={
            "widgets": LeadMetaConfig(slug="widgets", repo="weaver-loft/widgets"),
            "gears": LeadMetaConfig(slug="gears", repo="cog-house/gears"),
        },
    )
    roster = [
        {"slug": "harbor", "lead": "harbor-lane", "role": "lead", "repo": "widgets", "sessions": []},
        {"slug": "foundry", "lead": "foundry-lane", "role": "lead", "repo": "gears", "sessions": []},
    ]
    assert sorted(backend._board_known_repos(cfg, [], roster)) == ["cog-house/gears", "weaver-loft/widgets"]


def test_ambiguous_owner_is_skipped_never_guessed(tmp_path: Path) -> None:
    """One bare name, two owners known: skip it rather than pick one."""
    cfg = BoardConfig(
        demo=False, state_dir=tmp_path / "state",
        sidebar_repos=["north-shop/tools", "south-shop/relay"],
    )
    roster = [{"slug": "harbor", "lead": "harbor-lane", "role": "lead", "repo": "widgets", "sessions": []}]
    # The two full slugs are known as themselves; the bare `widgets` names no single owner.
    assert sorted(backend._board_known_repos(cfg, [{"metadata": {"repo": "tools"}}], roster)) == [
        "north-shop/tools", "south-shop/relay"]
    # A bare name under two owners is skipped, never guessed onto either: only the two
    # full slugs come back, and neither is a guess at which `widgets` was meant.
    assert sorted(backend._board_known_repos(cfg, [{"metadata": {"repo": "widgets"}}], roster)) == [
        "north-shop/tools", "south-shop/relay"]
    # The same name under one owner only does resolve.
    cfg.sidebar_repos = ["north-shop/tools"]
    assert backend._board_known_repos(cfg, [{"metadata": {"repo": "widgets"}}], roster) == ["north-shop/tools", "north-shop/widgets"]


def test_coordinator_slugs_are_not_queried_and_in_progress_repos_come_first(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = BoardConfig(
        demo=False, state_dir=tmp_path / "state",
        web_leads={"board": LeadMetaConfig(slug="board", repo="orchard/commits")},
        sidebar_repos=[f"orchard/extra-{n}" for n in range(12)],
    )
    roster = [
        {"slug": "traffic", "lead": "traffic-lane", "role": "coordinator", "repo": "commits", "sessions": []},
        {"slug": "harbor", "lead": "harbor-lane", "role": "lead", "repo": "widgets", "sessions": []},
    ]
    wip = [{"id": f"busy-{n}", "metadata": {"repo": "widgets"}} for n in range(3)]
    monkeypatch.setattr(backend, "_GH_OPEN_PR_MAX_REPOS", 2)
    repos = backend._board_known_repos(cfg, wip, roster, in_progress=wip)
    # The in-progress Beads' repo is read first, so the cap keeps it; the coordinator's is never read.
    assert repos[0] == "orchard/widgets"
    assert "orchard/commits" not in repos
    assert len(repos) == len(set(repos)) == 2


def test_repo_alone_attributes_a_bead_with_no_labels_and_no_lead(tmp_path: Path) -> None:
    """A Bead whose only signal is `metadata.repo` belongs to the lead declaring that repo."""
    roster = _bare_roster()
    wip = [
        _live("real-solo", metadata={"repo": "widgets"}),
        _pr_open("real-solo-g", metadata={"repo": "gears"}, pr_url="https://git.example.org/x/y/pull/9"),
    ]
    state = _assemble(tmp_path, wip=wip, roster=roster)
    assert _lead(state, "harbor")["coding_workers"] == 1
    assert _lead(state, "harbor")["pr_pending"] == 0
    assert _lead(state, "foundry")["pr_pending"] == 1
    assert _lead(state, "foundry")["coding_workers"] == 0


def test_generic_label_shared_by_two_leads_is_counted_once_by_repo(tmp_path: Path) -> None:
    """Both roster rows carry the generic `coding` label: the repo decides, and only once."""
    roster = _bare_roster()
    wip = [
        _live("real-w", metadata={"repo": "widgets"}, labels=["coding"]),
        _live("real-g", metadata={"repo": "gears"}, labels=["coding"]),
    ]
    state = _assemble(tmp_path, wip=wip, roster=roster)
    assert _lead(state, "harbor")["coding_workers"] == 1
    assert _lead(state, "foundry")["coding_workers"] == 1
    assert _lead(state, "harbor")["work"][0]["id"] == "real-w"
    assert _lead(state, "foundry")["work"][0]["id"] == "real-g"


def test_explicit_lead_and_session_routes_still_work_beside_repo(tmp_path: Path) -> None:
    """An explicit `metadata.lead` outranks a repo, and a session still claims a Bead on its own."""
    roster = _bare_roster()
    roster[0]["sessions"] = ["ses_harbor_coder"]
    wip = [
        # Names foundry's lead while sitting in harbor's repo: the explicit lead wins.
        _live("real-lead", metadata={"lead": "foundry-lane", "repo": "widgets"}),
        # No repo, no label: harbor's session in the assignee is all there is.
        _live("real-sess", assignee="agent:worker:ses_harbor_coder"),
    ]
    state = _assemble(tmp_path, wip=wip, roster=roster)
    assert [i["id"] for i in _lead(state, "foundry")["work"]] == ["real-lead"]
    assert _lead(state, "foundry")["coding_workers"] == 1
    assert [i["id"] for i in _lead(state, "harbor")["work"]] == ["real-sess"]


# --- GitHub reads: per-repo cache, concurrent, a failure backs off and serves the last good value ---


class _GhByRepo:
    """Answers each `gh pr list --repo X` from a per-repo table; records every call."""

    def __init__(self, table: dict[str, Any]) -> None:
        self.table = table
        self.calls: list[str] = []
        self.lock = threading.Lock()
        self.active = 0
        self.max_active = 0

    def __call__(self, args: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        repo = args[args.index("--repo") + 1]
        with self.lock:
            self.calls.append(repo)
            self.active += 1
            self.max_active = max(self.max_active, self.active)
        try:
            time.sleep(0.01)
            answer = self.table.get(repo, [])
            if isinstance(answer, BaseException):
                raise answer
            return subprocess.CompletedProcess(args, 0, stdout=json.dumps(answer), stderr="")
        finally:
            with self.lock:
                self.active -= 1


def test_one_failing_repo_does_not_disable_caching_for_the_others(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`gears` fails, `widgets` succeeds: widgets is cached, gears is retried after a short backoff."""
    monkeypatch.setattr(backend, "_OPEN_PR_CACHE_TTL_SECONDS", 60.0)
    monkeypatch.setattr(backend, "_GH_OPEN_PR_FAILURE_BACKOFF_S", 0.0)
    repos = ("fabric-shed/gears", "fabric-shed/widgets")
    table: dict[str, Any] = {
        "fabric-shed/gears": subprocess.TimeoutExpired(cmd=["gh"], timeout=3.0),
        "fabric-shed/widgets": [_open_pr(1, "feature-real-w")],
    }
    rec = _GhByRepo(table)
    monkeypatch.setattr(backend.subprocess, "run", rec)

    first = backend.github_open_pr_head_refs(repos)
    assert first["fabric-shed/widgets"] == frozenset({"feature-real-w"})

    table["fabric-shed/widgets"] = [_open_pr(2, "feature-later-never-read")]
    second = backend.github_open_pr_head_refs(repos)
    # widgets came from cache (the new branch is not visible); gears was read again and still fails.
    assert second["fabric-shed/widgets"] == frozenset({"feature-real-w"})
    assert "feature-later-never-read" not in second["fabric-shed/widgets"]
    widgets_reads = rec.calls.count("fabric-shed/widgets")
    assert widgets_reads == 1
    assert rec.calls.count("fabric-shed/gears") == 2


def test_failed_repo_serves_its_last_good_value(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A repo that read fine, then fails: the refresh keeps serving what it last had."""
    monkeypatch.setattr(backend, "_OPEN_PR_CACHE_TTL_SECONDS", 0.0)
    monkeypatch.setattr(backend, "_GH_OPEN_PR_FAILURE_BACKOFF_S", 0.0)
    repo = ("fabric-shed/widgets",)
    table: dict[str, Any] = {"fabric-shed/widgets": [_open_pr(5, "feature-real-good")]}
    rec = _GhByRepo(table)
    monkeypatch.setattr(backend.subprocess, "run", rec)

    refs = backend.github_open_pr_head_refs(repo)
    assert refs["fabric-shed/widgets"] == frozenset({"feature-real-good"})
    table["fabric-shed/widgets"] = OSError("gh went away")
    again = backend.github_open_pr_head_refs(repo)
    assert again["fabric-shed/widgets"] == frozenset({"feature-real-good"})


def test_repo_whose_last_pr_closed_drops_its_branches_on_that_same_refresh(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A read that succeeds with no open PRs returns none at once; a failed one keeps the last good value."""
    monkeypatch.setattr(backend, "_OPEN_PR_CACHE_TTL_SECONDS", 0.0)
    monkeypatch.setattr(backend, "_GH_OPEN_PR_FAILURE_BACKOFF_S", 0.0)
    repo = ("fabric-shed/widgets",)
    table: dict[str, Any] = {"fabric-shed/widgets": [_open_pr(5, "feature-real-good")]}
    rec = _GhByRepo(table)
    monkeypatch.setattr(backend.subprocess, "run", rec)

    refs = backend.github_open_pr_head_refs
    assert refs(repo)["fabric-shed/widgets"] == frozenset({"feature-real-good"})

    # The last open PR closed: the read succeeds with nothing, and that same call says so.
    table["fabric-shed/widgets"] = []
    assert refs(repo)["fabric-shed/widgets"] == frozenset()

    # A later PR is seen again, and a failed read still serves the branches last read.
    table["fabric-shed/widgets"] = [_open_pr(6, "feature-real-next")]
    assert refs(repo)["fabric-shed/widgets"] == frozenset({"feature-real-next"})
    table["fabric-shed/widgets"] = OSError("gh went away")
    assert refs(repo)["fabric-shed/widgets"] == frozenset({"feature-real-next"})

    assert rec.calls.count("fabric-shed/widgets") == 4


def test_repeated_refresh_during_an_outage_makes_no_new_gh_calls(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """gh is down for every repo. The first refresh tries each once; later ones do not re-read."""
    monkeypatch.setattr(backend, "_OPEN_PR_CACHE_TTL_SECONDS", 60.0)
    monkeypatch.setattr(backend, "_GH_OPEN_PR_FAILURE_BACKOFF_S", 3600.0)
    # gh is down for every repo the board knows, including its own one full slug.
    table: dict[str, Any] = {
        "fabric-shed/widgets": FileNotFoundError("gh"),
        "fabric-shed/gears": FileNotFoundError("gh"),
        "fabric-shed/tools": FileNotFoundError("gh"),
    }
    rec = _GhByRepo(table)
    monkeypatch.setattr(backend.subprocess, "run", rec)
    roster = _bare_roster()
    wip = [
        _live("real-ow", metadata={"repo": "widgets"}, labels=["coding"]),
        _live("real-og", metadata={"repo": "gears"}, labels=["coding"]),
    ]
    def refresh() -> dict[str, Any]:
        return _assemble_with_cfg(_one_full_slug_cfg(tmp_path, "fabric-shed/tools"), tmp_path, wip=wip, roster=roster)

    for _ in range(4):
        refresh()
    # Every repo is tried exactly once across all four refreshes, then left alone.
    assert sorted(rec.calls) == ["fabric-shed/gears", "fabric-shed/tools", "fabric-shed/widgets"]
    # The failed repos carry no branches, so every Bead still counts as coding.
    state = refresh()
    assert _lead(state, "harbor")["coding_workers"] == 1
    assert _lead(state, "foundry")["coding_workers"] == 1


def test_repos_are_read_concurrently_with_a_bounded_pool(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(backend, "_OPEN_PR_CACHE_TTL_SECONDS", 60.0)
    repos = tuple(f"fabric-shed/r{n}" for n in range(6))
    rec = _GhByRepo({r: [_open_pr(n, f"feature-n{n}")] for n, r in enumerate(repos)})
    monkeypatch.setattr(backend.subprocess, "run", rec)
    refs = backend.github_open_pr_head_refs(repos)
    assert sum(len(v) for v in refs.values()) == 6
    assert rec.max_active > 1
    assert rec.max_active <= backend._GH_OPEN_PR_MAX_WORKERS
    assert len(rec.calls) == 6


def test_head_branch_matches_only_within_the_beads_repo(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A branch for the same Bead id in another repo is not that Bead's pull request."""
    cfg = _one_full_slug_cfg(tmp_path, "fabric-shed/tools")
    roster = _bare_roster()
    wip = [
        _live("real-x", metadata={"repo": "widgets"}, labels=["coding"]),
        _live("real-y", metadata={"repo": "gears"}, labels=["coding"]),
    ]

    def fake_run(args: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        repo = args[args.index("--repo") + 1]
        # Only gears holds a branch for real-x; widgets holds one for real-y.
        rows = {"fabric-shed/gears": [_open_pr(77, "feature-real-x")],
                "fabric-shed/widgets": [_open_pr(78, "feature-real-y")]}.get(repo, [])
        return subprocess.CompletedProcess(args, 0, stdout=json.dumps(rows), stderr="")

    monkeypatch.setattr(backend.subprocess, "run", fake_run)
    state = _assemble_with_cfg(cfg, tmp_path, wip=wip, roster=roster)
    # real-x is widgets': the gears branch for its id is not its PR. Same for real-y.
    assert _lead(state, "harbor")["pr_pending"] == 0 and _lead(state, "harbor")["coding_workers"] == 1
    assert _lead(state, "foundry")["pr_pending"] == 0 and _lead(state, "foundry")["coding_workers"] == 1


def test_a_bead_is_never_counted_under_two_leads_by_repo_and_label(tmp_path: Path) -> None:
    """One Bead, two routes to two leads: it lands under exactly one, the repo's."""
    roster = _bare_roster()
    roster[0]["sessions"] = ["ses_harbor_coder"]
    wip = [
        # By repo it is foundry's; by harbor's session it is also harbor's.
        _live("real-both", assignee="agent:worker:ses_harbor_coder", metadata={"repo": "gears"}, labels=["coding"]),
    ]
    state = _assemble(tmp_path, wip=wip, roster=roster)
    counted = [l["roster"]["slug"] for l in state["leads"] if any(i["id"] == "real-both" for i in l["work"])]
    assert counted == ["foundry"]
    total = sum(l["coding_workers"] for l in state["leads"])
    assert total == 1
