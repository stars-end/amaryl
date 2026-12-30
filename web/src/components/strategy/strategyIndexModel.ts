/**
 * Pure, tolerant normalization for the read-only Strategy decisions/research index.
 *
 * The backend already sanitizes the cross-domain index, but the destination is a
 * public boundary: every string is redacted again here, links are limited to
 * http(s), relative references stay plain text, and unknown statuses or
 * dispositions are never guessed into accepted/proposal entries.
 */
import type { StrategyIndexResponse } from '../../types.ts'
import { redactSensitiveText } from '../issues/strategyHomesModel.ts'

export type StrategyEntryStatus = 'accepted' | 'superseded' | 'proposal' | 'unknown'
export type StrategyDisposition = 'adopted' | 'adapted' | 'rejected' | 'unknown' | 'not applicable'

export const STRATEGY_DISPOSITIONS: readonly StrategyDisposition[] = [
  'adopted',
  'adapted',
  'rejected',
  'unknown',
  'not applicable',
]

export const STRATEGY_AUTHORITY_PHRASE = 'binds only within its source text'
export const STRATEGY_RESEARCH_NOT_ADR = 'not an ADR'
export const STRATEGY_RESEARCH_AUTHORIZES_NOTHING = 'authorizes nothing'

export interface StrategySourceView {
  label: string
  href: string | null
  version: string
  reference: string
}

export interface StrategyDomainRowView {
  domain: string
  disposition: StrategyDisposition
  pinnedEvidence: string
  ownerReference: string
  smallestIndependentTest: string
}

export interface StrategyIndexEntryView {
  id: string
  anchor: string
  title: string
  status: StrategyEntryStatus
  statusLabel: string
  source: StrategySourceView
  whatItDecides: string
  whatItProposes: string
  evidence: string[]
  unknowns: string[]
  statusChangeRule: string
  referenceBead: string
  referenceBeadReference: string
  domains: StrategyDomainRowView[]
  malformed: boolean
}

export interface StrategyIndexView {
  available: boolean
  reason: string | null
  observedAt: string | null
  entries: StrategyIndexEntryView[]
  decisions: StrategyIndexEntryView[]
  research: StrategyIndexEntryView[]
  unknownStatus: StrategyIndexEntryView[]
  warnings: string[]
  malformedCount: number
  missingDomainsCount: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function cleanStrategyIndexText(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'object') return ''
  return redactSensitiveText(String(value)).replace(/\s+/g, ' ').trim()
}

function firstText(...values: unknown[]): string {
  for (const value of values) {
    const text = cleanStrategyIndexText(value)
    if (text) return text
  }
  return ''
}

function stringList(value: unknown): string[] {
  if (typeof value === 'string') {
    return value
      .split(/\r?\n+/)
      .map((item) => cleanStrategyIndexText(item))
      .filter(Boolean)
  }
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item === 'string' || typeof item === 'number') {
      const text = cleanStrategyIndexText(item)
      if (text) out.push(text)
    } else if (isRecord(item)) {
      const text = firstText(item.text, item.summary, item.title, item.label, item.name, item.statement)
      if (text) out.push(text)
    }
  }
  return out
}

export function normalizeStrategyStatus(value: unknown): StrategyEntryStatus {
  const raw = cleanStrategyIndexText(value).toLowerCase().replace(/^[-:—–\s]+/, '')
  if (/^accepted\b/.test(raw)) return 'accepted'
  if (/^superseded\b/.test(raw)) return 'superseded'
  if (/^proposal\b/.test(raw)) return 'proposal'
  return 'unknown'
}

export function strategyStatusLabel(status: StrategyEntryStatus): string {
  if (status === 'accepted') return 'Accepted'
  if (status === 'superseded') return 'Superseded'
  if (status === 'proposal') return 'Proposal'
  return 'Status unknown'
}

export function normalizeStrategyDisposition(value: unknown): StrategyDisposition {
  const raw = cleanStrategyIndexText(value).toLowerCase().replace(/^[-:—–\s]+/, '')
  if (!raw) return 'unknown'
  if (/^not[\s_-]+applicable\b/.test(raw)) return 'not applicable'
  if (/^n\s*[./]?\s*a(?:\b|$)/.test(raw)) return 'not applicable'
  if (/^adopted\b/.test(raw)) return 'adopted'
  if (/^adapted\b/.test(raw)) return 'adapted'
  if (/^rejected\b/.test(raw)) return 'rejected'
  return 'unknown'
}

export function strategyDispositionLabel(disposition: StrategyDisposition): string {
  return disposition
}

export function safeStrategyHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (!raw || /\s/.test(raw) || /[\u0000-\u001f]/.test(raw)) return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname) return null
    if (parsed.username || parsed.password) return null
    return raw
  } catch {
    return null
  }
}

export function safeStrategyBeadReference(value: unknown): string {
  let raw = cleanStrategyIndexText(value)
  if (!raw) return ''
  // Markdown prose commonly ends a reference with sentence punctuation
  // ("Reference bead: id."). Drop one trailing sentence mark, then reject
  // path-like or malformed ids instead of guessing.
  if (/[.,;:!?]$/.test(raw)) raw = raw.slice(0, -1).trimEnd()
  if (!raw || raw.includes('..') || raw.endsWith('.')) return ''
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(raw) ? raw : ''
}

function normalizeSource(raw: Record<string, unknown>): StrategySourceView {
  const nested = isRecord(raw.source) ? raw.source : null
  const rawSource = typeof raw.source === 'string' ? cleanStrategyIndexText(raw.source) : ''
  let label = firstText(nested?.label, raw.source_label)
  let hrefRaw = firstText(nested?.href, raw.source_href)
  let version = firstText(nested?.version, raw.source_version)
  let reference = firstText(nested?.reference, raw.source_reference)
  if (!nested && rawSource) {
    const maybeHref = safeStrategyHttpUrl(rawSource)
    if (maybeHref) {
      hrefRaw = hrefRaw || maybeHref
      label = label || maybeHref
    } else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawSource)) {
      reference = reference || rawSource
      label = label || rawSource
    }
  }
  let href = safeStrategyHttpUrl(hrefRaw)
  if (hrefRaw && !href) {
    // Only relative references stay plain text; non-http schemes are dropped.
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(hrefRaw)) reference = reference || hrefRaw
  }
  if (!href && reference) {
    const maybeHref = safeStrategyHttpUrl(reference)
    if (maybeHref) {
      href = maybeHref
      reference = ''
    }
  }
  if (!href) href = null
  if (!label) label = href || reference || 'Source not recorded'
  return { label, href, version, reference }
}

function normalizeDomainRows(raw: Record<string, unknown>): StrategyDomainRowView[] {
  if (!Array.isArray(raw.domains)) return []
  const rows: StrategyDomainRowView[] = []
  for (const item of raw.domains) {
    if (typeof item === 'string' || typeof item === 'number') {
      const domain = cleanStrategyIndexText(item)
      if (!domain) continue
      rows.push({
        domain,
        disposition: 'unknown',
        pinnedEvidence: '',
        ownerReference: '',
        smallestIndependentTest: '',
      })
      continue
    }
    if (!isRecord(item)) continue
    const domain = firstText(item.domain, item.name, item.key)
    if (!domain) continue
    rows.push({
      domain,
      disposition: normalizeStrategyDisposition(firstText(item.disposition, item.status)),
      pinnedEvidence: firstText(item.pinned_evidence, item.evidence),
      ownerReference: firstText(item.owner_reference, item.owner),
      smallestIndependentTest: firstText(item.smallest_independent_test, item.test, item.independent_test),
    })
  }
  return rows
}

function normalizeEntry(raw: unknown): StrategyIndexEntryView | null {
  if (typeof raw === 'string' || typeof raw === 'number') {
    const title = cleanStrategyIndexText(raw)
    if (!title) return null
    return {
      id: '',
      anchor: '',
      title,
      status: 'unknown',
      statusLabel: strategyStatusLabel('unknown'),
      source: { label: 'Source not recorded', href: null, version: '', reference: '' },
      whatItDecides: '',
      whatItProposes: '',
      evidence: [],
      unknowns: [],
      statusChangeRule: '',
      referenceBead: '',
      referenceBeadReference: '',
      domains: [],
      malformed: true,
    }
  }
  if (!isRecord(raw)) return null
  const id = firstText(raw.id, raw.key, raw.anchor)
  const anchor = firstText(raw.anchor, id)
  const title = firstText(raw.title, raw.name, raw.summary) || id || 'Untitled entry'
  const status = normalizeStrategyStatus(firstText(raw.status, raw.state))
  const referenceBeadRaw = firstText(raw.reference_bead, raw.reference_bead_id, raw.bead, raw.bead_id)
  const referenceBead = safeStrategyBeadReference(referenceBeadRaw)
  const referenceBeadReference = referenceBeadRaw && !referenceBead ? referenceBeadRaw : ''
  return {
    id,
    anchor,
    title,
    status,
    statusLabel: strategyStatusLabel(status),
    source: normalizeSource(raw),
    whatItDecides: firstText(raw.what_it_decides, raw.decides, raw.decision),
    whatItProposes: firstText(raw.what_it_proposes, raw.proposes, raw.proposal),
    evidence: stringList(raw.evidence),
    unknowns: stringList(raw.unknowns ?? raw.unknown ?? raw.open_questions),
    statusChangeRule: firstText(raw.status_change_rule, raw.change_rule, raw.rule),
    referenceBead,
    referenceBeadReference,
    domains: normalizeDomainRows(raw),
    malformed: !id,
  }
}

export function normalizeStrategyIndex(
  response: StrategyIndexResponse | null | undefined,
): StrategyIndexView {
  if (!response || !isRecord(response)) {
    return {
      available: false,
      reason: null,
      observedAt: null,
      entries: [],
      decisions: [],
      research: [],
      unknownStatus: [],
      warnings: [],
      malformedCount: 0,
      missingDomainsCount: 0,
    }
  }
  const available = response.available === true
  const reason = cleanStrategyIndexText(response.reason) || null
  const observedAt = cleanStrategyIndexText(response.observed_at) || null
  const warnings = stringList(response.warnings)
  if (!available) {
    return {
      available: false,
      reason,
      observedAt,
      entries: [],
      decisions: [],
      research: [],
      unknownStatus: [],
      warnings,
      malformedCount: 0,
      missingDomainsCount: 0,
    }
  }
  const entries: StrategyIndexEntryView[] = []
  if (Array.isArray(response.entries)) {
    for (const raw of response.entries) {
      const entry = normalizeEntry(raw)
      if (entry) entries.push(entry)
    }
  }
  return {
    available: true,
    reason,
    observedAt,
    entries,
    decisions: entries.filter((entry) => entry.status === 'accepted' || entry.status === 'superseded'),
    research: entries.filter((entry) => entry.status === 'proposal'),
    unknownStatus: entries.filter((entry) => entry.status === 'unknown'),
    warnings,
    malformedCount: entries.filter((entry) => entry.malformed).length,
    missingDomainsCount: entries.filter((entry) => entry.domains.length === 0).length,
  }
}

export function strategyIndexUnavailableCopy(reason: string | null | undefined): string {
  const code = String(reason || '').trim().toLowerCase()
  if (code === 'index_unconfigured') return 'The cross-domain decisions index is not configured.'
  if (code === 'index_malformed') return 'The cross-domain decisions index could not be parsed.'
  if (code === 'index_unavailable') return 'The cross-domain decisions index is unavailable.'
  return 'The cross-domain decisions index is unavailable right now.'
}

export function strategyTopicDestinationHref(topicId: unknown): string {
  const id = cleanStrategyIndexText(topicId)
  return id ? `#/strategy/discussions/${encodeURIComponent(id)}` : '#/strategy/discussions'
}

export function strategyDecisionDestinationHref(): string {
  return '#/strategy/decisions'
}

export function strategyResearchDestinationHref(): string {
  return '#/strategy/research'
}

export function strategyOverviewDestinationHref(): string {
  return '#/strategy'
}

export function parseStrategyEntryFocus(hash: string): string {
  const raw = String(hash || '')
  const queryIndex = raw.indexOf('?')
  if (queryIndex < 0) return ''
  const params = new URLSearchParams(raw.slice(queryIndex + 1))
  const entry = (params.get('entry') || '').trim()
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(entry) ? entry : ''
}

export interface StrategyLinkedBeadState {
  state: 'loading' | 'ready' | 'unavailable'
  title: string
  status: string
}

export function strategyLinkedBeadState(reference: string, detail: unknown): StrategyLinkedBeadState {
  const id = safeStrategyBeadReference(reference)
  if (!id || !isRecord(detail) || !isRecord(detail.issue)) {
    return { state: 'unavailable', title: '', status: '' }
  }
  return {
    state: 'ready',
    title: cleanStrategyIndexText(detail.issue.title) || id,
    status: cleanStrategyIndexText(detail.issue.status),
  }
}
