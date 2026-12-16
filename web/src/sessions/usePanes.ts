import { useCallback, useEffect, useRef, useState } from 'react'
import {
  LEGACY_LAYOUT_KEY,
  LEGACY_PANELS_AUTOSAVE_KEY,
  LEGACY_PANES_KEY,
  SLOTS_KEY,
  emptySlot,
  indexOf,
  migrateLayout,
  panelStorageFor,
  saveLayout,
  sizesFromPanelAutosave,
  sideOf,
  slotAt,
  makeSlot,
  MAX_SLOTS,
  type LayoutChoice,
  type PanePreset,
  type PaneSlot,
  type SlotsLayout,
} from './paneSlots.ts'
import {
  FLASH_MS,
  initialSlotState,
  isVisible,
  previewOpen,
  slots,
  UNDO_MS,
  type OpenedSession,
  type OpenPreview,
  type SlotAction,
  type SlotState,
  type UndoToast,
} from './slotReducer.ts'
import { sessionStore, type SessionStore } from './sessionStore.ts'
import { decideSwaps, emptyHysteresis, rankByAttention, type AttentionCandidate } from './attentionRanking'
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

/** Pad a short slot list to MAX_SLOTS so positions stay stable. */
export function padSlots(slots: PaneSlot[]): PaneSlot[] {
  const out = slots.slice()
  while (out.length < MAX_SLOTS) out.push(emptySlot(out.length))
  return out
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
  /** Per-slot reload counters (same values as `reloadKeys` for slots 0/1). */
  slotReloadKeys: readonly number[]
  notice: string
  /** Every sidebar click / palette open. The reducer's click rules pick the slot. */
  open: (targetName: string, url?: string | null, label?: string) => void
  /**
   * Lead workspace open. Resolves the pair (lead + agy buddy) the way the
   * per-lead workspace always did, then places each surface through the reducer.
   */
  openWorkspace: (
    targetName: string,
    opts?: { side?: PaneSide; isPhone?: boolean; label?: string; url?: string | null; forceAgy?: boolean; preferWeb?: boolean },
  ) => void
  /** Cmd+Shift+N: place a session in a slot. */
  place: (slot: number, targetName: string, url?: string | null, label?: string) => void
  /** Cmd+[ : undo the last replace in a slot (default: the active slot). */
  back: (slot?: number) => void
  /** Cmd+W: close a slot (default: the active slot). */
  close: (slot?: number) => void
  /** Close (empty) one slot by index, for the pane chrome close buttons. */
  closeSlot: (index: number) => void
  /** Closes the right pane / collapses the split (the ⌘\ shortcut and header button). */
  closeRight: () => void
  reloadSlot: (index: number) => void
  /** Open a target in slot `index` directly (explicit picker). Same as `place`. */
  openSlot: (index: number, targetName: string, url?: string | null, label?: string) => void
  setActiveIndex: (index: number) => void
  setMaximizedSlot: (index: number | null) => void
  setActivePane: (side: PaneSide) => void
  setMaximized: (side: PaneSide | null) => void
  reload: (side: PaneSide) => void
  clearNotice: () => void
  badge: (key: string) => 'L' | 'R' | null
  /** The undo toast (slot + old session), or null. Live for 4s. */
  undo: UndoToast | null
  /** The slot whose 400ms ring flash is live, or null. */
  flashSlot: number | null
  /** Dry run for the hover preview: what slot would this session open into? */
  previewOpen: (sessionId: string) => OpenPreview
  /** Session-keyed store: drafts, scroll and stream state survive slot moves. */
  sessions: SessionStore
  /** Ordered slots (v3). left === slots[0], right === slots[1]. */
  layout: SlotsLayout
  slots: readonly PaneSlot[]
  /** Four-slot preset: true while four slots are on screen (ultrawide only). */
  quad: boolean
  preset: PanePreset
  /** Explicit 2x1 | 4x1 | 2x2 segmented layout control. */
  setLayoutChoice: (choice: LayoutChoice) => void
  /** Toggle the split (Cmd+\): collapse to slot 0, or open slot 1. */
  toggleSplit: () => void
  /** Open / close the four-slot layout. Closing keeps slots 2-3 for next time. */
  toggleQuad: () => void
  /** Storage adapter for the PanelGroup: column widths live in the v3 document. */
  panelStorage: { getItem(name: string): string | null; setItem(name: string, value: string): void }
  activeSlot: number
  maximizedSlot: number | null
  /** True when this side is on screen. */
  onScreen: (side: PaneSide) => boolean
  /** True when slot `index` is on screen (any preset). */
  onScreenSlot: (index: number) => boolean
}

type WorkspaceOpts = { side?: PaneSide; isPhone?: boolean; label?: string; url?: string | null; forceAgy?: boolean; preferWeb?: boolean }

/**
 * The whole slot model is one reducer. `state` is the reducer state; every
 * click, drag, shortcut and layout switch below is a `SlotAction` through it.
 */
export function usePanes(
  model: SessionModel,
  targetsAvailable: boolean | null,
  opts?: { isUltra?: boolean; unreadTargets?: ReadonlySet<string> },
): Panes {
  const isUltra = Boolean(opts?.isUltra)
  const unreadTargets = opts?.unreadTargets
  const [state, setState] = useState<SlotState>(() =>
    initialSlotState(migrateLayout((k) => window.localStorage.getItem(k)).layout),
  )
  const dispatch = useCallback((action: SlotAction) => setState((cur) => slots(cur, action)), [])
  const { layout } = state
  // True when nothing was saved for this origin before this load: only then may defaults be seeded.
  const [freshStart] = useState(() => {
    try {
      return window.localStorage.getItem(SLOTS_KEY) == null
    } catch {
      return false
    }
  })
  const [workspaces, setWorkspaces] = useState<Record<string, LeadWorkspace>>(() =>
    load(WORKSPACES_KEY, {}, cleanWorkspaces),
  )
  const [notice, setNotice] = useState('')
  const hysteresisRef = useRef(emptyHysteresis())
  const seededRef = useRef(false)
  const quadSeededRef = useRef(false)
  const workspacesRef = useRef(workspaces)
  workspacesRef.current = workspaces
  const stateRef = useRef(state)
  stateRef.current = state

  // Layout persisted per device in localStorage (active/back/undo are session state, not persisted).
  useEffect(() => {
    try {
      saveLayout((k, v) => window.localStorage.setItem(k, v), state.layout)
      // Legacy keys are consumed into v3 on first load; drop them so they never resurrect.
      // The PanelGroup now reads/writes widths through `panelStorage` (v3 only).
      for (const k of [LEGACY_PANES_KEY, LEGACY_LAYOUT_KEY, LEGACY_PANELS_AUTOSAVE_KEY]) {
        if (window.localStorage.getItem(k) != null) window.localStorage.removeItem(k)
      }
    } catch {
      /* storage full or blocked */
    }
  }, [state.layout])

  // Timers: the ring flash lasts 400ms, the undo toast 4s. Both are reducer actions.
  useEffect(() => {
    if (!state.flash) return
    const t = window.setTimeout(() => dispatch({ type: 'tick-flash', now: Date.now() }), FLASH_MS)
    return () => window.clearTimeout(t)
  }, [state.flash, dispatch])
  useEffect(() => {
    if (!state.undo) return
    const t = window.setTimeout(() => dispatch({ type: 'dismiss-undo' }), UNDO_MS)
    return () => window.clearTimeout(t)
  }, [state.undo, dispatch])

  useEffect(() => {
    try {
      window.localStorage.setItem(WORKSPACES_KEY, JSON.stringify(workspaces))
    } catch {
      /* storage full or blocked */
    }
  }, [workspaces])

  // ---- Derived aliases --------------------------------------------------------
  const paneCount: 1 | 2 = layout.visible === 1 ? 1 : 2
  const activePane: PaneSide = sideOf(state.active)
  const maximized: PaneSide | null = state.maximized == null ? null : sideOf(state.maximized)
  const toState = (slot: PaneSlot): PaneState => ({
    targetName: slot.targetName,
    url: slot.url,
    ...(slot.label ? { label: slot.label } : {}),
  })
  const panes: Record<PaneSide, PaneState> = {
    left: toState(slotAt(layout, 'left')),
    right: toState(slotAt(layout, 'right')),
  }
  const setActivePane = useCallback((side: PaneSide) => dispatch({ type: 'focus', slot: indexOf(side) }), [dispatch])
  const setMaximized = useCallback(
    (side: PaneSide | null) => dispatch({ type: 'maximize', slot: side ? indexOf(side) : null }),
    [dispatch],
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

  /** Resolve a session through the model. */
  const resolveSession = useCallback(
    (targetName: string, url?: string | null, label?: string): OpenedSession => ({
      sessionId: targetName,
      url: url ?? targetPaneUrl(model.byName.get(targetName)),
      ...(label ? { label } : {}),
    }),
    [model],
  )

  /** Every sidebar click / palette open. The reducer's click rules pick the slot. */
  const open = useCallback(
    (targetName: string, url?: string | null, label?: string) => {
      const target = model.byName.get(targetName)
      const session = resolveSession(targetName, url, label)
      dispatch({ type: 'maximize', slot: null })
      dispatch({ type: 'open', session, now: Date.now() })
      setNotice(
        !targetName || session.url || paneProblem(target, targetName, label, model.pinCommand)
          ? ''
          : `${label || targetLabel(targetName)} has no browser route.`,
      )
    },
    [model, dispatch, resolveSession],
  )

  /** Cmd+Shift+N / explicit picker / drag-drop: place a session in a slot. */
  const place = useCallback(
    (slot: number, targetName: string, url?: string | null, label?: string) => {
      dispatch({ type: 'maximize', slot: null })
      dispatch({ type: 'place', slot, session: resolveSession(targetName, url, label), now: Date.now() })
    },
    [dispatch, resolveSession],
  )

  const openWorkspace = useCallback(
    (targetName: string, opts?: WorkspaceOpts) => {
      const side = opts?.side ?? 'left'
      const isPhone = Boolean(opts?.isPhone)
      // Explicit Shift+click is a placement: the user named the slot, so it goes to slot 1.
      if (side === 'right' && !isPhone) {
        place(1, targetName, opts?.url, opts?.label)
        return
      }

      const target = model.byName.get(targetName)
      const isWorker = targetName.startsWith('worker:')
      dispatch({ type: 'maximize', slot: null })

      /**
       * Place a resolved workspace pair through the reducer: the lead surface in
       * slot 0, its agy buddy in slot 1 (or slot 1 emptied for a single-pane
       * workspace). Each slot is a plain replace with its own back entry, so
       * Cmd+[ on either slot restores what the workspace replaced.
       */
      const placePair = (left: OpenedSession, right: OpenedSession | null, visible: 1 | 2) => {
        const now = Date.now()
        dispatch({ type: 'place', slot: 0, session: left, now })
        if (right) dispatch({ type: 'place', slot: 1, session: right, now: now + 1 })
        else if (stateRef.current.layout.slots[1].targetName) dispatch({ type: 'close', slot: 1 })
        // A pair is a two-slot layout unless the current one already shows four; then leave it.
        const cur = stateRef.current.layout.visible
        if (cur === 4) return
        if (visible === 2 && cur === 1) dispatch({ type: 'layout', choice: '2x1' })
        else if (visible === 1 && cur === 2) dispatch({ type: 'close', slot: 1 })
      }
      const session = (name: string, url: string | null, label?: string): OpenedSession => ({ sessionId: name, url, ...(label ? { label } : {}) })

      // 1. Standalone ad-hoc Neon sub-task (not paired with any lead): clean full-width workspace
      if (target && isAgy(target) && !model.webPeer(targetName)) {
        const resolved = opts?.url ?? targetPaneUrl(target)
        placePair(session(targetName, resolved, opts?.label), null, 1)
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
        placePair(session(targetName, resolved, opts?.label || target.session_title || undefined), null, 1)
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
          placePair(session(targetName, agyUrl, opts?.label), null, 1)
          setNotice('')
          return
        }
        const saved = workspacesRef.current[web.target_name]
        const leftTarget = saved?.leftTarget?.startsWith('worker:') ? saved.leftTarget : web.target_name
        const leftUrl = leftTarget === web.target_name ? targetPaneUrl(web) : (saved?.leftUrl ?? targetPaneUrl(web))
        const leftLabel = leftTarget === web.target_name ? undefined : saved?.leftLabel
        placePair(session(leftTarget, leftUrl, leftLabel), session(targetName, agyUrl, opts?.label), 2)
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
        placePair(session(targetName, resolved, opts?.label), wantAgy && peer ? session(peer.target_name, targetPaneUrl(peer)) : null, wantAgy ? 2 : 1)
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
        placePair(session(peer.target_name, agyUrl), null, 1)
        saveLeadWorkspace(targetName, { leftTarget: peer.target_name, leftUrl: agyUrl, leftLabel: undefined, showAgy: false })
        setNotice('')
        return
      }
      const saved = workspacesRef.current[targetName]
      const wantAgy = !isPhone && Boolean(peer) && (opts?.forceAgy ?? saved?.showAgy ?? true)
      placePair(session(targetName, leadUrl, opts?.label), wantAgy && peer ? session(peer.target_name, targetPaneUrl(peer)) : null, wantAgy ? 2 : 1)
      saveLeadWorkspace(targetName, { leftTarget: targetName, leftUrl: leadUrl, leftLabel: undefined, showAgy: wantAgy })
      setNotice(
        !targetName || leadUrl || paneProblem(target, targetName, opts?.label, model.pinCommand)
          ? ''
          : `${opts?.label || targetLabel(targetName)} has no browser route.`,
      )
    },
    [model, open, paneCount, saveLeadWorkspace, dispatch],
  )

  const back = useCallback((slot?: number) => dispatch({ type: 'back', slot, now: Date.now() }), [dispatch])
  const close = useCallback(
    (slot?: number) => dispatch(slot == null ? { type: 'close' } : { type: 'close', slot }),
    [dispatch],
  )
  /** Pane chrome close: empty the slot, and leave the quad when too little remains to fill it. */
  const closeSlot = useCallback(
    (index: number) => {
      dispatch({ type: 'close', slot: index })
      const remaining = stateRef.current.layout.slots.filter((s) => s.targetName).length - 1
      if (stateRef.current.layout.visible === 4 && remaining < 2) dispatch({ type: 'layout', choice: '2x1' })
    },
    [dispatch],
  )
  /** The split toggle (Cmd+\) and the header close button: collapse to slot 0, or open the split. */
  const toggleSplit = useCallback(() => {
    dispatch({ type: 'maximize', slot: null })
    const cur = stateRef.current.layout
    if (cur.visible === 4 || cur.visible === 2) {
      dispatch({ type: 'layout', choice: '2x1' })
      return
    }
    // Single: open the split with the buddy surface in slot 1 through the reducer.
    const pick = splitPickSession(cur, model, ownerLeadOf(cur.slots[0].targetName))
    if (pick) dispatch({ type: 'place', slot: 1, session: pick, now: Date.now() })
    dispatch({ type: 'layout', choice: '2x1' })
  }, [dispatch, model, ownerLeadOf])

  // ---- Four-slot preset + attention ranking (ultrawide) ------------------------
  /** Configured leads that own an agy session, most active first. No hard-coded names: the list comes from config + sessions. */
  // `unreadTargets` is read through a ref (its identity changes every render); `unreadVersion`
  // bumps only when its contents change, so effects depending on it stay stable.
  const unreadVersionRef = useRef({ set: unreadTargets, version: 0 })
  if (unreadVersionRef.current.set !== unreadTargets) {
    const prev = unreadVersionRef.current
    const same = prev.set && unreadTargets && prev.set.size === unreadTargets.size && [...unreadTargets].every((k) => prev.set?.has(k))
    unreadVersionRef.current = { set: unreadTargets, version: same ? prev.version : prev.version + 1 }
  }
  const unreadVersion = unreadVersionRef.current.version
  const unreadRef = unreadVersionRef.current
  const defaultQuadSlots = useCallback((): OpenedSession[] => {
    const candidates = rankByAttention(attentionCandidates(model, unreadRef.set), Date.now())
    const seen = new Set<string>()
    const out: OpenedSession[] = []
    for (const c of candidates) {
      const t = model.byName.get(c.targetName)
      if (!t || !isAgy(t) || seen.has(t.target_name)) continue
      seen.add(t.target_name)
      out.push(resolveSession(t.target_name, targetPaneUrl(t)))
    }
    return out
  }, [model, unreadVersion, resolveSession])

  const toggleQuad = useCallback(() => {
    dispatch({ type: 'maximize', slot: null })
    if (stateRef.current.layout.visible === 4) dispatch({ type: 'layout', choice: '2x1' })
    else dispatch({ type: 'layout', choice: '4x1', fill: defaultQuadSlots() })
  }, [defaultQuadSlots, dispatch])

  const setLayoutChoice = useCallback(
    (choice: LayoutChoice) => dispatch({ type: 'layout', choice, fill: defaultQuadSlots() }),
    [defaultQuadSlots, dispatch],
  )

  const openSlot = useCallback(
    (index: number, targetName: string, url?: string | null, label?: string) => place(index, targetName, url, label),
    [place],
  )
  const setActiveIndex = useCallback((slot: number) => dispatch({ type: 'focus', slot }), [dispatch])
  const setMaximizedSlot = useCallback((slot: number | null) => dispatch({ type: 'maximize', slot }), [dispatch])

  // Fresh start at ultrawide: put the four most urgent configured agy sessions side by side.
  useEffect(() => {
    if (!isUltra || quadSeededRef.current) return
    if (model.web.length === 0 && !model.defaultTarget) return
    if (model.agy.length === 0) return
    quadSeededRef.current = true
    // A saved layout is the user's: only a never-touched layout is seeded.
    if (!freshStart || stateRef.current.layout.visible === 4) return
    dispatch({ type: 'layout', choice: '4x1', fill: defaultQuadSlots() })
  }, [isUltra, model, defaultQuadSlots, freshStart, dispatch])

  // Auto ranking: rotate the watch slots 2..3 toward the most urgent sessions. The active
  // slot is never swapped. Every swap is a reducer action, so the invariants hold.
  useEffect(() => {
    if (layout.visible !== 4) return
    const candidates = attentionCandidates(model, unreadRef.set)
    const free = [2, 3].filter((i) => i !== state.active)
    const decision = decideSwaps({
      slots: free.map((i) => ({ index: i, current: layout.slots[i]?.targetName || '', pinned: false, locked: false })),
      candidates,
      state: hysteresisRef.current,
      now: Date.now(),
    })
    hysteresisRef.current = decision.state
    for (const sw of decision.swaps) {
      const t = model.byName.get(sw.targetName)
      if (t) dispatch({ type: 'auto-swap', slot: sw.index, session: resolveSession(t.target_name, targetPaneUrl(t)) })
    }
  }, [layout, model, unreadVersion, state.active, dispatch, resolveSession])

  // Seed Left once sessions load, heal moved URLs, and drop any session that vanished.
  useEffect(() => {
    if (model.web.length === 0 && !model.defaultTarget) return
    // The rule runs inside the reducer against the layout at reduce time (never a stale ref):
    // the ultrawide seed above may have just filled slots 2..3 in this same effect pass.
    const rule = (cur: SlotsLayout): PaneSlot[] => {
      const next = cur.slots.map((p) => ({ ...p }))
      let changed = false
      for (let i = 0; i < next.length; i += 1) {
        const p = cur.slots[i]
        if (!p.targetName) {
          if (i === 0 && !seededRef.current) {
            const pick = model.defaultTarget || model.defaultWeb || model.web[0]
            if (pick) {
              next[0] = makeSlot(pick.target_name, targetPaneUrl(pick))
              // The paired agy buddy joins slot 1 only when a split is already on screen.
              if (!isAgy(pick) && !model.isAgyOnly(pick.target_name) && cur.visible >= 2) {
                const peer = model.agyPeer(pick.target_name)
                if (peer && !next[1]?.targetName) next[1] = makeSlot(peer.target_name, targetPaneUrl(peer))
              }
              changed = true
            }
          }
          continue
        }
        if (p.targetName.startsWith('worker:')) {
          const wUrl = model.findWorker(p.targetName)?.worker.session_url || null
          if (wUrl && p.url !== wUrl) {
            next[i] = { ...p, url: wUrl }
            changed = true
          }
          continue
        }
        const exact = model.byName.get(p.targetName)
        const url = targetPaneUrl(exact)
        if (exact && url && p.url !== url) {
          next[i] = { ...p, url }
          changed = true
        } else if (!exact && targetsAvailable && !p.url) {
          next[i] = emptySlot(i)
          changed = true
        }
      }
      seededRef.current = true
    return changed ? next : cur.slots
    }
    dispatch({ type: 'heal', rule })
  }, [model, targetsAvailable, dispatch])

  const reload = useCallback((side: PaneSide) => dispatch({ type: 'reload', slot: indexOf(side) }), [dispatch])
  // Stable identities: consumers memoise on these, so a fresh closure per render would loop.
  const onScreenSlot = useCallback((index: number) => isVisible(state, index), [state])
  const onScreen = useCallback((side: PaneSide) => onScreenSlot(indexOf(side)), [onScreenSlot])
  const reloadSlot = useCallback((slot: number) => dispatch({ type: 'reload', slot }), [dispatch])
  const clearNotice = useCallback(() => setNotice(''), [])
  const badge = useCallback(
    (key: string): 'L' | 'R' | null => {
      if (layout.slots[0].targetName === key) return 'L'
      if (layout.visible !== 1 && layout.slots[1]?.targetName === key) return 'R'
      return null
    },
    [layout],
  )

  // react-resizable-panels persists `{ [panelKey]: { expandToSizes, layout } }`.
  // Route that document through the slots model so widths are part of v3 and
  // migrate with it; the library's own localStorage key is never written.
  const panelStorage = useRef(
    panelStorageFor(
      () => stateRef.current.layout.panels,
      (doc) => {
        const sizes = sizesFromPanelAutosave(doc)
        dispatch({ type: 'panels', panels: doc, sizes })
      },
    ),
  ).current

  const closeRight = useCallback(() => {
    dispatch({ type: 'maximize', slot: null })
    const cur = stateRef.current.layout
    if (cur.visible === 4) dispatch({ type: 'layout', choice: '2x1' })
    else dispatch({ type: 'close', slot: 1 })
    const owner = ownerLeadOf(cur.slots[0].targetName)
    if (owner) saveLeadWorkspace(owner, { showAgy: false })
  }, [dispatch, ownerLeadOf, saveLeadWorkspace])

  const preview = useCallback((sessionId: string) => previewOpen(stateRef.current, sessionId), [])

  return {
    layout,
    slots: layout.slots,
    quad: layout.visible === 4,
    preset: layout.preset ?? 'row',
    toggleQuad,
    setLayoutChoice,
    sessions: sessionStore,
    panelStorage,
    panes,
    paneCount,
    activePane,
    maximized,
    reloadKeys: { left: state.reloads[0], right: state.reloads[1] },
    slotReloadKeys: state.reloads,
    activeSlot: state.active,
    maximizedSlot: state.maximized,
    onScreen,
    onScreenSlot,
    notice,
    open,
    openWorkspace,
    place,
    back,
    close,
    closeRight,
    closeSlot,
    reloadSlot,
    toggleSplit,
    setActivePane,
    setActiveIndex,
    setMaximized,
    setMaximizedSlot,
    openSlot,
    reload,
    clearNotice,
    badge,
    undo: state.undo,
    flashSlot: state.flash?.slot ?? null,
    previewOpen: preview,
  }
}

/** Pick what slot 1 should hold when the user hits split, given slot 0. Mirrors the old toggleSplit pick order. */
function splitPickSession(layout: SlotsLayout, model: SessionModel, ownerLead: string | null): OpenedSession | null {
  const left = layout.slots[0].targetName
  const urlOf = (name: string): string | null => targetPaneUrl(model.byName.get(name))
  const mk = (name: string): OpenedSession | null => (name ? { sessionId: name, url: urlOf(name) } : null)
  const webPeer = left && isAgy(model.byName.get(left)) ? model.webPeer(left)?.target_name : undefined
  const pick =
    webPeer ||
    model.agyPeer(ownerLead || left)?.target_name ||
    model.cfHarness[0]?.target_name ||
    model.web.find((t) => t.target_name !== left)?.target_name ||
    model.agy[0]?.target_name
  return pick ? mk(pick) : null
}

/** Build attention candidates from the session model: one per target, carrying its workers' most urgent signal. */
function attentionCandidates(model: SessionModel, unreadTargets?: ReadonlySet<string>): AttentionCandidate[] {
  const out: AttentionCandidate[] = []
  for (const t of model.all) {
    const workers = t.workers ?? []
    const workerNeeds = workers.find((w) => w.needs_attention)?.needs_attention
    const workerUpdated = workers.reduce<string | undefined>((acc, w) => {
      if (!w.updated_at) return acc
      return !acc || w.updated_at > acc ? w.updated_at : acc
    }, undefined)
    out.push({
      targetName: t.target_name,
      state: t.state,
      updatedAt: workerUpdated && (!t.updated_at || workerUpdated > t.updated_at) ? workerUpdated : t.updated_at,
      needsAttention: t.needs_attention || workerNeeds || undefined,
      unread: Boolean(unreadTargets?.has(t.target_name)),
    })
  }
  return out
}
