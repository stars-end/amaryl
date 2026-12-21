#!/usr/bin/env bash
# Build the web app, install Amaryl (a wheel with the bundled UI), restart
# amaryl-web, and check that the new bundle is being served.
#
# amaryl/web_dist is generated and not committed, so the build below is mandatory:
# the packaging backend refuses to build a wheel without it.
#
# Install target (AMARYL_INSTALLER):
#   pip    (default)  pip install --force-reinstall -c constraints/deploy.txt into
#                     $AMARYL_VENV. The pinned constraints install or verify the
#                     same dependency set on every redeploy. Regenerate them after
#                     changing pyproject.toml dependencies with:
#                       uv pip compile pyproject.toml -o constraints/deploy.txt
#   uv-tool (opt-in)  `uv tool install --force --reinstall --no-cache
#                     --constraints constraints/deploy.txt .` from this checkout.
#                     Installs into uv's own tool venv instead, so only use it
#                     when the service runs the `amaryl-web` that uv tool put on
#                     PATH. Requires uv; the script stops if it is missing.
#
# Rollback: before building or installing, the previous install environment and
# web bundle are copied to a timestamped directory under AMARYL_BACKUP_DIR
# (default: ~/.local/share/amaryl/backups; newest 2 kept) and a copy-pasteable
# rollback command is printed.
#
# By default, this script ONLY restarts amaryl-web.service so that a standalone
# amaryl-acp.service keeps active Antigravity turns and scheduled tasks alive.
# Set AMARYL_RESTART_ACP=1 only when you explicitly intend to restart ACP too.
#
# Env (all optional):
#   AMARYL_VENV         service virtualenv            (default: ~/.local/share/amaryl/venv)
#   AMARYL_BACKUP_DIR   rollback backup root          (default: ~/.local/share/amaryl/backups)
#   AMARYL_UNIT         web systemd --user unit       (default: amaryl-web.service)
#   AMARYL_ACP_UNIT     ACP systemd --user unit       (default: amaryl-acp.service)
#   AMARYL_RESTART_ACP  set to 1 to also restart ACP  (default: 0)
#   AMARYL_URL          served URL to check after restart (must be reachable as an allowed caller)
#   AMARYL_INSTALLER    pip (default) or uv-tool; see "Install target" above
#   AMARYL_DRY_RUN=1    print the commands instead of running them (no build, install or restart)
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
venv="${AMARYL_VENV:-$HOME/.local/share/amaryl/venv}"
backup_root="${AMARYL_BACKUP_DIR:-$HOME/.local/share/amaryl/backups}"
unit="${AMARYL_UNIT:-amaryl-web.service}"
acp_unit="${AMARYL_ACP_UNIT:-amaryl-acp.service}"
restart_acp="${AMARYL_RESTART_ACP:-0}"
dry_run="${AMARYL_DRY_RUN:-0}"
installer="${AMARYL_INSTALLER:-pip}"
constraints="$root/constraints/deploy.txt"
keep_backups=2

run() {
  if [[ "$dry_run" == "1" ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

# Resolve the install target before building or backing anything up.
case "$installer" in
  pip)
    env_src="$venv"
    env_label="venv"
    ;;
  uv-tool)
    command -v uv >/dev/null 2>&1 || {
      echo "error: AMARYL_INSTALLER=uv-tool needs uv on PATH" >&2
      exit 1
    }
    tool_root="${UV_TOOL_DIR:-}"
    if [[ -z "$tool_root" ]]; then
      tool_root="$(uv tool dir 2>/dev/null || true)"
    fi
    if [[ -z "$tool_root" ]]; then
      tool_root="$HOME/.local/share/uv/tools"
    fi
    env_src="$tool_root/amaryl"
    env_label="uv-tool"
    ;;
  *)
    echo "error: unknown AMARYL_INSTALLER '$installer' (use pip or uv-tool)" >&2
    exit 2
    ;;
esac
if [[ ! -f "$constraints" ]]; then
  echo "error: missing deploy constraints: $constraints" >&2
  echo "regenerate with: uv pip compile pyproject.toml -o constraints/deploy.txt" >&2
  exit 1
fi

backup_dir=""
backup_had_env=0
backup_had_web=0

print_rollback() {
  local command=""
  if (( backup_had_env )); then
    command="rm -rf $(printf '%q' "$env_src") && cp -a $(printf '%q' "$backup_dir/$env_label") $(printf '%q' "$env_src")"
  fi
  if (( backup_had_web )); then
    if [[ -n "$command" ]]; then command+=" && "; fi
    command+="rm -rf $(printf '%q' "$root/amaryl/web_dist") && cp -a $(printf '%q' "$backup_dir/web_dist") $(printf '%q' "$root/amaryl/web_dist")"
  fi
  if [[ -n "$command" ]]; then command+=" && "; fi
  command+="systemctl --user restart $(printf '%q' "$unit")"
  echo "rollback: $command"
}

prune_backups() {
  local backups=() excess old
  shopt -s nullglob
  backups=("$backup_root"/deploy-*)
  shopt -u nullglob
  excess=$(( ${#backups[@]} - keep_backups ))
  if (( excess > 0 )); then
    for old in "${backups[@]:0:excess}"; do
      run rm -rf "$old"
    done
  fi
}

backup_previous() {
  local has_env=0 has_web=0 stamp dir n
  if [[ -d "$env_src" ]]; then has_env=1; fi
  if [[ -d "$root/amaryl/web_dist" ]]; then has_web=1; fi
  if (( has_env == 0 && has_web == 0 )); then
    echo "no previous install or web bundle to back up"
    return 0
  fi
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  dir="$backup_root/deploy-$stamp"
  n=1
  while [[ -e "$dir" ]]; do
    printf -v dir '%s/deploy-%s-%03d' "$backup_root" "$stamp" "$n"
    n=$((n + 1))
  done
  run mkdir -p "$dir"
  if (( has_env )); then
    run cp -a "$env_src" "$dir/$env_label"
  fi
  if (( has_web )); then
    run cp -a "$root/amaryl/web_dist" "$dir/web_dist"
  fi
  backup_dir="$dir"
  backup_had_env="$has_env"
  backup_had_web="$has_web"
  echo "backup: $dir"
  print_rollback
  if [[ "$dry_run" != "1" ]]; then
    prune_backups
  fi
}

backup_previous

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
    run "$venv/bin/python" -m pip install -q --force-reinstall -c "$constraints" "$root"
    ;;
  uv-tool)
    # --no-cache so a previously built copy of the same version is never reused.
    (cd "$root" && run uv tool install --force --reinstall --no-cache --constraints "$constraints" .)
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
