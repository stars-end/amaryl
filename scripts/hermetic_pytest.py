#!/usr/bin/env python3
"""Run pytest as a bare, hostile deploy host would, to prove the suite is hermetic.

  python scripts/hermetic_pytest.py [pytest args...]

The normal CI run is the happy path: bundle built, clean runner, short /tmp, nothing
installed. This script is the other half of the proof. It rebuilds what a real deploy
host looks like and runs pytest inside it:

  - no web bundle (amaryl/web_dist removed), as on a bare checkout;
  - the OPENCODE_* variables an OpenCode worker session puts in every shell;
  - a "connected" fake tailscale first on PATH;
  - a TMPDIR at least 80 bytes long, so Unix sockets under tmp_path would overflow
    sun_path unless the suite keeps its temp root short;
  - a worker-pool hosts.json at the default location under HOME, pointing at a live
    fake worker server on loopback, so any inventory that falls back to the host's pool
    would list a "remote-workers" target.

The results must match the clean run: tests/conftest.py isolates each test from all of
this, and tests/test_hermetic_host.py fails if that isolation ever regresses.

Stdlib only. Exit status is pytest's own.
"""

from __future__ import annotations

import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUNDLE_DIR = ROOT / "amaryl" / "web_dist"

# What an OpenCode worker session exports into every shell it spawns.
HOSTILE_ENV = {
    "OPENCODE": "1",
    "OPENCODE_DISABLE_AUTOUPDATE": "1",
    "OPENCODE_DISABLE_CLAUDE_CODE": "1",
    "OPENCODE_DISABLE_FILEWATCHER": "1",
    "OPENCODE_DISABLE_PROJECT_CONFIG": "1",
    "OPENCODE_TERMINAL": "1",
    "OPENCODE_SESSION_ID": "ses_example",
    "OPENCODE_WORKER_SERVER": "http://127.0.0.1:9",
}

# A deploy host keeps its temp dir under a long per-user or sandboxed path.
LONG_TMPDIR_BYTES = 80

# A connected tailscale, as on a real deploy host: a running backend with a self node.
# `serve status` answers too, so `tailscale serve` looks configured.
FAKE_CONNECTED_TAILSCALE = """#!/bin/sh
case "$1 $2" in
  "status --json")
    printf '%s\\n' '{"BackendState":"Running","Self":{"PublicKey":"nodekey:fake","DNSName":"fake-host.example.com.","HostName":"fake-host","TailscaleIPs":["198.51.100.10"]},"Peer":{}}'
    ;;
  "serve status")
    printf '%s\\n' '{"Web":{}}'
    ;;
  *)
    exit 1
    ;;
esac
"""

_FAKE_WORKER_SESSION = {"id": "ses_fake_worker_1", "title": "worker fake-1", "active": True, "updated": 1}


class _FakeWorkerHost(http.server.BaseHTTPRequestHandler):
    """Answers the OpenCode session API like a worker host with one active worker."""

    def log_message(self, *_args: object) -> None:  # keep CI logs clean
        pass

    def _json(self, status: int, body: object) -> None:
        payload = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self) -> None:  # noqa: N802  (http.server's handler naming)
        if self.path == "/api/session/active":
            self._json(200, {_FAKE_WORKER_SESSION["id"]: {"id": _FAKE_WORKER_SESSION["id"]}})
        elif self.path == "/api/session":
            self._json(200, {"data": [_FAKE_WORKER_SESSION]})
        else:
            # Unknown endpoints 404, as a real host would for APIs it does not serve.
            self._json(404, {"error": "not found"})


def _start_fake_worker_host() -> tuple[http.server.HTTPServer, threading.Thread]:
    """Serve the fake worker host on an OS-assigned loopback port until shutdown()."""
    server = http.server.HTTPServer(("127.0.0.1", 0), _FakeWorkerHost)
    thread = threading.Thread(target=server.serve_forever, name="fake-worker-host", daemon=True)
    thread.start()
    return server, thread


def _long_tmpdir() -> Path:
    """A writable temp dir whose path is at least LONG_TMPDIR_BYTES long, under the
    system temp dir (which pytest's tmp_path would otherwise use directly)."""
    base = Path(tempfile.gettempdir())
    padding = "amaryl-hermetic-long-tmpdir-so-unix-sockets-under-pytest-tmp-path-overflow-sun-path"
    path = base / padding
    while len(str(path).encode()) < LONG_TMPDIR_BYTES:
        path = path / "x"
    path.mkdir(parents=True, exist_ok=True)
    if len(str(path).encode()) < LONG_TMPDIR_BYTES:
        raise SystemExit(f"error: could not build a {LONG_TMPDIR_BYTES}-byte TMPDIR under {base}")
    return path


def _home_independent_pythonpath() -> str:
    """Dirs Python only finds through the real HOME (the user site), for PYTHONPATH.

    This script points HOME at a scratch dir to plant a fake worker pool at the location
    the product reads. pytest's plugins (pytest-xdist) may live in the real HOME's user
    site (a venv created with --system-site-packages), and a moved HOME hides them, so
    the run would fail to start for a reason that has nothing to do with the suite.
    Carrying them on PYTHONPATH keeps plugin discovery independent of HOME.
    """
    import site

    dirs = []
    try:
        user_site = site.getusersitepackages()
    except AttributeError:
        user_site = None
    if user_site and os.path.isdir(user_site):
        dirs.append(user_site)
    return os.pathsep.join(dirs)


def main(argv: list[str]) -> int:
    if BUNDLE_DIR.exists():
        shutil.rmtree(BUNDLE_DIR)
    if BUNDLE_DIR.exists():
        print(f"error: could not remove {BUNDLE_DIR.relative_to(ROOT)}", file=sys.stderr)
        return 2

    pythonpath = _home_independent_pythonpath()
    tmpdir = _long_tmpdir()
    worker, worker_thread = _start_fake_worker_host()
    try:
        with tempfile.TemporaryDirectory(prefix="amaryl-hostile-") as scratch:
            scratch_path = Path(scratch)
            bin_dir = scratch_path / "bin"
            bin_dir.mkdir()
            ts = bin_dir / "tailscale"
            ts.write_text(FAKE_CONNECTED_TAILSCALE, encoding="utf-8")
            ts.chmod(0o755)

            # A worker pool at the default location under HOME, listing the live fake host.
            home = scratch_path / "home"
            pool_dir = home / ".local" / "state" / "worker-pool"
            pool_dir.mkdir(parents=True)
            (pool_dir / "hosts.json").write_text(
                json.dumps(
                    {
                        "hosts": {
                            "fake-pool": {
                                "name": "fake-pool",
                                "state": "ACTIVE",
                                "url": f"http://127.0.0.1:{worker.server_address[1]}",
                                "backend": "remote",
                                "slot": 0,
                            }
                        }
                    }
                ),
                encoding="utf-8",
            )

            env = {
                **os.environ,
                **HOSTILE_ENV,
                "TMPDIR": str(tmpdir),
                "HOME": str(home),
                "PATH": f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}",
            }
            if pythonpath:
                env["PYTHONPATH"] = os.pathsep.join(p for p in (pythonpath, os.environ.get("PYTHONPATH", "")) if p)
            # Also export the AMARYL_* variable config.py reads for the pool state, so the
            # env route is hostile too, not just the HOME fallback.
            env["AMARYL_WORKER_POOL_STATE"] = str(pool_dir / "hosts.json")
            print(
                "hermetic pytest: no amaryl/web_dist, OPENCODE_* exported, a connected fake tailscale "
                f"on PATH, TMPDIR {len(str(tmpdir).encode())} bytes long, a worker pool with a live fake "
                f"worker host on 127.0.0.1:{worker.server_address[1]}",
                flush=True,
            )
            return subprocess.call([sys.executable, "-m", "pytest", *argv], cwd=ROOT, env=env)
    finally:
        worker.shutdown()
        worker.server_close()
        worker_thread.join(timeout=5)
        shutil.rmtree(tmpdir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
