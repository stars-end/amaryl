import {
  AuthError,
  authenticateRequest,
  extractAccessJwt,
  type AuthOptions,
} from "./auth.js";
import { FleetBrainDO } from "./fleet-brain-do.js";
import { FounderBoardDO } from "./founder-board-do.js";
import type { AuthPrincipal, Env } from "./types.js";

// Named exports required by Cloudflare Workers Durable Objects bindings.
export { FleetBrainDO, FounderBoardDO };

const BOARD_DO_SINGLETON = "global";
const FLEET_DO_SINGLETON = "global";

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function isProtectedPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

function isBoardDoRoute(pathname: string): boolean {
  return (
    pathname === "/api/push/subscribe" ||
    pathname === "/api/push/subscriptions" ||
    pathname === "/api/push/vapid-key"
  );
}

function isFleetDoRoute(pathname: string): boolean {
  return (
    pathname === "/api/fleet" ||
    pathname.startsWith("/api/fleet/") ||
    pathname === "/api/push/send"
  );
}

function buildForwardedRequest(
  request: Request,
  principal: AuthPrincipal,
  extraHeaders?: Record<string, string>,
): Request {
  const headers = new Headers(request.headers);
  headers.set("X-Amaryl-Principal", principal.subject);
  headers.set("X-Amaryl-Auth-Method", principal.method);
  if (principal.email) {
    headers.set("X-Amaryl-Email", principal.email);
  }
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers.set(key, value);
    }
  }
  return new Request(request, { headers });
}

async function probeService(
  label: string,
  fn: () => Promise<Response>,
): Promise<{ ok: boolean; status: number; service?: string; error?: string }> {
  try {
    const res = await fn();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = (await res.json()) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
    return {
      ok: res.ok && parsed?.ok !== false,
      status: res.status,
      service: typeof parsed?.service === "string" ? parsed.service : label,
    };
  } catch (err) {
    return {
      ok: false,
      status: 503,
      service: label,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function handleEdgeRequest(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
  authOptions?: AuthOptions,
): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  // Unauthenticated composite liveness/readiness check: verifies `AMARYL_RUNTIME`,
  // `FounderBoardDO`, and `FleetBrainDO` without leaking secrets or subscriber data.
  if (method === "GET" && url.pathname === "/healthz") {
    const boardStub = env.FOUNDER_BOARD.getByName(BOARD_DO_SINGLETON);
    const fleetStub = env.FLEET_BRAIN.getByName(FLEET_DO_SINGLETON);
    const [runtimeHealth, boardHealth, fleetHealth] = await Promise.all([
      probeService("amaryl-runtime", () =>
        env.AMARYL_RUNTIME.fetch("http://amaryl-runtime.internal/healthz", {
          method: "GET",
        }),
      ),
      probeService("founder-board-do", () =>
        boardStub.fetch("http://founder-board.internal/internal/healthz", {
          method: "GET",
        }),
      ),
      probeService("fleet-brain-do", () =>
        fleetStub.fetch("http://fleet-brain.internal/internal/healthz", {
          method: "GET",
        }),
      ),
    ]);
    const ok = runtimeHealth.ok && boardHealth.ok && fleetHealth.ok;
    return jsonResponse(
      {
        ok,
        service: "amaryl-edge",
        checks: {
          amaryl_runtime: runtimeHealth,
          founder_board: boardHealth,
          fleet_brain: fleetHealth,
        },
      },
      ok ? 200 : 503,
    );
  }

  // Non-API routes fall through to Cloudflare Workers Static Assets SPA (GET/HEAD only).
  if (!isProtectedPath(url.pathname)) {
    if (env.ASSETS && (method === "GET" || method === "HEAD")) {
      return env.ASSETS.fetch(request);
    }
    return jsonResponse(
      { error: "not_found", message: `Unknown route: ${url.pathname}` },
      404,
    );
  }

  if (method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  // Mandatory fail-closed auth on ALL `/api/*` routes.
  // Never relies on `ctx.access` (undefined on Workers with `[assets]`).
  let principal: AuthPrincipal;
  try {
    principal = await authenticateRequest(request, env, authOptions);
  } catch (err) {
    if (err instanceof AuthError) {
      return jsonResponse(
        { error: err.code, message: err.message },
        err.status,
      );
    }
    return jsonResponse(
      { error: "unauthorized", message: "Authentication failed" },
      401,
    );
  }

  // Forward `/api/cos/*` via Cloudflare Service Binding to `amaryl-runtime`.
  if (url.pathname === "/api/cos" || url.pathname.startsWith("/api/cos/")) {
    const extraHeaders: Record<string, string> = {};
    // When authenticated via edge bearer token (no Access JWT), attach COS_EDGE_TOKEN
    // if configured so `amaryl-runtime` authorizes the Service Binding hop cleanly.
    const hasAccessJwt = Boolean(extractAccessJwt(request));
    if (!hasAccessJwt && env.COS_EDGE_TOKEN?.trim()) {
      extraHeaders.Authorization = `Bearer ${env.COS_EDGE_TOKEN.trim()}`;
    }
    const forwarded = buildForwardedRequest(request, principal, extraHeaders);
    return env.AMARYL_RUNTIME.fetch(forwarded);
  }

  // FleetBrainDO host vitals ingest, critical outage dead-man switch, alerts, and Web Push send.
  if (isFleetDoRoute(url.pathname)) {
    const stub = env.FLEET_BRAIN.getByName(FLEET_DO_SINGLETON);
    const forwarded = buildForwardedRequest(request, principal);
    return stub.fetch(forwarded);
  }

  // Route push subscription CRUD & VAPID key lookup to FounderBoardDO (`push_subscriptions`).
  if (isBoardDoRoute(url.pathname)) {
    const stub = env.FOUNDER_BOARD.getByName(BOARD_DO_SINGLETON);
    const forwarded = buildForwardedRequest(request, principal);
    return stub.fetch(forwarded);
  }

  return jsonResponse(
    { error: "not_found", message: `Unknown API route: ${url.pathname}` },
    404,
  );
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    return handleEdgeRequest(request, env, ctx);
  },

  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    const fleetStub = env.FLEET_BRAIN.getByName(FLEET_DO_SINGLETON);
    ctx.waitUntil(
      fleetStub.fetch("http://fleet-brain.internal/api/fleet/tick", {
        method: "POST",
      }),
    );
  },
} satisfies ExportedHandler<Env>;
