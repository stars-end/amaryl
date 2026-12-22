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
/** Text of the element with `testid`, by slicing between that marker and the next testid / card end. */
const slice = (html: string, startMarker: string, endMarker: string) => {
  const from = html.indexOf(startMarker)
  assert.ok(from >= 0, `missing ${startMarker}`)
  const to = html.indexOf(endMarker, from + startMarker.length)
  return html.slice(from, to < 0 ? undefined : to)
}

describe('fleetUsageModel: pay-as-you-go & overflow provider traffic', () => {
  it('lists only providers without quota bars in the pay-as-you-go section', () => {
    const view = model.buildProviderTrafficModel(fleetUsageFixture(NOW), NOW)
    assert.deepEqual(
      view.payg.map((row: any) => row.id),
      ['sail', 'harbor-tail', 'quiet-relay'],
    )
    // Locked out first, then by traffic; providers with quota bars are never repeated here.
    for (const id of ['claude', 'openai', 'fireworks-nexus']) {
      assert.ok(!view.payg.some((row: any) => row.id === id), `${id} has a quota card`)
      assert.ok(view.byId.get(id), `${id} still gets its 24h chips`)
    }
    // Quota cards without a traffic row (Vercel, Copilot) get no chips and no fake zero row.
    assert.equal(view.byId.has('vercel'), false)
    assert.equal(view.byId.has('copilot'), false)
    assert.equal(view.showPayg, true)
    assert.equal(view.partial, false)
  })

  it('sums input + cache-read + output tokens and formats compact chips', () => {
    const view = model.buildProviderTrafficModel(fleetUsageFixture(NOW), NOW)
    const fireworks = view.byId.get('fireworks-nexus')
    assert.equal(fireworks.tokens, 88_400_000 + 61_200_000 + 2_950_000)
    assert.deepEqual(
      fireworks.chips.map((chip: any) => chip.text),
      ['16.5K calls', '153M tok', '97×429', '14 err'],
    )
    const harbor = view.byId.get('harbor-tail')
    assert.deepEqual(
      harbor.chips.map((chip: any) => chip.text),
      ['143 calls', '864K tok'],
    )
    // An idle provider still shows a zero-call chip so the row reads as "configured, not busy".
    assert.deepEqual(
      view.byId.get('quiet-relay').chips.map((chip: any) => chip.text),
      ['0 calls'],
    )
  })

  it('derives a status label, detail and tone per provider status', () => {
    const view = model.buildProviderTrafficModel(fleetUsageFixture(NOW), NOW)
    assert.deepEqual(pick(view.byId.get('sail')), {
      statusLabel: 'locked out',
      statusDetail: 'resets in 2h',
      tone: 'risk',
      authLabel: 'api key',
    })
    assert.deepEqual(pick(view.byId.get('harbor-tail')), {
      statusLabel: 'active',
      statusDetail: 'last served 38m ago',
      tone: 'live',
      authLabel: 'api key',
    })
    assert.deepEqual(pick(view.byId.get('quiet-relay')), {
      statusLabel: 'idle',
      statusDetail: 'no calls in 24h',
      tone: 'muted',
      authLabel: 'api key',
    })
    const resting = model.providerTrafficRow(
      { ...fleetUsageFixture(NOW).provider_traffic.items[2], id: 'quill', label: 'Quill', auth: 'subscription', status: 'resting', status_until: '2026-12-22T12:42:00Z' },
      NOW,
    )
    assert.deepEqual(pick(resting), { statusLabel: 'resting', statusDetail: 'lifts in 42m', tone: 'attn', authLabel: 'subscription' })
  })

  it('never renders a provider whose id or label is an address, or that is disabled', () => {
    const data = fleetUsageFixture(NOW)
    data.provider_traffic.items.push(
      { ...data.provider_traffic.items[4], id: 'relay@someone@example.com', label: 'relay@someone@example.com' },
      { ...data.provider_traffic.items[4], id: 'retired-bucket', label: 'Retired Bucket', enabled: false },
    )
    const view = model.buildProviderTrafficModel(data, NOW)
    assert.deepEqual(
      view.payg.map((row: any) => row.id),
      ['sail', 'harbor-tail', 'quiet-relay'],
    )
    assert.doesNotMatch(render(data), /someone\.example\.com|Retired Bucket/)
  })

  it('returns an empty model when the backend sends no provider_traffic', () => {
    const view = model.buildProviderTrafficModel({ gateway: { providers: [] }, agy: { groups: [] } }, NOW)
    assert.equal(view.payg.length, 0)
    assert.equal(view.showPayg, false)
    assert.equal(view.byId.size, 0)
  })
})

function pick(row: any) {
  const { statusLabel, statusDetail, tone, authLabel } = row
  return { statusLabel, statusDetail, tone, authLabel }
}

describe('FleetUsageView: Pay-as-you-go & Overflow', () => {
  it('renders the sub-section inside the LLM Quotas card, after the quota providers', () => {
    const html = render(fleetUsageFixture())
    const card = slice(html, 'data-card="llm-logins"', '</Card>')
    assert.match(card, /data-testid="payg-traffic"/)
    assert.match(card, /Pay-as-you-go &amp; Overflow/)
    const quotasAt = card.indexOf('Provider Quotas (% left)')
    const paygAt = card.indexOf('data-testid="payg-traffic"')
    assert.ok(quotasAt > 0 && paygAt > quotasAt, 'the pay-as-you-go list follows the quota bars')
    const section = slice(html, 'data-testid="payg-traffic"', 'Logins &amp; Session Health')
    for (const text of ['Sail', 'Harbor Tail', 'Quiet Relay', 'api key', '9.3K calls', '163×429', 'last served 38m ago', 'no calls in 24h']) {
      assert.ok(section.includes(text), `payg section missing "${text}"`)
    }
    assert.match(section, /resets in 2h/)
    // No percentage bars in the pay-as-you-go list: these providers have no quota API.
    assert.doesNotMatch(section, /% left|data-testid="provider-lockout"/)
  })

  it('puts 24h chips on every quota-backed provider card', () => {
    const html = render(fleetUsageFixture())
    // Chips inside the quota list only (the pay-as-you-go rows below render the same chip group).
    const quotas = html.slice(0, html.indexOf('data-testid="payg-traffic"'))
    const ids = [...quotas.matchAll(/data-testid="provider-traffic-chips"[^>]*data-provider="([^"]+)"/g)].map((m) => m[1]).sort()
    assert.deepEqual(ids, ['claude', 'fireworks-nexus', 'openai'])
    const fireworks = slice(quotas, 'data-provider="fireworks-nexus"', 'data-provider-id="commandcode"')
    for (const text of ['16.5K calls', '153M tok', '97×429', '14 err']) {
      assert.ok(fireworks.includes(text), `fireworks-nexus card missing "${text}"`)
    }
    // A provider with no traffic in the block (Vercel) gets no chips rather than a fake zero row.
    assert.doesNotMatch(quotas, /data-provider="vercel"/)
  })

  it('lists the pay-as-you-go providers in Logins & Session Health with redacted labels', () => {
    const html = render(fleetUsageFixture())
    assert.equal((html.match(/data-testid="login-item"/g) || []).length, 15)
    const list = slice(html, 'data-testid="logins-list"', 'data-testid="payg-traffic"')
    for (const text of ['Sail', 'api key · locked out', 'Harbor Tail', 'api key · active', 'Quiet Relay', 'api key · idle', 'no calls in 24h']) {
      assert.ok(list.includes(text), `logins missing "${text}"`)
    }
    assert.doesNotMatch(list, /@/)
  })

  it('hides the sub-section when there is nothing to show', () => {
    const data = fleetUsageFixture()
    data.provider_traffic = { available: false, configured: false, window: '24h', partial: false, items: [] }
    const html = render(data)
    assert.doesNotMatch(html, /data-testid="payg-traffic"|Pay-as-you-go/)
  })
})
