import type { FleetBrainDO } from "./fleet-brain-do.js";
import type { FounderBoardDO } from "./founder-board-do.js";

export const DEFAULT_FLEET_HEARTBEAT_INTERVAL_MS = 60_000;
export const DEFAULT_FLEET_STALE_MS = 180_000; // 3 minutes = 3 missed 60s ticks
export const DEFAULT_FLEET_HYSTERESIS_TICKS = 3;
export const DEFAULT_DEAD_LETTER_MAX_ATTEMPTS = 5;

export interface AuthPrincipal {
  method: "cloudflare-access" | "edge-bearer";
  subject: string;
  email?: string;
}

export interface PushSubscriptionRecord {
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string | null;
  principal: string;
  created_at: string;
  updated_at: string;
}

export interface PublicPushSubscription {
  endpoint: string;
  user_agent: string | null;
  principal: string;
  created_at: string;
  updated_at: string;
}

export interface FleetAlertRecord {
  id: string;
  dedupe_key: string;
  host: string;
  alert_key: string;
  severity: "warning" | "critical";
  summary: string;
  details: Record<string, unknown>;
  status: "open" | "resolved";
  push_status: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

export interface FleetDeadLetterRecord {
  id: string;
  channel: "web_push" | "alert_webhook" | "beads_inbox";
  dedupe_key: string;
  payload: Record<string, unknown>;
  status: "pending" | "delivered" | "dead_letter";
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  next_attempt_at: string | null;
  dead_lettered_at: string | null;
}

export interface Env {
  ASSETS?: Fetcher;
  AMARYL_RUNTIME: Fetcher;
  FOUNDER_BOARD: DurableObjectNamespace<FounderBoardDO>;
  FLEET_BRAIN: DurableObjectNamespace<FleetBrainDO>;

  // Secrets (provisioned strictly via `wrangler secret put` or gitignored `.dev.vars`)
  EDGE_BEARER_TOKEN?: string;
  COS_EDGE_TOKEN?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ACCESS_ALLOWED_EMAILS?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  ALERT_WEBHOOK_URL?: string;

  // Non-secret config vars
  FLEET_STALE_MS?: string;
  FLEET_HYSTERESIS_TICKS?: string;
}
