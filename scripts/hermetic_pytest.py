#!/usr/bin/env python3
"""Run pytest as a bare, hostile deploy host would, to prove the suite is hermetic.

  python scripts/hermetic_pytest.py [pytest args...]

The normal CI run is the happy path: bundle built, clean runner. This script is the
other half of the proof. It removes the built web bundle, exports the OPENCODE_*
variables an OpenCode worker session puts in every shell it spawns, and puts a
"connected" fake tailscale first on PATH, then runs pytest. The results must match
the clean run; tests/conftest.py isolates each test from all of this, and
tests/test_hermetic_host.py fails if that isolation ever regresses.

Stdlib only. Exit status is pytest's own.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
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


def main(argv: list[str]) -> int:
    if BUNDLE_DIR.exists():
        shutil.rmtree(BUNDLE_DIR)
    if BUNDLE_DIR.exists():
        print(f"error: could not remove {BUNDLE_DIR.relative_to(ROOT)}", file=sys.stderr)
        return 2
    with tempfile.TemporaryDirectory(prefix="amaryl-hostile-bin-") as bin_dir:
        ts = Path(bin_dir) / "tailscale"
        ts.write_text(FAKE_CONNECTED_TAILSCALE, encoding="utf-8")
        ts.chmod(0o755)
        env = {
            **os.environ,
            **HOSTILE_ENV,
            "PATH": f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}",
        }
        print(
            "hermetic pytest: no amaryl/web_dist, OPENCODE_* exported, a connected fake tailscale on PATH",
            flush=True,
        )
        return subprocess.call([sys.executable, "-m", "pytest", *argv], cwd=ROOT, env=env)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
