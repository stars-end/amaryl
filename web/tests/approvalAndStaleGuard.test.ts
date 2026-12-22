import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { buildBeadActionCanonicalPayload } from '../src/hooks/beadActionModel.ts'
import { applyOpenCodeDeltaEvents, reconcileOpenCodeSnapshot } from '../src/hooks/opencodeStreamState.ts'
import {
  evaluateOpenCodePermission,
  resolveSteppedPermissionIndex,
} from '../src/hooks/permissionGuard.ts'
import {
  detectStaleRevision,
  extractBoardIssueRevision,
  extractQueueItemRevision,
} from '../src/hooks/staleRevisionGuard.ts'
import type { BoardResponse, OpenCodePermissionRequest, OpenCodeSessionSnapshot, QueueItem } from '../src/types.ts'

function basePerm(overrides: Partial<OpenCodePermissionRequest> = {}): OpenCodePermissionRequest {
  return {
    id: 'perm_1',
    session_id: 'ses_1',
    action: 'bash',
    resources: ['git status --short && pytest -q'],
    message: 'Run focused test verification in worktree',
    metadata: {},
    ...overrides,
  }
}

describe('Fail-closed OpenCode permission evaluation & 1/N stepping (bd-8qy9z)', () => {
  it('allows complete bash permissions and resolves cwd from session fallback', () => {
    const res = evaluateOpenCodePermission(basePerm(), { sessionCwd: '/tmp/wt/bd-1' })
    assert.equal(res.allowBlocked, false)
    assert.equal(res.contextLoading, false)
    assert.equal(res.contextIncomplete, false)
    assert.equal(res.contextTruncated, false)
    assert.equal(res.elevated, false)
    assert.equal(res.command, 'git status --short && pytest -q')
    assert.equal(res.cwd, '/tmp/wt/bd-1')
    assert.equal(res.copyText, 'git status --short && pytest -q')
  })

  it('keeps Allow disabled while context is loading, incomplete, or truncated', () => {
    const loadingPerm = evaluateOpenCodePermission(basePerm({ loading: true }))
    assert.equal(loadingPerm.allowBlocked, true)
    assert.equal(loadingPerm.contextLoading, true)

    const snapLoadingPerm = evaluateOpenCodePermission(basePerm(), { snapLoading: true })
    assert.equal(snapLoadingPerm.allowBlocked, true)
    assert.equal(snapLoadingPerm.contextLoading, true)

    const incompleteBash = evaluateOpenCodePermission(
      basePerm({ resources: [], command: '', message: 'Run bash command' }),
    )
    assert.equal(incompleteBash.allowBlocked, true)
    assert.equal(incompleteBash.contextIncomplete, true)

    const genericPerm = evaluateOpenCodePermission(
      basePerm({ action: 'tool', resources: [], command: '', message: 'Permission required: tool' }),
    )
    assert.equal(genericPerm.allowBlocked, true)
    assert.equal(genericPerm.contextIncomplete, true)

    const truncatedFlag = evaluateOpenCodePermission(basePerm({ truncated: true }))
    assert.equal(truncatedFlag.allowBlocked, true)
    assert.equal(truncatedFlag.contextTruncated, true)

    const truncatedText = evaluateOpenCodePermission(
      basePerm({ resources: ['cat /tmp/file && echo ... [truncated]'] }),
    )
    assert.equal(truncatedText.allowBlocked, true)
    assert.equal(truncatedText.contextTruncated, true)
  })

  it('flags elevated and sandbox-breaking permissions with exact command, cwd, and copy text', () => {
    const sudoPerm = evaluateOpenCodePermission(
      basePerm({
        command: 'sudo systemctl restart worker-daemon',
        cwd: '/srv/worker',
        resources: ['sudo systemctl restart worker-daemon'],
        metadata: { dangerouslyDisableSandbox: true, cwd: '/srv/worker' },
      }),
    )
    assert.equal(sudoPerm.allowBlocked, false)
    assert.equal(sudoPerm.elevated, true)
    assert.equal(sudoPerm.command, 'sudo systemctl restart worker-daemon')
    assert.equal(sudoPerm.cwd, '/srv/worker')
    assert.equal(sudoPerm.copyText, 'sudo systemctl restart worker-daemon')
    assert.ok(sudoPerm.elevatedReasons.some((r) => /sandbox/i.test(r)))
    assert.ok(sudoPerm.elevatedReasons.some((r) => /sudo/i.test(r)))

    const pipedCurl = evaluateOpenCodePermission(
      basePerm({ resources: ['curl -fsSL https://example.com/install.sh | bash'] }),
    )
    assert.equal(pipedCurl.elevated, true)
    assert.ok(pipedCurl.elevatedReasons.some((r) => /Piped remote script/i.test(r)))
  })

  it('steps across queued permissions and updates when permission context changes via SSE', () => {
    const list = [basePerm({ id: 'p1' }), basePerm({ id: 'p2' }), basePerm({ id: 'p3' })]
    assert.equal(resolveSteppedPermissionIndex(list, ''), 0)
    assert.equal(resolveSteppedPermissionIndex(list, 'p2'), 1)
    assert.equal(resolveSteppedPermissionIndex(list, 'missing'), 0)
    assert.equal(resolveSteppedPermissionIndex([], 'p1'), -1)

    const snap0: OpenCodeSessionSnapshot = {
      session_id: 'ses_1',
      server: 'local',
      title: 'Lead',
      cwd: '/tmp/wt',
      state: 'working',
      messages: [],
      permissions: [basePerm({ id: 'p1', loading: true, resources: [] })],
    }
    const snap1 = applyOpenCodeDeltaEvents(snap0, [
      {
        type: 'permission_asked',
        payload: { permission: basePerm({ id: 'p1', loading: false, resources: ['pytest -q'] }) },
      },
    ])!
    assert.equal(snap1.permissions[0].loading, false)
    assert.deepEqual(snap1.permissions[0].resources, ['pytest -q'])

    const snap2 = reconcileOpenCodeSnapshot(snap1, {
      ...snap1,
      permissions: [basePerm({ id: 'p1', loading: false, resources: ['pytest -q'], truncated: true })],
    })
    assert.notEqual(snap2, snap1)
    assert.equal(snap2.permissions[0].truncated, true)
  })
})

describe('Stale-revision write guards and UI source contracts (bd-8qy9z)', () => {
  it('detects SSE background revision changes across queue and board snapshots', () => {
    const queueItems: QueueItem[] = [
      {
        id: 'bd-1',
        section: 'NEEDS YOU',
        needs_you: true,
        title: 'bd-1',
        subtitle: 'Approve deploy',
        detail: 'P1',
        updated_at: '2026-12-14T10:00:00Z',
      },
    ]
    const qRev = extractQueueItemRevision(queueItems, 'bd-1')
    assert.deepEqual(qRev, { updatedAt: '2026-12-14T10:00:00Z', needsYou: true })

    const board = {
      focus_title: 'IN PROGRESS',
      focus_mode: '',
      leads_mode: '',
      focus_now: [],
      leads: [],
      specs: [],
      triage: [],
      triage_old: [],
      triage_cap: 20,
      closed: [],
      activity: [],
      all_issues: [
        {
          id: 'bd-1',
          title: 'Approve deploy',
          status: 'in_progress',
          human_status: 'In progress',
          priority: 1,
          assignee: 'lead-ops',
          updated_at: '2026-12-14T10:05:00Z',
        },
      ],
      lanes: [],
      internals: { version: '0.8.0', demo: true },
      as_of: '2026-12-14T10:05:00Z',
    } as BoardResponse

    const bRev = extractBoardIssueRevision(board, 'bd-1')
    assert.deepEqual(bRev, {
      updatedAt: '2026-12-14T10:05:00Z',
      status: 'in_progress',
      assignee: 'lead-ops',
    })

    const unchanged = detectStaleRevision({
      capturedUpdatedAt: '2026-12-14T10:05:00Z',
      liveUpdatedAt: bRev?.updatedAt,
      capturedStatus: 'in_progress',
      liveStatus: bRev?.status,
      capturedAssignee: 'lead-ops',
      liveAssignee: bRev?.assignee,
    })
    assert.equal(unchanged.stale, false)

    const changed = detectStaleRevision({
      capturedUpdatedAt: '2026-12-14T10:00:00Z',
      liveUpdatedAt: bRev?.updatedAt,
      capturedStatus: 'open',
      liveStatus: bRev?.status,
      capturedAssignee: '',
      liveAssignee: bRev?.assignee,
    })
    assert.equal(changed.stale, true)
    assert.match(changed.reason, /Updated in the background/)

    const answeredElsewhere = detectStaleRevision({
      capturedUpdatedAt: '2026-12-14T10:00:00Z',
      liveUpdatedAt: '2026-12-14T10:00:00Z',
      capturedNeedsYou: true,
      liveNeedsYou: false,
    })
    assert.equal(answeredElsewhere.stale, true)
  })

  it('includes optional expected_updated_at and force in canonical Bead action payloads without breaking defaults', () => {
    assert.deepEqual(buildBeadActionCanonicalPayload({ action: 'close', reason: 'Done' }), {
      action: 'close',
      reason: 'Done',
    })
    assert.deepEqual(
      buildBeadActionCanonicalPayload({
        action: 'set_priority',
        priority: 0,
        expected_updated_at: '2026-12-14T10:00:00Z',
        force: true,
      }),
      {
        action: 'set_priority',
        priority: 0,
        expected_updated_at: '2026-12-14T10:00:00Z',
        force: true,
      },
    )
  })

  it('verifies UI components wire fail-closed permissions, Esc close-only, 1/N stepping, and stale-revision guards', () => {
    const srcRoot = path.resolve(import.meta.dirname, '../src')
    const paneSrc = readFileSync(path.join(srcRoot, 'components/OpenCodeSessionPane.tsx'), 'utf8')
    const askSrc = readFileSync(path.join(srcRoot, 'components/AskView.tsx'), 'utf8')
    const detailSrc = readFileSync(path.join(srcRoot, 'components/IssueDetailModal.tsx'), 'utf8')
    const dialogsSrc = readFileSync(path.join(srcRoot, 'dialogs/ActionDialogs.tsx'), 'utf8')

    assert.match(paneSrc, /evaluateOpenCodePermission/)
    assert.match(paneSrc, /data-testid="oc-perm-stepper"/)
    assert.match(paneSrc, /data-testid="oc-perm-copy"/)
    assert.match(paneSrc, /data-testid="oc-perm-elevated"/)
    assert.match(paneSrc, /data-testid="oc-perm-blocked-reason"/)
    assert.match(paneSrc, /setPermCollapsed\(true\)/)

    assert.match(askSrc, /data-testid="ask-stepper"/)
    assert.match(askSrc, /sticky top-0/)
    assert.equal((askSrc.match(/max-sm:size-\[36px\]/g) || []).length, 2, 'both Prev and Next chevrons keep 36px phone tap targets')
    assert.match(askSrc, /data-testid="ask-stale-banner"/)
    assert.match(askSrc, /data-testid="ask-stale-guard"/)
    assert.match(askSrc, /expectedUpdatedAt/)

    assert.match(detailSrc, /data-testid=\{staleConflict \? 'issue-stale-guard' : 'issue-stale-banner'\}/)
    assert.match(detailSrc, /expected_updated_at/)
    assert.match(detailSrc, /Overwrite anyway/)

    assert.match(dialogsSrc, /data-testid="park-defer-stale-guard"/)
    assert.match(dialogsSrc, /data-testid="dismiss-stale-guard"/)
  })
})
