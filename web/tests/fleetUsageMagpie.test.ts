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

const render = (data = fleetUsageFixture()) =>
  renderToStaticMarkup(
    createElement(FleetUsageView as never, {
      data,
      loading: false,
      error: null,
      onRetry: () => {},
    } as never),
  )

describe('FleetUsageView renders the real Magpie quota shapes without truncation', () => {
  it('shows balance-backed Vercel windows, Copilot Unlimited, plan labels and balances', () => {
    const html = render()
    assert.match(html, /Vercel/)
    assert.match(html, />Pro</)
    assert.match(html, /\$5\.00 left/)
    assert.match(html, /Token Pass/)
    assert.match(html, /\$0\.09 \/ \$1 USD/)
    assert.doesNotMatch(html, /Token Pass · 5h window/)
    assert.match(html, /5h window/)
    assert.match(html, /Copilot/)
    assert.match(html, />Business</)
    assert.match(html, /Unlimited/)
    assert.match(html, /CommandCode/)
    assert.match(html, />GOAT</)
    assert.match(html, /\$0\.00 left/)
    assert.doesNotMatch(html, /@/)
  })

  it('renders every provider, lockout, in-flight row and login without six/four caps', () => {
    const html = render()
    assert.equal((html.match(/data-provider-id=/g) || []).length, 10)
    assert.equal((html.match(/data-testid="capacity-provider"/g) || []).length, 8)
    assert.equal((html.match(/data-testid="capacity-lockout"/g) || []).length, 6)
    // 10 quota-backed providers + agy/opencode + the 3 pay-as-you-go / overflow rows (fleetUsagePayg.test.ts).
    assert.equal((html.match(/data-testid="login-item"/g) || []).length, 15)
    for (const text of [
      'Fireworks Nexus',
      'upstream 429',
      'route-prov-8',
      // fireworks-nexus is locked out in this payload, so its login row carries the redacted state.
      'acct-vercel',
      'api key · locked out',
    ]) {
      assert.ok(html.includes(text), `missing ${text}`)
    }
    // The affected provider card carries the lockout reason and a reset countdown.
    const fireworksCard = /data-provider-id="fireworks-nexus"[\s\S]*?data-testid="provider-lockout"[\s\S]*?<\/div>/.exec(html)
    assert.ok(fireworksCard, 'missing inline lockout on the fireworks-nexus card')
    assert.match(fireworksCard[0], /upstream 429/)
    assert.match(fireworksCard[0], /resets/)
    const commandCard = /data-provider-id="commandcode"[\s\S]*?data-testid="provider-lockout"[\s\S]*?<\/div>/.exec(html)
    assert.ok(commandCard, 'missing rest notice on the commandcode card')
    assert.match(commandCard[0], /credit/)
  })
})
