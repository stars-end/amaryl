/**
 * Read-only Strategy destination view model.
 *
 * Pure projection of the GET /api/strategy/overview payload: pairing state,
 * observed fields, historical authorship, open requests and preferences are
 * computed here without DOM or network access so they can be unit tested.
 * Nothing in this module caches live owners/status/gates, and historical
 * records keep their own model/actor/role instead of borrowing the current one.
 */
import type {
  StrategyCapability,
  StrategyCollaborator,
  StrategyCollaboratorPosition,
  StrategyConversation,
  StrategyForum,
  StrategyHandoff,
  StrategyHome,
  StrategyHomeRef,
  StrategyIndexResponse,
  StrategyOverviewResponse,
  StrategyParticipant,
  StrategyPreference,
  StrategyPreferenceStatus,
  StrategyTopicResponse,
} from '../../types.ts'
import { capturePositionLabel, redactSensitiveText } from '../issues/strategyHomesModel.ts'

export type StrategyPairingState =
  | 'live'
  | 'mismatch'
  | 'stale'
  | 'unbound'
  | 'unknown'
  | 'ambiguous'
  | 'unavailable'

export type StrategyObservedFieldName = 'harness' | 'model' | 'version' | 'binding'

export interface StrategyObservedFieldView {
  field: StrategyObservedFieldName
  label: string
  value: string
  state: StrategyPairingState
  stateLabel: string
}

export interface StrategyIntendedView {
  role: string
  agent: string
  harness: string
  host: string
  apps: string[]
  counterpartRole: string | null
}

export interface StrategyParticipantView {
  role: string
  display: string
  state: StrategyPairingState
  stateLabel: string
  intended: StrategyIntendedView
  observed: Record<StrategyObservedFieldName, StrategyObservedFieldView>
  viewpoint: { present: boolean; text: string }
  contribution: { present: boolean; text: string }
  openRequest: { present: boolean; text: string }
  preference: {
    status: StrategyPreferenceStatus
    stateLabel: string
    summary: string | null
    text: string
  }
}

export interface StrategyHomeTopicView {
  id: string
  title: string
  alias: string
  status: string
  href: string
}

export interface StrategyHomeView {
  id: string
  title: string
  state: StrategyPairingState
  stateLabel: string
  focus: string
  direction: string
  questions: string[]
  evidence: string[]
  topics: StrategyHomeTopicView[]
}

export interface StrategyOverviewView {
  observedAt: string | null
  homes: StrategyHomeView[]
  participants: StrategyParticipantView[]
  collaborators: StrategyCollaboratorView[]
}

const STATE_LABELS: Record<StrategyPairingState, string> = {
  live: 'Live',
  mismatch: 'Mismatch',
  stale: 'Stale',
  unbound: 'Unbound',
  unknown: 'Unknown',
  ambiguous: 'Ambiguous',
  unavailable: 'Unavailable',
}

export function strategyStateLabel(state: StrategyPairingState): string {
  return STATE_LABELS[state] || 'Unknown'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function safeString(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return redactSensitiveText(String(value))
  }
  return ''
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    const text = safeString(value)
    if (text) return text
  }
  return ''
}

const STRATEGY_RAW_URL_RE = /https?:\/\/[^\s<>"'`]+/gi
const STRATEGY_RAW_BEAD_RE = /\bbd-[a-z0-9]+(?:\.[a-z0-9]+)*\b/gi
const STRATEGY_RAW_SHA_RE = /\b[0-9a-f]{40}\b/gi
const STRATEGY_CONTRACT_RE =
  /(read[- ]only projection|no writes?,? enrollment or sends|kind\s*=\s*['"]?strategy['"]?|zero read[- ]time inference|status[- ]change rule|authority caveat|binds only within its source text|not an adr|authorizes nothing)/i

/** Disposable trial/scratch records never appear in ordinary Strategy views. */
export function isDisposableStrategyRecord(...values: unknown[]): boolean {
  for (const value of values) {
    const text = safeString(value).trim().toLowerCase()
    if (!text) continue
    if (text.startsWith('trial-') || text.startsWith('trial_') || text.startsWith('trial ') || text.includes(' trial-')) return true
    if (text.includes('disposable')) return true
  }
  return false
}

/** Deterministic plain-text cleanup: removes raw ids, URLs, SHAs and contract boilerplate. */
export function strategyPlainText(value: unknown): string {
  let text = safeString(value)
  if (!text) return ''
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/gi, '$1')
  text = text.replace(STRATEGY_RAW_URL_RE, ' ')
  text = text.replace(STRATEGY_RAW_BEAD_RE, ' ')
  text = text.replace(STRATEGY_RAW_SHA_RE, ' ')
  const parts = text.split(/(?<=[.!?])\s|\n|\s[\u00b7|]\s/)
  return parts
    .filter((part) => part.trim() && !STRATEGY_CONTRACT_RE.test(part))
    .join(' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-:;,.]+|[\s\-:;,]+$/g, '')
}

/** Plain-English excerpt fallback: first sentence, deterministic, zero read-time inference. */
export function strategyPlainExcerpt(value: unknown, limit = 160): string {
  const text = strategyPlainText(value)
  if (!text) return ''
  const match = text.match(/^(.+?[.!?])(?:\s|$)/)
  let excerpt = match ? match[1] : text
  if (excerpt.length > limit) {
    excerpt = excerpt.slice(0, limit).replace(/\s+\S*$/, '').replace(/[\s,;:-]+$/, '') + '\u2026'
  }
  return excerpt
}

/** Raw locators, references and contract boilerplate that belong under Sources & details. */
export function strategySourcesDetails(...values: unknown[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (item: string) => {
    const text = item.trim()
    if (!text || seen.has(text)) return
    seen.add(text)
    out.push(text)
  }
  const visit = (value: unknown, depth = 0) => {
    if (value == null || depth > 2) return
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') add(item)
        visit(item, depth + 1)
      }
      return
    }
    if (isRecord(value)) {
      for (const key of ['href', 'url', 'source_href', 'summary', 'text', 'statement', 'title', 'id', 'reference']) {
        if (key in value) visit(value[key], depth + 1)
      }
      return
    }
    const text = safeString(value)
    if (!text) return
    for (const url of text.match(STRATEGY_RAW_URL_RE) || []) add(url.replace(/[.,);\]]+$/, ''))
    for (const bead of text.match(STRATEGY_RAW_BEAD_RE) || []) add(bead)
    for (const sha of text.match(STRATEGY_RAW_SHA_RE) || []) add(sha)
    for (const clause of text.split(/(?<=[.!?])\s|\n|\s[\u00b7|]\s/)) {
      if (STRATEGY_CONTRACT_RE.test(clause)) add(clause.trim())
    }
  }
  for (const value of values) visit(value)
  return out
}

/** Display text for a string or a summary/text/title/statement object; never serializes arbitrary keys. */
export function strategyTextItem(item: unknown): string {
  if (typeof item === 'string' || typeof item === 'number') return safeString(item)
  if (!isRecord(item)) return ''
  return firstString(item.summary, item.text, item.title, item.statement, item.name, item.label)
}

function textItems(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => strategyTextItem(item)).filter(Boolean)
}

function normalizeState(rawState: unknown, stale: unknown, available: unknown): StrategyPairingState {
  if (available === false) return 'unavailable'
  const state = String(rawState || '').trim().toLowerCase()
  if (state === 'bound') return 'live'
  if (
    state === 'live' ||
    state === 'mismatch' ||
    state === 'stale' ||
    state === 'unbound' ||
    state === 'unknown' ||
    state === 'ambiguous' ||
    state === 'unavailable'
  ) {
    return state
  }
  if (stale === true) return 'stale'
  return 'unknown'
}

function differs(intended: string, observed: string | null | undefined): boolean {
  const a = intended.trim().toLowerCase()
  const b = String(observed || '').trim().toLowerCase()
  if (!a || !b) return false
  return a !== b
}

function pairingMismatch(raw: StrategyParticipant, binding: Record<string, unknown>): boolean {
  if (differs(String(raw.agent || ''), typeof binding.agent === 'string' ? binding.agent : '')) return true
  if (differs(String(raw.harness || ''), typeof binding.harness === 'string' ? binding.harness : '')) return true
  if (differs(String(raw.host || ''), typeof binding.host === 'string' ? binding.host : '')) return true
  const app = typeof binding.app === 'string' ? binding.app : ''
  if (Array.isArray(raw.apps) && raw.apps.length && app) {
    const intended = raw.apps.map((item) => String(item || '').trim().toLowerCase()).filter(Boolean)
    if (intended.length && !intended.includes(app.trim().toLowerCase())) return true
  }
  return false
}

/**
 * Pairing state of one permanent participant. Never infers live from a missing
 * binding; stale/ambiguous/unbound/unknown win over a surface-level "live".
 */
export function resolvePairingState(raw: StrategyParticipant): StrategyPairingState {
  const state = String(raw.state || '').trim().toLowerCase()
  const binding = isRecord(raw.binding) ? raw.binding : null
  const bindingState = String(binding?.state || '').trim().toLowerCase()
  const bindings = Array.isArray(raw.bindings) ? raw.bindings : []
  if (state === 'unavailable' || (raw as { available?: unknown }).available === false) return 'unavailable'
  if (raw.ambiguous === true || state === 'ambiguous' || bindingState === 'ambiguous' || bindings.length > 1)
    return 'ambiguous'
  if (raw.stale === true || state === 'stale' || binding?.stale === true || bindingState === 'stale') return 'stale'
  if (state === 'unknown') return 'unknown'
  if (!binding) {
    if (state === 'unbound' || raw.bound === false) return 'unbound'
    return 'unknown'
  }
  if (state === 'unbound' || raw.bound === false || bindingState === 'unbound') return 'unbound'
  if (pairingMismatch(raw, binding)) return 'mismatch'
  if (bindingState === 'unknown') return 'unknown'
  if (bindingState === 'live' || bindingState === 'bound' || state === 'live' || raw.bound === true) return 'live'
  return 'unknown'
}

function observedField(
  field: StrategyObservedFieldName,
  label: string,
  value: string,
  state: StrategyPairingState,
): StrategyObservedFieldView {
  return { field, label, value: value || strategyStateLabel(state), state, stateLabel: strategyStateLabel(state) }
}

function buildObserved(
  raw: StrategyParticipant,
  state: StrategyPairingState,
): Record<StrategyObservedFieldName, StrategyObservedFieldView> {
  const binding = isRecord(raw.binding) ? raw.binding : null
  const capture = isRecord(raw.latest_capture) ? raw.latest_capture : null
  const observedHarness = binding ? safeString(binding.harness) : ''
  const observedModel = capture ? safeString(capture.model) : ''
  const revision =
    binding && typeof binding.revision === 'number' && Number.isFinite(binding.revision)
      ? `Revision ${binding.revision}`
      : binding && typeof binding.revision === 'string' && binding.revision.trim()
        ? `Revision ${safeString(binding.revision)}`
        : ''
  const bindingState = binding ? String(binding.state || '').trim().toLowerCase() : ''
  const bindingValue = !binding
    ? ''
    : bindingState === 'live' || bindingState === 'bound'
      ? `Bound · ${bindingState}`
      : bindingState === 'stale'
        ? 'Bound · stale'
        : bindingState === 'ambiguous'
          ? 'Bound · ambiguous'
          : bindingState === 'unbound'
            ? 'Unbound'
            : `Bound · ${bindingState || 'unknown'}`

  if (state === 'unknown') {
    return {
      harness: observedField('harness', 'Observed harness', 'Unknown', 'unknown'),
      model: observedField('model', 'Observed model', 'Unknown', 'unknown'),
      version: observedField('version', 'Observed version', 'Unknown', 'unknown'),
      binding: observedField('binding', 'Binding state', 'Unknown', 'unknown'),
    }
  }
  if (state === 'unavailable') {
    return {
      harness: observedField('harness', 'Observed harness', 'Unavailable', 'unavailable'),
      model: observedField('model', 'Observed model', 'Unavailable', 'unavailable'),
      version: observedField('version', 'Observed version', 'Unavailable', 'unavailable'),
      binding: observedField('binding', 'Binding state', 'Unavailable', 'unavailable'),
    }
  }
  if (state === 'unbound') {
    return {
      harness: observedField('harness', 'Observed harness', 'Not recorded', 'unbound'),
      model: observedField('model', 'Observed model', 'Not recorded', 'unbound'),
      version: observedField('version', 'Observed version', 'Not recorded', 'unbound'),
      binding: observedField('binding', 'Binding state', 'No binding recorded', 'unbound'),
    }
  }
  if (state === 'stale') {
    return {
      harness: observedField('harness', 'Observed harness', observedHarness || 'Unknown', 'stale'),
      model: observedField('model', 'Observed model', observedModel || 'Unknown', 'stale'),
      version: observedField('version', 'Observed version', revision || 'Unknown', 'stale'),
      binding: observedField('binding', 'Binding state', bindingValue || 'Unknown', 'stale'),
    }
  }
  if (state === 'ambiguous') {
    return {
      harness: observedField('harness', 'Observed harness', observedHarness || 'Ambiguous', 'ambiguous'),
      model: observedField('model', 'Observed model', observedModel || 'Ambiguous', 'ambiguous'),
      version: observedField('version', 'Observed version', revision || 'Ambiguous', 'ambiguous'),
      binding: observedField('binding', 'Binding state', bindingValue || 'Ambiguous', 'ambiguous'),
    }
  }

  // live or mismatch: each observed row carries its own state.
  const harnessState: StrategyPairingState =
    observedHarness && raw.harness && differs(String(raw.harness), observedHarness)
      ? 'mismatch'
      : observedHarness
        ? 'live'
        : 'unknown'
  return {
    harness: observedField('harness', 'Observed harness', observedHarness || 'Unknown', harnessState),
    model: observedField('model', 'Observed model', observedModel || 'Unknown', observedModel ? 'live' : 'unknown'),
    version: observedField('version', 'Observed version', revision || 'Unknown', revision ? 'live' : 'unknown'),
    binding: observedField('binding', 'Binding state', bindingValue || 'Unknown', bindingValue ? 'live' : 'unknown'),
  }
}

function buildViewpoint(raw: StrategyParticipant): { present: boolean; text: string } {
  const value = raw.retained_viewpoint
  if (value === null || value === undefined) return { present: false, text: 'No retained viewpoint recorded' }
  if (typeof value === 'string') {
    const text = safeString(value)
    return text ? { present: true, text } : { present: false, text: 'No retained viewpoint recorded' }
  }
  if (!isRecord(value)) return { present: false, text: 'No retained viewpoint recorded' }
  const summary = firstString(value.summary, value.text, value.statement)
  const model = safeString(value.model)
  const role = safeString(value.role)
  const position = safeString(value.position)
  const parts = [summary, model ? `model ${model}` : '', role ? `role ${role}` : '', position ? `position ${position}` : ''].filter(Boolean)
  if (!parts.length) return { present: false, text: 'No retained viewpoint recorded' }
  return { present: true, text: parts.join(' · ') }
}

function buildContribution(raw: StrategyParticipant): { present: boolean; text: string } {
  const value = raw.last_contribution
  if (value === null || value === undefined) return { present: false, text: 'No contribution recorded' }
  if (typeof value === 'string') {
    const text = safeString(value)
    return text ? { present: true, text } : { present: false, text: 'No contribution recorded' }
  }
  if (!isRecord(value)) return { present: false, text: 'No contribution recorded' }
  const summary = firstString(value.summary, value.text)
  const model = safeString(value.model)
  const actor = safeString(value.actor)
  const role = safeString(value.role)
  const provenance = safeString(value.provenance)
  const relayedFrom = safeString(value.relayed_from)
  const take = safeString(value.take)
  const at = firstString(value.at, value.created_at)
  const parts = [
    summary,
    model ? `model ${model}` : '',
    actor ? `actor ${actor}` : '',
    role ? `role ${role}` : '',
    provenance ? `provenance ${provenance}` : '',
    relayedFrom ? `relayed from ${relayedFrom}` : '',
    take ? `take ${take}` : '',
    at ? `at ${at}` : '',
  ].filter(Boolean)
  if (!parts.length) return { present: false, text: 'No contribution recorded' }
  return { present: true, text: parts.join(' · ') }
}

function roleList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => {
      if (typeof item === 'string' || typeof item === 'number') return safeString(item)
      if (isRecord(item)) {
        const role = firstString(item.role, item.to, item.participant, item.id)
        const state = firstString(item.state, item.status)
        if (!role) return ''
        return state ? `${role} (${state})` : role
      }
      return ''
    })
    .filter(Boolean)
}

function buildOpenRequest(raw: StrategyParticipant): { present: boolean; text: string } {
  const value = raw.open_request
  if (!isRecord(value)) return { present: false, text: 'No open request' }
  const parts: string[] = []
  const summary = safeString(value.summary)
  if (summary) parts.push(summary)
  const pending = roleList(value.pending)
  if (pending.length) parts.push(`pending ${pending.join(', ')}`)
  else if (value.pending === true) parts.push('pending')
  else if (typeof value.pending === 'number' && value.pending > 0) parts.push(`pending ${value.pending}`)
  const missing = roleList(value.missing_first_takes)
  if (missing.length) parts.push(`missing first takes ${missing.join(', ')}`)
  const invitations = roleList(value.invitations)
  if (invitations.length) parts.push(`invitations ${invitations.join(', ')}`)
  if (Array.isArray(value.rounds)) {
    for (const round of value.rounds) {
      if (typeof round === 'string' || typeof round === 'number') {
        const text = safeString(round)
        if (text) parts.push(`round ${text}`)
      } else if (isRecord(round)) {
        const key = firstString(round.round_key, round.key, round.id)
        const mode = firstString(round.mode, round.state, round.status)
        const pendingRound = roleList(round.pending)
        const missingRound = roleList(round.missing_first_takes)
        const roundParts = [
          key ? `round ${key}` : '',
          mode ? `mode ${mode}` : '',
          pendingRound.length ? `pending ${pendingRound.join(', ')}` : '',
          missingRound.length ? `missing first takes ${missingRound.join(', ')}` : '',
        ].filter(Boolean)
        if (roundParts.length) parts.push(roundParts.join(' '))
      }
    }
  }
  if (!parts.length) return { present: false, text: 'No open request' }
  return { present: true, text: parts.join(' · ') }
}

function normalizePreference(raw: unknown): StrategyParticipantView['preference'] {
  let status: StrategyPreferenceStatus = 'not_recorded'
  let summary: string | null = null
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase()
    if (lower === 'unknown' || lower === 'unavailable') status = lower === 'unavailable' ? 'unavailable' : 'unknown'
    else if (lower === 'not recorded' || lower === 'not_recorded' || lower === 'not-recorded' || lower === 'none')
      status = 'not_recorded'
    else if (lower) {
      status = 'recorded'
      summary = safeString(raw)
    }
  } else if (isRecord(raw)) {
    const pref = raw as StrategyPreference & Record<string, unknown>
    const rawStatus = String(pref.status || '').trim().toLowerCase()
    if (rawStatus === 'recorded' || rawStatus === 'unknown' || rawStatus === 'not_recorded' || rawStatus === 'unavailable') {
      status = rawStatus
    } else if (rawStatus === 'not recorded' || rawStatus === 'not-recorded' || rawStatus === 'none') {
      status = 'not_recorded'
    } else if (pref.recorded === false) {
      status = 'not_recorded'
    } else {
      status = 'unknown'
    }
    summary = firstString(pref.summary) || null
  }
  const label =
    status === 'recorded'
      ? 'Recorded'
      : status === 'unknown'
        ? 'Unknown'
        : status === 'unavailable'
          ? 'Unavailable'
          : 'Not recorded'
  const text =
    status === 'recorded'
      ? `Preference: ${summary || 'Recorded'}`
      : status === 'unknown'
        ? 'Preference: Unknown'
        : status === 'unavailable'
          ? 'Preference: Unavailable'
          : 'Preference: Not recorded'
  return { status, stateLabel: label, summary: status === 'recorded' ? summary : null, text }
}

function normalizeHomeTopic(ref: StrategyHomeRef | string, index: number): StrategyHomeTopicView | null {
  let id = ''
  let title = ''
  let alias = ''
  let status = ''
  if (typeof ref === 'string') {
    id = safeString(ref)
    title = id
  } else if (isRecord(ref)) {
    id = firstString(ref.id)
    title = firstString(ref.title, ref.id)
    alias = firstString(ref.alias)
    status = firstString(ref.status)
  }
  if (!id) return null
  if (isDisposableStrategyRecord(id, title, alias)) return null
  return {
    id,
    title: title || id || `Topic ${index + 1}`,
    alias,
    status,
    href: `#/strategy/discussions/${encodeURIComponent(id)}`,
  }
}

export function normalizeStrategyHome(raw: StrategyHome, index = 0): StrategyHomeView {
  const state = normalizeState(raw.state, raw.stale, raw.available)
  const topics = Array.isArray(raw.linked_topics)
    ? raw.linked_topics
        .map((ref, idx) => normalizeHomeTopic(ref, idx))
        .filter((item): item is StrategyHomeTopicView => item !== null)
    : []
  const founderDirections = textItems(raw.founder_directions)
  const direction =
    firstString(raw.evidence_backed_direction, raw.direction, founderDirections[0]) ||
    'No evidence-backed direction recorded'
  const questions = textItems(raw.open_questions)
  const evidence = textItems(raw.evidence)
  return {
    id: firstString(raw.id, raw.slot) || `home-${index + 1}`,
    title: firstString(raw.title, raw.slot) || 'Untitled strategy home',
    state,
    stateLabel: strategyStateLabel(state),
    focus: firstString(raw.current_focus) || 'No current focus recorded',
    direction,
    questions,
    evidence,
    topics,
  }
}

export function normalizeStrategyParticipant(raw: StrategyParticipant): StrategyParticipantView {
  const state = resolvePairingState(raw)
  const role = firstString(raw.role)
  const display = firstString(raw.display, raw.role) || 'Unknown participant'
  const intended: StrategyIntendedView = {
    role,
    agent: firstString(raw.agent) || 'Unknown',
    harness: firstString(raw.harness) || 'Unknown',
    host: firstString(raw.host) || 'Unknown',
    apps: Array.isArray(raw.apps) ? raw.apps.map((app) => safeString(app)).filter(Boolean) : [],
    counterpartRole: firstString(raw.counterpart_role) || null,
  }
  return {
    role,
    display,
    state,
    stateLabel: strategyStateLabel(state),
    intended,
    observed: buildObserved(raw, state),
    viewpoint: buildViewpoint(raw),
    contribution: buildContribution(raw),
    openRequest: buildOpenRequest(raw),
    preference: normalizePreference(raw.preference),
  }
}

export function buildStrategyOverview(data: StrategyOverviewResponse | null | undefined): StrategyOverviewView {
  if (!data) return { observedAt: null, homes: [], participants: [], collaborators: [] }
  const homes = Array.isArray(data.homes)
    ? data.homes
        .map((home, index) => normalizeStrategyHome(home, index))
        .filter((home) => !isDisposableStrategyRecord(home.id, home.title))
    : []
  const rawCollaborators = Array.isArray(data.collaborators)
    ? data.collaborators
        .map((entry) => normalizeCollaborator(entry))
        .filter((item): item is StrategyCollaboratorView => item !== null)
    : []
  const collaborators: StrategyCollaboratorView[] = []
  const collaboratorKeys = new Set<string>()
  for (const collaborator of rawCollaborators) {
    if (isDisposableStrategyRecord(collaborator.role, collaborator.display)) continue
    const key = (collaborator.role || collaborator.display).trim().toLowerCase()
    if (!key || collaboratorKeys.has(key)) continue
    collaboratorKeys.add(key)
    collaborators.push(collaborator)
  }
  const participants: StrategyParticipantView[] = []
  const participantKeys = new Set<string>()
  for (const rawParticipant of Array.isArray(data.participants) ? data.participants : []) {
    const participant = normalizeStrategyParticipant(rawParticipant)
    const key = (participant.role || participant.display).trim().toLowerCase()
    if (isDisposableStrategyRecord(participant.role, participant.display)) continue
    if (key && participantKeys.has(key)) continue
    if (key) participantKeys.add(key)
    participants.push(participant)
  }
  return {
    observedAt: safeString(data.observed_at) || null,
    homes,
    participants,
    collaborators,
  }
}

/** True when the overview payload is a successful, available projection. */
export function strategyOverviewAvailable(data: StrategyOverviewResponse | null | undefined): boolean {
  return !!data && data.available === true
}

// --- Discussions, topic reader and participant compare projections ---

export type StrategyPosition = 'agree' | 'amend' | 'object' | 'uncertain' | 'unknown'
export type StrategyTake = 'first' | 'followup' | 'unknown'

export interface StrategyProvenanceView {
  provenance: string
  label: string
  relayedFrom: string | null
  isGuest: boolean
  isRelay: boolean
  isLegacy: boolean
}

export interface StrategySynthesisView {
  key: string
  summary: string
  text: string
  actor: string
  model: string
  role: string
  at: string | null
  revision: number | null
  commentRevision: number | null
  through: number | null
  coverage: string
  provenance: StrategyProvenanceView
  evidence: string[]
  openQuestions: string[]
  uncertainties: string[]
  implications: string[]
  legacy: boolean
  attributionMissing: boolean
  malformed: boolean
  warning: string
}

export interface StrategyCaptureView {
  key: string
  role: string
  display: string
  actor: string
  model: string
  client: string
  roundKey: string
  take: StrategyTake
  takeLabel: string
  provenance: StrategyProvenanceView
  position: StrategyPosition
  positionLabel: string
  summary: string
  text: string
  at: string | null
  commentRevision: number | null
  bindingRevision: number | null
  legacy: boolean
  attributionMissing: boolean
  attributed: boolean
  malformed: boolean
  warning: string
  evidence: string[]
  openQuestion: string
  uncertainty: string
  implications: string[]
}

export interface StrategyRoundView {
  roundKey: string
  mode: string
  participants: string[]
  evidence: string[]
  question: string
  summary: string
  revision: number | null
  actor: string
  model: string
  at: string | null
  firstTakes: StrategyCaptureView[]
  firstTakeRoles: string[]
  missingFirstTakes: string[]
  relayed: boolean
  complete: boolean
  warning: string
}

export interface StrategyTopicParticipantView {
  role: string
  display: string
  state: StrategyPairingState
  stateLabel: string
  membership: string
  model: string
  actor: string
  client: string
  revision: number | null
  checkpoint: number | null
  commentRevision: number | null
  latestCapture: StrategyCaptureView | null
  lastContribution: StrategyCaptureView | null
  openRequestText: string
  hasOpenRequest: boolean
  preference: StrategyParticipantView['preference']
}

export interface StrategyHomeRefView {
  id: string
  title: string
  domain: string
  domainKey: string
  status: string
  href: string
}

export interface StrategyEvidenceItemView {
  text: string
  source: string
  sourceKind: 'topic' | 'synthesis' | 'capture' | 'round'
}

export interface StrategyDissentView {
  text: string
  summary: string
  position: StrategyPosition
  positionLabel: string
  role: string
  display: string
  actor: string
  takeLabel: string
  provenanceLabel: string
}

export interface StrategyHistoryEntryView {
  kind: 'synthesis' | 'capture' | 'round' | 'version'
  key: string
  revision: number | null
  at: string | null
  summary: string
  actor: string
  model: string
  role: string
  positionLabel: string
  takeLabel: string
  provenanceLabel: string
  href: string
}

export interface StrategyCheckpointChanges {
  checkpoint: number
  captures: StrategyCaptureView[]
  syntheses: StrategySynthesisView[]
  deltas: StrategyCaptureView[]
  revisionAdvanced: boolean
  hasChanges: boolean
  summary: string
}

export interface StrategyTopicView {
  available: boolean
  reason: string | null
  observedAt: string | null
  issueId: string
  title: string
  headline: string
  takeaway: string
  sourcesDetails: string[]
  alias: string
  domain: string
  revision: number | null
  sinceRevision: number | null
  checkpoint: number | null
  status: string
  statusLabel: string
  isClosed: boolean
  isDispatch: boolean
  closedNonDispatch: boolean
  homes: StrategyHomeRefView[]
  homeSlots: string[]
  participants: StrategyTopicParticipantView[]
  synthesis: StrategySynthesisView | null
  currentSynthesis: StrategySynthesisView | null
  syntheses: StrategySynthesisView[]
  captures: StrategyCaptureView[]
  deltas: StrategyCaptureView[]
  uncoveredDeltas: StrategyCaptureView[]
  laterDeltas: StrategyCaptureView[]
  subsequent: StrategyCaptureView[]
  newCaptures: StrategyCaptureView[]
  newSyntheses: StrategySynthesisView[]
  agreement: StrategyDissentView[]
  dissent: StrategyDissentView[]
  openQuestions: string[]
  uncertainties: string[]
  evidence: StrategyEvidenceItemView[]
  implications: string[]
  rounds: StrategyRoundView[]
  history: StrategyHistoryEntryView[]
  warnings: string[]
  memberships: string[]
  invitations: string[]
  invitationState: string
  hasOpenRequest: boolean
  openRequestText: string
  ambiguous: boolean
  checkpointChanges: StrategyCheckpointChanges | null
  rawDecisions: StrategyDecisionView[]
  forum: StrategyForumView
}

export interface StrategyDecisionView {
  id: string
  title: string
  status: string
  statusLabel: string
  summary: string
  sourceLabel: string
  sourceHref: string
  sourceVersion: string
  domains: string[]
}

export interface StrategyDecisionsView {
  accepted: StrategyDecisionView[]
  proposals: StrategyDecisionView[]
  indexAvailable: boolean
  indexReason: string | null
}

export interface StrategyDiscussionHomeView {
  id: string
  title: string
  domain: string
  domainKey: string
  status: string
}

export interface StrategyDiscussionEntryView {
  id: string
  title: string
  headline: string
  takeaway: string
  sourcesDetails: string[]
  alias: string
  status: string
  href: string
  homes: StrategyDiscussionHomeView[]
  participants: Array<{ role: string; display: string; stateLabel: string }>
  roles: string[]
  modes: string[]
  hasOpenRequest: boolean
  openRequestText: string
  hasActivity: boolean
  activityKind: 'active' | 'idle'
  activityLabel: string
  latestAt: string | null
  revision: number | null
  synthesisSummary: string
  available: boolean
  reason: string | null
  state: 'ready' | 'unavailable' | 'error' | 'pending'
  stateLabel: string
  ambiguous: boolean
  searchText: string
}

export interface StrategyDiscussionFilters {
  query: string
  domain: string
  role: string
  mode: string
  openRequest: 'all' | 'with' | 'without'
  activity: 'all' | 'active' | 'idle'
}

export const EMPTY_STRATEGY_DISCUSSION_FILTERS: StrategyDiscussionFilters = {
  query: '',
  domain: '',
  role: '',
  mode: '',
  openRequest: 'all',
  activity: 'all',
}

export interface StrategyCompareTakeView {
  key: string
  position: StrategyPosition
  positionLabel: string
  summary: string
  take: StrategyTake
  takeLabel: string
  provenanceLabel: string
  relayedFrom: string | null
  isGuest: boolean
  isRelay: boolean
  evidence: string[]
  openQuestion: string
  uncertainty: string
  at: string | null
  commentRevision: number | null
  malformed: boolean
}

export interface StrategyCompareColumnView {
  key: string
  topicId: string
  topicTitle: string
  topicHref: string
  role: string
  display: string
  domains: string[]
  stateLabel: string
  takes: StrategyCompareTakeView[]
  firstTakes: StrategyCompareTakeView[]
  missing: boolean
  missingLabel: string
  uniqueAdditions: string[]
}

export interface StrategyCompareSynthesisView {
  topicId: string
  topicTitle: string
  href: string
  currentSummary: string
  revision: number | null
  versions: Array<{ key: string; revision: number | null; at: string | null; summary: string; provenanceLabel: string }>
  changed: boolean
  changeLabel: string
}

export interface StrategyCompareView {
  scope: 'within' | 'across'
  domain: string
  domains: Array<{ key: string; label: string }>
  roles: Array<{ role: string; display: string }>
  columns: StrategyCompareColumnView[]
  questions: string[]
  evidence: string[]
  disagreement: Array<{ role: string; display: string; positionLabel: string; summary: string }>
  convergence: string[]
  missing: Array<{ role: string; display: string; label: string }>
  synthesis: StrategyCompareSynthesisView[]
}

export interface StrategyHandoffView {
  label: string
  instructions: string
}

export interface StrategyConversationView {
  key: string
  label: string
  role: string
  home: string
  app: string
  profile: string
  alias: string
  state: string
  status: string
  actor: string
  at: string | null
  bindingRevision: number | null
  commentRevision: number | null
  revision: number | null
  isCurrent: boolean
  isFork: boolean
  successor: string
  replacedBy: string
  closedByLeft: string
}

export interface StrategyPositionView {
  target: string
  targetKind: string
  targetAlias: string
  targetTitle: string
  role: string
  summary: string
  openQuestion: string
  callForEvidence: string
  uncertainty: string
  founderDirection: string
  roundKey: string
  at: string | null
  position: StrategyPosition
  positionLabel: string
  take: StrategyTake
  takeLabel: string
  provenance: StrategyProvenanceView
  revision: number | null
  commentRevision: number | null
  evidence: string[]
  authorityReferences: string[]
}

export interface StrategyObligationView {
  owner: string
  role: string
  participant: string
  slot: string
  agent: string
  topic: string
  topicAlias: string
  source: string
  kind: string
  state: string
  status: string
  summary: string
  question: string
  text: string
  mode: string
  exposure: string
  from: string
  deadline: string
  roundKey: string
  round: string
  responseStatus: string
  revision: number | null
  bindingRevision: number | null
  commentRevision: number | null
  outstanding: boolean
  missing: boolean
  answered: boolean
  late: boolean
  cancelled: boolean
  expired: boolean
  declined: boolean
  partial: boolean
  relayed: boolean
  guest: boolean
  evidence: string[]
  lateResponse: string
}

export interface StrategyForumRefView {
  id: string
  title: string
  alias: string
  name: string
  label: string
  slot: string
  status: string
  domain: string
  state: string
  relation: string
  href: string
  reference: string
  text: string
}

export interface StrategyOutcomeView {
  id: string
  title: string
  status: string
  outcome: string
  category: string
  issueType: string
  updatedAt: string | null
  state: string
  labels: string[]
  relationTypes: string[]
  missing: boolean
  href: string
  reference: string
  text: string
}

export interface StrategyRoleStateView {
  role: string
  display: string
  slot: string
  agent: string
  harness: string
  topic: string
  topicAlias: string
  state: string
  eligible: boolean
  joined: boolean
  hasReply: boolean
  joinedNoAnswer: boolean
  bound: boolean
  ambiguous: boolean
  missing: boolean
  owedReply: boolean
  outstanding: boolean
  checkpoint: number | null
  membershipText: string
  obligations: StrategyObligationView[]
  unansweredObligations: StrategyObligationView[]
  identity: string
}

export interface StrategyLateCorrectionView {
  key: string
  source: string
  role: string
  participant: string
  summary: string
  reason: string
  position: StrategyPosition
  positionLabel: string
  revision: number | null
  text: string
}

export interface StrategyForumView {
  available: boolean
  reason: string | null
  observedAt: string | null
  schema: string
  checkpoint: number | null
  explicitCheckpoint: number | null
  originalQuestion: string
  currentSynthesis: StrategySynthesisView | null
  throughRevision: number | null
  revisionsSinceCheckpoint: string[]
  capturesSinceCheckpoint: StrategyCaptureView[]
  synthesesSinceCheckpoint: StrategySynthesisView[]
  dissent: StrategyDissentView[]
  callsForEvidence: string[]
  unansweredObligations: StrategyObligationView[]
  missingRoles: string[]
  missingSlots: string[]
  roleStates: StrategyRoleStateView[]
  authorityRefs: StrategyForumRefView[]
  outcomes: StrategyOutcomeView[]
  postSynthesisChanges: boolean
  lateCorrections: StrategyLateCorrectionView[]
  cursorStatus: string
  cursorLabel: string
  stateHash: string
  readOnly: boolean
  nonDispatching: boolean
  zeroInference: boolean
  hasChangesSinceCheckpoint: boolean
}

export interface StrategyCollaboratorView {
  role: string
  display: string
  slot: string
  agent: string
  harness: string
  available: boolean
  reason: string | null
  bound: boolean | null
  ambiguous: boolean | null
  state: string
  stateLabel: string
  capability: StrategyCapability
  capabilityLabel: string
  capabilityReason: string | null
  liveChatEnabled: false
  handoff: StrategyHandoffView
  currentConversation: StrategyConversationView | null
  conversationHistory: StrategyConversationView[]
  replacedConversations: StrategyConversationView[]
  positions: StrategyPositionView[]
  evidence: string[]
  openObligations: StrategyObligationView[]
  openQuestions: string[]
  historyCount: number
  replacedCount: number
}

function intOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return Math.trunc(parsed)
  }
  return null
}

function normalizePosition(value: unknown): StrategyPosition {
  const raw = String(value ?? '').trim().toLowerCase()
  if (raw === 'agree' || raw === 'amend' || raw === 'object' || raw === 'uncertain') return raw
  return 'unknown'
}

function normalizeTake(value: unknown): StrategyTake {
  const raw = String(value ?? '').trim().toLowerCase().replace(/[-\s]+/g, '_')
  if (raw === 'first' || raw === 'first_pass' || raw === 'first_take') return 'first'
  if (raw === 'followup' || raw === 'follow_up' || raw === 'follow_up_take') return 'followup'
  return 'unknown'
}

export function strategyTakeLabel(take: StrategyTake): string {
  if (take === 'first') return 'First pass (independent)'
  if (take === 'followup') return 'Follow-up (informed response)'
  return 'Take unknown'
}

export function strategyPositionLabel(position: StrategyPosition): string {
  return capturePositionLabel(position)
}

export function captureIdentityLabel(
  capture: Pick<StrategyCaptureView, 'display' | 'role' | 'actor'> & { attributionMissing?: boolean },
): string {
  if (capture.attributionMissing === true) return 'Unattributed'
  return firstString(capture.display, capture.role, capture.actor) || 'Unattributed'
}

export function strategyTopicStatusLabel(raw: Record<string, unknown>): {
  status: string
  statusLabel: string
  isClosed: boolean
  isDispatch: boolean
  closedNonDispatch: boolean
} {
  const status = firstString(raw.status, raw.state).toLowerCase() || 'unknown'
  const isClosed = status === 'closed' || status === 'archived' || status === 'done' || raw.closed === true
  const explicitDispatchFalse = raw.dispatch === false || raw.is_dispatch === false
  const isDispatch =
    raw.dispatch === true ||
    raw.is_dispatch === true ||
    (!explicitDispatchFalse && String(raw.kind || raw.topic_kind || '').trim().toLowerCase() === 'dispatch')
  const closedNonDispatch = isClosed && !isDispatch
  let statusLabel = 'Status unknown'
  if (isClosed) statusLabel = closedNonDispatch ? 'Closed · not a decision' : 'Closed dispatch'
  else if (status === 'deferred') statusLabel = 'Deferred'
  else if (status === 'open' || status === 'active') statusLabel = 'Open'
  return { status, statusLabel, isClosed, isDispatch, closedNonDispatch }
}

function normalizeProvenance(
  rawValue: unknown,
  relayedFromRaw: unknown,
  guestFlag: unknown,
  legacyFlag: unknown,
): StrategyProvenanceView {
  const relayedFrom = safeString(relayedFromRaw) || null
  const raw = String(rawValue ?? '').trim().toLowerCase().replace(/[-\s]+/g, '_')
  const isGuest = guestFlag === true || raw === 'guest' || raw === 'guest_relay' || raw === 'relayed_guest'
  const isLegacy = legacyFlag === true || raw === 'legacy'
  const isRelay = !!relayedFrom || raw === 'relayed' || raw === 'relay' || raw === 'relayed_from'
  let provenance = 'direct'
  if (isGuest) provenance = 'guest'
  else if (isRelay) provenance = 'relayed'
  else if (isLegacy) provenance = 'legacy'
  else if (raw && raw !== 'direct') provenance = 'unknown'
  const label = isGuest
    ? relayedFrom
      ? `Guest · relayed from ${relayedFrom}`
      : 'Guest contribution'
    : isRelay
      ? relayedFrom
        ? `Relayed from ${relayedFrom}`
        : 'Relayed'
      : isLegacy
        ? 'Legacy entry'
        : provenance === 'unknown'
          ? 'Provenance unknown'
          : 'Direct'
  return { provenance, label, relayedFrom, isGuest, isRelay, isLegacy }
}

const STRATEGY_CAPABILITY_KEYS: Record<string, StrategyCapability> = {
  'board-only': 'board-only',
  'open original': 'open original',
  'attach existing': 'attach existing',
  'continue in amaryl': 'continue in Amaryl',
  unavailable: 'unavailable',
}

const STRATEGY_CAPABILITY_LABELS: Record<StrategyCapability, string> = {
  'board-only': 'Board-only',
  'open original': 'Open original',
  'attach existing': 'Attach existing',
  'continue in Amaryl': 'Continue in Amaryl',
  unavailable: 'Unavailable',
}

const STRATEGY_HANDOFF_DEFAULTS: Record<StrategyCapability, StrategyHandoffView> = {
  'board-only': {
    label: 'Continue in native Desktop app',
    instructions:
      'Read-only here. Continue this strategy conversation in your native Desktop app through the Beads strategy forum; Amaryl does not host a live strategy chat for this harness.',
  },
  'open original': {
    label: 'Open in the original app',
    instructions:
      'Read-only here. Open the original conversation in its native app; Amaryl does not host a live strategy chat.',
  },
  'attach existing': {
    label: 'Attach an existing conversation',
    instructions:
      'Read-only here. Choose an existing native conversation outside Amaryl; Amaryl does not host a live strategy chat.',
  },
  'continue in Amaryl': {
    label: 'Continue in Amaryl',
    instructions:
      'Read-only here. Continue this strategy conversation through the strategy forum; live chat is not hosted in Amaryl for this harness.',
  },
  unavailable: {
    label: 'Capability unavailable',
    instructions:
      'Collaborator capability is unavailable because the strategy helper did not return a collaborator projection.',
  },
}

function normalizeStrategyCapability(raw: unknown): StrategyCapability {
  const key = safeString(raw).trim().toLowerCase()
  return STRATEGY_CAPABILITY_KEYS[key] || 'unavailable'
}

export function strategyCapabilityLabel(capability: StrategyCapability): string {
  return STRATEGY_CAPABILITY_LABELS[capability] || 'Unavailable'
}

function buildStrategyHandoff(raw: StrategyHandoff | null | undefined, capability: StrategyCapability): StrategyHandoffView {
  const fallback = STRATEGY_HANDOFF_DEFAULTS[capability] || STRATEGY_HANDOFF_DEFAULTS.unavailable
  if (!isRecord(raw)) return { ...fallback }
  return {
    label: firstString(raw.label) || fallback.label,
    instructions: firstString(raw.instructions) || fallback.instructions,
  }
}

function safeHttpHref(value: unknown): string {
  const text = safeString(value).trim()
  if (!/^https?:\/\//i.test(text)) return ''
  try {
    const parsed = new URL(text)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? text : ''
  } catch {
    return ''
  }
}

/** HTTP(S) link safe to render outside Sources & details; raw locator URLs stay collapsed. */
export function strategyVisibleHref(value: unknown): string {
  const href = safeHttpHref(value)
  if (!href) return ''
  if (/(?:^|[\/.-])(?:github\.com|githubusercontent\.com)(?:[\/.:-]|$)/i.test(href)) return ''
  if (/\b[0-9a-f]{40}\b/i.test(href)) return ''
  if (/\bbd-[a-z0-9]+(?:\.[a-z0-9]+)*\b/i.test(href)) return ''
  return href
}

function conversationSummaryText(raw: unknown): string {
  if (!isRecord(raw)) return ''
  const parts = [
    firstString(raw.app),
    firstString(raw.profile),
    firstString(raw.alias),
    firstString(raw.state, raw.status),
  ].filter(Boolean)
  return parts.join(' · ')
}

function normalizeConversation(raw: StrategyConversation | null | undefined): StrategyConversationView | null {
  if (!raw || !isRecord(raw)) return null
  const key = firstString(raw.conversation_key, raw.key, raw.id)
  const app = firstString(raw.app)
  const profile = firstString(raw.profile)
  const alias = firstString(raw.alias)
  const state = firstString(raw.state)
  const status = firstString(raw.status)
  const role = firstString(raw.role)
  const home = firstString(raw.home, raw.domain, raw.slot)
  if (!key && !app && !profile && !alias && !state && !status && !role && !home) return null
  const label = [app, profile, alias].filter(Boolean).join(' · ') || [state, status].filter(Boolean).join(' · ') || 'Conversation'
  return {
    key,
    label,
    role,
    home,
    app,
    profile,
    alias,
    state,
    status,
    actor: firstString(raw.actor),
    at: firstString(raw.created_at, raw.at, raw.updated_at) || null,
    bindingRevision: intOrNull(raw.binding_revision),
    commentRevision: intOrNull(raw.comment_revision),
    revision: intOrNull(raw.revision),
    isCurrent: raw.is_current === true,
    isFork: raw.is_fork === true,
    successor: conversationSummaryText(raw.successor),
    replacedBy: conversationSummaryText(raw.replaced_by),
    closedByLeft: conversationSummaryText(raw.closed_by_left),
  }
}

function normalizeCollaboratorPosition(
  raw: StrategyCollaboratorPosition | string | null | undefined,
): StrategyPositionView | null {
  if (typeof raw === 'string') {
    const summary = safeString(raw)
    if (!summary) return null
    return {
      target: '',
      targetKind: '',
      targetAlias: '',
      targetTitle: '',
      role: '',
      summary,
      openQuestion: '',
      callForEvidence: '',
      uncertainty: '',
      founderDirection: '',
      roundKey: '',
      at: null,
      position: 'unknown',
      positionLabel: strategyPositionLabel('unknown'),
      take: 'unknown',
      takeLabel: strategyTakeLabel('unknown'),
      provenance: normalizeProvenance('direct', null, false, false),
      revision: null,
      commentRevision: null,
      evidence: [],
      authorityReferences: [],
    }
  }
  if (!raw || !isRecord(raw)) return null
  const summary = firstString(raw.summary, raw.text, raw.statement)
  const target = firstString(raw.target)
  const targetTitle = firstString(raw.target_title)
  const targetAlias = firstString(raw.target_alias)
  const openQuestion = strategyTextItem(raw.open_question)
  const callForEvidence = strategyTextItem(raw.call_for_evidence)
  const uncertainty = strategyTextItem(raw.uncertainty)
  const founderDirection = strategyTextItem(raw.founder_direction)
  const evidence = textItems(raw.evidence)
  const authorityReferences = textItems(raw.authority_references)
  if (
    !summary &&
    !target &&
    !targetTitle &&
    !targetAlias &&
    !openQuestion &&
    !callForEvidence &&
    !uncertainty &&
    !founderDirection &&
    !evidence.length &&
    !authorityReferences.length
  )
    return null
  const position = normalizePosition(raw.position)
  const take = normalizeTake(raw.take)
  return {
    target,
    targetKind: firstString(raw.target_kind),
    targetAlias,
    targetTitle,
    role: firstString(raw.role),
    summary,
    openQuestion,
    callForEvidence,
    uncertainty,
    founderDirection,
    roundKey: firstString(raw.round_key),
    at: firstString(raw.created_at, raw.at) || null,
    position,
    positionLabel: strategyPositionLabel(position),
    take,
    takeLabel: strategyTakeLabel(take),
    provenance: normalizeProvenance(raw.provenance, raw.relayed_from, raw.guest, raw.legacy),
    revision: intOrNull(raw.revision),
    commentRevision: intOrNull(raw.comment_revision),
    evidence,
    authorityReferences,
  }
}

function emptyObligationView(overrides: Partial<StrategyObligationView> = {}): StrategyObligationView {
  return {
    owner: '',
    role: '',
    participant: '',
    slot: '',
    agent: '',
    topic: '',
    topicAlias: '',
    source: '',
    kind: '',
    state: '',
    status: '',
    summary: '',
    question: '',
    text: '',
    mode: '',
    exposure: '',
    from: '',
    deadline: '',
    roundKey: '',
    round: '',
    responseStatus: '',
    revision: null,
    bindingRevision: null,
    commentRevision: null,
    outstanding: false,
    missing: false,
    answered: false,
    late: false,
    cancelled: false,
    expired: false,
    declined: false,
    partial: false,
    relayed: false,
    guest: false,
    evidence: [],
    lateResponse: '',
    ...overrides,
  }
}

function normalizeObligation(raw: unknown): StrategyObligationView | null {
  if (typeof raw === 'string' || typeof raw === 'number') {
    const summary = safeString(raw)
    if (!summary) return null
    return emptyObligationView({ summary, text: summary })
  }
  if (!isRecord(raw)) return null
  const role = firstString(raw.role)
  const participant = firstString(raw.participant)
  const slot = firstString(raw.slot)
  const agent = firstString(raw.agent)
  const topic = firstString(raw.topic)
  const topicAlias = firstString(raw.topic_alias)
  const summary = firstString(raw.summary, raw.text, raw.statement)
  const question = strategyTextItem(raw.question)
  const evidence = textItems(raw.evidence)
  const lateRaw = isRecord(raw.late_response) ? raw.late_response : null
  const lateResponse = lateRaw
    ? firstString(lateRaw.summary, lateRaw.reason, lateRaw.status, lateRaw.state)
    : strategyTextItem(raw.late_response)
  if (
    !summary &&
    !question &&
    !role &&
    !participant &&
    !slot &&
    !agent &&
    !topic &&
    !topicAlias &&
    !evidence.length &&
    !lateResponse
  )
    return null
  const outstanding = raw.outstanding === true || raw.missing === true
  const missing = raw.missing === true || raw.outstanding === true
  const owner = role || participant || slot || agent || 'Unassigned role'
  const text = summary || question || firstString(raw.kind, raw.status, raw.state) || 'Reply outstanding'
  return {
    owner,
    role,
    participant,
    slot,
    agent,
    topic,
    topicAlias,
    source: firstString(raw.source),
    kind: firstString(raw.kind),
    state: firstString(raw.state),
    status: firstString(raw.status),
    summary,
    question,
    text,
    mode: firstString(raw.mode),
    exposure: firstString(raw.exposure),
    from: firstString(raw.from),
    deadline: firstString(raw.deadline),
    roundKey: firstString(raw.round_key),
    round: firstString(raw.round),
    responseStatus: firstString(raw.response_status),
    revision: intOrNull(raw.revision),
    bindingRevision: intOrNull(raw.binding_revision),
    commentRevision: intOrNull(raw.comment_revision),
    outstanding,
    missing,
    answered: raw.answered === true,
    late: raw.late === true,
    cancelled: raw.cancelled === true,
    expired: raw.expired === true,
    declined: raw.declined === true,
    partial: raw.partial === true,
    relayed: raw.relayed === true,
    guest: raw.guest === true,
    evidence,
    lateResponse,
  }
}

function normalizeObligationList(value: unknown): StrategyObligationView[] {
  if (!Array.isArray(value)) return []
  const out: StrategyObligationView[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    const item = normalizeObligation(entry)
    if (!item) continue
    const key = [item.owner, item.topic, item.topicAlias, item.source, item.kind, item.roundKey, item.state, item.text]
      .join('|')
      .toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

function normalizeForumRef(raw: unknown): StrategyForumRefView | null {
  if (typeof raw === 'string' || typeof raw === 'number') {
    const text = safeString(raw)
    if (!text) return null
    return {
      id: '',
      title: '',
      alias: '',
      name: '',
      label: '',
      slot: '',
      status: '',
      domain: '',
      state: '',
      relation: '',
      href: '',
      reference: '',
      text,
    }
  }
  if (!isRecord(raw)) return null
  const id = firstString(raw.id, raw.key)
  const title = firstString(raw.title)
  const alias = firstString(raw.alias)
  const name = firstString(raw.name)
  const label = firstString(raw.label)
  const href = safeHttpHref(raw.href)
  const reference = firstString(raw.reference)
  const text = title || name || label || alias || id || reference
  if (!text && !href) return null
  return {
    id,
    title,
    alias,
    name,
    label,
    slot: firstString(raw.slot),
    status: firstString(raw.status),
    domain: firstString(raw.domain),
    state: firstString(raw.state),
    relation: firstString(raw.relation),
    href,
    reference,
    text: text || 'Reference',
  }
}

function normalizeOutcome(raw: unknown, fallbackGroup = ''): StrategyOutcomeView | null {
  if (typeof raw === 'string' || typeof raw === 'number') {
    const text = safeString(raw)
    if (!text) return null
    return {
      id: '',
      title: text,
      status: '',
      outcome: '',
      category: fallbackGroup,
      issueType: '',
      updatedAt: null,
      state: '',
      labels: [],
      relationTypes: [],
      missing: false,
      href: '',
      reference: '',
      text,
    }
  }
  if (!isRecord(raw)) return null
  const id = firstString(raw.id, raw.key)
  const title = firstString(raw.title, raw.name)
  const outcome = firstString(raw.outcome)
  const reference = firstString(raw.reference)
  const href = safeHttpHref(raw.href)
  const text = title || outcome || id || reference
  if (!text && !href) return null
  return {
    id,
    title,
    status: firstString(raw.status),
    outcome,
    category: firstString(raw.category) || fallbackGroup,
    issueType: firstString(raw.issue_type),
    updatedAt: firstString(raw.updated_at) || null,
    state: firstString(raw.state),
    labels: Array.isArray(raw.labels) ? raw.labels.map((item) => safeString(item)).filter(Boolean) : [],
    relationTypes: Array.isArray(raw.relation_types)
      ? raw.relation_types.map((item) => safeString(item)).filter(Boolean)
      : [],
    missing: raw.missing === true,
    href,
    reference,
    text: text || 'Outcome',
  }
}

function normalizeOutcomeList(value: unknown, fallbackGroup = ''): StrategyOutcomeView[] {
  if (!Array.isArray(value)) return []
  const out: StrategyOutcomeView[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    const item = normalizeOutcome(entry, fallbackGroup)
    if (!item) continue
    const key = [item.id, item.title, item.outcome, item.category].join('|').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

function normalizeRoleState(raw: unknown): StrategyRoleStateView | null {
  if (!isRecord(raw)) return null
  const role = firstString(raw.role)
  const rawDisplay = firstString(raw.display, raw.role)
  const slot = firstString(raw.slot)
  const agent = firstString(raw.agent)
  const harness = firstString(raw.harness)
  const topic = firstString(raw.topic)
  const topicAlias = firstString(raw.topic_alias)
  const state = firstString(raw.state)
  const identity = rawDisplay || role || slot || agent
  if (!identity && !state && !topic && !topicAlias) return null
  const membership = isRecord(raw.membership) ? raw.membership : null
  const membershipParts = membership
    ? [
        firstString(membership.state),
        firstString(membership.role),
        firstString(membership.topic),
        intOrNull(membership.checkpoint) != null ? `checkpoint ${intOrNull(membership.checkpoint)}` : '',
        intOrNull(membership.revision) != null ? `revision ${intOrNull(membership.revision)}` : '',
      ].filter(Boolean)
    : []
  const membershipCheckpoint = membership ? intOrNull(membership.checkpoint) : null
  return {
    role,
    display: rawDisplay,
    slot,
    agent,
    harness,
    topic,
    topicAlias,
    state,
    eligible: raw.eligible === true,
    joined: raw.joined === true,
    hasReply: raw.has_reply === true,
    joinedNoAnswer: raw.joined_no_answer === true,
    bound: raw.bound === true,
    ambiguous: raw.ambiguous === true,
    missing: raw.missing === true,
    owedReply: raw.owed_reply === true,
    outstanding: raw.outstanding === true,
    checkpoint: intOrNull(raw.checkpoint) ?? membershipCheckpoint,
    membershipText: membershipParts.join(' · '),
    obligations: normalizeObligationList(raw.obligations),
    unansweredObligations: normalizeObligationList(raw.unanswered_obligations),
    identity: identity || 'Unknown role',
  }
}

function normalizeLateCorrection(raw: unknown): StrategyLateCorrectionView | null {
  if (typeof raw === 'string' || typeof raw === 'number') {
    const summary = safeString(raw)
    if (!summary) return null
    return {
      key: '',
      source: '',
      role: '',
      participant: '',
      summary,
      reason: '',
      position: 'unknown',
      positionLabel: strategyPositionLabel('unknown'),
      revision: null,
      text: summary,
    }
  }
  if (!isRecord(raw)) return null
  const summary = firstString(raw.summary, raw.text, raw.statement)
  const reason = firstString(raw.reason)
  const source = firstString(raw.source)
  const role = firstString(raw.role)
  const participant = firstString(raw.participant)
  if (!summary && !reason && !source && !role && !participant) return null
  const position = normalizePosition(raw.position)
  return {
    key: firstString(raw.key, raw.id),
    source,
    role,
    participant,
    summary,
    reason,
    position,
    positionLabel: strategyPositionLabel(position),
    revision: intOrNull(raw.revision),
    text: summary || reason || 'Late correction recorded',
  }
}

function forumCursorLabel(raw: unknown): string {
  if (!isRecord(raw)) return typeof raw === 'string' ? safeString(raw) : ''
  const parts: string[] = []
  const status = firstString(raw.status)
  if (status) parts.push(status)
  const action = firstString(raw.action)
  if (action) parts.push(action)
  const requested = intOrNull(raw.requested_checkpoint)
  if (requested != null) parts.push(`requested revision ${requested}`)
  const effective = intOrNull(raw.effective_checkpoint)
  if (effective != null) parts.push(`effective revision ${effective}`)
  const revision = intOrNull(raw.revision)
  if (revision != null) parts.push(`revision ${revision}`)
  const sourceRevision = intOrNull(raw.source_revision)
  if (sourceRevision != null) parts.push(`source revision ${sourceRevision}`)
  if (raw.stale === true) parts.push('stale')
  if (raw.recovered === true) parts.push('recovered')
  const duplicates = Array.isArray(raw.duplicate_events) ? raw.duplicate_events.length : 0
  if (duplicates) parts.push(`${duplicates} duplicate event(s)`)
  const gaps = Array.isArray(raw.revision_gaps) ? raw.revision_gaps.length : 0
  if (gaps) parts.push(`${gaps} revision gap(s)`)
  const reason = firstString(raw.reason)
  if (reason) parts.push(reason)
  return parts.join(' · ')
}

function emptyStrategyForum(checkpoint: number | null = null): StrategyForumView {
  return {
    available: false,
    reason: null,
    observedAt: null,
    schema: '',
    checkpoint,
    explicitCheckpoint: null,
    originalQuestion: '',
    currentSynthesis: null,
    throughRevision: null,
    revisionsSinceCheckpoint: [],
    capturesSinceCheckpoint: [],
    synthesesSinceCheckpoint: [],
    dissent: [],
    callsForEvidence: [],
    unansweredObligations: [],
    missingRoles: [],
    missingSlots: [],
    roleStates: [],
    authorityRefs: [],
    outcomes: [],
    postSynthesisChanges: false,
    lateCorrections: [],
    cursorStatus: '',
    cursorLabel: '',
    stateHash: '',
    readOnly: true,
    nonDispatching: true,
    zeroInference: true,
    hasChangesSinceCheckpoint: false,
  }
}

export function buildStrategyForum(raw: StrategyForum | null | undefined, fallbackCheckpoint: number | null = null): StrategyForumView {
  const empty = emptyStrategyForum(fallbackCheckpoint)
  if (!raw || !isRecord(raw)) return empty
  if (raw.available !== true) {
    return {
      ...empty,
      available: false,
      reason: firstString(raw.reason) || null,
      observedAt: firstString(raw.observed_at) || null,
      schema: firstString(raw.schema),
      checkpoint: intOrNull(raw.checkpoint) ?? fallbackCheckpoint,
      explicitCheckpoint: intOrNull(raw.explicit_checkpoint),
    }
  }
  const checkpoint = intOrNull(raw.checkpoint) ?? fallbackCheckpoint
  const explicitCheckpoint = intOrNull(raw.explicit_checkpoint)
  const currentSynthesis = buildSynthesisFromRaw(raw.current_synthesis) || buildSynthesisFromRaw(raw.synthesis)
  const throughRevision = intOrNull(raw.through_revision) ?? currentSynthesis?.through ?? null
  const revisionsSinceCheckpoint = buildTextDedup([raw.revisions_since_checkpoint])
  const capturesSinceCheckpoint = buildCaptureList(raw.captures_since_checkpoint)
  const synthesesSinceCheckpoint = dedupeSyntheses(
    (Array.isArray(raw.syntheses_since_checkpoint) ? raw.syntheses_since_checkpoint : [])
      .map((entry) => buildSynthesisFromRaw(entry))
      .filter((item): item is StrategySynthesisView => item !== null),
  )
  const dissent: StrategyDissentView[] = []
  const seenDissent = new Set<string>()
  for (const source of [raw.dissent, raw.disagreements]) {
    if (!Array.isArray(source)) continue
    for (const entry of source) {
      const item = dissentViewFromRaw(entry)
      if (!item) continue
      const key = `${item.positionLabel}|${item.display}|${item.text}`.toLowerCase()
      if (seenDissent.has(key)) continue
      seenDissent.add(key)
      dissent.push(item)
    }
  }
  const callsForEvidence = buildTextDedup([raw.calls_for_evidence])
  const unansweredCandidates = [
    ...(Array.isArray(raw.unanswered_obligations) ? raw.unanswered_obligations : []),
    ...(Array.isArray(raw.outstanding_obligations) ? raw.outstanding_obligations : []),
    ...(Array.isArray(raw.unanswered_role_obligations) ? raw.unanswered_role_obligations : []),
  ]
  let unansweredObligations = normalizeObligationList(unansweredCandidates)
  if (!unansweredObligations.length) {
    unansweredObligations = normalizeObligationList(
      (Array.isArray(raw.obligations) ? raw.obligations : []).filter((entry) => {
        if (!isRecord(entry)) return false
        return entry.outstanding === true || entry.missing === true
      }),
    )
  }
  const missingRoles = Array.isArray(raw.missing_roles) ? raw.missing_roles.map((entry) => safeString(entry)).filter(Boolean) : []
  const missingSlots = Array.isArray(raw.missing_slots) ? raw.missing_slots.map((entry) => safeString(entry)).filter(Boolean) : []
  const roleStates = (Array.isArray(raw.role_states) ? raw.role_states : [])
    .map((entry) => normalizeRoleState(entry))
    .filter((item): item is StrategyRoleStateView => item !== null)
  const authorityRefs: StrategyForumRefView[] = []
  const seenRefs = new Set<string>()
  for (const source of [raw.authoritative_decisions, raw.decision_references, raw.authority_references]) {
    if (!Array.isArray(source)) continue
    for (const entry of source) {
      const item = normalizeForumRef(entry)
      if (!item) continue
      const key = [item.id, item.text, item.href, item.reference].join('|').toLowerCase()
      if (seenRefs.has(key)) continue
      seenRefs.add(key)
      authorityRefs.push(item)
    }
  }
  const outcomes: StrategyOutcomeView[] = []
  const seenOutcomes = new Set<string>()
  const outcomeSources: Array<[unknown, string]> = [
    [raw.linked_outcomes, 'Linked outcome'],
    [raw.implementation_outcomes, 'Implementation outcome'],
    [raw.experiment_outcomes, 'Experiment outcome'],
  ]
  for (const [source, group] of outcomeSources) {
    for (const item of normalizeOutcomeList(source, group)) {
      const key = [item.id, item.title, item.outcome, item.category].join('|').toLowerCase()
      if (seenOutcomes.has(key)) continue
      seenOutcomes.add(key)
      outcomes.push(item)
    }
  }
  const lateCorrections = (Array.isArray(raw.late_corrections) ? raw.late_corrections : [])
    .map((entry) => normalizeLateCorrection(entry))
    .filter((item): item is StrategyLateCorrectionView => item !== null)
  const rawPost = raw.post_synthesis_changes
  let postSynthesisChanges = rawPost === true || (isRecord(rawPost) && rawPost.post_synthesis_changes === true)
  if (rawPost === undefined || rawPost === null) postSynthesisChanges = lateCorrections.length > 0
  const cursorStatus = firstString(raw.cursor_status).toLowerCase()
  const cursorLabel = forumCursorLabel(raw.cursor)
  const stateHash = firstString(raw.state_hash, raw.state_fingerprint)
  const hasChangesSinceCheckpoint =
    revisionsSinceCheckpoint.length > 0 ||
    capturesSinceCheckpoint.length > 0 ||
    synthesesSinceCheckpoint.length > 0 ||
    postSynthesisChanges ||
    lateCorrections.length > 0
  return {
    available: true,
    reason: null,
    observedAt: firstString(raw.observed_at) || null,
    schema: firstString(raw.schema) || 'strategy-forum-projection-v1',
    checkpoint,
    explicitCheckpoint,
    originalQuestion: strategyTextItem(raw.original_question),
    currentSynthesis,
    throughRevision,
    revisionsSinceCheckpoint,
    capturesSinceCheckpoint,
    synthesesSinceCheckpoint,
    dissent,
    callsForEvidence,
    unansweredObligations,
    missingRoles,
    missingSlots,
    roleStates,
    authorityRefs,
    outcomes,
    postSynthesisChanges,
    lateCorrections,
    cursorStatus,
    cursorLabel,
    stateHash,
    readOnly: true,
    nonDispatching: true,
    zeroInference: raw.zero_inference !== false,
    hasChangesSinceCheckpoint,
  }
}

const COLLABORATOR_STATE_LABELS: Record<string, string> = {
  bound: 'Bound',
  ambiguous: 'Ambiguous',
  unbound: 'Unbound',
  unavailable: 'Unavailable',
  unknown: 'Unknown',
}

function normalizeCollaborator(raw: StrategyCollaborator | null | undefined): StrategyCollaboratorView | null {
  if (!raw || !isRecord(raw)) return null
  const role = firstString(raw.role, raw.slot)
  const rawDisplay = firstString(raw.display)
  const available = raw.available === true
  const capability: StrategyCapability = available ? normalizeStrategyCapability(raw.capability) : 'unavailable'
  const reason = firstString(raw.reason, raw.capability_reason) || null
  const currentConversation = normalizeConversation(raw.current_conversation)
  const conversationHistory = (Array.isArray(raw.conversation_history) ? raw.conversation_history : [])
    .map((entry) => normalizeConversation(entry))
    .filter((item): item is StrategyConversationView => item !== null)
  const replacedConversations = (Array.isArray(raw.replaced_conversations) ? raw.replaced_conversations : [])
    .map((entry) => normalizeConversation(entry))
    .filter((item): item is StrategyConversationView => item !== null)
  const positions = (Array.isArray(raw.positions) ? raw.positions : [])
    .map((entry) => normalizeCollaboratorPosition(entry))
    .filter((item): item is StrategyPositionView => item !== null)
  const evidence = textItems(raw.evidence)
  const openObligations = normalizeObligationList(raw.open_obligations)
  const openQuestions = buildTextDedup([raw.open_questions])
  if (
    !role &&
    !rawDisplay &&
    !firstString(raw.agent) &&
    !currentConversation &&
    !conversationHistory.length &&
    !positions.length &&
    !openObligations.length &&
    !openQuestions.length &&
    !available
  )
    return null
  const state = firstString(raw.state) || (capability === 'unavailable' ? 'unavailable' : 'unknown')
  const stateKey = state.toLowerCase()
  const historyCount = intOrNull(raw.history_count) ?? conversationHistory.length
  const replacedCount = intOrNull(raw.replaced_count) ?? replacedConversations.length
  return {
    role,
    display: rawDisplay || role || 'Unknown collaborator',
    slot: firstString(raw.slot),
    agent: firstString(raw.agent),
    harness: firstString(raw.harness),
    available,
    reason,
    bound: typeof raw.bound === 'boolean' ? raw.bound : null,
    ambiguous: typeof raw.ambiguous === 'boolean' ? raw.ambiguous : null,
    state,
    stateLabel: COLLABORATOR_STATE_LABELS[stateKey] || firstString(raw.state) || 'Unknown',
    capability,
    capabilityLabel: strategyCapabilityLabel(capability),
    capabilityReason: firstString(raw.capability_reason, raw.reason) || null,
    liveChatEnabled: false,
    handoff: buildStrategyHandoff(raw.handoff, capability),
    currentConversation,
    conversationHistory,
    replacedConversations,
    positions,
    evidence,
    openObligations,
    openQuestions,
    historyCount,
    replacedCount,
  }
}

function normalizeSynthesis(raw: unknown): StrategySynthesisView | null {
  if (typeof raw === 'string') {
    const summary = safeString(raw)
    if (!summary) return null
    return {
      key: '',
      summary,
      text: summary,
      actor: '',
      model: '',
      role: '',
      at: null,
      revision: null,
      commentRevision: null,
      through: null,
      coverage: '',
      provenance: normalizeProvenance('direct', null, false, false),
      evidence: [],
      openQuestions: [],
      uncertainties: [],
      implications: [],
      legacy: false,
      attributionMissing: false,
      malformed: false,
      warning: '',
    }
  }
  if (!isRecord(raw)) return null
  const legacy = raw.legacy === true || raw.is_legacy === true
  const attributionMissing = raw.attribution_missing === true || raw.missing_attribution === true || raw.unattributed === true
  const malformed = raw.malformed === true || raw.partial === true
  const summary = firstString(raw.summary, raw.text, raw.statement)
  const evidence = textItems(raw.evidence)
  const openQuestions = textItems(raw.open_questions)
  const singleQuestion = strategyTextItem(raw.open_question)
  if (singleQuestion && !openQuestions.includes(singleQuestion)) openQuestions.push(singleQuestion)
  const uncertainties = textItems(raw.uncertainties)
  const singleUncertainty = strategyTextItem(raw.uncertainty)
  if (singleUncertainty && !uncertainties.includes(singleUncertainty)) uncertainties.push(singleUncertainty)
  const implications = textItems(raw.implications)
  const singleImplication = strategyTextItem(raw.implication)
  if (singleImplication && !implications.includes(singleImplication)) implications.push(singleImplication)
  const warning = firstString(raw.warning)
  if (!summary && !evidence.length && !openQuestions.length && !warning) return null
  const commentRevision = intOrNull(raw.comment_revision) ?? intOrNull(raw.revision)
  const provenance = normalizeProvenance(raw.provenance, raw.relayed_from, raw.guest, legacy)
  return {
    key: firstString(raw.synthesis_key, raw.key, raw.id),
    summary,
    text: summary || warning || 'No synthesis summary recorded',
    actor: firstString(raw.actor),
    model: firstString(raw.model),
    role: firstString(raw.role),
    at: firstString(raw.created_at, raw.at) || null,
    revision: intOrNull(raw.revision),
    commentRevision,
    through: intOrNull(raw.through),
    coverage: firstString(raw.coverage),
    provenance,
    evidence,
    openQuestions,
    uncertainties,
    implications,
    legacy,
    attributionMissing,
    malformed,
    warning,
  }
}

function normalizeCapture(raw: unknown): StrategyCaptureView | null {
  if (typeof raw === 'string') {
    const summary = safeString(raw)
    if (!summary) return null
    return {
      key: '',
      role: '',
      display: '',
      actor: '',
      model: '',
      client: '',
      roundKey: '',
      take: 'unknown',
      takeLabel: strategyTakeLabel('unknown'),
      provenance: normalizeProvenance('direct', null, false, false),
      position: 'unknown',
      positionLabel: strategyPositionLabel('unknown'),
      summary,
      text: summary,
      at: null,
      commentRevision: null,
      bindingRevision: null,
      legacy: false,
      attributionMissing: false,
      attributed: false,
      malformed: false,
      warning: '',
      evidence: [],
      openQuestion: '',
      uncertainty: '',
      implications: [],
    }
  }
  if (!isRecord(raw)) return null
  const legacy = raw.legacy === true || raw.is_legacy === true
  const attributionMissing =
    raw.attribution_missing === true || raw.missing_attribution === true || raw.unattributed === true
  const malformed = raw.malformed === true || raw.partial === true
  const position = normalizePosition(raw.position)
  const take = normalizeTake(raw.take)
  const provenance = normalizeProvenance(raw.provenance, raw.relayed_from, raw.guest, legacy)
  const summary = firstString(raw.summary, raw.text, raw.statement)
  const warning = firstString(raw.warning)
  const evidence = textItems(raw.evidence)
  if (!summary && !warning && !evidence.length) return null
  return {
    key: firstString(raw.capture_key, raw.key, raw.delta_key),
    role: firstString(raw.role),
    display: firstString(raw.display),
    actor: firstString(raw.actor),
    model: firstString(raw.model),
    client: firstString(raw.client, raw.client_app, raw.app),
    roundKey: firstString(raw.round_key, raw.round),
    take,
    takeLabel: strategyTakeLabel(take),
    provenance,
    position,
    positionLabel: strategyPositionLabel(position),
    summary,
    text: summary || warning || 'No summary recorded',
    at: firstString(raw.created_at, raw.at) || null,
    commentRevision: intOrNull(raw.comment_revision) ?? intOrNull(raw.revision),
    bindingRevision: intOrNull(raw.binding_revision),
    legacy,
    attributionMissing,
    attributed: raw.attributed === true || (!attributionMissing && !!(firstString(raw.actor) || firstString(raw.model))),
    malformed,
    warning,
    evidence,
    openQuestion: strategyTextItem(raw.open_question),
    uncertainty: strategyTextItem(raw.uncertainty),
    implications: textItems(raw.implications),
  }
}

function captureIdentity(capture: StrategyCaptureView, index: number): string {
  if (capture.key) return `key:${capture.key}`
  return `idx:${captureIdentityLabel(capture)}|${capture.commentRevision ?? ''}|${capture.summary || capture.warning || index}`
}

function dedupeCaptures(items: StrategyCaptureView[]): StrategyCaptureView[] {
  const seen = new Set<string>()
  const out: StrategyCaptureView[] = []
  items.forEach((item, index) => {
    const id = captureIdentity(item, index)
    if (seen.has(id)) return
    seen.add(id)
    out.push(item)
  })
  return out
}

function synthesisIdentity(item: StrategySynthesisView, index: number): string {
  if (item.key) return `key:${item.key}`
  return `idx:${item.revision ?? ''}|${item.commentRevision ?? ''}|${item.summary || index}`
}

function dedupeSyntheses(items: StrategySynthesisView[]): StrategySynthesisView[] {
  const seen = new Set<string>()
  const out: StrategySynthesisView[] = []
  items.forEach((item, index) => {
    const id = synthesisIdentity(item, index)
    if (seen.has(id)) return
    seen.add(id)
    out.push(item)
  })
  return out
}

function normalizeRound(raw: unknown): StrategyRoundView | null {
  if (typeof raw === 'string') {
    const text = safeString(raw)
    if (!text) return null
    return {
      roundKey: text,
      mode: '',
      participants: [],
      evidence: [],
      question: '',
      summary: '',
      revision: null,
      actor: '',
      model: '',
      at: null,
      firstTakes: [],
      firstTakeRoles: [],
      missingFirstTakes: [],
      relayed: false,
      complete: false,
      warning: '',
    }
  }
  if (!isRecord(raw)) return null
  const roundKey = firstString(raw.round_key, raw.key, raw.id)
  const firstTakes = (Array.isArray(raw.first_takes) ? raw.first_takes : [])
    .map((item) => normalizeCapture(item))
    .filter((item): item is StrategyCaptureView => item !== null)
  const firstTakeRoles = roleList(raw.first_take_roles)
  if (!firstTakeRoles.length) {
    for (const take of firstTakes) if (take.role && !firstTakeRoles.includes(take.role)) firstTakeRoles.push(take.role)
  }
  const missingFirstTakes = roleList(raw.missing_first_takes)
  const participants = roleList(raw.participants)
  if (!missingFirstTakes.length && participants.length && firstTakeRoles.length) {
    for (const role of participants) {
      const plain = role.replace(/\s*\(.*\)$/, '')
      if (plain && !firstTakeRoles.some((entry) => entry.replace(/\s*\(.*\)$/, '') === plain)) missingFirstTakes.push(plain)
    }
  }
  const mode = firstString(raw.mode, raw.kind)
  const question = firstString(raw.question)
  const summary = firstString(raw.summary, raw.text)
  if (!roundKey && !mode && !question && !summary && !firstTakes.length && !participants.length) return null
  return {
    roundKey,
    mode,
    participants,
    evidence: textItems(raw.evidence),
    question,
    summary,
    revision: intOrNull(raw.revision),
    actor: firstString(raw.actor),
    model: firstString(raw.model),
    at: firstString(raw.at, raw.created_at) || null,
    firstTakes,
    firstTakeRoles,
    missingFirstTakes,
    relayed: raw.relayed === true || (Array.isArray(raw.relayed) && raw.relayed.length > 0),
    complete: raw.complete === true,
    warning: firstString(raw.warning),
  }
}

function normalizeHomeRef(raw: unknown, index: number): StrategyHomeRefView | null {
  if (typeof raw === 'string') {
    const text = safeString(raw)
    if (!text) return null
    return { id: text, title: text, domain: '', domainKey: normalizeDomainKey(text), status: '', href: '#/strategy/overview' }
  }
  if (!isRecord(raw)) return null
  const id = firstString(raw.id, raw.key, raw.slot) || `home-${index + 1}`
  const title = firstString(raw.title, raw.name, raw.label, raw.id) || id
  const domain = firstString(raw.domain, raw.slot)
  return {
    id,
    title,
    domain,
    domainKey: normalizeDomainKey(domain || title || id),
    status: firstString(raw.status, raw.state),
    href: '#/strategy/overview',
  }
}

export function normalizeDomainKey(value: unknown): string {
  let key = safeString(value).trim().toLowerCase()
  if (!key) return ''
  key = key.replace(/^domain[-_\s]+/, '')
  key = key.replace(/\s+home$/, '').trim()
  return key
}

function normalizeTopicParticipant(raw: unknown): StrategyTopicParticipantView | null {
  if (!isRecord(raw)) return null
  const participant = raw as StrategyParticipant & Record<string, unknown>
  const base = normalizeStrategyParticipant(participant)
  const latestRaw = participant.latest_capture
  const latestCapture = isRecord(latestRaw) ? normalizeCapture({ ...latestRaw, role: latestRaw.role || participant.role }) : null
  const contributionRaw = participant.last_contribution
  const lastContribution = isRecord(contributionRaw)
    ? normalizeCapture({ ...contributionRaw, role: contributionRaw.role || participant.role })
    : null
  const openRequest = buildOpenRequest(participant)
  return {
    role: base.role,
    display: base.display,
    state: base.state,
    stateLabel: base.stateLabel,
    membership: firstString(participant.membership) || 'unknown',
    model: firstString(participant.model, latestCapture?.model),
    actor: firstString(participant.actor, latestCapture?.actor),
    client: firstString(participant.client, participant.app, latestCapture?.client),
    revision: intOrNull(participant.revision),
    checkpoint: intOrNull(participant.checkpoint),
    commentRevision: intOrNull(participant.comment_revision),
    latestCapture,
    lastContribution,
    openRequestText: openRequest.present ? openRequest.text : '',
    hasOpenRequest: openRequest.present,
    preference: base.preference,
  }
}

function buildSynthesisFromRaw(raw: unknown): StrategySynthesisView | null {
  return normalizeSynthesis(raw)
}

function buildCaptureList(raw: unknown): StrategyCaptureView[] {
  if (!Array.isArray(raw)) return []
  return dedupeCaptures(raw.map((entry) => normalizeCapture(entry)).filter((item): item is StrategyCaptureView => item !== null))
}

function buildTextDedup(lists: unknown[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const list of lists) {
    const items = typeof list === 'string' || (isRecord(list) && !Array.isArray(list)) ? [list] : Array.isArray(list) ? list : []
    for (const item of items) {
      const text = strategyTextItem(item)
      if (!text) continue
      const key = text.trim().toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(text)
    }
  }
  return out
}

function dissentViewFromCapture(capture: StrategyCaptureView): StrategyDissentView {
  return {
    text: capture.summary || capture.warning || 'No summary recorded',
    summary: capture.summary,
    position: capture.position,
    positionLabel: capture.positionLabel,
    role: capture.role,
    display: captureIdentityLabel(capture),
    actor: capture.actor,
    takeLabel: capture.takeLabel,
    provenanceLabel: capture.provenance.label,
  }
}

function dissentViewFromRaw(raw: unknown): StrategyDissentView | null {
  if (typeof raw === 'string' || typeof raw === 'number') {
    const text = safeString(raw)
    if (!text) return null
    return {
      text,
      summary: text,
      position: 'unknown',
      positionLabel: strategyPositionLabel('unknown'),
      role: '',
      display: '',
      actor: '',
      takeLabel: strategyTakeLabel('unknown'),
      provenanceLabel: 'Direct',
    }
  }
  if (!isRecord(raw)) return null
  const capture = normalizeCapture(raw)
  if (capture) return dissentViewFromCapture(capture)
  const text = strategyTextItem(raw)
  if (!text) return null
  const position = normalizePosition(raw.position)
  const role = firstString(raw.role)
  const actor = firstString(raw.actor)
  const display = firstString(raw.display)
  const identity = display || role || actor
  return {
    text,
    summary: text,
    position,
    positionLabel: strategyPositionLabel(position),
    role,
    display: identity ? captureIdentityLabel({ display, role, actor }) : '',
    actor,
    takeLabel: strategyTakeLabel(normalizeTake(raw.take)),
    provenanceLabel: normalizeProvenance(raw.provenance, raw.relayed_from, raw.guest, raw.legacy).label,
  }
}

function normalizeDecision(raw: unknown, fallbackId = ''): StrategyDecisionView | null {
  if (typeof raw === 'string') {
    const text = safeString(raw)
    if (!text) return null
    return {
      id: fallbackId,
      title: text,
      status: 'unknown',
      statusLabel: 'Status unknown',
      summary: text,
      sourceLabel: '',
      sourceHref: '',
      sourceVersion: '',
      domains: [],
    }
  }
  if (!isRecord(raw)) return null
  const id = firstString(raw.id, raw.key) || fallbackId
  const title = firstString(raw.title, raw.name, raw.summary, raw.text)
  const summary = firstString(raw.what_it_decides, raw.what_it_proposes, raw.summary, raw.text)
  if (!id && !title && !summary) return null
  const rawStatus = firstString(raw.status).toLowerCase()
  const status = rawStatus === 'accepted' || rawStatus === 'proposal' ? rawStatus : 'unknown'
  const statusLabel = status === 'accepted' ? 'Accepted' : status === 'proposal' ? 'Proposal' : 'Status unknown'
  const source = isRecord(raw.source) ? raw.source : null
  let sourceHref = firstString(raw.source_href, source?.href)
  if (sourceHref && !/^https?:\/\//i.test(sourceHref)) sourceHref = ''
  const domains: string[] = []
  if (Array.isArray(raw.domains)) {
    for (const entry of raw.domains) {
      if (typeof entry === 'string' || typeof entry === 'number') {
        const text = safeString(entry)
        if (text) domains.push(text)
      } else if (isRecord(entry)) {
        const domain = firstString(entry.domain, entry.name, entry.key)
        if (domain) domains.push(domain)
      }
    }
  }
  return {
    id,
    title: title || id,
    status,
    statusLabel,
    summary: summary || title,
    sourceLabel: firstString(raw.source_label, source?.label),
    sourceHref,
    sourceVersion: firstString(raw.source_version, source?.version),
    domains,
  }
}

export function buildStrategyDecisions(
  topic: StrategyTopicView | null | undefined,
  index: StrategyIndexResponse | null | undefined,
): StrategyDecisionsView {
  const accepted: StrategyDecisionView[] = []
  const proposals: StrategyDecisionView[] = []
  const seen = new Set<string>()
  const add = (item: StrategyDecisionView | null) => {
    if (!item) return
    const key = item.id || `${item.status}:${item.title}`
    if (seen.has(key)) return
    seen.add(key)
    if (item.status === 'accepted') accepted.push(item)
    else proposals.push(item)
  }
  if (topic) {
    for (const item of topic.rawDecisions) add(item)
  }
  const indexAvailable = !!index && index.available === true
  if (indexAvailable && Array.isArray(index?.entries)) {
    const topicKeys = new Set((topic?.homes || []).map((home) => home.domainKey).filter(Boolean))
    for (const entry of index.entries) {
      const decision = normalizeDecision(entry)
      if (!decision) continue
      if (!topicKeys.size) continue
      const matches = decision.domains.some((domain) => topicKeys.has(normalizeDomainKey(domain)))
      if (matches) add(decision)
    }
  }
  return {
    accepted,
    proposals,
    indexAvailable,
    indexReason: index && index.available !== true ? safeString(index.reason) || null : null,
  }
}

export interface StrategyTopicBuildOptions {
  checkpoint?: number | null
  title?: string
  alias?: string
  domain?: string
  status?: string
  dispatch?: boolean | null
}

export function buildStrategyTopic(
  data: StrategyTopicResponse | null | undefined,
  options: StrategyTopicBuildOptions = {},
): StrategyTopicView {
  const checkpoint =
    typeof options.checkpoint === 'number' && Number.isFinite(options.checkpoint) && options.checkpoint >= 0
      ? Math.trunc(options.checkpoint)
      : null
  const fallbackTitle = safeString(options.title)
  const fallbackAlias = safeString(options.alias)
  const fallbackDomain = safeString(options.domain)
  const fallbackStatus = safeString(options.status)
  const fallbackDispatch = typeof options.dispatch === 'boolean' ? options.dispatch : null
  const fallbackStatusInfo = strategyTopicStatusLabel({ status: fallbackStatus, dispatch: fallbackDispatch })
  if (!data) {
    return {
      available: false,
      reason: null,
      observedAt: null,
      issueId: '',
      title: fallbackTitle,
      headline: strategyPlainExcerpt(fallbackTitle, 120),
      takeaway: '',
      sourcesDetails: [],
      alias: fallbackAlias,
      domain: fallbackDomain,
      revision: null,
      sinceRevision: null,
      checkpoint,
      ...fallbackStatusInfo,
      homes: [],
      homeSlots: [],
      participants: [],
      synthesis: null,
      currentSynthesis: null,
      syntheses: [],
      captures: [],
      deltas: [],
      uncoveredDeltas: [],
      laterDeltas: [],
      subsequent: [],
      newCaptures: [],
      newSyntheses: [],
      agreement: [],
      dissent: [],
      openQuestions: [],
      uncertainties: [],
      evidence: [],
      implications: [],
      rounds: [],
      history: [],
      warnings: [],
      memberships: [],
      invitations: [],
      invitationState: '',
      hasOpenRequest: false,
      openRequestText: '',
      ambiguous: false,
      checkpointChanges: null,
      rawDecisions: [],
      forum: emptyStrategyForum(checkpoint),
    }
  }
  const raw = data as Record<string, unknown>
  const available = data.available === true
  const issueId = safeString(data.issue_id) || ''
  const rawStatus = firstString(raw.status, raw.state).toLowerCase()
  const optionStatus = fallbackStatus.trim().toLowerCase()
  const knownRawStatus = !!rawStatus && rawStatus !== 'unknown'
  const knownOptionStatus = !!optionStatus && optionStatus !== 'unknown'
  const effectiveStatus = knownRawStatus ? rawStatus : knownOptionStatus ? optionStatus : rawStatus || optionStatus
  const rawDispatch = raw.dispatch !== undefined && raw.dispatch !== null ? raw.dispatch : raw.is_dispatch
  const effectiveDispatch = rawDispatch !== undefined && rawDispatch !== null ? rawDispatch : fallbackDispatch
  const statusInfo = strategyTopicStatusLabel({
    status: effectiveStatus,
    dispatch: effectiveDispatch,
    kind: raw.kind ?? raw.topic_kind,
  })
  const topicTitle = firstString(raw.title, fallbackTitle) || issueId
  const topicAlias = firstString(raw.alias, fallbackAlias)
  const topicDomain = firstString(raw.domain, fallbackDomain)
  if (!available) {
    const empty = buildStrategyTopic(null, options)
    return {
      ...empty,
      available: false,
      reason: safeString(data.reason) || null,
      observedAt: safeString(data.observed_at) || null,
      issueId,
      title: topicTitle,
      headline: strategyPlainExcerpt(topicTitle, 120) || 'Strategy discussion',
      takeaway: '',
      sourcesDetails: strategySourcesDetails(issueId, topicAlias, topicTitle),
      alias: topicAlias,
      domain: topicDomain,
      ...statusInfo,
    }
  }
  const syntheses = dedupeSyntheses(
    (Array.isArray(raw.syntheses) ? raw.syntheses : [])
      .map((entry) => normalizeSynthesis(entry))
      .filter((item): item is StrategySynthesisView => item !== null),
  )
  const currentSynthesis = buildSynthesisFromRaw(raw.current_synthesis) || buildSynthesisFromRaw(raw.synthesis) || syntheses[syntheses.length - 1] || null
  const synthesis = buildSynthesisFromRaw(raw.synthesis) || currentSynthesis
  const captures = buildCaptureList(raw.captures)
  const deltas = buildCaptureList(raw.deltas)
  const uncoveredDeltas = buildCaptureList(raw.uncovered_deltas)
  const laterDeltas = buildCaptureList(raw.later_deltas)
  const newCaptures = buildCaptureList(raw.new_captures)
  const newSyntheses = dedupeSyntheses(
    (Array.isArray(raw.new_syntheses) ? raw.new_syntheses : [])
      .map((entry) => normalizeSynthesis(entry))
      .filter((item): item is StrategySynthesisView => item !== null),
  )
  const homes = (Array.isArray(raw.homes) ? raw.homes : [])
    .map((entry, index) => normalizeHomeRef(entry, index))
    .filter((item): item is StrategyHomeRefView => item !== null)
  const homeSlots = roleList(raw.home_slots)
  const participants = (Array.isArray(raw.participants) ? raw.participants : [])
    .map((entry) => normalizeTopicParticipant(entry))
    .filter((item): item is StrategyTopicParticipantView => item !== null)
  const rounds = (Array.isArray(raw.rounds) ? raw.rounds : [])
    .map((entry) => normalizeRound(entry))
    .filter((item): item is StrategyRoundView => item !== null)
  const rawDissent = (Array.isArray(raw.dissent) ? raw.dissent : [])
    .map((entry) => dissentViewFromRaw(entry))
    .filter((item): item is StrategyDissentView => item !== null)
  const allCaptures = dedupeCaptures([...captures, ...deltas, ...laterDeltas, ...uncoveredDeltas, ...newCaptures])
  const agreement: StrategyDissentView[] = []
  const dissent: StrategyDissentView[] = []
  const seenDissent = new Set<string>()
  for (const item of rawDissent) {
    const key = `${item.positionLabel}|${captureIdentityLabel(item)}|${item.text}`.toLowerCase()
    if (seenDissent.has(key)) continue
    seenDissent.add(key)
    if (item.position === 'agree') agreement.push(item)
    else dissent.push(item)
  }
  for (const capture of allCaptures) {
    if (capture.legacy || capture.malformed || capture.position === 'unknown') continue
    const view = dissentViewFromCapture(capture)
    const key = `${view.positionLabel}|${captureIdentityLabel(view)}|${view.text}`.toLowerCase()
    if (capture.position === 'agree') {
      const identity = captureIdentityLabel(view)
      if (!agreement.some((item) => item.text.toLowerCase() === view.text.toLowerCase() && captureIdentityLabel(item) === identity)) agreement.push(view)
    } else if (capture.position === 'amend' || capture.position === 'object' || capture.position === 'uncertain') {
      if (!seenDissent.has(key)) {
        seenDissent.add(key)
        dissent.push(view)
      }
    }
  }
  const openQuestions = buildTextDedup([
    raw.open_questions,
    currentSynthesis?.openQuestions || [],
    ...allCaptures.map((item) => item.openQuestion),
  ])
  const uncertainties = buildTextDedup([
    raw.uncertainties,
    currentSynthesis?.uncertainties || [],
    ...allCaptures.map((item) => item.uncertainty),
  ])
  const implications = buildTextDedup([
    raw.implications,
    currentSynthesis?.implications || [],
    ...allCaptures.flatMap((item) => item.implications),
  ])
  const evidence: StrategyEvidenceItemView[] = []
  const seenEvidence = new Set<string>()
  const addEvidence = (text: string, source: string, sourceKind: StrategyEvidenceItemView['sourceKind']) => {
    if (!text) return
    const key = `${sourceKind}|${source}|${text}`.toLowerCase()
    if (seenEvidence.has(key)) return
    seenEvidence.add(key)
    evidence.push({ text, source, sourceKind })
  }
  for (const item of buildTextDedup([raw.evidence])) addEvidence(item, 'Topic evidence', 'topic')
  for (const item of currentSynthesis?.evidence || []) addEvidence(item, 'Current synthesis', 'synthesis')
  for (const synthesisEntry of syntheses) {
    for (const item of synthesisEntry.evidence) addEvidence(item, `Synthesis ${synthesisEntry.key || synthesisEntry.revision || ''}`.trim(), 'synthesis')
  }
  for (const capture of allCaptures) {
    const source = [captureIdentityLabel(capture), capture.takeLabel].filter(Boolean).join(' · ')
    for (const item of capture.evidence) addEvidence(item, source, 'capture')
  }
  for (const round of rounds) {
    for (const item of round.evidence) addEvidence(item, `Round ${round.roundKey || ''}`.trim(), 'round')
  }

  const subsequent = dedupeCaptures([
    ...laterDeltas,
    ...uncoveredDeltas,
    ...(currentSynthesis?.commentRevision != null
      ? allCaptures.filter(
          (capture) => capture.commentRevision != null && capture.commentRevision > (currentSynthesis.commentRevision as number),
        )
      : []),
  ])

  const warnings: string[] = []
  const malformedCount = allCaptures.filter((item) => item.malformed || item.position === 'unknown').length
  if (malformedCount) {
    warnings.push(
      `${malformedCount} contribution(s) carry an unknown or malformed position; they are shown as Unknown and never treated as agreement.`,
    )
  }
  const legacyCount = allCaptures.filter((item) => item.legacy).length + syntheses.filter((item) => item.legacy).length
  if (legacyCount) warnings.push(`${legacyCount} legacy entr${legacyCount === 1 ? 'y' : 'ies'} kept separate from current attribution.`)
  const missingAttrCount =
    allCaptures.filter((item) => item.attributionMissing).length + syntheses.filter((item) => item.attributionMissing).length
  if (missingAttrCount) warnings.push(`${missingAttrCount} entr${missingAttrCount === 1 ? 'y' : 'ies'} with missing attribution; authorship is not inferred.`)
  if (currentSynthesis?.malformed) warnings.push('The current synthesis is marked malformed; prior versions are preserved.')
  for (const round of rounds) if (round.warning) warnings.push(`Round ${round.roundKey || ''}: ${round.warning}`.trim())

  const history: StrategyHistoryEntryView[] = []
  for (const entry of syntheses) {
    history.push({
      kind: 'synthesis',
      key: entry.key || `synthesis-${entry.revision ?? entry.commentRevision ?? ''}`,
      revision: entry.commentRevision ?? entry.revision,
      at: entry.at,
      summary: entry.summary || entry.warning || 'No synthesis summary recorded',
      actor: entry.actor,
      model: entry.model,
      role: entry.role,
      positionLabel: '',
      takeLabel: '',
      provenanceLabel: entry.provenance.label,
      href: '',
    })
  }
  for (const capture of allCaptures) {
    history.push({
      kind: 'capture',
      key: capture.key || `capture-${capture.commentRevision ?? ''}`,
      revision: capture.commentRevision,
      at: capture.at,
      summary: capture.summary || capture.warning || 'No summary recorded',
      actor: capture.actor,
      model: capture.model,
      role: capture.role,
      positionLabel: capture.positionLabel,
      takeLabel: capture.takeLabel,
      provenanceLabel: capture.provenance.label,
      href: '',
    })
  }
  for (const round of rounds) {
    history.push({
      kind: 'round',
      key: round.roundKey || `round-${round.revision ?? ''}`,
      revision: round.revision,
      at: round.at,
      summary: round.summary || round.question || `Round marker ${round.roundKey}`,
      actor: round.actor,
      model: round.model,
      role: '',
      positionLabel: '',
      takeLabel: '',
      provenanceLabel: round.relayed ? 'Relayed round' : 'Coordination receipt',
      href: '',
    })
  }
  if (Array.isArray(raw.version_history)) {
    raw.version_history.forEach((entry, index) => {
      const text = strategyTextItem(entry)
      if (!text) return
      const record = isRecord(entry) ? entry : {}
      history.push({
        kind: 'version',
        key: firstString(record.key, record.version, record.id) || `version-${index + 1}`,
        revision: intOrNull(record.revision) ?? intOrNull(record.comment_revision),
        at: firstString(record.at, record.created_at, record.updated_at) || null,
        summary: text,
        actor: firstString(record.actor),
        model: firstString(record.model),
        role: firstString(record.role),
        positionLabel: '',
        takeLabel: '',
        provenanceLabel: normalizeProvenance(record.provenance, record.relayed_from, record.guest, record.legacy).label,
        href: '',
      })
    })
  }
  history.sort((a, b) => {
    const ar = a.revision ?? -1
    const br = b.revision ?? -1
    return br - ar
  })

  const rawDecisions: StrategyDecisionView[] = []
  for (const field of ['decisions', 'accepted_decisions', 'related_decisions']) {
    const value = raw[field]
    if (!Array.isArray(value)) continue
    value.forEach((entry, index) => {
      const decision = normalizeDecision(entry, `${field}-${index + 1}`)
      if (decision) rawDecisions.push(decision)
    })
  }

  const hasOpenRequest =
    rounds.some((round) => round.missingFirstTakes.length > 0 || (!round.complete && (round.participants.length > 0 || !!round.roundKey))) ||
    participants.some((participant) => participant.hasOpenRequest) ||
    raw.open_request != null
  const openRequestParts: string[] = []
  for (const round of rounds) {
    if (round.missingFirstTakes.length) openRequestParts.push(`missing first takes ${round.missingFirstTakes.join(', ')}`)
  }
  for (const participant of participants) {
    if (participant.openRequestText) openRequestParts.push(participant.openRequestText)
  }
  const openRequestText = buildTextDedup([raw.open_request, openRequestParts]).join(' · ')

  const ambiguous =
    raw.ambiguous === true ||
    malformedCount > 0 ||
    allCaptures.some((item) => item.position === 'unknown') ||
    participants.some((participant) => participant.state === 'ambiguous') ||
    (raw.malformed === true)
  const revision = intOrNull(data.revision)
  const sinceRevision = intOrNull(data.since_revision)
  let checkpointChanges: StrategyCheckpointChanges | null = null
  if (checkpoint !== null) {
    const checkpointCaptures = dedupeCaptures([
      ...newCaptures,
      ...allCaptures.filter((capture) => capture.commentRevision != null && capture.commentRevision > checkpoint),
    ])
    const checkpointSyntheses = dedupeSyntheses([
      ...newSyntheses,
      ...syntheses.filter(
        (entry) => entry.commentRevision != null && entry.commentRevision > checkpoint,
      ),
    ])
    const checkpointDeltas = dedupeCaptures([
      ...laterDeltas.filter((capture) => capture.commentRevision != null && capture.commentRevision > checkpoint),
      ...checkpointCaptures,
    ])
    const revisionAdvanced = revision != null && revision > checkpoint
    const hasChanges = checkpointCaptures.length > 0 || checkpointSyntheses.length > 0 || checkpointDeltas.length > 0
    const summary = hasChanges
      ? `${checkpointCaptures.length} new contribution(s) and ${checkpointSyntheses.length} synthesis change(s) since checkpoint ${checkpoint}.`
      : revisionAdvanced
        ? `Revision advanced to ${revision} since checkpoint ${checkpoint}; no new contribution or synthesis was reported.`
        : `No changes since checkpoint ${checkpoint}.`
    checkpointChanges = {
      checkpoint,
      captures: checkpointCaptures,
      syntheses: checkpointSyntheses,
      deltas: checkpointDeltas,
      revisionAdvanced,
      hasChanges,
      summary,
    }
  }

  const rawHeadline = firstString(raw.headline, raw.plain_headline, raw.title_plain, raw.title, fallbackTitle) || topicTitle
  const rawTldr = firstString(
    raw.tldr,
    raw.takeaway,
    raw.plain_takeaway,
    raw.summary_plain,
    currentSynthesis?.summary,
    currentSynthesis?.text,
    synthesis?.summary,
    allCaptures.length ? allCaptures[allCaptures.length - 1].summary : '',
  )
  const headline = strategyPlainExcerpt(rawHeadline, 120) || 'Strategy discussion'
  const takeaway = strategyPlainExcerpt(rawTldr, 200)
  const forum = buildStrategyForum(data.forum, checkpoint)
  const synthesisEntries = dedupeSyntheses(
    [currentSynthesis, synthesis, ...syntheses, forum.currentSynthesis, ...forum.synthesesSinceCheckpoint].filter(
      (item): item is StrategySynthesisView => item !== null,
    ),
  )
  const captureEntries = dedupeCaptures([...allCaptures, ...subsequent, ...forum.capturesSinceCheckpoint])
  const rawSynthesisFields = synthesisEntries.flatMap((entry) => [
    entry.summary,
    entry.text,
    ...entry.evidence,
    ...entry.openQuestions,
    ...entry.uncertainties,
    ...entry.implications,
    entry.warning,
  ])
  const rawCaptureFields = captureEntries.flatMap((entry) => [
    entry.summary,
    entry.text,
    ...entry.evidence,
    entry.openQuestion,
    entry.uncertainty,
    ...entry.implications,
    entry.warning,
  ])
  const rawRoundFields = rounds.flatMap((round) => [
    round.roundKey,
    round.mode,
    round.question,
    round.summary,
    round.warning,
    ...round.evidence,
    ...round.participants,
    ...round.firstTakeRoles,
    ...round.missingFirstTakes,
    ...round.firstTakes.flatMap((take) => [
      take.summary,
      take.text,
      ...take.evidence,
      take.openQuestion,
      take.uncertainty,
      ...take.implications,
      take.warning,
    ]),
  ])
  const rawForumFields = [
    forum.originalQuestion,
    ...forum.revisionsSinceCheckpoint,
    ...forum.callsForEvidence,
    ...forum.missingRoles,
    ...forum.missingSlots,
    ...forum.roleStates.flatMap((role) => [role.identity, role.state, role.membershipText]),
    ...forum.dissent.flatMap((item) => [item.text, item.summary, item.display, item.role, item.actor]),
    ...forum.unansweredObligations.flatMap((obligation) => [
      obligation.owner,
      obligation.role,
      obligation.participant,
      obligation.slot,
      obligation.agent,
      obligation.topic,
      obligation.topicAlias,
      obligation.source,
      obligation.kind,
      obligation.state,
      obligation.status,
      obligation.summary,
      obligation.question,
      obligation.text,
      obligation.mode,
      obligation.exposure,
      obligation.from,
      obligation.deadline,
      obligation.roundKey,
      obligation.round,
      obligation.responseStatus,
      obligation.lateResponse,
      ...obligation.evidence,
    ]),
    ...forum.authorityRefs.flatMap((ref) => [
      ref.id,
      ref.title,
      ref.alias,
      ref.name,
      ref.label,
      ref.slot,
      ref.status,
      ref.domain,
      ref.state,
      ref.relation,
      ref.href,
      ref.reference,
      ref.text,
    ]),
    ...forum.outcomes.flatMap((outcome) => [
      outcome.id,
      outcome.title,
      outcome.status,
      outcome.outcome,
      outcome.category,
      outcome.issueType,
      outcome.state,
      outcome.href,
      outcome.reference,
      outcome.text,
      ...outcome.labels,
      ...outcome.relationTypes,
    ]),
    ...forum.lateCorrections.flatMap((item) => [
      item.source,
      item.role,
      item.participant,
      item.summary,
      item.reason,
      item.text,
    ]),
    forum.cursorStatus,
    forum.cursorLabel,
    forum.stateHash,
  ]
  const rawDecisionFields = rawDecisions.flatMap((decision) => [
    decision.id,
    decision.title,
    decision.summary,
    decision.status,
    decision.statusLabel,
    decision.sourceLabel,
    decision.sourceHref,
    decision.sourceVersion,
    ...decision.domains,
  ])
  const rawHistoryFields = history.map((entry) => entry.summary)
  const rawHomeFields = homes.flatMap((home) => [home.id, home.title, home.domain, home.status, home.href])
  const rawVersionFields = Array.isArray(raw.version_history)
    ? raw.version_history.map((entry) => strategyTextItem(entry))
    : []
  const sourcesDetails = strategySourcesDetails(
    issueId,
    topicAlias,
    topicTitle,
    topicDomain,
    rawHeadline,
    rawTldr,
    raw.sources_details,
    raw.evidence,
    raw.open_questions,
    raw.uncertainties,
    raw.implications,
    raw.memberships,
    raw.invitations,
    raw.invitation_state,
    raw.open_request,
    raw.version_history,
    currentSynthesis?.summary,
    currentSynthesis?.text,
    synthesis?.summary,
    syntheses.map((entry) => entry.summary),
    allCaptures.map((entry) => entry.summary),
    evidence.flatMap((entry) => [entry.text, entry.source]),
    openQuestions,
    uncertainties,
    implications,
    rawSynthesisFields,
    rawCaptureFields,
    rawRoundFields,
    rawForumFields,
    rawDecisionFields,
    rawHistoryFields,
    rawHomeFields,
    rawVersionFields,
  )

  return {
    available: true,
    reason: null,
    observedAt: safeString(data.observed_at) || null,
    issueId,
    title: topicTitle,
    headline,
    takeaway,
    sourcesDetails,
    alias: topicAlias,
    domain: topicDomain,
    revision,
    sinceRevision,
    checkpoint,
    ...statusInfo,
    homes,
    homeSlots,
    participants,
    synthesis,
    currentSynthesis,
    syntheses,
    captures,
    deltas,
    uncoveredDeltas,
    laterDeltas,
    subsequent,
    newCaptures,
    newSyntheses,
    agreement,
    dissent,
    openQuestions,
    uncertainties,
    evidence,
    implications,
    rounds,
    history,
    warnings,
    memberships: roleList(raw.memberships),
    invitations: roleList(raw.invitations),
    invitationState: firstString(raw.invitation_state),
    hasOpenRequest,
    openRequestText,
    ambiguous,
    checkpointChanges,
    rawDecisions,
    forum,
  }
}

export function strategyTopicAvailable(data: StrategyTopicResponse | null | undefined): boolean {
  return !!data && data.available === true
}

export function parseStrategyHashQuery(hash: string): { since: number | null; view: 'list' | 'compare'; topicId: string | null } {
  const raw = String(hash || '')
  const queryIndex = raw.indexOf('?')
  if (queryIndex < 0) return { since: null, view: 'list', topicId: null }
  const params = new URLSearchParams(raw.slice(queryIndex + 1))
  const sinceRaw = (params.get('since') || '').trim()
  let since: number | null = null
  if (/^\d+$/.test(sinceRaw)) {
    const parsed = Number(sinceRaw)
    if (Number.isSafeInteger(parsed) && parsed >= 0) since = parsed
  }
  const view = params.get('view') === 'compare' ? 'compare' : 'list'
  const topicRaw = (params.get('topic') || '').trim()
  return { since, view, topicId: topicRaw || null }
}

export function resolveStrategyCheckpoint(
  checkpoints: Record<string, number | null>,
  topicId: string,
  since: number | null,
): number | null {
  if (Object.prototype.hasOwnProperty.call(checkpoints, topicId)) {
    const stored = checkpoints[topicId]
    return typeof stored === 'number' && Number.isFinite(stored) ? stored : null
  }
  return since
}

function isKnownTopicStatus(value: string): boolean {
  const status = value.trim().toLowerCase()
  return !!status && status !== 'unknown'
}

export function buildStrategyDiscussions(
  overview: StrategyOverviewResponse | null | undefined,
  topicsById: Record<string, StrategyTopicView | undefined>,
  topicErrors: Record<string, string | undefined> = {},
): StrategyDiscussionEntryView[] {
  if (!overview || overview.available !== true) return []
  const homesRaw = Array.isArray(overview.homes) ? overview.homes : []
  const entries = new Map<string, StrategyDiscussionEntryView>()
  homesRaw.forEach((rawHome, homeIndex) => {
    const home = normalizeStrategyHome(rawHome, homeIndex)
    const rawRecord = isRecord(rawHome) ? rawHome : {}
    const domain = firstString(rawRecord.domain, rawRecord.slot)
    const homeRef: StrategyDiscussionHomeView = {
      id: home.id,
      title: home.title,
      domain,
      domainKey: normalizeDomainKey(domain || home.title || home.id),
      status: firstString(rawRecord.status, rawRecord.state),
    }
    if (isDisposableStrategyRecord(home.id, home.title, domain)) return
    for (const topicRef of home.topics) {
      const id = topicRef.id
      if (!id) continue
      if (isDisposableStrategyRecord(id, topicRef.title, topicRef.alias)) continue
      const existing = entries.get(id)
      const topic = topicsById[id]
      if (topic && isDisposableStrategyRecord(topic.title, topic.alias)) continue
      const error = topicErrors[id]
      const topicHomes: StrategyDiscussionHomeView[] = topic
        ? topic.homes.map((item) => ({
            id: item.id,
            title: item.title,
            domain: item.domain,
            domainKey: item.domainKey || normalizeDomainKey(item.title || item.id),
            status: item.status,
          }))
        : []
      const mergedHomes: StrategyDiscussionHomeView[] = existing ? [...existing.homes] : []
      const addHome = (candidate: StrategyDiscussionHomeView) => {
        if (mergedHomes.some((item) => item.id === candidate.id)) return
        mergedHomes.push(candidate)
      }
      if (!topicHomes.length) addHome(homeRef)
      else for (const candidate of topicHomes) addHome(candidate)
      if (topicHomes.length) addHome(homeRef)
      const loaded = topic && topic.available ? topic : null
      const loadedTitle = loaded && loaded.title && loaded.title !== id ? loaded.title : ''
      const title = loadedTitle || topicRef.title || existing?.title || loaded?.title || id
      const alias = loaded?.alias || firstString(topicRef.alias) || existing?.alias || id
      const overviewStatus = topicRef.status || existing?.status || ''
      const loadedStatus = loaded?.status || ''
      const status = isKnownTopicStatus(loadedStatus)
        ? loadedStatus
        : isKnownTopicStatus(overviewStatus)
          ? overviewStatus
          : loadedStatus || overviewStatus || ''
      const statusInfo = strategyTopicStatusLabel({
        status,
        dispatch: loaded ? loaded.isDispatch : undefined,
      })
      const available = topic ? topic.available : !error
      const state: StrategyDiscussionEntryView['state'] = topic
        ? topic.available
          ? 'ready'
          : 'unavailable'
        : error
          ? 'error'
          : 'pending'
      const stateLabel =
        state === 'ready'
          ? statusInfo.statusLabel
          : state === 'unavailable'
            ? 'Topic unavailable'
            : state === 'error'
              ? 'Topic could not be loaded'
              : 'Loading topic…'
      const participants = topic
        ? topic.participants.map((participant) => ({
            role: participant.role,
            display: participant.display,
            stateLabel: participant.stateLabel,
          }))
        : []
      const roles = Array.from(new Set(participants.map((participant) => participant.role).filter(Boolean)))
      const modes = Array.from(
        new Set((topic?.rounds || []).map((round) => round.mode).filter(Boolean)),
      )
      const synthesisSummary = topic
        ? topic.currentSynthesis?.summary || topic.currentSynthesis?.text || 'No synthesis yet'
        : state === 'pending'
          ? 'Loading topic…'
          : 'Topic unavailable'
      const entryHeadline = loaded?.headline || strategyPlainExcerpt(title, 120) || 'Discussion'
      const entryTakeaway = loaded?.takeaway || strategyPlainExcerpt(synthesisSummary, 200)
      const entrySourcesDetails = Array.from(
        new Set([
          ...(loaded?.sourcesDetails || []),
          ...strategySourcesDetails(id, alias, title, synthesisSummary, topic?.openRequestText || ''),
        ]),
      )
      const entry: StrategyDiscussionEntryView = {
        id,
        title,
        headline: entryHeadline,
        takeaway: entryTakeaway,
        sourcesDetails: entrySourcesDetails,
        alias,
        status,
        href: topicRef.href || `#/strategy/discussions/${encodeURIComponent(id)}`,
        homes: mergedHomes,
        participants,
        roles,
        modes,
        hasOpenRequest: topic?.hasOpenRequest === true,
        openRequestText: topic?.openRequestText || '',
        hasActivity: topic ? topic.captures.length + topic.syntheses.length + topic.rounds.length > 0 : false,
        activityKind: topic && topic.captures.length + topic.syntheses.length + topic.rounds.length > 0 ? 'active' : 'idle',
        activityLabel: topic
          ? topic.captures.length + topic.syntheses.length + topic.rounds.length > 0
            ? `Activity recorded · revision ${topic.revision ?? 'unknown'}`
            : 'No activity recorded'
          : state === 'pending'
            ? 'Loading activity…'
            : 'No activity recorded',
        latestAt: topic?.observedAt || null,
        revision: topic?.revision ?? null,
        synthesisSummary,
        available,
        reason: topic?.reason || error || null,
        state,
        stateLabel,
        ambiguous: topic?.ambiguous === true,
        searchText: '',
      }
      entry.searchText = [
        entry.id,
        entry.title,
        entry.alias,
        entry.status,
        entry.synthesisSummary,
        ...entry.homes.flatMap((home) => [home.id, home.title, home.domain, home.domainKey]),
        ...entry.participants.flatMap((participant) => [participant.role, participant.display]),
        ...entry.modes,
        entry.openRequestText,
        entry.activityLabel,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      entries.set(id, entry)
    }
  })
  return [...entries.values()]
}

export function strategyDiscussionFacets(entries: readonly StrategyDiscussionEntryView[]): {
  domains: Array<{ value: string; label: string }>
  roles: Array<{ value: string; label: string }>
  modes: string[]
} {
  const domains = new Map<string, string>()
  const roles = new Map<string, string>()
  const modes = new Set<string>()
  for (const entry of entries) {
    for (const home of entry.homes) {
      const value = home.domain || home.title || home.id
      if (value && !domains.has(value)) domains.set(value, home.title || home.domain || home.id)
    }
    for (const participant of entry.participants) {
      if (participant.role && !roles.has(participant.role)) roles.set(participant.role, participant.display || participant.role)
    }
    for (const mode of entry.modes) if (mode) modes.add(mode)
  }
  return {
    domains: [...domains.entries()].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label)),
    roles: [...roles.entries()].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label)),
    modes: [...modes].sort((a, b) => a.localeCompare(b)),
  }
}

export function filterStrategyDiscussions(
  entries: readonly StrategyDiscussionEntryView[],
  filters: StrategyDiscussionFilters,
): StrategyDiscussionEntryView[] {
  const query = filters.query.trim().toLowerCase()
  const tokens = query.split(/\s+/).filter(Boolean)
  const domainFilter = filters.domain.trim().toLowerCase()
  const roleFilter = filters.role.trim().toLowerCase()
  const modeFilter = filters.mode.trim().toLowerCase()
  return entries.filter((entry) => {
    if (tokens.length && !tokens.every((token) => entry.searchText.includes(token))) return false
    if (domainFilter) {
      const matches = entry.homes.some((home) =>
        [home.id, home.title, home.domain, home.domainKey].some((value) => value.toLowerCase() === domainFilter),
      )
      if (!matches) return false
    }
    if (roleFilter) {
      const matches = entry.participants.some(
        (participant) =>
          participant.role.toLowerCase() === roleFilter || participant.display.toLowerCase() === roleFilter,
      )
      if (!matches) return false
    }
    if (modeFilter && !entry.modes.some((mode) => mode.toLowerCase() === modeFilter)) return false
    if (filters.openRequest === 'with' && !entry.hasOpenRequest) return false
    if (filters.openRequest === 'without' && entry.hasOpenRequest) return false
    if (filters.activity === 'active' && !entry.hasActivity) return false
    if (filters.activity === 'idle' && entry.hasActivity) return false
    return true
  })
}

export function buildStrategyCompare(
  topics: readonly StrategyTopicView[],
  options: { scope?: 'within' | 'across'; domain?: string; roles?: readonly string[] } = {},
): StrategyCompareView {
  const scope = options.scope === 'within' ? 'within' : 'across'
  const domainFilter = (options.domain || '').trim().toLowerCase()
  const selectedRoles = new Set((options.roles || []).map((role) => role.trim().toLowerCase()).filter(Boolean))
  const domainMap = new Map<string, string>()
  for (const topic of topics) {
    for (const home of topic.homes) {
      const value = home.domain || home.title || home.id
      if (value && !domainMap.has(value)) domainMap.set(value, home.title || home.domain || home.id)
    }
  }
  const domains = [...domainMap.entries()].map(([key, label]) => ({ key, label })).sort((a, b) => a.label.localeCompare(b.label))
  const relevantTopics = topics.filter((topic) => {
    if (scope !== 'within' || !domainFilter) return true
    return topic.homes.some((home) =>
      [home.domain, home.title, home.id, home.domainKey].some((value) => value.toLowerCase() === domainFilter),
    )
  })
  const roleMap = new Map<string, string>()
  const columns: StrategyCompareColumnView[] = []
  const questions: string[] = []
  const evidence: string[] = []
  const synthesis: StrategyCompareSynthesisView[] = []
  const topicTitles = new Map<string, string>()
  for (const topic of relevantTopics) {
    const title = topic.title || topic.issueId || 'Strategy topic'
    topicTitles.set(topic.issueId, title)
    for (const item of topic.openQuestions) if (!questions.includes(item)) questions.push(item)
    for (const item of topic.evidence) if (!evidence.includes(item.text)) evidence.push(item.text)
    for (const round of topic.rounds) {
      if (round.question && !questions.includes(round.question)) questions.push(round.question)
      for (const item of round.evidence) if (!evidence.includes(item)) evidence.push(item)
    }
    const versions = topic.syntheses.map((entry) => ({
      key: entry.key || `synthesis-${entry.revision ?? entry.commentRevision ?? ''}`,
      revision: entry.commentRevision ?? entry.revision,
      at: entry.at,
      summary: entry.summary || entry.warning || 'No synthesis summary recorded',
      provenanceLabel: entry.provenance.label,
    }))
    if (topic.currentSynthesis) {
      const current = topic.currentSynthesis
      const currentKey = current.key || `synthesis-${current.revision ?? current.commentRevision ?? ''}`
      if (!versions.some((version) => version.key === currentKey)) {
        versions.push({
          key: currentKey,
          revision: current.commentRevision ?? current.revision,
          at: current.at,
          summary: current.summary || current.warning || 'No synthesis summary recorded',
          provenanceLabel: current.provenance.label,
        })
      }
    }
    synthesis.push({
      topicId: topic.issueId,
      topicTitle: title,
      href: `#/strategy/discussions/${encodeURIComponent(topic.issueId)}`,
      currentSummary: topic.currentSynthesis?.summary || topic.currentSynthesis?.warning || 'No synthesis yet',
      revision: topic.revision,
      versions,
      changed: versions.length > 1,
      changeLabel:
        versions.length > 1
          ? `Synthesis changed across ${versions.length} versions; prior versions preserved.`
          : versions.length === 1
            ? 'Single synthesis version recorded.'
            : 'No synthesis recorded.',
    })
    const topicCaptures = dedupeCaptures([...topic.captures, ...topic.laterDeltas, ...topic.uncoveredDeltas, ...topic.deltas, ...topic.newCaptures])
    const rolesInTopic = new Map<string, { role: string; display: string; identity: string; stateLabel: string }>()
    for (const participant of topic.participants) {
      if (!participant.role && !participant.display) continue
      const role = participant.role || participant.display
      if (!rolesInTopic.has(role)) {
        const identity = participant.display || participant.role || role
        rolesInTopic.set(role, { role, display: identity, identity, stateLabel: participant.stateLabel })
      }
    }
    for (const capture of topicCaptures) {
      const identity = captureIdentityLabel(capture)
      const role = capture.role || identity
      const existing = rolesInTopic.get(role)
      if (!existing) {
        rolesInTopic.set(role, { role, display: identity, identity, stateLabel: 'Unknown' })
      } else if ((!existing.display || existing.display === role) && identity !== role) {
        existing.display = identity
        existing.identity = identity
      }
    }
    for (const round of topic.rounds) {
      for (const role of [...round.participants, ...round.missingFirstTakes]) {
        const plain = role.replace(/\s*\(.*\)$/, '')
        if (plain && !rolesInTopic.has(plain)) rolesInTopic.set(plain, { role: plain, display: plain, identity: plain, stateLabel: 'Unknown' })
      }
    }
    for (const [role, meta] of rolesInTopic.entries()) {
      if (
        selectedRoles.size &&
        !selectedRoles.has(role.toLowerCase()) &&
        !selectedRoles.has(meta.display.toLowerCase()) &&
        !selectedRoles.has(meta.identity.toLowerCase())
      )
        continue
      if (!roleMap.has(role)) roleMap.set(role, meta.display)
      const takes = topicCaptures
        .filter((capture) => (capture.role || captureIdentityLabel(capture)) === role)
        .map((capture) => ({
          key: capture.key || `${capture.role || captureIdentityLabel(capture)}|${capture.commentRevision ?? ''}|${capture.summary}`,
          position: capture.position,
          positionLabel: capture.positionLabel,
          summary: capture.summary || capture.warning || 'No summary recorded',
          take: capture.take,
          takeLabel: capture.takeLabel,
          provenanceLabel: capture.provenance.label,
          relayedFrom: capture.provenance.relayedFrom,
          isGuest: capture.provenance.isGuest,
          isRelay: capture.provenance.isRelay,
          evidence: capture.evidence,
          openQuestion: capture.openQuestion,
          uncertainty: capture.uncertainty,
          at: capture.at,
          commentRevision: capture.commentRevision,
          malformed: capture.malformed,
        }))
      const firstTakes = takes.filter((take) => take.take === 'first')
      const missingRoles = topic.rounds.flatMap((round) => round.missingFirstTakes)
      const missingCandidates = new Set(
        [role, meta.display, meta.identity]
          .flatMap((value) => [value, value.replace(/\s*\(.*\)$/, '')])
          .filter(Boolean),
      )
      const missingByRound = missingRoles.some(
        (entry) =>
          missingCandidates.has(entry) || missingCandidates.has(entry.replace(/\s*\(.*\)$/, '')),
      )
      const missing = firstTakes.length === 0
      const missingLabel = missing
        ? missingByRound
          ? 'Missing first take (recorded by round marker)'
          : 'No response recorded for this participant'
        : ''
      columns.push({
        key: `${topic.issueId}:${role}`,
        topicId: topic.issueId,
        topicTitle: title,
        topicHref: `#/strategy/discussions/${encodeURIComponent(topic.issueId)}`,
        role,
        display: meta.display,
        domains: topic.homes.map((home) => home.domain || home.title).filter(Boolean),
        stateLabel: meta.stateLabel,
        takes,
        firstTakes,
        missing,
        missingLabel,
        uniqueAdditions: [],
      })
    }
  }
  const allEvidenceKeys = new Map<string, number>()
  const allSummaryKeys = new Map<string, number>()
  for (const column of columns) {
    for (const take of column.takes) {
      for (const item of [...take.evidence, take.openQuestion, take.uncertainty]) {
        const key = item.trim().toLowerCase()
        if (key) allEvidenceKeys.set(key, (allEvidenceKeys.get(key) || 0) + 1)
      }
      const summaryKey = take.summary.trim().toLowerCase()
      if (summaryKey) allSummaryKeys.set(summaryKey, (allSummaryKeys.get(summaryKey) || 0) + 1)
    }
  }
  for (const column of columns) {
    const additions: string[] = []
    const seen = new Set<string>()
    for (const take of column.takes) {
      const candidates = [take.openQuestion, take.uncertainty, ...take.evidence]
      for (const item of candidates) {
        const key = item.trim().toLowerCase()
        if (!key || seen.has(key)) continue
        if ((allEvidenceKeys.get(key) || 0) === 1) {
          seen.add(key)
          additions.push(item)
        }
      }
      const summaryKey = take.summary.trim().toLowerCase()
      if (summaryKey && (allSummaryKeys.get(summaryKey) || 0) === 1 && !seen.has(summaryKey)) {
        seen.add(summaryKey)
        additions.push(take.summary)
      }
    }
    column.uniqueAdditions = additions
  }
  const disagreement: StrategyCompareView['disagreement'] = []
  for (const column of columns) {
    for (const take of column.takes) {
      if (take.position === 'object' || take.position === 'amend' || take.position === 'uncertain') {
        disagreement.push({
          role: column.role,
          display: column.display,
          positionLabel: take.positionLabel,
          summary: take.summary,
        })
      }
    }
  }
  const convergenceCounts = new Map<string, number>()
  for (const column of columns) {
    const columnItems = new Set<string>()
    for (const take of column.takes) {
      for (const item of take.evidence) columnItems.add(item.trim())
      if (take.position === 'agree') columnItems.add(`Position: Agree`)
    }
    for (const item of columnItems) {
      if (!item) continue
      convergenceCounts.set(item, (convergenceCounts.get(item) || 0) + 1)
    }
  }
  const convergence = [...convergenceCounts.entries()]
    .filter(([, count]) => count >= 2)
    .map(([item]) => item)
  const missing = columns
    .filter((column) => column.missing)
    .map((column) => ({ role: column.role, display: column.display, label: column.missingLabel }))
  const roles = [...roleMap.entries()].map(([role, display]) => ({ role, display })).sort((a, b) => a.display.localeCompare(b.display))
  return {
    scope,
    domain: options.domain || '',
    domains,
    roles,
    columns,
    questions,
    evidence,
    disagreement,
    convergence,
    missing,
    synthesis,
  }
}
