import type { MarkdownBlock } from '../markdownParser'

export const MAX_RICH_BLOCKS_PER_MESSAGE = 2

export type RichTone = 'neutral' | 'primary' | 'good' | 'warn' | 'bad'

export interface KpiItem {
  label: string
  value: string
  unit?: string
  delta?: string
  target?: string
  pct?: number
  tone: RichTone
}

export interface KpiBlockSpec {
  type: 'kpi'
  title?: string
  subtitle?: string
  items: KpiItem[]
}

export interface WaterfallStep {
  label: string
  duration: number
  offset?: number
  detail?: string
  tone: RichTone
}

export interface WaterfallBlockSpec {
  type: 'waterfall'
  title?: string
  subtitle?: string
  unit: string
  total: number
  budget?: number
  steps: WaterfallStep[]
}

export type ScorecardStatus = 'pass' | 'fail' | 'warn' | 'skip' | 'flipped_pass' | 'flipped_fail'

export interface ScorecardColumn {
  key: string
  label: string
  align: 'left' | 'right'
}

export interface ScorecardRow {
  name: string
  status?: ScorecardStatus
  score?: string
  delta?: string
  note?: string
  metrics: Record<string, string>
}

export interface ScorecardBlockSpec {
  type: 'scorecard'
  title?: string
  summary?: string
  columns: ScorecardColumn[]
  rows: ScorecardRow[]
}

export interface ImageCompareSide {
  src: string
  label: string
  caption?: string
}

export interface ImageCompareBlockSpec {
  type: 'image-compare'
  title?: string
  viewport?: string
  before: ImageCompareSide
  after: ImageCompareSide
}

export interface DecisionOption {
  id: string
  label: string
  description?: string
  cost?: string
  reply: string
  recommended: boolean
  tone: 'primary' | 'neutral' | 'destructive'
}

export interface DecisionBlockSpec {
  type: 'decision'
  title: string
  ask?: string
  cost?: string
  options: DecisionOption[]
}

export type AmarylUiBlockSpec =
  | KpiBlockSpec
  | WaterfallBlockSpec
  | ScorecardBlockSpec
  | ImageCompareBlockSpec
  | DecisionBlockSpec

export type RichRenderBlock =
  | { kind: 'markdown'; block: MarkdownBlock }
  | { kind: 'amaryl-ui'; spec: AmarylUiBlockSpec; rawCode: string }
  | { kind: 'mermaid'; code: string }

const VALID_TONES = new Set<RichTone>(['neutral', 'primary', 'good', 'warn', 'bad'])
const VALID_SCORECARD_STATUS = new Set<ScorecardStatus>([
  'pass',
  'fail',
  'warn',
  'skip',
  'flipped_pass',
  'flipped_fail',
])
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function asTrimmedString(v: unknown, maxLen = 240): string | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  if (typeof v !== 'string') return undefined
  const s = v.trim()
  if (!s) return undefined
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s
}

function asFiniteNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

function normalizeTone(v: unknown, fallback: RichTone = 'neutral'): RichTone {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : ''
  if (s === 'ok' || s === 'success' || s === 'pass') return 'good'
  if (s === 'warning' || s === 'amber') return 'warn'
  if (s === 'error' || s === 'danger' || s === 'fail' || s === 'destructive') return 'bad'
  if (s === 'accent' || s === 'info') return 'primary'
  return VALID_TONES.has(s as RichTone) ? (s as RichTone) : fallback
}

/** Allow only safe static image URLs (same-origin paths, http(s), or raster data URLs). */
export function isSafeImageSrc(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const s = raw.trim()
  if (!s || s.length > 2_000_000) return false
  if (s.startsWith('/') && !s.startsWith('//')) return true
  if (s.startsWith('./') || s.startsWith('../')) return true
  if (SAFE_DATA_IMAGE_RE.test(s)) return true
  try {
    const parsed = new URL(s)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function parseKpi(obj: Record<string, unknown>): KpiBlockSpec | null {
  if (!Array.isArray(obj.items) || obj.items.length === 0) return null
  const items: KpiItem[] = []
  for (const raw of obj.items.slice(0, 6)) {
    if (!isRecord(raw)) continue
    const label = asTrimmedString(raw.label, 80)
    const value = asTrimmedString(raw.value, 60)
    if (!label || !value) continue
    const pctNum = asFiniteNumber(raw.pct)
    items.push({
      label,
      value,
      unit: asTrimmedString(raw.unit, 24),
      delta: asTrimmedString(raw.delta, 48),
      target: asTrimmedString(raw.target, 60),
      pct: pctNum !== undefined ? Math.max(0, Math.min(100, pctNum)) : undefined,
      tone: normalizeTone(raw.tone, 'neutral'),
    })
  }
  if (items.length === 0) return null
  return {
    type: 'kpi',
    title: asTrimmedString(obj.title, 120),
    subtitle: asTrimmedString(obj.subtitle, 160),
    items,
  }
}

function parseWaterfall(obj: Record<string, unknown>): WaterfallBlockSpec | null {
  if (!Array.isArray(obj.steps) || obj.steps.length === 0) return null
  const steps: WaterfallStep[] = []
  let runningEnd = 0
  let maxEnd = 0
  for (const raw of obj.steps.slice(0, 12)) {
    if (!isRecord(raw)) continue
    const label = asTrimmedString(raw.label, 80)
    const duration = asFiniteNumber(raw.duration ?? raw.ms ?? raw.value)
    if (!label || duration === undefined || duration < 0) continue
    const explicitOffset = asFiniteNumber(raw.offset ?? raw.start)
    const offset = explicitOffset !== undefined && explicitOffset >= 0 ? explicitOffset : runningEnd
    runningEnd = offset + duration
    if (runningEnd > maxEnd) maxEnd = runningEnd
    steps.push({
      label,
      duration,
      offset,
      detail: asTrimmedString(raw.detail, 100),
      tone: normalizeTone(raw.tone, 'primary'),
    })
  }
  if (steps.length === 0) return null
  const explicitTotal = asFiniteNumber(obj.total)
  const total = explicitTotal && explicitTotal > 0 ? Math.max(explicitTotal, maxEnd) : Math.max(maxEnd, 1)
  const budgetVal = asFiniteNumber(obj.budget)
  return {
    type: 'waterfall',
    title: asTrimmedString(obj.title, 120),
    subtitle: asTrimmedString(obj.subtitle, 160),
    unit: asTrimmedString(obj.unit, 16) ?? 'ms',
    total,
    budget: budgetVal !== undefined && budgetVal > 0 ? budgetVal : undefined,
    steps,
  }
}

function parseScorecard(obj: Record<string, unknown>): ScorecardBlockSpec | null {
  if (!Array.isArray(obj.rows) || obj.rows.length === 0) return null
  const columns: ScorecardColumn[] = []
  if (Array.isArray(obj.columns)) {
    for (const rawCol of obj.columns.slice(0, 6)) {
      if (typeof rawCol === 'string' && rawCol.trim()) {
        const key = rawCol.trim()
        columns.push({ key, label: key, align: 'right' })
      } else if (isRecord(rawCol)) {
        const key = asTrimmedString(rawCol.key, 40)
        const label = asTrimmedString(rawCol.label, 48) ?? key
        if (key && label) {
          columns.push({
            key,
            label,
            align: rawCol.align === 'left' ? 'left' : 'right',
          })
        }
      }
    }
  }

  const rows: ScorecardRow[] = []
  for (const rawRow of obj.rows.slice(0, 20)) {
    if (!isRecord(rawRow)) continue
    const name = asTrimmedString(rawRow.name ?? rawRow.label ?? rawRow.case, 100)
    if (!name) continue
    const rawStatus = typeof rawRow.status === 'string' ? rawRow.status.trim().toLowerCase() : ''
    const status = VALID_SCORECARD_STATUS.has(rawStatus as ScorecardStatus)
      ? (rawStatus as ScorecardStatus)
      : undefined
    const metrics: Record<string, string> = {}
    if (isRecord(rawRow.metrics)) {
      for (const [k, v] of Object.entries(rawRow.metrics).slice(0, 8)) {
        const sv = asTrimmedString(v, 48)
        if (sv !== undefined) metrics[k] = sv
      }
    }
    rows.push({
      name,
      status,
      score: asTrimmedString(rawRow.score, 32),
      delta: asTrimmedString(rawRow.delta, 32),
      note: asTrimmedString(rawRow.note, 140),
      metrics,
    })
  }
  if (rows.length === 0) return null
  return {
    type: 'scorecard',
    title: asTrimmedString(obj.title, 120),
    summary: asTrimmedString(obj.summary, 180),
    columns,
    rows,
  }
}

function parseImageCompare(obj: Record<string, unknown>): ImageCompareBlockSpec | null {
  if (!isRecord(obj.before) || !isRecord(obj.after)) return null
  const beforeSrc = obj.before.src
  const afterSrc = obj.after.src
  if (!isSafeImageSrc(beforeSrc) || !isSafeImageSrc(afterSrc)) return null
  return {
    type: 'image-compare',
    title: asTrimmedString(obj.title, 120),
    viewport: asTrimmedString(obj.viewport, 40),
    before: {
      src: beforeSrc.trim(),
      label: asTrimmedString(obj.before.label, 48) ?? 'Before',
      caption: asTrimmedString(obj.before.caption, 140),
    },
    after: {
      src: afterSrc.trim(),
      label: asTrimmedString(obj.after.label, 48) ?? 'After',
      caption: asTrimmedString(obj.after.caption, 140),
    },
  }
}

function parseDecision(obj: Record<string, unknown>): DecisionBlockSpec | null {
  const title = asTrimmedString(obj.title ?? obj.question, 140)
  if (!title || !Array.isArray(obj.options) || obj.options.length === 0) return null
  const recId = asTrimmedString(obj.recommendation, 64)
  const options: DecisionOption[] = []
  for (let i = 0; i < Math.min(obj.options.length, 5); i += 1) {
    const raw = obj.options[i]
    if (!isRecord(raw)) continue
    const label = asTrimmedString(raw.label, 80)
    if (!label) continue
    const id = asTrimmedString(raw.id, 48) ?? `opt-${i + 1}`
    const reply = asTrimmedString(raw.reply ?? raw.value, 300) ?? label
    const recommended = Boolean(raw.recommended) || (Boolean(recId) && recId === id)
    const rawTone = typeof raw.tone === 'string' ? raw.tone.trim().toLowerCase() : ''
    const tone: DecisionOption['tone'] =
      rawTone === 'destructive' || rawTone === 'danger'
        ? 'destructive'
        : rawTone === 'primary' || recommended
          ? 'primary'
          : 'neutral'
    options.push({
      id,
      label,
      description: asTrimmedString(raw.description, 160),
      cost: asTrimmedString(raw.cost, 48),
      reply,
      recommended,
      tone,
    })
  }
  if (options.length === 0) return null
  return {
    type: 'decision',
    title,
    ask: asTrimmedString(obj.ask ?? obj.summary, 280),
    cost: asTrimmedString(obj.cost, 64),
    options,
  }
}

/**
 * Parse and validate an `amaryl-ui` fenced JSON payload.
 * Returns null on invalid JSON, unknown type, missing fields, or unsafe URLs
 * so callers gracefully fall back to a plain CodeBlock.
 */
export function parseAmarylUiBlock(rawCode: string): AmarylUiBlockSpec | null {
  const trimmed = rawCode.trim()
  if (!trimmed || trimmed.length > 64_000) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const kind = typeof parsed.type === 'string' ? parsed.type.trim().toLowerCase() : ''
  switch (kind) {
    case 'kpi':
      return parseKpi(parsed)
    case 'waterfall':
      return parseWaterfall(parsed)
    case 'scorecard':
      return parseScorecard(parsed)
    case 'image-compare':
      return parseImageCompare(parsed)
    case 'decision':
      return parseDecision(parsed)
    default:
      return null
  }
}

/**
 * Promote up to `maxRichBlocks` (default 2) valid `amaryl-ui` / `mermaid` fenced code blocks
 * per message into rich declarative blocks. Any block beyond the cap or with invalid payload
 * stays a plain markdown `code` block.
 */
export function resolveRichBlocks(
  blocks: MarkdownBlock[],
  maxRichBlocks = MAX_RICH_BLOCKS_PER_MESSAGE,
): RichRenderBlock[] {
  const out: RichRenderBlock[] = []
  let richCount = 0

  for (const block of blocks) {
    if (block.type === 'code' && richCount < maxRichBlocks) {
      const lang = block.lang.trim().toLowerCase()
      if (lang === 'amaryl-ui') {
        const spec = parseAmarylUiBlock(block.code)
        if (spec) {
          richCount += 1
          out.push({ kind: 'amaryl-ui', spec, rawCode: block.code })
          continue
        }
      } else if (lang === 'mermaid' && block.code.trim().length > 0 && block.code.length <= 32_000) {
        richCount += 1
        out.push({ kind: 'mermaid', code: block.code })
        continue
      }
    }
    out.push({ kind: 'markdown', block })
  }

  return out
}
