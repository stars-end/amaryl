/**
 * Active session schedules in the agy session pane: cadence in plain words,
 * relative next-run time, runs left, last status, and the confirm-then-cancel
 * row markup. Only active schedules are listed.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  activeSchedules,
  formatScheduleCadence,
  formatScheduleLastStatus,
  formatScheduleNextRun,
  formatScheduleRunsLeft,
  scheduleRows,
  type AgySchedule,
} from '../src/views/agySchedulesModel.ts'
import { loadTsx } from './helpers/loadTsx.ts'

const { AgySchedulesList } = (await loadTsx('src/components/AgySchedules.tsx')) as {
  AgySchedulesList: (p: never) => unknown
}

const read = (p: string) => readFileSync(fileURLToPath(new URL(`../src/${p}`, import.meta.url)), 'utf-8')

const T0_MS = Date.parse('2026-06-01T12:00:00Z')
const T0_S = Math.floor(T0_MS / 1000)

function sched(over: Partial<AgySchedule> = {}): AgySchedule {
  return {
    id: 1,
    target: 'repo-a:agy',
    name: 'Nightly review',
    prompt: 'Review open work',
    kind: 'every',
    spec: '15m',
    tz: 'UTC',
    max_runs: null,
    runs_completed: 0,
    expires_at: null,
    next_run_at: T0_S + 15 * 60,
    last_run_at: null,
    last_status: '',
    status: 'active',
    created_at: T0_S - 3600,
    created_by: 'api',
    ...over,
  }
}

describe('agy schedule cadence formatting', () => {
  it('renders every-durations in plain words', () => {
    assert.equal(formatScheduleCadence(sched({ kind: 'every', spec: '15m' })), 'every 15 min')
    assert.equal(formatScheduleCadence(sched({ kind: 'every', spec: '1h' })), 'every 1 hour')
    assert.equal(formatScheduleCadence(sched({ kind: 'every', spec: '90m' })), 'every 1 hour 30 min')
    assert.equal(formatScheduleCadence(sched({ kind: 'every', spec: '2d' })), 'every 2 days')
  })

  it('renders cron as the raw expression and once in words', () => {
    assert.equal(formatScheduleCadence(sched({ kind: 'cron', spec: '*/5 * * * *' })), '*/5 * * * *')
    assert.equal(formatScheduleCadence(sched({ kind: 'once', spec: 'in 1h' })), 'once in 1 hour')
  })

  it('falls back to the raw spec when an every-duration cannot be parsed', () => {
    assert.equal(formatScheduleCadence(sched({ kind: 'every', spec: 'weird' })), 'every weird')
  })

  it("renders a once-at spec as the viewer's local time, never a raw ISO stamp", () => {
    // A rescued native one-shot is stored as `at <ISO UTC>`; show when it fires, locally.
    const at = Date.parse('2026-06-01T12:00:00Z')
    const sameDay = formatScheduleCadence(
      sched({ kind: 'once', spec: 'at 2026-06-01T12:00:00Z' }),
      new Date(at - 60 * 60 * 1000),
    )
    // The wall-clock reading of that instant in this process's timezone, hour and minute.
    const expectedTime = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    assert.equal(sameDay, `once at ${expectedTime}`)
    assert.doesNotMatch(sameDay, /T\d\d:\d\d:\d\dZ/)
    // On another day than "now", the date is part of the cadence.
    const otherDay = formatScheduleCadence(
      sched({ kind: 'once', spec: 'at 2026-06-01T12:00:00Z' }),
      new Date(Date.parse('2026-08-15T09:00:00Z')),
    )
    assert.match(otherDay, /^once at [A-Z][a-z]{2}, [A-Z][a-z]{2} \d+ .*(AM|PM)$/)
    // A time that cannot be read is shown as written rather than hidden.
    assert.equal(
      formatScheduleCadence(sched({ kind: 'once', spec: 'at not-a-time' })),
      'once at not-a-time',
    )
  })
})

describe('agy schedule row fields', () => {
  it('formats next_run_at as a relative time', () => {
    assert.equal(formatScheduleNextRun(T0_S + 15 * 60, T0_MS), 'in 15 min')
    assert.equal(formatScheduleNextRun(T0_S + 2 * 3600, T0_MS), 'in 2 hours')
    assert.equal(formatScheduleNextRun(T0_S + 86400, T0_MS), 'in 1 day')
    assert.equal(formatScheduleNextRun(T0_S - 5, T0_MS), 'due now')
    assert.equal(formatScheduleNextRun(null, T0_MS), '—')
  })

  it('shows runs left only when max_runs is set', () => {
    assert.equal(formatScheduleRunsLeft(sched({ max_runs: 3, runs_completed: 1 })), '2 runs left')
    assert.equal(formatScheduleRunsLeft(sched({ max_runs: 1, runs_completed: 0 })), '1 run left')
    assert.equal(formatScheduleRunsLeft(sched({ max_runs: null, runs_completed: 4 })), '')
  })

  it('shows the last status, or never run', () => {
    assert.equal(formatScheduleLastStatus(sched({ last_status: 'fired' })), 'fired')
    assert.equal(formatScheduleLastStatus(sched({ last_status: '' })), 'never run')
  })

  it('lists only active schedules and builds display rows', () => {
    const active = [
      sched({ id: 1, name: 'Every 15', kind: 'every', spec: '15m', max_runs: 3, runs_completed: 1, last_status: 'fired' }),
      sched({ id: 2, name: 'Cron job', kind: 'cron', spec: '0 9 * * 1-5', next_run_at: T0_S + 3600 }),
    ]
    const completed = sched({ id: 3, name: 'Finished', status: 'completed' })
    assert.deepEqual(activeSchedules([...active, completed]).map((s) => s.id), [1, 2])
    const rows = scheduleRows([...active, completed], T0_MS)
    assert.deepEqual(rows.map((r) => [r.id, r.name, r.cadence, r.runsLeft, r.lastStatus]), [
      [1, 'Every 15', 'every 15 min', '2 runs left', 'fired'],
      [2, 'Cron job', '0 9 * * 1-5', '', 'never run'],
    ])
  })

  it('falls back to the prompt text for an unnamed schedule', () => {
    const prompt =
      'Investigate every open pull request across the workspace, summarize all review comments, and prepare a prioritized triage plan'
    assert.equal(scheduleRows([sched({ id: 7, name: '', prompt })], T0_MS)[0].name, prompt)
    assert.equal(scheduleRows([sched({ id: 8, name: '   ', prompt: '  Do the thing  ' })], T0_MS)[0].name, 'Do the thing')
    assert.equal(scheduleRows([sched({ id: 9, name: '', prompt: '' })], T0_MS)[0].name, 'Schedule 9')
  })
})

describe('agy schedules list markup', () => {
  it('renders nothing when the session has no active schedules', () => {
    const html = renderToStaticMarkup(
      createElement(AgySchedulesList as never, {
        rows: [],
        confirmingId: null,
        busyId: null,
        error: '',
        onAskCancel: () => {},
        onKeep: () => {},
        onConfirmCancel: () => {},
      }),
    )
    assert.equal(html, '')
  })

  it('shows each active schedule row with name, cadence, next run, runs left, last status and Cancel', () => {
    const rows = scheduleRows(
      [
        sched({ id: 1, name: 'Every 15', max_runs: 3, runs_completed: 1, last_status: 'fired' }),
        sched({ id: 2, name: 'Cron job', kind: 'cron', spec: '0 9 * * 1-5', next_run_at: T0_S + 3600 }),
      ],
      T0_MS,
    )
    const html = renderToStaticMarkup(
      createElement(AgySchedulesList as never, {
        rows,
        confirmingId: null,
        busyId: null,
        error: '',
        onAskCancel: () => {},
        onKeep: () => {},
        onConfirmCancel: () => {},
      }),
    )
    assert.match(html, /data-testid="agy-schedules"/)
    assert.match(html, /data-testid="agy-schedule-row"/)
    assert.match(html, /Every 15/)
    assert.match(html, /every 15 min/)
    assert.match(html, /in 15 min/)
    assert.match(html, /2 runs left/)
    assert.match(html, /fired/)
    assert.match(html, /Cron job/)
    assert.match(html, /0 9 \* \* 1-5/)
    assert.match(html, /in 1 hour/)
    assert.match(html, /never run/)
    assert.match(html, />Cancel</)
    assert.match(html, /max-sm:h-9/)
    assert.match(html, /max-sm:px-3/)
  })

  it('renders an inline confirmation instead of cancelling on the first click', () => {
    const rows = scheduleRows([sched({ id: 1, name: 'Every 15' })], T0_MS)
    const html = renderToStaticMarkup(
      createElement(AgySchedulesList as never, {
        rows,
        confirmingId: 1,
        busyId: null,
        error: '',
        onAskCancel: () => {},
        onKeep: () => {},
        onConfirmCancel: () => {},
      }),
    )
    assert.match(html, /data-testid="agy-schedule-confirm"/)
    assert.match(html, /Confirm cancel/)
    assert.match(html, />Keep</)
    assert.match(html, /data-testid="agy-schedule-confirm-question"/)
    assert.match(html, /max-sm:h-9/)
    assert.match(html, /max-sm:min-h-\[36px\]/)
    assert.match(html, /max-sm:px-3/)
    assert.match(html, /max-sm:gap-2/)
    assert.match(html, /bg-\[var\(--risk-bg\)\]/)
    assert.doesNotMatch(html, /ml-auto flex shrink-0/)
  })

  it('truncates a long unnamed prompt in the confirm question and falls back to it', () => {
    const prompt =
      'Investigate every open pull request across the workspace, summarize all review comments, list every failing CI check, and prepare a prioritized triage plan'
    const rows = scheduleRows([sched({ id: 7, name: '', prompt })], T0_MS)
    const html = renderToStaticMarkup(
      createElement(AgySchedulesList as never, {
        rows,
        confirmingId: 7,
        busyId: null,
        error: '',
        onAskCancel: () => {},
        onKeep: () => {},
        onConfirmCancel: () => {},
      }),
    )
    assert.match(html, /Investigate every open pull request/)
    const question = html.match(/<span[^>]*data-testid="agy-schedule-confirm-question"[^>]*>/)?.[0] || ''
    assert.ok(question, 'confirm question element is rendered')
    assert.match(question, /truncate/)
    assert.match(question, /min-w-0/)
    assert.match(question, /max-w-full/)
  })

  it('the pane wires fetch + passkey cancel and the confirm gate', () => {
    const src = read('components/AgySchedules.tsx')
    assert.match(src, /getAgySchedules\(target\)/)
    assert.match(src, /cancelAgySchedule\(/)
    assert.match(src, /onAskCancel\(row\.id\)/)
    assert.match(src, /setConfirmingId\(/)
    assert.match(src, /AgySchedules/)
    const api = read('api.ts')
    assert.match(api, /\/api\/sessions\/\$\{encodeURIComponent\(target\)\}\/schedules/)
    assert.match(api, /schedule_cancel/)
    assert.match(api, /\/api\/schedules\/\$\{/)
    const pane = read('components/AgySessionPane.tsx')
    assert.match(pane, /<AgySchedules target=\{target\} reloadKey=\{reloadKey\} revision=\{schedulesRevision\} \/>/)
  })

  it('a schedule rescued mid-session shows up without a manual reload', () => {
    // The daemon broadcasts `schedules_changed` on the target stream when it moves a native
    // schedule into the durable store; the list must refetch when that arrives.
    const stream = read('hooks/useAgySessionStream.ts')
    assert.match(stream, /addEventListener\('schedules_changed'/)
    assert.match(stream, /schedulesRevision/)
    const src = read('components/AgySchedules.tsx')
    assert.match(src, /revision\??: number/)
    // The fetch effect refetches on the revision ...
    assert.match(src, /getAgySchedules\(target\)[\s\S]*?\}, \[target, reloadKey, revision\]\)/)
    // ... while the confirm-reset effect is keyed on the session/view alone, so a
    // change-driven refetch refreshes the rows without dismissing a confirmation.
    assert.match(src, /\}, \[target, reloadKey\]\)/)
    const pane = read('components/AgySessionPane.tsx')
    assert.match(pane, /schedulesRevision,\s*\n?\s*\} = useAgySessionStream\(/)
  })
})
