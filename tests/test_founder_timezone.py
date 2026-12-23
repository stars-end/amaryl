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
from amaryl import config as _config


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


# ---- BROWSER=rex-open -----------------------------------------------------------------
#
# An agent Amaryl spawns runs on the host, but a URL it wants to open (an OAuth callback,
# a worker's dev preview) is for the founder's own device. With `[board] browser = "rex-open"`
# every spawned agent gets `BROWSER=rex-open`, the Rex helper that forwards the localhost
# port and opens the link on the founder's paired device. Off unless configured, and
# never wired when the helper is missing from PATH (a dangling BROWSER breaks every URL
# open in the agent). Amaryl does not forward ports itself: that is Rex's job.


def test_browser_is_off_by_default_and_leaves_the_host_browser_alone(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BROWSER", "firefox")
    monkeypatch.delenv("AMARYL_BROWSER", raising=False)
    assert BoardConfig().browser == ""
    assert BoardConfig().agent_env()["BROWSER"] == "firefox"  # inherited, untouched
    assert workers._sanitized_env()["BROWSER"] == "firefox"


def test_browser_loads_from_the_config_file_and_from_the_env(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "config.toml"
    path.write_text('[board]\nbrowser = "rex-open"\n', encoding="utf-8")
    assert load_config(path).browser == "rex-open"
    monkeypatch.setenv("AMARYL_BROWSER", "rex-open")
    assert load_config(None).browser == "rex-open"


def test_unknown_browser_value_is_rejected_at_load(tmp_path) -> None:
    path = tmp_path / "config.toml"
    path.write_text('[board]\nbrowser = "xdg-open"\n', encoding="utf-8")
    with pytest.raises(ValueError, match="browser"):
        load_config(path)
    monkey = pytest.MonkeyPatch()
    monkey.setattr("os.environ", {**os.environ, "AMARYL_BROWSER": "open -a Safari"})
    try:
        with pytest.raises(ValueError, match="browser"):
            load_config(None)
    finally:
        monkey.undo()


def _rex_open_installed(name: str) -> str | None:
    """Pretend the Rex helper is installed, and nothing else changed on PATH."""
    return "/usr/bin/rex-open" if name == "rex-open" else None


def test_agent_env_sets_rex_open_when_configured_and_installed(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BROWSER", "firefox")
    monkeypatch.setattr(_config.shutil, "which", _rex_open_installed)
    env = BoardConfig(browser="rex-open").agent_env()
    assert env["BROWSER"] == "rex-open"
    # An explicit base is respected and overridden for BROWSER, exactly as for TZ.
    env = BoardConfig(browser="rex-open").agent_env({"BROWSER": "firefox", "KEEP": "1"})
    assert env == {"TZ": DEFAULT_TIMEZONE, "BROWSER": "rex-open", "KEEP": "1"}


def test_agent_env_never_leaves_a_dangling_browser_when_rex_open_is_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    """Configured but absent from PATH: the host value stays, so a URL open still works."""
    monkeypatch.setenv("BROWSER", "firefox")
    monkeypatch.setattr(_config.shutil, "which", lambda name: None)
    assert BoardConfig(browser="rex-open").agent_env()["BROWSER"] == "firefox"
    monkeypatch.delenv("BROWSER")
    assert "BROWSER" not in BoardConfig(browser="rex-open").agent_env()


def test_worker_env_sets_rex_open_when_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BROWSER", "firefox")
    monkeypatch.setattr(_config.shutil, "which", _rex_open_installed)
    assert workers._sanitized_env(browser="rex-open")["BROWSER"] == "rex-open"
    # Unconfigured workers never touch BROWSER.
    assert workers._sanitized_env()["BROWSER"] == "firefox"
    # Configured but not installed: no dangling value.
    monkeypatch.setattr(_config.shutil, "which", lambda name: None)
    assert workers._sanitized_env(browser="rex-open")["BROWSER"] == "firefox"


def test_worker_launch_command_env_has_rex_open_browser(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    """End to end: a real local worker launch spawns its runner with BROWSER=rex-open."""
    monkeypatch.setenv("BROWSER", "firefox")
    monkeypatch.setattr(_config.shutil, "which", _rex_open_installed)
    seen = tmp_path / "env.txt"
    runner = tmp_path / "runner.sh"
    runner.write_text(f'#!/bin/sh\nprintf %s "$BROWSER" > "{seen}"\n', encoding="utf-8")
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
        browser="rex-open",
    )
    res = adapter.launch(workers.WorkerLaunchRequest("bd-x", str(repo), "do it"))
    assert res.ok, res.error
    for _ in range(50):
        if seen.exists() and seen.read_text().strip():
            break
        time.sleep(0.1)
    assert seen.read_text().strip() == "rex-open"


def test_resolve_worker_adapters_get_the_configured_browser() -> None:
    cfg = BoardConfig(browser="rex-open", workers_adapter="local")
    assert workers.resolve_worker_adapter(cfg).browser == "rex-open"
    cfg = BoardConfig(browser="rex-open", workers_adapter="command")
    assert workers.resolve_worker_adapter(cfg).browser == "rex-open"
