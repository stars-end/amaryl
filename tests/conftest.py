"""Tests never read the user's own config or board credential, and never run their delivery command."""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest


@pytest.fixture(autouse=True)
def _no_user_config(tmp_path_factory, monkeypatch) -> None:
    root = tmp_path_factory.mktemp("no-user-config")
    missing = root / "config.toml"
    monkeypatch.setenv("AMARYL_CONFIG", str(missing))
    monkeypatch.setenv("AMARYL_CREDENTIAL_FILE", str(root / "board-token"))
    monkeypatch.setenv("AMARYL_DELIVERY_COMMAND", "amaryl-test-no-delivery-command")
    assert not missing.exists() and not (root / "board-token").exists()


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
