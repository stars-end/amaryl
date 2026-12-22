/**
 * Per-ask localStorage drafts so the founder's unsent note, option choice and
 * binding edits survive a refresh (including a full page reload). The draft is
 * keyed by ask id, validated on read, and removed on submit/discard; a draft
 * never leaks to another ask. Storage failures (private mode, quota, malformed
 * JSON) degrade silently to no draft.
 */
import {
  bindingArtifacts,
  defaultBindingDraft,
  resolveApprovalValues,
  resolveParamValues,
  type BindingDraft,
} from './decisionBindings.ts'

export const ASK_DRAFT_KEY = 'amaryl.ask.draft.v1'

const MAX_DRAFTS = 40
const MAX_NOTE_LENGTH = 20_000
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface DraftStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

export interface AskDraft {
  note: string
  choiceKey: string | null
  bindings: BindingDraft
}

interface StoredAskDraft extends AskDraft {
  savedAt: number
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeBindings(raw: unknown): BindingDraft {
  const out: BindingDraft = {}
  if (!isPlainObject(raw)) return out
  for (const [artifactId, value] of Object.entries(raw)) {
    if (UNSAFE_KEYS.has(artifactId) || !isPlainObject(value)) continue
    const scoped: Record<string, string | number | boolean> = {}
    for (const [key, cell] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(key)) continue
      if (typeof cell === 'string' || typeof cell === 'boolean') {
        scoped[key] = cell
      } else if (typeof cell === 'number' && Number.isFinite(cell)) {
        scoped[key] = cell
      }
    }
    if (Object.keys(scoped).length > 0) out[artifactId] = scoped as BindingDraft[string]
  }
  return out
}

function parseEntry(raw: unknown): StoredAskDraft | null {
  if (!isPlainObject(raw)) return null
  const note = typeof raw.note === 'string' ? raw.note.slice(0, MAX_NOTE_LENGTH) : ''
  const choiceKey =
    typeof raw.choiceKey === 'string' && raw.choiceKey.trim().length > 0 ? raw.choiceKey : null
  const bindings = sanitizeBindings(raw.bindings)
  const savedAt =
    typeof raw.savedAt === 'number' && Number.isFinite(raw.savedAt) ? raw.savedAt : 0
  return { note, choiceKey, bindings, savedAt }
}

function parseDrafts(raw: string | null): Record<string, StoredAskDraft> {
  const out: Record<string, StoredAskDraft> = {}
  if (!raw) return out
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return out
  }
  if (!isPlainObject(parsed)) return out
  for (const [issueId, value] of Object.entries(parsed)) {
    if (!issueId.trim() || UNSAFE_KEYS.has(issueId)) continue
    const entry = parseEntry(value)
    if (entry) out[issueId] = entry
  }
  return out
}

function readMap(storage: DraftStorage): Record<string, StoredAskDraft> {
  try {
    return parseDrafts(storage.getItem(ASK_DRAFT_KEY))
  } catch {
    return {}
  }
}

function prune(map: Record<string, StoredAskDraft>): void {
  const keys = Object.keys(map)
  if (keys.length <= MAX_DRAFTS) return
  keys.sort((a, b) => map[a].savedAt - map[b].savedAt)
  for (const key of keys.slice(0, keys.length - MAX_DRAFTS)) delete map[key]
}

function cleanIssueId(issueId: string | null | undefined): string {
  const id = String(issueId || '').trim()
  return id && !UNSAFE_KEYS.has(id) ? id : ''
}

/** Read the stored draft for one ask, or null when absent/malformed. */
export function loadAskDraft(
  storage: DraftStorage | null | undefined,
  issueId: string | null | undefined,
): AskDraft | null {
  const id = cleanIssueId(issueId)
  if (!storage || !id) return null
  const entry = readMap(storage)[id]
  if (!entry) return null
  return { note: entry.note, choiceKey: entry.choiceKey, bindings: entry.bindings }
}

/** Store one ask's draft (pruning the oldest entries so storage stays bounded). */
export function saveAskDraft(
  storage: DraftStorage | null | undefined,
  issueId: string | null | undefined,
  draft: AskDraft,
): void {
  const id = cleanIssueId(issueId)
  if (!storage || !id) return
  const map = readMap(storage)
  map[id] = {
    note: String(draft.note ?? '').slice(0, MAX_NOTE_LENGTH),
    choiceKey: typeof draft.choiceKey === 'string' && draft.choiceKey.trim() ? draft.choiceKey : null,
    bindings: sanitizeBindings(draft.bindings),
    savedAt: Date.now(),
  }
  prune(map)
  try {
    storage.setItem(ASK_DRAFT_KEY, JSON.stringify(map))
  } catch {
    // Storage may be unavailable (private mode/quota); the card still works without persistence.
  }
}

/** Remove one ask's draft (submit, discard, or the card returning to defaults). */
export function clearAskDraft(
  storage: DraftStorage | null | undefined,
  issueId: string | null | undefined,
): void {
  const id = cleanIssueId(issueId)
  if (!storage || !id) return
  const map = readMap(storage)
  if (!(id in map)) return
  delete map[id]
  try {
    if (Object.keys(map).length === 0 && typeof storage.removeItem === 'function') {
      storage.removeItem(ASK_DRAFT_KEY)
    } else {
      storage.setItem(ASK_DRAFT_KEY, JSON.stringify(map))
    }
  } catch {
    // Ignore storage failures.
  }
}

/**
 * Seed the card's binding draft from the artifact defaults, overlaying only the
 * stored values for the artifacts this card actually shows. Unknown artifacts,
 * unknown keys and invalid values fall back to the declared defaults.
 */
export function restoreBindingDraft(
  view: { artifacts?: readonly unknown[] } | null | undefined,
  stored: BindingDraft | null | undefined,
): BindingDraft {
  const draft = defaultBindingDraft(view)
  if (!stored || !isPlainObject(stored)) return draft
  for (const artifact of bindingArtifacts(view)) {
    const raw = (stored as Record<string, unknown>)[artifact.id]
    if (!isPlainObject(raw)) continue
    if (artifact.kind === 'param_picker') {
      draft[artifact.id] = resolveParamValues(artifact, raw)
    } else {
      draft[artifact.id] = resolveApprovalValues(artifact, raw)
    }
  }
  return draft
}
