"""Tests for `amaryl init` standalone OSS config generator and model presets."""

from __future__ import annotations

import json
import tomllib
from pathlib import Path

import pytest

from amaryl.cli import main
from amaryl.config import load_config
from amaryl.init_wizard import (
    DEFAULT_PRESET,
    MODEL_PRESETS,
    render_config_toml,
    render_opencode_snippet,
    write_init_config,
)


@pytest.mark.parametrize("preset_id", sorted(MODEL_PRESETS.keys()))
def test_all_presets_render_valid_toml_and_load_cleanly(tmp_path: Path, preset_id: str) -> None:
    text = render_config_toml(
        preset_id=preset_id,
        owner_name="Alex",
        timezone="America/Los_Angeles",
        workspace_repo="acme-api",
        enable_agy=True,
        with_magpie=False,
    )
    parsed = tomllib.loads(text)
    assert parsed["board"]["owner_name"] == "Alex"
    assert parsed["beads"]["bd_bin"] == "bd"
    assert parsed["models"]["preset"] == preset_id
    assert parsed["models"]["runtime"] == "opencode+agy"
    assert parsed["usage"]["gateway_enabled"] is False

    cfg_path = tmp_path / f"{preset_id}.toml"
    cfg_path.write_text(text, encoding="utf-8")
    cfg = load_config(str(cfg_path))
    assert cfg.owner_name == "Alex"
    assert cfg.bd_bin == "bd"
    assert cfg.usage_gateway_enabled is False


def test_with_magpie_enables_optional_adapter(tmp_path: Path) -> None:
    cfg_path = write_init_config(
        tmp_path / "config.toml",
        preset_id=DEFAULT_PRESET,
        workspace_repo="demo-repo",
        with_magpie=True,
    )
    parsed = tomllib.loads(cfg_path.read_text(encoding="utf-8"))
    assert parsed["usage"]["gateway_enabled"] is True
    assert parsed["evals"]["magpie_routing_dir"] == "~/.config/magpie/routing"

    # Refuses to clobber existing file without --force
    with pytest.raises(FileExistsError):
        write_init_config(cfg_path, force=False)

    # Succeeds with --force
    write_init_config(cfg_path, preset_id="local-ollama", force=True)
    assert tomllib.loads(cfg_path.read_text(encoding="utf-8"))["models"]["preset"] == "local-ollama"


def test_cli_init_print_and_opencode_snippet(capsys: pytest.CaptureFixture[str]) -> None:
    assert main(["init", "--print", "--preset", "balanced", "--repo", "my-app"]) == 0
    out = capsys.readouterr().out
    parsed = tomllib.loads(out)
    assert parsed["models"]["preset"] == "balanced"
    assert parsed["web"]["default_lead"] == "my-app"

    assert main(["init", "--emit-opencode-snippet", "--preset", "frontier-workhorse"]) == 0
    snippet = json.loads(capsys.readouterr().out)
    assert "lead" in snippet["agent"]
    assert "worker" in snippet["agent"]
    assert snippet["agent"]["lead"]["model"] == MODEL_PRESETS["frontier-workhorse"].lead_model
