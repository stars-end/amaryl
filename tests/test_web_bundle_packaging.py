"""The web bundle is generated, never committed: packaging must ship it, the server
must explain its absence, and a built bundle must be internally consistent.

Building a real Vite bundle needs Node, so the wheel-content test runs only where
`AMARYL_TEST_BUILD_WHEEL` is set (CI sets it after `npm run build`); everything
else is pure Python and always runs.
"""

from __future__ import annotations

import importlib.util
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from amaryl.config import load_config
from amaryl.web.bundle import BUNDLE_DIR, BUILD_HINT, bundle_problems
from amaryl.web.server import create_app

REPO = Path(__file__).resolve().parent.parent


def _demo_cfg(tmp_path: Path):
    cfg = load_config(demo=True)
    cfg.state_dir = tmp_path / "state"
    cfg.web_webauthn_file = tmp_path / "webauthn.json"
    return cfg


def _app(tmp_path: Path, *, static_dir: Path | None):
    return create_app(_demo_cfg(tmp_path), unsafe_demo_auth=True, static_dir=static_dir, start_poller=False)


def test_missing_bundle_is_a_clear_503_not_a_500(tmp_path: Path) -> None:
    client = TestClient(_app(tmp_path, static_dir=tmp_path / "absent"))
    for path in ("/", "/sessions/demo", "/assets/index-abc123.js", "/sw.js"):
        resp = client.get(path)
        assert resp.status_code == 503, path
        assert resp.headers["content-type"].startswith("text/html")
        assert "no-store" in resp.headers.get("cache-control", "")
        assert "Amaryl is running, but the web UI is not built" in resp.text
        assert BUILD_HINT in resp.text, path
    # API keeps working and reports no build id rather than crashing.
    health = client.get("/api/health")
    assert health.status_code == 200
    assert health.json()["build"] == ""
    assert client.get("/api/nope").status_code == 404


def test_half_built_bundle_explains_what_is_wrong(tmp_path: Path) -> None:
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<!doctype html><title>t</title>", encoding="utf-8")
    assert "sw.js is missing" in bundle_problems(dist)
    resp = TestClient(_app(tmp_path, static_dir=dist)).get("/")
    assert resp.status_code == 503
    assert "sw.js is missing" in resp.text


def test_unstamped_or_dangling_bundle_is_rejected(tmp_path: Path) -> None:
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text(
        '<meta name="amaryl-build" content="__AMARYL_BUILD__" /><script type="module" src="/assets/index-deadbeef.js"></script>',
        encoding="utf-8",
    )
    (dist / "sw.js").write_text("const CACHE = 'amaryl-shell-__AMARYL_BUILD__';", encoding="utf-8")
    problems = bundle_problems(dist)
    assert any("__AMARYL_BUILD__" in p for p in problems)
    assert any("/assets/index-deadbeef.js" in p for p in problems)
    # Once the chunk exists and the stamps are replaced, the bundle is good.
    (dist / "assets" / "index-deadbeef.js").write_text("console.log(1)", encoding="utf-8")
    (dist / "index.html").write_text(
        '<meta name="amaryl-build" content="deadbeef00" /><script type="module" src="/assets/index-deadbeef.js"></script>',
        encoding="utf-8",
    )
    (dist / "sw.js").write_text("const CACHE = 'amaryl-shell-deadbeef00';", encoding="utf-8")
    assert bundle_problems(dist) == []


def test_committed_tree_has_no_web_dist_and_ignores_it() -> None:
    """No generated bundle may be committed again; the wheel builds it instead."""
    tracked = subprocess.run(
        ["git", "-C", str(REPO), "ls-files", "amaryl/web_dist"], capture_output=True, text=True, check=True
    ).stdout.split()
    assert tracked == [], tracked[:5]
    assert "amaryl/web_dist/" in (REPO / ".gitignore").read_text(encoding="utf-8")
    assert BUNDLE_DIR.name == "web_dist"


def _load_build_hook(tmp_path: Path):
    spec = importlib.util.spec_from_file_location(
        "amaryl_build_backend_under_test", REPO / "build_backend" / "__init__.py"
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_build_hook_refuses_a_wheel_without_bundle(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    hook = _load_build_hook(tmp_path)
    monkeypatch.setattr(hook, "WEB_DIST", tmp_path / "absent")
    for call in (
        lambda: hook.build_wheel(str(tmp_path)),
        lambda: hook.build_sdist(str(tmp_path)),
    ):
        with pytest.raises(SystemExit, match="refusing to build.*npm run build"):
            call()
    assert list(tmp_path.iterdir()) == []  # nothing was produced
    # The refusal imports no build dependency: it works with setuptools unavailable.
    real_import = importlib.import_module

    def _no_setuptools(name: str, *a, **k):
        if name == "setuptools" or name.startswith("setuptools."):
            raise ModuleNotFoundError("No module named 'setuptools'")
        return real_import(name, *a, **k)

    monkeypatch.setattr(importlib, "import_module", _no_setuptools)
    with pytest.raises(SystemExit, match="refusing to build the wheel"):
        hook.build_wheel(str(tmp_path))


@pytest.mark.skipif(
    not os.environ.get("AMARYL_TEST_BUILD_WHEEL"), reason="set AMARYL_TEST_BUILD_WHEEL=1 after npm run build (CI wheel job)"
)
def test_wheel_from_clean_checkout_bundles_web_dist(tmp_path: Path) -> None:
    """`python -m build` from the checkout ships a servable bundle (CI only)."""
    out = tmp_path / "dist"
    cmd = [sys.executable, "-m", "build", "--wheel", "--outdir", str(out), str(REPO)]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode and "ensurepip" in res.stderr:
        # This interpreter cannot create `build`'s isolated env; build without isolation.
        if importlib.util.find_spec("setuptools") is None:
            pytest.skip("isolated build needs ensurepip and this env has no setuptools for --no-isolation")
        res = subprocess.run(cmd + ["--no-isolation"], capture_output=True, text=True)
    assert res.returncode == 0, res.stderr[-2000:]
    (wheel,) = out.glob("amaryl-*.whl")
    with zipfile.ZipFile(wheel) as zf:
        names = set(zf.namelist())
        assert "amaryl/web_dist/index.html" in names
        assert "amaryl/web_dist/sw.js" in names
        assert not any(n.startswith("build_backend") for n in names)
        index = zf.read("amaryl/web_dist/index.html").decode()
        sw = zf.read("amaryl/web_dist/sw.js").decode()
        (js,) = re.findall(r'src="(/assets/index-[^"]+\.js)"', index)
        assert f"amaryl/web_dist{js}" in names, js
        (css,) = re.findall(r'href="(/assets/[^"]+\.css)"', index)
        assert f"amaryl/web_dist{css}" in names, css
    build_id = re.search(r'name="amaryl-build" content="([0-9a-f]{6,64})"', index).group(1)
    assert build_id in sw, "sw.js cache name must carry the current build id"
    assert "__AMARYL_BUILD__" not in index + sw


def test_sdist_includes_build_backend_and_package_data(tmp_path: Path) -> None:
    """The in-tree backend must be in the sdist, or a wheel cannot be built from it."""
    manifest = (REPO / "MANIFEST.in").read_text(encoding="utf-8")
    assert "build_backend/__init__.py" in manifest
    assert 'build-backend = "build_backend"' in (REPO / "pyproject.toml").read_text(encoding="utf-8")


def test_build_web_check_script(tmp_path: Path) -> None:
    """`build_web.py --check` is the shared "is there a bundle?" probe used by tooling."""
    script = REPO / "scripts" / "build_web.py"
    # Without npm on PATH the build refuses with the exact instruction the server page shows.
    no_node = {**os.environ, "PATH": "/nonexistent"}
    refused = subprocess.run([sys.executable, str(script)], env=no_node, capture_output=True, text=True)
    assert refused.returncode != 0 and "npm" in refused.stderr
    missing = subprocess.run([sys.executable, str(script), "--check"], capture_output=True, text=True)
    if (BUNDLE_DIR / "index.html").is_file() and (BUNDLE_DIR / "sw.js").is_file():
        assert missing.returncode == 0, missing.stderr
    else:
        assert missing.returncode == 1 and "npm run build" in missing.stderr


def test_deploy_script_builds_web_before_installing_and_reports_build_id(tmp_path: Path) -> None:
    """deploy.sh must build the (uncommitted) bundle before the wheel install, use the
    required uv flags, and report the build id it installed."""
    text = (REPO / "scripts" / "deploy.sh").read_text(encoding="utf-8")
    build_at = text.index("scripts/build_web.py")
    install_at = text.index("uv tool install --force --reinstall --no-cache .")
    assert build_at < install_at
    assert "build id" in text
    # Dry run is side-effect free and exits 0 without touching a venv or systemd.
    # Both install paths: pip into the service venv when uv is absent, uv when present.
    # Core shell tools, with any real uv taken out so presence is controlled only by the stub.
    base_path = os.pathsep.join(
        d for d in ("/usr/bin", "/bin", "/usr/local/bin") if Path(d).is_dir() and not (Path(d) / "uv").exists()
    )
    venv = str(tmp_path / "venv")
    for with_uv, want in (
        (False, f"[dry-run] {venv}/bin/python -m pip install -q --no-deps --force-reinstall"),
        (True, "[dry-run] uv tool install --force --reinstall --no-cache ."),
    ):
        tools = tmp_path / f"bin-{int(with_uv)}"
        tools.mkdir()
        if with_uv:
            stub = tools / "uv"
            stub.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            stub.chmod(0o755)
        env = {k: v for k, v in os.environ.items() if k not in ("AMARYL_DRY_RUN", "PYTHONPATH")}
        res = subprocess.run(
            ["bash", str(REPO / "scripts" / "deploy.sh")],
            env={**env, "AMARYL_DRY_RUN": "1", "AMARYL_VENV": venv, "PATH": f"{tools}{os.pathsep}{base_path}"},
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert res.returncode == 0, res.stderr
        assert "[dry-run] python3 scripts/build_web.py" in res.stdout, res.stdout
        assert want in res.stdout, res.stdout
        assert not (tmp_path / "venv").exists()


def test_audit_script_paths_mode_scans_a_gitignored_bundle(tmp_path: Path) -> None:
    """`audit_public_tree.py --paths <dir>` audits exactly that dir (no git pass)."""
    dist = tmp_path / "web_dist"
    dist.mkdir()
    (dist / "ok.js").write_text("console.log(1)", encoding="utf-8")
    audit = REPO / "scripts" / "audit_public_tree.py"
    good = subprocess.run([sys.executable, str(audit), "--paths", str(dist)], capture_output=True, text=True)
    assert good.returncode == 0 and "1 explicitly listed file" in good.stdout, good.stdout + good.stderr
    # Assembled at runtime so this test file itself carries no matchable denylist term.
    leak = "const host = 'box." + "tail1234." + "ts" + ".net';"
    (dist / "leak.js").write_text(leak, encoding="utf-8")
    bad = subprocess.run([sys.executable, str(audit), "--paths", str(dist)], capture_output=True, text=True)
    assert bad.returncode == 1 and "AUDIT FAILED" in bad.stdout
    assert "tail1234" not in bad.stdout  # never echoes the match


def test_wheel_check_script_rejects_a_ui_less_wheel(tmp_path: Path) -> None:
    import importlib.util

    spec = importlib.util.spec_from_file_location("amaryl_wheel_check", REPO / "scripts" / "wheel_check.py")
    wheel_check = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wheel_check)
    empty = tmp_path / "amaryl-0.0.0-py3-none-any.whl"
    with zipfile.ZipFile(empty, "w") as zf:
        zf.writestr("amaryl/__init__.py", "")
    assert any("no amaryl/web_dist" in p for p in wheel_check.check(empty))


def test_audit_candidates_include_the_gitignored_built_bundle(tmp_path: Path) -> None:
    """web_dist is no longer tracked, so `git ls-files` skips it. The audit must still
    cover the freshly built bundle (CI builds before auditing)."""
    spec = importlib.util.spec_from_file_location("amaryl_audit_under_test", REPO / "scripts" / "audit_public_tree.py")
    audit = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(audit)
    tracked = {p.relative_to(REPO).as_posix() for p in audit.candidate_files()}
    # When the bundle has been built in this checkout it is a candidate; never tracked.
    assert not subprocess.run(
        ["git", "-C", str(REPO), "ls-files", "amaryl/web_dist"], capture_output=True, text=True, check=True
    ).stdout.split()
    if (REPO / "amaryl" / "web_dist" / "index.html").is_file():
        assert "amaryl/web_dist/index.html" in tracked
        assert "amaryl/web_dist/sw.js" in tracked
        assert any(n.startswith("amaryl/web_dist/assets/") for n in tracked)

    # Without a bundle nothing under web_dist is reported (no phantom entries).
    scratch = tmp_path / "checkout"
    (scratch / ".git").mkdir(parents=True)
    git = lambda *a: subprocess.run(["git", "-C", str(scratch), *a], capture_output=True, text=True, check=True).stdout
    git("init", "-q")
    scratch.joinpath("README.md").write_text("hi\n")
    git("add", "-A")
    old_root = audit.ROOT
    audit.ROOT = scratch
    try:
        names = {p.relative_to(scratch).as_posix() for p in audit.candidate_files()}
        assert names == {"README.md"}
        bundle = scratch / "amaryl" / "web_dist" / "assets"
        bundle.mkdir(parents=True)
        (bundle / "index-abc123.js").write_text("console.log(1)\n")
        names = {p.relative_to(scratch).as_posix() for p in audit.candidate_files()}
        assert names == {"README.md", "amaryl/web_dist/assets/index-abc123.js"}
    finally:
        audit.ROOT = old_root
