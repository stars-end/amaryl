"""The suite is hermetic: a test sees a blank host, whatever the machine it runs on.

These tests are the proof for the isolation fixtures in conftest.py. CI runs the suite
with hostile OPENCODE_* env exported and no built web bundle, so a regression in the
isolation turns these red instead of leaking into unrelated tests.
"""

from __future__ import annotations

import os
import shutil
from pathlib import Path

from amaryl import init_wizard, rexapi
from amaryl.config import BoardConfig, load_config


def test_ambient_opencode_and_amaryl_env_is_cleared() -> None:
    """No OPENCODE_*/AMARYL_* variable a worker shell exported reaches a test, apart from the
    three the conftest itself points at nonexistent files."""
    leaked = sorted(
        n
        for n in os.environ
        if n.startswith(("OPENCODE_", "BEADS_", "BD_")) or (n.startswith("AMARYL_") and n not in _CONFTEST_OWNED)
    )
    assert leaked == [], leaked
    for owned in _CONFTEST_OWNED:
        assert os.environ[owned], owned  # still set, so config never falls back to the user's


_CONFTEST_OWNED = {"AMARYL_CONFIG", "AMARYL_CREDENTIAL_FILE", "AMARYL_DELIVERY_COMMAND"}


def test_config_never_inherits_host_env_overrides() -> None:
    """BoardConfig() and load_config() see none of the host's AMARYL_* overrides."""
    cfg = load_config(demo=True)
    assert cfg.shipping_speed_dir is None
    assert cfg.scopes_dir is None
    assert cfg.web_worker_pool_state is None
    assert cfg.push_edge_url == "" and cfg.web_allowed_node_keys == []
    assert cfg.review_command == BoardConfig().review_command


def test_host_clis_are_stubbed_not_inherited() -> None:
    """tailscale / rex / review-ping resolve to the refusing stubs, never the host's binaries."""
    for name in ("tailscale", "rex", "review-ping"):
        found = shutil.which(name)
        assert found is not None, name  # "installed"...
        assert Path(found).parent.name == "no-host-tools", (name, found)  # ...but ours
    assert init_wizard.detect_tailscale_info()["running"] is False
    assert init_wizard.detect_tailscale_peers() == []
    cfg = BoardConfig(review_command="review-ping")
    assert rexapi._resolve_review_cmd(cfg) is not None  # resolves to the stub, which refuses
