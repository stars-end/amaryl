"""The web bundle is generated, never committed: packaging must ship it, the server
must explain its absence, and a built bundle must be internally consistent.

Building a real Vite bundle needs Node, so the wheel-content test runs only where
`AMARYL_TEST_BUILD_WHEEL` is set (CI sets it after `npm run build`); everything
else is pure Python and always runs.
"""

from __future__ import annotations

import contextlib
import importlib.util
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from collections.abc import Iterator
from pathlib import Path
from types import ModuleType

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


def test_not_built_local_only_token_bootstrap_still_sets_cookie(tmp_path: Path) -> None:
    """The local-only browser bootstrap must not depend on a built bundle.

    `amaryl up --local-only` prints ``http://127.0.0.1:<port>/?token=<local token>``. On a
    source checkout without ``amaryl/web_dist`` the not-built route used to answer that
    URL with the 503 explanation page instead of the 303 cookie redirect, so the printed
    link could never authenticate a browser session. Both routes share one bootstrap.
    """
    cfg = _demo_cfg(tmp_path)
    cfg.web_local_only = True
    cfg.web_local_token = "tok-local-secret-123"
    app = create_app(cfg, unsafe_demo_auth=False, static_dir=tmp_path / "absent", start_poller=False)
    client = TestClient(app)
    # Fail-closed first: no credentials, no page (the bundle being absent changes nothing).
    assert client.get("/").status_code == 403
    boot = client.get("/?token=tok-local-secret-123", follow_redirects=False)
    assert boot.status_code == 303
    assert boot.headers["location"] == "/"
    assert "amaryl_local=" in boot.headers.get("set-cookie", "")
    # Following the redirect lands on the explanation page, now authenticated.
    page = client.get("/", follow_redirects=False)
    assert page.status_code == 503 and "web UI is not built" in page.text and BUILD_HINT in page.text
    assert client.get("/api/health").status_code == 200
    # A wrong token never mints a cookie and is refused before the page is served.
    client.cookies.clear()
    bad = client.get("/?token=wrong", follow_redirects=False)
    assert bad.status_code == 403 and "amaryl_local=" not in bad.headers.get("set-cookie", "")


def test_build_web_check_names_the_build_hint_without_a_bundle(tmp_path: Path) -> None:
    """`build_web.py --check` is the shared "is there a bundle?" probe used by tooling, so
    its refusal must say how to build one whether or not this checkout has a bundle."""
    from amaryl.web.bundle import bundle_problems_message

    message = bundle_problems_message(bundle_problems(tmp_path / "absent"))
    assert "index.html is missing" in message and "npm run build" in message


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


def test_bundle_problems_requires_matching_build_id_stamps(tmp_path: Path) -> None:
    """bundle_problems() and the server's _read_web_build_id() must never disagree: a
    bundle with no build stamp would otherwise be served with an empty build id (no
    x-amaryl-build header, and sw.js keeping one cache name across deploys)."""
    from amaryl.web.server import _read_web_build_id

    counter = iter(range(100))

    def bundle(*, index_meta: str | None, sw_cache: str) -> Path:
        dist = tmp_path / f"dist-{next(counter)}"  # one dir each: the server reads from disk
        (dist / "assets").mkdir(parents=True, exist_ok=True)
        (dist / "assets" / "index-abc123.js").write_text("console.log(1)", encoding="utf-8")
        (dist / "index.html").write_text(
            f"{index_meta or ''}<script type=\"module\" src=\"/assets/index-abc123.js\"></script>",
            encoding="utf-8",
        )
        (dist / "sw.js").write_text(f"const CACHE = '{sw_cache}';", encoding="utf-8")
        return dist

    # Good: both stamped with the same id, exactly what the server reports.
    good = bundle(index_meta='<meta name="amaryl-build" content="abc12345de" />', sw_cache="amaryl-shell-abc12345de")
    assert bundle_problems(good) == []
    assert _read_web_build_id(good) == "abc12345de"

    # No stamp in index.html: rejected (was accepted, and served with build id "").
    no_index = bundle(index_meta=None, sw_cache="amaryl-shell-abc12345de")
    assert any("no <meta name=\"amaryl-build\"> stamp" in p for p in bundle_problems(no_index))
    # No stamp in sw.js: rejected.
    no_sw = bundle(index_meta='<meta name="amaryl-build" content="abc12345de" />', sw_cache="something-else")
    assert any("no amaryl-shell-<build id>" in p for p in bundle_problems(no_sw))
    # Stamps that disagree: the service worker would purge the wrong cache.
    mismatch = bundle(index_meta='<meta name="amaryl-build" content="abc12345de" />', sw_cache="amaryl-shell-ffffffff00")
    assert any("build id mismatch" in p for p in bundle_problems(mismatch))

    # Either way the server refuses the bundle rather than serving it unstamped.
    page = TestClient(_app(tmp_path, static_dir=no_index))
    resp = page.get("/")
    assert resp.status_code == 503
    # The explanation page lists the reason, escaped (a reason may quote markup from a
    # broken bundle, which must never become live HTML), and how to build.
    assert "&lt;meta name=&quot;amaryl-build&quot;&gt;" in resp.text
    # …and the reason never becomes live markup: only the page's own meta tags exist.
    live_metas = re.findall(r"<meta\b[^>]*>", resp.text)
    assert all('name="amaryl-build"' not in m for m in live_metas), live_metas
    assert "<script" not in resp.text
    assert BUILD_HINT in resp.text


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
        # The published widget protocol ships in the wheel (producers validate against it).
        assert "amaryl/schemas/amaryl-widget-v1.schema.json" in names
        assert "amaryl/schemas/amaryl-widget-v1.examples.json" in names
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


def _bundle(tmp_path: Path, name: str, build_id: str) -> Path:
    """A minimal but servable bundle: index.html, sw.js and the hashed entry it references."""
    dist = tmp_path / name
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text(
        f'<meta name="amaryl-build" content="{build_id}" />'
        f'<script type="module" src="/assets/index-{build_id}.js"></script>',
        encoding="utf-8",
    )
    (dist / "assets" / f"index-{build_id}.js").write_text("console.log(1)", encoding="utf-8")
    (dist / "sw.js").write_text(f"const CACHE = 'amaryl-shell-{build_id}';", encoding="utf-8")
    return dist


def _wheel_web_dist(wheel: Path) -> set[str]:
    with zipfile.ZipFile(wheel) as zf:
        return {n for n in zf.namelist() if n.startswith("amaryl/web_dist/")}


# Files of this repo a scratch checkout needs to build a real wheel with the real packaging
# backend: the backend itself, the bundle reader it imports, and the packaging metadata.
_SCRATCH_CHECKOUT_FILES = (
    "pyproject.toml",
    "MANIFEST.in",
    "build_backend/__init__.py",
    "amaryl/__init__.py",
    "amaryl/web/__init__.py",
    "amaryl/web/bundle.py",
)

_BACKEND_DRIVER = r'''
import importlib.util, sys
from pathlib import Path

root, out = Path(sys.argv[1]), Path(sys.argv[2])
out.mkdir(parents=True, exist_ok=True)
spec = importlib.util.spec_from_file_location("amaryl_build_backend_under_test", root / "build_backend" / "__init__.py")
backend = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backend)
print(backend.build_wheel(str(out)))
'''


def _scratch_checkout(parent: Path, bundle: Path) -> Path:
    """A throwaway copy of the packaging-relevant tree with `bundle` as its web_dist."""
    root = parent / "checkout"
    for rel in _SCRATCH_CHECKOUT_FILES:
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(REPO / rel, root / rel)
    (root / "README.md").write_text("amaryl\n", encoding="utf-8")
    shutil.copytree(bundle, root / "amaryl" / "web_dist")
    return root


def _run_backend(python: str, root: Path, out: Path) -> subprocess.CompletedProcess[str]:
    """Run the checkout's packaging backend's build_wheel, as an installer would: in its own
    process, inside the checkout (setuptools reads pyproject.toml / setup.cfg from the cwd)."""
    driver = root.parent / "run_backend.py"
    driver.write_text(_BACKEND_DRIVER, encoding="utf-8")
    return subprocess.run([python, str(driver), str(root), str(out)], cwd=root, capture_output=True, text=True)


@pytest.mark.skipif(
    not os.environ.get("AMARYL_TEST_BUILD_WHEEL"), reason="set AMARYL_TEST_BUILD_WHEEL=1 after npm run build (CI wheel job)"
)
def test_wheel_carries_only_the_current_bundle_on_a_long_lived_checkout(tmp_path: Path, build_python: str) -> None:
    """A deploy host builds wheel after wheel from one checkout, and `build/` (gitignored)
    survives every one of them. setuptools' build_py only ever copies INTO build/lib, so
    each bundle whose hashed assets changed since the last deploy left its old files
    there, and the wheel shipped the union: about 5800 assets after enough deploys, old
    ones included. Vite already replaces amaryl/web_dist itself, so the stale files come
    from build/lib alone, and the wheel must hold exactly the current bundle."""
    old, new = _bundle(tmp_path, "old", "0000aaaa"), _bundle(tmp_path, "new", "bbbb1111")
    root = _scratch_checkout(tmp_path, old)

    def build(source: Path) -> set[str]:
        shutil.rmtree(root / "amaryl" / "web_dist")
        shutil.copytree(source, root / "amaryl" / "web_dist")  # the web build replaced it
        out = tmp_path / "dist"
        shutil.rmtree(out, ignore_errors=True)
        res = _run_backend(build_python, root, out)
        assert res.returncode == 0, res.stdout[-2000:] + res.stderr[-2000:]
        (wheel,) = out.glob("amaryl-*.whl")
        return _wheel_web_dist(wheel)

    assert build(old) == {f"amaryl/web_dist/{p.relative_to(old).as_posix()}" for p in old.rglob("*") if p.is_file()}
    # The next deploy: the current bundle no longer has the old hashed asset, but build/lib still does.
    assert build(new) == {f"amaryl/web_dist/{p.relative_to(new).as_posix()}" for p in new.rglob("*") if p.is_file()}, (
        "the wheel still carries assets from a previous build's bundle (stale build/lib/amaryl/web_dist)"
    )


def _stale_staging_checkout(tmp_path: Path) -> tuple[Path, Path]:
    """A scratch checkout whose bundle is `new`, next to the bundle `old` it replaced."""
    root = _scratch_checkout(tmp_path, _bundle(tmp_path, "new", "bbbb1111"))
    return root, _bundle(tmp_path, "old", "0000aaaa")


def _load_build_backend(root: Path) -> ModuleType:
    """The packaging backend loaded from this repo, pointed at the scratch checkout `root`."""
    backend = _load_build_hook(root)
    backend.ROOT = root
    backend.WEB_DIST = root / "amaryl" / "web_dist"
    return backend


def test_build_hook_drops_the_bundle_staged_by_an_earlier_wheel(tmp_path: Path) -> None:
    """build_py never prunes build/lib, so the backend must: the staged bundle is removed
    before setuptools runs, and nothing else in build/lib is touched."""
    root, old = _stale_staging_checkout(tmp_path)
    backend = _load_build_backend(root)
    staged = root / backend.BUILD_LIB_WEB_DIST
    shutil.copytree(old, staged)
    (staged.parent / "cli.py").write_text("# an ordinary module\n", encoding="utf-8")

    backend._drop_stale_staged_bundle()

    assert not staged.exists()
    assert (staged.parent / "cli.py").is_file()
    # Nothing to do on a fresh checkout (no build/ directory at all).
    backend._drop_stale_staged_bundle()


def test_build_hook_refuses_a_wheel_that_is_not_the_current_bundle(tmp_path: Path) -> None:
    """Removing the default staging directory cannot cover a build that stages elsewhere,
    so the finished wheel is what is held to account: one file more (a stale bundle, which
    would ship and be served) or one file less (the UI missing something) both refuse."""
    root, old = _stale_staging_checkout(tmp_path)
    backend = _load_build_backend(root)
    current = sorted(p.relative_to(root / "amaryl" / "web_dist").as_posix() for p in backend.WEB_DIST.rglob("*") if p.is_file())

    def wheel(extra: Path | None = None, without: str | None = None) -> tuple[Path, Path]:
        out = tmp_path / "out"
        out.mkdir(exist_ok=True)
        path = out / "amaryl-0.0.0-py3-none-any.whl"
        with zipfile.ZipFile(path, "w") as zf:
            zf.writestr("amaryl/__init__.py", "")
            for rel in current:
                if rel != without:
                    zf.write(backend.WEB_DIST / rel, f"amaryl/web_dist/{rel}")
            if extra is not None:
                zf.write(extra, f"amaryl/web_dist/assets/{extra.name}")
        return out, path

    # Exactly the current bundle: accepted (directory entries in the zip do not count).
    out, path = wheel()
    with zipfile.ZipFile(path, "a") as zf:
        zf.writestr("amaryl/web_dist/assets/", "")
    backend._check_wheel_bundle(str(out), path.name)

    out, path = wheel(extra=old / "assets" / "index-0000aaaa.js")
    with pytest.raises(SystemExit, match="refusing to ship.*1 file\\(s\\) from an earlier build.*index-0000aaaa.js"):
        backend._check_wheel_bundle(str(out), path.name)

    out, path = wheel(without="sw.js")
    with pytest.raises(SystemExit, match="refusing to ship.*1 file\\(s\\) of the current bundle missing.*sw.js"):
        backend._check_wheel_bundle(str(out), path.name)


@contextlib.contextmanager
def _isolated_build_env_python() -> Iterator[str]:
    """A Python that has setuptools: `build`'s own isolated environment, the kind
    `python -m build` installs a project's build requirements into. The interpreter running
    pytest has none (CI installs `build` and the package, and setup-python ships no
    setuptools), and the packaging backend needs it to build."""
    import build.env

    with build.env.DefaultIsolatedEnv() as env:
        env.install(["setuptools>=68"])
        yield env.python_executable


@pytest.fixture(scope="session")
def build_python() -> Iterator[str]:
    """A session-wide Python with setuptools, for the tests that build a real wheel.

    Only the `AMARYL_TEST_BUILD_WHEEL`-gated tests ask for it, so the plain suite never
    creates the environment."""
    with _isolated_build_env_python() as python:
        yield python


@pytest.mark.skipif(
    not os.environ.get("AMARYL_TEST_BUILD_WHEEL"), reason="set AMARYL_TEST_BUILD_WHEEL=1 after npm run build (CI wheel job)"
)
def test_build_wheel_checks_the_wheel_it_ships_when_setuptools_stages_elsewhere(tmp_path: Path, build_python: str) -> None:
    """`build_wheel` must check the wheel it hands back, not only clean the default
    build/lib. setuptools takes the staging directory from its `build` command, which a
    setup.cfg (`[build] build_lib = ...`) can point anywhere, and a stale bundle waiting
    there is beyond that cleanup's reach. The real wheel built from such a directory is
    refused; the same build with that directory holding only the current bundle is accepted.

    Each wheel gets its own checkout: setuptools leaves build/bdist.* behind after a wheel,
    and a second bdist_wheel in the same tree fails on it for reasons of its own."""
    old, new = _bundle(tmp_path, "old", "0000aaaa"), _bundle(tmp_path, "new", "bbbb1111")
    current = {f"amaryl/web_dist/{p.relative_to(new).as_posix()}" for p in new.rglob("*") if p.is_file()}

    def build_in(name: str, *, staged: Path) -> subprocess.CompletedProcess[str]:
        """One wheel, with setuptools staging into a copy of `staged`: a stale bundle can be
        waiting there before the build runs."""
        case = tmp_path / name
        root = _scratch_checkout(case, new)
        elsewhere = case / "staged-elsewhere"
        shutil.copytree(staged, elsewhere / "amaryl" / "web_dist")
        (root / "setup.cfg").write_text(f"[build]\nbuild_lib = {elsewhere}\n", encoding="utf-8")
        return _run_backend(build_python, root, case / "out")

    # The old entry chunk is waiting in the redirected staging directory: outside build/lib,
    # so the cleanup before the build never touches it, and the wheel that would ship it is refused.
    stale = tmp_path / "refused" / "staged-elsewhere" / "amaryl" / "web_dist" / "assets" / "index-0000aaaa.js"
    refused = build_in("refused", staged=old)
    assert refused.returncode != 0, refused.stdout + refused.stderr
    assert "refusing to ship the wheel amaryl-" in refused.stderr and "index-0000aaaa.js" in refused.stderr
    assert stale.is_file(), "outside build/lib, so the cleanup before the build never touched it"

    # Only the current bundle staged: the wheel holds exactly that, and is accepted.
    accepted = build_in("accepted", staged=new)
    assert accepted.returncode == 0, accepted.stdout + accepted.stderr
    (wheel,) = (tmp_path / "accepted" / "out").glob("amaryl-*.whl")
    assert _wheel_web_dist(wheel) == current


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
        # The refusal names what is missing and how to build it.
        assert missing.returncode == 1 and "npm run build" in missing.stderr, missing.stderr


def _load_build_web() -> ModuleType:
    """`scripts/build_web.py` as a module, its globals free to point at a scratch checkout."""
    spec = importlib.util.spec_from_file_location(
        "amaryl_build_web_under_test", REPO / "scripts" / "build_web.py"
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _FakeSubprocess:
    """Stands where build_web.py calls subprocess.run, with the npm behaviour that matters.

    `npm ci` deletes node_modules and creates it anew, exactly like the real one, so a
    stamp written there before it ran would not survive; `npm run build` writes a
    stamped bundle. Every command is recorded in `calls`."""

    def __init__(self, web: Path, dist: Path) -> None:
        self.web = web
        self.dist = dist
        self.calls: list[list[str]] = []
        self.ci_fails = False

    def run(self, cmd: list[str], *, cwd: Path, check: bool) -> None:
        assert Path(cwd) == self.web and check is True, (cmd, cwd, check)
        self.calls.append(cmd)
        if cmd == ["npm", "ci"]:
            if self.ci_fails:
                raise subprocess.CalledProcessError(1, cmd)
            shutil.rmtree(self.web / "node_modules", ignore_errors=True)
            (self.web / "node_modules").mkdir(parents=True)
            return
        assert cmd == ["npm", "run", "build"], cmd
        # Vite builds with `emptyOutDir: true` (web/vite.config.ts): the out dir is
        # emptied first, so nothing from an earlier build can outlive this one.
        shutil.rmtree(self.dist, ignore_errors=True)
        (self.dist / "assets").mkdir(parents=True)
        (self.dist / "index.html").write_text(
            '<meta name="amaryl-build" content="cafe1234" /><script type="module" src="/assets/index-cafe1234.js"></script>',
            encoding="utf-8",
        )
        (self.dist / "assets" / "index-cafe1234.js").write_text("console.log(1)", encoding="utf-8")
        (self.dist / "sw.js").write_text("const CACHE = 'amaryl-shell-cafe1234';", encoding="utf-8")


def _build_web(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[ModuleType, _FakeSubprocess]:
    """build_web.py pointed at a scratch checkout holding only `web/package-lock.json`:
    no node_modules, npm on PATH, subprocess.run replaced by `_FakeSubprocess`."""
    build_web = _load_build_web()
    root = tmp_path / "checkout"
    web = root / "web"
    web.mkdir(parents=True)
    (web / "package-lock.json").write_text('{"lockfileVersion": 3, "packages": {}}\n', encoding="utf-8")
    dist = root / "amaryl" / "web_dist"
    fake = _FakeSubprocess(web, dist)
    monkeypatch.setattr(build_web, "ROOT", root)
    monkeypatch.setattr(build_web, "WEB", web)
    monkeypatch.setattr(build_web, "DIST", dist)
    monkeypatch.setattr(build_web, "_has_npm", lambda: True)
    monkeypatch.setattr(build_web, "_node_version", lambda: (22, 12))
    monkeypatch.setattr(build_web, "subprocess", fake)
    monkeypatch.setattr(sys, "path", list(sys.path))  # build() puts ROOT on it
    return build_web, fake


def test_build_web_requires_node_22_12(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Locked Mermaid needs Node >= 22.12; the build refuses older Node before running npm."""
    build_web, fake = _build_web(tmp_path, monkeypatch)
    monkeypatch.setattr(build_web, "_node_version", lambda: (22, 11))
    with pytest.raises(SystemExit, match=r">= 22\.12"):
        build_web.build()
    assert fake.calls == []
    monkeypatch.setattr(build_web, "_node_version", lambda: None)
    with pytest.raises(SystemExit, match=r">= 22\.12"):
        build_web.build()
    assert fake.calls == []


def _npm_commands(build_web: ModuleType, fake: _FakeSubprocess, **build: bool) -> list[list[str]]:
    """Run one build and return exactly the commands it ran through npm."""
    fake.calls.clear()
    build_web.build(**build)
    return fake.calls


def test_build_web_installs_dependencies_when_node_modules_is_absent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    build_web, fake = _build_web(tmp_path, monkeypatch)
    assert _npm_commands(build_web, fake) == [["npm", "ci"], ["npm", "run", "build"]]


def test_build_web_skips_npm_ci_while_the_lockfile_is_unchanged(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    build_web, fake = _build_web(tmp_path, monkeypatch)
    _npm_commands(build_web, fake)
    assert _npm_commands(build_web, fake) == [["npm", "run", "build"]]
    # --force-ci stays the explicit way to reinstall anyway.
    assert _npm_commands(build_web, fake, force_ci=True) == [["npm", "ci"], ["npm", "run", "build"]]


def test_build_web_reinstalls_when_the_lockfile_changed_since_the_last_install(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A deploy pulls a commit that added a dependency: web/package-lock.json changed,
    but web/node_modules (installed from the old lockfile) is still there. The build
    used to skip `npm ci` whenever that directory existed and then fail on the missing
    module, so every dependency add needed a manual `npm ci` on the deploy host."""
    build_web, fake = _build_web(tmp_path, monkeypatch)
    _npm_commands(build_web, fake)
    (build_web.WEB / "package-lock.json").write_text(
        '{"lockfileVersion": 3, "packages": {"node_modules/new": {}}}\n', encoding="utf-8"
    )
    assert _npm_commands(build_web, fake) == [["npm", "ci"], ["npm", "run", "build"]]
    # …once: the fresh install is now known to match the new lockfile.
    assert _npm_commands(build_web, fake) == [["npm", "run", "build"]]


def test_build_web_reinstalls_node_modules_it_cannot_vouch_for(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """node_modules that no stamped install produced (a deploy host set up before the
    stamp existed, or a hand-run `npm ci`) may be behind the lockfile: reinstall once,
    then trust the install the script made itself."""
    build_web, fake = _build_web(tmp_path, monkeypatch)
    (build_web.WEB / "node_modules" / "@radix-ui").mkdir(parents=True)
    assert _npm_commands(build_web, fake) == [["npm", "ci"], ["npm", "run", "build"]]
    assert _npm_commands(build_web, fake) == [["npm", "run", "build"]]


def test_build_web_retries_a_failed_npm_ci_on_the_next_build(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A failed `npm ci` must leave nothing behind that says node_modules is current."""
    build_web, fake = _build_web(tmp_path, monkeypatch)
    fake.ci_fails = True
    with pytest.raises(subprocess.CalledProcessError):
        build_web.build()
    fake.ci_fails = False
    assert _npm_commands(build_web, fake) == [["npm", "ci"], ["npm", "run", "build"]]


def test_build_web_leaves_only_the_bundle_it_just_built(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A deploy host builds again and again into the same amaryl/web_dist. Hashed assets
    are named after their content, so every build whose sources changed leaves a
    differently named chunk behind: the directory grew into thousands of stale files,
    old ones included, and they were packed into wheels and served. The build must
    REPLACE the bundle, never add to it: afterwards a stale asset from an earlier
    build is gone and the entry chunk the new index.html references is still there.

    `_FakeSubprocess.run` is what empties the directory here, standing in for Vite's
    `emptyOutDir: true` (web/vite.config.ts); this pins that contract at the seam
    build_web.py owns and that deploy.sh and the wheel both read from."""
    build_web, fake = _build_web(tmp_path, monkeypatch)
    stale = build_web.DIST / "assets" / "index-00000000.js"
    stale.parent.mkdir(parents=True)
    stale.write_text("console.log('from an earlier build')", encoding="utf-8")
    (build_web.DIST / "assets" / "old-chunk-00000000.js").write_text("console.log(0)", encoding="utf-8")
    (build_web.DIST / "stale-top-level.txt").write_text("earlier build", encoding="utf-8")
    assert _npm_commands(build_web, fake) == [["npm", "ci"], ["npm", "run", "build"]]

    assert not stale.exists()
    assert sorted(p.name for p in (build_web.DIST / "assets").iterdir()) == ["index-cafe1234.js"]
    assert not (build_web.DIST / "stale-top-level.txt").exists()
    index = (build_web.DIST / "index.html").read_text(encoding="utf-8")
    (entry,) = re.findall(r'src="(/assets/index-[^"]+\.js)"', index)
    assert (build_web.DIST / entry.lstrip("/")).is_file()
    assert bundle_problems(build_web.DIST) == []


def _tool_path() -> str:
    """Core shell tools only, with any real uv, seq and sleep removed: the tests stub them."""
    return os.pathsep.join(
        d
        for d in ("/usr/bin", "/bin", "/usr/local/bin")
        if Path(d).is_dir() and not any((Path(d) / n).exists() for n in ("uv",))
    )


_STUB_BUILD_WEB = r'''
from pathlib import Path
d = Path(__file__).resolve().parent.parent / "amaryl" / "web_dist" / "assets"
d.mkdir(parents=True, exist_ok=True)
(d / "index-cafe1234.js").write_text("console.log(1)")
(d.parent / "index.html").write_text('<meta name="amaryl-build" content="cafe1234" />')
(d.parent / "sw.js").write_text("const CACHE = 'amaryl-shell-cafe1234';")
'''


def _deploy_fixture(tmp_path: Path, *, polls: int = 2) -> tuple[Path, Path, Path]:
    """A throwaway checkout holding the real deploy.sh with every external tool stubbed.

    The bundle is seeded by a stub build script (so no Node is needed and the dry
    run sees it too); the venv python records the pip install; systemctl is a no-op
    that logs; curl always serves an OLD bundle so the served-asset check never
    passes. `seq` returns `polls` lines and `sleep` returns at once, so that check
    fails after `polls` quick iterations instead of 30 real seconds."""
    root = tmp_path / "checkout"
    (root / "scripts").mkdir(parents=True)
    shutil.copy(REPO / "scripts" / "deploy.sh", root / "scripts" / "deploy.sh")
    (root / "scripts" / "build_web.py").write_text(_STUB_BUILD_WEB, encoding="utf-8")
    (root / "constraints").mkdir()
    shutil.copy(REPO / "constraints" / "deploy.txt", root / "constraints" / "deploy.txt")
    # The real package files deploy.sh imports to read the build id, so the import can
    # only succeed through the script's own cwd/PYTHONPATH handling, never the test env.
    for rel in ("amaryl/__init__.py", "amaryl/web/__init__.py", "amaryl/web/bundle.py"):
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(REPO / rel, root / rel)
    calls = tmp_path / "calls.log"
    venv = tmp_path / "venv"
    (venv / "bin").mkdir(parents=True)
    tools = tmp_path / "tools"
    tools.mkdir()
    # The test's own interpreter as python3, exec'd with all arguments (a bare
    # `#!python` shebang would drop -c). -S drops site-packages, so the editable
    # amaryl installed in the test env cannot leak in: the script can only import
    # amaryl.web.bundle by pointing python at the fixture checkout itself.
    stubs = {
        "python3": (tools, f'#!{sys.executable}\nimport os, sys; os.execv({sys.executable!r}, [{sys.executable!r}, "-S", *sys.argv[1:]])\n'),
        "python": (venv / "bin", f'#!/bin/sh\nprintf \'python %s\\n\' "$*" >> {calls}\n'),
        "systemctl": (tools, f'#!/bin/sh\nprintf \'systemctl %s\\n\' "$*" >> {calls}\n'),
        "curl": (tools, '#!/bin/sh\nprintf "<html>old bundle</html>\\n"\n'),
        # The script calls `seq 1 30`; emit exactly `polls` lines whatever its arguments.
        "seq": (tools, f'#!/bin/sh\nfor i in $(/usr/bin/seq 1 {polls}); do echo "$i"; done\n'),
        "sleep": (tools, "#!/bin/sh\nexit 0\n"),
    }
    for name, (folder, body) in stubs.items():
        target = folder / name
        target.write_text(body, encoding="utf-8")
        target.chmod(0o755)
    subprocess.run([sys.executable, str(root / "scripts" / "build_web.py")], cwd=root, check=True)
    return root, calls, tools


def _run_deploy(tmp_path: Path, root: Path, tools: Path, **env: str) -> subprocess.CompletedProcess[str]:
    """Run deploy.sh the way a person does: by absolute path, from a directory that is
    NOT the checkout, with no PYTHONPATH. The script must locate its own package."""
    clean = {
        k: v
        for k, v in os.environ.items()
        if k not in ("AMARYL_DRY_RUN", "AMARYL_INSTALLER", "AMARYL_URL", "AMARYL_BACKUP_DIR", "PYTHONPATH")
    }
    return subprocess.run(
        ["bash", str(root / "scripts" / "deploy.sh")],
        cwd=tmp_path,
        env={
            **clean,
            "PATH": f"{tools}{os.pathsep}{_tool_path()}",
            "AMARYL_VENV": str(tmp_path / "venv"),
            "AMARYL_BACKUP_DIR": str(tmp_path / "backups"),
            "UV_TOOL_DIR": str(tmp_path / "uv-tools"),
            **env,
        },
        capture_output=True,
        text=True,
        timeout=120,
    )


def test_deploy_script_builds_web_before_installing_and_reports_build_id(tmp_path: Path) -> None:
    """deploy.sh builds the (uncommitted) bundle first, then installs. pip into
    $AMARYL_VENV is the default; uv tool is an explicit opt-in. Both report the build id."""
    text = (REPO / "scripts" / "deploy.sh").read_text(encoding="utf-8")
    assert text.index("scripts/build_web.py") < text.index("pip install -q --force-reinstall -c")
    assert "AMARYL_INSTALLER    pip (default) or uv-tool" in text

    root, calls, tools = _deploy_fixture(tmp_path)
    venv = str(tmp_path / "venv")
    constraints = str(root / "constraints" / "deploy.txt")

    # Default: pip --force-reinstall with pinned constraints into the service venv.
    # Never uv, even if uv is on PATH.
    res = _run_deploy(tmp_path, root, tools, AMARYL_DRY_RUN="1")
    assert res.returncode == 0, res.stderr
    assert "[dry-run] python3 scripts/build_web.py" in res.stdout
    assert (
        f"[dry-run] {venv}/bin/python -m pip install -q --force-reinstall -c {constraints} {root}" in res.stdout
    ), res.stdout
    assert "uv tool" not in res.stdout
    assert "build id cafe1234" in res.stdout

    # Opt-in: exactly the required uv command, run from the checkout.
    stub = tools / "uv"
    stub.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    stub.chmod(0o755)
    res = _run_deploy(tmp_path, root, tools, AMARYL_DRY_RUN="1", AMARYL_INSTALLER="uv-tool")
    assert res.returncode == 0, res.stderr
    assert (
        f"[dry-run] uv tool install --force --reinstall --no-cache --constraints {constraints} ." in res.stdout
    ), res.stdout
    assert "pip install" not in res.stdout
    stub.unlink()

    # uv-tool without uv stops with a clear error before touching anything.
    res = _run_deploy(tmp_path, root, tools, AMARYL_DRY_RUN="1", AMARYL_INSTALLER="uv-tool")
    assert res.returncode == 1 and "AMARYL_INSTALLER=uv-tool needs uv on PATH" in res.stderr

    # An unknown installer is rejected instead of silently falling back.
    res = _run_deploy(tmp_path, root, tools, AMARYL_INSTALLER="pipx")
    assert res.returncode == 2 and "unknown AMARYL_INSTALLER 'pipx'" in res.stderr


def test_deploy_script_reads_build_id_from_any_cwd(tmp_path: Path) -> None:
    """deploy.sh is run by absolute path from an unrelated directory. It used to read
    the build id with `python3 -c 'from amaryl.web.bundle import ...'` from the
    CALLER's cwd (only the build ran inside the checkout), so it died with
    ModuleNotFoundError after building and before installing or restarting."""
    root, calls, tools = _deploy_fixture(tmp_path)
    stub = tools / "uv"
    stub.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    stub.chmod(0o755)
    for installer, command in (
        ("pip", f"[dry-run] {tmp_path}/venv/bin/python -m pip install -q --force-reinstall -c {root}/constraints/deploy.txt"),
        ("uv-tool", f"[dry-run] uv tool install --force --reinstall --no-cache --constraints {root}/constraints/deploy.txt ."),
    ):
        res = _run_deploy(tmp_path, root, tools, AMARYL_DRY_RUN="1", AMARYL_INSTALLER=installer)
        assert res.returncode == 0, (installer, res.stderr)
        assert "ModuleNotFoundError" not in res.stderr, (installer, res.stderr)
        # The real build id, not the empty one an import failure used to leave behind.
        assert "built index-cafe1234.js (build id cafe1234)" in res.stdout, (installer, res.stdout)
        assert command in res.stdout, (installer, res.stdout)


def test_deploy_script_failure_path_names_build_id_without_set_u_abort(tmp_path: Path) -> None:
    """When the served bundle never changes, the script must fail with a message that
    names the asset and build id. It used to expand an undefined $build_id under
    set -u, which aborted before the message."""
    if shutil.which("shellcheck"):
        assert subprocess.run(["shellcheck", str(REPO / "scripts" / "deploy.sh")], capture_output=True).returncode == 0
    root, calls, tools = _deploy_fixture(tmp_path)
    res = _run_deploy(tmp_path, root, tools, AMARYL_URL="http://board.invalid", AMARYL_RESTART_ACP="1")
    assert res.returncode == 1, (res.stdout, res.stderr)
    assert "deploy check failed: index-cafe1234.js (build id cafe1234) not served after restart" in res.stderr, res.stderr
    assert "unbound variable" not in res.stderr
    log = calls.read_text(encoding="utf-8")
    # pip installed into the venv, then ACP (opt-in) and the web unit were restarted.
    assert f"-m pip install -q --force-reinstall -c {root}/constraints/deploy.txt {root}" in log
    assert log.index("pip install") < log.index("systemctl --user restart amaryl-acp.service")
    assert "systemctl --user restart amaryl-web.service" in log
    # Default keeps ACP alive.
    calls.unlink()
    res = _run_deploy(tmp_path, root, tools)
    assert res.returncode == 0 and "restarted amaryl-web.service" in res.stdout, res.stderr
    assert "amaryl-acp.service" not in calls.read_text(encoding="utf-8")


def test_deploy_constraints_pin_the_supported_dependency_ranges() -> None:
    text = (REPO / "constraints" / "deploy.txt").read_text(encoding="utf-8")
    pins: dict[str, str] = {}
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        name, sep, version = line.partition("==")
        assert sep and version and " " not in version, line
        pins[name.lower()] = version
    for dep in ("fastapi", "httpx", "opentelemetry-api", "uvicorn", "webauthn"):
        assert dep in pins, dep
    assert tuple(int(part) for part in pins["opentelemetry-api"].split(".")[:2]) < (1, 46)


def test_deploy_script_backs_up_previous_env_and_web_bundle_and_keeps_two(tmp_path: Path) -> None:
    root, calls, tools = _deploy_fixture(tmp_path)
    venv = tmp_path / "venv"
    (venv / "marker.txt").write_text("old-env", encoding="utf-8")
    dist = root / "amaryl" / "web_dist"
    (dist / "marker.txt").write_text("old-bundle", encoding="utf-8")
    backups = tmp_path / "backups"
    last = None
    for _ in range(3):
        last = _run_deploy(tmp_path, root, tools)
        assert last.returncode == 0, last.stderr
    dirs = sorted(backups.glob("deploy-*"))
    assert len(dirs) == 2, dirs
    newest = dirs[-1]
    assert (newest / "venv" / "marker.txt").read_text(encoding="utf-8") == "old-env"
    assert (newest / "web_dist" / "marker.txt").read_text(encoding="utf-8") == "old-bundle"
    assert "rollback: rm -rf" in last.stdout
    assert str(newest) in last.stdout
    assert f"rollback: rm -rf {venv}" in last.stdout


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
