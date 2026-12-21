# Contributing to Amaryl

Thanks for helping improve Amaryl! Amaryl is designed as a clean, standalone open-source board and session desk for **stock Beads (`bd >= 1.3.4`)**, **OpenCode**, and **Antigravity (`agy`)**.

## Design Principles

1. **Zero-config stock Beads first:** Every core view must work out of the box against a fresh `bd init` repository with zero custom plugins, zero private hosts, and zero required proxy gateways.
2. **Private org customization belongs in config, never code:** Repo names, team rosters, owner names, hostnames, and optional gateway adapters live strictly in `~/.config/amaryl/config.toml` (or environment variables).
3. **One writer for founder decisions:** Answers resolve through one locked write path so concurrent clicks or scripts never double-post.
4. **Optional adapters stay opt-in:** Features like Magpie quota pacing, external eval ledgers, or cloud compute cards remain cleanly hidden unless configured.

## Development Setup

### Prerequisites
- Python **3.11+**
- Node.js **>= 22.12** and `npm` (for the web PWA frontend under `web/`; the locked Mermaid release needs 22.12+)
- Beads CLI (`bd >= 1.3.4`) on `PATH` for integration tests

### Backend (Python)

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -e ".[dev]"
pytest
```

### Frontend (Web PWA)

```bash
cd web
npm ci
npm test
npm run build
```

`npm run build` (or `python scripts/build_web.py` from the repo root, which also runs `npm ci` when `web/node_modules` is missing or was installed from a different `package-lock.json`) outputs the bundled static assets to `amaryl/web_dist/`. **That directory is generated and gitignored: never commit it.** Wheels and sdists build it in CI and `scripts/deploy.sh`; the packaging backend refuses to build a distribution without it, and a source checkout without it serves a page saying how to build the UI. `npm run smoke` and `npm run e2e` build it on demand when it is missing.

Deploy installs pin their dependency set with `constraints/deploy.txt`. After changing dependency ranges in `pyproject.toml`, regenerate it with `uv pip compile pyproject.toml -o constraints/deploy.txt`.

## Mandatory Privacy & Public-Tree Audit

Before opening a pull request, run the public-tree audit script:

```bash
python3 scripts/audit_public_tree.py
```

This checks for:
- Real/personal email addresses (outside `@example.com` / `@example.org` / noreply addresses)
- Hardcoded local user home paths (`/Users/...`, `/home/...`)
- Private IP addresses, tokens, or secrets
- Blocked org-specific or private identifiers (extendable via `AUDIT_BLOCKLIST`)

Keep commit author and committer metadata free of private emails if you are contributing under a pseudonymous or project-contributor identity.

## Pull Request Checklist

- [ ] `pytest` passes cleanly
- [ ] `cd web && npm test && npm run build` passes cleanly (if touching `web/`)
- [ ] No `amaryl/web_dist/` files in the diff (generated; wheels build it)
- [ ] `python3 scripts/audit_public_tree.py` exits `0`
- [ ] New optional features default to off/hidden when unconfigured
- [ ] No private hostnames, personal names, or org-specific repo names hardcoded in source or tests
