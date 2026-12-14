import { DatabaseSync } from "node:sqlite";

/**
 * Real SQLite-backed implementation of Cloudflare DurableObject `SqlStorage`
 * using Node's built-in `node:sqlite` (`DatabaseSync(":memory:")`).
 * Can be reused across multiple `FounderBoardDO` instances to simulate DO
 * eviction/restart with durable SQLite state intact.
 */
export function createNodeSqlStorage(
  existingDb?: DatabaseSync,
): { sql: SqlStorage; db: DatabaseSync } {
  const db = existingDb ?? new DatabaseSync(":memory:");

  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const trimmed = query.trim();
      const statements = trimmed
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);

      if (statements.length > 1 && bindings.length === 0) {
        db.exec(query);
        return makeCursor([]);
      }

      const stmt = db.prepare(trimmed);
      const isSelect = /^(SELECT|PRAGMA|WITH)\b/i.test(trimmed);
      if (isSelect) {
        const rows = stmt.all(...(bindings as never[])) as Array<
          Record<string, unknown>
        >;
        return makeCursor(rows.map((r) => ({ ...r })));
      }
      stmt.run(...(bindings as never[]));
      return makeCursor([]);
    },
    get databaseSize() {
      return 0;
    },
  };

  return { sql: sql as unknown as SqlStorage, db };
}

function makeCursor(rows: Array<Record<string, unknown>>) {
  return {
    toArray() {
      return rows;
    },
    one() {
      if (rows.length === 0) {
        throw new Error("Expected one row from SQL query, got 0");
      }
      return rows[0];
    },
    *[Symbol.iterator]() {
      for (const row of rows) {
        yield row;
      }
    },
    rowsRead: rows.length,
    rowsWritten: 0,
    columnNames: rows[0] ? Object.keys(rows[0]) : [],
  };
}

export interface MockWebSocket {
  sent: string[];
  closed: boolean;
  closeCode?: number;
  closeReason?: string;
  attachment?: unknown;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export function createMockWebSocket(): MockWebSocket {
  const ws: MockWebSocket = {
    sent: [],
    closed: false,
    send(data: string | ArrayBuffer) {
      ws.sent.push(
        typeof data === "string" ? data : new TextDecoder().decode(data),
      );
    },
    close(code?: number, reason?: string) {
      ws.closed = true;
      ws.closeCode = code;
      ws.closeReason = reason;
    },
    serializeAttachment(value: unknown) {
      ws.attachment = value;
    },
    deserializeAttachment() {
      return ws.attachment;
    },
  };
  return ws;
}

export function createMockDurableObjectState(existingDb?: DatabaseSync) {
  const { sql, db } = createNodeSqlStorage(existingDb);
  const sockets: MockWebSocket[] = [];
  let autoResponse: unknown = null;
  const alarms: number[] = [];

  const state = {
    exports: {},
    props: {},
    id: { toString: () => "do-founder-board-test-id" },
    storage: {
      sql,
      async setAlarm(scheduledTime: number | Date) {
        alarms.push(
          scheduledTime instanceof Date
            ? scheduledTime.getTime()
            : scheduledTime,
        );
      },
      async getAlarm() {
        return alarms.at(-1) ?? null;
      },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      return fn();
    },
    acceptWebSocket(ws: MockWebSocket) {
      sockets.push(ws);
    },
    getWebSockets() {
      return sockets.filter((s) => !s.closed);
    },
    setWebSocketAutoResponse(pair: unknown) {
      autoResponse = pair;
    },
    getWebSocketAutoResponse() {
      return autoResponse;
    },
    waitUntil(_p: Promise<unknown>) {},
    // Test helpers
    _db: db,
    _sockets: sockets,
    _alarms: alarms,
  };

  return state as unknown as DurableObjectState & {
    _db: DatabaseSync;
    _sockets: MockWebSocket[];
    _alarms: number[];
  };
}
