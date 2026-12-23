/** Context X-Ray stats normalization + derived fallback for older OpenCode/Agy servers. */
import type { OpenCodeContextStats, OpenCodeContextTurn } from '../types.ts'

export type ContextSourceKey = 'system' | 'tools' | 'messages' | 'cache' | 'media'
export const CONTEXT_SOURCE_KEYS: readonly ContextSourceKey[] = ['system', 'tools', 'messages', 'cache', 'media']
export const CONTEXT_SOURCE_LABELS: Record<ContextSourceKey, string> = {
  system: 'System',
  tools: 'Tools',
  messages: 'Messages',
  cache: 'Cache',
  media: 'Media',
}

export interface ContextXrayTurn {
  turn: number
  tokens: number
  cache_read: number
  cache_write: number
  cache_bust: boolean
}

export interface ContextXrayStats {
  used: number
  size: number
  sources: Record<ContextSourceKey, number>
  compactions: number
  turns: ContextXrayTurn[]
  cache_busts: number
  origin: 'upstream' | 'derived'
}

export interface ContextFallbackMessage {
  role?: string
  text?: string
  thoughts?: string
  reasoning?: string
  source?: string
  tools?: Array<{ title?: string; input?: string; output?: string; summary?: string }>
  tool_calls?: Array<{ title?: string; input?: string; output?: string; summary?: string }>
  tokens?: { used?: number; input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number }; size?: number }
  images?: unknown[]
}

export interface ContextFallback {
  tokens?: { used?: number; size?: number; cache?: { read?: number; write?: number } } | null
  messages?: ContextFallbackMessage[] | null
}

const toInt = (value: unknown): number => {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.round(n)
}

export function countCacheBusts(turns: ReadonlyArray<{ tokens?: number; cache_read?: number }>): number {
  let busts = 0
  for (let i = 1; i < turns.length; i += 1) {
    const prev = turns[i - 1]
    const cur = turns[i]
    const prevCache = toInt(prev.cache_read)
    const curCache = toInt(cur.cache_read)
    const prevTokens = toInt(prev.tokens)
    const curTokens = toInt(cur.tokens)
    if (prevCache > 0 && curCache < prevCache * 0.5 && curTokens >= prevTokens * 0.5) busts += 1
  }
  return busts
}

function markCacheBusts(turns: Array<{ turn: number; tokens: number; cache_read: number; cache_write: number }>): ContextXrayTurn[] {
  return turns.map((turn, i) => {
    if (i === 0) return { ...turn, cache_bust: false }
    const prev = turns[i - 1]
    const bust = prev.cache_read > 0 && turn.cache_read < prev.cache_read * 0.5 && turn.tokens >= prev.tokens * 0.5
    return { ...turn, cache_bust: bust }
  })
}

function deriveFromFallback(fallback?: ContextFallback | null): ContextXrayStats | null {
  if (!fallback) return null
  const tokens = fallback.tokens || null
  const messages = Array.isArray(fallback.messages) ? fallback.messages : []
  const sources: Record<ContextSourceKey, number> = { system: 0, tools: 0, messages: 0, cache: 0, media: 0 }
  const rawTurns: Array<{ turn: number; tokens: number; cache_read: number; cache_write: number }> = []
  let compactions = 0
  for (const msg of messages) {
    if (!msg) continue
    const source = String(msg.source || '')
    if (source === 'compaction') {
      compactions += 1
      continue
    }
    const role = String(msg.role || '')
    const text = String(msg.text || '')
    const reasoning = String(msg.reasoning || msg.thoughts || '')
    if (role === 'system') {
      if (text.trim()) sources.system += Math.max(1, Math.floor(text.length / 4))
    } else {
      const combined = text + (reasoning ? `\n${reasoning}` : '')
      if (combined.trim()) sources.messages += Math.max(1, Math.floor(combined.length / 4))
    }
    const tools = Array.isArray(msg.tools) && msg.tools.length > 0 ? msg.tools : msg.tool_calls || []
    for (const tool of tools) {
      const blob = [tool?.title, tool?.input, tool?.output, tool?.summary].map((v) => String(v || '')).join(' ')
      if (blob.trim()) sources.tools += Math.max(1, Math.floor(blob.length / 4))
    }
    if (Array.isArray(msg.images) && msg.images.length > 0) sources.media += msg.images.length * 1200
    if (msg.tokens) {
      rawTurns.push({
        turn: rawTurns.length + 1,
        tokens: toInt(msg.tokens.used),
        cache_read: toInt(msg.tokens.cache?.read),
        cache_write: toInt(msg.tokens.cache?.write),
      })
    }
  }
  const tokenCacheRead = toInt(tokens?.cache?.read)
  const tokenCacheWrite = toInt(tokens?.cache?.write)
  if (tokenCacheRead + tokenCacheWrite > 0) {
    sources.cache = tokenCacheRead + tokenCacheWrite
  } else if (rawTurns.length > 0) {
    const last = rawTurns[rawTurns.length - 1]
    sources.cache = last.cache_read + last.cache_write
  }
  let used = toInt(tokens?.used)
  const size = toInt(tokens?.size)
  if (used <= 0) {
    used = Math.max(
      CONTEXT_SOURCE_KEYS.reduce((sum, key) => sum + sources[key], 0),
      rawTurns.reduce((sum, t) => sum + t.tokens, 0),
    )
  }
  const sourceSum = CONTEXT_SOURCE_KEYS.reduce((sum, key) => sum + sources[key], 0)
  if (sourceSum === 0 && used > 0) sources.messages = used
  if (rawTurns.length === 0 && used > 0) {
    rawTurns.push({ turn: 1, tokens: used, cache_read: tokenCacheRead, cache_write: tokenCacheWrite })
  }
  if (used <= 0 && size <= 0 && rawTurns.length === 0 && compactions === 0) return null
  const turns = markCacheBusts(rawTurns)
  return {
    used,
    size,
    sources,
    compactions,
    turns,
    cache_busts: countCacheBusts(turns),
    origin: 'derived',
  }
}

/** Normalize upstream context-panel stats, falling back to tokens/messages when absent. */
export function normalizeContextXray(
  raw?: OpenCodeContextStats | null,
  fallback?: ContextFallback | null,
): ContextXrayStats | null {
  const derived = deriveFromFallback(fallback)
  if (!raw || typeof raw !== 'object') return derived
  const rawSources = raw.sources && typeof raw.sources === 'object' ? raw.sources : {}
  const sources: Record<ContextSourceKey, number> = {
    system: toInt(rawSources.system),
    tools: toInt(rawSources.tools),
    messages: toInt(rawSources.messages),
    cache: toInt(rawSources.cache),
    media: toInt(rawSources.media),
  }
  let used = toInt(raw.used)
  let size = toInt(raw.size)
  if (used <= 0 && derived) used = derived.used
  if (size <= 0 && derived) size = derived.size
  if (CONTEXT_SOURCE_KEYS.every((key) => sources[key] === 0) && derived) {
    for (const key of CONTEXT_SOURCE_KEYS) sources[key] = derived.sources[key]
  }
  if (CONTEXT_SOURCE_KEYS.reduce((sum, key) => sum + sources[key], 0) === 0 && used > 0) sources.messages = used
  let compactions = toInt(raw.compactions)
  if (compactions <= 0 && derived) compactions = derived.compactions
  let rawTurns: Array<{ turn: number; tokens: number; cache_read: number; cache_write: number }> = []
  if (Array.isArray(raw.turns)) {
    rawTurns = raw.turns.map((item, i) => {
      const t = (item || {}) as OpenCodeContextTurn
      return {
        turn: toInt(t.turn) || i + 1,
        tokens: toInt(t.tokens),
        cache_read: toInt(t.cache_read),
        cache_write: toInt(t.cache_write),
      }
    })
  }
  if (rawTurns.length === 0 && derived) rawTurns = derived.turns.map(({ cache_bust: _bust, ...rest }) => rest)
  const turns = markCacheBusts(rawTurns)
  const explicitBusts = raw.cache_busts
  const busts = typeof explicitBusts === 'number' && Number.isFinite(explicitBusts)
    ? Math.max(0, Math.round(explicitBusts))
    : countCacheBusts(turns)
  if (used <= 0 && CONTEXT_SOURCE_KEYS.every((key) => sources[key] === 0) && compactions === 0 && turns.length === 0) {
    return derived
  }
  return {
    used,
    size,
    sources,
    compactions,
    turns,
    cache_busts: busts,
    origin: raw.origin === 'upstream' ? 'upstream' : 'upstream',
  }
}

/** One decimal compact token number: 128000 -> 128k, 1234 -> 1.2k. */
export function formatCompactTokens(value: number): string {
  const n = Math.max(0, Math.round(Number(value) || 0))
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`
  return String(n)
}

export function sourceShare(stats: ContextXrayStats, key: ContextSourceKey): number {
  const total = CONTEXT_SOURCE_KEYS.reduce((sum, k) => sum + stats.sources[k], 0)
  return total > 0 ? stats.sources[key] / total : 0
}

export function windowFillPct(stats: ContextXrayStats): number {
  if (stats.size <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((stats.used / stats.size) * 100)))
}

export type GrowthHint = 'steady' | 'growing' | 'runaway' | 'compaction_reset'

export function growthHint(stats: ContextXrayStats): GrowthHint {
  const values = stats.turns.map((t) => t.tokens).filter((n) => n > 0)
  if (values.length < 2) return 'steady'
  for (let i = 1; i < values.length; i += 1) {
    if (values[i] < values[i - 1] * 0.6) return 'compaction_reset'
  }
  const recent = values.slice(-4)
  let rising = true
  for (let i = 1; i < recent.length; i += 1) {
    if (recent[i] <= recent[i - 1]) rising = false
  }
  if (recent.length >= 4 && rising && recent[recent.length - 1] >= recent[0] * 1.6) return 'runaway'
  return recent[recent.length - 1] > recent[0] * 1.25 ? 'growing' : 'steady'
}

export const GROWTH_HINT_LABELS: Record<GrowthHint, string> = {
  steady: 'Steady',
  growing: 'Growing',
  runaway: 'Runaway loop risk',
  compaction_reset: 'Compaction reset',
}
