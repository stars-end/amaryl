"""Tests for Amaryl `[workers]` 3-verb JSON contract, local worktree adapter & command adapter."""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
from pathlib import Path

import pytest

from amaryl.config import load_config
from amaryl.worker_conformance import run_worker_adapter_conformance
from amaryl.workers import (
    ColabWorkerAdapter,
    CommandWorkerAdapter,
    LocalWorktreeWorkerAdapter,
    WorkerLaunchRequest,
    resolve_worker_adapter,
    validate_launch_payload,
    validate_status_payload,
    validate_stop_payload,
)


def _init_git_repo(repo_dir: Path) -> Path:
    repo_dir.mkdir(parents=True, exist_ok=True)
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Amaryl contributors",
        "GIT_AUTHOR_EMAIL": "contributors@example.com",
        "GIT_COMMITTER_NAME": "Amaryl contributors",
        "GIT_COMMITTER_EMAIL": "contributors@example.com",
    }
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo_dir, env=env, check=True)
    (repo_dir / "README.md").write_text("# Demo Repo\n", encoding="utf-8")
    subprocess.run(["git", "add", "README.md"], cwd=repo_dir, env=env, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=repo_dir, env=env, check=True)
    return repo_dir


def _write_command_shim(shim_path: Path, state_path: Path) -> Path:
    shim_path.write_text(
        f"""#!{sys.executable}
import json, os, sys
from pathlib import Path

verb = sys.argv[1]
payload = json.loads(sys.stdin.read() or "{{}}")
state_file = Path({str(state_path)!r})
state = json.loads(state_file.read_text()) if state_file.exists() else {{}}

# Verify BDX_BOARD_TOKEN is always stripped from worker adapter subprocesses.
assert "BDX_BOARD_TOKEN" not in os.environ, "BDX_BOARD_TOKEN leaked into worker adapter"

if verb == "launch":
    bid = str(payload.get("bead_id") or "").strip()
    repo = str(payload.get("repo") or "").strip()
    if not bid or not repo:
        print(json.dumps({{"ok": False, "error": "bead_id and repo are required"}}))
        sys.exit(0)
    sid = f"cmd-{{len(state) + 1}}"
    state[sid] = {{"session_id": sid, "bead_id": bid, "state": "running"}}
    state_file.write_text(json.dumps(state))
    print(json.dumps({{"ok": True, "session_id": sid, "worktree": f"/tmp/wt/{{bid}}", "remote": True}}))
elif verb == "status":
    print(json.dumps(list(state.values())))
elif verb == "stop":
    sid = str(payload.get("session_id") or "").strip()
    if sid not in state:
        print(json.dumps({{"ok": False, "error": f"unknown session {{sid}}"}}))
        sys.exit(0)
    state[sid]["state"] = "done"
    state_file.write_text(json.dumps(state))
    print(json.dumps({{"ok": True}}))
else:
    print(json.dumps({{"ok": False, "error": f"unknown verb {{verb}}"}}))
    sys.exit(2)
""",
        encoding="utf-8",
    )
    shim_path.chmod(shim_path.stat().st_mode | stat.S_IXUSR)
    return shim_path


def test_local_worktree_adapter_passes_conformance_and_enforces_max_parallel(tmp_path: Path) -> None:
    repo = _init_git_repo(tmp_path / "demo-repo")
    adapter = LocalWorktreeWorkerAdapter(
        base_dir=tmp_path / "worktrees",
        state_file=tmp_path / "state" / "local-workers.json",
        max_parallel=1,
        runner_cmd=[sys.executable, "-c", "import time; time.sleep(30)"],
    )

    report = run_worker_adapter_conformance(adapter, repo=str(repo), bead_id="bd-local-1")
    assert report.passed is True
    assert len(report.checks) == 5

    # Launch one live worker and verify max_parallel=1 refuses a second concurrent launch.
    first = adapter.launch(WorkerLaunchRequest(bead_id="bd-cap-1", repo=str(repo), prompt="first"))
    assert first.ok is True
    assert Path(first.worktree).is_dir()
    assert (Path(first.worktree) / "README.md").is_file()

    second = adapter.launch(WorkerLaunchRequest(bead_id="bd-cap-2", repo=str(repo), prompt="second"))
    assert second.ok is False
    assert "capacity reached" in (second.error or "")

    stopped = adapter.stop(first.session_id)
    assert stopped.ok is True


def test_command_adapter_passes_conformance_and_strips_board_token(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    shim = _write_command_shim(tmp_path / "adapter.py", tmp_path / "state.json")
    monkeypatch.setenv("BDX_BOARD_TOKEN", "top-secret-board-token")

    adapter = CommandWorkerAdapter(
        launch_cmd=[str(shim), "launch"],
        status_cmd=[str(shim), "status"],
        stop_cmd=[str(shim), "stop"],
    )
    report = run_worker_adapter_conformance(adapter, repo="demo-repo", bead_id="bd-cmd-1")
    assert report.passed is True
    assert len(report.checks) == 5


def test_workers_config_toml_and_env_overrides_resolve_adapters(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg_path = tmp_path / "config.toml"
    cfg_path.write_text(
        """
[workers]
adapter = "command"

[workers.local]
base_dir = "~/custom-wt"
max_parallel = 4

[workers.command]
launch_cmd = ["my-shim", "launch"]
status_cmd = ["my-shim", "status"]
stop_cmd = ["my-shim", "stop"]
""",
        encoding="utf-8",
    )
    cfg = load_config(cfg_path)
    assert cfg.workers_adapter == "command"
    assert cfg.workers_local_max_parallel == 4
    assert cfg.workers_command_launch_cmd == ["my-shim", "launch"]
    assert isinstance(resolve_worker_adapter(cfg), CommandWorkerAdapter)

    monkeypatch.setenv("AMARYL_WORKERS_ADAPTER", "local")
    monkeypatch.setenv("AMARYL_WORKERS_MAX_PARALLEL", "3")
    cfg_env = load_config(cfg_path)
    assert cfg_env.workers_adapter == "local"
    assert cfg_env.workers_local_max_parallel == 3
    resolved = resolve_worker_adapter(cfg_env)
    assert isinstance(resolved, LocalWorktreeWorkerAdapter)
    assert resolved.max_parallel == 3


def test_payload_validators_fail_closed_on_malformed_adapter_output() -> None:
    assert validate_launch_payload("not-a-dict").ok is False
    assert validate_launch_payload({"ok": True}).ok is False
    assert validate_launch_payload({"ok": False}).error
    assert validate_stop_payload([]).ok is False
    with pytest.raises(ValueError):
        validate_status_payload({"not": "a list"})
    with pytest.raises(ValueError):
        validate_status_payload([{"session_id": "s1", "bead_id": "b1", "state": "bogus"}])


def test_colab_starter_adapter_passes_conformance_and_enforces_auth_and_capacity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import http.server
    import threading

    expected_token = "colab-test-bearer-token"
    workers: dict[str, dict[str, object]] = {}

    class _ColabHandler(http.server.BaseHTTPRequestHandler):
        def _send(self, code: int, obj: object) -> None:
            raw = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _authed(self) -> bool:
            return self.headers.get("Authorization") == f"Bearer {expected_token}"

        def do_GET(self) -> None:  # noqa: N802
            if not self._authed():
                return self._send(401, {"ok": False, "error": "unauthorized"})
            if self.path == "/workers/status":
                return self._send(200, list(workers.values()))
            return self._send(404, {"ok": False, "error": "not found"})

        def do_POST(self) -> None:  # noqa: N802
            if not self._authed():
                return self._send(401, {"ok": False, "error": "unauthorized"})
            length = int(self.headers.get("Content-Length") or "0")
            body = json.loads(self.rfile.read(length) or b"{}")
            if self.path == "/workers/launch":
                sid = f"colab-{len(workers) + 1}"
                workers[sid] = {"session_id": sid, "bead_id": body["bead_id"], "state": "running"}
                return self._send(200, {"ok": True, "session_id": sid, "worktree": f"/content/wt/{sid}", "remote": True})
            if self.path == "/workers/stop":
                sid = str(body.get("session_id") or "")
                if sid not in workers:
                    return self._send(404, {"ok": False, "error": f"unknown session {sid}"})
                workers[sid]["state"] = "done"
                return self._send(200, {"ok": True})
            return self._send(404, {"ok": False, "error": "not found"})

        def log_message(self, *_args: object) -> None:
            return

    srv = http.server.HTTPServer(("127.0.0.1", 0), _ColabHandler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        endpoint = f"http://127.0.0.1:{srv.server_port}"

        # 1. Fail-closed when unauthenticated (no token_file and empty token_env).
        monkeypatch.delenv("AMARYL_COLAB_TOKEN", raising=False)
        unauthed = ColabWorkerAdapter(endpoint_url=endpoint, max_parallel=1)
        res_unauthed = unauthed.launch(WorkerLaunchRequest(bead_id="bd-1", repo="acme", prompt="hi"))
        assert res_unauthed.ok is False
        assert "auth token" in (res_unauthed.error or "")

        # 2. Fail-closed on non-HTTPS remote URL.
        insecure = ColabWorkerAdapter(endpoint_url="http://colab.example.com", max_parallel=1)
        monkeypatch.setenv("AMARYL_COLAB_TOKEN", expected_token)
        res_insecure = insecure.launch(WorkerLaunchRequest(bead_id="bd-1", repo="acme", prompt="hi"))
        assert res_insecure.ok is False
        assert "https://" in (res_insecure.error or "")

        # 3. Authenticated via token_file passes the exact shared conformance kit!
        tok_file = tmp_path / "colab-token"
        tok_file.write_text(expected_token + "\n", encoding="utf-8")
        monkeypatch.delenv("AMARYL_COLAB_TOKEN", raising=False)
        adapter = ColabWorkerAdapter(endpoint_url=endpoint, token_file=tok_file, max_parallel=1)
        report = run_worker_adapter_conformance(adapter, repo="acme-app", bead_id="bd-colab-1")
        assert report.passed is True
        assert len(report.checks) == 5

        # 4. max_parallel=1 enforces concurrency bound cleanly without local state.
        first = adapter.launch(WorkerLaunchRequest(bead_id="bd-c1", repo="acme", prompt="one"))
        assert first.ok is True and first.remote is True
        second = adapter.launch(WorkerLaunchRequest(bead_id="bd-c2", repo="acme", prompt="two"))
        assert second.ok is False
        assert "capacity reached" in (second.error or "")
        assert adapter.stop(first.session_id).ok is True

        # 5. Config TOML resolves ColabWorkerAdapter cleanly.
        cfg_file = tmp_path / "colab.toml"
        cfg_file.write_text(
            f"""
[workers]
adapter = "colab"

[workers.colab]
endpoint_url = "{endpoint}"
token_file = "{tok_file}"
max_parallel = 2
""",
            encoding="utf-8",
        )
        cfg = load_config(cfg_file)
        assert isinstance(resolve_worker_adapter(cfg), ColabWorkerAdapter)
    finally:
        srv.shutdown()
        srv.server_close()
