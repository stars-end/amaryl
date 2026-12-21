# Amaryl Edge (Cloudflare Worker — Web Push & Mobile Relay)

Optional Cloudflare Worker providing:
- **PWA Web Push delivery** (VAPID signing + Durable Object subscription registry via `FounderBoardDO`)
- **Edge fleet vitals & alert relay** (`FleetBrainDO`)
- **Cloudflare Access JWT + bearer-token fail-closed authentication**

## Quick Deploy

1. Copy `wrangler.jsonc.example` to `wrangler.jsonc` (do **not** commit your filled `wrangler.jsonc` to a public repo).
2. Set your `account_id`, custom domain route, and `ACCESS_TEAM_DOMAIN` / `ACCESS_ALLOWED_EMAILS` / `VAPID_SUBJECT`.
3. Configure secrets with Wrangler:
   ```bash
   wrangler secret put AMARYL_EDGE_TOKEN
   wrangler secret put VAPID_PUBLIC_KEY
   wrangler secret put VAPID_PRIVATE_KEY
   ```
4. Build and deploy:
   ```bash
   npm ci
   npm run typecheck
   npm test
   npm run deploy
   ```
5. Point your local `~/.config/amaryl/config.toml` `[push]` section at your deployed worker URL and token file.

> **Important:** Keep Durable Object class names `FounderBoardDO` and `FleetBrainDO` intact so existing SQLite Durable Object storage migrates cleanly across upgrades.
