"""Work view: per-owner in flight, stuck and shipped, from native Beads fields only."""

from __future__ import annotations

import random
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from amaryl.backend import NO_LANE, build_work_view


NOW = datetime(2030, 1, 10, 12, 0, tzinfo=timezone.utc)


def iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def item(iid: str, *, repo: str = "", lead: str = "", updated: timedelta = timedelta(hours=1),
         lease: timedelta | None = None, assignee: str = "worker-a") -> dict:
    meta = {k: v for k, v in (("repo", repo), ("lead", lead)) if v}
    row = {"id": iid, "title": f"title {iid}", "status": "in_progress", "assignee": assignee,
           "metadata": meta, "updated_at": iso(NOW - updated)}
    if lease is not None:
        row["lease_expires_at"] = iso(NOW + lease)
    return row


def lanes_by_name(view: list[dict]) -> dict[str, dict]:
    return {row["lane"]: row for row in view}


def ids(entries: list[dict]) -> list[str]:
    return [e["issue"]["id"] for e in entries]


def test_states_and_lanes() -> None:
    wip = [
        item("t-1", repo="app"),                                     # recent: in flight
        item("t-2", repo="app", updated=timedelta(days=3)),          # idle: stuck
        item("t-3", repo="app", updated=timedelta(days=3), lease=timedelta(hours=1)),  # live lease: in flight
        item("t-4", repo="app"),                                     # gate: waiting on you
        item("t-5", lead="tools"),                                   # lead when no repo
        item("t-6"),                                                 # no repo
        item("t-7", repo="app", updated=timedelta(days=3), lease=timedelta(hours=-1)),  # expired lease: stuck
        item("t-8", repo="app"),                                     # dependency: blocked
    ]
    closed = [{"id": "t-9", "title": "done", "status": "closed", "metadata": {"repo": "app"},
               "closed_at": iso(NOW - timedelta(hours=2))}]
    view = build_work_view(now=NOW, wip=wip, blocked_ids={"t-4", "t-8"}, gated_ids={"t-4"}, closed=closed)
    lanes = lanes_by_name(view)

    assert set(lanes) == {"app", "tools", NO_LANE}
    app = lanes["app"]
    assert sorted(ids(app["in_flight"])) == ["t-1", "t-3"]
    stuck = {e["issue"]["id"]: e["why"] for e in app["stuck"]}
    assert stuck["t-4"] == "waiting on you"
    assert stuck["t-8"] == "blocked"
    assert stuck["t-2"].startswith("idle") and stuck["t-7"].startswith("idle")
    assert ids(app["shipped"]) == ["t-9"]
    assert ids(lanes["tools"]["in_flight"]) == ["t-5"]
    assert ids(lanes[NO_LANE]["in_flight"]) == ["t-6"]
    assert view[-1]["lane"] == NO_LANE


def test_every_item_lands_exactly_once() -> None:
    """Generated inputs: each in-progress item is in flight or stuck in its lane, never both or lost."""
    rng = random.Random(7)
    for _ in range(200):
        wip = []
        for n in range(rng.randint(0, 12)):
            wip.append(item(
                f"g-{n}",
                repo=rng.choice(["", "app", "tools"]),
                lead=rng.choice(["", "", "ops"]),
                updated=timedelta(hours=rng.randint(0, 96)),
                lease=rng.choice([None, timedelta(hours=1), timedelta(hours=-1)]),
            ))
        wip += wip[: rng.randint(0, 2)]  # duplicate rows from union reads
        all_ids = {w["id"] for w in wip}
        blocked = {i for i in all_ids if rng.random() < 0.2}
        gated = {i for i in blocked if rng.random() < 0.5}
        view = build_work_view(now=NOW, wip=wip, blocked_ids=blocked, gated_ids=gated, closed=[])
        seen = [e["issue"]["id"] for row in view for k in ("in_flight", "stuck") for e in row[k]]
        assert sorted(seen) == sorted(all_ids)
        for row in view:
            for e in row["in_flight"] + row["stuck"]:
                meta = e["issue"]["metadata"]
                assert row["lane"] == (meta.get("repo") or meta.get("lead") or NO_LANE)
                if e["issue"]["id"] in blocked:
                    assert e in row["stuck"]
