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
  StrategyHome,
  StrategyHomeRef,
  StrategyOverviewResponse,
  StrategyParticipant,
  StrategyPreference,
  StrategyPreferenceStatus,
} from '../../types.ts'
import { redactSensitiveText } from '../issues/strategyHomesModel.ts'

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
      harness: observedField('harness', 'Observed harness', 'Unbound', 'unbound'),
      model: observedField('model', 'Observed model', 'Unbound', 'unbound'),
      version: observedField('version', 'Observed version', 'Unbound', 'unbound'),
      binding: observedField('binding', 'Binding state', 'Unbound', 'unbound'),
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
  let status = ''
  if (typeof ref === 'string') {
    id = safeString(ref)
    title = id
  } else if (isRecord(ref)) {
    id = firstString(ref.id)
    title = firstString(ref.title, ref.id)
    status = firstString(ref.status)
  }
  if (!id) return null
  return {
    id,
    title: title || id || `Topic ${index + 1}`,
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
  if (!data) return { observedAt: null, homes: [], participants: [] }
  const homes = Array.isArray(data.homes) ? data.homes.map((home, index) => normalizeStrategyHome(home, index)) : []
  const participants = Array.isArray(data.participants)
    ? data.participants.map((participant) => normalizeStrategyParticipant(participant))
    : []
  return {
    observedAt: safeString(data.observed_at) || null,
    homes,
    participants,
  }
}

/** True when the overview payload is a successful, available projection. */
export function strategyOverviewAvailable(data: StrategyOverviewResponse | null | undefined): boolean {
  return !!data && data.available === true
}