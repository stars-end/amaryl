# Security Policy

## Threat Model & Built-In Defenses

Amaryl is a **local-first founder board and session desk** that reads and writes your local Beads database and connects to local OpenCode / Antigravity sessions.

Key security invariants enforced by design:

1. **Loopback & Unix-socket default:** `amaryl-web` binds to `127.0.0.1` (or a local Unix domain socket) by default. Remote access should be terminated behind an authenticated reverse proxy or private mesh (for example, Tailscale Serve or Cloudflare Access) plus Amaryl's built-in **WebAuthn passkey** authentication (`[web] auth_mode = "passkey"`).
2. **Board write-token isolation (`board-token`):** When `[board] credential_file` (default `~/.config/amaryl/board-token`) is configured, the interactive board passes its contents *only* on explicit human write actions (`BDX_BOARD_TOKEN`). Read-only queries, JSON CLI commands, and detached delivery hooks never receive the token, and Amaryl never logs or renders its contents.
3. **No raw secrets in config or repo:** API keys and provider credentials live inside OpenCode, Antigravity, or your OS secret store — never inside Amaryl's `config.toml` or Beads comments.
4. **Fail-closed public-tree audit:** CI runs `scripts/audit_public_tree.py` on every push and pull request to catch leaked tokens, private paths, or personal email addresses.

## Supported Versions

Security fixes are applied to the latest `main` branch and published in the next minor/patch release.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via **GitHub Security Advisories** on the `stars-end/amaryl` repository ("Security" tab -> "Report a vulnerability"). Include:
- Affected component (TUI, `amaryl-web` API, WebAuthn auth, `board-token` handling, or CLI)
- Reproduction steps or proof of concept
- Impact assessment

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.
