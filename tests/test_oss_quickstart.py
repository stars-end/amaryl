"""Clean-environment 5-minute stock-`bd` quickstart smoke test & stock-`bd` purity guard.

Verifies the OSS promise in CI (ADR-AMARYL-OSS-ADAPTER-ARCHITECTURE):
1. `amaryl init` produces a valid standalone config defaulting to stock `bd`, OpenCode + `agy`,
   local git-worktree workers, and zero proxy dependency (`gateway_enabled = false`).
2. Against a fresh `bd init` repository (isolated `HOME`, zero `bdx`, zero Magpie),
   `amaryl --config ... --queue-json` reads native human gates cleanly (`queue_source_state == "complete"`),
   and the built-in `local` worker adapter passes the shared contract conformance suite.
3. Public backend/worker modules contain zero hardcoded `bdx` binaries or `bdx`-only flags outside
   the configurable `bd_bin` indirection.
"""

from __future__ import annotations

import asyncio
import importlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import tomllib
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from amaryl.cli import main
from amaryl.config import BoardConfig, load_config
from amaryl.init_wizard import (
    detect_local_tools,
    detect_tailscale_info,
    detect_tailscale_peers,
    write_init_config,
)
from amaryl.onboarding import _resolve_amaryl_argv
from amaryl.qr import encode_qr_matrix, render_qr_ascii
from amaryl.worker_conformance import run_worker_adapter_conformance
from amaryl.workers import LocalWorktreeWorkerAdapter, resolve_worker_adapter


def test_stock_bd_purity_no_hardcoded_bdx_verbs_or_binaries() -> None:
    """Guard against leaking private `bdx` CLI dependencies into stock Amaryl runtime modules."""
    repo_root = Path(__file__).resolve().parents[1]
    for rel in ("amaryl/backend.py", "amaryl/workers.py", "amaryl/init_wizard.py"):
        src = (repo_root / rel).read_text(encoding="utf-8")
        # Allow only the generic BDX_BOARD_TOKEN credential env var name; disallow invoking `bdx` directly.
        scrubbed = src.replace("BDX_BOARD_TOKEN", "")
        hits = re.findall(r"\bbdx\b", scrubbed, flags=re.IGNORECASE)
        assert hits == [], f"found hardcoded bdx reference in {rel}: {hits}"


@pytest.mark.skipif(shutil.which("bd") is None, reason="stock bd CLI not installed on PATH")
def test_clean_five_minute_quickstart_stock_bd_and_local_workers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """End-to-end OSS quickstart: clean HOME + `amaryl init` + stock `bd init` + local worker adapter."""
    clean_home = tmp_path / "home"
    clean_home.mkdir()
    monkeypatch.setenv("HOME", str(clean_home))
    for var in (
        "BEADS_DIR",
        "BEADS_DOLT_SERVER_HOST",
        "AMARYL_CONFIG",
        "AMARYL_BD_BIN",
        "BDX_BOARD_TOKEN",
    ):
        monkeypatch.delenv(var, raising=False)

    # 1. Fresh git + stock `bd init` workspace.
    workspace = tmp_path / "acme-app"
    workspace.mkdir()
    git_env = {
        **os.environ,
        "HOME": str(clean_home),
        "GIT_AUTHOR_NAME": "Amaryl contributors",
        "GIT_AUTHOR_EMAIL": "contributors@example.com",
        "GIT_COMMITTER_NAME": "Amaryl contributors",
        "GIT_COMMITTER_EMAIL": "contributors@example.com",
    }
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=workspace, env=git_env, check=True)
    (workspace / "README.md").write_text("# Acme App\n", encoding="utf-8")
    subprocess.run(["git", "add", "README.md"], cwd=workspace, env=git_env, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "initial"], cwd=workspace, env=git_env, check=True)

    init_bd = subprocess.run(
        ["bd", "init", "--prefix", "acme", "--quiet"],
        cwd=workspace,
        env=git_env,
        capture_output=True,
        text=True,
        check=False,
    )
    if init_bd.returncode != 0:
        pytest.skip(f"stock bd init unavailable in this environment: {(init_bd.stderr or init_bd.stdout).strip()[:200]}")

    # 2. Generate standalone config via `amaryl init` (OpenCode + agy + local workers, zero Magpie).
    cfg_path = clean_home / ".config" / "amaryl" / "config.toml"
    write_init_config(cfg_path, preset_id="frontier-workhorse", workspace_repo="acme-app")
    cfg = load_config(cfg_path)
    assert cfg.bd_bin == "bd"
    assert cfg.usage_gateway_enabled is False
    assert cfg.workers_adapter == "local"

    # 3. Verify `amaryl --config ... --queue-json` runs cleanly against the stock `bd` store.
    amaryl_bin = Path(sys.executable).parent / "amaryl"
    cmd = [str(amaryl_bin)] if amaryl_bin.is_file() else [sys.executable, "-m", "amaryl.cli"]
    proc = subprocess.run(
        [*cmd, "--config", str(cfg_path), "--queue-json"],
        cwd=workspace,
        env={**git_env, "BEADS_DIR": str(workspace / ".beads")},
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert proc.returncode == 0, f"amaryl --queue-json failed: {proc.stderr or proc.stdout}"
    payload = json.loads(proc.stdout)
    assert payload.get("queue_source_state") == "complete"
    assert isinstance(payload.get("items"), list)
    assert payload.get("counts", {}).get("NEEDS YOU") == 0

    # 4. Verify the default built-in `local` worker adapter resolves and passes conformance.
    cfg.workers_local_base_dir = tmp_path / "wt"
    cfg.state_dir = tmp_path / "state"
    cfg.workers_local_runner_cmd = [sys.executable, "-c", "import time; time.sleep(20)"]
    adapter = resolve_worker_adapter(cfg)
    assert isinstance(adapter, LocalWorktreeWorkerAdapter)
    report = run_worker_adapter_conformance(adapter, repo=str(workspace), bead_id="acme-1")
    assert report.passed is True


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _bundle_is_built() -> bool:
    """Whether the `amaryl` package these tests run against carries a web bundle.

    An installed package (wheel) always does; a bare source checkout does not until
    `npm run build`. Both are documented states and the demo server behaves
    differently for each, so the test asserts the one it is actually in.
    """
    from amaryl.web.bundle import BUNDLE_DIR, bundle_problems

    return not bundle_problems(BUNDLE_DIR)


@pytest.mark.parametrize("cli_args", [["--demo"], ["web", "--demo"]])
def test_demo_serves_http_200_out_of_the_box(tmp_path: Path, cli_args: list[str]) -> None:
    """`amaryl --demo` and `amaryl web --demo` serve the UI on / and /api/board out of the box.

    With a bundle (a wheel install, or a checkout after `npm run build`) the UI is HTTP 200.
    Without one, / is the documented 503 page that says how to build it, while the API
    still works: a bare checkout must never look broken, and never pretend to have a UI.
    """
    built = _bundle_is_built()
    clean_home = tmp_path / "home"
    clean_home.mkdir()
    port = _free_port()
    amaryl_bin = Path(sys.executable).parent / "amaryl"
    cmd = [str(amaryl_bin)] if amaryl_bin.is_file() else [sys.executable, "-m", "amaryl.cli"]
    env = {
        **os.environ,
        "HOME": str(clean_home),
    }
    for key in ("AMARYL_CONFIG", "AMARYL_WEB_ALLOWED_NODE_KEYS", "BDX_BOARD_TOKEN"):
        env.pop(key, None)

    log_path = tmp_path / "server.log"
    with log_path.open("w", encoding="utf-8") as log_file:
        proc = subprocess.Popen(
            [*cmd, *cli_args, "--port", str(port)],
            cwd=tmp_path,
            env=env,
            stdout=log_file,
            stderr=subprocess.STDOUT,
            text=True,
        )
        try:
            base = f"http://127.0.0.1:{port}"
            deadline = time.monotonic() + 15.0
            root_resp = None
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    break
                try:
                    root_resp = httpx.get(f"{base}/", timeout=1.0)
                except httpx.HTTPError:
                    time.sleep(0.15)
                    continue
                # The server is up once it answers at all: 200 with a bundle, 503 without.
                if root_resp.status_code in (200, 503):
                    break
                time.sleep(0.15)
            log = log_path.read_text(encoding="utf-8")
            assert root_resp is not None, log
            if built:
                assert root_resp.status_code == 200, log
            else:
                # The documented not-built behaviour: a clear 503 page, never a 500 or an empty shell.
                assert root_resp.status_code == 503, log
                assert "web UI is not built" in root_resp.text
                assert "npm run build" in root_resp.text
            board_resp = httpx.get(f"{base}/api/board", timeout=5.0)
            assert board_resp.status_code == 200
            assert isinstance(board_resp.json().get("leads"), list)
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)

    banner = log_path.read_text(encoding="utf-8")
    assert f"http://127.0.0.1:{port}" in banner


def test_demo_bypasses_auth_when_allowlist_set_but_not_with_board_token(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import uvicorn
    from amaryl.web.server import run_web_server

    captured: dict[str, object] = {}

    def fake_run(self, **_kwargs):
        captured["unsafe_demo_auth"] = self.config.app.state.tailscale_auth.unsafe_demo_auth

    monkeypatch.setattr(uvicorn.Server, "run", fake_run)

    # `amaryl init`/`amaryl up` may have written an allowlist; demo still serves
    # synthetic data on loopback without weakening the real board.
    cfg_allow = load_config(demo=True)
    cfg_allow.web_allowed_node_keys = ["nodekey:explicit"]
    run_web_server(cfg_allow, host="127.0.0.1", port=_free_port())
    assert captured["unsafe_demo_auth"] is True

    # A loaded real board token keeps demo fail-closed.
    cfg_tok = load_config(demo=True)
    cfg_tok.board_token = "explicit-board-token"
    run_web_server(cfg_tok, host="127.0.0.1", port=_free_port())
    assert captured["unsafe_demo_auth"] is False


def test_demo_after_init_bypasses_auth_and_real_board_still_rejects_loopback(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    import uvicorn
    from amaryl.web.server import run_web_server

    clean_home = tmp_path / "home"
    clean_home.mkdir()
    cfg_path = clean_home / ".config" / "amaryl" / "config.toml"
    env = {**os.environ, "HOME": str(clean_home)}
    for key in ("AMARYL_CONFIG", "AMARYL_WEB_ALLOWED_NODE_KEYS", "BDX_BOARD_TOKEN"):
        env.pop(key, None)
    amaryl_bin = Path(sys.executable).parent / "amaryl"
    cmd = [str(amaryl_bin)] if amaryl_bin.is_file() else [sys.executable, "-m", "amaryl.cli"]

    init = subprocess.run(
        [*cmd, "init", "--local-only", "--force", "--output", str(cfg_path)],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert init.returncode == 0, init.stderr or init.stdout
    assert cfg_path.is_file()

    port = _free_port()
    captured: dict[str, object] = {}

    def fake_run(self, **_kwargs):
        captured["unsafe_demo_auth"] = self.config.app.state.tailscale_auth.unsafe_demo_auth

    monkeypatch.setattr(uvicorn.Server, "run", fake_run)
    rc = run_web_server(load_config(cfg_path, demo=True), host="127.0.0.1", port=port)
    assert rc == 0
    assert captured["unsafe_demo_auth"] is True

    # The listening banner appears only after the bind succeeds.
    out = capsys.readouterr().out
    assert f"listening on http://127.0.0.1:{port}" in out

    # A real (non-demo) board still rejects unauthenticated loopback callers and
    # names the concrete local-only token command.
    from fastapi.testclient import TestClient
    from amaryl.web.server import create_app

    real_cfg = load_config(cfg_path)
    real_cfg.demo = False
    real_cfg.agy_enabled = False
    real_app = create_app(real_cfg, unsafe_demo_auth=False, start_poller=False)
    with TestClient(real_app) as client:
        rejected = client.get("/api/health", headers={"x-forwarded-for": "127.0.0.1"})
    assert rejected.status_code == 403
    assert "--local-only" in rejected.json()["detail"]


def test_demo_after_init_returns_demo_data_over_http(tmp_path: Path) -> None:
    """The actual `amaryl --demo` process serves demo data even with an init config present."""
    clean_home = tmp_path / "home"
    clean_home.mkdir()
    cfg_path = clean_home / ".config" / "amaryl" / "config.toml"
    env = {**os.environ, "HOME": str(clean_home)}
    for key in ("AMARYL_CONFIG", "AMARYL_WEB_ALLOWED_NODE_KEYS", "BDX_BOARD_TOKEN"):
        env.pop(key, None)
    amaryl_bin = Path(sys.executable).parent / "amaryl"
    cmd = [str(amaryl_bin)] if amaryl_bin.is_file() else [sys.executable, "-m", "amaryl.cli"]

    init = subprocess.run(
        [*cmd, "init", "--local-only", "--force", "--output", str(cfg_path)],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert init.returncode == 0, init.stderr or init.stdout

    port = _free_port()
    log_path = tmp_path / "server.log"
    with log_path.open("w", encoding="utf-8") as log_file:
        proc = subprocess.Popen(
            [*cmd, "--config", str(cfg_path), "--demo", "--port", str(port)],
            env=env,
            stdout=log_file,
            stderr=subprocess.STDOUT,
            text=True,
        )
        try:
            base = f"http://127.0.0.1:{port}"
            deadline = time.monotonic() + 15.0
            health = None
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    break
                try:
                    health = httpx.get(f"{base}/api/health", timeout=1.0)
                    if health.status_code == 200:
                        break
                except httpx.HTTPError:
                    time.sleep(0.15)
            assert health is not None and health.status_code == 200, log_path.read_text(encoding="utf-8")
            assert health.json()["demo"] is True
            board = httpx.get(f"{base}/api/board", timeout=5.0)
            assert board.status_code == 200
            assert isinstance(board.json(), dict)
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)


def test_port_in_use_names_next_command_and_prints_no_listening_banner(
    capsys: pytest.CaptureFixture[str]
) -> None:
    from amaryl.web.server import run_web_server

    holder = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    holder.bind(("127.0.0.1", 0))
    holder.listen(1)
    port = int(holder.getsockname()[1])
    try:
        rc = run_web_server(load_config(demo=True), host="127.0.0.1", port=port)
    finally:
        holder.close()
    assert rc == 1
    captured = capsys.readouterr()
    assert "already in use" in captured.err
    assert f"--port {port + 1}" in captured.err
    assert "Amaryl Web (demo mode) listening on" not in captured.out
    assert "Amaryl Web (demo mode) listening on" not in captured.err


_POPULATED_CONFIG = """
[board]
title = "Populated Board"
[beads]
bd_bin = "{tmp}/bin/fake-bd"
beads_dir = "{tmp}/beads"
[rex]
state_dir = "{tmp}/rex-state"
[plugins]
roster_path = "{tmp}/roster.json"
lead_status_cmd = ["{tmp}/bin/lead-status"]
[delivery]
command = "{tmp}/bin/deliver"
review_command = "{tmp}/bin/review-ping"
[web]
socket_path = "{tmp}/web.sock"
allowed_node_keys = ["nodekey:abc"]
local_only = true
worker_pool_state = "{tmp}/pool/hosts.json"
session_password_file = "{tmp}/oc-password"
session_server = "http://127.0.0.1:4096"
session_pins_file = "{tmp}/tab-sessions"
default_lead = "atlas-core"

[web.leads.atlas-core]
lead = "Atlas Core"
role = "core"
repo = "atlas"
order = 1
glyph = "A"
tone = "indigo"
agy_alias = "atlas-core:agy"
aliases = ["atlas"]

[sidebar]
primary_leads = ["lumen-park"]
agy_only_leads = ["lumen-park"]
[agy]
enabled = false
sessions_file = "{tmp}/agy-sessions.json"
queue_db = "{tmp}/acp-queue.sqlite"
control_socket = "{tmp}/agy-acp.sock"
default_account = "primary"

[agy.accounts.primary]
label = "Primary"
app_data_dir = "antigravity-cli"
[usage]
gateway_dir = "{tmp}/gateway"
worker_pool_hosts_file = "{tmp}/pool/hosts.json"
[scopes]
scopes_dir = "{tmp}/scopes"
[workers]
adapter = "command"
[push]
edge_url = "https://push.example"
bearer_token = "demo-test-push-token"
[alerts]
alerts_dir = "{tmp}/alerts"
[evals]
magpie_routing_dir = "{tmp}/routing"
ledger_path = "{tmp}/ledger.json"
[automations]
runs_file = "{tmp}/automations.json"
"""


def _write_populated_config(tmp_path: Path) -> Path:
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(_POPULATED_CONFIG.format(tmp=tmp_path), encoding="utf-8")
    return cfg_path


def test_demo_ignores_real_store_scopes_agy_opencode_push_and_worker_settings(tmp_path: Path) -> None:
    """`amaryl --demo` must stay synthetic even when the user config is fully populated."""
    cfg_path = _write_populated_config(tmp_path)
    cfg = load_config(cfg_path, demo=True)
    # Presentation-only keys are honored...
    assert cfg.title == "Populated Board"
    # ...and nothing that could touch real state is.
    assert cfg.bd_bin == "bd"
    assert cfg.beads_dir == ""
    assert cfg.state_dir == BoardConfig(demo=True).state_dir
    assert cfg.roster_path is None
    assert cfg.lead_status_cmd == [] and cfg.spec_proof_cmd == []
    assert cfg.delivery_command == BoardConfig().delivery_command
    assert cfg.review_command == BoardConfig().review_command
    assert cfg.web_socket_path is None
    assert cfg.web_allowed_node_keys == []
    assert cfg.web_local_only is False
    assert cfg.web_local_token == ""
    assert cfg.web_worker_pool_state is None
    assert cfg.web_session_password_file is None
    assert cfg.agy_sessions_file is None
    assert cfg.agy_queue_db is None
    assert cfg.agy_control_socket is None
    assert cfg.usage_gateway_dir is None
    assert cfg.usage_worker_pool_hosts_file is None
    assert cfg.scopes_dir is None
    assert cfg.workers_adapter == "local"
    assert cfg.push_edge_url == "" and cfg.push_bearer_token == ""
    assert cfg.alerts_dir is None
    assert cfg.evals_magpie_routing_dir is None and cfg.evals_ledger_path is None
    assert cfg.automations_runs_file is None
    assert cfg.web_session_server == "" and cfg.web_session_pins_file is None
    # Presentation-only keys that shape labels/layout of synthetic rows are honored.
    assert cfg.sidebar_primary_leads == ["lumen-park"] and cfg.sidebar_agy_only_leads == ["lumen-park"]
    assert set(cfg.web_leads) == {"atlas-core"}
    assert cfg.web_default_lead == "atlas-core"
    assert cfg.agy_default_account == "primary" and set(cfg.agy_accounts) == {"primary"}
    assert cfg.agy_enabled is BoardConfig().agy_enabled and cfg.agy_sessions_file is None


def test_demo_with_populated_config_runs_no_real_state_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Demo over a fully populated config (and env) never runs a real-state code path."""
    from fastapi.testclient import TestClient
    from amaryl.web import server as web_server
    from amaryl.web.server import create_app

    cfg_path = _write_populated_config(tmp_path)
    monkeypatch.setenv("AMARYL_SCOPES_DIR", str(tmp_path / "env-scopes"))
    monkeypatch.setenv("AMARYL_PUSH_EDGE_URL", "https://env-push.example")
    monkeypatch.setenv("AMARYL_WORKER_POOL_STATE", str(tmp_path / "env-pool" / "hosts.json"))

    cfg = load_config(cfg_path, demo=True)
    assert cfg.scopes_dir is None and cfg.push_edge_url == "" and cfg.web_worker_pool_state is None

    # Trap every real-state side-effect primitive: spawning processes from the
    # store/scope/rex/worker/usage modules, scope sync, reading real scope
    # files, real worker adapters, and real OpenCode targets.
    ran: list[str] = []

    def _trap(label: str):  # type: ignore[no-untyped-def]
        def inner(*_args, **_kwargs):
            ran.append(label)
            raise AssertionError(f"demo ran real-state path {label}")

        return inner

    for mod_name in ("amaryl.scopes", "amaryl.rexapi", "amaryl.workers", "amaryl.backend", "amaryl.usage", "amaryl.opencode_native"):
        module = importlib.import_module(mod_name)
        # Shadow only this module's `subprocess` reference with a fake whose
        # spawn entry points trap; the global `subprocess` stays intact.
        monkeypatch.setattr(module, "subprocess", SimpleNamespace(
            **{attr: _trap(f"{mod_name}.subprocess.{attr}") for attr in ("run", "Popen", "check_output", "check_call")},
            DEVNULL=-3, SubprocessError=Exception, CompletedProcess=subprocess.CompletedProcess, TimeoutExpired=subprocess.TimeoutExpired,
        ), raising=False)
    # ACP/agy sessions spawn through asyncio; trap that entry point too.
    monkeypatch.setattr(
        asyncio, "create_subprocess_exec",
        _trap("asyncio.create_subprocess_exec"),
    )
    monkeypatch.setattr(
        asyncio, "create_subprocess_shell",
        _trap("asyncio.create_subprocess_shell"),
    )
    for mod_name, fn_name in (
        ("amaryl.scopes", "trigger_scope_sync"),
        ("amaryl.scopes", "read_scope_files"),
        ("amaryl.workers", "resolve_worker_adapter"),
        ("amaryl.opencode_native", "resolve_opencode_target"),
        ("amaryl.backend", "_run_bd"),
    ):
        monkeypatch.setattr(importlib.import_module(mod_name), fn_name, _trap(f"{mod_name}.{fn_name}"))

    proxied: list[str] = []
    real_proxy = web_server.WebPushBridge._proxy_request

    async def _spy_proxy(self, method, *_args, **_kwargs):  # type: ignore[no-untyped-def]
        proxied.append(method)
        return await real_proxy(self, method, *_args, **_kwargs)

    monkeypatch.setattr(web_server.WebPushBridge, "_proxy_request", _spy_proxy)

    app = create_app(cfg, unsafe_demo_auth=True, start_poller=False)
    with TestClient(app) as client:
        assert client.get("/api/health").json()["demo"] is True
        scopes = client.get("/api/scopes")
        assert scopes.status_code == 200 and scopes.json()["source_state"] == "demo"
        synced = client.post("/api/scopes/acme-app/refresh")
        assert synced.status_code == 200
        assert synced.json() == {"ok": False, "repo": "acme-app", "reason": "sync_unavailable"}
        assert client.get("/api/pane-peek/demo-101").status_code in (200, 404)
        assert client.get("/api/pane-screen/demo-101").status_code in (200, 404)
        agy = client.get("/api/agy/sessions")
        assert agy.status_code == 200
        assert client.get("/api/push/vapid-key").status_code in (200, 400, 503)
        assert client.get("/api/push/subscriptions").status_code in (200, 400, 503)

    assert ran == []
    # No push edge is configured for demo, so nothing is ever proxied upstream.
    assert proxied == []


def test_demo_auth_bypass_refuses_non_loopback_host_and_unix_socket(tmp_path: Path) -> None:
    from amaryl.web.security import validate_bind_config
    from amaryl.web.server import run_web_server

    cfg = load_config(demo=True)
    for host in ("127.0.0.1", "localhost", "::1"):
        validate_bind_config(cfg, unsafe_demo_auth=True, host=host, socket_path=None)
    for host in ("0.0.0.0", "::", "", "192.0.2.10", "board.example"):
        with pytest.raises(RuntimeError, match="127.0.0.1"):
            validate_bind_config(cfg, unsafe_demo_auth=True, host=host, socket_path=None)
    with pytest.raises(RuntimeError, match="Unix socket"):
        validate_bind_config(cfg, unsafe_demo_auth=True, host="127.0.0.1", socket_path=tmp_path / "web.sock")

    # run_web_server applies the same rule to the automatic bypass and the explicit flag.
    cases = (
        {"host": "0.0.0.0"},
        {"host": "::"},
        {"host": "192.0.2.10"},
        {"socket_path": str(tmp_path / "web.sock")},
        {"unsafe_demo_auth": True, "host": "0.0.0.0"},
        {"unsafe_demo_auth": True, "socket_path": str(tmp_path / "web.sock")},
    )
    for kwargs in cases:
        with pytest.raises(RuntimeError, match="Refusing"):
            run_web_server(load_config(demo=True), port=_free_port(), **kwargs)


def test_amaryl_web_console_script_help() -> None:
    bin_path = Path(sys.executable).parent / "amaryl-web"
    assert bin_path.is_file(), f"expected console script at {bin_path}"
    proc = subprocess.run(
        [str(bin_path), "--help"],
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert proc.returncode == 0
    assert "amaryl-web" in proc.stdout
    assert "--demo" in proc.stdout
    assert "--local-only" in proc.stdout
    assert "--open" in proc.stdout


def test_onboarding_init_doctor_pair_service_and_install_script(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    clean_home = tmp_path / "home"
    clean_home.mkdir()
    monkeypatch.setenv("HOME", str(clean_home))
    monkeypatch.delenv("AMARYL_CONFIG", raising=False)

    # 1. detect_local_tools finds ~/.opencode/bin/opencode even when not on PATH
    oc_bin = clean_home / ".opencode" / "bin" / "opencode"
    oc_bin.parent.mkdir(parents=True)
    oc_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    oc_bin.chmod(0o755)
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    tools = detect_local_tools()
    assert tools["opencode"] is True

    # 2. detect_tailscale_info parses `tailscale status --json`
    ts_bin = clean_home / "bin" / "tailscale"
    ts_bin.parent.mkdir(parents=True)
    ts_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    ts_bin.chmod(0o755)
    monkeypatch.setenv("PATH", f"{ts_bin.parent}:/usr/bin:/bin")
    monkeypatch.setattr(
        subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(
            returncode=0,
            stdout=json.dumps({
                "BackendState": "Running",
                "Self": {
                    "PublicKey": "nodekey:synthetic001",
                    "DNSName": "founder-mac.example.com.",
                    "HostName": "founder-mac",
                    "TailscaleIPs": ["198.51.100.10"],
                },
            }),
            stderr="",
        )
        if args and isinstance(args[0], list) and "status" in args[0]
        else SimpleNamespace(returncode=1, stdout="", stderr=""),
    )
    ts_info = detect_tailscale_info()
    assert ts_info["running"] is True
    assert ts_info["node_key"] == "nodekey:synthetic001"
    assert ts_info["dns_name"] == "founder-mac.example.com"

    # 3. `amaryl init` auto-detects Tailscale key & writes valid config
    ts_cfg = clean_home / ".config" / "amaryl" / "ts.toml"
    assert main(["init", "--output", str(ts_cfg)]) == 0
    ts_parsed = tomllib.loads(ts_cfg.read_text(encoding="utf-8"))
    assert ts_parsed["web"]["allowed_node_keys"] == ["nodekey:synthetic001"]
    assert ts_parsed["web"]["rp_id"] == "founder-mac.example.com"
    assert ts_parsed["web"]["origin"] == "https://founder-mac.example.com"
    capsys.readouterr()

    # 4. `amaryl init --local-only` creates 0600 local-token and `amaryl up --no-serve` succeeds
    local_cfg = clean_home / ".config" / "amaryl" / "config.toml"
    assert main(["init", "--local-only", "--output", str(local_cfg)]) == 0
    local_parsed = tomllib.loads(local_cfg.read_text(encoding="utf-8"))
    assert local_parsed["web"]["local_only"] is True
    tok_file = clean_home / ".config" / "amaryl" / "local-token"
    assert tok_file.is_file()
    assert tok_file.stat().st_mode & 0o777 == 0o600
    assert len(tok_file.read_text(encoding="utf-8").strip()) >= 20
    capsys.readouterr()

    assert main(["up", "--config", str(local_cfg), "--no-serve"]) == 0
    capsys.readouterr()

    # 5. `amaryl doctor --json`
    doc_rc = main(["doctor", "--config", str(local_cfg), "--json"])
    doc_out = json.loads(capsys.readouterr().out)
    assert doc_rc in (0, 1)
    check_names = {c["name"] for c in doc_out["checks"]}
    assert {"python", "bd", "config", "web_auth", "opencode", "agy", "tailscale"} <= check_names
    assert doc_out["auth_mode"] == "local-only"

    # 6. Pure-Python QR + `amaryl pair`
    mat = encode_qr_matrix("https://founder-mac.example.com:8443/?enroll=demo")
    assert len(mat) >= 21 and len(mat) == len(mat[0])
    # Top-left finder pattern border
    assert all(mat[0][c] for c in range(7))
    qr_str = render_qr_ascii("https://founder-mac.example.com:8443")
    assert "█" in qr_str and "▀" in qr_str

    assert main(["pair", "--config", str(ts_cfg), "--enroll-token", "tok-123"]) == 0
    pair_out = capsys.readouterr().out
    assert "tailscale serve --bg --https=8443" in pair_out
    assert "amaryl web enroll" in pair_out
    assert "https://founder-mac.example.com:8443/?enroll=tok-123" in pair_out
    assert "█" in pair_out

    # 7. `amaryl service install --dry-run` (macOS + Linux)
    assert main(["service", "install", "--platform", "darwin", "--dry-run", "--config", str(local_cfg)]) == 0
    mac_out = capsys.readouterr().out
    assert "Library/LaunchAgents/ai.amaryl.web.plist" in mac_out
    assert "<string>ai.amaryl.web</string>" in mac_out
    assert "<string>--local-only</string>" in mac_out

    assert main(["service", "install", "--platform", "linux", "--dry-run", "--config", str(ts_cfg)]) == 0
    lin_out = capsys.readouterr().out
    assert ".config/systemd/user/amaryl-web.service" in lin_out
    assert "ExecStart=" in lin_out
    assert "WantedBy=default.target" in lin_out


def test_install_script_help_and_dry_run(tmp_path: Path) -> None:
    repo_root = Path(__file__).resolve().parents[1]
    inst = repo_root / "scripts" / "install.sh"
    assert inst.is_file()
    res_help = subprocess.run([str(inst), "--help"], capture_output=True, text=True, check=False)
    assert res_help.returncode == 0
    assert "--dry-run" in res_help.stdout
    assert "--skip-bd" in res_help.stdout

    # When `bd` is absent from PATH, install.sh --dry-run includes SHA256-verified bd install.
    no_bd_bin = tmp_path / "empty-bin"
    no_bd_bin.mkdir()
    clean_env = {"PATH": f"{no_bd_bin}:/usr/bin:/bin", "HOME": str(tmp_path)}
    res_dry = subprocess.run(
        ["bash", str(inst), "--dry-run", "--from", str(repo_root)],
        env=clean_env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert res_dry.returncode == 0
    assert "[dry-run]" in res_dry.stdout
    assert "steveyegge/beads/releases/download" in res_dry.stdout
    assert "verify SHA256 ==" in res_dry.stdout

    # `--skip-bd` omits bd download even when missing from PATH.
    res_skip = subprocess.run(
        ["bash", str(inst), "--dry-run", "--skip-bd", "--from", str(repo_root)],
        env=clean_env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert res_skip.returncode == 0
    assert "Skipping Beads (bd) check (--skip-bd)." in res_skip.stdout
    assert "steveyegge/beads/releases/download" not in res_skip.stdout


def test_pair_allow_list_peers_init_beads_and_resolve_argv(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    clean_home = tmp_path / "home"
    clean_home.mkdir()
    monkeypatch.setenv("HOME", str(clean_home))
    monkeypatch.delenv("AMARYL_CONFIG", raising=False)

    # 1. `_resolve_amaryl_argv()` prefers active environment sibling over stale PATH binary
    other_bin = tmp_path / "other-bin"
    other_bin.mkdir()
    other_amaryl = other_bin / "amaryl"
    other_amaryl.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    other_amaryl.chmod(0o755)
    monkeypatch.setenv("PATH", f"{other_bin}:/usr/bin:/bin")
    sibling_amaryl = Path(sys.executable).parent / "amaryl"
    if sibling_amaryl.is_file():
        assert _resolve_amaryl_argv() == [str(sibling_amaryl)]

    # 2. Fake tailscale + fake bd for peer discovery, `--list-peers`, `--allow`, and `--init-beads`
    fake_bin = clean_home / "bin"
    fake_bin.mkdir()
    ts_bin = fake_bin / "tailscale"
    ts_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    ts_bin.chmod(0o755)

    bd_calls: list[list[str]] = []
    bd_bin = fake_bin / "bd"
    bd_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    bd_bin.chmod(0o755)
    monkeypatch.setenv("PATH", f"{fake_bin}:/usr/bin:/bin")

    status_payload = {
        "BackendState": "Running",
        "Self": {
            "PublicKey": "nodekey:self001",
            "DNSName": "host-box.example.com.",
            "HostName": "host-box",
            "TailscaleIPs": ["198.51.100.1"],
        },
        "Peer": {
            "p1": {
                "PublicKey": "nodekey:laptop002",
                "DNSName": "founder-laptop.example.com.",
                "HostName": "founder-laptop",
                "OS": "macOS",
                "TailscaleIPs": ["198.51.100.2"],
                "Online": True,
            },
            "p2": {
                "PublicKey": "nodekey:phone003",
                "DNSName": "founder-phone.example.com.",
                "HostName": "founder-phone",
                "OS": "iOS",
                "TailscaleIPs": ["198.51.100.3"],
                "Online": False,
            },
        },
    }

    def fake_run(cmd, *args, **kwargs):
        if isinstance(cmd, list) and len(cmd) >= 2 and Path(cmd[0]).name == "tailscale" and cmd[1] == "status":
            return SimpleNamespace(returncode=0, stdout=json.dumps(status_payload), stderr="")
        if isinstance(cmd, list) and len(cmd) >= 2 and Path(cmd[0]).name == "bd" and cmd[1] == "init":
            bd_calls.append(cmd)
            cwd = Path(kwargs.get("cwd") or Path.cwd())
            (cwd / ".beads").mkdir(parents=True, exist_ok=True)
            return SimpleNamespace(returncode=0, stdout="Initialized", stderr="")
        return SimpleNamespace(returncode=1, stdout="", stderr="")

    monkeypatch.setattr(subprocess, "run", fake_run)

    peers = detect_tailscale_peers()
    assert [p["host_name"] for p in peers] == ["founder-laptop", "founder-phone"]

    repo_dir = tmp_path / "repo"
    repo_dir.mkdir()
    monkeypatch.chdir(repo_dir)
    cfg_path = clean_home / ".config" / "amaryl" / "config.toml"
    assert main(["init", "--tailscale", "--init-beads", "--output", str(cfg_path)]) == 0
    assert (repo_dir / ".beads").is_dir()
    assert len(bd_calls) == 1
    capsys.readouterr()

    assert main(["pair", "--config", str(cfg_path), "--list-peers"]) == 0
    list_out = capsys.readouterr().out
    assert "founder-laptop" in list_out
    assert "nodekey:laptop002" in list_out

    assert main(["pair", "--config", str(cfg_path), "--allow", "founder-laptop", "--allow", "nodekey:phone003", "--no-qr"]) == 0
    pair_out = capsys.readouterr().out
    assert "Allowed Tailscale client 'founder-laptop' (nodekey:laptop002)" in pair_out
    assert "Allowed Tailscale client 'founder-phone' (nodekey:phone003)" in pair_out

    parsed = tomllib.loads(cfg_path.read_text(encoding="utf-8"))
    assert parsed["web"]["allowed_node_keys"] == ["nodekey:self001", "nodekey:laptop002", "nodekey:phone003"]
    assert parsed["web"]["local_only"] is False

    # Unknown peer hostname returns non-zero without mutating config.toml
    assert main(["pair", "--config", str(cfg_path), "--allow", "unknown-device", "--no-qr"]) == 1
    capsys.readouterr()


def test_up_without_tailscale_prints_reachable_loopback_and_socket_hints(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """`amaryl up` without Tailscale connected prints a reachable loopback URL; socket mode prints Tailscale Serve instructions."""
    import uvicorn
    from amaryl.onboarding import run_up
    from amaryl.web.server import run_web_server

    clean_home = tmp_path / "home"
    clean_home.mkdir()
    monkeypatch.setenv("HOME", str(clean_home))
    monkeypatch.delenv("AMARYL_CONFIG", raising=False)
    monkeypatch.setattr(uvicorn.Server, "run", lambda self, **_kwargs: None)

    # 1. Existing Tailscale-mode config when Tailscale is NOT connected falls back cleanly
    #    on `amaryl up` (without `--tailscale`) to 127.0.0.1 + 0600 bearer token and prints URL.
    cfg_path = clean_home / ".config" / "amaryl" / "config.toml"
    write_init_config(
        cfg_path,
        local_only=False,
        allowed_node_keys=["nodekey:self001"],
        rp_id="host-box.example.com",
        origin="https://host-box.example.com",
    )
    empty_bin = tmp_path / "no-ts-bin"
    empty_bin.mkdir()
    monkeypatch.setenv("PATH", f"{empty_bin}:/usr/bin:/bin")
    monkeypatch.setattr("amaryl.init_wizard.resolve_tool_path", lambda _name: None)

    port = _free_port()
    assert run_up(config_path=cfg_path, port=port, no_serve=False) == 0
    out_up = capsys.readouterr().out
    assert "Tailscale is not connected" in out_up
    assert f"http://127.0.0.1:{port}/?token=" in out_up

    # 2. --no-serve also prints the exact local loopback URL on launch.
    assert run_up(config_path=cfg_path, port=port, no_serve=True) == 0
    out_noserve = capsys.readouterr().out
    assert f"http://127.0.0.1:{port}/?token=" in out_noserve

    # 3. Socket mode prints explicit Tailscale Serve setup URL (and live URL when served).
    sock_cfg = load_config(cfg_path)
    sock_cfg.web_local_only = False
    sock_path = tmp_path / "web.sock"
    assert run_web_server(sock_cfg, socket_path=str(sock_path)) == 0
    out_sock = capsys.readouterr().out
    assert "tailscale serve --bg --https=8443" in out_sock
    assert any(line.startswith("Then open: ") and line.split()[2].endswith(":8443") for line in out_sock.splitlines())

    expected_ts_url = "https://" + "host-box.example.com:8443"
    monkeypatch.setattr(
        "amaryl.web.server._tailscale_serve_url",
        lambda _p: expected_ts_url,
    )
    assert run_web_server(sock_cfg, socket_path=str(sock_path)) == 0
    out_live_sock = capsys.readouterr().out
    assert f"Open in browser (Tailscale Serve): {expected_ts_url}" in out_live_sock.splitlines()
