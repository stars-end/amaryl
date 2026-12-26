// The Right Rail's Stage model: what the focused session puts on stage, the
// quick-switch options for it, and the jumps offered when the stage is empty.
//
// Product order matches the old side-pane follow: a published artifact the
// session owns is a finished thing and outranks the live widget turn; when
// there is no artifact, the latest assistant turn carrying widgets is shown.
// A chip click (or a switcher pick) names a specific message/artifact for one
// target; selection is ignored when the target changes or the item disappears,
// so the default takes over cleanly without a clearing effect.
import { pickDraftTarget } from './artifactCarousel.ts'
import { latestOwnedArtifact, type PickTargetLike } from './feedDock.ts'
import type { ArtifactManifest } from './artifactsGallery.ts'
import type { SessionWidgetTurn } from './sessionWidgets.ts'
import { widgetTitle } from './widgetKind.ts'

/** How many recent widget turns the quick switcher offers (newest first). */
export const STAGE_RECENT_TURNS_CAP = 5

export type StageSelection =
  | { target: string; kind: 'widgets'; messageId: string }
  | { target: string; kind: 'artifact'; artifactId: string }

export type StageModel =
  | { kind: 'artifact'; target: string; manifest: ArtifactManifest }
  | { kind: 'widgets'; target: string; turn: SessionWidgetTurn }

export type StageOption =
  | {
      kind: 'artifact'
      key: string
      target: string
      artifactId: string
      title: string
    }
  | {
      kind: 'widgets'
      key: string
      target: string
      messageId: string
      title: string
      count: number
      widgetKind: string
    }

export interface StageTargetLike extends PickTargetLike {
  window_label?: string
  session_title?: string
}

export interface StageSlotLike {
  targetName?: string
  label?: string
}

export interface StageJump {
  slot: number
  target: string
  label: string
  kind: 'artifact' | 'widgets'
}

const optionKey = (kind: 'artifact' | 'widgets', id: string) => `${kind}:${id}`

/** The key a StagePanel compares to mark the active switcher option. */
export function stageOptionKey(option: Pick<StageOption, 'kind'> & { artifactId?: string; messageId?: string }): string {
  return option.kind === 'artifact'
    ? optionKey('artifact', option.artifactId ?? '')
    : optionKey('widgets', option.messageId ?? '')
}

/** The active option key for the model currently on stage, or null when empty. */
export function stageModelOptionKey(model: StageModel | null): string | null {
  if (!model) return null
  return model.kind === 'artifact'
    ? optionKey('artifact', model.manifest.id)
    : optionKey('widgets', model.turn.messageId)
}

/** The session label shown in the Stage header (slot label, target label, or target). */
export function stageTargetLabel(
  targetName: string | null | undefined,
  targets: readonly StageTargetLike[] | null | undefined,
  slotLabel?: string | null,
): string {
  if (!targetName) return ''
  const slot = typeof slotLabel === 'string' ? slotLabel.trim() : ''
  if (slot) return slot
  const t = targets?.find((x) => x.target_name === targetName)
  const named = (t?.window_label || t?.session_title || '').trim()
  return named || targetName.replace(/:(oc|agy)$/, '')
}

/**
 * What the Stage shows for one target. Selection applies only to its own
 * target and only while the chosen item is still present and owned; anything
 * else falls back to the default (owned artifact, else latest widget turn).
 */
export function resolveStageModel(args: {
  target: string | null
  artifacts: readonly ArtifactManifest[]
  targets?: readonly StageTargetLike[] | null
  turns: readonly SessionWidgetTurn[]
  selection?: StageSelection | null
}): StageModel | null {
  const { target, artifacts, targets, turns, selection } = args
  if (!target) return null
  if (selection && selection.target === target) {
    if (selection.kind === 'widgets') {
      const turn = turns.find((t) => t.messageId === selection.messageId)
      if (turn) return { kind: 'widgets', target, turn }
    } else {
      const manifest = artifacts.find(
        (a) => a.id === selection.artifactId && a.status === 'ready' && pickDraftTarget(a, targets) === target,
      )
      if (manifest) return { kind: 'artifact', target, manifest }
    }
  }
  const owned = latestOwnedArtifact(target, { artifacts, targets })
  if (owned) return { kind: 'artifact', target, manifest: owned }
  const latest = turns.length > 0 ? turns[turns.length - 1] : null
  if (latest) return { kind: 'widgets', target, turn: latest }
  return null
}

/**
 * Quick-switch options for the Stage header: the newest owned artifact first,
 * then recent widget turns newest first, capped. One option (or none) means
 * there is nothing to switch between, so the header hides the switcher.
 */
export function stageOptions(args: {
  target: string | null
  artifacts: readonly ArtifactManifest[]
  targets?: readonly StageTargetLike[] | null
  turns: readonly SessionWidgetTurn[]
}): StageOption[] {
  const { target, artifacts, targets, turns } = args
  if (!target) return []
  const options: StageOption[] = []
  const owned = latestOwnedArtifact(target, { artifacts, targets })
  if (owned) {
    options.push({
      kind: 'artifact',
      key: optionKey('artifact', owned.id),
      target,
      artifactId: owned.id,
      title: owned.title || 'Artifact',
    })
  }
  for (const turn of turns.slice(-STAGE_RECENT_TURNS_CAP).reverse()) {
    const first = turn.widgets[0]?.widget
    options.push({
      kind: 'widgets',
      key: optionKey('widgets', turn.messageId),
      target,
      messageId: turn.messageId,
      title: widgetTitle(first),
      count: turn.widgets.length,
      widgetKind: first?.kind ?? '',
    })
  }
  return options
}

/**
 * Quick jumps offered when the Stage has nothing for the focused session:
 * the other open panes that have widgets or an owned published artifact,
 * labelled the way the Inbox names them. Clicking a jump focuses that slot.
 */
export function stageJumps(args: {
  slots: readonly (StageSlotLike | null | undefined)[]
  focusedTarget: string | null
  artifacts: readonly ArtifactManifest[]
  targets?: readonly StageTargetLike[] | null
  sessionsWithWidgets: readonly string[]
}): StageJump[] {
  const { slots, focusedTarget, artifacts, targets, sessionsWithWidgets } = args
  const hasWidgets = new Set(sessionsWithWidgets)
  const seen = new Set<string>()
  const jumps: StageJump[] = []
  for (let slot = 0; slot < slots.length; slot += 1) {
    const target = (slots[slot]?.targetName || '').trim()
    if (!target || target === focusedTarget || seen.has(target)) continue
    const owned = latestOwnedArtifact(target, { artifacts, targets })
    const widgets = hasWidgets.has(target)
    if (!owned && !widgets) continue
    seen.add(target)
    jumps.push({
      slot,
      target,
      label: stageTargetLabel(target, targets, slots[slot]?.label),
      kind: owned ? 'artifact' : 'widgets',
    })
  }
  return jumps
}
