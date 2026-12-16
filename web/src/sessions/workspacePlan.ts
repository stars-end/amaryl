/**
 * Sidebar click rules, pure. One function decides what a click on a session row
 * does (which session lands in slot 0, which in slot 1, how many are visible).
 * Both the click (`usePanes.openWorkspace`) and the hover ghost
 * (`usePanes.previewWorkspace`) read it, so the preview can never disagree with
 * the click. No React, no state: it only reads the model and the saved workspace.
 */
import { isAgy, isCfHarness } from './labels.ts'
import type { PaneSide, SessionModel } from './model.ts'
import type { ReviewTarget } from '../types'
import type { OpenedSession } from './slotReducer.ts'

export type WorkspaceModel = Pick<SessionModel, 'byName' | 'webPeer' | 'workerLead' | 'agyPeer'>
export type WorkspaceOpts = { side?: PaneSide; isPhone?: boolean; label?: string; url?: string | null; forceAgy?: boolean; preferWeb?: boolean }
export type SavedWorkspace = { leftTarget?: string; leftUrl?: string | null; leftLabel?: string; showAgy?: boolean }

/** What a sidebar click on `targetName` will do: which session lands in slot 0 and slot 1, and the visible count. */
export interface WorkspacePlan {
  left: OpenedSession
  right: OpenedSession | null
  visible: 1 | 2
  /** The slot the clicked session itself lands in; what the hover ghost points at. */
  slot: 0 | 1
  /** True when Shift+click placed it explicitly into slot 1. */
  explicitRight: boolean
}

/**
 * Pure click rules for one sidebar row. Both the click (`openWorkspace`) and
 * the hover ghost (`previewWorkspace`) read this, so the preview can never
 * disagree with what the click does. No state is touched here.
 */
export function planWorkspace(
  model: WorkspaceModel,
  targetName: string,
  opts: WorkspaceOpts | undefined,
  saved: SavedWorkspace | undefined,
  paneCount: 1 | 2,
  urlOf: (target: ReviewTarget | undefined) => string | null,
): WorkspacePlan {
  const targetPaneUrl = urlOf
  const side = opts?.side ?? 'left'
  const isPhone = Boolean(opts?.isPhone)
  const session = (name: string, url: string | null, label?: string): OpenedSession => ({ sessionId: name, url, ...(label ? { label } : {}) })
  const target = model.byName.get(targetName)
  const isWorker = targetName.startsWith('worker:')
  if (side === 'right' && !isPhone) return { left: session(targetName, opts?.url ?? targetPaneUrl(target), opts?.label), right: null, visible: 1, slot: 1, explicitRight: true }

  // 1. Standalone ad-hoc Neon sub-task (not paired with any lead): clean full-width workspace
  if (target && isAgy(target) && !model.webPeer(targetName)) {
    return { left: session(targetName, opts?.url ?? targetPaneUrl(target), opts?.label), right: null, visible: 1, slot: 0, explicitRight: false }
  }
  // 1b. Cloudflare Native read-only companion: opens in Left pane
  if (target && isCfHarness(target)) {
    return { left: session(targetName, opts?.url ?? targetPaneUrl(target), opts?.label || target.session_title || undefined), right: null, visible: 1, slot: 0, explicitRight: false }
  }
  // 2. Paired agy buddy under a lead: Lead (left) + agy buddy (right) atomically, unless phone or no web peer
  if (target && isAgy(target)) {
    const web = model.webPeer(targetName)
    const agyUrl = opts?.url ?? targetPaneUrl(target)
    if (isPhone || !web) return { left: session(targetName, agyUrl, opts?.label), right: null, visible: 1, slot: 0, explicitRight: false }
    const leftTarget = saved?.leftTarget?.startsWith('worker:') ? saved.leftTarget : web.target_name
    const leftUrl = leftTarget === web.target_name ? targetPaneUrl(web) : (saved?.leftUrl ?? targetPaneUrl(web))
    const leftLabel = leftTarget === web.target_name ? undefined : saved?.leftLabel
    return { left: session(leftTarget, leftUrl, leftLabel), right: session(targetName, agyUrl, opts?.label), visible: 2, slot: 1, explicitRight: false }
  }
  // 3. Worker under a lead: worker on Left, its owner lead's paired agy on Right when there is room
  if (isWorker) {
    const owner = model.workerLead(targetName)
    const resolved = opts?.url ?? null
    const peer = owner ? model.agyPeer(owner.target_name) : undefined
    const wantAgy = !isPhone && Boolean(peer) && (opts?.forceAgy ?? saved?.showAgy ?? paneCount === 2)
    return { left: session(targetName, resolved, opts?.label), right: wantAgy && peer ? session(peer.target_name, targetPaneUrl(peer)) : null, visible: wantAgy ? 2 : 1, slot: 0, explicitRight: false }
  }
  // 4. Lead workspace (OpenCode): swap the whole workspace to this lead + its paired agy
  const leadUrl = opts?.url ?? targetPaneUrl(target)
  const peer = model.agyPeer(targetName)
  const wantAgy = !isPhone && Boolean(peer) && (opts?.forceAgy ?? saved?.showAgy ?? true)
  return { left: session(targetName, leadUrl, opts?.label), right: wantAgy && peer ? session(peer.target_name, targetPaneUrl(peer)) : null, visible: wantAgy ? 2 : 1, slot: 0, explicitRight: false }
}
