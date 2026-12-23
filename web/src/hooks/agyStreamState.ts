import type {
  AgyCarryoverPreview,
  AgyConfigOption,
  AgyMessage,
  AgyMessagesPage,
  AgySessionSnapshot,
  AgyToolCall,
  AgyToolDiff,
} from '../types'
import {
  EMPTY_WAITING_STATUS,
  hasWaitingFields,
  readWaitingStatus,
  waitingEqual,
} from './agyWaitingStatus.ts'

export const MAX_TRANSCRIPT_ITEMS = 400

export interface AgyStreamDelta {
  type:
    | 'delta'
    | 'text_delta'
    | 'thought_delta'
    | 'tool_delta'
    | 'tool_call'
    | 'tool_call_update'
    | 'usage_update'
    | 'state_update'
    | 'user_message'
    | 'meta_update'
  payload: Record<string, unknown>
}

export interface FlushedBatch {
  snapshotRaw: string | null
  deltas: AgyStreamDelta[]
}

function diffsEqual(a?: AgyToolDiff[], b?: AgyToolDiff[]): boolean {
  const al = a?.length || 0
  const bl = b?.length || 0
  if (al !== bl) return false
  if (al === 0) return true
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
  let anyChanged = prev.length !== next.length
  const out = next.map((d, i) => {
    const pd = prev[i]
    if (pd && pd.path === d.path && pd.oldText === d.oldText && pd.newText === d.newText) {
      return pd
    }
    anyChanged = true
    return d
  })
  return anyChanged ? out : prev
}

function reconcileTool(prev: AgyToolCall | undefined, next: AgyToolCall): AgyToolCall {
  if (!prev) return next
  const diffs = reconcileDiffs(prev.diffs, next.diffs)
  if (
    prev.id === next.id &&
    prev.title === next.title &&
    prev.kind === next.kind &&
    prev.status === next.status &&
    prev.input === next.input &&
    prev.summary === next.summary &&
    prev.diffs === diffs
  ) {
    return prev
  }
  return diffs === next.diffs ? next : { ...next, diffs }
}

function reconcileTools(prev?: AgyToolCall[], next?: AgyToolCall[]): AgyToolCall[] | undefined {
  if (!next || next.length === 0) return prev && prev.length === 0 ? prev : next
  if (!prev || prev.length === 0) return next

  const prevById = new Map<string, AgyToolCall>()
  for (const t of prev) prevById.set(t.id, t)

  let changed = prev.length !== next.length
  const out: AgyToolCall[] = new Array(next.length)
  for (let i = 0; i < next.length; i += 1) {
    const nt = next[i]
    const rt = reconcileTool(prevById.get(nt.id), nt)
    out[i] = rt
    if (rt !== prev[i]) changed = true
  }
  return changed ? out : prev
}

function imagesEqual(
  a?: Array<{ mimeType: string }>,
  b?: Array<{ mimeType: string }>,
): boolean {
  const al = a?.length || 0
  const bl = b?.length || 0
  if (al !== bl) return false
  for (let i = 0; i < al; i += 1) {
    if (a![i].mimeType !== b![i].mimeType) return false
  }
  return true
}

function reconcileMessage(prev: AgyMessage | undefined, next: AgyMessage): AgyMessage {
  if (!prev) return next
  const tools = reconcileTools(prev.tools, next.tools)
  if (
    prev.id === next.id &&
    prev.role === next.role &&
    prev.text === next.text &&
    prev.thoughts === next.thoughts &&
    (prev.thinking_title || '') === (next.thinking_title || '') &&
    (prev.thinking_update || '') === (next.thinking_update || '') &&
    (prev.thinking_updates || []).join('\n') === (next.thinking_updates || []).join('\n') &&
    prev.source === next.source &&
    prev.at === next.at &&
    (prev.carried_over_from || '') === (next.carried_over_from || '') &&
    (prev.carried_over_turns ?? 0) === (next.carried_over_turns ?? 0) &&
    Boolean(prev.optimistic) === Boolean(next.optimistic) &&
    prev.tools === tools &&
    imagesEqual(prev.images, next.images)
  ) {
    return prev
  }
  return tools === next.tools ? next : { ...next, tools }
}

function commandsEqual(
  a?: Array<{ name: string; description: string }>,
  b?: Array<{ name: string; description: string }>,
): boolean {
  const al = a?.length || 0
  const bl = b?.length || 0
  if (al !== bl) return false
  for (let i = 0; i < al; i += 1) {
    if (a![i].name !== b![i].name || a![i].description !== b![i].description) return false
  }
  return true
}

function isOptimisticMessage(msg: AgyMessage): boolean {
  return Boolean(msg.optimistic) || msg.id.startsWith('opt-')
}

/**
 * Append a local optimistic user message immediately on Send (<16ms paint)
 * and transition state to 'working' right away. When `prev` is still null
 * (initial SSE snapshot has not landed yet), synthesize a minimal snapshot so
 * the user bubble is never silently dropped.
 */
export function appendOptimisticUserMessage(
  prev: AgySessionSnapshot | null,
  msg: AgyMessage,
  fallbackTarget?: string,
): AgySessionSnapshot | null {
  const isUnconsumedCarryover = Boolean(prev?.carry_over && !prev.carry_over.consumed)
  const carriedFrom = isUnconsumedCarryover
    ? prev!.carry_over!.from_label || prev!.carry_over!.from_account
    : ''
  const carriedTurns = isUnconsumedCarryover ? prev!.carry_over!.turn_count : 0
  const entry: AgyMessage = {
    ...msg,
    role: 'user',
    optimistic: true,
    ...(!msg.carried_over_from && carriedFrom
      ? { carried_over_from: carriedFrom, carried_over_turns: carriedTurns }
      : {}),
  }
  if (!prev) {
    const targetName = (fallbackTarget || '').trim()
    if (!targetName) return null
    return {
      target_name: targetName,
      label: targetName,
      session_id: '',
      title: '',
      cwd: '',
      adhoc: false,
      state: 'working',
      loading: false,
      loaded: false,
      messages: [entry],
      config_options: [],
      updated_at: entry.at || new Date().toISOString(),
    }
  }
  const nextMessages = [...prev.messages, entry]
  return {
    ...prev,
    state: 'working',
    messages: nextMessages.length > MAX_TRANSCRIPT_ITEMS ? nextMessages.slice(-MAX_TRANSCRIPT_ITEMS) : nextMessages,
    updated_at: entry.at || prev.updated_at,
  }
}

/**
 * Roll back a local optimistic user message if POST /prompt fails.
 */
export function removeOptimisticMessage(
  prev: AgySessionSnapshot | null,
  optId: string,
  restoreState?: string,
): AgySessionSnapshot | null {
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

/**
 * Prepend an on-demand page of earlier messages fetched from GET /messages?before=...
 */
export function prependEarlierMessages(
  prev: AgySessionSnapshot | null,
  page: AgyMessagesPage,
): AgySessionSnapshot | null {
  if (!prev) return prev
  if (prev.session_id && page.session_id && prev.session_id !== page.session_id) return prev
  const existingIds = new Set(prev.messages.map((m) => m.id))
  const toPrepend = page.messages.filter((m) => !existingIds.has(m.id))
  const nextWindowOffset =
    prev.window_offset === undefined
      ? page.window_offset
      : Math.min(prev.window_offset, page.window_offset)
  const nextTotal = Math.max(prev.total_messages ?? 0, page.total_messages)
  const nextHasMore = Boolean(page.has_more && nextWindowOffset > 0)
  if (
    toPrepend.length === 0 &&
    prev.window_offset === nextWindowOffset &&
    prev.total_messages === nextTotal &&
    Boolean(prev.has_more) === nextHasMore
  ) {
    return prev
  }
  return {
    ...prev,
    messages: toPrepend.length > 0 ? [...toPrepend, ...prev.messages] : prev.messages,
    window_offset: nextWindowOffset,
    total_messages: nextTotal,
    has_more: nextHasMore,
  }
}

function carryoverEqual(
  a?: AgyCarryoverPreview | null,
  b?: AgyCarryoverPreview | null,
): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    a.from_account === b.from_account &&
    a.from_label === b.from_label &&
    a.to_account === b.to_account &&
    (a.to_label || '') === (b.to_label || '') &&
    (a.from_session_id || '') === (b.from_session_id || '') &&
    (a.to_session_id || '') === (b.to_session_id || '') &&
    Boolean(a.consumed) === Boolean(b.consumed) &&
    (a.captured_at || '') === (b.captured_at || '') &&
    a.turn_count === b.turn_count &&
    (a.preview_messages?.length || 0) === (b.preview_messages?.length || 0)
  )
}

function reconcileConfigOptions(
  prev: AgyConfigOption[],
  next: AgyConfigOption[],
): AgyConfigOption[] {
  if (prev.length !== next.length) return next
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]
    const b = next[i]
    if (
      a.id !== b.id ||
      a.currentValue !== b.currentValue ||
      a.name !== b.name ||
      (a.options?.length || 0) !== (b.options?.length || 0)
    ) {
      return next
    }
  }
  return prev
}

/**
 * Reconcile an incoming full session snapshot against the previous snapshot,
 * reusing exact object references for unchanged messages, tools, diffs, usage,
 * and config options so React.memo skips all unchanged turns on every SSE frame.
 */
export function reconcileSnapshot(
  prev: AgySessionSnapshot | null,
  next: AgySessionSnapshot,
): AgySessionSnapshot {
  const isSyntheticPrevForSameTarget = Boolean(
    prev && !prev.session_id && prev.target_name === next.target_name,
  )
  if (
    !prev ||
    prev.target_name !== next.target_name ||
    (!isSyntheticPrevForSameTarget && prev.session_id !== next.session_id)
  ) {
    const waiting = hasWaitingFields(next as unknown as Record<string, unknown>)
      ? readWaitingStatus(next as unknown as Record<string, unknown>)
      : EMPTY_WAITING_STATUS
    if (next.messages.length > MAX_TRANSCRIPT_ITEMS) {
      return { ...next, messages: next.messages.slice(-MAX_TRANSCRIPT_ITEMS), waiting }
    }
    return waitingEqual(next.waiting, waiting) ? next : { ...next, waiting }
  }

  const incomingMessages =
    next.messages.length > MAX_TRANSCRIPT_ITEMS
      ? next.messages.slice(-MAX_TRANSCRIPT_ITEMS)
      : next.messages

  const prevById = new Map<string, AgyMessage>()
  for (const m of prev.messages) prevById.set(m.id, m)

  let msgsChanged = prev.messages.length !== incomingMessages.length
  const nextMessages: AgyMessage[] = new Array(incomingMessages.length)
  for (let i = 0; i < incomingMessages.length; i += 1) {
    const nm = incomingMessages[i]
    const rm = reconcileMessage(prevById.get(nm.id), nm)
    nextMessages[i] = rm
    if (rm !== prev.messages[i]) msgsChanged = true
  }

  // Keep any still-pending local optimistic user bubbles that haven't been reflected by the server yet
  const pendingOptimistic = prev.messages.filter((m) => m.role === 'user' && isOptimisticMessage(m))
  let keptOptimistic = false
  if (pendingOptimistic.length > 0) {
    const recentTail = nextMessages.slice(-4)
    for (const opt of pendingOptimistic) {
      const optTrim = (opt.text || '').trim()
      const alreadyConfirmed = recentTail.some(
        (m) => m.role === 'user' && (m.text || '').trim() === optTrim,
      )
      if (!alreadyConfirmed) {
        nextMessages.push(opt)
        msgsChanged = true
        keptOptimistic = true
      }
    }
  }

  const messages = msgsChanged ? nextMessages : prev.messages
  const effectiveState = keptOptimistic && next.state === 'idle' ? 'working' : next.state

  const usage =
    prev.usage &&
    next.usage &&
    prev.usage.used === next.usage.used &&
    prev.usage.size === next.usage.size
      ? prev.usage
      : next.usage

  const config_options = reconcileConfigOptions(prev.config_options || [], next.config_options || [])
  const available_commands = commandsEqual(prev.available_commands, next.available_commands)
    ? prev.available_commands
    : next.available_commands
  const waiting = hasWaitingFields(next as unknown as Record<string, unknown>)
    ? readWaitingStatus(next as unknown as Record<string, unknown>, prev.waiting)
    : (prev.waiting ?? EMPTY_WAITING_STATUS)

  if (
    messages === prev.messages &&
    usage === prev.usage &&
    config_options === prev.config_options &&
    available_commands === prev.available_commands &&
    waitingEqual(waiting, prev.waiting) &&
    prev.state === effectiveState &&
    prev.error === next.error &&
    Boolean(prev.quota_exhausted) === Boolean(next.quota_exhausted) &&
    prev.title === next.title &&
    prev.label === next.label &&
    prev.loaded === next.loaded &&
    Boolean(prev.loading) === Boolean(next.loading) &&
    (prev.last_preview || '') === (next.last_preview || '') &&
    prev.total_messages === next.total_messages &&
    prev.window_offset === next.window_offset &&
    Boolean(prev.has_more) === Boolean(next.has_more) &&
    (prev.queue_depth ?? 0) === (next.queue_depth ?? 0) &&
    prev.cwd === next.cwd &&
    prev.session_id === next.session_id &&
    carryoverEqual(prev.carry_over, next.carry_over)
  ) {
    return prev
  }

  return {
    ...next,
    state: effectiveState,
    messages,
    usage,
    config_options,
    available_commands,
    waiting,
  }
}

function ensureTargetAssistant(
  messages: AgyMessage[],
  messageId?: string,
  at?: string,
): { messages: AgyMessage[]; idx: number } {
  if (messageId) {
    const found = messages.findIndex((m) => m.id === messageId)
    if (found >= 0) return { messages, idx: found }
  } else if (messages.length > 0 && messages[messages.length - 1].role !== 'user') {
    return { messages, idx: messages.length - 1 }
  }
  const created: AgyMessage = {
    id: messageId || `a-stream-${messages.length}`,
    role: 'assistant',
    text: '',
    thoughts: '',
    tools: [],
    at,
  }
  return { messages: [...messages, created], idx: messages.length }
}

/**
 * Apply a batch of incremental SSE delta events onto the current snapshot,
 * cloning only the mutated message(s) so all prior message references remain
 * untouched for React.memo.
 */
export function applyDeltaEvents(
  prev: AgySessionSnapshot | null,
  deltas: AgyStreamDelta[],
): AgySessionSnapshot | null {
  if (!prev || deltas.length === 0) return prev
  let messages = prev.messages
  let messagesCloned = false
  let state = prev.state
  let error = prev.error
  let quotaExhausted = Boolean(prev.quota_exhausted)
  let title = prev.title
  let loading = prev.loading
  let loaded = prev.loaded
  let usage = prev.usage
  let configOptions = prev.config_options
  let availableCommands = prev.available_commands
  let queueDepth = prev.queue_depth
  let totalMessages = prev.total_messages
  let updatedAt = prev.updated_at
  let carryOver = prev.carry_over
  let waiting = prev.waiting ?? EMPTY_WAITING_STATUS

  const ensureMutableMessages = () => {
    if (!messagesCloned) {
      messages = [...messages]
      messagesCloned = true
    }
  }

  for (const { type, payload } of deltas) {
    const kind = type === 'delta' ? String(payload.kind || payload.type || '') : type
    const messageId = typeof payload.message_id === 'string' ? payload.message_id : undefined
    const payloadAt = typeof payload.at === 'string' && payload.at ? payload.at : undefined
    const at = payloadAt ?? updatedAt

    if (kind === 'user_message' && hasWaitingFields(payload)) {
      waiting = readWaitingStatus(payload, waiting)
    }
    if (kind === 'user_message') {
      const rawMsg = (payload.message as Record<string, unknown> | undefined) || payload
      const rawText = typeof rawMsg.text === 'string' ? rawMsg.text : ''
      const rawId = typeof rawMsg.id === 'string' && rawMsg.id ? rawMsg.id : `u-${messages.length}`
      const msgAt = (typeof rawMsg.at === 'string' && rawMsg.at) || at
      const serverMsg: AgyMessage = {
        id: rawId,
        role: 'user',
        text: rawText,
        ...(typeof rawMsg.source === 'string' && rawMsg.source ? { source: rawMsg.source } : {}),
        ...(typeof rawMsg.carried_over_from === 'string' && rawMsg.carried_over_from
          ? { carried_over_from: rawMsg.carried_over_from }
          : {}),
        ...(typeof rawMsg.carried_over_turns === 'number'
          ? { carried_over_turns: rawMsg.carried_over_turns }
          : {}),
        ...(Array.isArray(rawMsg.images) ? { images: rawMsg.images as Array<{ mimeType: string }> } : {}),
        ...(msgAt ? { at: msgAt } : {}),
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
        // Reconcile matching optimistic user bubble in the tail so Send never produces duplicates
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
          // Also deduplicate an echoed user_message_chunk matching the immediately preceding user bubble
          const lastIdx = messages.length - 1
          const last = lastIdx >= 0 ? messages[lastIdx] : undefined
          if (last && last.role === 'user' && (last.text || '').trim() === normText) {
            ensureMutableMessages()
            messages[lastIdx] = {
              ...last,
              ...serverMsg,
              optimistic: undefined,
            }
          } else {
            ensureMutableMessages()
            messages.push(serverMsg)
          }
        }
      }
      if (typeof payload.state === 'string') state = payload.state
      if (typeof payload.error === 'string') error = payload.error
      if (typeof payload.quota_exhausted === 'boolean') quotaExhausted = payload.quota_exhausted
      if (typeof payload.queue_depth === 'number') queueDepth = payload.queue_depth
      if (typeof payload.total_messages === 'number') totalMessages = payload.total_messages
      if (payloadAt) updatedAt = payloadAt
      else if (msgAt) updatedAt = msgAt
      if ('carry_over' in payload) {
        carryOver = (payload.carry_over as AgyCarryoverPreview | null | undefined) ?? null
      } else if (carryOver && !carryOver.consumed) {
        carryOver = {
          ...carryOver,
          consumed: true,
          to_session_id: carryOver.to_session_id || prev.session_id || '',
        }
      }
    } else if (kind === 'meta_update') {
      if (hasWaitingFields(payload)) waiting = readWaitingStatus(payload, waiting)
      if (typeof payload.state === 'string') state = payload.state
      if (typeof payload.error === 'string') error = payload.error
      if (typeof payload.quota_exhausted === 'boolean') quotaExhausted = payload.quota_exhausted
      if (typeof payload.loading === 'boolean') loading = payload.loading
      if (typeof payload.loaded === 'boolean') loaded = payload.loaded
      const nextTitle =
        (typeof payload.session_title === 'string' && payload.session_title) ||
        (typeof payload.title === 'string' && payload.title) ||
        ''
      if (nextTitle) title = nextTitle
      if (Array.isArray(payload.config_options)) {
        configOptions = reconcileConfigOptions(
          configOptions || [],
          payload.config_options as AgyConfigOption[],
        )
      }
      if (Array.isArray(payload.available_commands)) {
        const nextCmds = payload.available_commands as Array<{ name: string; description: string }>
        if (!commandsEqual(availableCommands, nextCmds)) {
          availableCommands = nextCmds
        }
      }
      if (payload.usage && typeof payload.usage === 'object') {
        const u = payload.usage as { used?: number; size?: number }
        if (u.used !== undefined || u.size !== undefined) {
          const used = Number(u.used ?? usage?.used ?? 0)
          const size = Number(u.size ?? usage?.size ?? 0)
          if (!usage || usage.used !== used || usage.size !== size) {
            usage = { used, size }
          }
        }
      }
      if (typeof payload.queue_depth === 'number') queueDepth = payload.queue_depth
      if ('carry_over' in payload) {
        carryOver = (payload.carry_over as AgyCarryoverPreview | null | undefined) ?? null
      }
      if (typeof payload.updated_at === 'string' && payload.updated_at) {
        updatedAt = payload.updated_at
      }
    } else if (kind === 'text_delta' || kind === 'agent_message_chunk') {
      const chunk = String(payload.text ?? payload.delta ?? '')
      if (!chunk) continue
      ensureMutableMessages()
      const res = ensureTargetAssistant(messages, messageId, at)
      messages = res.messages
      const target = messages[res.idx]
      messages[res.idx] = {
        ...target,
        text: `${target.text || ''}${chunk}`,
        ...(payloadAt ? { at: payloadAt } : {}),
      }
      if (payloadAt) updatedAt = payloadAt
    } else if (kind === 'thought_delta' || kind === 'agent_thought_chunk') {
      const chunk = String(payload.text ?? payload.thoughts ?? payload.delta ?? '')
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
      let mergedUpdates = target.thinking_updates ? [...target.thinking_updates] : []
      for (const item of metaUpdates) {
        if (!mergedUpdates.length || mergedUpdates[mergedUpdates.length - 1] !== item) mergedUpdates.push(item)
      }
      if (metaUpdate && (!mergedUpdates.length || mergedUpdates[mergedUpdates.length - 1] !== metaUpdate)) {
        mergedUpdates.push(metaUpdate)
      }
      messages[res.idx] = {
        ...target,
        ...(chunk ? { thoughts: `${target.thoughts || ''}${chunk}` } : {}),
        ...(metaTitle ? { thinking_title: metaTitle } : {}),
        ...(metaUpdate ? { thinking_update: metaUpdate } : {}),
        ...(mergedUpdates.length ? { thinking_updates: mergedUpdates.slice(-20) } : {}),
        ...(!target.text && payloadAt ? { at: payloadAt } : {}),
      }
      if (payloadAt) updatedAt = payloadAt
    } else if (kind === 'tool_delta' || kind === 'tool_call' || kind === 'tool_call_update') {
      const rawTool = (payload.tool as Record<string, unknown> | undefined) || payload
      const toolId = String(rawTool.id ?? rawTool.toolCallId ?? '')
      if (!toolId) continue
      ensureMutableMessages()
      const res = ensureTargetAssistant(messages, messageId, at)
      messages = res.messages
      const target = messages[res.idx]
      const prevTools = target.tools || []
      const existingIdx = prevTools.findIndex((t) => t.id === toolId)
      const nextTools = [...prevTools]
      if (existingIdx < 0) {
        nextTools.push({
          id: toolId,
          title: String(rawTool.title || rawTool.kind || 'Tool call'),
          kind: typeof rawTool.kind === 'string' ? rawTool.kind : 'other',
          status: typeof rawTool.status === 'string' ? rawTool.status : 'in_progress',
          input: typeof rawTool.input === 'string' ? rawTool.input : undefined,
          summary: typeof rawTool.summary === 'string' ? rawTool.summary : '',
          diffs: Array.isArray(rawTool.diffs) ? (rawTool.diffs as AgyToolDiff[]) : [],
        })
      } else {
        const cur = nextTools[existingIdx]
        nextTools[existingIdx] = {
          ...cur,
          ...(typeof rawTool.title === 'string' && rawTool.title ? { title: rawTool.title } : {}),
          ...(typeof rawTool.kind === 'string' && rawTool.kind ? { kind: rawTool.kind } : {}),
          ...(typeof rawTool.status === 'string' && rawTool.status ? { status: rawTool.status } : {}),
          ...(typeof rawTool.input === 'string' ? { input: rawTool.input } : {}),
          ...(typeof rawTool.summary === 'string' ? { summary: rawTool.summary } : {}),
          ...(Array.isArray(rawTool.diffs) ? { diffs: rawTool.diffs as AgyToolDiff[] } : {}),
        }
      }
      messages[res.idx] = { ...target, tools: nextTools }
      if (payloadAt) updatedAt = payloadAt
    } else if (kind === 'usage_update') {
      const used = Number(payload.used ?? usage?.used ?? 0)
      const size = Number(payload.size ?? usage?.size ?? 0)
      if (!usage || usage.used !== used || usage.size !== size) {
        usage = { used, size }
      }
    } else if (kind === 'state_update') {
      if (hasWaitingFields(payload)) waiting = readWaitingStatus(payload, waiting)
      if (typeof payload.state === 'string') state = payload.state
      if (typeof payload.error === 'string') error = payload.error
      if (typeof payload.quota_exhausted === 'boolean') quotaExhausted = payload.quota_exhausted
      if (typeof payload.title === 'string' && payload.title) title = payload.title
      if (typeof payload.loading === 'boolean') loading = payload.loading
      if (typeof payload.loaded === 'boolean') loaded = payload.loaded
      if (typeof payload.updated_at === 'string' && payload.updated_at) {
        updatedAt = payload.updated_at
        if (
          (payload.state === 'idle' || payload.state === 'error') &&
          messages.length > 0 &&
          messages[messages.length - 1].role !== 'user'
        ) {
          ensureMutableMessages()
          const lastIdx = messages.length - 1
          const lastMsg = messages[lastIdx]
          if (!messageId || lastMsg.id === messageId) {
            if (lastMsg.at !== payload.updated_at) {
              messages[lastIdx] = { ...lastMsg, at: payload.updated_at }
            }
          }
        }
      }
    }
  }

  if (messagesCloned && messages.length > MAX_TRANSCRIPT_ITEMS) {
    messages = messages.slice(-MAX_TRANSCRIPT_ITEMS)
  }

  if (
    messages === prev.messages &&
    state === prev.state &&
    error === prev.error &&
    quotaExhausted === Boolean(prev.quota_exhausted) &&
    title === prev.title &&
    loading === prev.loading &&
    loaded === prev.loaded &&
    usage === prev.usage &&
    configOptions === prev.config_options &&
    availableCommands === prev.available_commands &&
    queueDepth === prev.queue_depth &&
    totalMessages === prev.total_messages &&
    updatedAt === prev.updated_at &&
    carryOver === prev.carry_over &&
    waitingEqual(waiting, prev.waiting)
  ) {
    return prev
  }

  return {
    ...prev,
    messages,
    state,
    error,
    quota_exhausted: quotaExhausted,
    title,
    loading,
    loaded,
    usage,
    config_options: configOptions,
    available_commands: availableCommands,
    queue_depth: queueDepth,
    total_messages: totalMessages,
    updated_at: updatedAt,
    carry_over: carryOver,
    waiting,
  }
}

export interface FrameBatcherOptions {
  minIntervalMs?: number
  now?: () => number
  scheduleFrame?: (cb: () => void) => number
  cancelFrame?: (id: number) => void
  scheduleTimeout?: (cb: () => void, ms: number) => number
  cancelTimeout?: (id: number) => void
}

export interface AgyFrameBatcher {
  pushSnapshotRaw: (rawJson: string) => void
  pushDelta: (delta: AgyStreamDelta) => void
  flushNow: () => void
  cancel: () => void
}

/**
 * Coalesces incoming SSE snapshots and delta frames into at most one UI update
 * per ~50ms / animation frame. Superseded raw snapshot strings are dropped
 * before JSON.parse ever runs.
 */
export function createAgyFrameBatcher(
  onFlush: (batch: FlushedBatch) => void,
  opts: FrameBatcherOptions = {},
): AgyFrameBatcher {
  const minIntervalMs = opts.minIntervalMs ?? 50
  const now = opts.now ?? (() => Date.now())
  const scheduleFrame =
    opts.scheduleFrame ??
    ((cb) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(cb) : (setTimeout(cb, 16) as unknown as number)))
  const cancelFrame =
    opts.cancelFrame ??
    ((id) => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
      else clearTimeout(id)
    })
  const scheduleTimeout =
    opts.scheduleTimeout ?? ((cb, ms) => setTimeout(cb, ms) as unknown as number)
  const cancelTimeout = opts.cancelTimeout ?? ((id) => clearTimeout(id))

  let pendingSnapshotRaw: string | null = null
  let pendingDeltas: AgyStreamDelta[] = []
  let rafId: number | null = null
  let timerId: number | null = null
  let lastFlushAt = 0

  const runFlush = () => {
    rafId = null
    timerId = null
    if (pendingSnapshotRaw === null && pendingDeltas.length === 0) return
    const batch: FlushedBatch = {
      snapshotRaw: pendingSnapshotRaw,
      deltas: pendingDeltas,
    }
    pendingSnapshotRaw = null
    pendingDeltas = []
    lastFlushAt = now()
    onFlush(batch)
  }

  const ensureScheduled = () => {
    if (rafId !== null || timerId !== null) return
    const elapsed = now() - lastFlushAt
    if (lastFlushAt === 0 || elapsed >= minIntervalMs) {
      rafId = scheduleFrame(runFlush)
    } else {
      const delay = Math.max(1, minIntervalMs - elapsed)
      timerId = scheduleTimeout(() => {
        timerId = null
        rafId = scheduleFrame(runFlush)
      }, delay)
    }
  }

  return {
    pushSnapshotRaw(rawJson: string) {
      pendingSnapshotRaw = rawJson
      // A newer full snapshot supersedes any queued incremental deltas
      if (pendingDeltas.length > 0) pendingDeltas = []
      ensureScheduled()
    },
    pushDelta(delta: AgyStreamDelta) {
      pendingDeltas.push(delta)
      ensureScheduled()
    },
    flushNow() {
      if (rafId !== null) {
        cancelFrame(rafId)
        rafId = null
      }
      if (timerId !== null) {
        cancelTimeout(timerId)
        timerId = null
      }
      runFlush()
    },
    cancel() {
      if (rafId !== null) {
        cancelFrame(rafId)
        rafId = null
      }
      if (timerId !== null) {
        cancelTimeout(timerId)
        timerId = null
      }
      pendingSnapshotRaw = null
      pendingDeltas = []
    },
  }
}
