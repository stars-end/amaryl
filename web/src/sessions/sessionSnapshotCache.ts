/**
 * Bounded IndexedDB cache for the last viewed OpenCode session snapshots.
 *
 * Painted stale-while-revalidate on a cold PWA/cellular launch before the SSE
 * snapshot arrives, then merged with the live snapshot. Entries are capped to
 * the most recent SNAPSHOT_CACHE_LIMIT sessions, stripped of optimistic
 * messages and any credential-shaped fields, and every IndexedDB failure is
 * non-fatal (the pane simply waits for its live snapshot).
 */
import type { OpenCodeSessionSnapshot } from '../types'

export const SNAPSHOT_CACHE_DB = 'amaryl-session-cache'
export const SNAPSHOT_CACHE_STORE = 'snapshots'
export const SNAPSHOT_CACHE_LIMIT = 24

/** Bounded to 20-30 recently viewed sessions. */
export function clampSnapshotCacheLimit(limit: number): number {
  if (!Number.isFinite(limit)) return SNAPSHOT_CACHE_LIMIT
  return Math.min(30, Math.max(20, Math.trunc(limit)))
}

export interface SnapshotCacheRecord {
  key: string
  session_id: string
  server: string
  saved_at: number
  snapshot: OpenCodeSessionSnapshot
}

export function sessionSnapshotKey(sessionId: string, server: string): string {
  const cleanId = (sessionId || '').trim()
  const cleanServer = (server || '').trim() || 'local'
  return `${cleanId}:${cleanServer}`
}

const SECRET_KEY_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|credential|credentials|bearer|passphrase|private[_-]?key|web[_-]?session[_-]?password|password[_-]?ref)$/i

const SNAPSHOT_FIELDS = [
  'session_id',
  'server',
  'title',
  'cwd',
  'agent',
  'state',
  'error',
  'model',
  'cost',
  'tokens',
  'updated_at',
  'messages',
  'permissions',
  'has_more',
  'cursor',
] as const

function isSecretKey(key: string): boolean {
  return SECRET_KEY_RE.test(key)
}

function cleanseValue(value: unknown, depth = 0): unknown {
  if (depth > 32) return undefined
  if (value === null || value === undefined) return value ?? undefined
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => cleanseValue(item, depth + 1)).filter((item) => item !== undefined)
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretKey(key)) continue
      const cleaned = cleanseValue(item, depth + 1)
      if (cleaned !== undefined) out[key] = cleaned
    }
    return out
  }
  return undefined
}

/** Whitelist + recursive credential strip + optimistic-message removal. */
export function sanitizeSessionSnapshotForCache(raw: unknown): OpenCodeSessionSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const source = raw as Record<string, unknown>
  if (typeof source.session_id !== 'string' || !source.session_id.trim()) return null

  const out: Record<string, unknown> = {}
  for (const field of SNAPSHOT_FIELDS) {
    if (!(field in source)) continue
    const cleaned = cleanseValue(source[field])
    if (cleaned !== undefined) out[field] = cleaned
  }

  out.session_id = source.session_id.trim()
  out.server = typeof source.server === 'string' && source.server.trim() ? source.server.trim() : 'local'
  out.title = typeof source.title === 'string' ? source.title : ''
  out.cwd = typeof source.cwd === 'string' ? source.cwd : ''
  out.state = typeof source.state === 'string' && source.state ? source.state : 'idle'
  const rawMessages = Array.isArray(out.messages) ? out.messages : []
  const messages = rawMessages
    .filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === 'object' && !Array.isArray(m))
    .filter((m) => m.optimistic !== true && !String(m.id || '').startsWith('opt-'))
  out.messages = messages
  out.permissions = Array.isArray(out.permissions) ? out.permissions : []
  return out as unknown as OpenCodeSessionSnapshot
}

/**
 * Keep the newest `limit` records and evict the rest. `preferredKey` is the
 * entry just written (kept on a saved_at tie so a same-millisecond write can't
 * evict itself).
 */
export function pruneSnapshotRecords(
  records: SnapshotCacheRecord[],
  limit: number = SNAPSHOT_CACHE_LIMIT,
  preferredKey = '',
): { kept: SnapshotCacheRecord[]; evictedKeys: string[] } {
  const cap = Math.max(1, Math.trunc(Number.isFinite(limit) ? limit : SNAPSHOT_CACHE_LIMIT))
  const sorted = [...records].sort((a, b) => {
    if (a.saved_at !== b.saved_at) return a.saved_at - b.saved_at
    if (a.key === preferredKey) return 1
    if (b.key === preferredKey) return -1
    return a.key.localeCompare(b.key)
  })
  const kept = sorted.slice(-cap)
  const keptKeys = new Set(kept.map((r) => r.key))
  return {
    kept,
    evictedKeys: sorted.filter((r) => !keptKeys.has(r.key)).map((r) => r.key),
  }
}

let dbPromise: Promise<IDBDatabase | null> | null = null

function openSnapshotDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve) => {
    try {
      const request = indexedDB.open(SNAPSHOT_CACHE_DB, 1)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(SNAPSHOT_CACHE_STORE)) {
          db.createObjectStore(SNAPSHOT_CACHE_STORE, { keyPath: 'key' })
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
      request.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return dbPromise
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

export async function readCachedSessionSnapshot(
  sessionId: string,
  server: string,
): Promise<OpenCodeSessionSnapshot | null> {
  const key = sessionSnapshotKey(sessionId, server)
  const db = await openSnapshotDb()
  if (!db) return null
  try {
    const tx = db.transaction(SNAPSHOT_CACHE_STORE, 'readonly')
    const req = tx.objectStore(SNAPSHOT_CACHE_STORE).get(key)
    const raw = await new Promise<unknown>((resolve, reject) => {
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    if (!raw || typeof raw !== 'object') return null
    const record = raw as Partial<SnapshotCacheRecord>
    return sanitizeSessionSnapshotForCache(record.snapshot)
  } catch {
    return null
  }
}

export async function writeCachedSessionSnapshot(
  sessionId: string,
  server: string,
  rawSnapshot: unknown,
  limit: number = SNAPSHOT_CACHE_LIMIT,
): Promise<void> {
  const snapshot = sanitizeSessionSnapshotForCache(rawSnapshot)
  if (!snapshot) return
  const key = sessionSnapshotKey(sessionId, server)
  const db = await openSnapshotDb()
  if (!db) return
  try {
    const tx = db.transaction(SNAPSHOT_CACHE_STORE, 'readwrite')
    const store = tx.objectStore(SNAPSHOT_CACHE_STORE)
    const record: SnapshotCacheRecord = {
      key,
      session_id: snapshot.session_id,
      server: snapshot.server,
      saved_at: Date.now(),
      snapshot,
    }
    store.put(record)
    const allReq = store.getAll()
    allReq.onsuccess = () => {
      const rows = Array.isArray(allReq.result) ? (allReq.result as SnapshotCacheRecord[]) : []
      const { evictedKeys } = pruneSnapshotRecords(rows, clampSnapshotCacheLimit(limit), key)
      for (const evictKey of evictedKeys) store.delete(evictKey)
    }
    await txDone(tx)
  } catch {
    // Quota/private-mode failures fall back to waiting for the live snapshot.
  }
}

export async function listCachedSessionSnapshots(): Promise<SnapshotCacheRecord[]> {
  const db = await openSnapshotDb()
  if (!db) return []
  try {
    const tx = db.transaction(SNAPSHOT_CACHE_STORE, 'readonly')
    const req = tx.objectStore(SNAPSHOT_CACHE_STORE).getAll()
    const rows = await new Promise<unknown>((resolve, reject) => {
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    return Array.isArray(rows) ? (rows as SnapshotCacheRecord[]) : []
  } catch {
    return []
  }
}

export async function clearCachedSessionSnapshots(): Promise<void> {
  const db = await openSnapshotDb()
  if (!db) return
  try {
    const tx = db.transaction(SNAPSHOT_CACHE_STORE, 'readwrite')
    tx.objectStore(SNAPSHOT_CACHE_STORE).clear()
    await txDone(tx)
  } catch {
    // ignore
  }
}

/** Test-only reset of the lazily opened connection promise. */
export function _resetSnapshotCacheForTest(): void {
  dbPromise = null
}
