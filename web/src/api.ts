import type {
  AgyAccountsResponse,
  AgyMessagesPage,
  AgySavedConversation,
  AgySchedule,
  AgySessionSnapshot,
  AgySessionsSummary,
  AcceptedOutcomeRow,
  BeadActionParams,
  BoardResponse,
  TelemetryExport,
  TelemetryStatus,
  CfHarnessPromptResponse,
  CfHarnessSnippet,
  CfHarnessSnippetRunResponse,
  CfHarnessSnapshot,
  CfHarnessTargetsResponse,
  DetailResponse,
  EvalsResponse,
  EvalsWindow,
  ShippingSpeedResponse,
  FleetActivityResponse,
  HealthResponse,
  HostStatusResponse,
  OpenCodeMessage,
  OpenCodeSessionAsset,
  OpenCodeSessionAssetPage,
  OpenCodeSessionSnapshot,
  PushSubscriptionPublic,
  PushSubscriptionsResponse,
  PushTestResponse,
  PushVapidKeyResponse,
  QueueResponse,
  ReviewTargetsResponse,
  RexPairingInfo,
  ScopesResponse,
  SoftAlert,
  StrategyIndexResponse,
  StrategyOverviewResponse,
  StrategyTopicResponse,
  UsageResponse,
  WorkResponse,
  WorkspaceSnapshotResponse,
} from './types'
import type { SpeedWindow } from './views/fleetSpeedModel'
import { buildBeadActionCanonicalPayload } from './hooks/beadActionModel.ts'
import { NOT_NEEDED_LABEL, type NotNeededResult } from './lib/notNeededModel.ts'
import type { ArtifactManifest } from './lib/artifactsGallery.ts'
import { parsePrStatus, type PrLiveStatus } from './lib/reviewVerdict.ts'


export { buildBeadActionCanonicalPayload }

function b64uToBuf(b64u: string): ArrayBuffer {
  const pad = '='.repeat((4 - (b64u.length % 4)) % 4)
  const b64 = (b64u + pad).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(b64)
  const arr = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) arr[i] = raw.charCodeAt(i)
  return arr.buffer
}

function bufToB64u(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  let str = ''
  for (let i = 0; i < bytes.length; i += 1) str += String.fromCharCode(bytes[i])
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function compareCodePoints(a: string, b: string): number {
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i)!
    const cb = b.codePointAt(j)!
    if (ca !== cb) return ca < cb ? -1 : 1
    i += ca > 0xffff ? 2 : 1
    j += cb > 0xffff ? 2 : 1
  }
  return a.length - b.length
}

export function stableJson(value: unknown): string {
  if (value === null || value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return 'null'
  }
  if (typeof value === 'object') {
    const maybeJson = value as { toJSON?: unknown }
    if (typeof maybeJson.toJSON === 'function') {
      return stableJson((maybeJson as { toJSON: () => unknown }).toJSON())
    }
    if (Array.isArray(value)) {
      return `[${value.map(stableJson).join(',')}]`
    }
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined && typeof v !== 'function' && typeof v !== 'symbol')
      .sort(([a], [b]) => compareCodePoints(a, b))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export async function sha256Payload(payload: Record<string, unknown>): Promise<string> {
  const data = new TextEncoder().encode(stableJson(payload))
  const digest = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export const BUILD_STALE_EVENT = 'amaryl:build-stale'

let cachedClientBuildId: string | null = null
let notifiedStaleBuild = false

export function getClientBuildId(): string {
  if (cachedClientBuildId !== null) return cachedClientBuildId
  if (typeof document === 'undefined') return ''
  const raw = document.querySelector('meta[name="amaryl-build"]')?.getAttribute('content')?.trim() || ''
  cachedClientBuildId = raw && raw !== '__AMARYL_BUILD__' ? raw : ''
  return cachedClientBuildId
}

export function observeServerBuildHeader(serverBuild: string | null | undefined): boolean {
  const latest = (serverBuild || '').trim()
  const current = getClientBuildId()
  if (!latest || !current || latest === current) return false
  if (!notifiedStaleBuild && typeof window !== 'undefined') {
    notifiedStaleBuild = true
    window.dispatchEvent(new CustomEvent(BUILD_STALE_EVENT, { detail: { current, latest } }))
  }
  return true
}

export function _resetBuildMismatchForTest(): void {
  cachedClientBuildId = null
  notifiedStaleBuild = false
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<{ status: number; data: T }> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  })
  observeServerBuildHeader(res.headers.get('X-Amaryl-Build'))
  const text = await res.text()
  let parsed: unknown = {}
  try {
    parsed = text ? JSON.parse(text) : {}
  } catch {
    parsed = { detail: text || res.statusText }
  }
  return { status: res.status, data: parsed as T }
}

// A deploy restarts Amaryl in about 3 seconds; the proxy answers 502 meanwhile. Reads and
// passkey challenges wait that out quietly instead of showing an error for a blip.
const TRANSIENT = new Set([502, 503, 504])
const RETRY_BUDGET_MS = 8000
// The bare global, not `window.setTimeout`: identical in the browser, and it keeps a
// retried read from throwing a raw ReferenceError wherever there is no `window`.
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function fetchRetry<T>(url: string, init?: RequestInit): Promise<{ status: number; data: T }> {
  const start = Date.now()
  let delay = 400
  for (;;) {
    const spent = Date.now() - start
    try {
      const res = await fetchJson<T>(url, init)
      if (!TRANSIENT.has(res.status) || spent + delay > RETRY_BUDGET_MS) return res
    } catch (err) {
      if (spent + delay > RETRY_BUDGET_MS) throw new Error(UNREACHABLE, { cause: err })
    }
    await wait(delay)
    delay = Math.min(delay * 2, 2000)
  }
}

export const UNREACHABLE = 'Amaryl is not answering. It may be restarting.'

/** A failed API read, carrying the HTTP status so callers can treat 404 as empty. */
export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

/** A readable message for a failed read: never a raw proxy page. */
function failure(status: number, detail: string | undefined, what: string): ApiError {
  if (TRANSIENT.has(status)) return new ApiError(status, UNREACHABLE)
  return new ApiError(status, detail || `${what} (${status})`)
}

export async function getQueue(): Promise<QueueResponse> {
  const { status, data } = await fetchRetry<QueueResponse & { detail?: string }>('/api/queue')
  if (status >= 400) throw failure(status, data.detail, 'Failed to load queue')
  return data
}

export async function getHealth(): Promise<HealthResponse> {
  const { status, data } = await fetchRetry<HealthResponse & { detail?: string }>('/api/health', {
    cache: 'no-store',
  })
  if (status >= 400) throw failure(status, data.detail, 'Failed to load health')
  return data
}

// --- Local-only UI telemetry ---

export async function getTelemetryStatus(): Promise<TelemetryStatus> {
  const { status, data } = await fetchRetry<TelemetryStatus & { detail?: string }>('/api/ui-telemetry', {
    cache: 'no-store',
  })
  if (status >= 400) throw failure(status, data.detail, 'Failed to load telemetry status')
  return data
}

export async function exportTelemetry(): Promise<TelemetryExport> {
  const { status, data } = await fetchRetry<TelemetryExport & { detail?: string }>('/api/ui-telemetry/export', {
    cache: 'no-store',
  })
  if (status >= 400) throw failure(status, data.detail, 'Failed to export telemetry')
  return data
}

export async function wipeTelemetry(): Promise<{ ok: boolean; deleted: number }> {
  const { status, data } = await fetchRetry<{ ok: boolean; deleted: number } & { detail?: string }>(
    '/api/ui-telemetry',
    { method: 'DELETE' },
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to wipe telemetry')
  return data
}

export async function fetchAlerts(): Promise<SoftAlert[]> {
  const { status, data } = await fetchRetry<{ alerts?: SoftAlert[]; detail?: string }>('/api/alerts')
  if (status >= 400) throw failure(status, data.detail, 'Failed to load alerts')
  return Array.isArray(data.alerts) ? data.alerts : []
}

export async function resolveAlert(
  key: string,
  reason = '',
): Promise<{ ok: boolean; alert?: SoftAlert | null; alerts?: SoftAlert[] }> {
  const cleanKey = key.trim()
  const cleanReason = reason.trim()
  const url = `/api/alerts/${encodeURIComponent(cleanKey)}/resolve`
  const first = await fetchJson<{
    ok?: boolean
    alert?: SoftAlert | null
    alerts?: SoftAlert[]
    detail?: string
  }>(url, {
    method: 'POST',
    body: JSON.stringify(cleanReason ? { reason: cleanReason } : {}),
  })
  if (first.status === 403 && String(first.data.detail || '').toLowerCase().includes('webauthn')) {
    const auth = await signWriteChallenge('alert_resolve', cleanKey, {
      key: cleanKey,
      reason: cleanReason,
    })
    const retried = await fetchJson<{
      ok?: boolean
      alert?: SoftAlert | null
      alerts?: SoftAlert[]
      detail?: string
    }>(url, {
      method: 'POST',
      body: JSON.stringify({
        reason: cleanReason,
        challenge_id: auth.challenge_id,
        webauthn: auth.webauthn,
      }),
    })
    if (retried.status >= 400 || retried.data.ok === false) {
      throw new Error(retried.data.detail || `Failed to resolve alert (${retried.status})`)
    }
    return {
      ok: Boolean(retried.data.ok),
      alert: retried.data.alert,
      alerts: Array.isArray(retried.data.alerts) ? retried.data.alerts : undefined,
    }
  }
  if (first.status >= 400 || first.data.ok === false) {
    throw new Error(first.data.detail || `Failed to resolve alert (${first.status})`)
  }
  return {
    ok: Boolean(first.data.ok),
    alert: first.data.alert,
    alerts: Array.isArray(first.data.alerts) ? first.data.alerts : undefined,
  }
}

export interface PairTarget { key: string; label: string }

export async function getPairTargets(): Promise<PairTarget[]> {
  const { status, data } = await fetchJson<{ targets: PairTarget[]; detail?: string }>('/api/pair-targets')
  if (status >= 400 || !Array.isArray(data.targets)) throw new Error('Could not read available pairs. Close this panel and try again.')
  return data.targets
}

/** Fetch ephemeral Rex pairing info on demand; never cache it and never surface raw server detail. */
export async function getRexPairing(): Promise<RexPairingInfo> {
  const { status, data } = await fetchJson<RexPairingInfo & { detail?: string }>('/api/rex/pairing', {
    cache: 'no-store',
  })
  if (status >= 400) {
    throw new ApiError(status, 'Could not reach the Rex server. Check that Rex is running and try again.')
  }
  return data
}

export async function launchPair(target: string): Promise<string> {
  const auth = await signWriteChallenge('pair_launch', '', { target })
  const { status, data } = await fetchJson<{ ok?: boolean; message?: string }>('/api/pair-launch', {
    method: 'POST', body: JSON.stringify({ target, ...auth }),
  })
  if (status >= 400 || !data.ok) throw new Error(data.message || 'Pair was not confirmed. Check the Rex session list before trying again.')
  return data.message || 'Pair started in Rex.'
}

export async function restartOpencode(): Promise<string> {
  const auth = await signWriteChallenge('opencode_restart', '', { restart: 'opencode' })
  const { status, data } = await fetchJson<{ ok?: boolean; message?: string; detail?: string }>('/api/opencode-restart', {
    method: 'POST', body: JSON.stringify(auth),
  })
  if (status >= 400 || !data.ok) throw new Error(data.message || data.detail || `Restart failed (${status})`)
  return data.message || 'Restarting OpenCode.'
}

export async function getWork(): Promise<WorkResponse> {
  const { status, data } = await fetchRetry<WorkResponse & { detail?: string }>('/api/work')
  if (status >= 400) throw failure(status, data.detail, 'Failed to load work')
  return data
}

export async function getBoard(): Promise<BoardResponse> {
  const { status, data } = await fetchRetry<BoardResponse & { detail?: string }>('/api/board')
  if (status >= 400) throw failure(status, data.detail, 'Failed to load board')
  return data
}

// --- Read-only Strategy destination (GET only; live state is never cached) ---

export async function getStrategyOverview(): Promise<StrategyOverviewResponse> {
  const { status, data } = await fetchRetry<StrategyOverviewResponse & { detail?: string }>('/api/strategy/overview', {
    cache: 'no-store',
  })
  if (status >= 400) throw failure(status, data.detail, 'Failed to load strategy overview')
  return data
}

export async function getStrategyTopic(issueId: string, sinceRevision?: number): Promise<StrategyTopicResponse> {
  const query = new URLSearchParams()
  if (typeof sinceRevision === 'number' && Number.isFinite(sinceRevision) && sinceRevision >= 0)
    query.set('since_revision', String(Math.trunc(sinceRevision)))
  const qs = query.toString()
  const { status, data } = await fetchRetry<StrategyTopicResponse & { detail?: string }>(
    `/api/strategy/topics/${encodeURIComponent(issueId)}${qs ? `?${qs}` : ''}`,
    { cache: 'no-store' },
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to load strategy topic')
  return data
}

export async function getStrategyIndex(): Promise<StrategyIndexResponse> {
  const { status, data } = await fetchRetry<StrategyIndexResponse & { detail?: string }>('/api/strategy/index', {
    cache: 'no-store',
  })
  if (status >= 400) throw failure(status, data.detail, 'Failed to load strategy decisions index')
  return data
}
// --- Paired Strategy workspace (opaque handles only; private destination/setup) ---

const STRATEGY_SESSION_HANDLE_RE = /^sh1_[0-9a-f]{32}$/
const STRATEGY_HANDOFF_KEY_RE = /^hk1_[0-9a-f]{32}$/
const STRATEGY_BLOB_HANDLE_RE = /^bh1_[0-9a-f]{32}$/
const STRATEGY_PERMISSION_HANDLE_RE = /^pm1_[0-9a-f]{32}$/

/** True when `value` is an opaque Strategy session handle (`sh1_…`), never a native id. */
export function isStrategySessionHandle(value: unknown): value is string {
  return typeof value === 'string' && STRATEGY_SESSION_HANDLE_RE.test(value)
}

/** True when `value` is an opaque Strategy permission handle (`pm1_…`). */
export function isStrategyPermissionHandle(value: unknown): value is string {
  return typeof value === 'string' && STRATEGY_PERMISSION_HANDLE_RE.test(value)
}

/** True when `value` is an opaque Strategy handoff/share key (`hk1_…`). */
export function isStrategyHandoffKey(value: unknown): value is string {
  return typeof value === 'string' && STRATEGY_HANDOFF_KEY_RE.test(value)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function wsString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function wsStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function wsStringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!isPlainRecord(value)) return out
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') out[key] = entry
  }
  return out
}

function wsPlainMap(value: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!isPlainRecord(value)) return out
  for (const [key, entry] of Object.entries(value)) out[key] = entry
  return out
}

export interface StrategyWorkspaceClient {
  id: string
  label: string
  participant: string
  display: string
  app: string
  capability: string
  reason: string
}

export interface StrategyWorkspaceSetup {
  client: string
  project: string
  destination: string
  participant: string
  display: string
  app: string
  mode: string
  session_handle: string
  handoff_key: string
  title: string
  imported: boolean
  native_only: boolean
  reason: string
  source: Record<string, unknown>
  coverage: Record<string, unknown>
  omissions: string[]
  no_sync_notice: string
  updated_at: string
  preferred: boolean
}

export interface StrategyWorkspaceShortcut {
  id: string
  client: string
  title: string
  app: string
  original_handle: string
  created_at: string
  verified: boolean
}

export interface StrategyWorkspaceAuthorship {
  participant: string
  display: string
  client: string
  title: string
  session_handle: string
  replaced_at: string
  replaced_by: string
  source: Record<string, unknown>
  origin: string
}

export interface StrategyWorkspaceProject {
  id: string
  label: string
  selected: boolean
  setups: Record<string, StrategyWorkspaceSetup>
  preferred: Record<string, string>
  shortcuts: StrategyWorkspaceShortcut[]
  authorship: StrategyWorkspaceAuthorship[]
}

export interface StrategyWorkspaceSnapshot {
  ok: boolean
  revision: string
  selected_project: string
  projects: StrategyWorkspaceProject[]
  clients: StrategyWorkspaceClient[]
  available: boolean
  reason: string
  no_sync_notice: string
  omissions: string[]
  /** Accepted outcomes with independent per-reader states (Urgent and High rows included). */
  accepted_outcomes?: AcceptedOutcomeRow[]
}

export interface StrategyOriginal {
  handle: string
  client: string
  app: string
  title: string
  host: string
  verified: boolean
  eligible: boolean
  reason: string
  created_at: string
  updated_at: string
}

export interface StrategyOriginalList {
  ok: boolean
  available: boolean
  originals: StrategyOriginal[]
  revision: string
  reason: string
  message: string
}

export interface StrategyHandoffMessage {
  id: string
  role: string
  text: string
}

export interface StrategyHandoffSnapshot {
  ok: boolean
  kind: string
  client: string
  handoff_key: string
  available: boolean
  reason: string
  state: string
  title: string
  messages: StrategyHandoffMessage[]
  total_messages: number
  window_offset: number
  has_more: boolean
  responding_client: string
  responding_model: string
  imported: boolean
  source: Record<string, unknown>
  coverage: Record<string, unknown>
  omissions: string[]
  no_sync_notice: string
  updated_at: string
}

const STRATEGY_SOURCE_PREFIX = '[source: strategy]\n'

export interface StrategyWorkspaceSupport {
  checked: boolean
  supported: boolean
  snapshot: StrategyWorkspaceSnapshot | null
}

function parseStrategySetup(raw: unknown): StrategyWorkspaceSetup | null {
  if (!isPlainRecord(raw)) return null
  if (!Object.keys(raw).length) return null
  return {
    client: wsString(raw.client),
    project: wsString(raw.project),
    destination: wsString(raw.destination),
    participant: wsString(raw.participant),
    display: wsString(raw.display),
    app: wsString(raw.app),
    mode: wsString(raw.mode),
    session_handle: wsString(raw.session_handle),
    handoff_key: wsString(raw.handoff_key),
    title: wsString(raw.title),
    imported: raw.imported === true,
    native_only: raw.native_only === true,
    reason: wsString(raw.reason),
    source: wsPlainMap(raw.source),
    coverage: wsPlainMap(raw.coverage),
    omissions: wsStringList(raw.omissions),
    no_sync_notice: wsString(raw.no_sync_notice),
    updated_at: wsString(raw.updated_at),
    preferred: raw.preferred === true,
  }
}

function parseStrategyShortcut(raw: unknown): StrategyWorkspaceShortcut | null {
  if (!isPlainRecord(raw) || typeof raw.id !== 'string' || !raw.id) return null
  return {
    id: raw.id,
    client: wsString(raw.client),
    title: wsString(raw.title),
    app: wsString(raw.app),
    original_handle: wsString(raw.original_handle),
    created_at: wsString(raw.created_at),
    verified: raw.verified !== false,
  }
}

function parseStrategyAuthorship(raw: unknown): StrategyWorkspaceAuthorship | null {
  if (!isPlainRecord(raw)) return null
  return {
    participant: wsString(raw.participant),
    display: wsString(raw.display),
    client: wsString(raw.client),
    title: wsString(raw.title),
    session_handle: wsString(raw.session_handle),
    replaced_at: wsString(raw.replaced_at),
    replaced_by: wsString(raw.replaced_by),
    source: wsPlainMap(raw.source),
    origin: wsString(raw.origin) || 'replaced',
  }
}

function parseStrategyOriginal(raw: unknown): StrategyOriginal | null {
  if (!isPlainRecord(raw) || typeof raw.handle !== 'string' || !raw.handle) return null
  return {
    handle: raw.handle,
    client: wsString(raw.client),
    app: wsString(raw.app),
    title: wsString(raw.title),
    host: wsString(raw.host),
    verified: raw.verified !== false,
    eligible: raw.eligible !== false,
    reason: wsString(raw.reason),
    created_at: wsString(raw.created_at),
    updated_at: wsString(raw.updated_at),
  }
}

function finiteNumber(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null
}

export function parseStrategyHandoffSnapshot(raw: Record<string, unknown>): StrategyHandoffSnapshot {
  const messages: StrategyHandoffMessage[] = []
  if (Array.isArray(raw.messages)) {
    for (const entry of raw.messages) {
      if (!isPlainRecord(entry)) continue
      const role = wsString(entry.role) || 'assistant'
      let text = wsString(entry.text)
      if (role.trim().toLowerCase() === 'user' && text.startsWith(STRATEGY_SOURCE_PREFIX)) {
        text = text.slice(STRATEGY_SOURCE_PREFIX.length).replace(/^\n+/, '')
      }
      messages.push({
        id: wsString(entry.id) || `m${messages.length + 1}`,
        role,
        text,
      })
    }
  }
  return {
    ok: raw.ok !== false,
    kind: wsString(raw.kind) || 'strategy',
    client: wsString(raw.client) || 'agy',
    handoff_key: wsString(raw.handoff_key),
    available: raw.available === true,
    reason: wsString(raw.reason),
    state: wsString(raw.state),
    title: wsString(raw.title),
    messages,
    total_messages: finiteNumber(raw.total_messages) ?? 0,
    window_offset: finiteNumber(raw.window_offset) ?? 0,
    has_more: raw.has_more === true,
    responding_client: wsString(raw.responding_client),
    responding_model: wsString(raw.responding_model),
    imported: raw.imported === true,
    source: wsPlainMap(raw.source),
    coverage: wsPlainMap(raw.coverage),
    omissions: wsStringList(raw.omissions),
    no_sync_notice: wsString(raw.no_sync_notice),
    updated_at: wsString(raw.updated_at),
  }
}

/** Render coverage disclosure entries, showing unknown values honestly instead of hiding them. */
export function coverageSummary(coverage: Record<string, unknown>): string[] {
  const parts: string[] = []
  for (const [key, value] of Object.entries(coverage)) {
    if (value === null || value === undefined) parts.push(`${key}: unknown`)
    else if (typeof value === 'string' && value.trim()) parts.push(`${key}: ${value.trim()}`)
    else if (typeof value === 'number' || typeof value === 'boolean') parts.push(`${key}: ${String(value)}`)
    else if (Array.isArray(value)) {
      const items = value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      if (items.length) parts.push(`${key}: ${items.join(', ')}`)
    }
  }
  return parts
}

/** Compact timestamp for same-title original conversation pickers. */
export function formatStrategyTimestamp(value: string): string {
  const raw = (value || '').trim()
  if (!raw) return ''
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/)
  return match ? `${match[1]} ${match[2]}` : raw
}

function messageAbsoluteIndex(id: string): number | null {
  const match = /^m(\d+)$/.exec(id)
  if (!match) return null
  const value = Number(match[1])
  return Number.isFinite(value) && value > 0 ? value : null
}

/**
 * Merge a fresh snapshot window with already-loaded earlier pages by stable message id.
 * Earlier pages are preserved while the tail stays in sync with live updates.
 */
export function mergeAgySnapshot(
  prev: StrategyHandoffSnapshot | null,
  next: StrategyHandoffSnapshot,
): StrategyHandoffSnapshot {
  if (!prev || prev.handoff_key !== next.handoff_key) return next
  const byId = new Map<string, StrategyHandoffMessage>()
  for (const message of prev.messages) byId.set(message.id, message)
  for (const message of next.messages) byId.set(message.id, message)
  const merged = Array.from(byId.values()).sort((a, b) => {
    const ai = messageAbsoluteIndex(a.id)
    const bi = messageAbsoluteIndex(b.id)
    if (ai != null && bi != null && ai !== bi) return ai - bi
    return 0
  })
  if (!merged.length) return next
  let earliest = Number.POSITIVE_INFINITY
  for (const message of merged) {
    const idx = messageAbsoluteIndex(message.id)
    if (idx != null && idx - 1 < earliest) earliest = idx - 1
  }
  if (!Number.isFinite(earliest)) earliest = Math.min(prev.window_offset, next.window_offset)
  const windowOffset = Math.max(0, earliest)
  const hasMore = windowOffset > 0 || (next.has_more && windowOffset === next.window_offset)
  return {
    ...next,
    messages: merged,
    total_messages: Math.max(next.total_messages, prev.total_messages, merged.length),
    window_offset: windowOffset,
    has_more: hasMore,
  }
}

function apiStringList(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() ? [value.trim()] : []
  if (!Array.isArray(value)) return []
  return value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
}

function apiStringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!isPlainRecord(value)) return out
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string' && entry.trim()) out[key] = entry.trim()
  }
  return out
}

/** Normalize accepted-outcome rows from board, overview and workspace payloads. */
export function parseAcceptedOutcomeRows(raw: unknown): AcceptedOutcomeRow[] {
  const rows = Array.isArray(raw) ? raw : []
  const out: AcceptedOutcomeRow[] = []
  for (const entry of rows) {
    if (!isPlainRecord(entry)) continue
    const outcomeKey = wsString(entry.outcome_key) || wsString(entry.key) || wsString(entry.bead)
    if (!outcomeKey) continue
    out.push({
      outcome_key: outcomeKey,
      key: outcomeKey,
      bead: wsString(entry.bead) || outcomeKey,
      ...(typeof entry.title === 'string' && entry.title.trim() ? { title: entry.title.trim() } : {}),
      mode: wsString(entry.mode),
      acceptor: wsString(entry.acceptor),
      build: wsString(entry.build),
      requested: wsString(entry.requested),
      delivered: wsString(entry.delivered),
      evidence: apiStringList(entry.evidence),
      implications: apiStringList(entry.implications),
      notify_roles: apiStringList(entry.notify_roles),
      notify_consent: entry.notify_consent === true,
      auto_assess: entry.auto_assess === true,
      actor: wsString(entry.actor),
      model: wsString(entry.model),
      at: wsString(entry.at),
      revision: typeof entry.revision === 'number' && Number.isFinite(entry.revision) ? entry.revision : null,
      outcome_spec_ref: wsString(entry.outcome_spec_ref),
      project: wsString(entry.project),
      topic: wsString(entry.topic),
      lifecycle_state: wsString(entry.lifecycle_state) || 'accepted',
      bead_status: wsString(entry.bead_status),
      bead_missing: entry.bead_missing === true,
      read_states: apiStringMap(entry.read_states),
      reviewed_by: apiStringList(entry.reviewed_by),
      review_later_by: apiStringList(entry.review_later_by),
      unread_by: apiStringList(entry.unread_by),
      priority: wsString(entry.priority) || (entry.red_zone === true ? 'urgent' : ''),
      ...(typeof entry.tier === 'string' && entry.tier.trim() ? { tier: entry.tier.trim() } : {}),
      red_zone: entry.red_zone === true,
    })
  }
  return out
}

/** Validate a strategy workspace snapshot from the wire. Returns null on a malformed payload. */
export function parseStrategyWorkspaceSnapshot(raw: unknown): StrategyWorkspaceSnapshot | null {
  if (!isPlainRecord(raw)) return null
  if (typeof raw.revision !== 'string' || !Array.isArray(raw.projects) || !Array.isArray(raw.clients)) return null
  const projects: StrategyWorkspaceProject[] = []
  for (const entry of raw.projects) {
    if (!isPlainRecord(entry) || typeof entry.id !== 'string' || !entry.id) continue
    const setups: Record<string, StrategyWorkspaceSetup> = {}
    const rawSetups = isPlainRecord(entry.setups) ? entry.setups : {}
    for (const [clientId, setupRaw] of Object.entries(rawSetups)) {
      const setup = parseStrategySetup(setupRaw)
      if (setup) setups[clientId] = setup
    }
    const shortcuts: StrategyWorkspaceShortcut[] = []
    for (const shortcutRaw of Array.isArray(entry.shortcuts) ? entry.shortcuts : []) {
      const shortcut = parseStrategyShortcut(shortcutRaw)
      if (shortcut) shortcuts.push(shortcut)
    }
    const authorship: StrategyWorkspaceAuthorship[] = []
    for (const authorshipRaw of Array.isArray(entry.authorship) ? entry.authorship : []) {
      const row = parseStrategyAuthorship(authorshipRaw)
      if (row) authorship.push(row)
    }
    projects.push({
      id: entry.id,
      label: wsString(entry.label) || entry.id,
      selected: entry.selected === true,
      setups,
      preferred: wsStringMap(entry.preferred),
      shortcuts,
      authorship,
    })
  }
  if (!projects.length) return null
  const clients: StrategyWorkspaceClient[] = []
  for (const entry of raw.clients) {
    if (!isPlainRecord(entry) || typeof entry.id !== 'string' || !entry.id) continue
    clients.push({
      id: entry.id,
      label: wsString(entry.label),
      participant: wsString(entry.participant),
      display: wsString(entry.display),
      app: wsString(entry.app),
      capability: wsString(entry.capability),
      reason: wsString(entry.reason),
    })
  }
  return {
    ok: raw.ok !== false,
    revision: raw.revision,
    selected_project: wsString(raw.selected_project),
    projects,
    clients,
    available: raw.available === true,
    reason: wsString(raw.reason),
    no_sync_notice: wsString(raw.no_sync_notice),
    omissions: wsStringList(raw.omissions),
    accepted_outcomes: parseAcceptedOutcomeRows(raw.accepted_outcomes),
  }
}

// The paired strategy snapshot rides along on `/api/workspaces`. The support store
// records whether the server sent it so the workspace never probes strategy routes on
// a server (or fixture) that does not serve them.
let strategyWorkspaceSupport: StrategyWorkspaceSupport = { checked: false, supported: false, snapshot: null }
let strategyWorkspaceSupportKey = ''
const strategyWorkspaceSupportListeners = new Set<() => void>()

function notifyStrategyWorkspaceSupport(next: StrategyWorkspaceSupport): void {
  const key = JSON.stringify(next)
  if (key === strategyWorkspaceSupportKey) return
  strategyWorkspaceSupportKey = key
  strategyWorkspaceSupport = next
  for (const listener of [...strategyWorkspaceSupportListeners]) listener()
}

/** Record whether the `/api/workspaces` payload carried the strategy snapshot. */
export function syncStrategyWorkspaceFromWorkspacesPayload(raw: unknown): void {
  if (!isPlainRecord(raw)) return
  if (!Object.prototype.hasOwnProperty.call(raw, 'strategy_sessions')) {
    notifyStrategyWorkspaceSupport({ checked: true, supported: false, snapshot: null })
    return
  }
  const snapshot = parseStrategyWorkspaceSnapshot(raw.strategy_sessions)
  notifyStrategyWorkspaceSupport({ checked: true, supported: true, snapshot })
}

/** Adopt a snapshot returned by a strategy mutation (or a stale-revision refusal). */
export function adoptStrategyWorkspaceSnapshot(raw: unknown): StrategyWorkspaceSnapshot | null {
  const snapshot = parseStrategyWorkspaceSnapshot(raw)
  if (!snapshot) return null
  notifyStrategyWorkspaceSupport({ checked: true, supported: true, snapshot })
  return snapshot
}

export function getStrategyWorkspaceSupport(): StrategyWorkspaceSupport {
  return strategyWorkspaceSupport
}

export function subscribeStrategyWorkspaceSupport(listener: () => void): () => void {
  strategyWorkspaceSupportListeners.add(listener)
  return () => {
    strategyWorkspaceSupportListeners.delete(listener)
  }
}

export function _resetStrategyWorkspaceSupportForTest(): void {
  strategyWorkspaceSupportKey = ''
  strategyWorkspaceSupport = { checked: false, supported: false, snapshot: null }
  strategyWorkspaceSupportListeners.clear()
}

/** A failed strategy workspace request, carrying its status, error code and payload. */
export class StrategyRequestError extends ApiError {
  readonly code: string
  readonly data: Record<string, unknown>

  constructor(status: number, message: string, code: string, data: Record<string, unknown>) {
    super(status, message)
    this.name = 'StrategyRequestError'
    this.code = code
    this.data = data
  }
}

function strategyErrorText(data: unknown, fallback: string): string {
  if (isPlainRecord(data)) {
    if (typeof data.message === 'string' && data.message.trim()) return data.message
    const err = data.error
    if (typeof err === 'string' && err.trim()) return err
    if (isPlainRecord(err) && typeof err.message === 'string' && err.message.trim()) return err.message
    if (typeof data.detail === 'string' && data.detail.trim()) return data.detail
  }
  return fallback
}

function strategyError(status: number, data: unknown, what: string): StrategyRequestError {
  const row = isPlainRecord(data) ? data : {}
  const code = typeof row.error === 'string' ? row.error : ''
  return new StrategyRequestError(status, strategyErrorText(data, `${what} (${status})`), code, row)
}

async function strategyRead<T>(path: string, what: string): Promise<T> {
  const { status, data } = await fetchRetry<T & Record<string, unknown>>(path, { cache: 'no-store' })
  if (status >= 400) throw strategyError(status, data, what)
  return data as T
}

async function strategyWrite<T>(
  path: string,
  body: Record<string, unknown> | undefined,
  what: string,
  method = 'POST',
): Promise<T> {
  const { status, data } = await fetchJson<T & Record<string, unknown>>(path, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  if (status >= 400) throw strategyError(status, data, what)
  return data as T
}

async function strategySignedBody(
  action: string,
  issueId: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const auth = await signWriteChallenge(action, issueId, body)
  return { ...body, challenge_id: auth.challenge_id, webauthn: auth.webauthn }
}

async function strategyWorkspaceMutation<T = Record<string, unknown>>(
  path: string,
  body: Record<string, unknown>,
  what: string,
  action: string,
  issueId: string,
  method = 'POST',
): Promise<T> {
  const signed = await strategySignedBody(action, issueId, body)
  const data = await strategyWrite<Record<string, unknown>>(path, signed, what, method)
  adoptStrategyWorkspaceSnapshot(data.strategy_sessions)
  return data as T
}

export async function getStrategyWorkspace(): Promise<StrategyWorkspaceSnapshot> {
  const raw = await strategyRead<Record<string, unknown>>('/api/strategy/workspaces', 'Failed to load the strategy workspace')
  const snapshot = parseStrategyWorkspaceSnapshot(raw)
  if (!snapshot) throw new Error('Failed to read the strategy workspace snapshot.')
  adoptStrategyWorkspaceSnapshot(raw)
  return snapshot
}

export interface StrategyMutationResponse {
  ok?: boolean
  revision?: string
  strategy_sessions?: StrategyWorkspaceSnapshot
  [key: string]: unknown
}

export type StrategyOutcomeReadState = 'unread' | 'reviewed' | 'review_later'

export interface StrategyOutcomeMutationResponse {
  ok?: boolean
  outcome_key?: string
  key?: string
  bead?: string
  reader?: string
  state?: string
  read_states?: Record<string, string>
  accepted_outcomes?: AcceptedOutcomeRow[]
  recipient_statuses?: Array<Record<string, unknown>>
  invited?: number
  delivered?: number
  connected?: number
  auto_assessed?: boolean
  [key: string]: unknown
}

/** Founder-local read state for one accepted outcome (`POST .../outcomes/{bead}/state`). */
export async function setStrategyOutcomeState(
  beadId: string,
  outcomeKey: string,
  state: StrategyOutcomeReadState,
): Promise<StrategyOutcomeMutationResponse> {
  return strategyWorkspaceMutation<StrategyOutcomeMutationResponse>(
    `/api/strategy/workspaces/outcomes/${encodeURIComponent(beadId)}/state`,
    { outcome_key: outcomeKey, state },
    'Failed to update the accepted outcome state',
    'strategy_outcome_state',
    beadId,
  )
}

/** Explicit opt-in request for an independent assessment of one accepted outcome. */
export async function assessStrategyOutcome(
  beadId: string,
  outcomeKey: string,
  recipients?: string[],
): Promise<StrategyOutcomeMutationResponse> {
  return strategyWorkspaceMutation<StrategyOutcomeMutationResponse>(
    `/api/strategy/workspaces/outcomes/${encodeURIComponent(beadId)}/assess`,
    {
      outcome_key: outcomeKey,
      ...(recipients && recipients.length ? { recipients } : {}),
    },
    'Failed to request an independent assessment',
    'strategy_outcome_assess',
    beadId,
  )
}

export async function selectStrategyProject(project: string, expectedRevision: string): Promise<StrategyMutationResponse> {
  return strategyWorkspaceMutation(
    '/api/strategy/workspaces/select',
    { project, expected_revision: expectedRevision },
    'Failed to switch the strategy project',
    'strategy_workspace_select',
    project,
  )
}

export async function addStrategyShortcut(input: {
  project: string
  client: string
  original_handle: string
  title?: string
  expected_revision: string
}): Promise<StrategyMutationResponse> {
  return strategyWorkspaceMutation(
    '/api/strategy/workspaces/shortcuts',
    {
      project: input.project,
      client: input.client,
      original_handle: input.original_handle,
      ...(input.title ? { title: input.title } : {}),
      expected_revision: input.expected_revision,
    },
    'Failed to save the private shortcut',
    'strategy_workspace_add_shortcut',
    input.project,
  )
}

export async function removeStrategyShortcut(
  shortcutId: string,
  project: string,
  expectedRevision: string,
): Promise<StrategyMutationResponse> {
  const query = new URLSearchParams({ project, expected_revision: expectedRevision }).toString()
  return strategyWorkspaceMutation(
    `/api/strategy/workspaces/shortcuts/${encodeURIComponent(shortcutId)}${query ? `?${query}` : ''}`,
    { project, expected_revision: expectedRevision, shortcut_id: shortcutId },
    'Failed to remove the private shortcut',
    'strategy_workspace_remove_shortcut',
    shortcutId,
    'DELETE',
  )
}

export async function setStrategyPreferred(
  project: string,
  client: string,
  sessionHandle: string,
  expectedRevision: string,
): Promise<StrategyMutationResponse> {
  return strategyWorkspaceMutation(
    '/api/strategy/workspaces/preferred',
    { project, client, session_handle: sessionHandle, expected_revision: expectedRevision },
    'Failed to set the preferred conversation',
    'strategy_workspace_preferred',
    project,
  )
}

function parseOriginalList(raw: Record<string, unknown>): StrategyOriginalList {
  const originals: StrategyOriginal[] = []
  for (const entry of Array.isArray(raw.originals) ? raw.originals : []) {
    const original = parseStrategyOriginal(entry)
    if (original) originals.push(original)
  }
  return {
    ok: raw.ok !== false,
    available: raw.available === true,
    originals,
    revision: wsString(raw.revision),
    reason: wsString(raw.reason),
    message: wsString(raw.message),
  }
}

export async function listStrategyOriginals(client = '', project = ''): Promise<StrategyOriginalList> {
  const params = new URLSearchParams()
  if (client) params.set('client', client)
  if (project) params.set('project', project)
  const query = params.toString()
  const raw = await strategyRead<Record<string, unknown>>(
    `/api/strategy/workspaces/originals${query ? `?${query}` : ''}`,
    'Failed to load existing conversations',
  )
  return parseOriginalList(raw)
}

export async function scanStrategyOriginals(project: string, client = ''): Promise<StrategyOriginalList> {
  const raw = await strategyWorkspaceMutation<Record<string, unknown>>(
    '/api/strategy/workspaces/originals/scan',
    { client, project },
    'Failed to scan for existing conversations',
    'strategy_workspace_scan_originals',
    project,
  )
  return parseOriginalList(raw)
}

export interface StrategyImportPreviewResponse extends StrategyMutationResponse {
  mode?: string
  requires_confirmation?: boolean
  handoff_key?: string
  session_handle?: string
  project?: string
  client?: string
  participant?: string
  display?: string
  app?: string
  title?: string
  original_handle?: string
  source?: Record<string, unknown>
  destination?: Record<string, unknown>
  coverage?: Record<string, unknown>
  omissions?: string[]
  no_sync_notice?: string
  native_transfer?: Record<string, unknown>
  setup?: StrategyWorkspaceSetup
  replaced?: boolean
  imported?: number
  skipped?: number
}

export async function previewStrategyImport(input: {
  original_handle: string
  project: string
  client: string
  expected_revision: string
  replace?: boolean
}): Promise<StrategyImportPreviewResponse> {
  return strategyWorkspaceMutation<StrategyImportPreviewResponse>(
    '/api/strategy/workspaces/import/preview',
    {
      original_handle: input.original_handle,
      project: input.project,
      client: input.client,
      expected_revision: input.expected_revision,
      ...(input.replace ? { replace: true } : {}),
    },
    'Failed to preview the handoff',
    'strategy_workspace_import_preview',
    input.original_handle,
  )
}

export async function confirmStrategyImport(input: {
  handoff_key: string
  expected_revision: string
  replace?: boolean
}): Promise<StrategyImportPreviewResponse> {
  return strategyWorkspaceMutation<StrategyImportPreviewResponse>(
    '/api/strategy/workspaces/import/confirm',
    {
      handoff_key: input.handoff_key,
      expected_revision: input.expected_revision,
      ...(input.replace ? { replace: true } : {}),
    },
    'Failed to confirm the one-time import',
    'strategy_workspace_import_confirm',
    input.handoff_key,
  )
}

export async function cancelStrategyImport(handoffKey: string, expectedRevision: string): Promise<StrategyMutationResponse> {
  return strategyWorkspaceMutation(
    '/api/strategy/workspaces/import/cancel',
    { handoff_key: handoffKey, expected_revision: expectedRevision },
    'Failed to cancel the handoff',
    'strategy_workspace_import_cancel',
    handoffKey,
  )
}

export async function unlinkStrategySetup(
  project: string,
  client: string,
  expectedRevision: string,
): Promise<StrategyMutationResponse> {
  return strategyWorkspaceMutation(
    '/api/strategy/workspaces/unlink',
    { project, client, expected_revision: expectedRevision },
    'Failed to unlink the conversation',
    'strategy_workspace_unlink',
    project,
  )
}

export async function replaceStrategySetup(input: {
  project: string
  client: string
  original_handle: string
  handoff_key?: string
  confirm: boolean
  expected_revision: string
  expected_session_handle?: string
}): Promise<StrategyImportPreviewResponse> {
  return strategyWorkspaceMutation<StrategyImportPreviewResponse>(
    '/api/strategy/workspaces/replace',
    {
      project: input.project,
      client: input.client,
      original_handle: input.original_handle,
      ...(input.handoff_key ? { handoff_key: input.handoff_key } : {}),
      confirm: input.confirm === true,
      expected_revision: input.expected_revision,
      ...(input.expected_session_handle ? { expected_session_handle: input.expected_session_handle } : {}),
    },
    'Failed to replace the conversation',
    'strategy_workspace_replace',
    input.project,
  )
}

export interface StrategyShareRecipientStatus {
  recipient: string
  role?: string
  status: string
  published?: boolean
  invited?: boolean
  delivered?: boolean
  answered?: boolean
  reason?: string
  error?: string
  slot?: string
  reply_summary?: string
}

export interface StrategyShareRecipientRole {
  recipient: string
  role?: string
  label?: string
  display?: string
}

export interface StrategySharePreviewResponse extends StrategyMutationResponse {
  share_key?: string
  consent_required?: boolean
  standing_subscription?: boolean
  finding?: string
  recipients?: string[]
  recipient_roles?: StrategyShareRecipientRole[]
  project?: string
  client?: string
  artifact_id?: string
  topic_id?: string
  position?: string
  model?: string
  sender_role?: string
  app?: string
  message?: string
  shared?: boolean
  published?: boolean
  invited_to?: string[]
  delivered?: number
  delivered_to?: string[]
  answered_by?: string[]
  round_key?: string
  capture_key?: string
  capture_revision?: string
  recipient_statuses?: StrategyShareRecipientStatus[]
  readback_available?: boolean
  readback_reason?: string
  idempotent_replay?: boolean
  receipt?: Record<string, unknown>
}

export async function previewStrategyShare(input: {
  project: string
  client: string
  finding: string
  recipients: string[]
  position?: string
  model?: string
  sender_role?: string
  app?: string
  artifact_id?: string
  topic_id?: string
  expected_revision: string
}): Promise<StrategySharePreviewResponse> {
  return strategyWorkspaceMutation<StrategySharePreviewResponse>(
    '/api/strategy/workspaces/share/preview',
    {
      project: input.project,
      client: input.client,
      finding: input.finding,
      recipients: input.recipients,
      position: input.position ?? '',
      ...(input.model ? { model: input.model } : {}),
      ...(input.sender_role ? { sender_role: input.sender_role } : {}),
      ...(input.app ? { app: input.app } : {}),
      ...(input.artifact_id ? { artifact_id: input.artifact_id } : {}),
      ...(input.topic_id ? { topic_id: input.topic_id } : {}),
      expected_revision: input.expected_revision,
    },
    'Failed to preview the share',
    'strategy_workspace_share_preview',
    input.project,
  )
}

export async function confirmStrategyShare(
  shareKey: string,
  expectedRevision: string,
): Promise<StrategySharePreviewResponse> {
  return strategyWorkspaceMutation<StrategySharePreviewResponse>(
    '/api/strategy/workspaces/share/confirm',
    { share_key: shareKey, consent: true, expected_revision: expectedRevision },
    'Failed to confirm the share',
    'strategy_workspace_share_confirm',
    shareKey,
  )
}

export async function getStrategyShare(
  shareKey: string,
): Promise<StrategySharePreviewResponse> {
  return strategyRead<StrategySharePreviewResponse>(
    `/api/strategy/workspaces/share/${encodeURIComponent(shareKey)}`,
    'Failed to load the share status',
  )
}

export interface StrategyHandoffSnapshotOptions {
  limit?: number
  before?: number
}

export function strategyHandoffSnapshotUrl(
  handoffKey: string,
  opts: StrategyHandoffSnapshotOptions = {},
): string {
  const base = `/api/strategy/handoffs/${encodeURIComponent(handoffKey)}/snapshot`
  const query: string[] = []
  if (typeof opts.limit === 'number' && Number.isFinite(opts.limit)) {
    query.push(`limit=${Math.trunc(opts.limit)}`)
  }
  if (typeof opts.before === 'number' && Number.isFinite(opts.before)) {
    query.push(`before=${Math.max(0, Math.trunc(opts.before))}`)
  }
  return query.length ? `${base}?${query.join('&')}` : base
}

export function strategyHandoffEventsUrl(handoffKey: string): string {
  return `/api/strategy/handoffs/${encodeURIComponent(handoffKey)}/events`
}

export async function getStrategyHandoffSnapshot(
  handoffKey: string,
  opts: StrategyHandoffSnapshotOptions = {},
): Promise<StrategyHandoffSnapshot> {
  const raw = await strategyRead<Record<string, unknown>>(
    strategyHandoffSnapshotUrl(handoffKey, opts),
    'Failed to load the Antigravity conversation',
  )
  return parseStrategyHandoffSnapshot(raw)
}

export async function sendStrategyHandoffPrompt(
  handoffKey: string,
  text: string,
  idempotencyKey = '',
): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = { text }
  if (idempotencyKey) body.idempotency_key = idempotencyKey
  const signed = await strategySignedBody('strategy_handoff_prompt', handoffKey, body)
  return strategyWrite<Record<string, unknown>>(
    `/api/strategy/handoffs/${encodeURIComponent(handoffKey)}/prompt`,
    signed,
    'Failed to send the Antigravity prompt',
  )
}

export interface StrategyHandoffPreviewInput {
  original_handle: string
  project: string
  client: string
}

export async function previewStrategyHandoff(
  input: StrategyHandoffPreviewInput,
): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {
    original_handle: input.original_handle,
    project: input.project,
    client: input.client,
  }
  const signed = await strategySignedBody('strategy_handoff_preview', input.original_handle, body)
  return strategyWrite<Record<string, unknown>>(
    '/api/strategy/handoffs/preview',
    signed,
    'Failed to preview the handoff',
  )
}

export interface StrategyHandoffConfirmInput {
  handoff_key: string
  project: string
  client: string
  expected_revision?: string
}

export async function confirmStrategyHandoff(
  input: StrategyHandoffConfirmInput,
): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {
    handoff_key: input.handoff_key,
    project: input.project,
    client: input.client,
  }
  if (input.expected_revision !== undefined) body.expected_revision = input.expected_revision
  const signed = await strategySignedBody('strategy_handoff_confirm', input.handoff_key, body)
  return strategyWrite<Record<string, unknown>>(
    '/api/strategy/handoffs/confirm',
    signed,
    'Failed to confirm the handoff',
  )
}

export async function getScopes(refresh = false): Promise<ScopesResponse> {
  const qs = refresh ? '?refresh=true' : ''
  const { status, data } = await fetchRetry<ScopesResponse & { detail?: string }>(`/api/scopes${qs}`, {
    cache: 'no-store',
  })
  if (status >= 400) throw failure(status, data.detail, 'Failed to load product scopes')
  return data
}

export async function refreshProductScope(
  repo: string,
): Promise<{ ok: boolean; repo: string; reason?: string; detail?: string }> {
  const cleanRepo = repo.trim()
  const { status, data } = await fetchJson<{ ok?: boolean; repo?: string; reason?: string; detail?: string }>(
    `/api/scopes/${encodeURIComponent(cleanRepo)}/refresh`,
    {
      method: 'POST',
      body: '{}',
    },
  )
  if (status >= 400) throw new Error(data.detail || `Failed to refresh scope (${status})`)
  return {
    ok: Boolean(data.ok),
    repo: String(data.repo || cleanRepo),
    reason: data.reason,
    detail: data.detail,
  }
}

export async function triggerRefresh(): Promise<void> {
  const { status, data } = await fetchJson<{ ok?: boolean; detail?: string }>('/api/refresh', {
    method: 'POST',
    body: '{}',
  })
  if (status >= 400) throw new Error(data.detail || `Refresh failed (${status})`)
}

export async function getDetail(issueId: string): Promise<DetailResponse> {
  const { status, data } = await fetchRetry<DetailResponse & { detail?: string }>(
    `/api/detail/${encodeURIComponent(issueId)}`,
    { cache: 'no-store' },
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to load detail')
  return data
}

export async function getReviewTargets(): Promise<ReviewTargetsResponse> {
  const { status, data } = await fetchRetry<ReviewTargetsResponse & { detail?: string }>('/api/review-targets')
  if (status >= 400) throw failure(status, data.detail, 'Failed to load review targets')
  return data
}

/** One-tap "Not needed" label on an ask or push. Not an answer, nudge or gate action. */
export async function markNotNeeded(issueId: string): Promise<NotNeededResult> {
  const { status, data } = await fetchJson<NotNeededResult & { detail?: string }>('/api/effectiveness/label', {
    method: 'POST',
    body: JSON.stringify({ issue_id: issueId, label: NOT_NEEDED_LABEL }),
  })
  if (status >= 400) throw failure(status, data.detail ?? data.message, 'Could not label')
  return data
}

/** Send a recorded answer to its agent again; the delivery command never posts it twice. */
export async function deliverAgain(issueId: string): Promise<string> {
  const { status, data } = await fetchJson<{ ok?: boolean; delivery?: { message?: string }; detail?: string }>('/api/deliver', {
    method: 'POST',
    body: JSON.stringify({ issue_id: issueId }),
  })
  if (status >= 400) throw new Error(data.detail || `Could not send (${status})`)
  if (!data.ok) throw new Error(data.delivery?.message || 'Delivery did not start.')
  return 'Sending your answer again.'
}

export async function focusSession(target: string): Promise<{ status: number; data: Record<string, unknown> }> {
  return fetchJson<Record<string, unknown>>('/api/focus-session', {
    method: 'POST',
    body: JSON.stringify({ target: target.trim() }),
  })
}

export async function submitReviewRequest(
  issueId: string,
  target: string,
  prompt: string,
  force = false
): Promise<{ status: number; data: Record<string, unknown> }> {
  const cleanTarget = target.trim()
  const cleanPrompt = prompt.trim()
  const auth = await signWriteChallenge('review_request', issueId, {
    target: cleanTarget,
    prompt: cleanPrompt,
    force,
  })
  return fetchJson<Record<string, unknown>>('/api/review-request', {
    method: 'POST',
    body: JSON.stringify({
      issue_id: issueId,
      target: cleanTarget,
      prompt: cleanPrompt,
      force,
      challenge_id: auth.challenge_id,
      webauthn: auth.webauthn,
    }),
  })
}

interface ChallengeResponse {
  challenge_id: string
  demo_bypass?: boolean
  session_verified?: boolean
  options: {
    challenge: string
    rpId?: string
    timeout?: number
    userVerification?: UserVerificationRequirement
    allowCredentials?: Array<{ id: string; type: PublicKeyCredentialType; transports?: AuthenticatorTransport[] }>
  }
  detail?: string
}

async function signWriteChallenge(
  action: string,
  issueId: string,
  payload: Record<string, unknown>
): Promise<{ challenge_id: string; webauthn: Record<string, unknown> | null }> {
  const digest = await sha256Payload(payload)
  const { status, data } = await fetchRetry<ChallengeResponse>('/api/auth/challenge', {
    method: 'POST',
    body: JSON.stringify({ action, issue_id: issueId, payload_sha256: digest }),
  })
  if (status >= 400) {
    if (TRANSIENT.has(status)) throw new Error(`${UNREACHABLE} Nothing was recorded; try again in a moment.`)
    throw new Error(data.detail || `Auth challenge failed (${status})`)
  }
  if (data.demo_bypass || data.session_verified) {
    return { challenge_id: data.challenge_id, webauthn: null }
  }
  if (!navigator.credentials || typeof navigator.credentials.get !== 'function') {
    throw new Error('WebAuthn passkeys are not available in this browser context.')
  }
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: b64uToBuf(data.options.challenge),
    rpId: data.options.rpId,
    timeout: data.options.timeout || 60000,
    userVerification: data.options.userVerification || 'required',
    allowCredentials: (data.options.allowCredentials || []).map((c) => ({
      id: b64uToBuf(c.id),
      type: c.type,
      transports: c.transports,
    })),
  }
  const cred = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null
  if (!cred) {
    throw new Error('Passkey confirmation was cancelled.')
  }
  const resp = cred.response as AuthenticatorAssertionResponse
  return {
    challenge_id: data.challenge_id,
    webauthn: {
      id: cred.id,
      rawId: bufToB64u(cred.rawId),
      type: cred.type,
      response: {
        clientDataJSON: bufToB64u(resp.clientDataJSON),
        authenticatorData: bufToB64u(resp.authenticatorData),
        signature: bufToB64u(resp.signature),
        userHandle: resp.userHandle ? bufToB64u(resp.userHandle) : null,
      },
    },
  }
}

export async function submitAnswer(
  issueId: string,
  body: string,
  mode = 'a',
  lead = '',
  opts?: { expectedUpdatedAt?: string; force?: boolean },
): Promise<{ status: number; data: Record<string, unknown> }> {
  const cleanBody = body.trim()
  const expectedUpdatedAt = (opts?.expectedUpdatedAt || '').trim()
  const force = Boolean(opts?.force)
  const digestPayload: Record<string, unknown> = { body: cleanBody, mode, lead }
  if (expectedUpdatedAt) digestPayload.expected_updated_at = expectedUpdatedAt
  if (force) digestPayload.force = true
  const auth = await signWriteChallenge('answer', issueId, digestPayload)
  return fetchJson<Record<string, unknown>>('/api/answer', {
    method: 'POST',
    body: JSON.stringify({
      issue_id: issueId,
      body: cleanBody,
      mode,
      lead,
      ...(expectedUpdatedAt ? { expected_updated_at: expectedUpdatedAt } : {}),
      ...(force ? { force: true } : {}),
      challenge_id: auth.challenge_id,
      webauthn: auth.webauthn,
    }),
  })
}

/** The comment prefix the server writes for a "Need more information" reply. */
export const QUESTION_PREFIX = 'FENG_QUESTION'

/** The text sent for "Need more information": the bare question, never an answer body. */
export function composeQuestion(note: string): string {
  return note.trim()
}

export interface AskQuestionResult {
  status: number
  data: Record<string, unknown>
}

/**
 * "Need more information": a non-consuming reply. It posts one comment on the
 * gate (mirrored onto the blocked Bead) and wakes the owner; the gate stays
 * open. It never goes through /api/answer, so it needs no passkey challenge:
 * the device allowlist that identified the caller is enough.
 */
export async function askQuestion(
  issueId: string,
  note: string,
  opts?: { expectedUpdatedAt?: string; force?: boolean },
): Promise<AskQuestionResult> {
  const body = composeQuestion(note)
  if (!body) return { status: 400, data: { ok: false, detail: 'Question text cannot be empty.' } }
  const expectedUpdatedAt = (opts?.expectedUpdatedAt || '').trim()
  const force = Boolean(opts?.force)
  return fetchJson<Record<string, unknown>>('/api/question', {
    method: 'POST',
    body: JSON.stringify({
      issue_id: issueId,
      body,
      ...(expectedUpdatedAt ? { expected_updated_at: expectedUpdatedAt } : {}),
      ...(force ? { force: true } : {}),
    }),
  })
}

export async function submitNudge(
  issueId: string,
  lead: string,
  body: string
): Promise<{ status: number; data: Record<string, unknown> }> {
  return submitAnswer(issueId, body, 'n', lead)
}

export async function submitIntent(
  description: string,
  repo: string
): Promise<{ status: number; data: Record<string, unknown> }> {
  const cleanDesc = description.trim()
  const cleanRepo = repo.trim()
  const auth = await signWriteChallenge('intent', '', { description: cleanDesc, repo: cleanRepo })
  return fetchJson<Record<string, unknown>>('/api/intent', {
    method: 'POST',
    body: JSON.stringify({
      description: cleanDesc,
      repo: cleanRepo,
      challenge_id: auth.challenge_id,
      webauthn: auth.webauthn,
    }),
  })
}

export async function submitParkOrDefer(
  action: 'park' | 'defer',
  issueId: string,
  reason: string,
  opts?: { expectedUpdatedAt?: string; force?: boolean },
): Promise<{ status: number; data: Record<string, unknown> }> {
  const cleanReason = reason.trim() || `${action === 'park' ? 'Parked' : 'Deferred'} via amaryl web`
  const expectedUpdatedAt = (opts?.expectedUpdatedAt || '').trim()
  const force = Boolean(opts?.force)
  const digestPayload: Record<string, unknown> = { issue_ids: [issueId], reason: cleanReason }
  if (expectedUpdatedAt) digestPayload.expected_updated_at = expectedUpdatedAt
  if (force) digestPayload.force = true
  const auth = await signWriteChallenge(action, issueId, digestPayload)
  return fetchJson<Record<string, unknown>>(`/api/${action}`, {
    method: 'POST',
    body: JSON.stringify({
      issue_ids: [issueId],
      reason: cleanReason,
      ...(expectedUpdatedAt ? { expected_updated_at: expectedUpdatedAt } : {}),
      ...(force ? { force: true } : {}),
      challenge_id: auth.challenge_id,
      webauthn: auth.webauthn,
    }),
  })
}

export async function submitBeadAction(
  issueId: string,
  params: BeadActionParams,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const canonical = buildBeadActionCanonicalPayload(params)
  const auth = await signWriteChallenge('bead_action', issueId, canonical)
  return fetchJson<Record<string, unknown>>(`/api/beads/${encodeURIComponent(issueId)}/action`, {
    method: 'POST',
    body: JSON.stringify({
      ...canonical,
      challenge_id: auth.challenge_id,
      webauthn: auth.webauthn,
    }),
  })
}

export async function getPushVapidKey(): Promise<PushVapidKeyResponse> {
  const { status, data } = await fetchJson<PushVapidKeyResponse & { detail?: string }>('/api/push/vapid-key')
  if (status >= 400) {
    return { enabled: false, configured: false, public_key: null, reason: data.detail || 'push_unavailable' }
  }
  return data
}

export async function getPushSubscriptions(): Promise<PushSubscriptionsResponse> {
  const { status, data } = await fetchJson<PushSubscriptionsResponse & { detail?: string }>('/api/push/subscriptions')
  if (status >= 400) {
    return { enabled: false, subscriptions: [], reason: data.detail || 'push_unavailable' }
  }
  return data
}

export async function subscribeWebPush(payload: {
  endpoint: string
  keys: { p256dh: string; auth: string }
  user_agent?: string
}): Promise<{ ok: boolean; subscription?: PushSubscriptionPublic; reason?: string }> {
  const { status, data } = await fetchJson<{
    ok?: boolean
    subscription?: PushSubscriptionPublic
    reason?: string
    detail?: string
  }>('/api/push/subscribe', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
  if (status >= 400) {
    throw new Error(data.detail || data.reason || `Push subscribe failed (${status})`)
  }
  return { ok: Boolean(data.ok), subscription: data.subscription, reason: data.reason }
}

export async function unsubscribeWebPush(endpoint: string): Promise<{ ok: boolean; deleted?: boolean; reason?: string }> {
  const { status, data } = await fetchJson<{ ok?: boolean; deleted?: boolean; reason?: string; detail?: string }>(
    '/api/push/subscribe',
    {
      method: 'DELETE',
      body: JSON.stringify({ endpoint }),
    },
  )
  if (status >= 400) {
    throw new Error(data.detail || data.reason || `Push unsubscribe failed (${status})`)
  }
  return { ok: Boolean(data.ok), deleted: data.deleted, reason: data.reason }
}

export async function sendTestWebPush(): Promise<PushTestResponse> {
  const auth = await signWriteChallenge('push_test', '', { action: 'push_test' })
  const { status, data } = await fetchJson<PushTestResponse & { detail?: string }>('/api/push/test', {
    method: 'POST',
    body: JSON.stringify({
      challenge_id: auth.challenge_id,
      webauthn: auth.webauthn,
    }),
  })
  if (status >= 400) {
    throw new Error(data.detail || data.reason || `Test push failed (${status})`)
  }
  return data
}

export async function enrollPasskey(token: string, label: string): Promise<Record<string, unknown>> {
  const { status, data } = await fetchJson<{
    challenge_id: string
    options: {
      challenge: string
      rp: PublicKeyCredentialRpEntity
      user: { id: string; name: string; displayName: string }
      pubKeyCredParams: PublicKeyCredentialParameters[]
      timeout?: number
      excludeCredentials?: Array<{ id: string; type: PublicKeyCredentialType }>
      authenticatorSelection?: AuthenticatorSelectionCriteria
      attestation?: AttestationConveyancePreference
    }
    detail?: string
  }>('/api/auth/enroll/options', {
    method: 'POST',
    body: JSON.stringify({ token }),
  })
  if (status >= 400) {
    throw new Error(data.detail || `Enrollment options failed (${status})`)
  }
  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: b64uToBuf(data.options.challenge),
    rp: data.options.rp,
    user: {
      id: b64uToBuf(data.options.user.id),
      name: data.options.user.name,
      displayName: data.options.user.displayName,
    },
    pubKeyCredParams: data.options.pubKeyCredParams,
    timeout: data.options.timeout || 60000,
    excludeCredentials: (data.options.excludeCredentials || []).map((c) => ({
      id: b64uToBuf(c.id),
      type: c.type,
    })),
    authenticatorSelection: data.options.authenticatorSelection,
    attestation: data.options.attestation || 'none',
  }
  const cred = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null
  if (!cred) {
    throw new Error('Passkey registration was cancelled.')
  }
  const resp = cred.response as AuthenticatorAttestationResponse
  const credentialJson = {
    id: cred.id,
    rawId: bufToB64u(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: bufToB64u(resp.clientDataJSON),
      attestationObject: bufToB64u(resp.attestationObject),
    },
  }
  const verify = await fetchJson<Record<string, unknown>>('/api/auth/enroll/verify', {
    method: 'POST',
    body: JSON.stringify({
      token,
      challenge_id: data.challenge_id,
      credential: credentialJson,
      label,
    }),
  })
  if (verify.status >= 400) {
    throw new Error(String(verify.data.detail || `Enrollment verify failed (${verify.status})`))
  }
  return verify.data
}

// --- Native Antigravity CLI ACP endpoints ---

export async function getAgySessions(): Promise<AgySessionsSummary> {
  const { status, data } = await fetchRetry<AgySessionsSummary & { detail?: string }>('/api/agy/sessions')
  if (status >= 400) throw failure(status, data.detail, 'Failed to load Antigravity sessions')
  return data
}

export async function createAgySession(payload: {
  cwd: string
  label?: string
  model?: string
  thought_level?: string
  prompt?: string
}): Promise<AgySessionSnapshot> {
  const { status, data } = await fetchJson<AgySessionSnapshot & { detail?: string }>('/api/agy/sessions', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
  if (status >= 400) throw failure(status, data.detail, 'Failed to create Antigravity session')
  return data
}

export async function getAgySession(target: string): Promise<AgySessionSnapshot> {
  const { status, data } = await fetchRetry<AgySessionSnapshot & { detail?: string }>(
    `/api/agy/sessions/${encodeURIComponent(target)}`
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to load Antigravity session')
  return data
}

export async function getAgyMessages(
  target: string,
  before: number,
  limit = 30,
): Promise<AgyMessagesPage> {
  const qs = `?before=${Math.max(0, Math.floor(before))}&limit=${Math.max(1, Math.floor(limit))}`
  const { status, data } = await fetchRetry<AgyMessagesPage & { detail?: string }>(
    `/api/agy/sessions/${encodeURIComponent(target)}/messages${qs}`
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to load earlier messages')
  return data
}

export async function getAgyHistory(target: string): Promise<AgySavedConversation[]> {
  const { status, data } = await fetchRetry<{ sessions?: AgySavedConversation[]; detail?: string }>(
    `/api/agy/sessions/${encodeURIComponent(target)}/history`
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to load conversation history')
  return Array.isArray(data.sessions) ? data.sessions : []
}

export async function switchAgyConversation(target: string, sessionId: string): Promise<AgySessionSnapshot> {
  const { status, data } = await fetchJson<AgySessionSnapshot & { detail?: string }>(
    `/api/agy/sessions/${encodeURIComponent(target)}/switch`,
    { method: 'POST', body: JSON.stringify({ session_id: sessionId }) }
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to switch conversation')
  return data
}

export async function sendAgyPrompt(
  target: string,
  text: string,
  images: Array<{ mimeType: string; data: string }> = [],
  opts: { sendNow?: boolean } = {}
): Promise<Record<string, unknown>> {
  const { status, data } = await fetchJson<Record<string, unknown> & { detail?: string }>(
    `/api/agy/sessions/${encodeURIComponent(target)}/prompt`,
    {
      method: 'POST',
      body: JSON.stringify({ text, images, ...(opts.sendNow ? { send_now: true } : {}) }),
    }
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to send prompt')
  return data
}

export async function cancelAgyTurn(target: string): Promise<void> {
  const { status, data } = await fetchJson<{ detail?: string }>(
    `/api/agy/sessions/${encodeURIComponent(target)}/cancel`,
    { method: 'POST', body: '{}' }
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to cancel turn')
}

export async function retryAgyStalled(target: string): Promise<Record<string, unknown>> {
  const { status, data } = await fetchJson<Record<string, unknown> & { detail?: string }>(
    `/api/agy/sessions/${encodeURIComponent(target)}/retry`,
    { method: 'POST', body: '{}' }
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to retry stalled session')
  return data
}

export async function setAgyConfig(target: string, configId: string, value: string): Promise<AgySessionSnapshot> {
  const { status, data } = await fetchJson<AgySessionSnapshot & { detail?: string }>(
    `/api/agy/sessions/${encodeURIComponent(target)}/config`,
    { method: 'PATCH', body: JSON.stringify({ config_id: configId, value }) }
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to update session config')
  return data
}

export async function deleteAgySession(target: string): Promise<void> {
  const { status, data } = await fetchJson<{ detail?: string }>(
    `/api/agy/sessions/${encodeURIComponent(target)}`,
    { method: 'DELETE' }
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to delete session')
}

export async function getAgyAccounts(refresh = false): Promise<AgyAccountsResponse> {
  const url = refresh ? '/api/agy/accounts?refresh=true' : '/api/agy/accounts'
  const { status, data } = await fetchRetry<AgyAccountsResponse & { detail?: string }>(url)
  if (status >= 400) throw failure(status, data.detail, 'Failed to load Antigravity accounts')
  return data
}

export async function switchAgyAccount(accountId: string, carryOver = true): Promise<AgyAccountsResponse> {
  const cleanId = accountId.trim()
  const auth = carryOver
    ? await signWriteChallenge('agy_account', '', { account_id: cleanId })
    : await signWriteChallenge('agy_account', '', { account_id: cleanId, carry_over: false })
  const { status, data } = await fetchJson<AgyAccountsResponse & { detail?: string }>('/api/agy/account', {
    method: 'POST',
    body: JSON.stringify({
      account_id: cleanId,
      carry_over: carryOver,
      challenge_id: auth.challenge_id,
      webauthn: auth.webauthn,
    }),
  })
  if (status >= 400) throw failure(status, data.detail, 'Failed to switch Antigravity account')
  return data
}

export async function clearAgyCarryover(target: string): Promise<AgySessionSnapshot> {
  const cleanTarget = target.trim()
  const auth = await signWriteChallenge('agy_carryover_clear', cleanTarget, { target: cleanTarget })
  const { status, data } = await fetchJson<AgySessionSnapshot & { detail?: string }>(
    `/api/agy/sessions/${encodeURIComponent(cleanTarget)}/carryover`,
    {
      method: 'DELETE',
      body: JSON.stringify({
        challenge_id: auth.challenge_id,
        webauthn: auth.webauthn,
      }),
    },
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to clear carried-over context')
  return data
}

export async function getAgySchedules(target: string): Promise<AgySchedule[]> {
  const { status, data } = await fetchRetry<{ schedules?: AgySchedule[]; detail?: string }>(
    `/api/sessions/${encodeURIComponent(target)}/schedules`,
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to load schedules')
  return Array.isArray(data.schedules) ? data.schedules : []
}

export async function cancelAgySchedule(scheduleId: number): Promise<Record<string, unknown>> {
  const id = Math.trunc(Number(scheduleId))
  const auth = await signWriteChallenge('schedule_cancel', String(id), { schedule_id: id })
  const { status, data } = await fetchJson<Record<string, unknown> & { detail?: string }>(
    `/api/schedules/${id}`,
    {
      method: 'DELETE',
      body: JSON.stringify({ challenge_id: auth.challenge_id, webauthn: auth.webauthn }),
    },
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to cancel schedule')
  return data
}

export async function getUsage(refresh = false): Promise<UsageResponse> {
  const url = refresh ? '/api/usage?refresh=true' : '/api/usage'
  const { status, data } = await fetchRetry<UsageResponse & { detail?: string }>(url)
  if (status >= 400) throw failure(status, data.detail, 'Failed to load usage')
  return data
}

export async function getHostStatus(force = false): Promise<HostStatusResponse> {
  const url = force ? '/api/host-status?force=true' : '/api/host-status'
  const { status, data } = await fetchRetry<HostStatusResponse & { detail?: string }>(url)
  if (status >= 400) throw failure(status, data.detail, 'Failed to load host status')
  return data
}

export async function getFleetActivity(): Promise<FleetActivityResponse> {
  const { status, data } = await fetchRetry<FleetActivityResponse & { detail?: string }>('/api/fleet-activity')
  if (status >= 400) throw failure(status, data.detail, 'Failed to load fleet activity')
  return data
}

export async function getEvals(window: EvalsWindow = '7d', refresh = false): Promise<EvalsResponse> {
  const params = new URLSearchParams({ window })
  if (refresh) params.set('refresh', 'true')
  const { status, data } = await fetchRetry<EvalsResponse & { detail?: string }>(`/api/evals?${params.toString()}`)
  if (status >= 400) throw failure(status, data.detail, 'Failed to load model evals')
  return data
}

export async function getShippingSpeed(window: SpeedWindow = '24h'): Promise<ShippingSpeedResponse> {
  const params = new URLSearchParams({ window })
  const { status, data } = await fetchRetry<ShippingSpeedResponse & { detail?: string }>(`/api/shipping-speed?${params.toString()}`)
  if (status >= 400) throw failure(status, data.detail, 'Failed to load shipping speed')
  return data
}

// --- Cloudflare Native read-only harness (same-origin proxy) ---

export class CfHarnessHttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'CfHarnessHttpError'
    this.status = status
  }
}

export async function getCfHarnessTargets(): Promise<CfHarnessTargetsResponse> {
  const { status, data } = await fetchRetry<CfHarnessTargetsResponse & { detail?: string }>('/api/cf-harness/targets')
  if (status >= 400) throw new CfHarnessHttpError(status, data.detail || `Failed to load cf-harness targets (${status})`)
  return data
}

export async function getCfHarnessSnapshot(
  target: string,
  afterSeq = 0,
  limit = 200,
): Promise<CfHarnessSnapshot> {
  const qs = `?after_seq=${Math.max(0, Math.floor(afterSeq))}&limit=${Math.max(1, Math.min(1000, Math.floor(limit)))}`
  const { status, data } = await fetchJson<CfHarnessSnapshot & { detail?: string; message?: string }>(
    `/api/cf-harness/${encodeURIComponent(target)}/snapshot${qs}`,
  )
  if (status >= 400) {
    throw new CfHarnessHttpError(status, data.detail || data.message || `Failed to load snapshot (${status})`)
  }
  return data
}

export async function sendCfHarnessPrompt(
  target: string,
  payload: {
    prompt: string
    mode?: string
    code?: string
    input?: Record<string, unknown>
    model?: string
    max_turns?: number
  },
): Promise<CfHarnessPromptResponse> {
  const { status, data } = await fetchJson<CfHarnessPromptResponse & { detail?: string; message?: string }>(
    `/api/cf-harness/${encodeURIComponent(target)}/prompt`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  )
  if (status >= 400 && !data.run_id) {
    throw new CfHarnessHttpError(status, data.detail || data.message || `Prompt failed (${status})`)
  }
  return data
}

export async function getCfHarnessSnippets(target: string): Promise<CfHarnessSnippet[]> {
  const { status, data } = await fetchJson<{ snippets?: CfHarnessSnippet[]; detail?: string; message?: string }>(
    `/api/cf-harness/${encodeURIComponent(target)}/snippets`,
  )
  if (status >= 400) {
    throw new CfHarnessHttpError(status, data.detail || data.message || `Failed to load snippets (${status})`)
  }
  return Array.isArray(data.snippets) ? data.snippets : []
}

export async function runCfHarnessSnippet(
  target: string,
  name: string,
  input?: Record<string, unknown>,
): Promise<CfHarnessSnippetRunResponse> {
  const { status, data } = await fetchJson<CfHarnessSnippetRunResponse & { detail?: string; message?: string }>(
    `/api/cf-harness/${encodeURIComponent(target)}/snippets/run`,
    {
      method: 'POST',
      body: JSON.stringify(input ? { name, input } : { name }),
    },
  )
  if (status >= 400 && !data.run_id) {
    throw new CfHarnessHttpError(status, data.detail || data.message || `Snippet run failed (${status})`)
  }
  return data
}

// --- Native Zero-Iframe OpenCode V2 endpoints ---

function ocServerQuery(server?: string, extra?: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams()
  const cleanSrv = (server || '').trim()
  if (cleanSrv && cleanSrv !== 'local') params.set('server', cleanSrv)
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined && v !== '') params.set(k, String(v))
    }
  }
  const qs = params.toString()
  return qs ? `?${qs}` : ''
}

/**
 * Adapt a sanitized strategy session payload (opaque handles only: `session_handle`,
 * `host_ref`, `workspace_ref`) to the snapshot shape the native pane already renders.
 * Nothing raw survives this mapping: the pane sees the handle as the session id and the
 * opaque workspace ref (or nothing) where a local path would be.
 */
export function normalizeStrategySessionSnapshot(
  raw: unknown,
  sessionHandle: string,
): OpenCodeSessionSnapshot {
  const row = isPlainRecord(raw) ? raw : {}
  const messages = Array.isArray(row.messages) ? (row.messages as OpenCodeMessage[]) : []
  const permissions = Array.isArray(row.permissions)
    ? (row.permissions as OpenCodeSessionSnapshot['permissions'])
    : []
  const snapshot: OpenCodeSessionSnapshot = {
    session_id: sessionHandle,
    server: 'local',
    title: typeof row.title === 'string' ? row.title : '',
    cwd: typeof row.workspace_ref === 'string' ? row.workspace_ref : '',
    state: typeof row.state === 'string' && row.state ? row.state : 'idle',
    messages,
    permissions,
  }
  if (typeof row.agent === 'string' && row.agent) snapshot.agent = row.agent
  if (typeof row.error === 'string' && row.error) snapshot.error = row.error
  if (typeof row.quota_exhausted === 'boolean') snapshot.quota_exhausted = row.quota_exhausted
  if (typeof row.model === 'string' && row.model) snapshot.model = row.model
  if (typeof row.cost === 'number' && Number.isFinite(row.cost)) snapshot.cost = row.cost
  if (isPlainRecord(row.tokens)) snapshot.tokens = row.tokens as unknown as OpenCodeSessionSnapshot['tokens']
  if (isPlainRecord(row.context_stats) || row.context_stats === null) {
    snapshot.context_stats = row.context_stats as OpenCodeSessionSnapshot['context_stats']
  }
  if (typeof row.thinking_title === 'string' && row.thinking_title) snapshot.thinking_title = row.thinking_title
  if (typeof row.thinking_update === 'string' && row.thinking_update) snapshot.thinking_update = row.thinking_update
  if (typeof row.updated_at === 'string' && row.updated_at) snapshot.updated_at = row.updated_at
  if (typeof row.has_more === 'boolean') snapshot.has_more = row.has_more
  if (typeof row.cursor === 'string') snapshot.cursor = row.cursor
  else if (row.cursor === null) snapshot.cursor = null
  return snapshot
}

function strategyAssetHandle(entry: Record<string, unknown>): string {
  const id = typeof entry.id === 'string' ? entry.id : ''
  if (STRATEGY_BLOB_HANDLE_RE.test(id)) return id
  const url = typeof entry.url === 'string' ? entry.url : ''
  const match = /\/assets\/(bh1_[0-9a-f]{32})\/content/.exec(url)
  return match ? match[1] : ''
}

function normalizeStrategySessionAsset(
  entry: unknown,
  sessionHandle: string,
): OpenCodeSessionAsset | null {
  if (!isPlainRecord(entry)) return null
  const blob = strategyAssetHandle(entry)
  const assetType = typeof entry.type === 'string' && entry.type ? entry.type : 'document'
  return {
    id: blob,
    session_id: sessionHandle,
    type: assetType as OpenCodeSessionAsset['type'],
    source: typeof entry.source === 'string' ? entry.source : '',
    mime: typeof entry.mime === 'string' ? entry.mime : null,
    name: typeof entry.name === 'string' ? entry.name : '',
    url: blob ? `/api/strategy/sessions/${encodeURIComponent(sessionHandle)}/assets/${blob}/content` : null,
    message_id: typeof entry.message_id === 'string' ? entry.message_id : null,
    created_at: typeof entry.created_at === 'string' ? entry.created_at : null,
    bytes: typeof entry.bytes === 'number' ? entry.bytes : null,
    width: typeof entry.width === 'number' ? entry.width : null,
    height: typeof entry.height === 'number' ? entry.height : null,
    duration_ms: typeof entry.duration_ms === 'number' ? entry.duration_ms : null,
  }
}

function newStrategyIdempotencyKey(): string {
  const c = typeof crypto !== 'undefined' ? (crypto as Crypto & { randomUUID?: () => string }) : null
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  return `sp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

export async function getStrategySession(sessionHandle: string): Promise<Record<string, unknown>> {
  if (!isStrategySessionHandle(sessionHandle)) {
    throw new Error('Invalid strategy session handle.')
  }
  return strategyRead<Record<string, unknown>>(
    `/api/strategy/sessions/${encodeURIComponent(sessionHandle)}`,
    'Failed to load the strategy session',
  )
}

export async function getOpenCodeMessages(
  sessionId: string,
  opts: { server?: string; cursor?: string; limit?: number } = {},
): Promise<OpenCodeSessionSnapshot> {
  if (isStrategySessionHandle(sessionId)) {
    const params = new URLSearchParams()
    if (opts.cursor) params.set('cursor', opts.cursor)
    if (opts.limit) params.set('limit', String(opts.limit))
    const query = params.toString()
    const { status, data } = await fetchRetry<Record<string, unknown> & { detail?: string }>(
      `/api/strategy/sessions/${encodeURIComponent(sessionId)}/messages${query ? `?${query}` : ''}`,
      { cache: 'no-store' },
    )
    if (status >= 400) throw strategyError(status, data, 'Failed to load OpenCode session')
    return normalizeStrategySessionSnapshot(data, sessionId)
  }
  const qs = ocServerQuery(opts.server, {
    cursor: opts.cursor,
    limit: opts.limit,
  })
  const { status, data } = await fetchRetry<OpenCodeSessionSnapshot & { detail?: string }>(
    `/api/opencode/sessions/${encodeURIComponent(sessionId)}/messages${qs}`,
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to load OpenCode session')
  return data
}

/**
 * One page of a session's media index. Resolves to an `available: false` page when the
 * OpenCode server has no asset index; rejects only when Amaryl itself cannot be reached
 * or the session id is rejected (400).
 */
export async function getOpenCodeSessionAssets(
  sessionId: string,
  opts: {
    server?: string
    cursor?: string | null
    limit?: number
    types?: OpenCodeSessionAsset['type'][]
  } = {},
): Promise<OpenCodeSessionAssetPage> {
  if (isStrategySessionHandle(sessionId)) {
    const params = new URLSearchParams()
    if (opts.cursor) params.set('cursor', opts.cursor)
    if (opts.limit) params.set('limit', String(opts.limit))
    if (!opts.cursor) params.set('counts', 'true')
    for (const t of opts.types ?? []) params.append('type', t)
    const all = params.toString()
    const { status, data } = await fetchRetry<Record<string, unknown> & { detail?: string }>(
      `/api/strategy/sessions/${encodeURIComponent(sessionId)}/assets${all ? `?${all}` : ''}`,
      { cache: 'no-store' },
    )
    if (status >= 400) throw strategyError(status, data, 'Failed to load session media')
    const rawAssets = Array.isArray(data.assets) ? data.assets : []
    const assets: OpenCodeSessionAsset[] = []
    for (const entry of rawAssets) {
      const asset = normalizeStrategySessionAsset(entry, sessionId)
      if (asset) assets.push(asset)
    }
    return {
      session_id: sessionId,
      server: 'local',
      assets,
      has_more: data.has_more === true,
      cursor: typeof data.cursor === 'string' ? data.cursor : null,
      counts: isPlainRecord(data.counts)
        ? (data.counts as Partial<Record<OpenCodeSessionAsset['type'], number>>)
        : {},
      available: data.available !== false,
    }
  }
  const qs = ocServerQuery(opts.server, {
    cursor: opts.cursor || undefined,
    limit: opts.limit,
    counts: opts.cursor ? undefined : 'true',
  })
  const params = new URLSearchParams(qs.startsWith('?') ? qs.slice(1) : qs)
  for (const t of opts.types ?? []) params.append('type', t)
  const all = params.toString()
  const { status, data } = await fetchRetry<OpenCodeSessionAssetPage & { detail?: string }>(
    `/api/opencode/sessions/${encodeURIComponent(sessionId)}/assets${all ? `?${all}` : ''}`,
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to load session media')
  // A pool-host pane loads bytes through the same server as its index page: the content route
  // takes the server alone, never the index page's own cursor, limit or type filters.
  const serverQuery = ocServerQuery(opts.server)
  return { ...data, assets: data.assets.map((a) => (a.url && serverQuery ? { ...a, url: `${a.url}${serverQuery}` } : a)) }
}

export async function sendOpenCodePrompt(
  sessionId: string,
  text: string,
  opts: { server?: string; delivery?: 'steer' | 'queue'; idempotencyKey?: string } = {},
): Promise<Record<string, unknown>> {
  const cleanText = text.trim()
  const cleanSrv = (opts.server || '').trim()
  const delivery = opts.delivery === 'queue' ? 'queue' : 'steer'
  if (isStrategySessionHandle(sessionId)) {
    const idempotencyKey = (opts.idempotencyKey || '').trim() || newStrategyIdempotencyKey()
    const body: Record<string, unknown> = {
      text: cleanText,
      ...(delivery !== 'steer' ? { delivery } : {}),
      idempotency_key: idempotencyKey,
    }
    const signed = await strategySignedBody('strategy_prompt', sessionId, body)
    const { status, data } = await fetchJson<Record<string, unknown> & { detail?: string }>(
      `/api/strategy/sessions/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: 'POST',
        body: JSON.stringify(signed),
      },
    )
    if (status >= 400) throw strategyError(status, data, 'Failed to send OpenCode prompt')
    return data
  }
  const digestPayload: Record<string, unknown> = {
    session_id: sessionId,
    text: cleanText,
    server: cleanSrv,
    ...(delivery !== 'steer' ? { delivery } : {}),
  }
  const auth = await signWriteChallenge('opencode_prompt', sessionId, digestPayload)
  const { status, data } = await fetchJson<Record<string, unknown> & { detail?: string }>(
    `/api/opencode/sessions/${encodeURIComponent(sessionId)}/prompt`,
    {
      method: 'POST',
      body: JSON.stringify({
        text: cleanText,
        ...(cleanSrv ? { server: cleanSrv } : {}),
        ...(delivery !== 'steer' ? { delivery } : {}),
        challenge_id: auth.challenge_id,
        webauthn: auth.webauthn,
      }),
    },
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to send OpenCode prompt')
  return data
}

export async function abortOpenCodeTurn(
  sessionId: string,
  opts: { server?: string } = {},
): Promise<Record<string, unknown>> {
  const cleanSrv = (opts.server || '').trim()
  if (isStrategySessionHandle(sessionId)) {
    const signed = await strategySignedBody('strategy_cancel', sessionId, {})
    const { status, data } = await fetchJson<Record<string, unknown> & { detail?: string }>(
      `/api/strategy/sessions/${encodeURIComponent(sessionId)}/abort`,
      { method: 'POST', body: JSON.stringify(signed) },
    )
    if (status >= 400) throw strategyError(status, data, 'Failed to interrupt OpenCode turn')
    return data
  }
  const auth = await signWriteChallenge('opencode_abort', sessionId, {
    session_id: sessionId,
    server: cleanSrv,
  })
  const { status, data } = await fetchJson<Record<string, unknown> & { detail?: string }>(
    `/api/opencode/sessions/${encodeURIComponent(sessionId)}/abort`,
    {
      method: 'POST',
      body: JSON.stringify({
        ...(cleanSrv ? { server: cleanSrv } : {}),
        challenge_id: auth.challenge_id,
        webauthn: auth.webauthn,
      }),
    },
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to interrupt OpenCode turn')
  return data
}

export async function replyOpenCodePermission(
  sessionId: string,
  permId: string,
  decision: 'once' | 'always' | 'reject',
  opts: { server?: string; message?: string } = {},
): Promise<Record<string, unknown>> {
  const cleanSrv = (opts.server || '').trim()
  const cleanMsg = (opts.message || '').trim()
  if (isStrategySessionHandle(sessionId)) {
    if (!isStrategyPermissionHandle(permId)) {
      throw new Error('Invalid strategy permission handle.')
    }
    const body: Record<string, unknown> = {
      decision,
      ...(cleanMsg ? { message: cleanMsg } : {}),
    }
    const signed = await strategySignedBody('strategy_permission', `${sessionId}:${permId}`, body)
    const { status, data } = await fetchJson<Record<string, unknown> & { detail?: string }>(
      `/api/strategy/sessions/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(permId)}`,
      {
        method: 'POST',
        body: JSON.stringify(signed),
      },
    )
    if (status >= 400) throw strategyError(status, data, 'Failed to submit permission decision')
    return data
  }
  const digestPayload: Record<string, unknown> = {
    session_id: sessionId,
    perm_id: permId,
    decision,
    server: cleanSrv,
    ...(cleanMsg ? { message: cleanMsg } : {}),
  }
  const auth = await signWriteChallenge('opencode_permission', `${sessionId}:${permId}`, digestPayload)
  const { status, data } = await fetchJson<Record<string, unknown> & { detail?: string }>(
    `/api/opencode/sessions/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(permId)}`,
    {
      method: 'POST',
      body: JSON.stringify({
        decision,
        ...(cleanMsg ? { message: cleanMsg } : {}),
        ...(cleanSrv ? { server: cleanSrv } : {}),
        challenge_id: auth.challenge_id,
        webauthn: auth.webauthn,
      }),
    },
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to submit permission decision')
  return data
}

export async function unlinkStrategySession(sessionHandle: string): Promise<StrategyMutationResponse> {
  if (!isStrategySessionHandle(sessionHandle)) {
    throw new Error('Invalid strategy session handle.')
  }
  const signed = await strategySignedBody('strategy_session_unlink', sessionHandle, {})
  return strategyWrite<StrategyMutationResponse>(
    `/api/strategy/sessions/${encodeURIComponent(sessionHandle)}/unlink`,
    signed,
    'Failed to unlink the strategy session',
  )
}

export async function rotateStrategySession(
  sessionHandle: string,
  operation = 'read',
): Promise<StrategyMutationResponse> {
  if (!isStrategySessionHandle(sessionHandle)) {
    throw new Error('Invalid strategy session handle.')
  }
  const body: Record<string, unknown> = { operation }
  const signed = await strategySignedBody('strategy_session_rotate', sessionHandle, body)
  return strategyWrite<StrategyMutationResponse>(
    `/api/strategy/sessions/${encodeURIComponent(sessionHandle)}/rotate`,
    signed,
    'Failed to rotate the strategy session handle',
  )
}

export async function revokeStrategySession(sessionHandle: string): Promise<StrategyMutationResponse> {
  if (!isStrategySessionHandle(sessionHandle)) {
    throw new Error('Invalid strategy session handle.')
  }
  const signed = await strategySignedBody('strategy_session_revoke', sessionHandle, {})
  return strategyWrite<StrategyMutationResponse>(
    `/api/strategy/sessions/${encodeURIComponent(sessionHandle)}/revoke`,
    signed,
    'Failed to revoke the strategy session',
  )
}

/**
 * One page of the artifact listing: `GET /api/artifacts[?repo=<slug>]`, every
 * repository when no repo is given. The entries are the server's manifests and are
 * still untrusted; `buildArtifactsGallery` decides what may render.
 */
export async function listArtifacts(repo?: string | null): Promise<ArtifactManifest[]> {
  const slug = (repo || '').trim()
  const query = slug ? `?${new URLSearchParams({ repo: slug })}` : ''
  // Like every other read: a 502/503 during a deploy restart is waited out quietly.
  const { status, data } = await fetchRetry<{ artifacts?: unknown } & { detail?: string }>(`/api/artifacts${query}`, {
    cache: 'no-store',
  })
  if (status >= 400) throw failure(status, data.detail, 'Failed to load artifacts')
  const listing: unknown = Array.isArray(data) ? data : data?.artifacts
  return Array.isArray(listing) ? (listing as ArtifactManifest[]) : []
}

export interface ArtifactFrameDescriptor {
  /** The stored PNG's name beside the artifact: `<sha256>.png`. */
  frameFile: string
  sha256: string
  bytes: number
}

const FRAME_FILE_RE = /^[0-9a-f]{64}\.png$/
const HEX64_RE = /^[0-9a-f]{64}$/

/**
 * Store a paused video frame PNG beside its artifact:
 * `POST /api/artifacts/<id>/frames` with `Content-Type: image/png`. The server
 * validates the PNG signature, caps the body at 2 MB and names the file by its
 * sha256; repeating the same bytes is idempotent.
 */
export async function uploadArtifactFrame(artifactId: string, png: Blob): Promise<ArtifactFrameDescriptor> {
  const url = `/api/artifacts/${encodeURIComponent(artifactId)}/frames`
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'image/png', Accept: 'application/json' },
      body: png,
    })
  } catch {
    throw new Error(UNREACHABLE)
  }
  observeServerBuildHeader(res.headers.get('X-Amaryl-Build'))
  let data: unknown = null
  try {
    data = await res.json()
  } catch {
    data = null
  }
  if (!res.ok) {
    const detail =
      data && typeof data === 'object' && !Array.isArray(data) && typeof (data as { detail?: unknown }).detail === 'string'
        ? (data as { detail: string }).detail
        : undefined
    throw failure(res.status, detail, 'Failed to store the video frame')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid frame response')
  const record = data as Record<string, unknown>
  if (
    typeof record.frameFile !== 'string' ||
    !FRAME_FILE_RE.test(record.frameFile) ||
    typeof record.sha256 !== 'string' ||
    !HEX64_RE.test(record.sha256) ||
    typeof record.bytes !== 'number' ||
    !Number.isFinite(record.bytes) ||
    record.bytes < 0
  ) {
    throw new Error('Invalid frame response')
  }
  return { frameFile: record.frameFile, sha256: record.sha256, bytes: record.bytes }
}

/**
 * The guided review payload for `#/review`: the raw guide JSON and unified
 * diff text. Both stay untrusted; `GuidedReviewViewer` validates them before
 * rendering anything. `session` is the optional live session that owns the
 * review; comments can only be drafted when it is present.
 *
 * `artifactId` (optional) names one stored `*.review.json` artifact; absent
 * reads the bare `/api/review`.
 *
 * `pr` (optional) names the pull request the review is about and the head it
 * was written against; it is what the Approve gate checks live. `gate`
 * (optional) is the id of a Red Zone gate this verdict resolves.
 */
export interface ReviewPayload {
  guide: unknown
  patch: string
  session?: string
  pr?: unknown
  gate?: unknown
}

export async function getReview(artifactId?: string): Promise<ReviewPayload> {
  const id = (artifactId || '').trim()
  const url = id ? `/api/review?artifact=${encodeURIComponent(id)}` : '/api/review'
  const { status, data } = await fetchRetry<{
    guide?: unknown
    patch?: unknown
    session?: unknown
    pr?: unknown
    gate?: unknown
  } & { detail?: string }>(url, {
    cache: 'no-store',
  })
  if (status >= 400) throw failure(status, data.detail, 'Failed to load review')
  const session = typeof data?.session === 'string' && data.session.trim().length > 0 ? data.session.trim() : undefined
  return {
    guide: data?.guide,
    patch: typeof data?.patch === 'string' ? data.patch : '',
    ...(session ? { session } : {}),
    ...(data?.pr !== undefined ? { pr: data.pr } : {}),
    ...(data?.gate !== undefined ? { gate: data.gate } : {}),
  }
}

/**
 * The live head SHA and CI rollup of one pull request, read with the host `gh`
 * login. The server fails closed (an unreachable GitHub answers `unknown`), and
 * so does this: any failed read or malformed body is an error state, never a
 * status that could read as a pass. The caller decides what "unknown" means.
 */
export async function getReviewPrStatus(repo: string, number: number): Promise<PrLiveStatus> {
  const query = new URLSearchParams({ repo, number: String(number) })
  let status: number
  let data: unknown
  try {
    const result = await fetchRetry<unknown>(`/api/review/pr-status?${query.toString()}`, { cache: 'no-store' })
    status = result.status
    data = result.data
  } catch (err) {
    return { state: 'error', detail: err instanceof Error ? err.message : String(err) }
  }
  if (status >= 400) {
    const detail = (data as { detail?: unknown } | null)?.detail
    return { state: 'error', detail: typeof detail === 'string' ? detail : `Failed to read the PR status (${status})` }
  }
  return parsePrStatus(data)
}

// --- Declarative multi-window workspaces ([workspaces.*], [groups.*]) ---

export async function getWorkspaces(): Promise<WorkspaceSnapshotResponse> {
  const { status, data } = await fetchRetry<WorkspaceSnapshotResponse & { strategy_sessions?: unknown }>(
    '/api/workspaces',
    { cache: 'no-store' },
  )
  if (status >= 400) throw failure(status, data.detail, 'Failed to load workspace config')
  // The paired strategy snapshot rides along here; record whether the server sent it so
  // the strategy workspace never probes strategy routes on a server that does not serve them.
  syncStrategyWorkspaceFromWorkspacesPayload(data)
  return data
}

export async function reloadWorkspaces(
  expectedRevision: string,
): Promise<{ status: number; data: WorkspaceSnapshotResponse }> {
  return fetchJson<WorkspaceSnapshotResponse>('/api/workspaces/reload', {
    method: 'POST',
    body: JSON.stringify(expectedRevision ? { expected_revision: expectedRevision } : {}),
  })
}

export async function undoWorkspaces(
  expectedRevision: string,
): Promise<{ status: number; data: WorkspaceSnapshotResponse }> {
  return fetchJson<WorkspaceSnapshotResponse>('/api/workspaces/undo', {
    method: 'POST',
    body: JSON.stringify(expectedRevision ? { expected_revision: expectedRevision } : {}),
  })
}

export async function getArtifactFile(artifactId: string, fileName: string): Promise<string> {
  const url = `/api/artifacts/${encodeURIComponent(artifactId)}/files/${encodeURIComponent(fileName)}`
  let res: Response
  try {
    res = await fetch(url, {
      credentials: 'same-origin',
      headers: { Accept: 'text/html, text/plain;q=0.9, */*;q=0.1' },
    })
  } catch {
    throw new Error(UNREACHABLE)
  }
  observeServerBuildHeader(res.headers.get('X-Amaryl-Build'))
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    let detail = ''
    try {
      const parsed = JSON.parse(text) as { detail?: unknown }
      if (typeof parsed.detail === 'string') detail = parsed.detail
    } catch {
      detail = text
    }
    throw failure(res.status, detail.trim() || undefined, 'Failed to load artifact')
  }
  return res.text()
}

// --- Voice: hold-to-talk transcription and briefing readback (amaryl/audio.py) ---
//
// Both are reads in effect: a transcript only lands in a composer draft (never sent
// without the founder's confirmation) and speech is readback of text already on screen,
// so neither signs a write challenge. The audio body goes straight to the proxy, which
// forwards it in memory and never retains it; nothing here caches a recording.

export interface AudioCapabilities {
  transcription: boolean
  speech: boolean
}

export interface AudioTarget {
  server?: string
  pool_host?: string
}

function audioQuery(target: AudioTarget = {}): string {
  const params = new URLSearchParams()
  const server = (target.server || '').trim()
  const host = (target.pool_host || '').trim()
  if (server && server !== 'local') params.set('server', server)
  if (host) params.set('pool_host', host)
  const qs = params.toString()
  return qs ? `?${qs}` : ''
}

/** Which voice controls to show. Anything unusable is simply false; this never throws for a missing endpoint. */
export async function getAudioCapabilities(target: AudioTarget = {}): Promise<AudioCapabilities> {
  try {
    const res = await fetch(`/api/audio/capabilities${audioQuery(target)}`, {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
    if (!res.ok) return { transcription: false, speech: false }
    const data: unknown = await res.json()
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { transcription: false, speech: false }
    const record = data as Record<string, unknown>
    return { transcription: record.transcription === true, speech: record.speech === true }
  } catch {
    return { transcription: false, speech: false }
  }
}

/**
 * Transcribe one recorded clip through the Amaryl proxy. The body is the audio
 * and its type is the Content-Type, so the server can refuse a wrong or
 * oversized clip before reading a byte. Throws an ApiError carrying the status
 * (503 = unavailable, 413 = too long, 415 = unreadable, 422 = nothing heard).
 */
export async function transcribeAudio(
  audio: Blob,
  opts: AudioTarget & { language?: string } = {},
): Promise<string> {
  const params = new URLSearchParams(audioQuery(opts).replace(/^\?/, ''))
  const language = (opts.language || '').trim()
  if (language) params.set('language', language)
  const qs = params.toString()
  let res: Response
  try {
    res = await fetch(`/api/audio/transcription${qs ? `?${qs}` : ''}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': audio.type || 'audio/webm', Accept: 'application/json' },
      body: audio,
    })
  } catch {
    throw new Error(UNREACHABLE)
  }
  observeServerBuildHeader(res.headers.get('X-Amaryl-Build'))
  let data: unknown = null
  try {
    data = await res.json()
  } catch {
    data = null
  }
  const detail =
    data && typeof data === 'object' && !Array.isArray(data) && typeof (data as { detail?: unknown }).detail === 'string'
      ? (data as { detail: string }).detail
      : undefined
  if (!res.ok) throw failure(res.status, detail, 'Failed to transcribe the recording')
  const text = data && typeof data === 'object' ? (data as { text?: unknown }).text : undefined
  return typeof text === 'string' ? text : ''
}

/** One readback's audio, straight from the proxy. The proxy does not cache; the caller does, per briefing SHA. */
export async function synthesizeSpeech(text: string, target: AudioTarget = {}): Promise<{ blob: Blob; contentType: string }> {
  let res: Response
  try {
    res = await fetch('/api/audio/speech', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'audio/*' },
      body: JSON.stringify({ text, ...(target.server ? { server: target.server } : {}), ...(target.pool_host ? { pool_host: target.pool_host } : {}) }),
    })
  } catch {
    throw new Error(UNREACHABLE)
  }
  observeServerBuildHeader(res.headers.get('X-Amaryl-Build'))
  if (!res.ok) {
    let detail: string | undefined
    try {
      const parsed = (await res.json()) as { detail?: unknown }
      if (typeof parsed.detail === 'string') detail = parsed.detail
    } catch {
      detail = undefined
    }
    throw failure(res.status, detail, 'Failed to read this aloud')
  }
  const blob = await res.blob()
  return { blob, contentType: res.headers.get('content-type') || 'audio/mpeg' }
}
