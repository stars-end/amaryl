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
from pathlib import Path

import pytest

# Prefixes of environment variables that steer Amaryl or its integrations. Cleared for
# every test so a developer shell (or a worker/CI runner with OPENCODE_* exported)
# cannot turn a unit test into an integration test against the host.
_ISOLATED_ENV_PREFIXES = ("OPENCODE_", "AMARYL_", "BEADS_", "BD_")

# CLIs whose presence on the host changes Amaryl's behaviour (auth mode, review targets,
# serve URL). Each gets a refusing stub on PATH: "installed, but not usable", which is
# the state of a machine without them. A test that needs one provides its own fake.
_HOST_CLI_STUBS = ("tailscale", "rex", "review-ping")

_REFUSING_STUB = "#!/bin/sh\nexit 1\n"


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
    """Blank host: no ambient Amaryl/OpenCode env, no host CLIs, no user config."""
    for name in list(os.environ):
        if name.startswith(_ISOLATED_ENV_PREFIXES):
            monkeypatch.delenv(name, raising=False)
    # First on PATH, so `shutil.which("tailscale")` finds the stub, never the host's.
    monkeypatch.setenv("PATH", f"{_isolated_host_bin(tmp_path_factory)}{os.pathsep}{os.environ.get('PATH', '')}")

    # Then the user's own config and board credential point at files that do not exist.
    root = tmp_path_factory.mktemp("no-user-config")
    missing = root / "config.toml"
    monkeypatch.setenv("AMARYL_CONFIG", str(missing))
    monkeypatch.setenv("AMARYL_CREDENTIAL_FILE", str(root / "board-token"))
    monkeypatch.setenv("AMARYL_DELIVERY_COMMAND", "amaryl-test-no-delivery-command")
    assert not missing.exists() and not (root / "board-token").exists()


def pytest_configure(config: pytest.Config) -> None:
    """Prove the isolation in-process: the ambient env a test run was launched with is
    visible here, before any fixture runs, and must be gone once one does."""
    config._amaryl_ambient = sorted(  # type: ignore[attr-defined]
        n for n in os.environ if n.startswith(_ISOLATED_ENV_PREFIXES)
    )


def pytest_report_header(config: pytest.Config) -> str | None:
    ambient = getattr(config, "_amaryl_ambient", None) or []
    if not ambient:
        return None
    return f"amaryl: isolating {len(ambient)} ambient env var(s) from the host: {', '.join(ambient)}"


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
