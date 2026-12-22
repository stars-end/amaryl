"""A public install must not read private-harness env fallbacks or a private provider default path."""

from __future__ import annotations

import re
from pathlib import Path

import httpx
import pytest

from amaryl.config import BoardConfig, load_config
from amaryl.evals import build_evals_snapshot
from amaryl.usage import fetch_sailbox_usage

_PRIVATE_ENV_NAMES = (
    "DX_ALERTS_DIR",
    "DX_SHIPPING_SPEED_STATE_DIR",
    "WORKER_POOL_STATE",
    "SAILBOX_API_KEY",
    "SAILBOX_API_BASE",
    "SAILBOX_API_URL",
)


def test_runtime_modules_do_not_reference_private_env_names() -> None:
    package_root = Path(__file__).resolve().parents[1] / "amaryl"
    patterns = [
        (name, re.compile(rf"(?<![A-Za-z0-9_]){re.escape(name)}(?![A-Za-z0-9_])"))
        for name in _PRIVATE_ENV_NAMES
    ]
    hits: list[tuple[str, str]] = []
    for path in sorted(package_root.rglob("*.py")):
        source = path.read_text(encoding="utf-8")
        for name, pattern in patterns:
            if pattern.search(source):
                hits.append((str(path.relative_to(package_root)), name))
    assert hits == []


def test_public_defaults_ignore_private_env_fallbacks(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (
        "AMARYL_WORKER_POOL_STATE",
        "AMARYL_SHIPPING_SPEED_DIR",
        "AMARYL_ALERTS_DIR",
        "AMARYL_USAGE_SAILBOX_API_BASE",
        "AMARYL_SAILBOX_API_KEY",
        "AMARYL_MAGPIE_ROUTING_DIR",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("WORKER_POOL_STATE", str(tmp_path / "legacy-pool" / "hosts.json"))
    monkeypatch.setenv("DX_SHIPPING_SPEED_STATE_DIR", str(tmp_path / "legacy-shipping"))
    monkeypatch.setenv("DX_ALERTS_DIR", str(tmp_path / "legacy-alerts"))
    monkeypatch.setenv("SAILBOX_API_KEY", "legacy-key")
    monkeypatch.setenv("SAILBOX_API_BASE", "https://legacy-base.example")
    monkeypatch.setenv("SAILBOX_API_URL", "https://legacy-url.example")
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path / "xdg"))

    cfg = load_config(None)
    assert cfg.web_worker_pool_state is None
    assert cfg.resolved_worker_pool_state == Path.home() / ".local/state/worker-pool/hosts.json"
    assert cfg.shipping_speed_dir is None
    assert cfg.resolved_shipping_speed_dir == tmp_path / "xdg" / "dx-shipping-speed"
    assert cfg.alerts_dir is None
    assert cfg.resolved_alerts_dir == tmp_path / "xdg" / "dx-alerts"
    assert cfg.usage_sailbox_api_base == "https://api.sailbox.dev"
    assert cfg.evals_magpie_routing_dir is None
    assert cfg.resolved_evals_magpie_routing_dir is None

    seen_urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_urls.append(str(request.url))
        return httpx.Response(200, json={"sailboxes": []})

    client = httpx.Client(transport=httpx.MockTransport(handler))
    key_file = tmp_path / "sailbox-key"
    key_file.write_text("explicit-key\n", encoding="utf-8")
    cfg_sailbox = BoardConfig(usage_sailbox_api_key_file=key_file)
    res = fetch_sailbox_usage(cfg_sailbox, client=client)
    assert res["available"] is True
    assert seen_urls == ["https://api.sailbox.dev/v1/sailboxes"]


def test_no_magpie_default_path_and_explicit_settings_restore_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("AMARYL_MAGPIE_ROUTING_DIR", raising=False)
    cfg = load_config(None, demo=False)
    assert cfg.resolved_evals_magpie_routing_dir is None
    snap = build_evals_snapshot(cfg, window="24h")
    routing = snap["sources"]["routing"]
    assert routing["configured"] is False
    assert "magpie" not in str(routing.get("path", "")).lower()

    demo_snap = build_evals_snapshot(BoardConfig(demo=True), window="24h")
    assert "magpie" not in str(demo_snap["sources"]["routing"].get("path", "")).lower()

    routing_dir = tmp_path / "routing"
    routing_dir.mkdir()
    toml_path = tmp_path / "config.toml"
    toml_path.write_text(f'[evals]\nmagpie_routing_dir = "{routing_dir}"\n', encoding="utf-8")
    assert load_config(toml_path, demo=False).resolved_evals_magpie_routing_dir == routing_dir

    env_dir = tmp_path / "env-routing"
    monkeypatch.setenv("AMARYL_MAGPIE_ROUTING_DIR", str(env_dir))
    assert load_config(None, demo=False).resolved_evals_magpie_routing_dir == env_dir


def test_explicit_amaryl_env_and_config_restore_all_private_fallbacks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pool = tmp_path / "env-pool" / "hosts.json"
    shipping = tmp_path / "env-shipping"
    alerts = tmp_path / "env-alerts"
    monkeypatch.setenv("AMARYL_WORKER_POOL_STATE", str(pool))
    monkeypatch.setenv("AMARYL_SHIPPING_SPEED_DIR", str(shipping))
    monkeypatch.setenv("AMARYL_ALERTS_DIR", str(alerts))
    cfg_env = load_config(None)
    assert cfg_env.resolved_worker_pool_state == pool
    assert cfg_env.resolved_shipping_speed_dir == shipping
    assert cfg_env.resolved_alerts_dir == alerts

    for name in (
        "AMARYL_WORKER_POOL_STATE",
        "AMARYL_SHIPPING_SPEED_DIR",
        "AMARYL_ALERTS_DIR",
    ):
        monkeypatch.delenv(name, raising=False)
    toml_path = tmp_path / "config.toml"
    cfg_pool = tmp_path / "config-pool" / "hosts.json"
    cfg_shipping = tmp_path / "config-shipping"
    cfg_alerts = tmp_path / "config-alerts"
    cfg_routing = tmp_path / "config-routing"
    toml_path.write_text(
        f"""
[web]
worker_pool_state = "{cfg_pool}"

[shipping_speed]
dir = "{cfg_shipping}"

[alerts]
dir = "{cfg_alerts}"

[evals]
magpie_routing_dir = "{cfg_routing}"
""",
        encoding="utf-8",
    )
    cfg_toml = load_config(toml_path)
    assert cfg_toml.resolved_worker_pool_state == cfg_pool
    assert cfg_toml.resolved_shipping_speed_dir == cfg_shipping
    assert cfg_toml.resolved_alerts_dir == cfg_alerts
    assert cfg_toml.resolved_evals_magpie_routing_dir == cfg_routing


def test_sailbox_explicit_amaryl_env_restores_key_and_base(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name in ("AMARYL_SAILBOX_API_KEY", "AMARYL_USAGE_SAILBOX_API_BASE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("SAILBOX_API_KEY", "private-key")
    monkeypatch.setenv("SAILBOX_API_BASE", "https://private-base.example")
    monkeypatch.setenv("SAILBOX_API_URL", "https://private-url.example")

    seen: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((str(request.url), request.headers.get("Authorization", "")))
        return httpx.Response(200, json={"sailboxes": []})

    client = httpx.Client(transport=httpx.MockTransport(handler))
    cfg = BoardConfig()
    res = fetch_sailbox_usage(cfg, client=client)
    assert res["reason"] == "key_not_configured"
    assert seen == []

    monkeypatch.setenv("AMARYL_SAILBOX_API_KEY", "public-key")
    res2 = fetch_sailbox_usage(cfg, client=client)
    assert res2["available"] is True
    assert seen == [("https://api.sailbox.dev/v1/sailboxes", "Bearer public-key")]

    monkeypatch.setenv("AMARYL_USAGE_SAILBOX_API_BASE", "https://public-base.example")
    seen.clear()
    res3 = fetch_sailbox_usage(cfg, client=client)
    assert res3["available"] is True
    assert seen == [("https://public-base.example/v1/sailboxes", "Bearer public-key")]

    monkeypatch.delenv("AMARYL_SAILBOX_API_KEY", raising=False)
    key_file = tmp_path / "sailbox-key"
    key_file.write_text("file-key\n", encoding="utf-8")
    cfg_file = BoardConfig(usage_sailbox_api_key_file=key_file)
    seen.clear()
    res4 = fetch_sailbox_usage(cfg_file, client=client)
    assert res4["available"] is True
    assert seen == [("https://public-base.example/v1/sailboxes", "Bearer file-key")]
