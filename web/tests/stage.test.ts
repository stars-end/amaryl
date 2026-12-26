/**
 * The Right Rail's Stage tab: its model (lib/stage.ts), its panel
 * (shell/StagePanel.tsx), and the App wiring that follows the focused pane.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsx } from './helpers/loadTsx.ts'
import type { ArtifactManifest } from '../src/lib/artifactsGallery.ts'
import {
  STAGE_RECENT_TURNS_CAP,
  resolveStageModel,
  stageJumps,
  stageModelOptionKey,
  stageOptionKey,
  stageOptions,
  stageTargetLabel,
} from '../src/lib/stage.ts'
import type { SessionWidgetTurn } from '../src/lib/sessionWidgets.ts'

const { StagePanel } = (await loadTsx('src/shell/StagePanel.tsx')) as {
  StagePanel: (p: never) => unknown
}

const hex = (n: number) => n.toString(16).padStart(64, '0')
const artifact = (n: number, over: Partial<ArtifactManifest> = {}): ArtifactManifest => ({
  id: hex(n),
  repo: 'repo-one',
  ownerTarget: 'repo-one:oc',
  ownerHarness: 'opencode',
  title: `Artifact ${n}`,
  createdAt: `2026-06-0${n}T12:00:00Z`,
  status: 'ready',
  files: [],
  widgets: [],
  ...over,
})

const targets = [
  { target_name: 'repo-one:oc', app: 'opencode', session_id: 'ses-1', window_label: 'Repo One Lead' },
  { target_name: 'repo-two:agy', app: 'antigravity', window_label: 'Repo Two Lead' },
  { target_name: 'repo-three:agy', app: 'antigravity' },
]

const widget = (kind: string, title?: string) => ({
  index: 0,
  widget: { kind, title, prompt: 'Pick', options: [{ label: 'A' }] },
})
const turn = (messageId: string, widgets = [widget('choices', 'Cut over?')]): SessionWidgetTurn => ({
  messageId,
  text: 'Pick:',
  widgets: widgets as SessionWidgetTurn['widgets'],
})

describe('resolveStageModel', () => {
  it('shows the newest owned published artifact ahead of the latest widget turn', () => {
    const out = resolveStageModel({
      target: 'repo-one:oc',
      artifacts: [artifact(1), artifact(3), artifact(2)],
      targets,
      turns: [turn('m1')],
    })
    assert.equal(out?.kind, 'artifact')
    assert.equal(out?.kind === 'artifact' && out.manifest.id, hex(3))
  })

  it('falls back to the latest widget turn when the session owns no published artifact', () => {
    const out = resolveStageModel({
      target: 'repo-two:agy',
      artifacts: [artifact(1)],
      targets,
      turns: [turn('m1'), turn('m2')],
    })
    assert.equal(out?.kind, 'widgets')
    assert.equal(out?.kind === 'widgets' && out.turn.messageId, 'm2')
  })

  it('ignores draft, failed and other sessions\' artifacts', () => {
    const artifacts = [
      artifact(1, { status: 'draft' }),
      artifact(2, { status: 'failed' }),
      artifact(3, { ownerTarget: 'repo-two:agy', repo: 'repo-two' }),
    ]
    assert.equal(resolveStageModel({ target: 'repo-one:oc', artifacts, targets, turns: [] }), null)
  })

  it('is null without a target or with nothing to show', () => {
    assert.equal(resolveStageModel({ target: null, artifacts: [artifact(1)], targets, turns: [turn('m1')] }), null)
    assert.equal(resolveStageModel({ target: 'repo-one:oc', artifacts: [], targets, turns: [] }), null)
  })

  it('honours a widget selection for its own target and ignores it for another target', () => {
    const turns = [turn('m1'), turn('m2')]
    const selected = resolveStageModel({
      target: 'repo-one:oc',
      artifacts: [],
      targets,
      turns,
      selection: { target: 'repo-one:oc', kind: 'widgets', messageId: 'm1' },
    })
    assert.equal(selected?.kind === 'widgets' && selected.turn.messageId, 'm1')
    const other = resolveStageModel({
      target: 'repo-two:agy',
      artifacts: [],
      targets,
      turns,
      selection: { target: 'repo-one:oc', kind: 'widgets', messageId: 'm1' },
    })
    assert.equal(other?.kind === 'widgets' && other.turn.messageId, 'm2')
  })

  it('honours an artifact selection only while that artifact is owned and ready, else falls back', () => {
    const artifacts = [artifact(1), artifact(2)]
    const picked = resolveStageModel({
      target: 'repo-one:oc',
      artifacts,
      targets,
      turns: [],
      selection: { target: 'repo-one:oc', kind: 'artifact', artifactId: hex(1) },
    })
    assert.equal(picked?.kind === 'artifact' && picked.manifest.id, hex(1))
    const gone = resolveStageModel({
      target: 'repo-one:oc',
      artifacts,
      targets,
      turns: [turn('m1')],
      selection: { target: 'repo-one:oc', kind: 'artifact', artifactId: hex(404) },
    })
    assert.equal(gone?.kind === 'artifact' && gone.manifest.id, hex(2), 'falls back to the newest owned artifact')
    const notOwned = resolveStageModel({
      target: 'repo-two:agy',
      artifacts,
      targets,
      turns: [turn('m1')],
      selection: { target: 'repo-two:agy', kind: 'artifact', artifactId: hex(1) },
    })
    assert.equal(notOwned?.kind === 'widgets' && notOwned.turn.messageId, 'm1', 'an artifact owned by another session never shows')
  })

  it('falls back to the default when a selected widget turn disappears', () => {
    const out = resolveStageModel({
      target: 'repo-one:oc',
      artifacts: [],
      targets,
      turns: [turn('m2')],
      selection: { target: 'repo-one:oc', kind: 'widgets', messageId: 'm1' },
    })
    assert.equal(out?.kind === 'widgets' && out.turn.messageId, 'm2')
  })
})

describe('stageOptions', () => {
  it('offers the newest owned artifact first, then recent widget turns newest first', () => {
    const turns = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'].map((id) => turn(id))
    const options = stageOptions({ target: 'repo-one:oc', artifacts: [artifact(1)], targets, turns })
    assert.equal(options[0]?.kind, 'artifact')
    assert.equal(options[0]?.kind === 'artifact' && options[0].artifactId, hex(1))
    const widgetOptions = options.filter((o) => o.kind === 'widgets')
    assert.equal(widgetOptions.length, STAGE_RECENT_TURNS_CAP)
    assert.deepEqual(widgetOptions.map((o) => (o.kind === 'widgets' ? o.messageId : '')), ['m6', 'm5', 'm4', 'm3', 'm2'])
    assert.equal(widgetOptions[0]?.kind === 'widgets' && widgetOptions[0].title, 'Cut over?')
    assert.equal(widgetOptions[0]?.kind === 'widgets' && widgetOptions[0].count, 1)
  })

  it('keys options and the active model consistently', () => {
    const options = stageOptions({ target: 'repo-one:oc', artifacts: [], targets, turns: [turn('m1')] })
    assert.equal(stageOptionKey(options[0]!), stageModelOptionKey({ kind: 'widgets', target: 'repo-one:oc', turn: turn('m1') }))
    assert.equal(stageModelOptionKey(null), null)
  })

  it('offers nothing without a target', () => {
    assert.deepEqual(stageOptions({ target: null, artifacts: [artifact(1)], targets, turns: [turn('m1')] }), [])
  })
})

describe('stageJumps and stageTargetLabel', () => {
  const slots = [
    { targetName: 'repo-one:oc', label: 'Repo One Lead' },
    { targetName: 'repo-two:agy' },
    { targetName: 'repo-three:agy' },
    null,
  ]

  it('offers the other open panes that have widgets or an owned artifact', () => {
    const jumps = stageJumps({
      slots,
      focusedTarget: 'repo-one:oc',
      artifacts: [artifact(1, { ownerTarget: 'repo-two:agy', repo: 'repo-two' })],
      targets,
      sessionsWithWidgets: ['repo-three:agy'],
    })
    assert.deepEqual(
      jumps.map((j) => ({ slot: j.slot, target: j.target, label: j.label, kind: j.kind })),
      [
        { slot: 1, target: 'repo-two:agy', label: 'Repo Two Lead', kind: 'artifact' },
        { slot: 2, target: 'repo-three:agy', label: 'repo-three', kind: 'widgets' },
      ],
    )
  })

  it('skips panes with nothing, the focused pane and duplicates', () => {
    const jumps = stageJumps({
      slots: [{ targetName: 'a:agy' }, { targetName: 'a:agy' }, { targetName: 'b:agy' }],
      focusedTarget: null,
      artifacts: [],
      targets,
      sessionsWithWidgets: ['a:agy'],
    })
    assert.deepEqual(jumps.map((j) => j.slot), [0])
  })

  it('labels by slot label, then window label, then session title, then stripped target', () => {
    assert.equal(stageTargetLabel('repo-one:oc', targets, 'Lead'), 'Lead')
    assert.equal(stageTargetLabel('repo-one:oc', targets), 'Repo One Lead')
    assert.equal(stageTargetLabel('repo-three:agy', targets), 'repo-three')
    assert.equal(stageTargetLabel(null, targets), '')
  })
})

const renderPanel = (props: Record<string, unknown>) =>
  renderToStaticMarkup(createElement(StagePanel as never, {
    model: null,
    sessionLabel: 'Repo One Lead',
    options: [],
    onSelectOption: () => {},
    jumps: [],
    onJump: () => {},
    ...props,
  } as never))

describe('StagePanel', () => {
  const options = [
    { kind: 'artifact', key: 'artifact:' + hex(1), target: 'repo-one:oc', artifactId: hex(1), title: 'Artifact 1' },
    { kind: 'widgets', key: 'widgets:m1', target: 'repo-one:oc', messageId: 'm1', title: 'Cut over?', count: 1, widgetKind: 'choices' },
  ]

  it('renders the empty state with quick jumps to other open panes', () => {
    const html = renderPanel({
      jumps: [
        { slot: 1, target: 'repo-two:agy', label: 'Repo Two Lead', kind: 'widgets' },
        { slot: 2, target: 'repo-three:agy', label: 'repo-three', kind: 'artifact' },
      ],
    })
    assert.match(html, /data-testid="stage-panel"/)
    assert.match(html, /data-content="empty"/)
    assert.match(html, /data-testid="stage-empty"/)
    assert.match(html, /Nothing on stage yet/)
    assert.equal((html.match(/data-testid="stage-jump"/g) || []).length, 2)
    assert.match(html, /data-slot="1"/)
    assert.match(html, /data-kind="widgets"/)
    assert.match(html, /Repo Two Lead/)
    assert.doesNotMatch(html, /data-testid="stage-switcher"/)
    assert.doesNotMatch(html, /data-testid="stage-open-artifact"/)
  })

  it('renders a widget turn with its message id and the switcher when there is a choice', () => {
    const html = renderPanel({
      model: { kind: 'widgets', target: 'repo-one:oc', turn: turn('m1') },
      options,
      onWidgetChoice: () => {},
    })
    assert.match(html, /data-content="widgets"/)
    assert.match(html, /data-testid="stage-widgets"/)
    assert.match(html, /data-message-id="m1"/)
    assert.match(html, /data-testid="widget-choices"/)
    assert.match(html, /data-testid="stage-switcher"/)
    assert.match(html, /data-testid="stage-session"[^>]*>Repo One Lead/)
    assert.doesNotMatch(html, /data-testid="stage-open-artifact"/)
  })

  it('renders an artifact through the gallery viewer and offers the full viewer jump', () => {
    const manifest = artifact(1, { files: [{ name: 'index.html', path: 'files/index.html', kind: 'html', mime: 'text/html', bytes: 1, sha256: 'a'.repeat(64) }] })
    const html = renderPanel({
      model: { kind: 'artifact', target: 'repo-one:oc', manifest },
      options,
      onOpenArtifactFull: () => {},
      paneLabel: 'Slot 1',
      canExpand: true,
      onToggleExpanded: () => {},
    })
    assert.match(html, /data-content="artifact"/)
    assert.match(html, /data-testid="stage-artifact"/)
    assert.match(html, /data-artifact-id="0{63}1"/)
    assert.match(html, /data-testid="stage-open-artifact"/)
    assert.match(html, /data-testid="stage-expand"/)
    assert.match(html, /data-testid="stage-pane"[^>]*>Slot 1/)
    assert.match(html, /<iframe/)
  })

  it('hides the switcher when only one thing is available', () => {
    const html = renderPanel({
      model: { kind: 'widgets', target: 'repo-one:oc', turn: turn('m1') },
      options: [options[1]],
    })
    assert.doesNotMatch(html, /data-testid="stage-switcher"/)
  })
})

describe('App Stage wiring', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  const rail = readFileSync(new URL('../src/shell/InboxRail.tsx', import.meta.url), 'utf8')

  it('follows the focused pane, held while a pointer press is in progress', () => {
    assert.match(app, /const focusedTarget = route\.name === 'session' \? panes\.slots\[panes\.activeSlot\]\?\.targetName \?\? null : null/)
    assert.match(app, /const followedTarget = useHeldWhilePointer\(focusedTarget\)/)
    assert.match(app, /const followedWidgetTurns = useSessionWidgetTurns\(followedTarget\)/)
    assert.match(app, /resolveStageModel\(\{[\s\S]*?target: followedTarget/)
    assert.match(app, /stageOptions\(\{ target: followedTarget/)
    assert.match(app, /stageJumps\(\{[\s\S]*?focusedTarget: followedTarget/)
  })

  it('mounts StagePanel in the rail with the live dot and the rail expand toggle', () => {
    assert.match(app, /<InboxRail[\s\S]*?stage=\{[\s\S]*?<StagePanel/)
    assert.match(app, /stageLive=\{stageLive\}/)
    assert.match(app, /const stageLive = Boolean\(followedTarget && stageModel\)/)
    assert.match(app, /expanded=\{railIsExpanded\}/)
    assert.match(app, /canExpand=\{canExpandRailHere\}/)
    assert.match(app, /onToggleExpanded=\{toggleRailExpanded\}/)
    assert.match(rail, /stage\?: ReactNode/)
    assert.match(rail, /stageLive\?: boolean/)
  })

  it('renders chips only while the rail is open on a desktop and routes chip clicks to Stage', () => {
    assert.match(app, /const stageChipMode = railOpen && !isPhone/)
    assert.match(app, /const openStageWidgets = useCallback\([\s\S]*?setStageSelection\(\{ target: targetName, kind: 'widgets', messageId \}\)[\s\S]*?updateRailPane\('stage'\)[\s\S]*?setFeedOpen\(true\)/)
    assert.match(app, /widgetsPresentation=\{stageChipMode \? 'chip' : 'inline'\}/)
  })

  it('jumps from the empty state to the slot, and opens the full artifact viewer cleanly', () => {
    assert.match(app, /panes\.setActiveIndex\(jump\.slot\)/)
    assert.match(app, /if \(route\.name !== 'session'\) navigate\(\{ name: 'session' \}\)/)
    assert.match(app, /markArtifactSeen\(manifest\.id\)[\s\S]*?if \(railOverlay\) closeFeed\(\)[\s\S]*?navigate\(\{ name: 'artifacts', artifactId: manifest\.id \}\)/)
  })
})
