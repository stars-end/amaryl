import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
} from "jose";
import { describe, expect, it, vi } from "vitest";
import { AuthError, authenticateRequest } from "../src/auth.js";
import { FleetBrainDO } from "../src/fleet-brain-do.js";
import { FounderBoardDO } from "../src/founder-board-do.js";
import worker, { handleEdgeRequest } from "../src/index.js";
import type { Env } from "../src/types.js";
import { base64UrlEncode } from "../src/web-push.js";
import { createMockDurableObjectState } from "./helpers/mock-do.js";

function makeEdgeHarness(options?: {
  envOverrides?: Partial<Env>;
  runtimeStatus?: number;
  nowFn?: () => number;
  fleetFetchImpl?: typeof fetch;
}) {
  const runtimeCalls: Array<{
    url: string;
    method: string;
    principal: string | null;
    auth: string | null;
  }> = [];

  const mockRuntime = {
    fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      runtimeCalls.push({
        url: url.pathname + url.search,
        method: req.method,
        principal: req.headers.get("X-Amaryl-Principal"),
        auth: req.headers.get("Authorization"),
      });
      if (url.pathname === "/healthz") {
        const status = options?.runtimeStatus ?? 200;
        return new Response(
          JSON.stringify({ ok: status === 200, service: "amaryl-runtime" }),
          { status, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          forwarded: true,
          path: url.pathname,
          principal: req.headers.get("X-Amaryl-Principal"),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }),
  } as unknown as Fetcher;

  const mockAssets = {
    fetch: vi.fn(async (req: Request) => {
      const url = new URL(req.url);
      return new Response(`<html>SPA:${url.pathname}</html>`, {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    }),
  } as unknown as Fetcher;

  const doState = createMockDurableObjectState();
  const fleetDoState = createMockDurableObjectState();
  const baseEnv: Env = {
    ASSETS: mockAssets,
    AMARYL_RUNTIME: mockRuntime,
    FOUNDER_BOARD: {} as Env["FOUNDER_BOARD"],
    FLEET_BRAIN: {} as Env["FLEET_BRAIN"],
    EDGE_BEARER_TOKEN: "staging-edge-bearer-secret",
    ...options?.envOverrides,
  };

  const boardDo = new FounderBoardDO(doState, baseEnv, options?.nowFn);
  const fleetDo = new FleetBrainDO(
    fleetDoState,
    baseEnv,
    options?.nowFn,
    options?.fleetFetchImpl,
  );
  baseEnv.FOUNDER_BOARD = {
    getByName: () => ({
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        boardDo.fetch(new Request(input, init)),
    }),
  } as unknown as Env["FOUNDER_BOARD"];
  baseEnv.FLEET_BRAIN = {
    getByName: () => ({
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        fleetDo.fetch(new Request(input, init)),
    }),
  } as unknown as Env["FLEET_BRAIN"];

  const ctx = { props: {}, exports: {}, waitUntil() {} } as unknown as ExecutionContext;
  return { env: baseEnv, ctx, boardDo, fleetDo, runtimeCalls, mockAssets };
}

describe("amaryl-edge fail-closed auth, Web Push relay, host outage switch, and pruned routes", () => {
  it("fails closed with 401 when neither Access JWKS nor EDGE_BEARER_TOKEN is configured", async () => {
    const req = new Request("https://amaryl-edge.example.com/api/push/subscriptions");
    await expect(authenticateRequest(req, {})).rejects.toMatchObject({
      status: 401,
      code: "auth_not_configured",
    });
  });

  it("returns 401 on all unauthenticated /api/* endpoints", async () => {
    const { env, ctx } = makeEdgeHarness();
    const paths = [
      "/api/push/vapid-key",
      "/api/push/subscriptions",
      "/api/push/subscribe",
      "/api/push/send",
      "/api/fleet/status",
      "/api/fleet/summary",
      "/api/fleet/alerts",
      "/api/fleet/vitals",
      "/api/cos/snapshot",
    ];

    for (const path of paths) {
      const res = await handleEdgeRequest(
        new Request(`https://amaryl-edge.example.com${path}`),
        env,
        ctx,
      );
      expect(res.status, `expected 401 for ${path}`).toBe(401);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("unauthorized");
    }
  });

  it("verifies Cloudflare Access RS256 JWT via jose JWKS (header + cookie) and enforces email allowlist", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "edge-access-k1";
    jwk.alg = "RS256";
    const localJwks = createLocalJWKSet({ keys: [jwk] });

    const authEnv = {
      ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com",
      ACCESS_AUD: "aud-amaryl-edge",
      ACCESS_ALLOWED_EMAILS: "owner@example.com",
    };

    const validJwt = await new SignJWT({ email: "owner@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: "edge-access-k1" })
      .setIssuer("https://example.cloudflareaccess.com")
      .setAudience("aud-amaryl-edge")
      .setSubject("sub-owner")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    const headerRes = await authenticateRequest(
      new Request("https://amaryl-edge.example.com/api/push/subscriptions", {
        headers: { "Cf-Access-Jwt-Assertion": validJwt },
      }),
      authEnv,
      { jwksResolver: localJwks },
    );
    expect(headerRes).toEqual({
      method: "cloudflare-access",
      subject: "sub-owner",
      email: "owner@example.com",
    });

    const cookieRes = await authenticateRequest(
      new Request("https://amaryl-edge.example.com/api/push/subscriptions", {
        headers: { Cookie: `CF_Authorization=${validJwt}` },
      }),
      authEnv,
      { jwksResolver: localJwks },
    );
    expect(cookieRes.email).toBe("owner@example.com");

    // Wrong email rejected with 403
    const otherEmailJwt = await new SignJWT({ email: "stranger@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: "edge-access-k1" })
      .setIssuer("https://example.cloudflareaccess.com")
      .setAudience("aud-amaryl-edge")
      .setSubject("sub-stranger")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    await expect(
      authenticateRequest(
        new Request("https://amaryl-edge.example.com/api/push/subscriptions", {
          headers: { "Cf-Access-Jwt-Assertion": otherEmailJwt },
        }),
        authEnv,
        { jwksResolver: localJwks },
      ),
    ).rejects.toMatchObject({ status: 403, code: "access_email_forbidden" });

    // Wrong audience rejected with 401
    const wrongAudJwt = await new SignJWT({ email: "owner@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: "edge-access-k1" })
      .setIssuer("https://example.cloudflareaccess.com")
      .setAudience("wrong-aud")
      .setSubject("sub-owner")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    await expect(
      authenticateRequest(
        new Request("https://amaryl-edge.example.com/api/push/subscriptions", {
          headers: { "Cf-Access-Jwt-Assertion": wrongAudJwt },
        }),
        authEnv,
        { jwksResolver: localJwks },
      ),
    ).rejects.toBeInstanceOf(AuthError);
  });

  it("checks AMARYL_RUNTIME, FounderBoardDO, and FleetBrainDO on /healthz without leaking secrets", async () => {
    const { env, ctx } = makeEdgeHarness();
    const res = await handleEdgeRequest(
      new Request("https://amaryl-edge.example.com/healthz"),
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      service: string;
      checks: {
        amaryl_runtime: { ok: boolean };
        founder_board: { ok: boolean };
        fleet_brain: { ok: boolean };
      };
    };
    expect(body.ok).toBe(true);
    expect(body.service).toBe("amaryl-edge");
    expect(body.checks.amaryl_runtime.ok).toBe(true);
    expect(body.checks.founder_board.ok).toBe(true);
    expect(body.checks.fleet_brain.ok).toBe(true);
    expect(JSON.stringify(body)).not.toContain("staging-edge-bearer-secret");

    // Degraded runtime returns 503
    const degraded = makeEdgeHarness({ runtimeStatus: 503 });
    const badRes = await handleEdgeRequest(
      new Request("https://amaryl-edge.example.com/healthz"),
      degraded.env,
      degraded.ctx,
    );
    expect(badRes.status).toBe(503);
  });

  it("relays full Web Push lifecycle (/api/push/vapid-key, subscribe, subscriptions, send, unsubscribe) with APNs Urgency/Topic", async () => {
    const vapidKeys = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const vapidJwk = (await crypto.subtle.exportKey("jwk", vapidKeys.privateKey)) as JsonWebKey;
    const vapidPubRaw = new Uint8Array(
      (await crypto.subtle.exportKey("raw", vapidKeys.publicKey)) as ArrayBuffer,
    );
    const subKeys = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair;
    const subPub = base64UrlEncode(
      new Uint8Array((await crypto.subtle.exportKey("raw", subKeys.publicKey)) as ArrayBuffer),
    );
    const subAuth = base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));

    const capturedPushHeaders: Array<Record<string, string>> = [];
    const mockPushFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedPushHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(null, { status: 201 });
    });

    const { env, ctx } = makeEdgeHarness({
      envOverrides: {
        VAPID_PUBLIC_KEY: base64UrlEncode(vapidPubRaw),
        VAPID_PRIVATE_KEY: vapidJwk.d!,
        VAPID_SUBJECT: "mailto:ops@example.com",
      },
      fleetFetchImpl: mockPushFetch as unknown as typeof fetch,
    });

    const authHeaders = {
      Authorization: "Bearer staging-edge-bearer-secret",
      "Content-Type": "application/json",
    };

    const keyRes = await handleEdgeRequest(
      new Request("https://amaryl-edge.example.com/api/push/vapid-key", {
        headers: authHeaders,
      }),
      env,
      ctx,
    );
    expect(keyRes.status).toBe(200);
    expect(((await keyRes.json()) as { configured: boolean }).configured).toBe(true);

    const subRes = await handleEdgeRequest(
      new Request("https://amaryl-edge.example.com/api/push/subscribe", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          endpoint: "https://web.push.apple.com/QTestIphoneEndpoint",
          keys: { p256dh: subPub, auth: subAuth },
          user_agent: "iPhone Safari",
        }),
      }),
      env,
      ctx,
    );
    expect(subRes.status).toBe(201);

    const listRes = await handleEdgeRequest(
      new Request("https://amaryl-edge.example.com/api/push/subscriptions", {
        headers: authHeaders,
      }),
      env,
      ctx,
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { subscriptions: Array<{ endpoint: string }> };
    expect(listBody.subscriptions).toHaveLength(1);

    const sendRes = await handleEdgeRequest(
      new Request("https://amaryl-edge.example.com/api/push/send", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          title: "Needs you: acme-app",
          body: "Approve action (bd-prlub.3)",
          url: "/#/needs/bd-prlub.3",
          tag: "amaryl:needs-you:bd-prlub.3",
          severity: "warning",
          urgency: "high",
        }),
      }),
      env,
      ctx,
    );
    expect(sendRes.status).toBe(200);
    const sendBody = (await sendRes.json()) as {
      ok: boolean;
      result: { delivered: number };
    };
    expect(sendBody.ok).toBe(true);
    expect(sendBody.result.delivered).toBe(1);
    expect(capturedPushHeaders[0]?.Urgency).toBe("high");
    expect(capturedPushHeaders[0]?.Topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/);

    const delRes = await handleEdgeRequest(
      new Request("https://amaryl-edge.example.com/api/push/subscribe", {
        method: "DELETE",
        headers: authHeaders,
        body: JSON.stringify({
          endpoint: "https://web.push.apple.com/QTestIphoneEndpoint",
        }),
      }),
      env,
      ctx,
    );
    expect(delRes.status).toBe(200);
    expect(((await delRes.json()) as { deleted: boolean }).deleted).toBe(true);
  });

  it("handles /api/fleet/vitals, /api/fleet/summary, /api/fleet/alerts, and scheduled() heartbeat tick while returning 404 on pruned routes", async () => {
    let nowMs = Date.parse("2026-12-10T12:00:00.000Z");
    const { env, ctx } = makeEdgeHarness({ nowFn: () => nowMs });
    const authHeaders = {
      Authorization: "Bearer staging-edge-bearer-secret",
      "Content-Type": "application/json",
    };

    const vitalsRes = await handleEdgeRequest(
      new Request("https://amaryl-edge.example.com/api/fleet/vitals", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          host: "build-host",
          opencode_ok: true,
          beads_api_ok: true,
        }),
      }),
      env,
      ctx,
    );
    expect(vitalsRes.status).toBe(200);

    const summaryRes = await handleEdgeRequest(
      new Request("https://amaryl-edge.example.com/api/fleet/summary", {
        headers: authHeaders,
      }),
      env,
      ctx,
    );
    expect(summaryRes.status).toBe(200);
    const summary = (await summaryRes.json()) as {
      ok: boolean;
      hosts: Array<{ host: string }>;
    };
    expect(summary.ok).toBe(true);
    expect(summary.hosts[0]?.host).toBe("build-host");

    // Advance past 180s stale threshold and run Worker scheduled() cron handler
    nowMs += 200_000;
    const waitPromises: Promise<unknown>[] = [];
    const scheduledCtx = {
      waitUntil: (p: Promise<unknown>) => {
        waitPromises.push(p);
      },
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext;
    await worker.scheduled({} as ScheduledController, env, scheduledCtx);
    await Promise.all(waitPromises);

    const alertsRes = await handleEdgeRequest(
      new Request("https://amaryl-edge.example.com/api/fleet/alerts?status=open", {
        headers: authHeaders,
      }),
      env,
      ctx,
    );
    expect(alertsRes.status).toBe(200);
    const alertsBody = (await alertsRes.json()) as {
      alerts: Array<{ alert_key: string; severity: string }>;
    };
    expect(alertsBody.alerts).toHaveLength(1);
    expect(alertsBody.alerts[0]?.alert_key).toBe("host_heartbeat_timeout");
    expect(alertsBody.alerts[0]?.severity).toBe("critical");

    // Pruned shadow-mode routes return 404
    const prunedApiRoutes = [
      "/api/board",
      "/api/inbox",
      "/api/beads",
      "/api/nudges",
      "/api/opencode/servers",
      "/api/fleet/ci",
    ];
    for (const path of prunedApiRoutes) {
      const res = await handleEdgeRequest(
        new Request(`https://amaryl-edge.example.com${path}`, {
          headers: authHeaders,
        }),
        env,
        ctx,
      );
      expect(res.status, `expected 404 for ${path}`).toBe(404);
    }

    const webhookRes = await handleEdgeRequest(
      new Request("https://amaryl-edge.example.com/webhooks/github", {
        method: "POST",
        body: "{}",
      }),
      env,
      ctx,
    );
    expect(webhookRes.status).toBe(404);
  });

  it("forwards /api/cos/* to AMARYL_RUNTIME Service Binding and serves SPA assets for non-API routes", async () => {
    const { env, ctx, runtimeCalls, mockAssets } = makeEdgeHarness({
      envOverrides: { COS_EDGE_TOKEN: "runtime-internal-token" },
    });

    const cosRes = await handleEdgeRequest(
      new Request("https://amaryl-edge.example.com/api/cos/snapshot?after_seq=5", {
        headers: { Authorization: "Bearer staging-edge-bearer-secret" },
      }),
      env,
      ctx,
    );
    expect(cosRes.status).toBe(200);
    expect(runtimeCalls).toHaveLength(1);
    expect(runtimeCalls[0]).toMatchObject({
      url: "/api/cos/snapshot?after_seq=5",
      method: "GET",
      principal: "amaryl-edge-client",
      auth: "Bearer runtime-internal-token",
    });

    const cosPostRes = await handleEdgeRequest(
      new Request("https://amaryl-edge.example.com/api/cos/prompt", {
        method: "POST",
        headers: {
          Authorization: "Bearer staging-edge-bearer-secret",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prompt: "health check" }),
      }),
      env,
      ctx,
    );
    expect(cosPostRes.status).toBe(200);
    expect(runtimeCalls).toHaveLength(2);

    const spaRes = await handleEdgeRequest(
      new Request("https://amaryl-edge.example.com/work/bd-prlub.3"),
      env,
      ctx,
    );
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain("SPA:/work/bd-prlub.3");
    expect(mockAssets.fetch).toHaveBeenCalledTimes(1);
  });
});
