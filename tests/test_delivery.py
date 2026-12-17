"""v0.6: the board refreshes itself, hands each answer to the delivery command,
and passes the board credential on its own writes only."""

from __future__ import annotations

import json
import stat
import time
from pathlib import Path

from amaryl.asks import answer_once
from amaryl.backend import load_state
from amaryl.config import load_board_token, load_config
from amaryl.delivery import Delivery, delivery_status, start_delivery
from test_rexapi import store  # noqa: F401  (fixture)


def _script(path: Path, body: str) -> Path:
    path.write_text("#!/bin/sh\n" + body, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IEXEC)
    return path


def _fake_deliver(tmp_path: Path) -> tuple[Path, Path]:
    """Records its argument and whether it saw the board token, then prints one line."""
    log = tmp_path / "deliver-calls.txt"
    fake = _script(tmp_path / "answer-deliver",
                   f'echo "$1 token=${{BDX_BOARD_TOKEN:-none}}" >> {log}\necho "starting"\necho "prompted owner of $1"\n')
    return fake, log


def _record_deliveries(monkeypatch) -> list[Delivery]:
    """Every delivery the CLI starts, so a test waits on its process instead of the clock."""
    import amaryl.rexapi as rexapi

    started: list[Delivery] = []
    real = rexapi.start_delivery

    def recording(cfg, issue):
        delivery = real(cfg, issue)
        started.append(delivery)
        return delivery

    monkeypatch.setattr(rexapi, "start_delivery", recording)
    return started


def _finished(delivery: Delivery) -> Delivery:
    assert delivery.proc is not None, delivery
    assert delivery.proc.wait(timeout=30) == 0
    return delivery


def _gate(bd, blocks: str, **meta: str) -> str:
    out = json.loads(bd("gate", "create", "--blocks", blocks, "--reason", "Decision", "--json"))
    gid = out["id"] if isinstance(out, dict) else out[0]["id"]
    args = []
    for key, value in meta.items():
        args += ["--set-metadata", f"{key}={value}"]
    if args:
        bd("update", gid, *args)
    return gid


def _use_delivery(tmp_path: Path, monkeypatch, command: str) -> None:
    monkeypatch.delenv("AMARYL_DELIVERY_COMMAND", raising=False)
    config = tmp_path / "board.toml"
    config.write_text(config.read_text(encoding="utf-8") + f'[delivery]\ncommand = "{command}"\n', encoding="utf-8")


def test_a_config_from_an_earlier_release_still_loads(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("AMARYL_DELIVERY_COMMAND", raising=False)
    monkeypatch.delenv("AMARYL_CREDENTIAL_FILE", raising=False)
    old = tmp_path / "old.toml"
    old.write_text(
        '[board]\ntitle = "Old"\nfast_refresh_seconds = 45\n'
        '[rex]\nrex_bin = "/x/rex"\ndraft_prompt = true\nsession_name = "founder"\nstate_dir = "~/st"\n'
        '[comments]\ndiscussion_template = "D {body}"\n'
        '[legacy-harness]\ndirectory = "/x/legacy-harness"\nopencode_bin = "/x/opencode"\nreply = true\n',
        encoding="utf-8",
    )
    cfg = load_config(old)
    assert cfg.title == "Old" and cfg.state_dir == Path("~/st").expanduser()
    assert cfg.refresh_seconds == 30
    assert cfg.delivery_command == "answer-deliver"
    assert cfg.credential_file == Path.home() / ".config/amaryl/board-token"
    assert not hasattr(cfg, "legacy_harness_directory") and not hasattr(cfg, "draft_prompt")

    new = tmp_path / "new.toml"
    new.write_text('[board]\nrefresh_seconds = 10\ncredential_file = "~/tok"\n[delivery]\ncommand = "deliver --quiet"\n',
                   encoding="utf-8")
    cfg = load_config(new)
    assert cfg.refresh_seconds == 10 and cfg.credential_file == Path("~/tok").expanduser()
    assert cfg.delivery_command == "deliver --quiet"


def test_an_answer_on_a_gate_delivers_to_the_bead_it_blocks_once(store, tmp_path: Path, monkeypatch) -> None:
    run, bd, show, _ = store
    fake, log = _fake_deliver(tmp_path)
    _use_delivery(tmp_path, monkeypatch, str(fake))
    started = _record_deliveries(monkeypatch)
    work = bd("q", "Ship the cache change", "-p", "1")
    bd("update", work, "--set-metadata", "owner_session=ses_lead_1")
    gate = _gate(bd, work, ask="Ship?", options="Yes|No")

    code, data = run("--answer", gate, "--body", "Yes")
    assert code == 0 and data["ok"], data
    assert data["delivery"] == {"target": work, "status": "started", "message": "delivery started"}
    assert "issue" not in data
    assert str(show(gate)["status"]) == "closed"
    _finished(started[0])
    assert log.read_text(encoding="utf-8").splitlines() == [f"{work} token=none"]
    assert started[0].log_path is not None
    assert started[0].log_path.read_text(encoding="utf-8").splitlines()[-1] == f"prompted owner of {work}"

    code, data = run("--answer", gate, "--body", "No")
    assert code == 1 and data["already_answered"] and "delivery" not in data
    assert len(started) == 1, "a refused answer starts no delivery"

    ask = bd("q", "Approve the budget", "-p", "1", "-l", "human")
    code, data = run("--answer", ask, "--body", "Approved")
    assert code == 0 and data["delivery"]["target"] == ask, "a non-gate ask is its own target"
    _finished(started[1])
    assert log.read_text(encoding="utf-8").splitlines() == [f"{work} token=none", f"{ask} token=none"]


def test_a_missing_delivery_command_leaves_the_answer_standing(store, tmp_path: Path, monkeypatch) -> None:
    run, bd, show, _ = store
    _use_delivery(tmp_path, monkeypatch, str(tmp_path / "no-such-deliver"))
    work = bd("q", "Pick the day", "-p", "1")
    gate = _gate(bd, work, ask="Which day?", options="Tue|Thu")
    code, data = run("--answer", gate, "--body", "Tue")
    assert code == 0 and data["ok"], data
    assert data["delivery"]["status"] == "unavailable" and "delivery unavailable" in data["delivery"]["message"]
    assert str(show(gate)["status"]) == "closed"


def test_only_board_writes_carry_the_board_token(store, tmp_path: Path, monkeypatch) -> None:
    run, bd, show, _ = store
    config = tmp_path / "board.toml"
    text = config.read_text(encoding="utf-8")
    real_bd = text.split('bd_bin = "', 1)[1].split('"', 1)[0]
    calls = tmp_path / "bd-calls.txt"
    wrapper = _script(tmp_path / "bd-wrapper", f'printf "%s %s\\n" "${{BDX_BOARD_TOKEN:-none}}" "$(echo "$*" | tr "\\n" " ")" >> {calls}\n'
                      f'exec "{real_bd}" "$@"\n')
    token_file = tmp_path / "board-token"
    token_file.write_text("tok-123\n", encoding="utf-8")
    config.write_text(text.replace(f'bd_bin = "{real_bd}"', f'bd_bin = "{wrapper}"'), encoding="utf-8")
    monkeypatch.setenv("AMARYL_CREDENTIAL_FILE", str(token_file))
    monkeypatch.setenv("BDX_BOARD_TOKEN", "inherited")  # never passed through

    work = bd("q", "Rotate the key", "-p", "1", "-l", "needs-me")
    gate = _gate(bd, work, ask="Rotate now?", options="Yes|No")
    label_ask = bd("q", "Pick a name", "-p", "1", "-l", "needs-me")

    # The CLI is not the board: it never reads the credential.
    run("--answer", label_ask, "--body", "beads-inbox")
    cli_lines = calls.read_text(encoding="utf-8").splitlines()
    assert cli_lines and all(line.startswith("none ") for line in cli_lines), cli_lines

    calls.unlink()
    cfg = load_config(config)
    assert load_board_token(cfg) and cfg.board_token == "tok-123"
    assert "tok-123" not in repr(cfg)
    result = answer_once(cfg, gate, "Yes")
    assert result["ok"] and "tok-123" not in result["message"], result
    lines = calls.read_text(encoding="utf-8").splitlines()
    writes = [line for line in lines if "--readonly" not in line]
    reads = [line for line in lines if "--readonly" in line]
    assert any(" gate resolve " in line for line in writes)
    assert any(" update " in line and "--remove-label needs-me" in line for line in writes), "the label move is a board write"
    assert writes and all(line.startswith("tok-123 ") for line in writes), writes
    assert reads and all(line.startswith("none ") for line in reads), reads

    fake, log = _fake_deliver(tmp_path)
    cfg.delivery_command = str(fake)
    delivery = start_delivery(cfg, result["issue"])
    assert delivery.status == "started" and delivery.target == work
    _finished(delivery)
    assert log.read_text(encoding="utf-8").splitlines() == [f"{work} token=none"], \
        "the delivery command never gets the board token"


def test_delivery_result_is_reported_by_delivery_status(tmp_path: Path) -> None:
    def finish_with_script(target: str, body: str) -> dict[str, str]:
        cfg = load_config()
        cfg.demo = False
        cfg.state_dir = tmp_path / f"st-{target}"
        script = _script(tmp_path / f"deliver-{target}.sh", body)
        cfg.delivery_command = str(script)
        delivery = start_delivery(cfg, {"id": target})
        assert delivery.proc is not None
        delivery.proc.wait(timeout=10)
        return delivery_status(cfg, [target])

    ok_res = finish_with_script(
        "w-ok",
        'echo \'{"ok": true, "status": "delivered", "session": "ses_lead_1", "via": "lead for app", "detail": "queued for ses_lead_1"}\'',
    )
    assert ok_res["state"] == "delivered" and ok_res["detail"] == "queued for ses_lead_1"

    fail_res = finish_with_script("w-fail", "echo 'lead blocked on a permission'; exit 3")
    assert fail_res["state"] == "failed" and fail_res["detail"] == "lead blocked on a permission"


def test_nudge_starts_delivery_once_and_skips_duplicate(store, tmp_path: Path, monkeypatch) -> None:
    from amaryl import rexapi

    run, bd, _, _ = store
    work = bd("q", "Check rollout health", "-p", "1")
    fake, log = _fake_deliver(tmp_path)
    deliveries: list[Delivery] = []
    real = rexapi.start_delivery

    def recording(cfg, issue):
        cfg.delivery_command = str(fake)
        d = real(cfg, issue)
        deliveries.append(d)
        return d

    monkeypatch.setattr(rexapi, "start_delivery", recording)

    code, data = run("--answer", work, "--body", "Status check on rollout", "--mode", "n", "--lead", "atlas")
    assert code == 0 and data["ok"] and not data["duplicate"], data
    assert data["delivery"]["status"] == "started" and data["delivery"]["target"] == work
    assert len(deliveries) == 1
    _finished(deliveries[0])
    assert log.read_text(encoding="utf-8").splitlines() == [f"{work} token=none"]

    # Duplicate nudge within window must NOT trigger a second delivery
    code2, data2 = run("--answer", work, "--body", "Status check on rollout", "--mode", "n", "--lead", "atlas")
    assert code2 == 0 and data2["ok"] and data2["duplicate"] is True, data2
    assert "delivery" not in data2
    assert len(deliveries) == 1
