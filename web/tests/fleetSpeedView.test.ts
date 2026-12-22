import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { loadTsx } from './helpers/loadTsx.ts'
import type { ShippingSpeedResponse } from '../src/types.ts'

const { FleetSpeedView } = (await loadTsx('src/views/FleetSpeedView.tsx')) as Record<string, (props: never) => unknown>

const fixture = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, '../../amaryl/fixtures/demo_shipping_speed.json'), 'utf8'),
) as ShippingSpeedResponse['snapshot']

const response = (snapshot: ShippingSpeedResponse['snapshot'], window = '24h'): ShippingSpeedResponse => ({
  available: true,
  reason: null,
  window,
  snapshot,
  window_rollup: snapshot?.windows?.[window] ?? null,
})

const render = (data: ShippingSpeedResponse, extra: Record<string, unknown> = {}): string =>
  renderToStaticMarkup(
    createElement(FleetSpeedView as never, {
      data,
      window: '24h',
      loading: false,
      refreshing: false,
      error: null,
      onChangeWindow: () => {},
      onRefresh: () => {},
      ...extra,
    } as never),
  )

describe('Fleet speed repo labels honour a lead display_name (display only)', () => {
  // The per-repo list lives on the waterfall panel.
  const firstRepo = (): string => {
    const prim = (response(fixture).snapshot?.primitives as Record<string, { repos?: unknown }>)?.waterfall
    return String((prim?.repos as Array<{ repo: string }> | undefined)?.[0]?.repo ?? '')
  }

  it('labels a renamed lead with its display name, and leaves other repos untouched', () => {
    const repo = firstRepo()
    assert.ok(repo, 'the fixture has at least one repo')
    const plain = render(response(fixture))
    const leads = [
      { slug: repo, lead: repo, repo, status: 'idle', summary: '', age: '', display_name: 'Shipping Speed Demo' },
    ]
    const renamed = render(response(fixture), { leads })
    assert.match(renamed, /Shipping Speed Demo/)
    assert.doesNotMatch(plain, /Shipping Speed Demo/, 'without leads, nothing changes')
    // The title attribute (and the React key) keep the canonical repo; the display name is text only.
    const titles = [...renamed.matchAll(/<span class="min-w-0 max-w-\[12rem\][^>]*title="([^"]+)"/g)].map((m) => m[1])
    assert.ok(titles.includes(repo), 'the title attribute keeps the canonical repo')
    assert.ok(!titles.includes('Shipping Speed Demo'), 'the display name is never a key or title')
  })
})

describe('FleetSpeedView renders the live dx-shipping-speed shape cleanly', () => {
  it('renders all five panels with dict source_errors, object synthetic wakes and bead_id thrashing beads', () => {
    const html = render(response(fixture))
    for (const name of ['waterfall', 'ci_burn', 'queue_capacity', 'friction', 'control_plane']) {
      assert.match(html, new RegExp(`data-speed-panel="${name}"`), `panel ${name}`)
    }
    // dict source_errors: rendered in the header and safely keyed for worker_db
    assert.match(html, /source: worker_db: missing/)
    assert.match(html, /Worker tool errors are unknown: the worker DB source is unavailable\./)
    // object top_synthetic_wakes: count + top_sessions[{session,count}]
    assert.match(html, /6 <span[^>]*>wakes<\/span>/)
    assert.match(html, /lead-one/)
    assert.match(html, /lead-two/)
    // top_thrashing_beads: bead_id, not the old blank bead field
    assert.match(html, /bead-alpha/)
    assert.match(html, /bead-beta/)
    assert.match(html, />14</)
    assert.doesNotMatch(html, /\bNaN\b/)
  })

  it('still renders the legacy array shapes without throwing', () => {
    const legacy = structuredClone(fixture)
    legacy!.primitives.friction.source_errors = ['worker_db'] as never
    legacy!.primitives.friction.top_synthetic_wakes = [
      { total: 6, sessions: [{ ref: 'lead-one', count: 4 }] },
    ] as never
    legacy!.primitives.friction.top_thrashing_beads = [{ bead: 'bead-legacy', score: 11 }] as never
    const html = render(response(legacy))
    assert.match(html, /source: worker_db/)
    assert.match(html, /lead-one/)
    assert.match(html, /bead-legacy/)
  })

  it('degrades malformed list objects to an empty/no-data state instead of throwing', () => {
    const malformed = structuredClone(fixture)
    malformed!.primitives.friction.top_blocking_shells = { nope: true } as never
    malformed!.primitives.friction.top_anomalies = { nope: true } as never
    malformed!.primitives.friction.top_thrashing_beads = { nope: true } as never
    malformed!.primitives.friction.top_synthetic_wakes = { count: null, top_sessions: [] } as never
    malformed!.primitives.ci_burn.top_workflows = { nope: true } as never
    malformed!.primitives.ci_burn.slowest_steps = { nope: true } as never
    malformed!.primitives.control_plane.units = { nope: true } as never
    const html = render(response(malformed))
    assert.match(html, /No blocking shell patterns recorded\./)
    assert.match(html, /No anomalies recorded\./)
    assert.match(html, /No thrashing beads recorded\./)
    assert.match(html, /No CI runs sampled in this window\./)
    assert.match(html, /No green-run step timings sampled in this window\./)
  })
})
