#!/usr/bin/env bash
# Build the web app, install Amaryl (a wheel with the bundled UI), restart
# amaryl-web, and check that the new bundle is being served.
#
# amaryl/web_dist is generated and not committed, so the build below is mandatory:
# the packaging backend refuses to build a wheel without it.
#
# Install target (AMARYL_INSTALLER):
#   pip    (default)  pip install --force-reinstall --no-deps into $AMARYL_VENV.
#                     This is the long-standing behaviour: the venv the service
#                     unit's ExecStart points at gets the new build in place.
#   uv-tool (opt-in)  `uv tool install --force --reinstall --no-cache .` from this
#                     checkout. Installs into uv's own tool venv instead, so only
#                     use it when the service runs the `amaryl-web` that uv tool
#                 put on PATH. Requires uv; the script stops if it is missing.
#
# By default, this script ONLY restarts amaryl-web.service so that a standalone
# amaryl-acp.service keeps active Antigravity turns and scheduled tasks alive.
# Set AMARYL_RESTART_ACP=1 only when you explicitly intend to restart ACP too.
#
# Env (all optional):
#   AMARYL_VENV         service virtualenv            (default: ~/.local/share/amaryl/venv)
#   AMARYL_UNIT         web systemd --user unit       (default: amaryl-web.service)
#   AMARYL_ACP_UNIT     ACP systemd --user unit       (default: amaryl-acp.service)
#   AMARYL_RESTART_ACP  set to 1 to also restart ACP  (default: 0)
#   AMARYL_URL          served URL to check after restart (must be reachable as an allowed caller)
#   AMARYL_INSTALLER    pip (default) or uv-tool; see "Install target" above
#   AMARYL_DRY_RUN=1    print the commands instead of running them (no build, install or restart)
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
venv="${AMARYL_VENV:-$HOME/.local/share/amaryl/venv}"
unit="${AMARYL_UNIT:-amaryl-web.service}"
acp_unit="${AMARYL_ACP_UNIT:-amaryl-acp.service}"
restart_acp="${AMARYL_RESTART_ACP:-0}"
dry_run="${AMARYL_DRY_RUN:-0}"
installer="${AMARYL_INSTALLER:-pip}"

run() {
  if [[ "$dry_run" == "1" ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

# One shared build entry point (npm ci when node_modules is missing or was installed
# from a different package-lock.json, then the Vite build with the sw.js cache stamp).
# Prints the build id it produced.
(cd "$root" && run python3 scripts/build_web.py)
# Build id stamped into index.html and sw.js by web/vite.config.ts; what the
# service should end up serving. Same reader the server uses. The checkout is put
# on sys.path explicitly: this script is run by absolute path from any directory,
# so the caller's cwd must never decide whether amaryl.web.bundle is importable.
read_build_id() {
  PYTHONPATH="$root${PYTHONPATH:+:$PYTHONPATH}" python3 -c 'import sys; from pathlib import Path; from amaryl.web.bundle import BUILD_META_RE; print(BUILD_META_RE.search(Path(sys.argv[1]).read_text()).group(1))' "$root/amaryl/web_dist/index.html"
}
asset=""
for f in "$root"/amaryl/web_dist/assets/index-*.js; do
  [[ -f "$f" ]] && asset="$(basename "$f")" && break
done
build_id=""
if [[ -n "$asset" ]]; then
  build_id="$(read_build_id)"
fi
if [[ "$dry_run" == "1" && -z "$asset" ]]; then
  echo "[dry-run] would report the built index-*.js asset and its build id, then install and restart $unit"
  exit 0
fi
echo "built $asset (build id $build_id)"

# The wheel is built on the fly from this checkout (the packaging backend bundles
# web_dist).
case "$installer" in
  pip)
    run "$venv/bin/python" -m pip install -q --no-deps --force-reinstall "$root"
    ;;
  uv-tool)
    # --no-cache so a previously built copy of the same version is never reused.
    command -v uv >/dev/null 2>&1 || {
      echo "error: AMARYL_INSTALLER=uv-tool needs uv on PATH" >&2
      exit 1
    }
    (cd "$root" && run uv tool install --force --reinstall --no-cache .)
    ;;
  *)
    echo "error: unknown AMARYL_INSTALLER '$installer' (use pip or uv-tool)" >&2
    exit 2
    ;;
esac
if [[ "$dry_run" == "1" ]]; then
  exit 0
fi
if [[ "$restart_acp" == "1" ]]; then
  systemctl --user restart "$acp_unit"
fi
systemctl --user restart "$unit"

if [[ -z "${AMARYL_URL:-}" ]]; then
  echo "restarted $unit (set AMARYL_URL to verify the served bundle)"
  exit 0
fi
for _ in $(seq 1 30); do
  body="$(curl -fsS "$AMARYL_URL/" 2>/dev/null || true)"
  if grep -q -- "$asset" <<<"$body"; then
    echo "serving $asset"
    exit 0
  fi
  sleep 1
done
echo "deploy check failed: $asset (build id ${build_id:-unknown}) not served after restart" >&2
systemctl --user status "$unit" --no-pager | tail -5 >&2
exit 1
