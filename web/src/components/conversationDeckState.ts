export const IDLE_MS = 30 * 60 * 1000

const NATIVE_PROTOCOL_PREFIXES = ['rex-terminal://', 'agy-acp://', 'cf-harness://'] as const
const OPENCODE_SESSION_URL_RE = /\/session\/(ses_[A-Za-z0-9_-]{1,100})(?:\/|$)/

export type DeckTab = { url: string; name: string; label: string }

export interface ParsedOpenCodeSessionUrl {
  sessionId: string
  server: string
}

export function parseOpenCodeSessionUrl(
  url: string | null | undefined,
): ParsedOpenCodeSessionUrl | null {
  if (!url) return null
  if (NATIVE_PROTOCOL_PREFIXES.some((prefix) => url.startsWith(prefix))) return null
  try {
    const parsed = new URL(url, 'http://amaryl.local')
    const match = OPENCODE_SESSION_URL_RE.exec(parsed.pathname)
    if (!match) return null
    const server = (parsed.searchParams.get('pool_host') || '').trim()
    return { sessionId: match[1], server }
  } catch {
    return null
  }
}

export interface ReloadTrackerState {
  lastReloadKey: number
  tabReloadKeys: Record<string, number>
}

export function createReloadTrackerState(initialReloadKey = 0): ReloadTrackerState {
  return {
    lastReloadKey: initialReloadKey,
    tabReloadKeys: {},
  }
}

export function advanceReloadTracker(
  state: ReloadTrackerState,
  reloadKey: number,
  activeUrl: string | null,
): ReloadTrackerState {
  if (reloadKey === state.lastReloadKey) return state
  if (reloadKey < state.lastReloadKey || !activeUrl) {
    return { ...state, lastReloadKey: reloadKey }
  }
  const delta = reloadKey - state.lastReloadKey
  return {
    lastReloadKey: reloadKey,
    tabReloadKeys: {
      ...state.tabReloadKeys,
      [activeUrl]: (state.tabReloadKeys[activeUrl] ?? 0) + delta,
    },
  }
}

export function removeTabReloadKey(state: ReloadTrackerState, tabUrl: string): ReloadTrackerState {
  if (!(tabUrl in state.tabReloadKeys)) return state
  const next = { ...state.tabReloadKeys }
  delete next[tabUrl]
  return { ...state, tabReloadKeys: next }
}

export function getTabReloadKey(state: ReloadTrackerState, tabUrl: string): number {
  return state.tabReloadKeys[tabUrl] ?? 0
}
