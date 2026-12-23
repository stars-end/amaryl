import { parseOptionIntent, type OptionIntent } from './optionIntent.ts'
import type { DecisionContext, EvidenceItem, OptionDetail } from '../types.ts'

/**
 * Decision card PR B: pure models for the visual blocks (screenshot compare,
 * Mermaid + diff-impact bar, receipt strip, option cards). Each returns an
 * empty/null result when the ask carries no data for it so AskView renders
 * no chrome.
 */

export interface Screenshot {
  role: 'before' | 'after'
  src: string
  caption: string
}

export interface ScreenshotCompare {
  before: Screenshot
  after: Screenshot
}

/** Only absolute https URLs may load as evidence; everything else is refused. */
export function isSafeEvidenceImageUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  const text = raw.trim()
  if (!text || /\s/.test(text)) return false
  if (/^(?:data|javascript|vbscript|file|blob|about):/i.test(text)) return false
  if (text.startsWith('//')) return false
  try {
    const url = new URL(text)
    return url.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Before/After screenshots from typed image evidence. Needs both roles with a
 * safe source; a missing or unsafe side means no compare block.
 */
export function screenshotCompareFor(items: readonly EvidenceItem[]): ScreenshotCompare | null {
  const pick = (role: 'before' | 'after'): Screenshot | null => {
    const row = items.find((ev) => ev.kind === 'image' && ev.role === role && isSafeEvidenceImageUrl(ev.href))
    if (!row) return null
    return { role, src: String(row.href).trim(), caption: String(row.caption || row.text || '').trim() }
  }
  const before = pick('before')
  const after = pick('after')
  return before && after ? { before, after } : null
}

/**
 * Who vouched for a strip's facts and how long the ask has waited: `per <owner> · <age>`.
 * Empty without an owner, so a strip never claims provenance it does not have.
 */
export function provenanceLabel(opts: { ownerLabel?: string | null; age?: string | null }): string {
  const owner = String(opts.ownerLabel || '').trim()
  if (!owner) return ''
  const age = String(opts.age || '').trim()
  return age ? `per ${owner} · ${age}` : `per ${owner}`
}

export interface DiffImpact {
  pr: string
  additions: number
  deletions: number
  files: number
  ci: string
  keyHunk: string
}

/** Compact +N/-M bar for a linked PR; needs a PR and at least one count. */
export function diffImpactFor(context?: DecisionContext | null): DiffImpact | null {
  if (!context) return null
  const pr = String(context.pr || '').trim()
  if (!pr) return null
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null)
  const additions = num(context.pr_additions)
  const deletions = num(context.pr_deletions)
  const files = num(context.pr_files)
  if (additions === null && deletions === null && files === null) return null
  return {
    pr,
    additions: additions ?? 0,
    deletions: deletions ?? 0,
    files: files ?? 0,
    ci: String(context.ci || '').trim().toLowerCase(),
    keyHunk: String(context.key_hunk || '').trim(),
  }
}

/** First mermaid evidence with non-empty source. */
export function mermaidEvidenceFor(items: readonly EvidenceItem[]): string | null {
  const row = items.find((ev) => ev.kind === 'mermaid' && String(ev.text || '').trim())
  return row ? String(row.text).trim() : null
}

export interface ReceiptStrip {
  redZone: string
  targetEnv: string
  irreversible: boolean
  spendCap: number | null
  spendUsed: number | null
}

/**
 * Receipt for a Red Zone, spend or release ask. Rendered when any of: a Red
 * Zone reason, a target environment, a spend cap, or an irreversible callout.
 */
export function receiptFor(opts: {
  redZone?: string | null
  context?: DecisionContext | null
}): ReceiptStrip | null {
  const context = opts.context || null
  const redZone = String(opts.redZone || '').trim()
  const targetEnv = String(context?.target_env || '').trim()
  const spendCap = typeof context?.spend_cap === 'number' && Number.isFinite(context.spend_cap) ? context.spend_cap : null
  const spendUsed = typeof context?.spend_used === 'number' && Number.isFinite(context.spend_used) ? context.spend_used : null
  const irreversible = String(context?.reversibility || '').toLowerCase() === 'irreversible'
  if (!redZone && !targetEnv && spendCap === null && !irreversible) return null
  return { redZone, targetEnv, irreversible, spendCap, spendUsed }
}

/** Percentage of the cap already committed, clamped to 0–100; null without a cap. */
export function spendMeterPct(cap: number | null, used: number | null): number | null {
  if (cap === null || cap <= 0) return null
  const u = used === null || used < 0 ? 0 : used
  return Math.max(0, Math.min(100, Math.round((u / cap) * 100)))
}

export function money(value: number): string {
  return Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`
}

export interface OptionCard {
  index: number
  label: string
  consequence: string
  tags: string[]
  recommended: boolean
  /** The option's stated intent; absent when the Bead gave none (a legacy ask). */
  intent?: OptionIntent
}

/**
 * Side-by-side option cards when at least two listed options carry a
 * consequence, tags or an intent. The option at `recIndex` is preselected.
 */
export function optionCardsFor(opts: {
  options?: readonly string[] | null
  details?: readonly OptionDetail[] | null
  recIndex?: number | null
}): OptionCard[] {
  const options = (opts.options || []).map((o) => String(o || '').trim()).filter(Boolean)
  if (options.length < 2) return []
  const cards: OptionCard[] = []
  options.forEach((label, index) => {
    const detail = (opts.details || []).find((d) => d.label === label)
    const consequence = String(detail?.consequence || '').trim()
    const tags = (detail?.tags || []).map((t) => String(t).trim()).filter(Boolean).slice(0, 4)
    const intent = parseOptionIntent(detail?.intent)
    cards.push({ index, label, consequence, tags, recommended: opts.recIndex === index, ...(intent ? { intent } : {}) })
  })
  const detailed = cards.filter((c) => c.consequence || c.tags.length > 0 || c.intent).length
  return detailed >= 2 ? cards : []
}

export const MAX_MERMAID_CHARS = 32_000
