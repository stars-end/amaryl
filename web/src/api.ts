import type {
  AgyAccountsResponse,
  AgyMessagesPage,
  AgySavedConversation,
  AgySchedule,
  AgySessionSnapshot,
  AgySessionsSummary,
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

export async function getOpenCodeMessages(
  sessionId: string,
  opts: { server?: string; cursor?: string; limit?: number } = {},
): Promise<OpenCodeSessionSnapshot> {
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
  opts: { server?: string; delivery?: 'steer' | 'queue' } = {},
): Promise<Record<string, unknown>> {
  const cleanText = text.trim()
  const cleanSrv = (opts.server || '').trim()
  const delivery = opts.delivery === 'queue' ? 'queue' : 'steer'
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
  const { status, data } = await fetchRetry<WorkspaceSnapshotResponse>('/api/workspaces', { cache: 'no-store' })
  if (status >= 400) throw failure(status, data.detail, 'Failed to load workspace config')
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
