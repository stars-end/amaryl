#!/usr/bin/env bash
# Install Amaryl CLI + Web PWA cleanly via uv, pipx, or an isolated venv.
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/stars-end/amaryl/main/scripts/install.sh | bash
#   ./scripts/install.sh [--from SPEC] [--dry-run]
set -euo pipefail

SPEC="${AMARYL_INSTALL_SPEC:-amaryl}"
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from)
      shift
      [[ $# -gt 0 ]] || { echo "error: --from requires an argument" >&2; exit 2; }
      SPEC="$1"
      ;;
    --dry-run)
      DRY_RUN=1
      ;;
    -h|--help)
      cat <<'EOF'
Install Amaryl CLI (`amaryl`, `amaryl-web`) cleanly.

Options:
  --from SPEC   Package spec, wheel, or local directory (default: amaryl)
  --dry-run     Print the installation commands without executing them
  -h, --help    Show this help message
EOF
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      exit 2
      ;;
  esac
  shift
done

run_cmd() {
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '[dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

if command -v uv >/dev/null 2>&1; then
  echo "Installing Amaryl with uv tool..."
  run_cmd uv tool install --force "$SPEC"
elif command -v pipx >/dev/null 2>&1; then
  echo "Installing Amaryl with pipx..."
  run_cmd pipx install --force "$SPEC"
else
  PYTHON_BIN="${PYTHON_BIN:-python3}"
  command -v "$PYTHON_BIN" >/dev/null 2>&1 || {
    echo "error: python3 >= 3.11 is required (or install uv: https://docs.astral.sh/uv/)" >&2
    exit 1
  }
  VENV_DIR="${AMARYL_VENV:-$HOME/.local/share/amaryl/venv}"
  BIN_DIR="${AMARYL_BIN_DIR:-$HOME/.local/bin}"
  echo "Installing Amaryl into isolated venv ($VENV_DIR)..."
  run_cmd "$PYTHON_BIN" -m venv "$VENV_DIR"
  run_cmd "$VENV_DIR/bin/python" -m pip install --upgrade pip
  run_cmd "$VENV_DIR/bin/python" -m pip install --upgrade "$SPEC"
  run_cmd mkdir -p "$BIN_DIR"
  run_cmd ln -sf "$VENV_DIR/bin/amaryl" "$BIN_DIR/amaryl"
  run_cmd ln -sf "$VENV_DIR/bin/amaryl-web" "$BIN_DIR/amaryl-web"
  echo "Ensure $BIN_DIR is on your PATH."
fi

cat <<'EOF'

Amaryl installed! Next steps:
  1. Preview with zero setup:  amaryl --demo --open
  2. Configure & launch:       amaryl up
  3. Pair iOS/Android PWA:     amaryl pair
EOF
