# Opt-In BYO-Colab Starter Worker Adapter

Amaryl ships a **thin, stateless, opt-in** Google Colab worker adapter (`[workers] adapter = "colab"`) so solo developers can burst coding workers onto a Google Colab runtime using the exact same 3-verb `[workers]` contract (`launch` / `status` / `stop`) as the built-in `local` adapter.

## Design Guardrails (By Construction)

1. **Strictly stateless single-endpoint:** Amaryl does **not** manage Colab VM lifecycles, CU billing, multi-VM pools, leases, stalls, or rescues. Live status is queried directly from your Colab endpoint, and concurrency is bounded solely by `[workers.colab] max_parallel`.
2. **Authenticated-only (fail-closed):** Every request requires a Bearer token loaded from `token_file` (`0600`) or an environment variable (`token_env`, default `AMARYL_COLAB_TOKEN`). Unauthenticated endpoints and bundled tunnel credentials are refused.
3. **Opt-in only:** `amaryl init` defaults to `adapter = "local"` (zero cloud dependency). Enable `adapter = "colab"` only when you explicitly configure an authenticated Colab endpoint.
4. **Shared conformance contract:** `ColabWorkerAdapter` is verified against the exact same `run_worker_adapter_conformance` kit as `local` and external `command` adapters.
5. **Opaque session provenance:** When an adapter reports provenance for a natively captured session, it carries only an opaque **Agent-Session-Ref**: the `sha256` hex digest of the native conversation id or session id. The raw id is never emitted, and no conversation content (prompts, transcripts, tool output) is ever included. The ref is for correlation only; it cannot be reversed to recover the session.

## Supported Colab Tiers & Terms of Service Notice

> **Important:** Google Colab's Terms of Service restrict unattended remote-control, persistent daemons, and SSH-style tunneling on **free-tier** runtimes. Use a **paid Colab Pro / Pro+ or Compute Engine-backed runtime** (or an official Colab Enterprise / GCP Workbench runtime) and verify your current Colab tier's terms before enabling remote worker execution.

## Setup

1. Open [deploy/colab/amaryl_worker.ipynb](../deploy/colab/amaryl_worker.ipynb) in your Colab runtime and start the authenticated HTTP worker shim (generate a strong random token and expose it over your own authenticated tunnel, e.g., Tailscale or Cloudflare Tunnel).
2. Store the token in `~/.config/amaryl/colab-token` (`chmod 600`) or export `AMARYL_COLAB_TOKEN`.
3. Configure `~/.config/amaryl/config.toml`:

```toml
[workers]
adapter = "colab"

[workers.colab]
endpoint_url = "https://your-colab-tunnel.example.com"
token_file = "~/.config/amaryl/colab-token"
# or: token_env = "AMARYL_COLAB_TOKEN"
max_parallel = 2
```

## Endpoint HTTP Contract

Your Colab endpoint serves three authenticated JSON routes (`Authorization: Bearer <token>`):

- `POST /workers/launch` — body `{bead_id, repo, prompt, verify?}` → `{ok, session_id, worktree, remote: true, error?}`
- `GET /workers/status` — returns `[{session_id, bead_id, state: "running"|"done"|"failed"|"stalled", pr_url?}]`
- `POST /workers/stop` — body `{session_id}` → `{ok, error?}`
