#!/usr/bin/env python3
"""Prove the wheel gives end users a zero-Node install: install it into a fresh venv
with Node removed from PATH, start `amaryl-web --demo`, and fetch the UI.

  python scripts/isolated_install_check.py dist/amaryl-*.whl

Fetches index.html, one hashed JS chunk, one CSS file and sw.js; asserts 200,
correct content types, and that sw.js carries the build id the server reports.
"""

from __future__ import annotations

import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

NODE_NAMES = ("node", "npm", "npx", "nodejs", "corepack", "yarn", "pnpm", "bun")
BUILD_META_RE = re.compile(r'<meta\s+name="amaryl-build"\s+content="([0-9a-fA-F]{6,64})"\s*/?>')


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _get(base: str, path: str):  # -> (status, content-type, body, headers)
    req = urllib.request.Request(base + path, headers={"Accept-Encoding": "identity"})
    try:
        # email.message.Message.get is case-insensitive (uvicorn sends lowercase `cache-control`).
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, resp.headers.get("content-type", ""), resp.read(), resp.headers
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("content-type", ""), e.read(), e.headers


def _no_node_env() -> tuple[dict[str, str], list[str]]:
    """PATH stripped of every directory that holds a Node tool. Returns (env, removed tools)."""
    removed: list[str] = []
    kept: list[str] = []
    for d in os.environ.get("PATH", "").split(os.pathsep):
        if not d:
            continue
        tools = [t for t in NODE_NAMES if os.path.exists(os.path.join(d, t))]
        # Never strip the directory of the Python running this check.
        if tools and os.path.dirname(os.path.realpath(sys.executable)) != os.path.realpath(d):
            removed.extend(tools)
            continue
        kept.append(d)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("npm_", "NODE_", "VOLTA_", "NVM_", "MISE_"))}
    env["PATH"] = os.pathsep.join(kept)
    return env, removed


def main(argv: list[str]) -> int:
    if len(argv) != 1:
        print("usage: isolated_install_check.py <wheel>", file=sys.stderr)
        return 2
    wheel = Path(argv[0]).resolve()
    env, removed = _no_node_env()
    print(f"removed from PATH for the install: {', '.join(sorted(set(removed))) or '(no Node tools found on PATH)'}")
    with tempfile.TemporaryDirectory(prefix="amaryl-wheel-check-") as tmp:
        root = Path(tmp)
        venv = root / "venv"
        uv = shutil.which("uv")
        if uv:
            subprocess.run([uv, "venv", "-q", "--python", sys.executable, str(venv)], env=env, check=True)
        else:
            subprocess.run([sys.executable, "-m", "venv", str(venv)], env=env, check=True)
        py = str(venv / "bin" / "python")
        venv_env = {**env, "PIP_DISABLE_PIP_VERSION_CHECK": "1", "AMARYL_CONFIG": str(root / "absent.toml")}
        which = subprocess.run(["sh", "-c", "command -v node npm || true"], env=venv_env, capture_output=True, text=True)
        if which.stdout.strip():
            print("CHECK FAILED: node/npm still on PATH after stripping it:", which.stdout.strip(), file=sys.stderr)
            return 1
        # Only the wheel goes in: nothing from the source checkout, no build step, no Node.
        uv = shutil.which("uv")
        if uv:
            # A venv without pip (some Pythons ship no ensurepip) installs fine via uv.
            subprocess.run([uv, "pip", "install", "-q", "--python", py, str(wheel)], env=venv_env, check=True)
        else:
            subprocess.run([py, "-m", "pip", "install", "-q", str(wheel)], env=venv_env, check=True)

        port = _free_port()
        base = f"http://127.0.0.1:{port}"
        server = subprocess.Popen(
            [str(venv / "bin" / "amaryl-web"), "serve", "--demo", "--unsafe-demo-auth", "--host", "127.0.0.1", "--port", str(port)],
            env={**venv_env, "AMARYL_CONFIG": str(root / "absent.toml"), "AMARYL_STATE_DIR": str(root / "state")},
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        try:
            for _ in range(100):
                if server.poll() is not None:
                    print("CHECK FAILED: amaryl-web exited early:\n" + server.stderr.read().decode(errors="replace"), file=sys.stderr)
                    return 1
                try:
                    status, ctype, body, _ = _get(base, "/")
                    break
                except (urllib.error.URLError, ConnectionError, OSError):
                    time.sleep(0.25)
            else:
                print("CHECK FAILED: amaryl-web did not start within 25s", file=sys.stderr)
                return 1

            failures: list[str] = []
            status, ctype, body, headers = _get(base, "/")
            html = body.decode("utf-8", "replace")
            print(f"GET /            -> {status} {ctype} ({len(body):,} bytes)")
            if status != 200 or not ctype.startswith("text/html"):
                failures.append(f"index.html: expected 200 text/html, got {status} {ctype}")
            if "npm run build" in html and "<root" not in html:
                failures.append("index.html is the 'UI not built' page, not the app shell")
            build_id = (BUILD_META_RE.search(html) or [None, ""])[1]
            if not build_id:
                failures.append("index.html has no amaryl-build meta tag")
            js_paths = re.findall(r'<script[^>]+src="(/assets/[^"]+\.js)"', html)
            css_paths = re.findall(r'<link[^>]+href="(/assets/[^"]+\.css)"', html)

            for label, path, want_ctype, marker in (
                ("hashed JS", js_paths[0] if js_paths else None, "javascript", b"function"),
                ("CSS", css_paths[0] if css_paths else None, "text/css", b"{"),
            ):
                if path is None:
                    failures.append(f"{label}: index.html references none")
                    continue
                status, ctype, body, headers = _get(base, path)
                print(f"GET {path:<12} -> {status} {ctype} ({len(body):,} bytes) cache-control={headers.get('cache-control')}")
                if status != 200 or want_ctype not in ctype:
                    failures.append(f"{label} {path}: expected 200 */{want_ctype}/*, got {status} {ctype}")
                elif marker not in body:
                    failures.append(f"{label} {path}: body does not look like {label}")
                elif "immutable" not in (headers.get("cache-control") or ""):
                    failures.append(f"{label} {path}: hashed assets must be served immutable")

            status, ctype, body, headers = _get(base, "/sw.js")
            sw = body.decode("utf-8", "replace")
            print(f"GET /sw.js        -> {status} {ctype} (build {build_id or '?'}) cache-control={headers.get('cache-control')}")
            if status != 200 or "javascript" not in ctype:
                failures.append(f"sw.js: expected 200 text/javascript, got {status} {ctype}")
            elif build_id and build_id not in sw:
                failures.append(f"sw.js does not reference the served build {build_id}")
            elif "no-cache" not in (headers.get("cache-control") or "") or "no-store" not in (headers.get("cache-control") or ""):
                failures.append("sw.js must be served with no-cache, no-store so updates are picked up")

            status, _, body, _ = _get(base, "/api/health")
            health_build = re.search(r'"build":\s*"([0-9a-fA-F]+)"', body.decode("utf-8", "replace"))
            print(f"GET /api/health   -> {status} build={health_build.group(1) if health_build else ''}")
            if status != 200 or not health_build or health_build.group(1) != build_id:
                failures.append("/api/health build does not match the served index.html build id")

            if failures:
                for f in failures:
                    print("CHECK FAILED:", f, file=sys.stderr)
                return 1
            print(f"ISOLATED INSTALL OK: wheel serves build {build_id} with no Node on PATH")
            return 0
        finally:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
