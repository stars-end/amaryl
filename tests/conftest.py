"""Tests never read the user's own config or board credential, and never run their delivery command.

They also never see the host they run on: ambient ``OPENCODE_*``/``AMARYL_*``/``BD_*``
environment and host-installed CLIs (a connected ``tailscale``, a ``review-ping``/``rex``,
an OpenCode server) must not be able to change a result. Every test starts from the
same blank host and sets exactly what it needs.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

# Prefixes of environment variables that steer Amaryl or its integrations. Cleared for
# every test so a developer shell (or a worker/CI runner with OPENCODE_* exported)
# cannot turn a unit test into an integration test against the host.
_ISOLATED_ENV_PREFIXES = ("OPENCODE_", "AMARYL_", "BEADS_", "BD_")
# Legacy private-harness variable no longer read by Amaryl; cleared so tests stay blank
# even when launched from an older host shell.
_ISOLATED_ENV_EXACT = ("WORKER_POOL_STATE",)

# CLIs whose presence on the host changes Amaryl's behaviour (auth mode, review targets,
# serve URL). Each gets a refusing stub on PATH: "installed, but not usable", which is
# the state of a machine without them. A test that needs one provides its own fake.
_HOST_CLI_STUBS = ("tailscale", "rex", "review-ping")

_REFUSING_STUB = "#!/bin/sh\nexit 1\n"

# Unix-domain socket paths are capped at 107 bytes on Linux (sun_path is 108 with the
# NUL). Tests bind sockets under tmp_path, and pytest builds those as
# <temproot>/pytest-of-<user>/pytest-<N>/<worker>/test_<name truncated to 30><k>/<file>.
# A host whose TMPDIR is long (a per-user or sandboxed temp dir) pushes that over the
# cap, and the bind fails with "OSError: AF_UNIX path too long" in every test that
# opens a socket. Reserve room for pytest's deepest path plus the longest socket name
# the suite uses, and when the default temp root leaves less, move the root to the
# shortest writable system temp dir. CI's /tmp is short, so this only ever fires where
# it is needed and changes nothing on a normal machine.
_UNIX_SOCKET_PATH_LIMIT = 107
# pytest-of-<user>/ is created under the root; below it:
_PYTEST_NUMBERED_DIR = len("pytest-999/")  # retained-run counter
_XDIST_WORKER_DIR = len("popen-gw12/")  # widest worker label pytest-xdist uses
_PYTEST_TEST_DIR = 30 + len("0/")  # test name truncated to 30 chars, uniquifying counter, separator
_LONGEST_SOCKET_NAME = len("agy-acp.sock")  # longest socket filename the suite binds
_SOCKET_PATH_BUDGET_BELOW_TEMPROOT = (
    len("pytest-of-unknown/") + _PYTEST_NUMBERED_DIR + _XDIST_WORKER_DIR + _PYTEST_TEST_DIR + _LONGEST_SOCKET_NAME
)
_SYSTEM_TEMP_ROOTS = ("/tmp", "/var/tmp", "/usr/tmp")


def _short_temp_root(default_root: Path) -> Path | None:
    """The shortest writable system temp dir when ``default_root`` is too long for
    sockets under tmp_path, else ``None`` (keep pytest's default)."""
    limit = _UNIX_SOCKET_PATH_LIMIT - _SOCKET_PATH_BUDGET_BELOW_TEMPROOT
    usable = [Path(p) for p in _SYSTEM_TEMP_ROOTS if Path(p).is_dir() and os.access(p, os.W_OK)]
    if not usable:
        return None
    shortest = min(usable, key=lambda p: (len(str(p)), str(p)))
    if len(str(default_root)) <= limit:
        return None  # the default fits: never move tmp_path on a normal machine
    if len(str(shortest)) > limit:
        return None  # nothing on this host is short enough; leave the default alone
    return shortest


def _isolated_host_bin(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """One directory of refusing CLI stubs, shared by every test in the session."""
    bin_dir = tmp_path_factory.getbasetemp() / "no-host-tools"
    bin_dir.mkdir(exist_ok=True)
    for name in _HOST_CLI_STUBS:
        stub = bin_dir / name
        if not stub.exists():
            stub.write_text(_REFUSING_STUB, encoding="utf-8")
            stub.chmod(0o755)
    return bin_dir


@pytest.fixture(autouse=True)
def _hermetic_host(tmp_path_factory, monkeypatch: pytest.MonkeyPatch) -> None:
    """Blank host: no ambient Amaryl/OpenCode env, no host CLIs, no user config or state."""
    for name in list(os.environ):
        if name.startswith(_ISOLATED_ENV_PREFIXES) or name in _ISOLATED_ENV_EXACT:
            monkeypatch.delenv(name, raising=False)
    # First on PATH, so `shutil.which("tailscale")` finds the stub, never the host's.
    monkeypatch.setenv("PATH", f"{_isolated_host_bin(tmp_path_factory)}{os.pathsep}{os.environ.get('PATH', '')}")

    # Then the user's own config, board credential and worker-pool state point at files
    # that do not exist. The pool file matters outside demo mode: a host that runs
    # worker-pool workers has a real ~/.local/state/worker-pool/hosts.json, and a config
    # without its own worker_pool_state would otherwise list its live workers.
    root = tmp_path_factory.mktemp("no-user-config")
    missing = root / "config.toml"
    monkeypatch.setenv("AMARYL_CONFIG", str(missing))
    monkeypatch.setenv("AMARYL_CREDENTIAL_FILE", str(root / "board-token"))
    monkeypatch.setenv("AMARYL_DELIVERY_COMMAND", "amaryl-test-no-delivery-command")
    monkeypatch.setenv("AMARYL_WORKER_POOL_STATE", str(root / "no-worker-pool" / "hosts.json"))
    monkeypatch.setenv("AMARYL_AGY_CHAIR_MAP", str(root / "agy-chair-map.json"))
    assert not missing.exists() and not (root / "board-token").exists()
    assert not (root / "no-worker-pool").exists()


def pytest_configure(config: pytest.Config) -> None:
    """Runs in the main process and in every xdist worker, before any tmp_path is made."""
    # Keep tmp_path short enough that a Unix socket under it fits in sun_path.
    # pytest reads this variable when it first resolves its basetemp, so setting it here
    # relocates every tmp_path; unset it to stay on pytest's own (TMPDIR-honouring) default.
    if not os.environ.get("PYTEST_DEBUG_TEMPROOT") and not config.getoption("--basetemp", default=None):
        moved = _short_temp_root(Path(tempfile.gettempdir()))
        if moved is not None:
            os.environ["PYTEST_DEBUG_TEMPROOT"] = str(moved)
            config._amaryl_temproot_moved = str(moved)  # type: ignore[attr-defined]

    # Prove the isolation in-process: the ambient env a test run was launched with is
    # visible here, before any fixture runs, and must be gone once one does.
    config._amaryl_ambient = sorted(  # type: ignore[attr-defined]
        n for n in os.environ if n.startswith(_ISOLATED_ENV_PREFIXES)
    )


def pytest_report_header(config: pytest.Config) -> str | None:
    lines = []
    ambient = getattr(config, "_amaryl_ambient", None) or []
    if ambient:
        lines.append(f"amaryl: isolating {len(ambient)} ambient env var(s) from the host: {', '.join(ambient)}")
    moved = getattr(config, "_amaryl_temproot_moved", None)
    if moved:
        lines.append(
            f"amaryl: tmp_path moved under {moved} so Unix sockets under it fit in sun_path "
            f"(the host's temp dir is longer than {_UNIX_SOCKET_PATH_LIMIT - _SOCKET_PATH_BUDGET_BELOW_TEMPROOT} bytes)"
        )
    return "\n".join(lines) or None


@pytest.fixture(scope="session")
def bd_template(tmp_path_factory) -> Path:
    """One empty stock `bd init` store (git repo + .beads) per session; tests copy it."""
    bd_bin = shutil.which("bd")
    if not bd_bin:
        pytest.skip("stock bd is not installed")
    repo = tmp_path_factory.mktemp("bd-template") / "answer-beads"
    repo.mkdir()
    env = {k: v for k, v in os.environ.items() if not k.startswith(("BEADS_", "BD_"))}
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    subprocess.run([bd_bin, "init", "--quiet", "--prefix", "ans"], cwd=repo, env=env, stdin=subprocess.DEVNULL,
                   capture_output=True, check=True)
    return repo
