import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import type {
  Env,
  PublicPushSubscription,
  PushSubscriptionRecord,
} from "./types.js";

const PushSubscribeSchema = z.object({
  endpoint: z
    .string()
    .url()
    .refine(
      (url) => url.startsWith("https://"),
      "Web Push endpoint must use https://",
    ),
  keys: z.object({
    p256dh: z.string().min(16).max(512),
    auth: z.string().min(8).max(256),
  }),
  user_agent: z.string().max(512).nullable().optional(),
});

const PushUnsubscribeSchema = z.object({
  endpoint: z.string().url(),
});

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Plain 10 GB SQLite Durable Object owning durable PWA Web Push subscriptions
 * (`push_subscriptions`). Class name and SQLite schema are preserved across
 * deploys so live APNs / FCM subscriber endpoints remain intact.
 */
export class FounderBoardDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly nowFn: () => number;

  constructor(
    ctx: DurableObjectState,
    env: Env,
    nowFn: () => number = () => Date.now(),
  ) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.nowFn = nowFn;

    this.ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
    });
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        endpoint TEXT PRIMARY KEY,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        user_agent TEXT,
        principal TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  upsertPushSubscription(
    rawInput: z.input<typeof PushSubscribeSchema>,
    principal: string,
  ): PublicPushSubscription {
    const parsed = PushSubscribeSchema.parse(rawInput);
    const nowIso = new Date(this.nowFn()).toISOString();

    this.sql.exec(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_agent, principal, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         user_agent = excluded.user_agent,
         principal = excluded.principal,
         updated_at = excluded.updated_at`,
      parsed.endpoint,
      parsed.keys.p256dh,
      parsed.keys.auth,
      parsed.user_agent ?? null,
      principal,
      nowIso,
      nowIso,
    );

    return this.getPublicPushSubscription(parsed.endpoint)!;
  }

  deletePushSubscription(endpoint: string): boolean {
    const parsed = PushUnsubscribeSchema.parse({ endpoint });
    const existing = this.getPublicPushSubscription(parsed.endpoint);
    if (!existing) return false;
    this.sql.exec(
      `DELETE FROM push_subscriptions WHERE endpoint = ?`,
      parsed.endpoint,
    );
    return true;
  }

  private getPublicPushSubscription(
    endpoint: string,
  ): PublicPushSubscription | null {
    const rows = this.sql
      .exec(
        `SELECT endpoint, user_agent, principal, created_at, updated_at
         FROM push_subscriptions
         WHERE endpoint = ?`,
        endpoint,
      )
      .toArray() as Array<Record<string, unknown>>;
    const r = rows[0];
    if (!r) return null;
    return {
      endpoint: String(r.endpoint),
      user_agent: r.user_agent ? String(r.user_agent) : null,
      principal: String(r.principal),
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    };
  }

  listPushSubscriptions(): PublicPushSubscription[] {
    const rows = this.sql
      .exec(
        `SELECT endpoint, user_agent, principal, created_at, updated_at
         FROM push_subscriptions
         ORDER BY updated_at DESC`,
      )
      .toArray() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      endpoint: String(r.endpoint),
      user_agent: r.user_agent ? String(r.user_agent) : null,
      principal: String(r.principal),
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    }));
  }

  /** Internal helper returning full subscription records for server-side VAPID delivery. */
  getPushSubscriptionSecrets(): PushSubscriptionRecord[] {
    const rows = this.sql
      .exec(`SELECT * FROM push_subscriptions ORDER BY updated_at DESC`)
      .toArray() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      endpoint: String(r.endpoint),
      p256dh: String(r.p256dh),
      auth: String(r.auth),
      user_agent: r.user_agent ? String(r.user_agent) : null,
      principal: String(r.principal),
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    }));
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    try {
      // Internal liveness probe from edge `/healthz` — zero secrets or subscriber PII.
      if (method === "GET" && url.pathname === "/internal/healthz") {
        return jsonResponse({
          ok: true,
          service: "founder-board-do",
          storage_class: "plain-durable-object-sqlite-10gb",
          subscriptions_count: this.listPushSubscriptions().length,
        });
      }

      // Internal DO-to-DO endpoints (never exposed by edge fetch router) for
      // server-side VAPID Web Push dispatch and dead-subscription pruning.
      if (method === "GET" && url.pathname === "/internal/push/subscriptions") {
        return jsonResponse({
          subscriptions: this.getPushSubscriptionSecrets(),
        });
      }

      if (method === "POST" && url.pathname === "/internal/push/prune") {
        const body = (await request.json()) as { endpoints?: string[] };
        const endpoints = Array.isArray(body.endpoints) ? body.endpoints : [];
        let pruned = 0;
        for (const ep of endpoints) {
          if (typeof ep === "string" && this.deletePushSubscription(ep)) {
            pruned += 1;
          }
        }
        return jsonResponse({ ok: true, pruned });
      }

      if (method === "GET" && url.pathname === "/api/push/vapid-key") {
        const publicKey = this.env.VAPID_PUBLIC_KEY?.trim() || null;
        return jsonResponse({
          configured: Boolean(publicKey),
          public_key: publicKey,
        });
      }

      if (method === "GET" && url.pathname === "/api/push/subscriptions") {
        return jsonResponse({
          subscriptions: this.listPushSubscriptions(),
        });
      }

      if (method === "POST" && url.pathname === "/api/push/subscribe") {
        const body = (await request.json()) as z.input<
          typeof PushSubscribeSchema
        >;
        const principal =
          request.headers.get("X-Amaryl-Principal")?.trim() || "unknown";
        const subscription = this.upsertPushSubscription(body, principal);
        return jsonResponse({ ok: true, subscription }, 201);
      }

      if (method === "DELETE" && url.pathname === "/api/push/subscribe") {
        const body = (await request.json()) as { endpoint?: string };
        const deleted = this.deletePushSubscription(String(body.endpoint ?? ""));
        return jsonResponse({ ok: true, deleted }, 200);
      }

      return jsonResponse(
        {
          error: "not_found",
          message: `Unknown FounderBoardDO route: ${method} ${url.pathname}`,
        },
        404,
      );
    } catch (err) {
      if (err instanceof z.ZodError) {
        return jsonResponse(
          {
            error: "validation_error",
            message: err.issues
              .map((i) => `${i.path.join(".")}: ${i.message}`)
              .join("; "),
          },
          400,
        );
      }
      return jsonResponse(
        {
          error: "board_internal_error",
          message: err instanceof Error ? err.message : String(err),
        },
        500,
      );
    }
  }
}
