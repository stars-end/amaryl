import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { loadTsx } from './helpers/loadTsx.ts'
import { fleetUsageFixture } from '../e2e/fleetUsageFixture.mjs'

const { FleetUsageView } = (await loadTsx('src/views/FleetUsageView.tsx')) as Record<
  string,
  (props: never) => unknown
>
const model = (await loadTsx('src/views/fleetUsageModel.ts')) as Record<string, any>

/** Pinned clock for the pure model tests; the view renders against the real clock. */
const NOW = Date.parse('2026-12-22T12:00:00Z')
const render = (data: unknown) =>
  renderToStaticMarkup(
    createElement(FleetUsageView as never, {
      data,
      loading: false,
      error: null,
      onRetry: () => {},
    } as never),
  )

const pill = (p: any) => ({
  id: p.id,
  label: p.label,
  status: p.status,
  reason: p.reason,
  text: p.text,
  tone: p.tone,
  depth: p.depth,
})

describe('fleetUsageModel: routing pools & overflow chains', () => {
  it('builds one row per group with routing mode, notes and ordered hop pills', () => {
    const view = model.buildRoutingPoolsModel(fleetUsageFixture(NOW), NOW)
    assert.equal(view.show, true)
    assert.deepEqual(
      view.rows.map((row: any) => row.id),
      ['studio-flash', 'studio-worker', 'studio-long-hop'],
    )
    const flash = view.rows[0]
    assert.equal(flash.name, 'Studio Flash')
    assert.equal(flash.routing, 'order')
    assert.equal(flash.affinity, 'session')
    assert.equal(flash.modeLabel, 'order · session')
    assert.equal(flash.note, 'Primary fast lane')
    assert.equal(flash.tone, 'live')
    assert.equal(flash.activeLabel, 'Gemini')
    assert.equal(flash.summaryLabel, 'serving · Gemini')
    assert.deepEqual(flash.hops.map(pill), [
      {
        id: 'fireworks-nexus',
        label: 'Fireworks Nexus',
        status: 'skipped',
        reason: 'locked_out',
        text: 'locked out · resets 2h',
        tone: 'attn',
        depth: 0,
      },
      {
        id: 'commandcode',
        label: 'CommandCode',
        status: 'skipped',
        reason: 'exhausted',
        text: 'exhausted · 0% left',
        tone: 'muted',
        depth: 0,
      },
      {
        id: 'kiro',
        label: 'Kiro',
        status: 'skipped',
        reason: 'resting',
        text: 'resting · lifts 42m',
        tone: 'attn',
        depth: 0,
      },
      {
        id: 'gemini',
        label: 'Gemini',
        status: 'serving',
        reason: '',
        text: 'serving · 79% left',
        tone: 'live',
        depth: 0,
      },
      {
        id: 'copilot',
        label: 'Copilot',
        status: 'overflow',
        reason: '',
        text: 'overflow standby · unlimited',
        tone: 'muted',
        depth: 0,
      },
      {
        id: 'harbor-tail',
        label: 'Harbor Tail',
        status: 'overflow',
        reason: '',
        text: 'overflow standby',
        tone: 'muted',
        depth: 0,
      },
    ])
  })

  it('expands nested group hops into depth-tagged children', () => {
    const view = model.buildRoutingPoolsModel(fleetUsageFixture(NOW), NOW)
    const worker = view.rows[1]
    assert.equal(worker.modeLabel, 'weight · session')
    assert.equal(worker.activeLabel, 'Studio Flash')
    assert.deepEqual(
      worker.hops.map((h: any) => [h.id, h.status, h.text, h.depth]),
      [
        ['group/studio-flash', 'serving', 'serving', 0],
        ['group/studio-lean', 'overflow', 'overflow standby', 0],
        ['quiet-relay', 'overflow', 'overflow standby', 0],
      ],
    )
    const nestedFlash = worker.hops[0]
    assert.equal(nestedFlash.children.length, 6)
    assert.deepEqual(
      nestedFlash.children.map(pill),
      view.rows[0].hops.map((h: any) => ({ ...pill(h), depth: 1 })),
    )
    const nestedLean = worker.hops[1]
    assert.deepEqual(
      nestedLean.children.map((h: any) => [h.id, h.status, h.text, h.tone, h.depth]),
      [
        ['sail/demo-max', 'skipped', 'locked out · resets 2h', 'attn', 1],
        ['harbor-tail', 'serving', 'serving', 'live', 1],
        ['copilot', 'overflow', 'overflow standby · unlimited', 'muted', 1],
      ],
    )
  })

  it('keeps unavailable overflow hops labelled with their reason', () => {
    const data = fleetUsageFixture(NOW)
    data.routing_pools.groups[0].hops[4] = {
      ...data.routing_pools.groups[0].hops[4],
      status: 'overflow',
      reason: 'exhausted',
      health: 'exhausted',
      left_pct: 0,
    }
    const view = model.buildRoutingPoolsModel(data, NOW)
    assert.equal(view.rows[0].hops[4].text, 'overflow standby · exhausted')
    assert.equal(view.rows[0].hops[4].tone, 'muted')
  })

  it('marks a group with no serving hop as attention tone', () => {
    const data = fleetUsageFixture(NOW)
    data.routing_pools.groups[0].hops = data.routing_pools.groups[0].hops
      .filter((h: any) => h.status === 'skipped')
      .map((h: any) => ({ ...h, status: 'skipped' }))
    const view = model.buildRoutingPoolsModel(data, NOW)
    assert.equal(view.rows[0].tone, 'attn')
    assert.equal(view.rows[0].activeLabel, '')
    assert.equal(view.rows[0].summaryLabel, 'no available hop')
  })

  it('hides when routing_pools is absent or carries no groups', () => {
    const empty = fleetUsageFixture(NOW)
    delete empty.routing_pools
    assert.deepEqual(model.buildRoutingPoolsModel(empty, NOW), { rows: [], show: false })
    const noGroups = fleetUsageFixture(NOW)
    noGroups.routing_pools = { available: false, configured: false, groups: [] }
    assert.deepEqual(model.buildRoutingPoolsModel(noGroups, NOW), { rows: [], show: false })
  })

  it('never renders a group or hop address', () => {
    const data = fleetUsageFixture(NOW)
    data.routing_pools.groups[0].hops.push({
      ...data.routing_pools.groups[0].hops[3],
      id: 'relay@someone@example.com',
      label: 'relay@someone@example.com',
    })
    data.routing_pools.groups.push({
      ...data.routing_pools.groups[0],
      id: 'leak@example.com',
      name: 'leak@example.com',
    })
    const view = model.buildRoutingPoolsModel(data, NOW)
    assert.deepEqual(
      view.rows.map((row: any) => row.id),
      ['studio-flash', 'studio-worker', 'studio-long-hop'],
    )
    assert.equal(view.rows[0].hops.length, 6)
    assert.doesNotMatch(render(data), /someone\.example\.com|leak@example\.com/)
  })
})

describe('FleetUsageView: Routing Pools & Overflow Chains card', () => {
  it('renders the card between Capacity and LLM Quotas with all group rows and pills', () => {
    const html = render(fleetUsageFixture())
    const cardAt = html.indexOf('data-card="routing-pools"')
    assert.ok(cardAt >= 0, 'routing pools card missing')
    assert.ok(html.indexOf('data-card="capacity"') < cardAt, 'card sits after Capacity')
    assert.ok(cardAt < html.indexOf('data-card="llm-logins"'), 'card sits before LLM Quotas')
    const card = html.slice(cardAt, html.indexOf('data-card="llm-logins"'))
    for (const text of [
      'Routing Pools &amp; Overflow Chains',
      'data-testid="routing-pools-card"',
      'data-routing-group="studio-flash"',
      'data-routing-group="studio-worker"',
      'Studio Flash',
      'Studio Worker',
      'order · session',
      'weight · session',
      'Primary fast lane',
      'serving · 79% left',
      'locked out · resets 2h',
      'exhausted · 0% left',
      'resting · lifts 42m',
      'overflow standby · unlimited',
      'overflow standby',
      'data-hop-id="group/studio-flash"',
      'data-hop-id="group/studio-lean"',
      'data-hop-id="sail/demo-max"',
      'data-hop-depth="1"',
    ]) {
      assert.ok(card.includes(text), `routing card missing "${text}"`)
    }
    assert.equal((card.match(/data-testid="routing-hop-pill"/g) || []).length > 10, true)
    assert.doesNotMatch(card, /@/)
  })

  it('wraps a long active-hop label instead of forcing the header badge past the card', () => {
    const html = render(fleetUsageFixture())
    const rowAt = html.indexOf('data-routing-group="studio-long-hop"')
    assert.ok(rowAt >= 0, 'long-model group row missing')
    const row = html.slice(rowAt, html.indexOf('data-card="llm-logins"'))
    const badgeAt = row.indexOf('data-testid="routing-active-summary"')
    assert.ok(badgeAt >= 0, 'long-model active summary badge missing')
    const badgeTag = row.slice(row.lastIndexOf('<span', badgeAt), row.indexOf('>', badgeAt) + 1)
    // The base badge is `w-fit shrink-0 whitespace-nowrap`; without a cap a long
    // model id pushes the badge ~207px past the card edge on a 390px phone.
    for (const cls of ['max-w-full', 'whitespace-normal', 'break-words']) {
      assert.ok(badgeTag.includes(cls), `active summary badge missing "${cls}": ${badgeTag}`)
    }
    // The full label stays readable and is repeated in the tooltip.
    const longId = 'lakeshore-quarry-ultra-long-context-reasoner-preview-2026-12-22-extended-thinking'
    assert.ok(row.includes(`serving · Lakeshore Quarry · ${longId}`), 'long active hop label was cut')
    assert.ok(badgeTag.includes(`title="Active hop: serving · Lakeshore Quarry · ${longId}"`), 'badge tooltip missing the full label')
    const pillAt = row.indexOf('data-testid="routing-hop-pill"')
    const pillTag = row.slice(row.lastIndexOf('<span', pillAt), row.indexOf('>', pillAt) + 1)
    for (const cls of ['max-w-full', 'min-w-0', 'whitespace-normal', 'break-words', 'rounded-full']) {
      assert.ok(pillTag.includes(cls), `hop pill missing "${cls}": ${pillTag}`)
    }
  })

  it('is opt-in: no card when the backend sends no routing groups', () => {
    const noBlock = fleetUsageFixture()
    delete noBlock.routing_pools
    assert.doesNotMatch(render(noBlock), /data-card="routing-pools"|Routing Pools/)
    const empty = fleetUsageFixture()
    empty.routing_pools = { available: false, configured: false, groups: [] }
    assert.doesNotMatch(render(empty), /data-card="routing-pools"|Routing Pools/)
  })
})
