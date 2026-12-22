import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { buildQuotaProviderRows } from '../src/shell/sidebarRailModel.ts'
import { fleetUsageFixture } from '../e2e/fleetUsageFixture.mjs'
import { loadTsx } from './helpers/loadTsx.ts'

const { QuotaPoolCard } = (await loadTsx('src/shell/QuotaPoolCard.tsx')) as {
  QuotaPoolCard: (props: never) => unknown
}

describe('Sidebar quota rail provider rows', () => {
  it('keeps every provider label and shows compact window summaries', () => {
    const rows = buildQuotaProviderRows(fleetUsageFixture(Date.parse('2026-12-20T12:00:00Z')))
    const byKey = new Map(rows.map((r) => [r.key, r]))
    assert.equal(rows.length, 10)
    for (const row of rows) {
      assert.ok(row.label.trim().length > 0, `${row.key} has a label`)
      assert.ok(row.windowsText.length > 0, `${row.key} has a summary`)
    }

    const vercel = byKey.get('gateway:vercel')
    assert.ok(vercel)
    assert.equal(vercel?.label, 'Vercel')
    assert.equal(vercel?.windowsText, 'Token Pass · 5h 91% · Token Pass · Month 95%')
    assert.equal(vercel?.unlimited, false)
    assert.equal(vercel?.tightestPct, 91)
    assert.equal(vercel?.tone, 'live')

    const claude = byKey.get('gateway:claude')
    assert.equal(claude?.label, 'Claude')
    assert.equal(claude?.windowsText, '5h 73% · 7d 79%')
  })

  it('shows Unlimited for unlimited providers instead of 100%', () => {
    const rows = buildQuotaProviderRows(fleetUsageFixture())
    const copilot = rows.find((r) => r.key === 'gateway:copilot')
    assert.ok(copilot)
    assert.equal(copilot?.label, 'Copilot')
    assert.equal(copilot?.unlimited, true)
    assert.equal(copilot?.windowsText, 'Unlimited')
    assert.equal(copilot?.tightestPct, 100)
    assert.equal(copilot?.tone, 'live')
    assert.match(copilot?.title ?? '', /Copilot — Unlimited/)
    assert.doesNotMatch(copilot?.windowsText ?? '', /100%/)

    const base = fleetUsageFixture()
    const windowUnlimited = buildQuotaProviderRows({
      ...base,
      gateway: {
        ...base.gateway,
        providers: [
          {
            id: 'unlimited-provider',
            label: 'Unlimited Provider',
            primary: false,
            windows: [
              { id: 'chat', label: 'Chat requests', left_pct: 100, used_pct: 0, unlimited: true },
            ],
          },
          {
            id: 'unlimited-empty',
            label: 'Empty Unlimited',
            primary: false,
            unlimited: true,
            windows: [],
          },
        ],
      },
      agy: { ...base.agy, groups: [] },
    })
    assert.deepEqual(
      windowUnlimited.map((r) => [r.label, r.windowsText, r.unlimited]),
      [
        ['Unlimited Provider', 'Unlimited', true],
        ['Empty Unlimited', 'Unlimited', true],
      ],
    )
    assert.deepEqual(buildQuotaProviderRows(null), [])
  })

  it('renders the sidebar quota card with a visible label and a truncating summary', () => {
    const html = renderToStaticMarkup(
      createElement(QuotaPoolCard as never, {
        usage: fleetUsageFixture(),
        onOpenUsage: () => {},
      } as never),
    )
    assert.match(html, /data-provider="gateway:vercel"/)
    assert.match(html, /data-testid="quota-provider-label"[^>]*>Vercel</)
    assert.match(html, /data-testid="quota-provider-summary"[^>]*>Token Pass · 5h 91%/)
    assert.match(html, /data-provider="gateway:copilot"[^>]*data-unlimited="true"/)
    assert.match(html, /data-testid="quota-provider-label"[^>]*>Copilot</)
    assert.match(html, /data-testid="quota-provider-summary"[^>]*>Unlimited</)
    const summaryTag = /<span[^>]*data-testid="quota-provider-summary"[^>]*>/.exec(html)?.[0] ?? ''
    assert.match(summaryTag, /truncate/)
    assert.match(summaryTag, /min-w-0/)
    assert.doesNotMatch(summaryTag, /shrink-0/)
  })
})
