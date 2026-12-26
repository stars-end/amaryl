// Which session a choices-widget pick from the side-by-side Artifact pane goes
// to: the session the column is displaying (`followedTarget`, held still while
// a pointer press is in progress) and the slot that holds it. OpenCode sends by
// session id + server, read from that slot's URL first; an OpenCode session whose
// id cannot be resolved sends nothing rather than falling back to an agy target.
import { parseOpenCodeSessionUrl } from '../components/conversationDeckState.ts'

export interface WidgetChoiceTargetLike {
  target_name: string
  app?: string | null
  delivery_mode?: string | null
  session_id?: string | null
  session_url?: string | null
}

export interface WidgetChoiceSlotLike {
  kind?: string
  targetName?: string
  url?: string | null
}

export type SidePaneWidgetChoiceDestination =
  | { harness: 'opencode'; targetName: string; sessionId: string; server: string }
  | { harness: 'agy'; targetName: string }

const AGY_PROTOCOLS = ['rex-terminal://', 'agy-acp://', 'cf-harness://'] as const

function isAgyUrl(url: string | null | undefined): boolean {
  return Boolean(url && AGY_PROTOCOLS.some((prefix) => url!.startsWith(prefix)))
}

function isOpenCodeTarget(target: WidgetChoiceTargetLike | null | undefined): boolean {
  if (!target) return false
  const app = String(target.app || '').toLowerCase()
  const mode = String(target.delivery_mode || '').toLowerCase()
  if (mode === 'agy-acp') return false
  if (mode === 'cf-harness' || app === 'cf-harness') return false
  return app === 'opencode' || mode === 'opencode-http' || mode === 'opencode-pool' || Boolean(target.session_url)
}

function openCodeSessionFromUrl(url: string | null | undefined): { sessionId: string; server: string } | null {
  if (!url || isAgyUrl(url)) return null
  const parsed = parseOpenCodeSessionUrl(url)
  if (parsed) return parsed
  try {
    const u = new URL(url, 'http://amaryl.local')
    const match = /^\/session\/([^/?#]+)(?:\/|$)/.exec(u.pathname)
    if (!match) return null
    return {
      sessionId: decodeURIComponent(match[1]!),
      server: (u.searchParams.get('pool_host') || '').trim(),
    }
  } catch {
    return null
  }
}

function workerSessionId(targetName: string): string {
  return targetName.startsWith('worker:') ? targetName.slice('worker:'.length) : ''
}

export function resolveSidePaneWidgetChoice(args: {
  followedTarget: string | null
  slots: readonly (WidgetChoiceSlotLike | null | undefined)[]
  activeSlot: number
  targets?: readonly WidgetChoiceTargetLike[] | null
}): SidePaneWidgetChoiceDestination | null {
  const { followedTarget, slots, activeSlot, targets } = args
  if (!followedTarget) return null
  const target = targets?.find((t) => t.target_name === followedTarget) ?? null
  // The column displays followedTarget: prefer the active slot only while it holds
  // that session, else the slot that does (a pointer hold can leave the active slot
  // one press ahead of what the column is showing).
  const active = slots[activeSlot]
  const slot = active && active.targetName === followedTarget
    ? active
    : slots.find((s) => s?.targetName === followedTarget) ?? null
  const urlSession = openCodeSessionFromUrl(slot?.url)
  const kind = slot?.kind
  const openCode =
    kind === 'opencode' ||
    (kind !== 'agy' && (isOpenCodeTarget(target) || Boolean(urlSession) || Boolean(slot?.url?.startsWith('/session/'))))
  if (openCode) {
    const sessionId = urlSession?.sessionId || (target?.session_id ? String(target.session_id) : '') || workerSessionId(followedTarget)
    if (!sessionId) return null
    return { harness: 'opencode', targetName: followedTarget, sessionId, server: urlSession?.server ?? '' }
  }
  return { harness: 'agy', targetName: followedTarget }
}
