"""The founder timezone is the single source of truth (default America/Los_Angeles).

The host VM may run in CET; nothing Amaryl shows or spawns may follow it.
"""
from __future__ import annotations

import os
import subprocess
import sys
import time
from datetime import datetime, timezone

import pytest

from amaryl import workers
from amaryl.config import DEFAULT_TIMEZONE, BoardConfig, load_config


def test_default_is_pacific_even_on_a_cet_host(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TZ", "Europe/Berlin")
    monkeypatch.delenv("AMARYL_TIMEZONE", raising=False)
    assert DEFAULT_TIMEZONE == "America/Los_Angeles"
    cfg = load_config(None)
    assert cfg.timezone == "America/Los_Angeles"
    assert cfg.founder_timezone == "America/Los_Angeles"


def test_config_file_overrides_the_default(tmp_path) -> None:
    path = tmp_path / "config.toml"
    path.write_text('[board]\ntimezone = "Asia/Tokyo"\n', encoding="utf-8")
    cfg = load_config(path)
    assert cfg.timezone == "Asia/Tokyo"
    assert cfg.founder_timezone == "Asia/Tokyo"


def test_invalid_timezone_falls_back_to_pacific_not_utc() -> None:
    cfg = BoardConfig(timezone="Mars/Olympus_Mons")
    assert cfg.founder_timezone == DEFAULT_TIMEZONE


def test_agent_env_carries_founder_tz_over_host_tz(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TZ", "Europe/Berlin")
    env = BoardConfig().agent_env()
    assert env["TZ"] == "America/Los_Angeles"
    # An explicit base is respected and still overridden for TZ only.
    env = BoardConfig(timezone="Asia/Tokyo").agent_env({"TZ": "UTC", "KEEP": "1"})
    assert env == {"TZ": "Asia/Tokyo", "KEEP": "1"}


def test_spawned_process_reports_founder_wall_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    """End to end: a child spawned with the agent env sees the founder clock."""
    monkeypatch.setenv("TZ", "Europe/Berlin")
    proc = subprocess.run(
        [sys.executable, "-c", "import datetime;print(datetime.datetime.now().astimezone().strftime('%z'))"],
        env=BoardConfig().agent_env(),
        capture_output=True,
        text=True,
        check=True,
    )
    # Compare against the real offset right now (works across DST changes).
    from zoneinfo import ZoneInfo

    expected = datetime.now(timezone.utc).astimezone(ZoneInfo("America/Los_Angeles")).strftime("%z")
    assert proc.stdout.strip() == expected


def test_worker_env_and_adapters_carry_tz(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TZ", "Europe/Berlin")
    assert workers._sanitized_env()["TZ"] == "America/Los_Angeles"
    monkeypatch.setenv("BDX_BOARD_TOKEN", "secret")
    assert "BDX_BOARD_TOKEN" not in workers._sanitized_env("Asia/Tokyo")
    assert workers._sanitized_env("Asia/Tokyo")["TZ"] == "Asia/Tokyo"


def test_worker_launch_command_env_has_founder_tz(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A real local worker launch spawns its runner with TZ=<founder timezone>."""
    monkeypatch.setenv("TZ", "Europe/Berlin")
    seen = tmp_path / "env.txt"
    runner = tmp_path / "runner.sh"
    probe = "import datetime;print(datetime.datetime.now().astimezone().utcoffset().total_seconds() / 3600)"
    runner.write_text(f'#!/bin/sh\n"{sys.executable}" -c \'{probe}\' > "{seen}"\n', encoding="utf-8")
    runner.chmod(0o755)
    repo = tmp_path / "repo"
    repo.mkdir()
    git = ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@example.com"]
    subprocess.run([*git, "init", "-q"], check=True)
    (repo / "f").write_text("x")
    subprocess.run([*git, "add", "f"], check=True)
    subprocess.run([*git, "commit", "-qm", "init"], check=True)
    adapter = workers.LocalWorktreeWorkerAdapter(
        base_dir=tmp_path / "wt",
        state_file=tmp_path / "workers.json",
        runner_cmd=[str(runner)],
        timezone="Asia/Tokyo",
    )
    res = adapter.launch(workers.WorkerLaunchRequest("bd-x", str(repo), "do it"))
    assert res.ok, res.error
    for _ in range(50):
        if seen.exists() and seen.read_text().strip():
            break
        time.sleep(0.1)
    assert float(seen.read_text().strip()) == 9.0


def test_resolve_worker_adapters_get_the_configured_zone() -> None:
    cfg = BoardConfig(timezone="Asia/Tokyo", workers_adapter="local")
    assert workers.resolve_worker_adapter(cfg).timezone == "Asia/Tokyo"
    cfg = BoardConfig(timezone="Asia/Tokyo", workers_adapter="command")
    assert workers.resolve_worker_adapter(cfg).timezone == "Asia/Tokyo"


@pytest.mark.parametrize("timezone", ["", "   ", "Mars/Olympus_Mons"])
def test_board_internals_emit_the_validated_zone_not_the_raw_config(timezone: str) -> None:
    """A blank or invalid [board] timezone must surface the default, never raw junk."""
    from amaryl.web import poller

    payload = poller.serialize_board_state(BoardConfig(timezone=timezone), {})
    assert payload["internals"]["timezone"] == DEFAULT_TIMEZONE
    assert payload["internals"]["timezone"] == BoardConfig(timezone=timezone).founder_timezone
