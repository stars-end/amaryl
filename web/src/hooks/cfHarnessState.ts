import type {
  CfHarnessEvent,
  CfHarnessMetrics,
  CfHarnessRunRecord,
  CfHarnessSnapshot,
  ReviewTarget,
} from '../types.ts'

export const CF_HARNESS_PROTOCOL_PREFIX = 'cf-harness://'

export function isCfHarnessUrl(url: string | null | undefined): boolean {
  return typeof url === 'string' && url.startsWith(CF_HARNESS_PROTOCOL_PREFIX)
}

export function parseCfHarnessTarget(url: string | null | undefined): string | null {
  if (!isCfHarnessUrl(url) || !url) return null
  return decodeURIComponent(url.slice(CF_HARNESS_PROTOCOL_PREFIX.length))
}

export function resolveCfHarnessPaneUrl(
  target: Pick<ReviewTarget, 'target_name' | 'delivery_mode' | 'session_url'> | undefined,
): string | null {
  if (!target) return null
  if (target.session_url) return target.session_url
  if (target.delivery_mode === 'cf-harness') {
    return `${CF_HARNESS_PROTOCOL_PREFIX}${encodeURIComponent(target.target_name)}`
  }
  return null
}

export interface CfCodeExecutionBlock {
  id: string
  seq: number
  tool: string
  snippetName?: string
  direct?: boolean
  status: 'running' | 'completed' | 'failed'
  ok?: boolean
  result?: unknown
  logs?: string[]
  error?: string | null
  isolateId?: string
  sha256?: string
  wallMs?: number
}

export interface CfRunGroup {
  runId: string
  prompt: string
  mode: string
  status: 'running' | 'completed' | 'failed'
  startedAt: string
  finishedAt?: string | null
  codeBlocks: CfCodeExecutionBlock[]
  assistantMessages: Array<{ seq: number; turn?: number; content: string; truncated?: boolean }>
  error?: string | null
  metrics?: CfHarnessMetrics | null
}

export interface FormattedMetricsPill {
  isZeroToken: boolean
  turnsLabel: string
  toolCallsLabel: string
  tokensLabel: string
  wallLabel: string
  ramLabel: string
  shortSha?: string
  modeLabel: string
}

export function formatWallMs(wallMs: number): string {
  const n = Number.isFinite(wallMs) ? Math.max(0, Math.round(wallMs)) : 0
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 1 : 2)}s`
  return `${n}ms`
}

export function formatTokenCount(tokens: number): string {
  const n = Number.isFinite(tokens) ? Math.max(0, Math.round(tokens)) : 0
  if (n >= 1_000_000) return `${(Math.round(n / 100_000) / 10).toFixed(1)}M`
  if (n >= 1000) return `${(Math.round(n / 100) / 10).toFixed(1)}k`
  return `${n}`
}

export function formatCfMetricsPill(metrics: CfHarnessMetrics): FormattedMetricsPill {
  const tokens = Number(metrics.tokens ?? 0)
  const isZeroToken =
    tokens === 0 && (metrics.mode === 'snippet-zero-token' || metrics.mode === 'direct-codemode')
  const turns = Number(metrics.turns ?? 0)
  const calls = Number(metrics.tool_calls ?? 0)
  const shortSha = metrics.isolate_sha256 ? String(metrics.isolate_sha256).slice(0, 10) : undefined
  const modeLabel =
    metrics.mode === 'snippet-zero-token'
      ? 'snippet'
      : metrics.mode === 'direct-codemode'
        ? 'direct'
        : 'llm'
  return {
    isZeroToken,
    turnsLabel: `${turns} ${turns === 1 ? 'turn' : 'turns'}`,
    toolCallsLabel: `${calls} ${calls === 1 ? 'call' : 'calls'}`,
    tokensLabel: isZeroToken ? '0-token' : `${formatTokenCount(tokens)} tok`,
    wallLabel: formatWallMs(Number(metrics.wall_ms ?? 0)),
    ramLabel: `${Number(metrics.host_ram_delta ?? 0)} RAM`,
    ...(shortSha ? { shortSha } : {}),
    modeLabel,
  }
}

export function mergeCfHarnessEvents(
  existing: CfHarnessEvent[],
  incoming: CfHarnessEvent[],
): CfHarnessEvent[] {
  if (incoming.length === 0) return existing
  const bySeq = new Map<number, CfHarnessEvent>()
  for (const ev of existing) bySeq.set(ev.seq, ev)
  let changed = false
  for (const ev of incoming) {
    const prev = bySeq.get(ev.seq)
    if (!prev) {
      bySeq.set(ev.seq, ev)
      changed = true
    }
  }
  if (!changed) return existing
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

export function applyCfHarnessSnapshot(
  prev: CfHarnessSnapshot | null,
  next: CfHarnessSnapshot,
): CfHarnessSnapshot {
  if (!prev) {
    return {
      ...next,
      events: [...(next.events ?? [])].sort((a, b) => a.seq - b.seq),
      snippets: next.snippets ?? [],
      recent_runs: next.recent_runs ?? [],
    }
  }
  const mergedEvents = mergeCfHarnessEvents(prev.events ?? [], next.events ?? [])
  const maxEventSeq = mergedEvents.length > 0 ? mergedEvents[mergedEvents.length - 1].seq : 0
  return {
    ...prev,
    ...next,
    latest_seq: Math.max(prev.latest_seq ?? 0, next.latest_seq ?? 0, maxEventSeq),
    events: mergedEvents,
    snippets: Array.isArray(next.snippets) ? next.snippets : prev.snippets,
    recent_runs: Array.isArray(next.recent_runs) ? next.recent_runs : prev.recent_runs,
  }
}

export function applyCfHarnessEvent(
  prev: CfHarnessSnapshot | null,
  event: CfHarnessEvent,
): CfHarnessSnapshot | null {
  if (!prev) return null
  const mergedEvents = mergeCfHarnessEvents(prev.events ?? [], [event])
  if (mergedEvents === prev.events && event.seq <= prev.latest_seq) return prev
  return {
    ...prev,
    latest_seq: Math.max(prev.latest_seq ?? 0, event.seq),
    events: mergedEvents,
  }
}

function readHostRamDelta(m: Record<string, unknown>): number {
  if (m.host_ram_delta !== undefined) return Number(m.host_ram_delta)
  for (const [k, v] of Object.entries(m)) {
    if (k.endsWith('_ram_delta') && v !== undefined) return Number(v)
  }
  return 0
}

function asMetrics(raw: unknown): CfHarnessMetrics | null {
  if (!raw || typeof raw !== 'object') return null
  const m = raw as Record<string, unknown>
  if (typeof m.wall_ms !== 'number' && typeof m.turns !== 'number') return null
  return {
    turns: Number(m.turns ?? 0),
    tool_calls: Number(m.tool_calls ?? 0),
    prompt_tokens: m.prompt_tokens !== undefined ? Number(m.prompt_tokens) : undefined,
    completion_tokens: m.completion_tokens !== undefined ? Number(m.completion_tokens) : undefined,
    tokens: Number(m.tokens ?? m.total_tokens ?? 0),
    wall_ms: Number(m.wall_ms ?? 0),
    host_ram_delta: readHostRamDelta(m),
    mode: String(m.mode ?? 'llm-codemode'),
    isolate_sha256: typeof m.isolate_sha256 === 'string' ? m.isolate_sha256 : undefined,
    isolate_id: typeof m.isolate_id === 'string' ? m.isolate_id : undefined,
    cache_key_kind: typeof m.cache_key_kind === 'string' ? m.cache_key_kind : undefined,
  }
}

function metricsFromRunRecord(rec: CfHarnessRunRecord): CfHarnessMetrics {
  return {
    turns: rec.turns,
    tool_calls: rec.tool_calls,
    prompt_tokens: rec.prompt_tokens,
    completion_tokens: rec.completion_tokens,
    tokens: rec.total_tokens,
    wall_ms: rec.wall_ms,
    host_ram_delta: readHostRamDelta(rec as unknown as Record<string, unknown>),
    mode: rec.mode,
  }
}

/**
 * Group lossless SQLite events (and fallback `recent_runs` records) into chronological
 * run cards suitable for Left-vs-Right shadow comparison rendering.
 */
export function buildCfHarnessRunGroups(snapshot: CfHarnessSnapshot | null): CfRunGroup[] {
  if (!snapshot) return []
  const runsById = new Map<string, CfRunGroup>()
  const runOrder: string[] = []
  const recordById = new Map<string, CfHarnessRunRecord>()

  for (const rec of snapshot.recent_runs ?? []) {
    recordById.set(rec.run_id, rec)
  }

  const ensureRun = (runId: string, createdAt: string): CfRunGroup => {
    let group = runsById.get(runId)
    if (!group) {
      const rec = recordById.get(runId)
      group = {
        runId,
        prompt: rec?.prompt ?? '',
        mode: rec?.mode ?? 'llm-codemode',
        status: rec?.status === 'completed' || rec?.status === 'failed' ? rec.status : 'running',
        startedAt: rec?.created_at ?? createdAt,
        finishedAt: rec?.finished_at ?? null,
        codeBlocks: [],
        assistantMessages: [],
        error: rec?.error ?? null,
        metrics: rec && rec.status !== 'running' ? metricsFromRunRecord(rec) : null,
      }
      runsById.set(runId, group)
      runOrder.push(runId)
    }
    return group
  }

  for (const ev of snapshot.events ?? []) {
    if (!ev.run_id) continue
    const group = ensureRun(ev.run_id, ev.created_at)
    const p = ev.payload ?? {}

    if (ev.type === 'run_start') {
      if (typeof p.prompt === 'string' && p.prompt) group.prompt = p.prompt
      else if (typeof p.snippet === 'string' && p.snippet) group.prompt = `snippet:${p.snippet}`
      if (typeof p.mode === 'string' && p.mode) group.mode = p.mode
      group.startedAt = ev.created_at
    } else if (ev.type === 'tool_call') {
      const id = String(p.tool_call_id ?? `seq-${ev.seq}`)
      group.codeBlocks.push({
        id,
        seq: ev.seq,
        tool: String(p.tool ?? 'run_readonly_code'),
        direct: Boolean(p.direct),
        status: 'running',
      })
    } else if (ev.type === 'tool_result') {
      const callId = typeof p.tool_call_id === 'string' ? p.tool_call_id : null
      const match =
        (callId && group.codeBlocks.find((b) => b.id === callId)) ||
        [...group.codeBlocks].reverse().find((b) => b.status === 'running')
      const ok = p.ok !== false
      const patch: Partial<CfCodeExecutionBlock> = {
        status: ok ? 'completed' : 'failed',
        ok,
        result: p.result,
        logs: Array.isArray(p.logs) ? p.logs.map(String) : undefined,
        error: typeof p.error === 'string' ? p.error : null,
        isolateId: typeof p.isolate_id === 'string' ? p.isolate_id : undefined,
        sha256: typeof p.sha256 === 'string' ? p.sha256 : undefined,
        wallMs: typeof p.wall_ms === 'number' ? p.wall_ms : undefined,
      }
      if (match) {
        Object.assign(match, patch)
      } else {
        group.codeBlocks.push({
          id: callId ?? `seq-${ev.seq}`,
          seq: ev.seq,
          tool: String(p.tool ?? 'run_readonly_code'),
          status: ok ? 'completed' : 'failed',
          ...patch,
        })
      }
    } else if (ev.type === 'snippet_run') {
      const ok = p.ok !== false
      group.codeBlocks.push({
        id: `snippet-${ev.seq}`,
        seq: ev.seq,
        tool: 'run_saved_snippet',
        snippetName: typeof p.name === 'string' ? p.name : undefined,
        status: ok ? 'completed' : 'failed',
        ok,
        result: p.result,
        logs: Array.isArray(p.logs) ? p.logs.map(String) : undefined,
        error: typeof p.error === 'string' ? p.error : null,
        isolateId: typeof p.isolate_id === 'string' ? p.isolate_id : undefined,
        sha256: typeof p.sha256 === 'string' ? p.sha256 : undefined,
      })
    } else if (ev.type === 'assistant_message') {
      group.assistantMessages.push({
        seq: ev.seq,
        turn: typeof p.turn === 'number' ? p.turn : undefined,
        content: String(p.content ?? ''),
        truncated: Boolean(p.truncated),
      })
    } else if (ev.type === 'error') {
      group.error = String(p.message ?? p.error ?? 'Execution failed')
    } else if (ev.type === 'metrics') {
      const m = asMetrics(p)
      if (m) group.metrics = m
    } else if (ev.type === 'run_end') {
      group.status = p.status === 'failed' ? 'failed' : 'completed'
      group.finishedAt = ev.created_at
      if (typeof p.error === 'string' && p.error) group.error = p.error
      const m = asMetrics(p.metrics)
      if (m) group.metrics = m
    }
  }

  // Include recent_runs that were not in the event window (in chronological order).
  const missingRuns = (snapshot.recent_runs ?? [])
    .filter((rec) => !runsById.has(rec.run_id))
    .sort((a, b) => a.created_at.localeCompare(b.created_at))

  const ordered: CfRunGroup[] = []
  for (const rec of missingRuns) {
    ordered.push({
      runId: rec.run_id,
      prompt: rec.prompt,
      mode: rec.mode,
      status: rec.status === 'completed' || rec.status === 'failed' ? rec.status : 'running',
      startedAt: rec.created_at,
      finishedAt: rec.finished_at,
      codeBlocks: [],
      assistantMessages: rec.final_answer ? [{ seq: 0, content: rec.final_answer }] : [],
      error: rec.error,
      metrics: metricsFromRunRecord(rec),
    })
  }
  for (const id of runOrder) {
    const group = runsById.get(id)
    if (group) ordered.push(group)
  }
  return ordered
}
