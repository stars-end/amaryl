import { useCallback, useEffect, useRef, useState } from 'react'
import { isAgy, isCfHarness, paneProblem, targetLabel, targetPaneUrl, type PaneSide, type PaneState, type SessionModel } from './model'

const PANES_KEY = 'amaryl.cockpit.panes.v2'
const LAYOUT_KEY = 'amaryl.cockpit.layout.v2'
const WORKSPACES_KEY = 'amaryl.workspaces.v1'
const EMPTY: PaneState = { targetName: '', url: null }

export interface LeadWorkspace {
  leftTarget: string
  leftUrl: string | null
  leftLabel?: string
  showAgy: boolean
}

function load<T>(key: string, fallback: T, clean: (raw: unknown) => T): T {
  try {
    const raw = window.localStorage.getItem(key)
    return raw ? clean(JSON.parse(raw)) : fallback
  } catch {
    return fallback
  }
}

const cleanPane = (p: unknown): PaneState => {
  const v = (p ?? {}) as Partial<PaneState>
  return {
    targetName: typeof v.targetName === 'string' ? v.targetName : '',
    url: typeof v.url === 'string' ? v.url : null,
    ...(typeof v.label === 'string' && v.label ? { label: v.label } : {}),
  }
}

function cleanWorkspaces(raw: unknown): Record<string, LeadWorkspace> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, LeadWorkspace> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue
    const w = v as Partial<LeadWorkspace>
    if (typeof w.leftTarget !== 'string' || !w.leftTarget) continue
    out[k] = {
      leftTarget: w.leftTarget,
      leftUrl: typeof w.leftUrl === 'string' ? w.leftUrl : null,
      ...(typeof w.leftLabel === 'string' && w.leftLabel ? { leftLabel: w.leftLabel } : {}),
      showAgy: Boolean(w.showAgy),
    }
  }
  return out
}

export interface Panes {
  panes: Record<PaneSide, PaneState>
  paneCount: 1 | 2
  activePane: PaneSide
  maximized: PaneSide | null
  reloadKeys: Record<PaneSide, number>
  notice: string
  open: (side: PaneSide, targetName: string, url?: string | null, label?: string) => void
  /** Atomic Per-Lead Workspace switch: keeps Lead <-> agy buddy paired cleanly. */
  openWorkspace: (
    targetName: string,
    opts?: { side?: PaneSide; isPhone?: boolean; label?: string; url?: string | null; forceAgy?: boolean; preferWeb?: boolean },
  ) => void
  closeRight: () => void
  toggleSplit: () => void
  setActivePane: (side: PaneSide) => void
  setMaximized: (side: PaneSide | null) => void
  reload: (side: PaneSide) => void
  clearNotice: () => void
  badge: (key: string) => 'L' | 'R' | null
}

export function usePanes(model: SessionModel, targetsAvailable: boolean | null): Panes {
  const [panes, setPanes] = useState<Record<PaneSide, PaneState>>(() =>
    load(PANES_KEY, { left: EMPTY, right: EMPTY }, (raw) => {
      const v = (raw ?? {}) as Record<string, unknown>
      return { left: cleanPane(v.left), right: cleanPane(v.right) }
    }),
  )
  const [paneCount, setPaneCount] = useState<1 | 2>(() =>
    load(LAYOUT_KEY, 1 as 1 | 2, (raw) => ((raw as { paneCount?: number })?.paneCount === 2 ? 2 : 1)),
  )
  const [workspaces, setWorkspaces] = useState<Record<string, LeadWorkspace>>(() =>
    load(WORKSPACES_KEY, {}, cleanWorkspaces),
  )
  const [activePane, setActivePane] = useState<PaneSide>('left')
  const [maximized, setMaximized] = useState<PaneSide | null>(null)
  const [reloadKeys, setReloadKeys] = useState<Record<PaneSide, number>>({ left: 0, right: 0 })
  const [notice, setNotice] = useState('')
  const seededRef = useRef(false)
  const workspacesRef = useRef(workspaces)
  workspacesRef.current = workspaces

  useEffect(() => {
    try {
      window.localStorage.setItem(PANES_KEY, JSON.stringify(panes))
    } catch {
      /* storage full or blocked */
    }
  }, [panes])
  useEffect(() => {
    try {
      window.localStorage.setItem(LAYOUT_KEY, JSON.stringify({ paneCount }))
    } catch {
      /* storage full or blocked */
    }
  }, [paneCount])
  useEffect(() => {
    try {
      window.localStorage.setItem(WORKSPACES_KEY, JSON.stringify(workspaces))
    } catch {
      /* storage full or blocked */
    }
  }, [workspaces])

  const saveLeadWorkspace = useCallback((leadName: string, patch: Partial<LeadWorkspace>) => {
    if (!leadName) return
    setWorkspaces((prev) => {
      const cur = prev[leadName] || { leftTarget: leadName, leftUrl: null, showAgy: true }
      return { ...prev, [leadName]: { ...cur, ...patch } }
    })
  }, [])

  /** Determine which lead owns the current Left pane (if any). */
  const ownerLeadOf = useCallback(
    (leftTarget: string): string | null => {
      if (!leftTarget) return null
      if (leftTarget.startsWith('worker:')) return model.workerLead(leftTarget)?.target_name || null
      const t = model.byName.get(leftTarget)
      if (!t) return null
      if (t.session_url) return t.target_name
      if (isAgy(t)) return model.webPeer(t.target_name)?.target_name || null
      return null
    },
    [model],
  )

  const open = useCallback(
    (side: PaneSide, targetName: string, url?: string | null, label?: string) => {
      const target = model.byName.get(targetName)
      const resolved = url ?? targetPaneUrl(target)
      setMaximized(null)
      setPanes((cur) => {
        const next = { ...cur, [side]: { targetName, url: resolved, ...(label ? { label } : {}) } }
        const owner = ownerLeadOf(next.left.targetName)
        if (owner) {
          const peer = model.agyPeer(owner)
          const rightIsPeer = Boolean(peer && next.right.targetName === peer.target_name)
          saveLeadWorkspace(owner, {
            leftTarget: next.left.targetName,
            leftUrl: next.left.url,
            leftLabel: next.left.label,
            ...(side === 'right' ? { showAgy: rightIsPeer } : {}),
          })
        }
        return next
      })
      setActivePane(side)
      if (side === 'right') setPaneCount(2)
      setNotice(
        !targetName || resolved || paneProblem(target, targetName, label, model.pinCommand)
          ? ''
          : `${label || targetLabel(targetName)} has no browser route.`,
      )
    },
    [model, ownerLeadOf, saveLeadWorkspace],
  )

  const openWorkspace = useCallback(
    (
      targetName: string,
      opts?: { side?: PaneSide; isPhone?: boolean; label?: string; url?: string | null; forceAgy?: boolean; preferWeb?: boolean },
    ) => {
      const side = opts?.side ?? 'left'
      const isPhone = Boolean(opts?.isPhone)
      // Explicit Shift+click into Right pane stays manual
      if (side === 'right' && !isPhone) {
        open('right', targetName, opts?.url, opts?.label)
        return
      }

      const target = model.byName.get(targetName)
      const isWorker = targetName.startsWith('worker:')
      setMaximized(null)

      // 1. Standalone ad-hoc Neon sub-task (not paired with any lead): clean full-width workspace
      if (target && isAgy(target) && !model.webPeer(targetName)) {
        const resolved = opts?.url ?? targetPaneUrl(target)
        setPanes({ left: { targetName, url: resolved, ...(opts?.label ? { label: opts.label } : {}) }, right: EMPTY })
        setPaneCount(1)
        setActivePane('left')
        setNotice(
          !resolved && !paneProblem(target, targetName, opts?.label, model.pinCommand)
            ? `${opts?.label || targetLabel(targetName)} has no browser route.`
            : '',
        )
        return
      }

      // 1b. Cloudflare Native read-only companion: open in Left pane (Shift+click opens on Right for side-by-side comparison)
      if (target && isCfHarness(target)) {
        const resolved = opts?.url ?? targetPaneUrl(target)
        setPanes((cur) => ({
          ...cur,
          left: {
            targetName,
            url: resolved,
            ...(opts?.label || target.session_title ? { label: opts?.label || target.session_title } : {}),
          },
        }))
        setActivePane('left')
        setNotice('')
        return
      }

      // 2. Paired agy buddy under a lead: open its Lead (left) + agy buddy (right) atomically
      //    (unless single-pane phone, no web peer, or lead is configured in agy_only_leads without forceAgy).
      if (target && isAgy(target)) {
        const web = model.webPeer(targetName)
        const agyUrl = opts?.url ?? targetPaneUrl(target)
        const agyOnly = model.isAgyOnly(targetName) || (web ? model.isAgyOnly(web.target_name) : false)
        if (isPhone || !web || (agyOnly && !opts?.forceAgy)) {
          setPanes({ left: { targetName, url: agyUrl, ...(opts?.label ? { label: opts.label } : {}) }, right: EMPTY })
          setPaneCount(1)
          setActivePane('left')
          setNotice('')
          return
        }
        const saved = workspacesRef.current[web.target_name]
        const leftTarget = saved?.leftTarget?.startsWith('worker:') ? saved.leftTarget : web.target_name
        const leftUrl = leftTarget === web.target_name ? targetPaneUrl(web) : (saved?.leftUrl ?? targetPaneUrl(web))
        const leftLabel = leftTarget === web.target_name ? undefined : saved?.leftLabel
        setPanes({
          left: { targetName: leftTarget, url: leftUrl, ...(leftLabel ? { label: leftLabel } : {}) },
          right: { targetName, url: agyUrl, ...(opts?.label ? { label: opts.label } : {}) },
        })
        setPaneCount(2)
        setActivePane('right')
        saveLeadWorkspace(web.target_name, { leftTarget, leftUrl, leftLabel, showAgy: true })
        setNotice('')
        return
      }

      // 3. Worker under a lead: open worker on Left, keep its owner lead's paired agy synced on Right
      if (isWorker) {
        const owner = model.workerLead(targetName)
        const resolved = opts?.url ?? null
        const peer = owner ? model.agyPeer(owner.target_name) : undefined
        const saved = owner ? workspacesRef.current[owner.target_name] : undefined
        const wantAgy = !isPhone && Boolean(peer) && (opts?.forceAgy ?? saved?.showAgy ?? paneCount === 2)
        setPanes({
          left: { targetName, url: resolved, ...(opts?.label ? { label: opts.label } : {}) },
          right: wantAgy && peer ? { targetName: peer.target_name, url: targetPaneUrl(peer) } : EMPTY,
        })
        setPaneCount(wantAgy && peer ? 2 : 1)
        setActivePane('left')
        if (owner) {
          saveLeadWorkspace(owner.target_name, {
            leftTarget: targetName,
            leftUrl: resolved,
            leftLabel: opts?.label,
            showAgy: wantAgy,
          })
        }
        setNotice('')
        return
      }

      // 4. Lead workspace (OpenCode): swap ENTIRE workspace atomically to this lead + its paired agy,
      //    unless configured in agy_only_leads (default single-pane agy full-width unless preferWeb or forceAgy).
      const leadUrl = opts?.url ?? targetPaneUrl(target)
      const peer = model.agyPeer(targetName)
      if (model.isAgyOnly(targetName) && peer && !opts?.preferWeb && !opts?.forceAgy) {
        const agyUrl = targetPaneUrl(peer)
        setPanes({ left: { targetName: peer.target_name, url: agyUrl }, right: EMPTY })
        setPaneCount(1)
        setActivePane('left')
        saveLeadWorkspace(targetName, { leftTarget: peer.target_name, leftUrl: agyUrl, leftLabel: undefined, showAgy: false })
        setNotice('')
        return
      }
      const saved = workspacesRef.current[targetName]
      const wantAgy = !isPhone && Boolean(peer) && (opts?.forceAgy ?? saved?.showAgy ?? true)
      setPanes({
        left: { targetName, url: leadUrl, ...(opts?.label ? { label: opts.label } : {}) },
        right: wantAgy && peer ? { targetName: peer.target_name, url: targetPaneUrl(peer) } : EMPTY,
      })
      setPaneCount(wantAgy && peer ? 2 : 1)
      setActivePane('left')
      saveLeadWorkspace(targetName, { leftTarget: targetName, leftUrl: leadUrl, leftLabel: undefined, showAgy: wantAgy })
      setNotice(
        !targetName || leadUrl || paneProblem(target, targetName, opts?.label, model.pinCommand)
          ? ''
          : `${opts?.label || targetLabel(targetName)} has no browser route.`,
      )
    },
    [model, open, paneCount, saveLeadWorkspace],
  )

  const closeRight = useCallback(() => {
    setMaximized(null)
    setPaneCount(1)
    setActivePane('left')
    const owner = ownerLeadOf(panes.left.targetName)
    if (owner) saveLeadWorkspace(owner, { showAgy: false })
  }, [ownerLeadOf, panes.left.targetName, saveLeadWorkspace])

  const toggleSplit = useCallback(() => {
    setMaximized(null)
    const owner = ownerLeadOf(panes.left.targetName)
    if (paneCount === 2) {
      setPaneCount(1)
      setActivePane('left')
      if (owner) saveLeadWorkspace(owner, { showAgy: false })
      return
    }
    setPanes((p) => {
      const left = p.left.targetName
      const leftTarget = model.byName.get(left)
      if (leftTarget && isAgy(leftTarget)) {
        const web = model.webPeer(left)
        if (web) {
          return {
            left: { targetName: web.target_name, url: targetPaneUrl(web) },
            right: { targetName: left, url: targetPaneUrl(leftTarget) },
          }
        }
      }
      const leadKey = owner || left
      const peer = model.agyPeer(leadKey)
      const pick = peer || model.cfHarness[0] || model.web.find((t) => t.target_name !== left) || model.agy[0]
      if (!pick) return p
      return { ...p, right: { targetName: pick.target_name, url: targetPaneUrl(pick) } }
    })
    setPaneCount(2)
    if (owner) saveLeadWorkspace(owner, { showAgy: true })
  }, [paneCount, model, ownerLeadOf, panes.left.targetName, saveLeadWorkspace])

  // Seed Left once sessions load, heal moved URLs, and auto-realign any stale cross-lead right pane on boot.
  useEffect(() => {
    if (model.web.length === 0 && !model.defaultTarget) return
    setPanes((cur) => {
      let changed = false
      const next = { ...cur }
      for (const side of ['left', 'right'] as const) {
        const p = next[side]
        if (!p.targetName) {
          if (side === 'left' && !seededRef.current) {
            const pick = model.defaultTarget || model.defaultWeb || model.web[0]
            if (pick) {
              next.left = { targetName: pick.target_name, url: targetPaneUrl(pick) }
              if (!isAgy(pick) && !model.isAgyOnly(pick.target_name)) {
                const peer = model.agyPeer(pick.target_name)
                if (peer && !next.right.targetName) {
                  next.right = { targetName: peer.target_name, url: targetPaneUrl(peer) }
                }
              }
              changed = true
            }
          }
          continue
        }
        if (p.targetName.startsWith('worker:')) {
          const found = model.findWorker(p.targetName)
          const wUrl = found?.worker.session_url || null
          if (wUrl && p.url !== wUrl) {
            next[side] = { ...p, url: wUrl }
            changed = true
          }
          continue
        }
        const exact = model.byName.get(p.targetName)
        const url = targetPaneUrl(exact)
        if (exact && url && p.url !== url) {
          next[side] = { ...p, url }
          changed = true
        } else if (!exact && targetsAvailable && !p.url) {
          next[side] = EMPTY
          changed = true
        }
      }
      seededRef.current = true
      return changed ? next : cur
    })
  }, [model, targetsAvailable])

  const reload = useCallback((side: PaneSide) => setReloadKeys((k) => ({ ...k, [side]: k[side] + 1 })), [])
  const clearNotice = useCallback(() => setNotice(''), [])
  const badge = useCallback(
    (key: string): 'L' | 'R' | null => {
      if (panes.left.targetName === key) return 'L'
      if (paneCount === 2 && panes.right.targetName === key) return 'R'
      return null
    },
    [panes, paneCount],
  )

  return {
    panes,
    paneCount,
    activePane,
    maximized,
    reloadKeys,
    notice,
    open,
    openWorkspace,
    closeRight,
    toggleSplit,
    setActivePane,
    setMaximized,
    reload,
    clearNotice,
    badge,
  }
}
