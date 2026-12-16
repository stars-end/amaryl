import { useCallback, useEffect, useRef, useState } from 'react'
import {
  SIDES,
  LEGACY_LAYOUT_KEY,
  LEGACY_PANELS_AUTOSAVE_KEY,
  LEGACY_PANES_KEY,
  emptySlot,
  indexOf,
  migrateLayout,
  panelStorageFor,
  saveLayout,
  sizesFromPanelAutosave,
  sideOf,
  slotAt,
  slotKind,
  closeRightSlot,
  splitPick,
  toggleMaximizedSlot,
  slotIndexVisible,
  makeSlot,
  withSlot,
  type PaneSlot,
  type SlotsLayout,
} from './paneSlots.ts'
import {
  isAgy,
  isCfHarness,
  paneProblem,
  targetLabel,
  targetPaneUrl,
  type PaneSide,
  type PaneState,
  type SessionModel,
} from './model'

const WORKSPACES_KEY = 'amaryl.workspaces.v1'

/** Carry the user's column widths across a full slot replacement. */
function keepWidths(cur: SlotsLayout): Pick<SlotsLayout, 'sizes' | 'panels'> {
  return { ...(cur.sizes ? { sizes: cur.sizes } : {}), ...(cur.panels ? { panels: cur.panels } : {}) }
}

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
  /** Toggle maximize for a side; restores the split when that side is already maximized. */
  toggleMaximized: (side: PaneSide) => void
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
  /** Ordered slots (v3). left === slots[0], right === slots[1] below 2200px and on phone. */
  layout: SlotsLayout
  slots: readonly PaneSlot[]
  /** Storage adapter for the PanelGroup: column widths live in the v3 document. */
  panelStorage: { getItem(name: string): string | null; setItem(name: string, value: string): void }
  activeSlot: number
  maximizedSlot: number | null
  /** True when this side is on screen. */
  onScreen: (side: PaneSide) => boolean
}

export function usePanes(model: SessionModel, targetsAvailable: boolean | null): Panes {
  // ---- Slots model (v3) -------------------------------------------------------
  // `layout` is the single source of truth: an ordered list of slots plus how
  // many are visible. `left`/`right` are aliases of slot 0 / slot 1 below.
  const [layout, setLayout] = useState<SlotsLayout>(() => migrateLayout((k) => window.localStorage.getItem(k)).layout)
  const [workspaces, setWorkspaces] = useState<Record<string, LeadWorkspace>>(() =>
    load(WORKSPACES_KEY, {}, cleanWorkspaces),
  )
  const [activeIndex, setActiveIndex] = useState(0)
  const [maximizedIndex, setMaximizedIndex] = useState<number | null>(null)
  const [reloadKeys, setReloadKeys] = useState<number[]>(SIDES.map(() => 0))
  const [notice, setNotice] = useState('')
  const seededRef = useRef(false)
  const workspacesRef = useRef(workspaces)
  workspacesRef.current = workspaces
  const layoutRef = useRef(layout)
  layoutRef.current = layout

  useEffect(() => {
    try {
      saveLayout((k, v) => window.localStorage.setItem(k, v), layout)
      // Legacy keys are consumed into v3 on first load; drop them so they never resurrect.
      // The PanelGroup now reads/writes widths through `panelStorage` (v3 only).
      for (const k of [LEGACY_PANES_KEY, LEGACY_LAYOUT_KEY, LEGACY_PANELS_AUTOSAVE_KEY]) {
        if (window.localStorage.getItem(k) != null) window.localStorage.removeItem(k)
      }
    } catch {
      /* storage full or blocked */
    }
  }, [layout])

  useEffect(() => {
    try {
      window.localStorage.setItem(WORKSPACES_KEY, JSON.stringify(workspaces))
    } catch {
      /* storage full or blocked */
    }
  }, [workspaces])

  // ---- Derived aliases --------------------------------------------------------
  const paneCount: 1 | 2 = layout.visible
  const activePane: PaneSide = sideOf(activeIndex)
  const maximized: PaneSide | null = maximizedIndex == null ? null : sideOf(maximizedIndex)
  const toState = (slot: PaneSlot): PaneState => ({
    targetName: slot.targetName,
    url: slot.url,
    ...(slot.label ? { label: slot.label } : {}),
  })
  const panes: Record<PaneSide, PaneState> = {
    left: toState(slotAt(layout, 'left')),
    right: toState(slotAt(layout, 'right')),
  }
  const setActivePane = useCallback((side: PaneSide) => setActiveIndex(indexOf(side)), [])
  const setMaximized = useCallback((side: PaneSide | null) => setMaximizedIndex(side ? indexOf(side) : null), [])
  const toggleMaximized = useCallback(
    (side: PaneSide) => setMaximizedIndex((cur) => toggleMaximizedSlot(cur, indexOf(side))),
    [],
  )

  const setSlot = useCallback((side: PaneSide, slot: PaneSlot) => setLayout((cur) => withSlot(cur, side, slot)), [])
  const make = makeSlot
  /** Replace the whole slot list but keep the user's column widths (sizes/panels). */
  const replaceSlots = useCallback((slots: PaneSlot[], visible: 1 | 2) => {
    setLayout((cur) => ({ ...keepWidths(cur), version: 3, slots, visible }))
  }, [])
  const setVisible = useCallback((n: 1 | 2) => setLayout((cur) => (cur.visible === n ? cur : { ...cur, visible: n })), [])
  /** Reset to a single slot 0 and clear the rest, as the old `setPanes({left, right: EMPTY})` did. */
  const resetTo = useCallback(
    (side: PaneSide, slot: PaneSlot, visible: 1 | 2) =>
      replaceSlots([side === 'left' ? slot : emptySlot(0), side === 'right' ? slot : emptySlot(1)], visible),
    [replaceSlots],
  )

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
      setMaximizedIndex(null)
      setLayout((cur) => {
        const slot: PaneSlot = { kind: slotKind(targetName, resolved), targetName, url: resolved, ...(label ? { label } : {}) }
        const next = withSlot(cur, side, slot)
        const owner = ownerLeadOf(next.slots[0].targetName)
        if (owner) {
          const peer = model.agyPeer(owner)
          const rightIsPeer = Boolean(peer && next.slots[1]?.targetName === peer.target_name)
          saveLeadWorkspace(owner, {
            leftTarget: next.slots[0].targetName,
            leftUrl: next.slots[0].url,
            leftLabel: next.slots[0].label,
            ...(side === 'right' ? { showAgy: rightIsPeer } : {}),
          })
        }
        return next
      })
      setActivePane(side)
      if (side === 'right') setVisible(2)
      setNotice(
        !targetName || resolved || paneProblem(target, targetName, label, model.pinCommand)
          ? ''
          : `${label || targetLabel(targetName)} has no browser route.`,
      )
    },
    [model, ownerLeadOf, saveLeadWorkspace, setActivePane, setVisible],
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
      setMaximizedIndex(null)

      // 1. Standalone ad-hoc Neon sub-task (not paired with any lead): clean full-width workspace
      if (target && isAgy(target) && !model.webPeer(targetName)) {
        const resolved = opts?.url ?? targetPaneUrl(target)
        resetTo('left', make(targetName, resolved, opts?.label), 1)
        setNotice(
          !resolved && !paneProblem(target, targetName, opts?.label, model.pinCommand)
            ? `${opts?.label || targetLabel(targetName)} has no browser route.`
            : ''
        )
        return
      }

      // 1b. Cloudflare Native read-only companion: open in Left pane (Shift+click opens on Right for side-by-side comparison)
      if (target && isCfHarness(target)) {
        const resolved = opts?.url ?? targetPaneUrl(target)
        setSlot('left', make(targetName, resolved, opts?.label || target.session_title || undefined))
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
          resetTo('left', make(targetName, agyUrl, opts?.label), 1)
          setNotice('')
          return
        }
        const saved = workspacesRef.current[web.target_name]
        const leftTarget = saved?.leftTarget?.startsWith('worker:') ? saved.leftTarget : web.target_name
        const leftUrl = leftTarget === web.target_name ? targetPaneUrl(web) : (saved?.leftUrl ?? targetPaneUrl(web))
        const leftLabel = leftTarget === web.target_name ? undefined : saved?.leftLabel
        replaceSlots([make(leftTarget, leftUrl, leftLabel), make(targetName, agyUrl, opts?.label)], 2)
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
        const right = wantAgy && peer ? make(peer.target_name, targetPaneUrl(peer)) : emptySlot(1)
        replaceSlots([make(targetName, resolved, opts?.label), right], wantAgy && peer ? 2 : 1)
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
        resetTo('left', make(peer.target_name, agyUrl), 1)
        saveLeadWorkspace(targetName, { leftTarget: peer.target_name, leftUrl: agyUrl, leftLabel: undefined, showAgy: false })
        setNotice('')
        return
      }
      const saved = workspacesRef.current[targetName]
      const wantAgy = !isPhone && Boolean(peer) && (opts?.forceAgy ?? saved?.showAgy ?? true)
      replaceSlots(
        [make(targetName, leadUrl, opts?.label), wantAgy && peer ? make(peer.target_name, targetPaneUrl(peer)) : emptySlot(1)],
        wantAgy && peer ? 2 : 1,
      )
      saveLeadWorkspace(targetName, { leftTarget: targetName, leftUrl: leadUrl, leftLabel: undefined, showAgy: wantAgy })
      setNotice(
        !targetName || leadUrl || paneProblem(target, targetName, opts?.label, model.pinCommand)
          ? ''
          : `${opts?.label || targetLabel(targetName)} has no browser route.`,
      )
    },
    [model, open, paneCount, resetTo, replaceSlots, saveLeadWorkspace, setSlot, make],
  )

  const closeRight = useCallback(() => {
    setMaximizedIndex(null)
    setLayout((cur) => closeRightSlot(cur))
    setActiveIndex(0)
    const owner = ownerLeadOf(layout.slots[0].targetName)
    if (owner) saveLeadWorkspace(owner, { showAgy: false })
  }, [layout, ownerLeadOf, saveLeadWorkspace])

  const toggleSplit = useCallback(() => {
    setMaximizedIndex(null)
    const owner = ownerLeadOf(layout.slots[0].targetName)
    if (paneCount === 2) {
      setVisible(1)
      setActiveIndex(0)
      if (owner) saveLeadWorkspace(owner, { showAgy: false })
      return
    }
    const picked = splitPick({
      slot0: layout.slots[0],
      webPeer: (name) => model.webPeer(name),
      agyPeer: (lead) => model.agyPeer(lead),
      ownerLead: owner,
      cfHarness: model.cfHarness,
      web: model.web,
      agy: model.agy,
      urlOf: (name) => targetPaneUrl(model.byName.get(name)),
      isAgy: (name) => isAgy(model.byName.get(name)),
    })
    if (!picked) return
    replaceSlots([...picked.slots], 2)
    if (owner) saveLeadWorkspace(owner, { showAgy: true })
  }, [paneCount, model, ownerLeadOf, layout, saveLeadWorkspace, setVisible, replaceSlots])

  // Seed Left once sessions load, heal moved URLs, and auto-realign any stale cross-lead right pane on boot.
  useEffect(() => {
    if (model.web.length === 0 && !model.defaultTarget) return
    setLayout((cur) => {
      let changed = false
      const next = { ...cur, slots: cur.slots.map((s) => ({ ...s })) }
      for (let i = 0; i < next.slots.length; i += 1) {
        const p = next.slots[i]
        if (!p.targetName) {
          if (i === 0 && !seededRef.current) {
            const pick = model.defaultTarget || model.defaultWeb || model.web[0]
            if (pick) {
              next.slots[0] = { kind: slotKind(pick.target_name, targetPaneUrl(pick)), targetName: pick.target_name, url: targetPaneUrl(pick) }
              if (!isAgy(pick) && !model.isAgyOnly(pick.target_name)) {
                const peer = model.agyPeer(pick.target_name)
                if (peer && !next.slots[1]?.targetName) {
                  next.slots[1] = { kind: 'agy', targetName: peer.target_name, url: targetPaneUrl(peer) }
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
            next.slots[i] = { ...p, url: wUrl }
            changed = true
          }
          continue
        }
        const exact = model.byName.get(p.targetName)
        const url = targetPaneUrl(exact)
        if (exact && url && p.url !== url) {
          next.slots[i] = { ...p, url }
          changed = true
        } else if (!exact && targetsAvailable && !p.url) {
          next.slots[i] = emptySlot(i)
          changed = true
        }
      }
      seededRef.current = true
      return changed ? next : cur
    })
  }, [model, targetsAvailable])

  const reload = useCallback((side: PaneSide) => setReloadKeys((k) => k.map((n, i) => (i === indexOf(side) ? n + 1 : n))), [])
  const clearNotice = useCallback(() => setNotice(''), [])
  const badge = useCallback(
    (key: string): 'L' | 'R' | null => {
      if (layout.slots[0].targetName === key) return 'L'
      if (layout.visible === 2 && layout.slots[1]?.targetName === key) return 'R'
      return null
    },
    [layout],
  )

  // react-resizable-panels persists `{ [panelKey]: { expandToSizes, layout } }`.
  // Route that document through the slots model so widths are part of v3 and
  // migrate with it; the library's own localStorage key is never written.
  const panelStorage = useRef(
    panelStorageFor(
      () => layoutRef.current.panels,
      (doc) => {
        const sizes = sizesFromPanelAutosave(doc)
        setLayout((cur) => ({ ...cur, panels: doc, ...(sizes ? { sizes } : {}) }))
      },
    ),
  ).current

  return {
    layout,
    slots: layout.slots,
    panelStorage,
    panes,
    paneCount,
    activePane,
    maximized,
    reloadKeys: { left: reloadKeys[0], right: reloadKeys[1] },
    activeSlot: activeIndex,
    maximizedSlot: maximizedIndex,
    onScreen: (side: PaneSide) => slotIndexVisible(layout, indexOf(side), maximizedIndex),
    toggleMaximized,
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
