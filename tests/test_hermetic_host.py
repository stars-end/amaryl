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
    ones the conftest itself points at nonexistent files."""
    leaked = sorted(
        n
        for n in os.environ
        if n.startswith(("OPENCODE_", "BEADS_", "BD_"))
        or (n.startswith("AMARYL_") and n not in _CONFTEST_OWNED)
        or n == "WORKER_POOL_STATE"  # legacy private-harness variable, ignored by Amaryl
    )
    assert leaked == [], leaked
    for owned in _CONFTEST_OWNED:
        assert os.environ[owned], owned  # still set, so config never falls back to the user's


_CONFTEST_OWNED = {
    "AMARYL_CONFIG",
    "AMARYL_CREDENTIAL_FILE",
    "AMARYL_DELIVERY_COMMAND",
    "AMARYL_WORKER_POOL_STATE",
    "AMARYL_AGY_CHAIR_MAP",
}


def test_config_never_inherits_host_env_overrides() -> None:
    """BoardConfig() and load_config() see none of the host's AMARYL_* overrides."""
    cfg = load_config(demo=True)
    assert cfg.shipping_speed_dir is None
    assert cfg.scopes_dir is None
    assert cfg.web_worker_pool_state is None
    assert cfg.push_edge_url == "" and cfg.web_allowed_node_keys == []
    assert cfg.review_command == BoardConfig().review_command


def test_worker_pool_state_never_falls_back_to_the_host() -> None:
    """Outside demo mode a config with no worker_pool_state of its own would read the
    host's ~/.local/state/worker-pool/hosts.json and list its live workers. Here that
    resolves to a file that does not exist, so no host worker can appear in an inventory."""
    from amaryl.session_identity import read_worker_pool_hosts

    resolved = BoardConfig(demo=False).resolved_worker_pool_state
    assert not resolved.exists(), resolved
    assert "no-worker-pool" in resolved.name or resolved.parent.name == "no-worker-pool", resolved
    assert read_worker_pool_hosts(resolved) == []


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


def test_tmp_path_is_short_enough_for_a_unix_socket(tmp_path: Path) -> None:
    """A Unix socket under tmp_path fits in sun_path (107 bytes), whatever the host's TMPDIR.

    Tests bind sockets below tmp_path at pytest's deepest path (a long test name, a
    numbered retained run, an xdist worker dir). On a host whose TMPDIR is long that
    overflows sun_path and every socket-binding test fails with
    "OSError: AF_UNIX path too long". conftest.py keeps the temp root short enough.
    """
    import socket

    # Reproduce the deepest path pytest builds under the temp root: a sibling test dir
    # with a 30-char name (pytest's truncation) and the longest socket name the suite uses.
    deep = tmp_path.parent / ("t" * 30) / "agy-acp.sock"
    assert len(str(deep).encode()) <= 107, f"tmp_path root too long for Unix sockets: {tmp_path.parent}"
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.bind(str(tmp_path / "probe.sock"))  # raises OSError if the host's TMPDIR leaked in
