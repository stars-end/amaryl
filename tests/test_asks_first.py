"""Asks first: gates replace label asks without showing twice, drafts wait,
deferred asks stay hidden, and recommendations match options exactly."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from amaryl.cli import main
from amaryl.config import load_config
from test_rexapi import store  # noqa: F401  (fixture)


def test_cli_runs_one_action_per_call(capsys) -> None:
    with pytest.raises(SystemExit):
        main(["--demo", "--draft", "x-1", "--body", "y", "--answer", "x-1"])
    assert "not allowed with" in capsys.readouterr().err


def _gate(bd, blocks: str, **meta: str) -> str:
    out = json.loads(bd("gate", "create", "--blocks", blocks, "--reason", "Decision", "--json"))
    gid = out["id"] if isinstance(out, dict) else out[0]["id"]
    args = []
    for key, value in meta.items():
        args += ["--set-metadata", f"{key}={value}"]
    if args:
        bd("update", gid, *args)
    return gid


def test_a_label_ask_converted_to_a_gate_shows_once_and_answering_moves_the_label(store) -> None:
    run, bd, show, _ = store
    ask = bd("q", "Rotate the token", "-p", "1", "-l", "needs-me")
    bd("update", ask, "--assignee", "ops")
    gate = _gate(bd, ask, ask="Reissue the token?", rec="Yes", options="Yes|No")

    _, queue = run("--queue-json")
    needs = [i["id"] for i in queue["items"] if i["needs_you"]]
    assert needs == [gate], f"the label ask hides behind its gate: {needs}"

    code, data = run("--answer", gate, "--body", "Yes")
    assert code == 0 and data["ok"] and f"Moved {ask}" in data["message"], data
    labels = set(show(ask).get("labels") or [])
    assert "needs-me" not in labels and "answered" in labels
    assert str(show(ask)["status"]) == "open", "the owner's Bead is not closed"

    _, queue = run("--queue-json")
    assert not [i for i in queue["items"] if i["needs_you"]]
    waiting = [(i["id"], i["owner"]) for i in queue["items"] if i["section"] == "WAITING"]
    assert waiting == [(gate, "ops")], f"one waiting row, through the gate: {waiting}"


def test_a_stored_draft_waits_for_the_board_and_calls_nothing_else(store, tmp_path: Path) -> None:
    """The old [rex] draft_prompt key still loads, and a draft no longer starts any prompt."""
    run, bd, show, _ = store
    work = bd("q", "Pick the window", "-p", "1")
    gate = _gate(bd, work, ask="Which day?", options="Tue|Thu")
    config = tmp_path / "board.toml"
    text = config.read_text(encoding="utf-8").replace("[rex]\n", "[rex]\nrex_bin = \"/nonexistent/rex\"\ndraft_prompt = true\n")
    config.write_text(text, encoding="utf-8")

    code, data = run("--draft", gate, "--body", "Tue")
    assert code == 0 and data["ok"] and "confirm it on the board" in data["message"], data
    assert "prompted" not in data and "delivery" not in data, "a draft starts no prompt and no delivery"
    assert show(gate)["metadata"]["draft"] == "Tue"


def test_deferred_and_closed_asks_are_not_in_needs_you(store) -> None:
    run, bd, _, _ = store
    live = bd("q", "Live ask", "-p", "1", "-l", "human")
    later = bd("q", "Deferred ask", "-p", "1", "-l", "human")
    bd("defer", later, "--reason", "not now")
    _, queue = run("--queue-json")
    assert [i["id"] for i in queue["items"] if i["needs_you"]] == [live]


def test_waiting_skips_a_blocked_bead_that_is_deferred(store) -> None:
    """bd-ujiwp on the live board: an answered gate whose blocked Bead was deferred
    showed as 'waiting on <owner>' for days."""
    run, bd, _, _ = store
    work = bd("q", "Publish the repo", "-p", "2")
    bd("update", work, "--assignee", "owner")
    gate = _gate(bd, work, ask="Publish?", rec="Yes", options="Yes|No")
    assert run("--answer", gate, "--body", "Yes")[0] == 0
    bd("defer", work, "--reason", "later")  # inside the label slack too: a deferred Bead waits on nobody
    _, queue = run("--queue-json")
    assert not [i for i in queue["items"] if i["section"] == "WAITING"]


def test_recommendation_marks_only_the_option_it_names_exactly() -> None:
    from amaryl.asks import ask_fields

    cfg = load_config(demo=True)
    exact = {"metadata": {"ask": "Ship?", "rec": "Ship  Tuesday", "options": "Ship now|Ship Tuesday|Hold"}}
    fuzzy = {"metadata": {"ask": "Token?", "rec": "Restore or reissue one token with the same scope.",
                          "options": "Restore or reissue the token|Leave agent access off"}}
    assert ask_fields(cfg, exact)["rec_index"] == 1
    assert ask_fields(cfg, fuzzy)["rec_index"] is None, "no guessing from a shared prefix"
    assert ask_fields(cfg, fuzzy)["options"] == ["Restore or reissue the token", "Leave agent access off"]
