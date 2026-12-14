import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import {
  DEFAULT_DEAD_LETTER_MAX_ATTEMPTS,
  DEFAULT_FLEET_HEARTBEAT_INTERVAL_MS,
  DEFAULT_FLEET_HYSTERESIS_TICKS,
  DEFAULT_FLEET_STALE_MS,
  type Env,
  type FleetAlertRecord,
  type FleetDeadLetterRecord,
  type PushSubscriptionRecord,
} from "./types.js";
import {
  dispatchWebPushBatch,
  resolveVapidConfig,
  type WebPushBatchResult,
  type WebPushPayload,
} from "./web-push.js";

const HOST_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const VitalsInputSchema = z.object({
  host: z.string().regex(HOST_ID_RE, "Invalid host identifier"),
  provider: z.enum(["local", "colab", "sailbox", "ssh"]).default("local"),
  region: z.string().max(64).optional(),
  ts: z.string().optional(),
  stale_after_ms: z.number().int().min(30_000).max(3_600_000).optional(),
  disk_root_pct: z.number().min(0).max(100).optional(),
  disk_tmp_pct: z.number().min(0).max(100).optional(),
  swap_pct: z.number().min(0).max(100).optional(),
  mem_avail_mb: z.number().min(0).optional(),
  dolt_rss_mb: z.number().min(0).optional(),
  dolt_gb: z.number().min(0).optional(),
  worktrees: z.number().int().min(0).optional(),
  orphan_procs: z.number().int().min(0).optional(),
  opencode_ok: z.boolean().optional(),
  beads_api_ok: z.boolean().optional(),
  load_avg: z.number().min(0).optional(),
});

const PushSendSchema = z.object({
  title: z.string().min(1).max(120).default("Amaryl Alert"),
  body: z.string().min(1).max(1_000),
  url: z.string().max(500).optional(),
  tag: z.string().max(120).optional(),
  topic: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/).optional(),
  severity: z.enum(["info", "warning", "critical"]).default("info"),
  urgency: z.enum(["very-low", "low", "normal", "high"]).optional(),
  ttl: z.number().int().min(0).max(2_419_200).optional(),
});

export type VitalsInput = z.input<typeof VitalsInputSchema>;

interface RuleEvaluation {
  alertKey: string;
  breached: boolean;
  severity: "warning" | "critical";
  summary: string;
  value: string;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function sha256Short(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

/**
 * Plain 10 GB SQLite Durable Object owning:
 * - Host vitals ingest + 3-tick hysteresis + dead-man's-switch heartbeat alarm
 * - Critical host-outage Web Push relay (RFC 8291/8292 VAPID via FounderBoardDO subscriptions)
 * - Bounded SQLite dead-letter queue with exponential backoff + terminal safe state
 *
 * Class name and core SQLite tables (`fleet_hosts`, `fleet_alerts`) are
 * preserved across deploys.
 */
export class FleetBrainDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly nowFn: () => number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    ctx: DurableObjectState,
    env: Env,
    nowFn: () => number = () => Date.now(),
    fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
  ) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.nowFn = nowFn;
    this.fetchImpl = fetchImpl;

    this.ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
    });
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS fleet_hosts (
        host TEXT PRIMARY KEY,
        provider TEXT NOT NULL DEFAULT 'local',
        region TEXT,
        stale_after_ms INTEGER NOT NULL DEFAULT 180000,
        last_seen_at TEXT NOT NULL,
        last_seen_ms INTEGER NOT NULL,
        healthy INTEGER NOT NULL DEFAULT 1,
        metrics_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fleet_alert_state (
        host TEXT NOT NULL,
        alert_key TEXT NOT NULL,
        bad_ticks INTEGER NOT NULL DEFAULT 0,
        good_ticks INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'ok',
        active_alert_id TEXT,
        last_value TEXT,
        last_fired_at TEXT,
        last_resolved_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (host, alert_key)
      );

      CREATE TABLE IF NOT EXISTS fleet_alerts (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        host TEXT NOT NULL,
        alert_key TEXT NOT NULL,
        severity TEXT NOT NULL,
        summary TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL,
        push_status TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS fleet_dead_letters (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        next_attempt_at TEXT,
        dead_lettered_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_dead_letters_status_next
        ON fleet_dead_letters (status, next_attempt_at ASC);

      CREATE TABLE IF NOT EXISTS fleet_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  private getHysteresisTicks(): number {
    const raw = Number(this.env.FLEET_HYSTERESIS_TICKS);
    return Number.isFinite(raw) && raw >= 1
      ? Math.floor(raw)
      : DEFAULT_FLEET_HYSTERESIS_TICKS;
  }

  private getDefaultStaleMs(): number {
    const raw = Number(this.env.FLEET_STALE_MS);
    return Number.isFinite(raw) && raw >= 30_000
      ? raw
      : DEFAULT_FLEET_STALE_MS;
  }

  private appendEvent(type: string, payload: Record<string, unknown>): void {
    this.sql.exec(
      `INSERT INTO fleet_events (type, payload_json, created_at) VALUES (?, ?, ?)`,
      type,
      JSON.stringify(payload),
      new Date(this.nowFn()).toISOString(),
    );
  }

  private evaluateVitalsRules(
    parsed: z.infer<typeof VitalsInputSchema>,
  ): RuleEvaluation[] {
    const rules: RuleEvaluation[] = [];
    if (parsed.disk_root_pct !== undefined) {
      rules.push({
        alertKey: "disk_root_high",
        breached: parsed.disk_root_pct >= 90,
        severity: parsed.disk_root_pct >= 95 ? "critical" : "warning",
        summary: `${parsed.host} root disk at ${parsed.disk_root_pct}%`,
        value: `${parsed.disk_root_pct}%`,
      });
    }
    if (parsed.disk_tmp_pct !== undefined) {
      rules.push({
        alertKey: "disk_tmp_high",
        breached: parsed.disk_tmp_pct >= 90,
        severity: parsed.disk_tmp_pct >= 95 ? "critical" : "warning",
        summary: `${parsed.host} /tmp disk at ${parsed.disk_tmp_pct}%`,
        value: `${parsed.disk_tmp_pct}%`,
      });
    }
    if (parsed.swap_pct !== undefined) {
      rules.push({
        alertKey: "swap_high",
        breached: parsed.swap_pct >= 80,
        severity: parsed.swap_pct >= 92 ? "critical" : "warning",
        summary: `${parsed.host} swap usage at ${parsed.swap_pct}%`,
        value: `${parsed.swap_pct}%`,
      });
    }
    if (parsed.dolt_rss_mb !== undefined) {
      rules.push({
        alertKey: "dolt_rss_high",
        breached: parsed.dolt_rss_mb >= 4096,
        severity: parsed.dolt_rss_mb >= 8192 ? "critical" : "warning",
        summary: `${parsed.host} Dolt RSS at ${Math.round(parsed.dolt_rss_mb)} MB`,
        value: `${Math.round(parsed.dolt_rss_mb)}MB`,
      });
    }
    if (parsed.opencode_ok !== undefined) {
      rules.push({
        alertKey: "opencode_down",
        breached: parsed.opencode_ok === false,
        severity: "critical",
        summary: `${parsed.host} OpenCode :4096 health probe failed`,
        value: String(parsed.opencode_ok),
      });
    }
    if (parsed.beads_api_ok !== undefined) {
      rules.push({
        alertKey: "beads_api_down",
        breached: parsed.beads_api_ok === false,
        severity: "critical",
        summary: `${parsed.host} beads-api :18432 health probe failed`,
        value: String(parsed.beads_api_ok),
      });
    }
    // Receiving fresh vitals counts as a healthy heartbeat tick
    rules.push({
      alertKey: "host_heartbeat_timeout",
      breached: false,
      severity: "critical",
      summary: `${parsed.host} heartbeat recovered`,
      value: "alive",
    });
    return rules;
  }

  private async applyRuleTick(
    host: string,
    rule: RuleEvaluation,
    options?: { forceTicks?: number; details?: Record<string, unknown> },
  ): Promise<{ fired: FleetAlertRecord | null; resolved: boolean }> {
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const threshold = this.getHysteresisTicks();
    const rows = this.sql
      .exec(
        `SELECT bad_ticks, good_ticks, state, active_alert_id
         FROM fleet_alert_state
         WHERE host = ? AND alert_key = ?`,
        host,
        rule.alertKey,
      )
      .toArray() as Array<{
      bad_ticks: number;
      good_ticks: number;
      state: string;
      active_alert_id: string | null;
    }>;

    const prev = rows[0] ?? {
      bad_ticks: 0,
      good_ticks: 0,
      state: "ok",
      active_alert_id: null,
    };

    if (rule.breached) {
      const nextBad =
        options?.forceTicks && options.forceTicks > prev.bad_ticks
          ? options.forceTicks
          : Number(prev.bad_ticks) + 1;
      let nextState = prev.state;
      let activeId = prev.active_alert_id;
      let fired: FleetAlertRecord | null = null;

      if (nextBad >= threshold && prev.state !== "firing") {
        nextState = "firing";
        const dedupeKey = `${host}:${rule.alertKey}`;
        activeId = `alert_${await sha256Short(`${dedupeKey}:${nowMs}`)}`;
        const details = {
          ...(options?.details ?? {}),
          value: rule.value,
          bad_ticks: nextBad,
          hysteresis_ticks: threshold,
        };
        this.sql.exec(
          `INSERT INTO fleet_alerts (
             id, dedupe_key, host, alert_key, severity, summary, details_json,
             status, push_status, created_at, updated_at, resolved_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 'pending', ?, ?, NULL)
           ON CONFLICT(dedupe_key) DO UPDATE SET
             severity = excluded.severity,
             summary = excluded.summary,
             details_json = excluded.details_json,
             status = 'open',
             updated_at = excluded.updated_at,
             resolved_at = NULL`,
          activeId,
          dedupeKey,
          host,
          rule.alertKey,
          rule.severity,
          rule.summary,
          JSON.stringify(details),
          nowIso,
          nowIso,
        );
        const storedRow = this.sql
          .exec(`SELECT * FROM fleet_alerts WHERE dedupe_key = ?`, dedupeKey)
          .one() as Record<string, unknown>;
        activeId = String(storedRow.id);
        fired = this.rowToAlert(storedRow);

        const pushStatus = await this.routeAlertDeliveries(fired);
        this.sql.exec(
          `UPDATE fleet_alerts SET push_status = ?, updated_at = ? WHERE id = ?`,
          pushStatus,
          nowIso,
          activeId,
        );
        fired = this.getAlertById(activeId);
        this.appendEvent("alert_fired", {
          alert_id: activeId,
          host,
          alert_key: rule.alertKey,
          severity: rule.severity,
          push_status: pushStatus,
        });
      }

      this.sql.exec(
        `INSERT INTO fleet_alert_state (
           host, alert_key, bad_ticks, good_ticks, state, active_alert_id,
           last_value, last_fired_at, last_resolved_at, updated_at
         ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(host, alert_key) DO UPDATE SET
           bad_ticks = excluded.bad_ticks,
           good_ticks = 0,
           state = excluded.state,
           active_alert_id = excluded.active_alert_id,
           last_value = excluded.last_value,
           last_fired_at = COALESCE(excluded.last_fired_at, fleet_alert_state.last_fired_at),
           updated_at = excluded.updated_at`,
        host,
        rule.alertKey,
        nextBad,
        nextState,
        activeId,
        rule.value,
        fired ? nowIso : null,
        nowIso,
      );

      return { fired, resolved: false };
    }

    // Healthy tick
    const nextGood = Number(prev.good_ticks) + 1;
    let nextState = prev.state;
    let activeId = prev.active_alert_id;
    let resolved = false;

    if (prev.state === "firing" && nextGood >= 2) {
      nextState = "ok";
      resolved = true;
      if (activeId) {
        this.sql.exec(
          `UPDATE fleet_alerts
           SET status = 'resolved', resolved_at = ?, updated_at = ?
           WHERE id = ?`,
          nowIso,
          nowIso,
          activeId,
        );
        this.appendEvent("alert_resolved", {
          alert_id: activeId,
          host,
          alert_key: rule.alertKey,
        });
      }
      activeId = null;
    }

    this.sql.exec(
      `INSERT INTO fleet_alert_state (
         host, alert_key, bad_ticks, good_ticks, state, active_alert_id,
         last_value, last_fired_at, last_resolved_at, updated_at
       ) VALUES (?, ?, 0, ?, ?, ?, ?, NULL, ?, ?)
       ON CONFLICT(host, alert_key) DO UPDATE SET
         bad_ticks = 0,
         good_ticks = excluded.good_ticks,
         state = excluded.state,
         active_alert_id = excluded.active_alert_id,
         last_value = excluded.last_value,
         last_resolved_at = COALESCE(excluded.last_resolved_at, fleet_alert_state.last_resolved_at),
         updated_at = excluded.updated_at`,
      host,
      rule.alertKey,
      nextGood,
      nextState,
      activeId,
      rule.value,
      resolved ? nowIso : null,
      nowIso,
    );

    return { fired: null, resolved };
  }

  private async getPushSubscriptionsFromBoard(): Promise<
    PushSubscriptionRecord[]
  > {
    try {
      const boardStub = this.env.FOUNDER_BOARD.getByName("global");
      const res = await boardStub.fetch(
        "http://founder-board.internal/internal/push/subscriptions",
        { method: "GET" },
      );
      if (!res.ok) return [];
      const data = (await res.json()) as {
        subscriptions?: PushSubscriptionRecord[];
      };
      return Array.isArray(data.subscriptions) ? data.subscriptions : [];
    } catch {
      return [];
    }
  }

  private async pruneExpiredSubscriptions(endpoints: string[]): Promise<void> {
    if (endpoints.length === 0) return;
    try {
      const boardStub = this.env.FOUNDER_BOARD.getByName("global");
      await boardStub.fetch("http://founder-board.internal/internal/push/prune", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoints }),
      });
    } catch {
      // ignore prune transport errors
    }
  }

  async sendWebPush(payload: WebPushPayload): Promise<WebPushBatchResult> {
    const subs = await this.getPushSubscriptionsFromBoard();
    const vapid = resolveVapidConfig(this.env);
    const result = await dispatchWebPushBatch(
      subs,
      payload,
      vapid,
      this.fetchImpl,
    );

    if (result.expired_endpoints.length > 0) {
      await this.pruneExpiredSubscriptions(result.expired_endpoints);
    }

    if (result.failures.length > 0) {
      const failedEndpoints = new Set(result.failures.map((f) => f.endpoint));
      const failedSubs = subs.filter((s) => failedEndpoints.has(s.endpoint));
      for (const sub of failedSubs) {
        const failure = result.failures.find((f) => f.endpoint === sub.endpoint);
        await this.enqueueDeadLetter(
          "web_push",
          `${payload.tag ?? "push"}:${sub.endpoint}`,
          {
            subscription: sub,
            payload,
          },
          failure?.error ?? "web_push_delivery_failed",
        );
      }
    }

    return result;
  }

  private async enqueueDeadLetter(
    channel: FleetDeadLetterRecord["channel"],
    dedupeKey: string,
    payload: Record<string, unknown>,
    initialError: string,
  ): Promise<FleetDeadLetterRecord> {
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const nextIso = new Date(nowMs + 15_000).toISOString();
    const id = `dl_${await sha256Short(`${channel}:${dedupeKey}:${nowMs}`)}`;

    this.sql.exec(
      `INSERT INTO fleet_dead_letters (
         id, channel, dedupe_key, payload_json, status, attempts, max_attempts,
         last_error, created_at, updated_at, next_attempt_at, dead_lettered_at
       ) VALUES (?, ?, ?, ?, 'pending', 1, ?, ?, ?, ?, ?, NULL)`,
      id,
      channel,
      dedupeKey,
      JSON.stringify(payload),
      DEFAULT_DEAD_LETTER_MAX_ATTEMPTS,
      initialError.slice(0, 500),
      nowIso,
      nowIso,
      nextIso,
    );
    this.appendEvent("dead_letter_queued", {
      id,
      channel,
      dedupe_key: dedupeKey,
      last_error: initialError.slice(0, 200),
    });
    await this.scheduleNextAlarm(nowMs + 15_000);
    return this.getDeadLetterById(id)!;
  }

  private shouldWebPushAlert(alert: FleetAlertRecord): boolean {
    // Only page the founder's devices for critical host-level outages;
    // non-critical warnings are suppressed and `Needs you`/blocker items
    // push directly via POST /api/push/send.
    return alert.alert_key !== "ci_failure" && alert.severity === "critical";
  }

  private async routeAlertDeliveries(
    alert: FleetAlertRecord,
  ): Promise<string> {
    let batch: WebPushBatchResult | null = null;
    if (this.shouldWebPushAlert(alert)) {
      const pushPayload: WebPushPayload = {
        title: `[Amaryl ${alert.severity.toUpperCase()}] ${alert.host}`,
        body: alert.summary,
        url: "/#/work",
        tag: alert.dedupe_key,
        severity: alert.severity,
        urgency: "high",
        meta: { alert_id: alert.id, alert_key: alert.alert_key },
      };
      batch = await this.sendWebPush(pushPayload);
    }

    const webhookUrl = this.env.ALERT_WEBHOOK_URL?.trim();
    if (webhookUrl) {
      try {
        const res = await this.fetchImpl(webhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            source: "amaryl-fleet-brain",
            alert,
          }),
        });
        if (!res.ok) {
          await this.enqueueDeadLetter(
            "alert_webhook",
            alert.dedupe_key,
            { url: webhookUrl, alert },
            `HTTP ${res.status}`,
          );
        }
      } catch (err) {
        await this.enqueueDeadLetter(
          "alert_webhook",
          alert.dedupe_key,
          { url: webhookUrl, alert },
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    if (batch === null) {
      return "suppressed_non_blocker";
    }
    if (!batch.configured) {
      return "vapid_unconfigured";
    }
    if (batch.attempted === 0) {
      return "no_subscribers";
    }
    if (batch.failures.length > 0) {
      return `partial:${batch.delivered}/${batch.attempted}_queued_retry`;
    }
    return `delivered:${batch.delivered}/${batch.attempted}`;
  }

  private async scheduleNextAlarm(targetMs: number): Promise<void> {
    if (typeof this.ctx.storage.setAlarm !== "function") return;
    const existing =
      typeof this.ctx.storage.getAlarm === "function"
        ? await this.ctx.storage.getAlarm()
        : null;
    if (!existing || targetMs < existing) {
      await this.ctx.storage.setAlarm(targetMs);
    }
  }

  async ingestVitals(rawInput: VitalsInput): Promise<{
    ok: true;
    host: string;
    last_seen_at: string;
    fired_alerts: FleetAlertRecord[];
    resolved_alerts: string[];
  }> {
    const parsed = VitalsInputSchema.parse(rawInput);
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const staleAfterMs = parsed.stale_after_ms ?? this.getDefaultStaleMs();

    const metrics: Record<string, unknown> = {
      disk_root_pct: parsed.disk_root_pct,
      disk_tmp_pct: parsed.disk_tmp_pct,
      swap_pct: parsed.swap_pct,
      mem_avail_mb: parsed.mem_avail_mb,
      dolt_rss_mb: parsed.dolt_rss_mb,
      dolt_gb: parsed.dolt_gb,
      worktrees: parsed.worktrees,
      orphan_procs: parsed.orphan_procs,
      opencode_ok: parsed.opencode_ok,
      beads_api_ok: parsed.beads_api_ok,
      load_avg: parsed.load_avg,
    };

    const rules = this.evaluateVitalsRules(parsed);
    const healthyFlag = rules.every((r) => !r.breached) ? 1 : 0;

    this.sql.exec(
      `INSERT INTO fleet_hosts (
         host, provider, region, stale_after_ms, last_seen_at, last_seen_ms,
         healthy, metrics_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(host) DO UPDATE SET
         provider = excluded.provider,
         region = COALESCE(excluded.region, fleet_hosts.region),
         stale_after_ms = excluded.stale_after_ms,
         last_seen_at = excluded.last_seen_at,
         last_seen_ms = excluded.last_seen_ms,
         healthy = excluded.healthy,
         metrics_json = excluded.metrics_json,
         updated_at = excluded.updated_at`,
      parsed.host,
      parsed.provider,
      parsed.region ?? null,
      staleAfterMs,
      nowIso,
      nowMs,
      healthyFlag,
      JSON.stringify(metrics),
      nowIso,
    );

    const firedAlerts: FleetAlertRecord[] = [];
    const resolvedAlerts: string[] = [];
    for (const rule of rules) {
      const outcome = await this.applyRuleTick(parsed.host, rule);
      if (outcome.fired) firedAlerts.push(outcome.fired);
      if (outcome.resolved) resolvedAlerts.push(rule.alertKey);
    }

    await this.scheduleNextAlarm(nowMs + DEFAULT_FLEET_HEARTBEAT_INTERVAL_MS);

    return {
      ok: true,
      host: parsed.host,
      last_seen_at: nowIso,
      fired_alerts: firedAlerts,
      resolved_alerts: resolvedAlerts,
    };
  }

  /**
   * Periodic heartbeat & dead-letter reconciler invoked by DO alarm(),
   * Worker scheduled() cron backstop, or deterministic POST /api/fleet/tick.
   */
  async runHeartbeatTick(): Promise<{
    ok: true;
    checked_hosts: number;
    stale_alerts_fired: number;
    dead_letters_retried: number;
    dead_letters_moved_terminal: number;
  }> {
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const hosts = this.sql
      .exec(`SELECT host, stale_after_ms, last_seen_ms FROM fleet_hosts`)
      .toArray() as Array<{
      host: string;
      stale_after_ms: number;
      last_seen_ms: number;
    }>;

    let staleAlertsFired = 0;
    for (const h of hosts) {
      const elapsedMs = nowMs - Number(h.last_seen_ms);
      const staleMs = Number(h.stale_after_ms) || this.getDefaultStaleMs();
      if (elapsedMs >= staleMs) {
        const missedTicks = Math.max(1, Math.floor(elapsedMs / 60_000));
        const res = await this.applyRuleTick(
          String(h.host),
          {
            alertKey: "host_heartbeat_timeout",
            breached: true,
            severity: "critical",
            summary: `${h.host} heartbeat missing for ${Math.round(elapsedMs / 1000)}s (>3m freeze window)`,
            value: `${Math.round(elapsedMs / 1000)}s`,
          },
          {
            forceTicks: missedTicks,
            details: { elapsed_ms: elapsedMs, stale_after_ms: staleMs },
          },
        );
        if (res.fired) staleAlertsFired += 1;
      }
    }

    const dueDeadLetters = this.sql
      .exec(
        `SELECT * FROM fleet_dead_letters
         WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY created_at ASC
         LIMIT 20`,
        nowIso,
      )
      .toArray() as Array<Record<string, unknown>>;

    let deadLettersRetried = 0;
    let deadLettersMovedTerminal = 0;

    for (const row of dueDeadLetters) {
      const dl = this.rowToDeadLetter(row);
      deadLettersRetried += 1;
      const result = await this.retryDeadLetterRecord(dl);
      if (result === "dead_letter") {
        deadLettersMovedTerminal += 1;
      }
    }

    const pendingCount = this.sql
      .exec(
        `SELECT COUNT(*) AS cnt FROM fleet_dead_letters WHERE status = 'pending'`,
      )
      .one() as { cnt: number };

    if (hosts.length > 0 || Number(pendingCount.cnt) > 0) {
      await this.scheduleNextAlarm(nowMs + DEFAULT_FLEET_HEARTBEAT_INTERVAL_MS);
    }

    return {
      ok: true,
      checked_hosts: hosts.length,
      stale_alerts_fired: staleAlertsFired,
      dead_letters_retried: deadLettersRetried,
      dead_letters_moved_terminal: deadLettersMovedTerminal,
    };
  }

  private async retryDeadLetterRecord(
    dl: FleetDeadLetterRecord,
  ): Promise<"delivered" | "pending" | "dead_letter"> {
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    let ok = false;
    let errorMsg = "";

    try {
      if (dl.channel === "web_push") {
        const sub = dl.payload.subscription as PushSubscriptionRecord | undefined;
        const pushPayload = dl.payload.payload as WebPushPayload | undefined;
        const vapid = resolveVapidConfig(this.env);
        if (!sub || !pushPayload || !vapid) {
          errorMsg = "missing_subscription_or_vapid";
        } else {
          const outcome = await dispatchWebPushBatch(
            [sub],
            pushPayload,
            vapid,
            this.fetchImpl,
          );
          if (outcome.expired_endpoints.length > 0) {
            await this.pruneExpiredSubscriptions(outcome.expired_endpoints);
            ok = true;
          } else if (outcome.delivered > 0) {
            ok = true;
          } else {
            errorMsg = outcome.failures[0]?.error ?? "push_retry_failed";
          }
        }
      } else if (dl.channel === "alert_webhook") {
        const url = typeof dl.payload.url === "string" ? dl.payload.url : "";
        if (!url) {
          errorMsg = "missing_webhook_url";
        } else {
          const res = await this.fetchImpl(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(dl.payload.alert ?? dl.payload),
          });
          ok = res.ok;
          if (!ok) errorMsg = `HTTP ${res.status}`;
        }
      } else {
        errorMsg = `unsupported_channel:${dl.channel}`;
      }
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
    }

    if (ok) {
      this.sql.exec(
        `UPDATE fleet_dead_letters
         SET status = 'delivered', attempts = attempts + 1, updated_at = ?, next_attempt_at = NULL
         WHERE id = ?`,
        nowIso,
        dl.id,
      );
      return "delivered";
    }

    const nextAttempts = dl.attempts + 1;
    if (nextAttempts >= dl.max_attempts) {
      this.sql.exec(
        `UPDATE fleet_dead_letters
         SET status = 'dead_letter', attempts = ?, last_error = ?, next_attempt_at = NULL,
             dead_lettered_at = ?, updated_at = ?
         WHERE id = ?`,
        nextAttempts,
        errorMsg.slice(0, 500),
        nowIso,
        nowIso,
        dl.id,
      );
      this.appendEvent("dead_letter_terminal", {
        id: dl.id,
        channel: dl.channel,
        dedupe_key: dl.dedupe_key,
        attempts: nextAttempts,
        last_error: errorMsg.slice(0, 200),
      });
      return "dead_letter";
    }

    const backoffMs = Math.min(300_000, 15_000 * 2 ** (nextAttempts - 1));
    const nextIso = new Date(nowMs + backoffMs).toISOString();
    this.sql.exec(
      `UPDATE fleet_dead_letters
       SET status = 'pending', attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ?
       WHERE id = ?`,
      nextAttempts,
      errorMsg.slice(0, 500),
      nextIso,
      nowIso,
      dl.id,
    );
    return "pending";
  }

  private rowToAlert(r: Record<string, unknown>): FleetAlertRecord {
    return {
      id: String(r.id),
      dedupe_key: String(r.dedupe_key),
      host: String(r.host),
      alert_key: String(r.alert_key),
      severity: String(r.severity) as "warning" | "critical",
      summary: String(r.summary),
      details: r.details_json
        ? (JSON.parse(String(r.details_json)) as Record<string, unknown>)
        : {},
      status: String(r.status) as "open" | "resolved",
      push_status: r.push_status ? String(r.push_status) : null,
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
      resolved_at: r.resolved_at ? String(r.resolved_at) : null,
    };
  }

  private getAlertById(id: string): FleetAlertRecord | null {
    const row = this.sql
      .exec(`SELECT * FROM fleet_alerts WHERE id = ?`, id)
      .toArray()[0] as Record<string, unknown> | undefined;
    return row ? this.rowToAlert(row) : null;
  }

  private rowToDeadLetter(r: Record<string, unknown>): FleetDeadLetterRecord {
    return {
      id: String(r.id),
      channel: String(r.channel) as FleetDeadLetterRecord["channel"],
      dedupe_key: String(r.dedupe_key),
      payload: r.payload_json
        ? (JSON.parse(String(r.payload_json)) as Record<string, unknown>)
        : {},
      status: String(r.status) as FleetDeadLetterRecord["status"],
      attempts: Number(r.attempts ?? 0),
      max_attempts: Number(r.max_attempts ?? DEFAULT_DEAD_LETTER_MAX_ATTEMPTS),
      last_error: r.last_error ? String(r.last_error) : null,
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
      next_attempt_at: r.next_attempt_at ? String(r.next_attempt_at) : null,
      dead_lettered_at: r.dead_lettered_at ? String(r.dead_lettered_at) : null,
    };
  }

  private getDeadLetterById(id: string): FleetDeadLetterRecord | null {
    const row = this.sql
      .exec(`SELECT * FROM fleet_dead_letters WHERE id = ?`, id)
      .toArray()[0] as Record<string, unknown> | undefined;
    return row ? this.rowToDeadLetter(row) : null;
  }

  listAlerts(status?: string): FleetAlertRecord[] {
    const rows = status
      ? (this.sql
          .exec(
            `SELECT * FROM fleet_alerts WHERE status = ? ORDER BY updated_at DESC LIMIT 100`,
            status,
          )
          .toArray() as Array<Record<string, unknown>>)
      : (this.sql
          .exec(`SELECT * FROM fleet_alerts ORDER BY updated_at DESC LIMIT 100`)
          .toArray() as Array<Record<string, unknown>>);
    return rows.map((r) => this.rowToAlert(r));
  }

  listDeadLetters(status?: string): FleetDeadLetterRecord[] {
    const rows = status
      ? (this.sql
          .exec(
            `SELECT * FROM fleet_dead_letters WHERE status = ? ORDER BY updated_at DESC LIMIT 100`,
            status,
          )
          .toArray() as Array<Record<string, unknown>>)
      : (this.sql
          .exec(`SELECT * FROM fleet_dead_letters ORDER BY updated_at DESC LIMIT 100`)
          .toArray() as Array<Record<string, unknown>>);
    return rows.map((r) => this.rowToDeadLetter(r));
  }

  getStatusSnapshot() {
    const hosts = this.sql
      .exec(`SELECT * FROM fleet_hosts ORDER BY host ASC`)
      .toArray() as Array<Record<string, unknown>>;
    const openAlerts = this.listAlerts("open");
    const deadLetters = this.listDeadLetters();
    return {
      ok: true,
      service: "fleet-brain-do",
      storage_class: "plain-durable-object-sqlite-10gb",
      hosts: hosts.map((h) => ({
        host: String(h.host),
        provider: String(h.provider),
        region: h.region ? String(h.region) : null,
        stale_after_ms: Number(h.stale_after_ms),
        last_seen_at: String(h.last_seen_at),
        healthy: Boolean(h.healthy),
        metrics: JSON.parse(String(h.metrics_json ?? "{}")) as Record<
          string,
          unknown
        >,
      })),
      open_alerts: openAlerts,
      dead_letters: {
        pending: deadLetters.filter((d) => d.status === "pending").length,
        dead_letter: deadLetters.filter((d) => d.status === "dead_letter").length,
        delivered: deadLetters.filter((d) => d.status === "delivered").length,
      },
    };
  }

  override async alarm(): Promise<void> {
    await this.runHeartbeatTick();
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    try {
      if (method === "GET" && url.pathname === "/internal/healthz") {
        const status = this.getStatusSnapshot();
        return jsonResponse({
          ok: true,
          service: "fleet-brain-do",
          storage_class: "plain-durable-object-sqlite-10gb",
          hosts_count: status.hosts.length,
          open_alerts_count: status.open_alerts.length,
          dead_letter_count: status.dead_letters.dead_letter,
        });
      }

      if (
        method === "GET" &&
        (url.pathname === "/api/fleet/status" ||
          url.pathname === "/api/fleet/summary")
      ) {
        return jsonResponse(this.getStatusSnapshot());
      }

      if (method === "POST" && url.pathname === "/api/fleet/vitals") {
        const body = (await request.json()) as VitalsInput;
        const res = await this.ingestVitals(body);
        return jsonResponse(res, 200);
      }

      if (method === "POST" && url.pathname === "/api/fleet/tick") {
        const res = await this.runHeartbeatTick();
        return jsonResponse(res, 200);
      }

      if (method === "GET" && url.pathname === "/api/fleet/alerts") {
        const status = url.searchParams.get("status") ?? undefined;
        return jsonResponse({ alerts: this.listAlerts(status) });
      }

      if (method === "GET" && url.pathname === "/api/fleet/dead-letters") {
        const status = url.searchParams.get("status") ?? undefined;
        return jsonResponse({ dead_letters: this.listDeadLetters(status) });
      }

      const retryMatch = /^\/api\/fleet\/dead-letters\/([^/]+)\/retry$/.exec(
        url.pathname,
      );
      if (method === "POST" && retryMatch?.[1]) {
        const dl = this.getDeadLetterById(retryMatch[1]);
        if (!dl) {
          return jsonResponse(
            {
              error: "not_found",
              message: `Dead letter not found: ${retryMatch[1]}`,
            },
            404,
          );
        }
        const outcome = await this.retryDeadLetterRecord({
          ...dl,
          attempts: Math.min(dl.attempts, dl.max_attempts - 1),
        });
        return jsonResponse({
          ok: true,
          outcome,
          dead_letter: this.getDeadLetterById(dl.id),
        });
      }

      if (method === "POST" && url.pathname === "/api/push/send") {
        const body = PushSendSchema.parse(await request.json());
        const batch = await this.sendWebPush(body);
        return jsonResponse({ ok: true, result: batch }, 200);
      }

      return jsonResponse(
        {
          error: "not_found",
          message: `Unknown FleetBrainDO route: ${method} ${url.pathname}`,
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
          error: "fleet_internal_error",
          message: err instanceof Error ? err.message : String(err),
        },
        500,
      );
    }
  }
}
