"""Setuptools build hook: refuse to package amaryl without its built web bundle.

``amaryl/web_dist`` is a generated Vite bundle that is intentionally not
committed. Wheels and sdists must ship it so end users install with zero Node.
This hook fails the build loudly when the bundle is missing or unusable, so no
UI-less distribution ever gets published.

It also keeps a wheel to the CURRENT bundle. setuptools copies package data into
``build/lib`` and never removes what has since disappeared from the source, so a
checkout that keeps its ``build/`` directory (a deploy host) would pack every
earlier bundle's hashed assets into each new wheel: thousands of stale files,
served and shipped, long after the web build replaced them. The staged bundle is
removed before the build, and the finished wheel is checked to hold exactly the
bundle the checkout has now, so a stale file can never ship silently again.

The bundle check runs first and imports nothing beyond the standard library and
``amaryl.web.bundle``, so the refusal never depends on setuptools being present.
Everything else is setuptools' PEP 517 backend, unchanged.
"""

from __future__ import annotations

import importlib
import shutil
import sys
import zipfile
from pathlib import Path

# The checkout this backend lives in (works from a source tree and from an unpacked sdist).
ROOT = Path(__file__).resolve().parent.parent
WEB_DIST = ROOT / "amaryl" / "web_dist"
# Where setuptools stages package data before packing it into a wheel. Relative to the
# build root, which is the checkout for `pip install .` / `uv tool install .`.
BUILD_LIB_WEB_DIST = Path("build") / "lib" / "amaryl" / "web_dist"
# The same tree as it is named inside a wheel and inside build/lib.
WEB_DIST_IN_PKG = Path("amaryl") / "web_dist"

# Re-exported unchanged from setuptools.build_meta (resolved lazily).
_PASSTHROUGH = [f"get_requires_for_build_{k}" for k in ("wheel", "sdist", "editable")] + [
    "prepare_metadata_for_build_wheel",
    "build_editable",
]
__all__ = [*_PASSTHROUGH, "build_wheel", "build_sdist"]


def _require_bundle(distribution: str) -> None:
    sys.path.insert(0, str(ROOT))
    from amaryl.web.bundle import BUILD_HINT, bundle_problems

    problems = bundle_problems(WEB_DIST)
    if problems:
        raise SystemExit(
            f"error: refusing to build the {distribution}: no usable web bundle at {WEB_DIST} "
            f"({'; '.join(problems)}). Build it first: {BUILD_HINT}"
        )


def _setuptools():
    return importlib.import_module("setuptools.build_meta")


def _drop_stale_staged_bundle() -> None:
    """Forget bundles staged by earlier wheel builds, so this wheel packs only the current one.

    setuptools' ``build_py`` copies into ``build/lib`` and never prunes it, and nothing
    cleans ``build/`` between builds, so whatever an earlier deploy staged is still there.
    Only the bundle is removed: the rest of ``build/lib`` is plain modules that setuptools
    rewrites in place, and leaving them keeps a failed build from emptying the tree."""
    staged = ROOT / BUILD_LIB_WEB_DIST
    if staged.is_dir():
        shutil.rmtree(staged)


def _check_wheel_bundle(wheel_directory: str, filename: str) -> None:
    """Fail unless the wheel's web_dist is exactly the bundle in the checkout right now.

    _drop_stale_staged_bundle() clears the directory setuptools stages into by default,
    but a build can redirect that (``--build-option``), so the finished wheel is what
    must be right. A wheel holding more than the current bundle ships and serves old
    bundles; one holding less is missing files the UI needs."""
    with zipfile.ZipFile(Path(wheel_directory) / filename) as zf:
        packed = {name for name in zf.namelist() if name.startswith(f"{WEB_DIST_IN_PKG}/") and not name.endswith("/")}
    prefix = f"{WEB_DIST_IN_PKG}/"
    current = {prefix + p.relative_to(WEB_DIST).as_posix() for p in WEB_DIST.rglob("*") if p.is_file()}
    if packed == current:
        return
    stale, missing = sorted(packed - current), sorted(current - packed)
    details = []
    if stale:
        details.append(f"{len(stale)} file(s) from an earlier build's bundle, e.g. {stale[0]}")
    if missing:
        details.append(f"{len(missing)} file(s) of the current bundle missing, e.g. {missing[0]}")
    raise SystemExit(
        f"error: refusing to ship the wheel {filename}: its web bundle is not the current one "
        f"({'; '.join(details)}). Remove the checkout's build/ directory and build again."
    )


def build_wheel(wheel_directory, config_settings=None, metadata_directory=None):  # type: ignore[no-untyped-def]
    _require_bundle("wheel")
    _drop_stale_staged_bundle()
    filename = _setuptools().build_wheel(wheel_directory, config_settings, metadata_directory)
    _check_wheel_bundle(wheel_directory, filename)
    return filename


def build_sdist(sdist_directory, config_settings=None):  # type: ignore[no-untyped-def]
    _require_bundle("sdist")
    return _setuptools().build_sdist(sdist_directory, config_settings)


def __getattr__(name: str):
    # Lazy passthrough so the module imports without setuptools (the bundle check
    # must be able to refuse first); setuptools is a declared build requirement.
    if name in _PASSTHROUGH:
        return getattr(_setuptools(), name)
    raise AttributeError(name)
