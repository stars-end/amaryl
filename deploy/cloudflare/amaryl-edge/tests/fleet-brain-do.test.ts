import { describe, expect, it, vi } from "vitest";
import { FleetBrainDO } from "../src/fleet-brain-do.js";
import { FounderBoardDO } from "../src/founder-board-do.js";
import type { Env } from "../src/types.js";
import { base64UrlEncode } from "../src/web-push.js";
import { createMockDurableObjectState } from "./helpers/mock-do.js";

async function generateTestCryptoEnv() {
  const vapidKeys = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const vapidJwk = (await crypto.subtle.exportKey(
    "jwk",
    vapidKeys.privateKey,
  )) as JsonWebKey;
  const vapidPubRaw = new Uint8Array(
    (await crypto.subtle.exportKey("raw", vapidKeys.publicKey)) as ArrayBuffer,
  );

  const subKeys = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  const subPub = base64UrlEncode(
    new Uint8Array(
      (await crypto.subtle.exportKey("raw", subKeys.publicKey)) as ArrayBuffer,
    ),
  );
  const subAuth = base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));

  return {
    vapidPublicKey: base64UrlEncode(vapidPubRaw),
    vapidPrivateKey: vapidJwk.d!,
    subPub,
    subAuth,
  };
}

function setupFleetHarness(options?: {
  startTimeMs?: number;
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  alertWebhookUrl?: string;
  fetchImpl?: typeof fetch;
  existingFleetDb?: ReturnType<typeof createMockDurableObjectState>["_db"];
  existingBoardDb?: ReturnType<typeof createMockDurableObjectState>["_db"];
}) {
  let nowMs = options?.startTimeMs ?? Date.parse("2026-12-07T12:00:00.000Z");
  const boardState = createMockDurableObjectState(options?.existingBoardDb);
  const fleetState = createMockDurableObjectState(options?.existingFleetDb);

  const env: Env = {
    AMARYL_RUNTIME: {} as Fetcher,
    FOUNDER_BOARD: {} as Env["FOUNDER_BOARD"],
    FLEET_BRAIN: {} as Env["FLEET_BRAIN"],
    VAPID_PUBLIC_KEY: options?.vapidPublicKey,
    VAPID_PRIVATE_KEY: options?.vapidPrivateKey,
    VAPID_SUBJECT: "mailto:ops@example.com",
    ALERT_WEBHOOK_URL: options?.alertWebhookUrl,
    FLEET_STALE_MS: "180000",
    FLEET_HYSTERESIS_TICKS: "3",
  };

  const boardDo = new FounderBoardDO(boardState, env, () => nowMs);
  env.FOUNDER_BOARD = {
    getByName: () => ({
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        boardDo.fetch(new Request(input, init)),
    }),
  } as unknown as Env["FOUNDER_BOARD"];

  const fleetDo = new FleetBrainDO(
    fleetState,
    env,
    () => nowMs,
    options?.fetchImpl,
  );
  env.FLEET_BRAIN = {
    getByName: () => ({
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        fleetDo.fetch(new Request(input, init)),
    }),
  } as unknown as Env["FLEET_BRAIN"];

  return {
    fleetDo,
    boardDo,
    fleetState,
    boardState,
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
  };
}

describe("FleetBrainDO (3-tick hysteresis, dead-man's-switch heartbeat, VAPID push, dead-letter safe state)", () => {
  it("enforces 3-tick hysteresis before firing alerts, dispatches VAPID Web Push, prunes 410 subscriptions, and resolves after recovery", async () => {
    const keys = await generateTestCryptoEnv();
    const pushCalls: string[] = [];

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      pushCalls.push(url);
      if (url.includes("expired")) return new Response("gone", { status: 410 });
      return new Response(null, { status: 201 });
    });

    const { fleetDo, boardDo, advanceMs } = setupFleetHarness({
      vapidPublicKey: keys.vapidPublicKey,
      vapidPrivateKey: keys.vapidPrivateKey,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    boardDo.upsertPushSubscription(
      {
        endpoint: "https://web.push.apple.com/iphone-active",
        keys: { p256dh: keys.subPub, auth: keys.subAuth },
        user_agent: "iPhone Safari",
      },
      "owner@example.com",
    );
    boardDo.upsertPushSubscription(
      {
        endpoint: "https://web.push.apple.com/iphone-expired",
        keys: { p256dh: keys.subPub, auth: keys.subAuth },
        user_agent: "Old iPhone",
      },
      "owner@example.com",
    );

    // Tick 1 & 2 high disk -> below 3-tick hysteresis, NO alert yet
    const t1 = await fleetDo.ingestVitals({
      host: "build-host",
      disk_root_pct: 94,
      opencode_ok: true,
      beads_api_ok: true,
    });
    expect(t1.fired_alerts).toHaveLength(0);

    advanceMs(60_000);
    const t2 = await fleetDo.ingestVitals({
      host: "build-host",
      disk_root_pct: 95,
      opencode_ok: true,
      beads_api_ok: true,
    });
    expect(t2.fired_alerts).toHaveLength(0);
    expect(pushCalls).toHaveLength(0);

    // Tick 3 -> fires alert + sends Web Push + prunes 410 expired endpoint
    advanceMs(60_000);
    const t3 = await fleetDo.ingestVitals({
      host: "build-host",
      disk_root_pct: 96,
      opencode_ok: true,
      beads_api_ok: true,
    });
    expect(t3.fired_alerts).toHaveLength(1);
    expect(t3.fired_alerts[0]?.alert_key).toBe("disk_root_high");
    expect(pushCalls).toHaveLength(2);
    expect(boardDo.listPushSubscriptions()).toHaveLength(1);

    // Tick 4 still high -> deduped, no duplicate push spam
    advanceMs(60_000);
    const t4 = await fleetDo.ingestVitals({
      host: "build-host",
      disk_root_pct: 97,
      opencode_ok: true,
      beads_api_ok: true,
    });
    expect(t4.fired_alerts).toHaveLength(0);
    expect(pushCalls).toHaveLength(2);
    expect(fleetDo.listAlerts("open")).toHaveLength(1);

    // 2 healthy ticks resolve the open alert cleanly
    advanceMs(60_000);
    await fleetDo.ingestVitals({ host: "build-host", disk_root_pct: 55 });
    expect(fleetDo.listAlerts("open")).toHaveLength(1);

    advanceMs(60_000);
    const resolved = await fleetDo.ingestVitals({ host: "build-host", disk_root_pct: 54 });
    expect(resolved.resolved_alerts).toContain("disk_root_high");
    expect(fleetDo.listAlerts("open")).toHaveLength(0);
    expect(fleetDo.listAlerts("resolved")).toHaveLength(1);
  });

  it("suppresses Web Push for non-critical warning vitals while exposing lean /api/fleet/summary and /api/fleet/alerts", async () => {
    const keys = await generateTestCryptoEnv();
    const pushCalls: string[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      pushCalls.push(String(input));
      return new Response(null, { status: 201 });
    });

    const { fleetDo, boardDo, advanceMs } = setupFleetHarness({
      vapidPublicKey: keys.vapidPublicKey,
      vapidPrivateKey: keys.vapidPrivateKey,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    boardDo.upsertPushSubscription(
      {
        endpoint: "https://web.push.apple.com/iphone-founder",
        keys: { p256dh: keys.subPub, auth: keys.subAuth },
      },
      "owner",
    );

    // 3 warning ticks (91% < 95% critical threshold) -> records alert, suppresses Web Push
    for (let i = 0; i < 3; i++) {
      advanceMs(60_000);
      await fleetDo.ingestVitals({
        host: "build-host",
        disk_root_pct: 91,
        opencode_ok: true,
        beads_api_ok: true,
      });
    }
    expect(pushCalls).toHaveLength(0);

    // 3 critical host outage ticks (beads_api_ok: false) -> fires critical alert and sends Web Push
    for (let i = 0; i < 3; i++) {
      advanceMs(60_000);
      await fleetDo.ingestVitals({
        host: "build-host",
        disk_root_pct: 91,
        opencode_ok: true,
        beads_api_ok: false,
      });
    }
    expect(pushCalls).toEqual(["https://web.push.apple.com/iphone-founder"]);

    const alertsRes = await fleetDo.fetch(
      new Request("https://amaryl-edge.example.com/api/fleet/alerts?status=open"),
    );
    expect(alertsRes.status).toBe(200);
    const alertsBody = (await alertsRes.json()) as {
      alerts: Array<{ alert_key: string; severity: string; push_status: string }>;
    };
    expect(alertsBody.alerts).toHaveLength(2);
    expect(alertsBody.alerts.some((a) => a.severity === "warning" && a.push_status === "suppressed_non_blocker")).toBe(true);
    expect(alertsBody.alerts.some((a) => a.alert_key === "beads_api_down" && a.severity === "critical")).toBe(true);

    const summaryRes = await fleetDo.fetch(
      new Request("https://amaryl-edge.example.com/api/fleet/summary"),
    );
    expect(summaryRes.status).toBe(200);
    const summaryBody = (await summaryRes.json()) as Record<string, unknown>;
    expect(summaryBody.ok).toBe(true);
    expect(summaryBody.recent_ci).toBeUndefined();
    expect(summaryBody.opencode_servers).toBeUndefined();

    const ciRemovedRes = await fleetDo.fetch(
      new Request("https://amaryl-edge.example.com/api/fleet/ci"),
    );
    expect(ciRemovedRes.status).toBe(404);
  });

  it("fires dead-man's-switch alert on DO alarm() when build-host freezes >3m and survives DO restart", async () => {
    const keys = await generateTestCryptoEnv();
    const pushed: string[] = [];
    const mockFetch = vi.fn(async (url: RequestInfo | URL) => {
      pushed.push(String(url));
      return new Response(null, { status: 201 });
    });

    const startMs = Date.parse("2026-12-07T12:00:00.000Z");
    const first = setupFleetHarness({
      startTimeMs: startMs,
      vapidPublicKey: keys.vapidPublicKey,
      vapidPrivateKey: keys.vapidPrivateKey,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    first.boardDo.upsertPushSubscription(
      {
        endpoint: "https://web.push.apple.com/iphone-founder",
        keys: { p256dh: keys.subPub, auth: keys.subAuth },
      },
      "owner",
    );

    await first.fleetDo.ingestVitals({
      host: "build-host",
      disk_root_pct: 40,
      opencode_ok: true,
      beads_api_ok: true,
    });
    expect(first.fleetState._alarms.length).toBeGreaterThanOrEqual(1);

    // Simulate DO restart + 190 seconds elapsed without build-host heartbeat (> 180s stale threshold)
    const restarted = setupFleetHarness({
      startTimeMs: startMs + 190_000,
      vapidPublicKey: keys.vapidPublicKey,
      vapidPrivateKey: keys.vapidPrivateKey,
      fetchImpl: mockFetch as unknown as typeof fetch,
      existingFleetDb: first.fleetState._db,
      existingBoardDb: first.boardState._db,
    });

    await restarted.fleetDo.alarm();

    const openAlerts = restarted.fleetDo.listAlerts("open");
    expect(openAlerts).toHaveLength(1);
    expect(openAlerts[0]?.alert_key).toBe("host_heartbeat_timeout");
    expect(openAlerts[0]?.host).toBe("build-host");
    expect(pushed).toEqual(["https://web.push.apple.com/iphone-founder"]);
  });

  it("transitions persistently failing deliveries to dead_letter safe state and allows manual retry", async () => {
    let shouldFail = true;
    const mockFetch = vi.fn(async () => {
      if (shouldFail) return new Response("bad gateway", { status: 502 });
      return new Response("ok", { status: 200 });
    });

    const { fleetDo, advanceMs } = setupFleetHarness({
      alertWebhookUrl: "https://hooks.example.test/alerts",
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    // Trigger 3 bad ticks -> fires alert -> webhook 502 -> enters dead_letters (attempts=1)
    for (let i = 0; i < 3; i++) {
      advanceMs(60_000);
      await fleetDo.ingestVitals({ host: "build-host", beads_api_ok: false });
    }

    let dls = fleetDo.listDeadLetters();
    expect(dls).toHaveLength(1);
    expect(dls[0]?.status).toBe("pending");
    expect(dls[0]?.attempts).toBe(1);

    // Exhaust retries (max_attempts = 5) -> settles safely into terminal `dead_letter`
    for (let attempt = 0; attempt < 4; attempt++) {
      advanceMs(600_000);
      await fleetDo.runHeartbeatTick();
    }

    dls = fleetDo.listDeadLetters("dead_letter");
    expect(dls).toHaveLength(1);
    expect(dls[0]?.attempts).toBe(5);
    expect(dls[0]?.dead_lettered_at).toBeTruthy();

    // Downstream recovers -> manual retry succeeds and marks delivered
    shouldFail = false;
    const retryRes = await fleetDo.fetch(
      new Request(
        `https://amaryl-edge.example.com/api/fleet/dead-letters/${dls[0]!.id}/retry`,
        { method: "POST" },
      ),
    );
    expect(retryRes.status).toBe(200);
    const body = (await retryRes.json()) as {
      outcome: string;
      dead_letter: { status: string };
    };
    expect(body.outcome).toBe("delivered");
    expect(body.dead_letter.status).toBe("delivered");
  });
});
