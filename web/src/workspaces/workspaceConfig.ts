import type { Route, StrategySection } from '../app/route.ts'
import { STRATEGY_WORKSPACE } from '../app/route.ts'
import type {
  WorkspaceConfigDto,
  WorkspaceConfigErrorDto,
  WorkspaceConfigPlaceholderDto,
  WorkspaceGroupDto,
  WorkspacePanelConfigDto,
  WorkspaceParticipantDto,
  WorkspaceSnapshotResponse,
} from '../types.ts'

export const BUILTIN_WORKSPACE_IDS = ['execution', 'strategy'] as const

export interface WorkspacePanelSection {
  /** null for panels not assigned to any group. */
  group: WorkspaceGroupDto | null
  panels: WorkspacePanelConfigDto[]
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const str = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value : value == null ? fallback : String(value)

const num = (value: unknown, fallback = 0): number => {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : fallback
}

function normalizePanel(raw: unknown, index: number): WorkspacePanelConfigDto | null {
  if (!isObject(raw)) return null
  const id = str(raw.id).trim()
  if (!id) return null
  return {
    id,
    kind: str(raw.kind, 'sessions').trim().toLowerCase() || 'sessions',
    title: str(raw.title),
    target: str(raw.target),
    group: str(raw.group).trim(),
    order: num(raw.order, index),
  }
}

function normalizeWorkspace(id: string, raw: unknown): WorkspaceConfigDto | null {
  const key = id.trim().toLowerCase()
  if (!key) return null
  const record = isObject(raw) ? raw : {}
  const rawPanels = Array.isArray(record.panels) ? record.panels : []
  const panels = rawPanels
    .map((panel, index) => normalizePanel(panel, index))
    .filter((panel): panel is WorkspacePanelConfigDto => panel !== null)
  const rawGroups = Array.isArray(record.groups) ? record.groups : []
  return {
    id: str(record.id, key).trim().toLowerCase() || key,
    title: str(record.title, key) || key,
    kind: str(record.kind).trim().toLowerCase(),
    shortcut: str(record.shortcut).trim(),
    order: num(record.order, 0),
    groups: rawGroups.map((group) => str(group).trim()).filter(Boolean),
    panels,
  }
}

function normalizeGroup(id: string, raw: unknown): WorkspaceGroupDto | null {
  const key = id.trim().toLowerCase()
  if (!key) return null
  const record = isObject(raw) ? raw : {}
  const panels = Array.isArray(record.panels) ? record.panels : []
  return {
    id: str(record.id, key).trim().toLowerCase() || key,
    title: str(record.title, key) || key,
    order: num(record.order, 0),
    panels: panels.map((panel) => str(panel).trim()).filter(Boolean),
  }
}

function normalizeErrors(raw: unknown): WorkspaceConfigErrorDto[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(isObject).map((row) => ({
    ...(typeof row.code === 'string' ? { code: row.code } : {}),
    ...(typeof row.message === 'string' ? { message: row.message } : {}),
    ...(typeof row.path === 'string' ? { path: row.path } : {}),
  }))
}

function normalizePlaceholders(raw: unknown): WorkspaceConfigPlaceholderDto[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(isObject).map((row) => ({
    ...(typeof row.id === 'string' ? { id: row.id } : {}),
    ...(typeof row.kind === 'string' ? { kind: row.kind } : {}),
    ...(typeof row.title === 'string' ? { title: row.title } : {}),
    ...(typeof row.message === 'string' ? { message: row.message } : {}),
    ...(typeof row.path === 'string' ? { path: row.path } : {}),
    ...(typeof row.action === 'string' ? { action: row.action } : {}),
  }))
}

/** Normalise an untrusted /api/workspaces payload; never throws. */
export function normalizeWorkspaceSnapshot(raw: unknown): WorkspaceSnapshotResponse | null {
  if (!isObject(raw)) return null
  const workspaces: Record<string, WorkspaceConfigDto> = {}
  if (isObject(raw.workspaces)) {
    for (const [key, value] of Object.entries(raw.workspaces)) {
      const workspace = normalizeWorkspace(key, value)
      if (workspace) workspaces[workspace.id] = workspace
    }
  }
  const groups: Record<string, WorkspaceGroupDto> = {}
  if (isObject(raw.groups)) {
    for (const [key, value] of Object.entries(raw.groups)) {
      const group = normalizeGroup(key, value)
      if (group) groups[group.id] = group
    }
  }
  const rawOrder = Array.isArray(raw.workspace_order) ? raw.workspace_order.map((id) => str(id).toLowerCase()) : []
  const workspaceOrder = rawOrder.filter((id, index) => id in workspaces && rawOrder.indexOf(id) === index)
  for (const id of Object.keys(workspaces)) if (!workspaceOrder.includes(id)) workspaceOrder.push(id)
  const participants = (isObject(raw.participants) ? raw.participants : {}) as Record<string, WorkspaceParticipantDto>
  const targets = (isObject(raw.targets) ? raw.targets : {}) as Record<string, { kind?: string }>
  return {
    ok: raw.ok !== false,
    source: str(raw.source),
    revision: str(raw.revision),
    observed_at: str(raw.observed_at),
    config_path: str(raw.config_path),
    reload_target_seconds: num(raw.reload_target_seconds, 5),
    stale: raw.stale === true,
    errors: normalizeErrors(raw.errors),
    placeholders: normalizePlaceholders(raw.placeholders),
    workspaces,
    workspace_order: workspaceOrder,
    groups,
    participants,
    targets,
    history_depth: num(raw.history_depth, 0),
    last_reload_ms: num(raw.last_reload_ms, 0),
    last_reload_at: str(raw.last_reload_at),
    ...(raw.undone === true ? { undone: true } : {}),
    ...(raw.undone_persisted === true ? { undone_persisted: true } : {}),
    ...(typeof raw.warning === 'string' ? { warning: raw.warning } : {}),
    ...(typeof raw.detail === 'string' ? { detail: raw.detail } : {}),
  }
}

function canonicalSnapshotValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalSnapshotValue)
  if (isObject(value)) {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      if (key === 'observed_at') continue
      out[key] = canonicalSnapshotValue(value[key])
    }
    return out
  }
  return value
}

/** Deep equality for normalized snapshots, ignoring the volatile observed_at timestamp. */
export function workspaceSnapshotEqual(
  a: WorkspaceSnapshotResponse | null | undefined,
  b: WorkspaceSnapshotResponse | null | undefined,
): boolean {
  if (a === b) return true
  if (a == null && b == null) return true
  if (!a || !b) return false
  return JSON.stringify(canonicalSnapshotValue(a)) === JSON.stringify(canonicalSnapshotValue(b))
}

/** Workspaces in configured order (order then id), falling back to the server order. */
export function orderedWorkspaces(snapshot: WorkspaceSnapshotResponse | null | undefined): WorkspaceConfigDto[] {
  if (!snapshot) return []
  const order = snapshot.workspace_order || []
  const byId = snapshot.workspaces || {}
  const seen = new Set<string>()
  const out: WorkspaceConfigDto[] = []
  for (const id of order) {
    const ws = byId[id]
    if (ws && !seen.has(ws.id)) {
      seen.add(ws.id)
      out.push(ws)
    }
  }
  for (const ws of Object.values(byId)) {
    if (!seen.has(ws.id)) out.push(ws)
  }
  return out
}

export function workspaceById(
  snapshot: WorkspaceSnapshotResponse | null | undefined,
  id: string,
): WorkspaceConfigDto | null {
  if (!snapshot) return null
  return snapshot.workspaces?.[id.trim().toLowerCase()] ?? null
}

/** True when the config payload needs founder attention (invalid save, stale, errors). */
export function workspaceConfigNeedsAttention(snapshot: WorkspaceSnapshotResponse | null | undefined): boolean {
  if (!snapshot) return false
  return (
    snapshot.ok === false ||
    snapshot.stale === true ||
    (snapshot.errors?.length ?? 0) > 0 ||
    (snapshot.placeholders?.length ?? 0) > 0
  )
}

export function workspaceConfigBannerCopy(snapshot: WorkspaceSnapshotResponse): {
  title: string
  message: string
  path: string
  action: string
} {
  const placeholder = snapshot.placeholders?.[0]
  const error = snapshot.errors?.[0]
  return {
    title: placeholder?.title || 'Workspace config needs attention',
    message:
      placeholder?.message ||
      error?.message ||
      'The last valid workspace layout stays active until the config is fixed.',
    path: placeholder?.path || error?.path || snapshot.config_path || 'config.toml',
    action: placeholder?.action || 'Fix the TOML and save again, then reload the workspace config.',
  }
}

function panelBelongsToGroup(panel: WorkspacePanelConfigDto, group: WorkspaceGroupDto): boolean {
  // An explicit panel.group wins over stale [groups.*].panels membership, so moving
  // a panel between groups never renders it in both.
  if (panel.group) return panel.group === group.id
  return group.panels.includes(panel.id)
}

function sortPanels(panels: WorkspacePanelConfigDto[]): WorkspacePanelConfigDto[] {
  return panels
    .map((panel, index) => ({ panel, index }))
    .sort((a, b) => a.panel.order - b.panel.order || a.panel.id.localeCompare(b.panel.id) || a.index - b.index)
    .map(({ panel }) => panel)
}

/**
 * Group-aware panel order: ungrouped panels first (by order then id), then every
 * referenced group in group order (order then id), each with its panels ordered.
 * Moving a panel between groups or changing its order is reflected here.
 */
export function orderedWorkspaceSections(
  workspace: WorkspaceConfigDto | null | undefined,
  groups: Record<string, WorkspaceGroupDto> | null | undefined,
): WorkspacePanelSection[] {
  if (!workspace) return []
  const groupMap = groups || {}
  const panels = sortPanels(workspace.panels || [])
  const referenced = new Map<string, WorkspaceGroupDto>()
  const declaredIds = new Set(workspace.groups || [])
  for (const id of declaredIds) {
    const group = groupMap[id]
    if (group) referenced.set(group.id, group)
  }
  for (const panel of panels) {
    for (const group of Object.values(groupMap)) {
      if (panelBelongsToGroup(panel, group)) referenced.set(group.id, group)
    }
    if (panel.group && !referenced.has(panel.group)) {
      const group = groupMap[panel.group]
      if (group) referenced.set(group.id, group)
    }
  }
  const sortedGroups = [...referenced.values()].sort(
    (a, b) => a.order - b.order || a.id.localeCompare(b.id),
  )
  const sections: WorkspacePanelSection[] = []
  const ungrouped = panels.filter((panel) => !sortedGroups.some((group) => panelBelongsToGroup(panel, group)))
  if (ungrouped.length > 0) sections.push({ group: null, panels: ungrouped })
  for (const group of sortedGroups) {
    const grouped = panels.filter((panel) => panelBelongsToGroup(panel, group))
    if (grouped.length > 0) sections.push({ group, panels: grouped })
  }
  return sections
}

export function strategySectionForPanelKind(kind: string): StrategySection | null {
  switch ((kind || '').trim().toLowerCase()) {
    case 'strategy':
    case 'strategy-overview':
    case 'overview':
      return 'overview'
    case 'strategy-discussions':
    case 'discussions':
      return 'discussions'
    case 'strategy-decisions':
    case 'decisions':
      return 'decisions'
    case 'strategy-research':
    case 'research':
      return 'research'
    default:
      return null
  }
}

/** Route for a workspace's built-in navigation target. */
export function workspaceRoute(workspace: WorkspaceConfigDto): Route {
  return { name: 'workspace', workspace: workspace.id }
}

export interface ShortcutEventLike {
  key: string
  code?: string
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
}

export interface ParsedWorkspaceShortcut {
  chord: string
  key: string
  mod: boolean
  alt: boolean
  shift: boolean
}

/**
 * Parse the configured shortcut strings: a single combo ("Alt+7", "Cmd+Shift+K")
 * or a two-key chord ("g 7"). Unsupported forms return null and are ignored.
 */
export function parseWorkspaceShortcut(raw: string): ParsedWorkspaceShortcut | null {
  const text = (raw || '').trim().toLowerCase()
  if (!text) return null
  const tokens = text.split(/\s+/).filter(Boolean)
  if (tokens.length > 2) return null
  const chord = tokens.length === 2 ? tokens[0] : ''
  const combo = tokens[tokens.length - 1]
  if (chord && !/^[a-z0-9]$/.test(chord)) return null
  const parts = combo.split('+').filter(Boolean)
  if (parts.length === 0) return null
  const key = parts[parts.length - 1]
  if (!/^[a-z0-9]$/.test(key)) return null
  let mod = false
  let alt = false
  let shift = false
  for (const part of parts.slice(0, -1)) {
    if (part === 'mod' || part === 'cmd' || part === 'meta' || part === 'ctrl' || part === 'control') mod = true
    else if (part === 'alt' || part === 'option' || part === 'opt') alt = true
    else if (part === 'shift') shift = true
    else return null
  }
  return { chord, key, mod, alt, shift }
}

function keyMatches(key: string, ev: ShortcutEventLike): boolean {
  const actualKey = (ev.key || '').toLowerCase()
  const code = (ev.code || '').toLowerCase()
  if (/^[0-9]$/.test(key)) return actualKey === key || code === `digit${key}`
  return actualKey === key || code === `key${key}`
}

export function shortcutMatches(
  raw: string,
  ev: ShortcutEventLike,
  chordActive: boolean | string = false,
): boolean {
  const parsed = parseWorkspaceShortcut(raw)
  if (!parsed) return false
  if (parsed.chord) {
    if (!chordActive) return false
    if (typeof chordActive === 'string' && parsed.chord !== chordActive.toLowerCase()) return false
  } else if (chordActive) {
    return false
  }
  const hasMod = Boolean(ev.metaKey || ev.ctrlKey)
  return (
    keyMatches(parsed.key, ev) &&
    hasMod === parsed.mod &&
    Boolean(ev.altKey) === parsed.alt &&
    Boolean(ev.shiftKey) === parsed.shift
  )
}

/** The configured workspace whose shortcut matches this key event, if any. */
export function workspaceShortcutTarget(
  snapshot: WorkspaceSnapshotResponse | null | undefined,
  ev: ShortcutEventLike,
  chordActive: boolean | string = false,
): WorkspaceConfigDto | null {
  for (const workspace of orderedWorkspaces(snapshot)) {
    if (workspace.shortcut && shortcutMatches(workspace.shortcut, ev, chordActive)) return workspace
  }
  return null
}

/** Display form for a configured shortcut in the palette/sidebar. */
export function formatWorkspaceShortcut(raw: string): string {
  const parsed = parseWorkspaceShortcut(raw)
  if (!parsed) return (raw || '').trim().toUpperCase()
  const parts: string[] = []
  if (parsed.mod) parts.push('⌘')
  if (parsed.alt) parts.push('⌥')
  if (parsed.shift) parts.push('⇧')
  parts.push(parsed.key.toUpperCase())
  const combo = parts.join(parsed.mod || parsed.alt || parsed.shift ? '' : '+')
  return parsed.chord ? `${parsed.chord.toUpperCase()} ${combo}` : combo
}

export function hasWorkspaceChordPrefix(
  snapshot: WorkspaceSnapshotResponse | null | undefined,
  key: string,
): boolean {
  const wanted = key.trim().toLowerCase()
  if (!wanted) return false
  return orderedWorkspaces(snapshot).some((ws) => parseWorkspaceShortcut(ws.shortcut)?.chord === wanted)
}

export function workspaceKindForRoute(
  snapshot: WorkspaceSnapshotResponse | null | undefined,
  route: Route,
): string {
  if (route.name === 'strategy') return 'strategy'
  if (route.name === 'workspace') {
    if (route.workspace === STRATEGY_WORKSPACE) return 'strategy'
    if (route.workspace === 'execution') return 'execution'
    return workspaceById(snapshot, route.workspace)?.kind || ''
  }
  return 'execution'
}
