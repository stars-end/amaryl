import type {
  AgyToolDiff,
  OpenCodeMessage,
  OpenCodePermissionRequest,
  OpenCodeSessionSnapshot,
  OpenCodeTokens,
  OpenCodeToolCall,
} from '../types'
import { MAX_TRANSCRIPT_ITEMS } from './agyStreamState.ts'

export type OpenCodeDeltaType =
  | 'user_message'
  | 'text_delta'
  | 'text_ended'
  | 'thought_delta'
  | 'reasoning_delta'
  | 'thought_ended'
  | 'tool_call'
  | 'tool_call_update'
  | 'usage_update'
  | 'state_update'
  | 'permission_asked'
  | 'permission_replied'

export interface OpenCodeStreamDelta {
  type: OpenCodeDeltaType
  payload: Record<string, unknown>
}

function diffsEqual(a?: AgyToolDiff[], b?: AgyToolDiff[]): boolean {
  const al = a?.length || 0
  const bl = b?.length || 0
  if (al !== bl) return false
  for (let i = 0; i < al; i += 1) {
    const da = a![i]
    const db = b![i]
    if (da.path !== db.path || da.oldText !== db.oldText || da.newText !== db.newText) {
      return false
    }
  }
  return true
}

function reconcileDiffs(prev?: AgyToolDiff[], next?: AgyToolDiff[]): AgyToolDiff[] | undefined {
  if (!next || next.length === 0) return prev && prev.length === 0 ? prev : next
  if (!prev || prev.length === 0) return next
  if (diffsEqual(prev, next)) return prev
  return next.map((d, i) => {
    const pd = prev[i]
    return pd && pd.path === d.path && pd.oldText === d.oldText && pd.newText === d.newText ? pd : d
  })
}

function reconcileTool(prev: OpenCodeToolCall | undefined, next: OpenCodeToolCall): OpenCodeToolCall {
  if (!prev) return next
  const diffs = reconcileDiffs(prev.diffs, next.diffs)
  if (
    prev.id === next.id &&
    prev.title === next.title &&
    prev.kind === next.kind &&
    prev.status === next.status &&
    prev.input === next.input &&
    prev.summary === next.summary &&
    prev.output === next.output &&
    prev.diffs === diffs
  ) {
    return prev
  }
  return diffs === next.diffs ? next : { ...next, diffs }
}

function getMessageTools(m: OpenCodeMessage): OpenCodeToolCall[] {
  return m.tool_calls && m.tool_calls.length > 0 ? m.tool_calls : m.tools || []
}

function reconcileTools(prev?: OpenCodeToolCall[], next?: OpenCodeToolCall[]): OpenCodeToolCall[] | undefined {
  if (!next || next.length === 0) return prev && prev.length === 0 ? prev : next
  if (!prev || prev.length === 0) return next
  const prevById = new Map<string, OpenCodeToolCall>()
  for (const t of prev) prevById.set(t.id, t)
  let changed = prev.length !== next.length
  const out: OpenCodeToolCall[] = new Array(next.length)
  for (let i = 0; i < next.length; i += 1) {
    const nt = next[i]
    const rt = reconcileTool(prevById.get(nt.id), nt)
    out[i] = rt
    if (rt !== prev[i]) changed = true
  }
  return changed ? out : prev
}

function reconcileMessage(prev: OpenCodeMessage | undefined, next: OpenCodeMessage): OpenCodeMessage {
  const nextTools = getMessageTools(next)
  if (!prev) {
    return next.tool_calls ? next : { ...next, tool_calls: nextTools }
  }
  const prevTools = getMessageTools(prev)
  const tools = reconcileTools(prevTools, nextTools)
  const prevThought = prev.reasoning || prev.thoughts || ''
  const nextThought = next.reasoning || next.thoughts || ''
  if (
    prev.id === next.id &&
    prev.role === next.role &&
    prev.text === next.text &&
    prevThought === nextThought &&
    (prev.thinking_title || '') === (next.thinking_title || '') &&
    (prev.thinking_update || '') === (next.thinking_update || '') &&
    (prev.thinking_updates || []).join('\n') === (next.thinking_updates || []).join('\n') &&
    (prev.source || '') === (next.source || '') &&
    (prev.at || prev.created_at || '') === (next.at || next.created_at || '') &&
    (prev.model || '') === (next.model || '') &&
    (prev.cost ?? 0) === (next.cost ?? 0) &&
    Boolean(prev.optimistic) === Boolean(next.optimistic) &&
    prevTools === tools
  ) {
    return prev
  }
  return {
    ...next,
    reasoning: nextThought,
    tool_calls: tools,
    tools,
  }
}

function tokensEqual(a?: OpenCodeTokens, b?: OpenCodeTokens): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    a.used === b.used &&
    a.input === b.input &&
    a.output === b.output &&
    a.reasoning === b.reasoning &&
    (a.size ?? 0) === (b.size ?? 0) &&
    (a.cache?.read ?? 0) === (b.cache?.read ?? 0) &&
    (a.cache?.write ?? 0) === (b.cache?.write ?? 0)
  )
}

function permissionsEqual(
  a?: OpenCodePermissionRequest[],
  b?: OpenCodePermissionRequest[],
): boolean {
  const al = a?.length || 0
  const bl = b?.length || 0
  if (al !== bl) return false
  for (let i = 0; i < al; i += 1) {
    const pa = a![i]
    const pb = b![i]
    if (
      pa.id !== pb.id ||
      pa.action !== pb.action ||
      pa.message !== pb.message ||
      (pa.command || '') !== (pb.command || '') ||
      (pa.cwd || '') !== (pb.cwd || '') ||
      Boolean(pa.loading) !== Boolean(pb.loading) ||
      Boolean(pa.incomplete) !== Boolean(pb.incomplete) ||
      Boolean(pa.truncated) !== Boolean(pb.truncated) ||
      Boolean(pa.elevated) !== Boolean(pb.elevated) ||
      (pa.resources?.join('\n') || '') !== (pb.resources?.join('\n') || '') ||
      JSON.stringify(pa.metadata || {}) !== JSON.stringify(pb.metadata || {})
    ) {
      return false
    }
  }
  return true
}

function isOptimisticMessage(msg: OpenCodeMessage): boolean {
  return Boolean(msg.optimistic) || msg.id.startsWith('opt-')
}

export function appendOptimisticOpenCodeMessage(
  prev: OpenCodeSessionSnapshot | null,
  msg: OpenCodeMessage,
  fallback?: { sessionId: string; server: string },
): OpenCodeSessionSnapshot | null {
  const entry: OpenCodeMessage = { ...msg, role: 'user', optimistic: true }
  if (!prev) {
    const sid = (fallback?.sessionId || '').trim()
    if (!sid) return null
    return {
      session_id: sid,
      server: (fallback?.server || 'local').trim() || 'local',
      title: sid,
      cwd: '',
      state: 'working',
      messages: [entry],
      permissions: [],
      updated_at: entry.at || new Date().toISOString(),
    }
  }
  const nextMessages = [...prev.messages, entry]
  return {
    ...prev,
    state: 'working',
    messages:
      nextMessages.length > MAX_TRANSCRIPT_ITEMS
        ? nextMessages.slice(-MAX_TRANSCRIPT_ITEMS)
        : nextMessages,
    updated_at: entry.at || prev.updated_at,
  }
}

export function removeOptimisticOpenCodeMessage(
  prev: OpenCodeSessionSnapshot | null,
  optId: string,
  restoreState?: string,
): OpenCodeSessionSnapshot | null {
  if (!prev) return prev
  const idx = prev.messages.findIndex((m) => m.id === optId)
  if (idx < 0) return prev
  const nextMessages = [...prev.messages.slice(0, idx), ...prev.messages.slice(idx + 1)]
  const hasRemainingOptimistic = nextMessages.some((m) => m.role === 'user' && isOptimisticMessage(m))
  const nextState =
    !hasRemainingOptimistic && prev.state === 'working' && restoreState && restoreState !== 'working'
      ? restoreState
      : prev.state
  return { ...prev, state: nextState, messages: nextMessages }
}

export function prependEarlierOpenCodeMessages(
  prev: OpenCodeSessionSnapshot | null,
  page: OpenCodeSessionSnapshot,
): OpenCodeSessionSnapshot | null {
  if (!prev) return prev
  if (prev.session_id && page.session_id && prev.session_id !== page.session_id) return prev
  const existingIds = new Set(prev.messages.map((m) => m.id))
  const toPrepend = (page.messages || []).filter((m) => !existingIds.has(m.id))
  const nextHasMore = Boolean(page.has_more && page.cursor)
  const nextCursor = page.cursor ?? null
  if (toPrepend.length === 0 && Boolean(prev.has_more) === nextHasMore && (prev.cursor ?? null) === nextCursor) {
    return prev
  }
  return {
    ...prev,
    messages: toPrepend.length > 0 ? [...toPrepend, ...prev.messages] : prev.messages,
    has_more: nextHasMore,
    cursor: nextCursor,
  }
}

export function reconcileOpenCodeSnapshot(
  prev: OpenCodeSessionSnapshot | null,
  next: OpenCodeSessionSnapshot,
): OpenCodeSessionSnapshot {
  if (!prev || prev.session_id !== next.session_id || prev.server !== next.server) {
    const sliced =
      next.messages.length > MAX_TRANSCRIPT_ITEMS
        ? next.messages.slice(-MAX_TRANSCRIPT_ITEMS)
        : next.messages
    return sliced === next.messages ? next : { ...next, messages: sliced }
  }

  const incoming =
    next.messages.length > MAX_TRANSCRIPT_ITEMS
      ? next.messages.slice(-MAX_TRANSCRIPT_ITEMS)
      : next.messages

  const prevById = new Map<string, OpenCodeMessage>()
  for (const m of prev.messages) prevById.set(m.id, m)

  let msgsChanged = prev.messages.length !== incoming.length
  const nextMessages: OpenCodeMessage[] = new Array(incoming.length)
  for (let i = 0; i < incoming.length; i += 1) {
    const nm = incoming[i]
    const rm = reconcileMessage(prevById.get(nm.id), nm)
    nextMessages[i] = rm
    if (rm !== prev.messages[i]) msgsChanged = true
  }

  const pendingOptimistic = prev.messages.filter((m) => m.role === 'user' && isOptimisticMessage(m))
  let keptOptimistic = false
  if (pendingOptimistic.length > 0) {
    const recentTail = nextMessages.slice(-6)
    for (const opt of pendingOptimistic) {
      const optTrim = (opt.text || '').trim()
      const confirmed = recentTail.some(
        (m) => m.role === 'user' && (m.text || '').trim() === optTrim,
      )
      if (!confirmed) {
        nextMessages.push(opt)
        msgsChanged = true
        keptOptimistic = true
      }
    }
  }

  const messages = msgsChanged ? nextMessages : prev.messages
  const effectiveState = keptOptimistic && next.state === 'idle' ? 'working' : next.state
  const tokens = tokensEqual(prev.tokens, next.tokens) ? prev.tokens : next.tokens
  const permissions = permissionsEqual(prev.permissions, next.permissions)
    ? prev.permissions
    : next.permissions
  const sameContextStats =
    JSON.stringify(prev.context_stats ?? null) === JSON.stringify(next.context_stats ?? null)
  const contextStats = sameContextStats ? prev.context_stats : next.context_stats

  if (
    messages === prev.messages &&
    tokens === prev.tokens &&
    permissions === prev.permissions &&
    sameContextStats &&
    prev.state === effectiveState &&
    (prev.error || '') === (next.error || '') &&
    Boolean(prev.quota_exhausted) === Boolean(next.quota_exhausted) &&
    (prev.thinking_title || '') === (next.thinking_title || '') &&
    (prev.thinking_update || '') === (next.thinking_update || '') &&
    prev.title === next.title &&
    prev.cwd === next.cwd &&
    (prev.agent || '') === (next.agent || '') &&
    (prev.model || '') === (next.model || '') &&
    (prev.cost ?? 0) === (next.cost ?? 0) &&
    Boolean(prev.has_more) === Boolean(next.has_more) &&
    (prev.cursor ?? null) === (next.cursor ?? null) &&
    (prev.updated_at || '') === (next.updated_at || '')
  ) {
    return prev
  }

  return {
    ...next,
    state: effectiveState,
    messages,
    tokens,
    permissions,
    context_stats: contextStats,
  }
}

function ensureTargetAssistant(
  messages: OpenCodeMessage[],
  messageId?: string,
  at?: string,
): { messages: OpenCodeMessage[]; idx: number } {
  if (messageId) {
    const found = messages.findIndex((m) => m.id === messageId)
    if (found >= 0) return { messages, idx: found }
  } else if (messages.length > 0 && messages[messages.length - 1].role === 'assistant') {
    return { messages, idx: messages.length - 1 }
  }
  const created: OpenCodeMessage = {
    id: messageId || `oc-stream-${messages.length}`,
    role: 'assistant',
    text: '',
    reasoning: '',
    tool_calls: [],
    tools: [],
    at,
    created_at: at,
  }
  return { messages: [...messages, created], idx: messages.length }
}

export function applyOpenCodeDeltaEvents(
  prev: OpenCodeSessionSnapshot | null,
  deltas: OpenCodeStreamDelta[],
): OpenCodeSessionSnapshot | null {
  if (!prev || deltas.length === 0) return prev
  let messages = prev.messages
  let messagesCloned = false
  let state = prev.state
  let error = prev.error || ''
  let quotaExhausted = Boolean(prev.quota_exhausted)
  let thinkingTitle = prev.thinking_title || ''
  let thinkingUpdate = prev.thinking_update || ''
  let model = prev.model || ''
  let cost = prev.cost
  let tokens = prev.tokens
  let permissions = prev.permissions
  let updatedAt = prev.updated_at || ''

  const ensureMutableMessages = () => {
    if (!messagesCloned) {
      messages = [...messages]
      messagesCloned = true
    }
  }

  for (const { type, payload } of deltas) {
    const messageId = typeof payload.message_id === 'string' ? payload.message_id : undefined
    const payloadAt = typeof payload.at === 'string' && payload.at ? payload.at : undefined
    const at = payloadAt ?? updatedAt

    if (type === 'user_message') {
      const rawMsg = (payload.message as Record<string, unknown> | undefined) || payload
      const rawText = typeof rawMsg.text === 'string' ? rawMsg.text : ''
      const rawId = typeof rawMsg.id === 'string' && rawMsg.id ? rawMsg.id : `u-${messages.length}`
      const msgAt = (typeof rawMsg.at === 'string' && rawMsg.at) || at
      const serverMsg: OpenCodeMessage = {
        id: rawId,
        role: 'user',
        text: rawText,
        reasoning: '',
        tool_calls: [],
        tools: [],
        ...(typeof rawMsg.source === 'string' && rawMsg.source ? { source: rawMsg.source } : {}),
        ...(msgAt ? { at: msgAt, created_at: msgAt } : {}),
      }
      const normText = rawText.trim()
      const byIdIdx = messages.findIndex((m) => m.id === rawId)
      if (byIdIdx >= 0) {
        const reconciled = reconcileMessage(messages[byIdIdx], serverMsg)
        if (reconciled !== messages[byIdIdx]) {
          ensureMutableMessages()
          messages[byIdIdx] = reconciled
        }
      } else {
        const searchStart = Math.max(0, messages.length - 6)
        let optIdx = -1
        for (let i = searchStart; i < messages.length; i += 1) {
          const cand = messages[i]
          if (cand.role === 'user' && isOptimisticMessage(cand) && (cand.text || '').trim() === normText) {
            optIdx = i
            break
          }
        }
        if (optIdx >= 0) {
          ensureMutableMessages()
          messages[optIdx] = serverMsg
        } else {
          const lastIdx = messages.length - 1
          const last = lastIdx >= 0 ? messages[lastIdx] : undefined
          if (last && last.role === 'user' && (last.text || '').trim() === normText) {
            ensureMutableMessages()
            messages[lastIdx] = { ...last, ...serverMsg, optimistic: undefined }
          } else {
            ensureMutableMessages()
            messages.push(serverMsg)
          }
        }
      }
      if (typeof payload.state === 'string') state = payload.state
      if (typeof payload.error === 'string') error = payload.error
      if (payloadAt) updatedAt = payloadAt
      else if (msgAt) updatedAt = msgAt
    } else if (type === 'text_delta' || type === 'text_ended') {
      const chunk = String(payload.text ?? payload.delta ?? '')
      if (!chunk) continue
      ensureMutableMessages()
      const res = ensureTargetAssistant(messages, messageId, at)
      messages = res.messages
      const target = messages[res.idx]
      const nextText =
        type === 'text_ended'
          ? target.text && target.text.length >= chunk.length
            ? target.text
            : chunk
          : `${target.text || ''}${chunk}`
      if (nextText !== target.text) {
        messages[res.idx] = {
          ...target,
          text: nextText,
          ...(payloadAt ? { at: payloadAt } : {}),
        }
      }
      if (payloadAt) updatedAt = payloadAt
    } else if (type === 'thought_delta' || type === 'reasoning_delta' || type === 'thought_ended') {
      const chunk = String(payload.text ?? payload.delta ?? '')
      const metaTitle = typeof payload.thinking_title === 'string' ? payload.thinking_title : ''
      const metaUpdate = typeof payload.thinking_update === 'string' ? payload.thinking_update : ''
      const metaUpdates = Array.isArray(payload.thinking_updates)
        ? payload.thinking_updates.filter((v): v is string => typeof v === 'string' && Boolean(v))
        : []
      if (!chunk && !metaTitle && !metaUpdate && metaUpdates.length === 0) continue
      ensureMutableMessages()
      const res = ensureTargetAssistant(messages, messageId, at)
      messages = res.messages
      const target = messages[res.idx]
      const prevThought = target.reasoning || target.thoughts || ''
      const nextThought =
        !chunk
          ? prevThought
          : type === 'thought_ended'
            ? prevThought && prevThought.length >= chunk.length
              ? prevThought
              : chunk
            : `${prevThought}${chunk}`
      let mergedUpdates = target.thinking_updates ? [...target.thinking_updates] : []
      for (const item of metaUpdates) {
        if (!mergedUpdates.length || mergedUpdates[mergedUpdates.length - 1] !== item) mergedUpdates.push(item)
      }
      if (metaUpdate && (!mergedUpdates.length || mergedUpdates[mergedUpdates.length - 1] !== metaUpdate)) {
        mergedUpdates.push(metaUpdate)
      }
      const nextTitle = metaTitle || target.thinking_title || ''
      const nextUpdate = metaUpdate || target.thinking_update || ''
      if (
        nextThought !== prevThought ||
        nextTitle !== (target.thinking_title || '') ||
        nextUpdate !== (target.thinking_update || '') ||
        mergedUpdates.length !== (target.thinking_updates || []).length
      ) {
        messages[res.idx] = {
          ...target,
          ...(chunk ? { reasoning: nextThought } : {}),
          ...(nextTitle ? { thinking_title: nextTitle } : {}),
          ...(nextUpdate ? { thinking_update: nextUpdate } : {}),
          ...(mergedUpdates.length ? { thinking_updates: mergedUpdates.slice(-20) } : {}),
          ...(!target.text && payloadAt ? { at: payloadAt } : {}),
        }
      }
      if (metaTitle) thinkingTitle = metaTitle
      if (metaUpdate) thinkingUpdate = metaUpdate
      if (payloadAt) updatedAt = payloadAt
    } else if (type === 'tool_call' || type === 'tool_call_update') {
      const rawTool = (payload.tool as Record<string, unknown> | undefined) || payload
      const toolId = String(rawTool.id ?? '')
      if (!toolId) continue
      ensureMutableMessages()
      const res = ensureTargetAssistant(messages, messageId, at)
      messages = res.messages
      const target = messages[res.idx]
      const prevTools = getMessageTools(target)
      const existingIdx = prevTools.findIndex((t) => t.id === toolId)
      const nextTools = [...prevTools]
      if (existingIdx < 0) {
        nextTools.push({
          id: toolId,
          name: typeof rawTool.name === 'string' ? rawTool.name : undefined,
          title: String(rawTool.title || rawTool.name || rawTool.kind || 'Tool call'),
          kind: typeof rawTool.kind === 'string' ? rawTool.kind : 'other',
          status: typeof rawTool.status === 'string' ? rawTool.status : 'in_progress',
          input: typeof rawTool.input === 'string' ? rawTool.input : undefined,
          output: typeof rawTool.output === 'string' ? rawTool.output : undefined,
          summary: typeof rawTool.summary === 'string' ? rawTool.summary : '',
          diffs: Array.isArray(rawTool.diffs) ? (rawTool.diffs as AgyToolDiff[]) : [],
        })
      } else {
        const cur = nextTools[existingIdx]
        nextTools[existingIdx] = {
          ...cur,
          ...(typeof rawTool.name === 'string' && rawTool.name ? { name: rawTool.name } : {}),
          ...(typeof rawTool.title === 'string' && rawTool.title ? { title: rawTool.title } : {}),
          ...(typeof rawTool.kind === 'string' && rawTool.kind ? { kind: rawTool.kind } : {}),
          ...(typeof rawTool.status === 'string' && rawTool.status ? { status: rawTool.status } : {}),
          ...(typeof rawTool.input === 'string' ? { input: rawTool.input } : {}),
          ...(typeof rawTool.output === 'string' ? { output: rawTool.output } : {}),
          ...(typeof rawTool.summary === 'string' ? { summary: rawTool.summary } : {}),
          ...(Array.isArray(rawTool.diffs) ? { diffs: rawTool.diffs as AgyToolDiff[] } : {}),
        }
      }
      messages[res.idx] = { ...target, tool_calls: nextTools, tools: nextTools }
      if (payloadAt) updatedAt = payloadAt
    } else if (type === 'usage_update') {
      if (typeof payload.cost === 'number') cost = payload.cost
      if (payload.tokens && typeof payload.tokens === 'object') {
        const nextTok = payload.tokens as OpenCodeTokens
        if (!tokensEqual(tokens, nextTok)) tokens = nextTok
      }
    } else if (type === 'state_update') {
      if (typeof payload.state === 'string') state = payload.state
      if (typeof payload.error === 'string') error = payload.error
      if (typeof payload.quota_exhausted === 'boolean') quotaExhausted = payload.quota_exhausted
      if (typeof payload.thinking_title === 'string' && payload.thinking_title) thinkingTitle = payload.thinking_title
      if (typeof payload.thinking_update === 'string' && payload.thinking_update) thinkingUpdate = payload.thinking_update
      if (typeof payload.model === 'string' && payload.model) model = payload.model
      if (payloadAt) {
        updatedAt = payloadAt
        if (
          (payload.state === 'idle' || payload.state === 'error') &&
          messages.length > 0 &&
          messages[messages.length - 1].role === 'assistant'
        ) {
          ensureMutableMessages()
          const lastIdx = messages.length - 1
          const lastMsg = messages[lastIdx]
          if (!messageId || lastMsg.id === messageId) {
            if (lastMsg.at !== payloadAt) {
              messages[lastIdx] = { ...lastMsg, at: payloadAt }
            }
          }
        }
      }
    } else if (type === 'permission_asked') {
      const rawPerm = payload.permission as OpenCodePermissionRequest | undefined
      if (rawPerm && rawPerm.id) {
        const idx = permissions.findIndex((p) => p.id === rawPerm.id)
        permissions =
          idx < 0
            ? [...permissions, rawPerm]
            : permissions.map((p, i) => (i === idx ? rawPerm : p))
      }
    } else if (type === 'permission_replied') {
      const reqId = String(payload.request_id || '')
      if (reqId && permissions.some((p) => p.id === reqId)) {
        permissions = permissions.filter((p) => p.id !== reqId)
      }
    }
  }

  if (messagesCloned && messages.length > MAX_TRANSCRIPT_ITEMS) {
    messages = messages.slice(-MAX_TRANSCRIPT_ITEMS)
  }

  if (
    messages === prev.messages &&
    state === prev.state &&
    error === (prev.error || '') &&
    quotaExhausted === Boolean(prev.quota_exhausted) &&
    thinkingTitle === (prev.thinking_title || '') &&
    thinkingUpdate === (prev.thinking_update || '') &&
    model === (prev.model || '') &&
    cost === prev.cost &&
    tokens === prev.tokens &&
    permissions === prev.permissions &&
    updatedAt === (prev.updated_at || '')
  ) {
    return prev
  }

  return {
    ...prev,
    messages,
    state,
    error,
    quota_exhausted: quotaExhausted,
    thinking_title: thinkingTitle || undefined,
    thinking_update: thinkingUpdate || undefined,
    model,
    cost,
    tokens,
    permissions,
    updated_at: updatedAt,
  }
}
