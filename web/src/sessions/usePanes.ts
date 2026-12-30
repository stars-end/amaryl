import { useCallback, useEffect, useRef, useState } from 'react'
import { useMediaQuery } from '../hooks/useMediaQuery'
import {
  applyDefaultColumnThemes,
  distinctColumnThemesActive,
  emptySlot,
  indexOf,
  isModelUrl,
  migrateLayout,
  panelStorageFor,
  phoneLayout,
  sizesFromPanelAutosave,
  sideOf,
  slotAt,
  makeSlot,
  MAX_SLOTS,
  SLOTS_KEY,
  type LayoutChoice,
  type PanePreset,
  type PaneSlot,
  type SlotsLayout,
} from './paneSlots.ts'
import {
  decideTier,
  defaultProfile,
  DEFAULT_WORKSPACE_ID,
  migrateProfiles,
  migrateWorkspaceProfiles,
  normalizeWorkspaceKey,
  persistWorkspaceProfiles,
  PHONE_SHELL_MAX_PX,
  PROFILES_KEY,
  resetProfile,
  serializeProfiles,
  serializeWorkspaceProfiles,
  TIER_SETTLE_MS,
  tierForWidth,
  withProfile,
  WORKSPACE_PROFILES_KEY,
  type LayoutTier,
  type PendingTier,
  type ProfilesDoc,
  type WorkspaceProfilesDoc,
} from './layoutProfiles.ts'
import {
  FLASH_MS,
  initialSlotState,
  isVisible,
  planOpenPeer,
  slots,
  UNDO_MS,
  type OpenedSession,
  type OpenPeerPlan,
  type SlotAction,
  type SlotState,
  type UndoToast,
} from './slotReducer.ts'
import type { SchemeName } from '../lib/schemes.ts'
import { hasExplicitScheme } from '../hooks/appearance.ts'
import { sessionStore, type SessionStore } from './sessionStore.ts'
import { rankByAttention, type AttentionCandidate } from './attentionRanking'
import {
  isAgy,
  paneProblem,
  targetLabel,
  targetPaneUrl,
  type PaneSide,
  type PaneState,
  type SessionModel,
} from './model'

/** Apply the desktop distinct-column preset the first time a workspace boots on this device. */
function withWorkspaceDefaultThemes(profiles: ProfilesDoc): ProfilesDoc {
  if (hasExplicitScheme()) return profiles
  let next = profiles
  for (const desktopTier of ['ultrawide', 'laptop'] as const) {
    const themed = applyDefaultColumnThemes(next.profiles[desktopTier], true)
    if (themed !== next.profiles[desktopTier]) next = withProfile(next, desktopTier, themed)
  }
  return next
}

/** Pad a short slot list to MAX_SLOTS so positions stay stable. */
export function padSlots(slots: PaneSlot[]): PaneSlot[] {
  const out = slots.slice()
  while (out.length < MAX_SLOTS) out.push(emptySlot(out.length))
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
  /**
   * Every sidebar click / palette open. One reducer action: focus when the
   * session is already open, else the first empty visible slot, else the
   * active slot. An already-open session never moves.
   */
  open: (targetName: string, url?: string | null, label?: string) => void
  /**
   * The per-column dropdown: show `session` in slot `index`. A session open in
   * another column trades places with it; an unopened one replaces only this
   * column (Cmd+[ restores).
   */
  switchIn: (index: number, targetName: string, url?: string | null, label?: string) => void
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
  /** Session-keyed store: drafts, scroll and stream state survive slot moves. */
  sessions: SessionStore
  /** Ordered slots (v3). left === slots[0], right === slots[1]. */
  layout: SlotsLayout
  /** The viewport tier whose profile is on screen: ultrawide, laptop or phone. */
  tier: LayoutTier
  /** The workspace whose layout is mounted (execution, strategy, or a configured id). */
  workspace: string
  /** Every tier's saved layout. The active one is `layout`. */
  profiles: ProfilesDoc
  /** Restore one viewport tier to its default layout and persist it; other tiers stay untouched. */
  resetLayout: (tier: LayoutTier) => void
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
  /** Set (or clear) one column's scheme override. */
  setSlotTheme: (slot: number, theme: SchemeName | null) => void
  /** Toggle the one-click distinct theme per column preset across slots 1..4. */
  toggleDistinctColumnThemes: () => void
  /** Clear a default-applied column preset when the user explicitly chooses a global scheme. */
  clearDefaultColumnThemes: () => void
  /** True while the four columns carry four distinct preset themes. */
  distinctThemes: boolean
  /** Storage adapter for the PanelGroup: column widths live in the v3 document. */
  panelStorage: { getItem(name: string): string | null; setItem(name: string, value: string): void }
  activeSlot: number
  maximizedSlot: number | null
  /** True when this side is on screen. */
  onScreen: (side: PaneSide) => boolean
  /** True when slot `index` is on screen (any preset). */
  onScreenSlot: (index: number) => boolean
  /** Dry run for "Open peer" from slot `index`: the slot a peer lands in (never `from`), or a picker. */
  planPeer: (from: number, sessions: readonly OpenedSession[]) => OpenPeerPlan
}

/**
 * The whole slot model is one reducer. `state` is the reducer state; every
 * click, drag, shortcut and layout switch below is a `SlotAction` through it.
 */
export function usePanes(
  model: SessionModel,
  targetsAvailable: boolean | null,
  opts?: { isUltra?: boolean; isWide?: boolean; unreadTargets?: ReadonlySet<string> },
  workspace = DEFAULT_WORKSPACE_ID,
): Panes {
  const workspaceId = normalizeWorkspaceKey(workspace) || DEFAULT_WORKSPACE_ID
  const isUltra = Boolean(opts?.isUltra)
  // Default true preserves the old model for callers (and tests) that omit the width flag.
  const isWide = opts?.isWide ?? true
  const isWideRef = useRef(isWide)
  isWideRef.current = isWide
  const unreadTargets = opts?.unreadTargets
  const read = (k: string): string | null => {
    try {
      return window.localStorage.getItem(k)
    } catch {
      return null
    }
  }
  const bootWidth = (): number => (typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1440)
  // The phone shell is the band below the desktop sidebar's breakpoint, the same edge App.tsx
  // uses to swap the sidebar for the tab bar. It is narrower than the phone *layout* tier
  // (which starts at 1024): the 768-1023 band keeps the desktop shell and its slot layouts.
  const isPhoneShell = useMediaQuery(`(max-width: ${PHONE_SHELL_MAX_PX}px)`)
  // One layout per viewport tier. The old flat key seeds only the tier the window opens in;
  // it is read here once and never written or removed, so an older build can still restore it.
  // Keys older than the flat one (v2/v4) still fold in when it is absent, as they always did.
  const [booted] = useState(() => {
    const flat = read(SLOTS_KEY)
    const legacy = flat == null ? migrateLayout(read) : null
    const migrated = migrateProfiles(flat, read(PROFILES_KEY), bootWidth(), legacy ?? undefined)
    const workspaceBoot = migrateWorkspaceProfiles(
      workspaceId,
      serializeProfiles(migrated),
      read(WORKSPACE_PROFILES_KEY),
      bootWidth(),
      flat,
      legacy ?? undefined,
    )
    // Desktop tiers default to distinct column themes when this device has no explicit
    // global scheme stored. Phone and single-slot layouts never take the preset.
    const profiles = withWorkspaceDefaultThemes(workspaceBoot.profiles)
    return { profiles, workspace: workspaceBoot.workspace, tier: tierForWidth(bootWidth()) }
  })
  const [state, setState] = useState<SlotState>(() => initialSlotState(booted.profiles.profiles[booted.tier]))
  // Every tier's layout. The reducer only ever sees the active one; the others wait here untouched.
  const [profiles, setProfiles] = useState<ProfilesDoc>(booted.profiles)
  const [activeWorkspace, setActiveWorkspace] = useState<string>(booted.workspace)
  const activeWorkspaceRef = useRef(activeWorkspace)
  activeWorkspaceRef.current = activeWorkspace
  const [tier, setTier] = useState<LayoutTier>(booted.tier)
  const tierRef = useRef(tier)
  tierRef.current = tier
  // True while the window is in the phone shell: there is no slot layout there.
  const isPhoneShellRef = useRef(isPhoneShell)
  isPhoneShellRef.current = isPhoneShell
  const dispatch = useCallback((action: SlotAction) => setState((cur) => slots(cur, action)), [])
  const { layout } = state
  // True when nothing was saved for this origin before this load: only then may defaults be seeded.
  const [freshStart] = useState(
    () => read(SLOTS_KEY) == null && read(PROFILES_KEY) == null && read(WORKSPACE_PROFILES_KEY) == null,
  )
  const [notice, setNotice] = useState('')
  const seededRef = useRef(false)
  const quadSeededRef = useRef(false)
  const stateRef = useRef(state)
  stateRef.current = state
  const profilesRef = useRef(profiles)
  profilesRef.current = profiles

  // Only the active tier's profile follows the reducer's layout; the other tiers are carried
  // through as they are. Writing a profile never touches another tier.
  useEffect(() => {
    setProfiles((cur) => withProfile(cur, tierRef.current, state.layout))
  }, [state.layout])
  // Every tier's layout is persisted per device in workspace-scoped storage (active/back/undo
  // are session state, not persisted). The write merges the active workspace into whatever is
  // already stored so two windows (execution + strategy) never clobber each other's layout.
  // The legacy single-workspace key keeps the execution layout for rollback.
  useEffect(() => {
    try {
      persistWorkspaceProfiles(window.localStorage, activeWorkspace, profiles)
      if (activeWorkspace === DEFAULT_WORKSPACE_ID) {
        window.localStorage.setItem(PROFILES_KEY, serializeProfiles(profiles))
      }
    } catch {
      /* storage full or blocked */
    }
  }, [profiles, activeWorkspace])

  // Navigating to another workspace loads that workspace's own layout; the workspace
  // being left saves its final layout first. Focus, navigation and undo stay per window.
  // A workspace booting for the first time is seeded through migrateWorkspaceProfiles:
  // execution inherits the legacy single-workspace layout even when this window opened
  // on another workspace first (so switching never overwrites it with blank defaults).
  useEffect(() => {
    if (workspaceId === activeWorkspaceRef.current) return
    const flat = read(SLOTS_KEY)
    const legacy = flat == null ? migrateLayout(read) : null
    const legacyProfiles = migrateProfiles(flat, read(PROFILES_KEY), bootWidth(), legacy ?? undefined)
    let mergedDoc: WorkspaceProfilesDoc | null = null
    try {
      mergedDoc = persistWorkspaceProfiles(window.localStorage, activeWorkspaceRef.current, profilesRef.current)
    } catch {
      /* storage unavailable: migrate in memory and fall through */
      mergedDoc = null
    }
    let hadEntry = false
    if (mergedDoc) {
      hadEntry = Boolean(mergedDoc.workspaces[workspaceId])
    } else {
      try {
        const raw = read(WORKSPACE_PROFILES_KEY)
        const parsed = raw ? (JSON.parse(raw) as { workspaces?: Record<string, unknown> }) : null
        hadEntry = Boolean(parsed?.workspaces && Object.prototype.hasOwnProperty.call(parsed.workspaces, workspaceId))
      } catch {
        hadEntry = false
      }
    }
    const boot = migrateWorkspaceProfiles(
      workspaceId,
      serializeProfiles(legacyProfiles),
      mergedDoc ? serializeWorkspaceProfiles(mergedDoc) : read(WORKSPACE_PROFILES_KEY),
      bootWidth(),
      flat,
      legacy ?? undefined,
    )
    const nextProfiles = hadEntry ? boot.profiles : withWorkspaceDefaultThemes(boot.profiles)
    activeWorkspaceRef.current = workspaceId
    setActiveWorkspace(workspaceId)
    setProfiles(nextProfiles)
    setState(initialSlotState(nextProfiles.profiles[tierRef.current]))
  }, [workspaceId])

  // ---- Tier switching ------------------------------------------------------------
  // The window's tier changes only when the width crosses a threshold by 40px and then
  // holds for 250ms (no flapping while a resize is dragged across a boundary). On a switch
  // the active profile is swapped whole: slots, layout and column widths come from the tier
  // being entered, and the tier being left keeps whatever it had.
  useEffect(() => {
    let pending: PendingTier | null = null
    let timer: number | null = null
    const clear = () => {
      if (timer != null) {
        window.clearTimeout(timer)
        timer = null
      }
    }
    const apply = (width: number, now: number) => {
      const d = decideTier(tierRef.current, pending, width, now)
      pending = d.pending
      if (d.switched) {
        clear()
        const next = d.tier
        tierRef.current = next
        // The tier being left saves its final layout; the new tier's saved layout becomes live.
        setProfiles((cur) => {
          setState(initialSlotState(cur.profiles[next]))
          return cur
        })
        setTier(next)
      }
    }
    const onResize = () => {
      const now = Date.now()
      apply(window.innerWidth, now)
      // The settle may complete without a further resize event: re-check once the window is still.
      clear()
      timer = window.setTimeout(() => {
        timer = null
        apply(window.innerWidth, Date.now())
      }, TIER_SETTLE_MS + 20)
    }
    window.addEventListener('resize', onResize)
    return () => {
      clear()
      window.removeEventListener('resize', onResize)
    }
  }, [])

  // The phone shell has no slot layouts. Whenever the window is in it, the phone profile is one
  // slot showing the session that was active (phoneLayout); it is written back like any other
  // change, so the laptop and ultrawide profiles keep their own layouts untouched.
  useEffect(() => {
    if (!isPhoneShell) return
    if (tierRef.current !== 'phone') return
    setState((cur) => {
      const next = phoneLayout(cur.layout, cur.active)
      if (next === cur.layout) return cur
      return { ...cur, layout: next, active: 0, maximized: null }
    })
  }, [isPhoneShell, tier])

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

  /** Which lead owns slot 0's session, if any (used by the split toggle to pick its buddy). */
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
    (slotIn: number, targetName: string, url?: string | null, label?: string) => {
      // On the phone the one slot is slot 0: whatever asked for slot N opens there.
      const slot = isPhoneShellRef.current ? 0 : slotIn
      dispatch({ type: 'maximize', slot: null })
      dispatch({ type: 'place', slot, session: resolveSession(targetName, url, label), now: Date.now() })
    },
    [dispatch, resolveSession],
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
    if (!isWideRef.current || isPhoneShellRef.current) return
    dispatch({ type: 'maximize', slot: null })
    if (stateRef.current.layout.visible === 4) dispatch({ type: 'layout', choice: '2x1' })
    else dispatch({ type: 'layout', choice: '4x1', fill: defaultQuadSlots() })
  }, [defaultQuadSlots, dispatch])

  const setLayoutChoice = useCallback(
    (choice: LayoutChoice) => {
      // The phone has no slot layouts: one session is always the whole layout there.
      if (choice !== '1' && isPhoneShellRef.current) return
      if (choice === '4x1' && !isWideRef.current) return
      dispatch({ type: 'layout', choice, fill: defaultQuadSlots() })
    },
    [defaultQuadSlots, dispatch],
  )

  const openSlot = useCallback(
    (index: number, targetName: string, url?: string | null, label?: string) => place(index, targetName, url, label),
    [place],
  )
  const switchIn = useCallback(
    (index: number, targetName: string, url?: string | null, label?: string) => {
      dispatch({ type: 'maximize', slot: null })
      dispatch({ type: 'switch', slot: index, session: resolveSession(targetName, url, label), now: Date.now() })
    },
    [dispatch, resolveSession],
  )
  const setActiveIndex = useCallback((slot: number) => dispatch({ type: 'focus', slot }), [dispatch])
  const setMaximizedSlot = useCallback((slot: number | null) => dispatch({ type: 'maximize', slot }), [dispatch])
  const setSlotTheme = useCallback(
    (slot: number, theme: SchemeName | null) => dispatch({ type: 'theme', slot, theme }),
    [dispatch],
  )
  const toggleDistinctColumnThemes = useCallback(() => dispatch({ type: 'theme-distinct' }), [dispatch])
  const clearDefaultColumnThemes = useCallback(() => dispatch({ type: 'theme-clear-default' }), [dispatch])

  // A desktop layout that becomes multi-column (a fresh tier, or 2x1/4x1/2x2 chosen from one slot)
  // defaults to the distinct preset until the user explicitly picks uniform or per-column themes.
  useEffect(() => {
    if (tier === 'phone' || state.layout.visible <= 1) return
    if (hasExplicitScheme()) return
    dispatch({ type: 'theme-default', eligible: true })
  }, [tier, state.layout, dispatch])

  // Four-across (row) needs at least WIDE_PX (1800px). If the window shrinks below
  // that while 4x1 is on screen, fall back to the next allowed layout (2x1) and
  // save that profile. 2x2 stays allowed, and a transient ultrawide tier (before
  // the settle switches to the laptop profile) is left alone so its saved layout
  // survives the trip to a smaller screen.
  useEffect(() => {
    if (isWide) return
    if (tierRef.current === 'ultrawide') return
    const cur = stateRef.current.layout
    if (cur.visible !== 4 || cur.preset === 'grid') return
    dispatch({ type: 'layout', choice: '2x1' })
  }, [isWide, tier, dispatch])

  // Fresh start at ultrawide: put the four most urgent configured agy sessions side by side.
  useEffect(() => {
    if (!isUltra || quadSeededRef.current) return
    if (model.web.length === 0 && !model.defaultTarget) return
    if (model.agy.length === 0) return
    quadSeededRef.current = true
    // A saved layout is the user's: only a never-touched layout is seeded.
    if (!freshStart || stateRef.current.layout.visible === 4) {
      const { visible, slots: current } = stateRef.current.layout
      // An ultrawide fresh start boots on the tier's own 4x1 default: four wide, nothing open.
      // That is untouched too, but "choose 4x1" is a no-op on a four-wide layout (it keeps the
      // panes), so the four most urgent sessions are put into the empty slots directly.
      if (freshStart && visible === 4 && current.every((s) => !s.targetName)) {
        dispatch({ type: 'layout', choice: 'fill-empty', fill: defaultQuadSlots() })
      }
      return
    }
    dispatch({ type: 'layout', choice: '4x1', fill: defaultQuadSlots() })
  }, [isUltra, model, defaultQuadSlots, freshStart, dispatch])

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
              next[0] = makeSlot(pick.target_name, targetPaneUrl(pick), undefined, p.theme)
              // The paired agy buddy joins slot 1 only when a split is already on screen.
              if (!isAgy(pick) && cur.visible >= 2) {
                const peer = model.agyPeer(pick.target_name)
                if (peer && !next[1]?.targetName) next[1] = makeSlot(peer.target_name, targetPaneUrl(peer), undefined, next[1]?.theme)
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
          next[i] = emptySlot(i, p.theme)
          changed = true
        } else if (!exact && targetsAvailable && isModelUrl(p.url)) {
          // A saved session the backend's list no longer contains becomes an empty slot.
          // Only URLs the model itself derives are cleared this way: an address the user
          // typed or was handed from outside is kept, since the list is not its authority.
          next[i] = emptySlot(i, p.theme)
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
      // Widths are read from and written to the *active* tier's profile only.
      () => profilesRef.current.profiles[tierRef.current].panels,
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
  }, [dispatch])

  const planPeer = useCallback((from: number, sessions: readonly OpenedSession[]) => planOpenPeer(stateRef.current, from, sessions), [])

  /** Reset one viewport tier to its default layout. When it is the tier on screen, swap it in now. */
  const resetLayout = useCallback((targetTier: LayoutTier) => {
    setProfiles((cur) => resetProfile(cur, targetTier))
    if (tierRef.current === targetTier) {
      setState(initialSlotState(defaultProfile(targetTier)))
    }
  }, [])

  return {
    layout,
    tier,
    workspace: activeWorkspace,
    profiles,
    resetLayout,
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
    switchIn,
    place,
    back,
    close,
    closeRight,
    closeSlot,
    reloadSlot,
    setSlotTheme,
    toggleDistinctColumnThemes,
    clearDefaultColumnThemes,
    distinctThemes: distinctColumnThemesActive(layout),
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
    planPeer,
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
