import { describe, expect, it } from "vitest";
import { FounderBoardDO } from "../src/founder-board-do.js";
import type { Env } from "../src/types.js";
import { createMockDurableObjectState } from "./helpers/mock-do.js";

function setupBoardDO(options?: {
  startTimeMs?: number;
  existingDb?: ReturnType<typeof createMockDurableObjectState>["_db"];
}) {
  let nowMs = options?.startTimeMs ?? Date.parse("2026-12-06T12:00:00.000Z");
  const state = createMockDurableObjectState(options?.existingDb);
  const env = {
    AMARYL_RUNTIME: {} as Fetcher,
    FOUNDER_BOARD: {} as Env["FOUNDER_BOARD"],
    FLEET_BRAIN: {} as Env["FLEET_BRAIN"],
    VAPID_PUBLIC_KEY: "BTestVapidPublicKey1234567890",
  } as unknown as Env;

  const board = new FounderBoardDO(state, env, () => nowMs);
  return {
    board,
    state,
    env,
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
  };
}

describe("FounderBoardDO (durable SQLite push_subscriptions store)", () => {
  it("persists PWA Web Push subscriptions in SQLite across DO restart and redacts auth keys on list", async () => {
    const first = setupBoardDO();

    const subRes = await first.board.fetch(
      new Request("https://amaryl-edge.example.com/api/push/subscribe", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Amaryl-Principal": "owner@example.com",
        },
        body: JSON.stringify({
          endpoint: "https://web.push.apple.com/QTestDeviceEndpoint123",
          keys: {
            p256dh:
              "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
            auth: "tBHItJI5svbpez7KI4CCXg",
          },
          user_agent: "iPhone Safari PWA",
        }),
      }),
    );
    expect(subRes.status).toBe(201);

    // Restart DO on same SQLite DB
    const restarted = setupBoardDO({
      existingDb: first.state._db,
    });
    const listRes = await restarted.board.fetch(
      new Request("https://amaryl-edge.example.com/api/push/subscriptions"),
    );
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).toContain("https://web.push.apple.com/QTestDeviceEndpoint123");
    expect(listText).not.toContain("tBHItJI5svbpez7KI4CCXg");

    // Internal DO-to-DO endpoint still yields full crypto keys for VAPID send
    const internalRes = await restarted.board.fetch(
      new Request("http://founder-board.internal/internal/push/subscriptions"),
    );
    expect(internalRes.status).toBe(200);
    const internalData = (await internalRes.json()) as {
      subscriptions: Array<{ endpoint: string; p256dh: string; auth: string }>;
    };
    expect(internalData.subscriptions).toHaveLength(1);
    expect(internalData.subscriptions[0]?.auth).toBe("tBHItJI5svbpez7KI4CCXg");

    // VAPID key endpoint exposes public key only
    const vapidRes = await restarted.board.fetch(
      new Request("https://amaryl-edge.example.com/api/push/vapid-key"),
    );
    expect(vapidRes.status).toBe(200);
    expect(await vapidRes.json()).toEqual({
      configured: true,
      public_key: "BTestVapidPublicKey1234567890",
    });

    // Unsubscribe removes row
    const delRes = await restarted.board.fetch(
      new Request("https://amaryl-edge.example.com/api/push/subscribe", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          endpoint: "https://web.push.apple.com/QTestDeviceEndpoint123",
        }),
      }),
    );
    expect(delRes.status).toBe(200);
    expect(restarted.board.listPushSubscriptions()).toHaveLength(0);
  });

  it("rejects non-HTTPS push endpoints and returns 404 for pruned shadow board/nudge/ws routes", async () => {
    const { board } = setupBoardDO();

    const badSub = await board.fetch(
      new Request("https://amaryl-edge.example.com/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          endpoint: "http://insecure.example.com/push",
          keys: {
            p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJX",
            auth: "tBHItJI5svbpez7K",
          },
        }),
      }),
    );
    expect(badSub.status).toBe(400);

    for (const removedPath of ["/api/board", "/api/inbox", "/api/beads", "/api/nudges", "/ws/board"]) {
      const res = await board.fetch(
        new Request(`https://amaryl-edge.example.com${removedPath}`),
      );
      expect(res.status, `expected 404 for ${removedPath}`).toBe(404);
    }
  });
});
