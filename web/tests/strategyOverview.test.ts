import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  buildStrategyOverview,
  normalizeStrategyParticipant,
  resolvePairingState,
  strategyOverviewAvailable,
  strategyStateLabel,
  strategyTextItem,
} from '../src/components/strategy/strategyModel.ts'
import type {
  StrategyHome,
  StrategyOverviewResponse,
  StrategyParticipant,
} from '../src/types.ts'
import { loadTsx } from './helpers/loadTsx.ts'

const { StrategyOverview } = (await loadTsx('src/components/strategy/StrategyOverview.tsx')) as {
  StrategyOverview: (props: { data: StrategyOverviewResponse }) => unknown
}

const AT = '2030-06-01T00:00:00.000Z'

function binding(overrides: Record<string, unknown> = {}) {
  return {
    slot: 'alpha-slot',
    revision: 3,
    state: 'live',
    alias: 'binding-alias-must-not-render',
    role: 'role-alpha',
    agent: 'agent-alpha',
    harness: 'harness-alpha',
    host: 'host-alpha',
    app: 'app-alpha',
    stale: false,
    ...overrides,
  }
}

function participant(overrides: Partial<StrategyParticipant> & Record<string, unknown> = {}): StrategyParticipant {
  return {
    role: 'role-alpha',
    display: 'Alpha Lead',
    agent: 'agent-alpha',
    harness: 'harness-alpha',
    host: 'host-alpha',
    apps: ['app-alpha'],
    counterpart_role: 'role-beta',
    bound: true,
    binding: binding(),
    state: 'live',
    latest_capture: { model: 'model-alpha-current', created_at: AT },
    retained_viewpoint: { summary: 'Alpha retained viewpoint', model: 'model-alpha-original', position: 'agree' },
    last_contribution: {
      summary: 'Alpha historical contribution',
      model: 'model-alpha-history',
      actor: 'actor-alpha-history',
      role: 'role-alpha',
      provenance: 'direct',
      take: 'first',
      at: AT,
    },
    open_request: { pending: [], rounds: [], invitations: [], missing_first_takes: [] },
    preference: { status: 'recorded', summary: 'Option A' },
    ...overrides,
  } as StrategyParticipant
}

function home(key: string, overrides: Partial<StrategyHome> & Record<string, unknown> = {}): StrategyHome {
  return {
    id: `home-${key}`,
    title: `Domain ${key} home`,
    state: 'live',
    current_focus: `Focus for domain-${key}`,
    evidence_backed_direction: `Direction for domain-${key}`,
    open_questions: [`Question for domain-${key}?`, { text: `Gap for domain-${key}` }],
    evidence: [{ summary: `Evidence for domain-${key}` }, `Second evidence for domain-${key}`],
    linked_topics: [{ id: `topic-${key}`, title: `Topic for domain-${key}`, status: 'open' }],
    ...overrides,
  } as StrategyHome
}

describe('Strategy pairing model', () => {
  it('never reads a missing binding as live', () => {
    assert.equal(resolvePairingState(participant({ binding: null, bound: false, state: 'unbound' })), 'unbound')
    assert.equal(resolvePairingState(participant({ binding: null, bound: false, state: 'unknown' })), 'unknown')
    assert.equal(resolvePairingState(participant({ binding: null, bound: undefined, state: undefined })), 'unknown')
  })

  it('reports mismatch when observed harness/host differs from the intended pairing', () => {
    const state = resolvePairingState(
      participant({ binding: binding({ harness: 'harness-beta-observed', host: 'host-beta-observed' }) }),
    )
    assert.equal(state, 'mismatch')
    const view = normalizeStrategyParticipant(
      participant({ binding: binding({ harness: 'harness-beta-observed', host: 'host-beta-observed' }) }),
    )
    assert.equal(view.observed.harness.state, 'mismatch')
    assert.match(view.observed.harness.value, /harness-beta-observed/)
    assert.doesNotMatch(view.observed.harness.value, /harness-beta /)
    assert.equal(view.intended.harness, 'harness-alpha')
  })

  it('keeps stale, ambiguous, unavailable and unknown distinct from live', () => {
    const stale = participant({
      state: 'stale',
      stale: true,
      binding: binding({ state: 'stale', stale: true }),
    })
    assert.equal(resolvePairingState(stale), 'stale')
    const staleView = normalizeStrategyParticipant(stale)
    for (const field of ['harness', 'model', 'version', 'binding'] as const) {
      assert.equal(staleView.observed[field].state, 'stale', `stale ${field}`)
    }

    const ambiguous = participant({ ambiguous: true, state: 'ambiguous', bindings: [binding(), binding({ slot: 'two' })] })
    assert.equal(resolvePairingState(ambiguous), 'ambiguous')
    const ambiguousView = normalizeStrategyParticipant(ambiguous)
    assert.equal(ambiguousView.observed.binding.state, 'ambiguous')
    assert.notEqual(ambiguousView.observed.harness.state, 'live')

    const unavailable = participant({ state: 'unavailable', available: false } as never)
    assert.equal(resolvePairingState(unavailable), 'unavailable')
    for (const field of ['harness', 'model', 'version', 'binding'] as const) {
      assert.equal(normalizeStrategyParticipant(unavailable).observed[field].state, 'unavailable')
    }

    const unknown = participant({ binding: null, bound: false, state: 'unknown' })
    assert.equal(resolvePairingState(unknown), 'unknown')
    for (const field of ['harness', 'model', 'version', 'binding'] as const) {
      assert.equal(normalizeStrategyParticipant(unknown).observed[field].state, 'unknown')
    }

    const unbound = participant({ binding: null, bound: false, state: 'unbound' })
    for (const field of ['harness', 'model', 'version', 'binding'] as const) {
      assert.equal(normalizeStrategyParticipant(unbound).observed[field].state, 'unbound')
    }
  })

  it('prefers stale over a surface-level mismatch and never promotes ambiguous bindings', () => {
    assert.equal(
      resolvePairingState(
        participant({
          stale: true,
          binding: binding({ state: 'live', harness: 'harness-other' }),
        }),
      ),
      'stale',
    )
    assert.equal(
      resolvePairingState(participant({ state: 'live', bindings: [binding(), binding({ slot: 'two' })] })),
      'ambiguous',
    )
  })

  it('exposes human state labels', () => {
    assert.equal(strategyStateLabel('live'), 'Live')
    assert.equal(strategyStateLabel('mismatch'), 'Mismatch')
    assert.equal(strategyStateLabel('stale'), 'Stale')
    assert.equal(strategyStateLabel('unbound'), 'Unbound')
    assert.equal(strategyStateLabel('unknown'), 'Unknown')
    assert.equal(strategyStateLabel('ambiguous'), 'Ambiguous')
    assert.equal(strategyStateLabel('unavailable'), 'Unavailable')
  })
})

describe('Strategy historical authorship and preferences', () => {
  it('keeps historical contribution and retained viewpoint model/actor instead of the current model', () => {
    const view = normalizeStrategyParticipant(participant())
    assert.equal(view.observed.model.value, 'model-alpha-current')
    assert.match(view.contribution.text, /Alpha historical contribution/)
    assert.match(view.contribution.text, /model model-alpha-history/)
    assert.match(view.contribution.text, /actor actor-alpha-history/)
    assert.doesNotMatch(view.contribution.text, /model-alpha-current/)
    assert.match(view.viewpoint.text, /Alpha retained viewpoint/)
    assert.match(view.viewpoint.text, /model-alpha-original/)
    assert.doesNotMatch(view.viewpoint.text, /model-alpha-current/)
  })

  it('renders explicit empty-state text for missing viewpoint/contribution/open request', () => {
    const view = normalizeStrategyParticipant(
      participant({ retained_viewpoint: null, last_contribution: null, open_request: null }),
    )
    assert.match(view.viewpoint.text, /no retained viewpoint/i)
    assert.match(view.contribution.text, /no contribution/i)
    assert.match(view.openRequest.text, /no open request/i)
  })

  it('normalizes preference statuses without treating preference as consent or availability', () => {
    assert.equal(normalizeStrategyParticipant(participant()).preference.status, 'recorded')
    assert.equal(normalizeStrategyParticipant(participant()).preference.text, 'Preference: Option A')
    assert.equal(
      normalizeStrategyParticipant(participant({ preference: { status: 'unknown' } })).preference.status,
      'unknown',
    )
    assert.equal(
      normalizeStrategyParticipant(participant({ preference: { status: 'unknown' } })).preference.text,
      'Preference: Unknown',
    )
    assert.equal(
      normalizeStrategyParticipant(participant({ preference: { status: 'not_recorded' } })).preference.status,
      'not_recorded',
    )
    assert.equal(
      normalizeStrategyParticipant(participant({ preference: { status: 'not_recorded' } })).preference.text,
      'Preference: Not recorded',
    )
    assert.equal(
      normalizeStrategyParticipant(participant({ preference: { status: 'unavailable' } })).preference.text,
      'Preference: Unavailable',
    )
    assert.equal(normalizeStrategyParticipant(participant({ preference: 'not recorded' })).preference.status, 'not_recorded')
    assert.equal(normalizeStrategyParticipant(participant({ preference: 'Option B' })).preference.status, 'recorded')
  })

  it('summarizes open requests with pending roles, invitations and rounds', () => {
    const view = normalizeStrategyParticipant(
      participant({
        open_request: {
          rounds: [{ round_key: 'round-alpha-1', mode: 'first-pass', pending: ['role-beta'], missing_first_takes: ['role-beta'] }],
          invitations: [{ role: 'role-beta', state: 'pending' }],
          pending: ['role-beta'],
          missing_first_takes: ['role-beta'],
        },
      }),
    )
    assert.match(view.openRequest.text, /role-beta/)
    assert.match(view.openRequest.text, /pending/)
    assert.match(view.openRequest.text, /round-alpha-1/)
  })

  it('normalizes text items without serializing arbitrary objects', () => {
    assert.equal(strategyTextItem('plain'), 'plain')
    assert.equal(strategyTextItem({ summary: 'summary wins', text: 'text' }), 'summary wins')
    assert.equal(strategyTextItem({ nope: 'hidden' }), '')
    assert.equal(strategyTextItem(null), '')
  })
})

describe('Strategy overview homes and availability', () => {
  it('projects homes with stale state, evidence-backed direction, questions/evidence and linked topics', () => {
    const view = buildStrategyOverview({
      available: true,
      observed_at: AT,
      homes: [home('alpha'), home('gamma', { state: 'stale', stale: true } as never)],
      participants: [participant()],
    })
    assert.equal(view.observedAt, AT)
    assert.equal(view.homes[0].state, 'live')
    assert.equal(view.homes[1].state, 'stale')
    assert.equal(view.homes[0].direction, 'Direction for domain-alpha')
    assert.deepEqual(view.homes[0].questions, ['Question for domain-alpha?', 'Gap for domain-alpha'])
    assert.deepEqual(view.homes[0].evidence, ['Evidence for domain-alpha', 'Second evidence for domain-alpha'])
    assert.equal(view.homes[0].topics[0].href, '#/strategy/discussions/topic-alpha')
    assert.equal(strategyOverviewAvailable({ available: true, homes: [], participants: [] }), true)
    assert.equal(strategyOverviewAvailable({ available: false, reason: 'helper_unavailable' }), false)
    assert.equal(strategyOverviewAvailable(null), false)
  })

  it('treats an unavailable payload as unavailable rather than empty/live', () => {
    const view = buildStrategyOverview({
      available: false,
      reason: 'helper_unavailable',
      homes: [home('alpha', { state: 'unavailable', available: false } as never)],
      participants: [participant({ state: 'unavailable', available: false } as never)],
    })
    assert.equal(view.homes[0].state, 'unavailable')
    assert.equal(view.participants[0].state, 'unavailable')
  })
})

describe('StrategyOverview rendered markup', () => {
  const payload: StrategyOverviewResponse = {
    available: true,
    observed_at: AT,
    homes: [home('alpha'), home('beta'), home('gamma', { state: 'stale', stale: true } as never)],
    participants: [
      participant(),
      participant({
        role: 'role-beta',
        display: 'Beta Lead',
        harness: 'harness-beta',
        host: 'host-beta',
        agent: 'agent-beta',
        apps: ['app-beta'],
        binding: binding({
          slot: 'beta-slot',
          role: 'role-beta',
          agent: 'agent-beta',
          harness: 'harness-beta-observed',
          host: 'host-beta-observed',
          app: 'app-beta',
        }),
        latest_capture: { model: 'model-beta-current' },
        retained_viewpoint: { summary: 'Beta retained viewpoint', model: 'model-beta-original' },
        last_contribution: { summary: 'Beta historical note', model: 'model-beta-history', actor: 'actor-beta-history' },
        preference: { status: 'unknown' },
      }),
      participant({
        role: 'role-gamma',
        display: 'Gamma Lead',
        state: 'stale',
        stale: true,
        binding: binding({ state: 'stale', stale: true }),
        preference: { status: 'recorded', summary: 'Option C' },
      }),
      participant({
        role: 'role-delta',
        display: 'Delta Lead',
        bound: false,
        binding: null,
        state: 'unbound',
        latest_capture: null,
        retained_viewpoint: null,
        last_contribution: null,
        preference: { status: 'not_recorded' },
      }),
      participant({
        role: 'role-epsilon',
        display: 'Epsilon Lead',
        bound: false,
        binding: null,
        state: 'unknown',
        latest_capture: null,
        retained_viewpoint: null,
        last_contribution: null,
        preference: { status: 'unknown' },
      }),
      participant({
        role: 'role-zeta',
        display: 'Zeta Lead',
        ambiguous: true,
        state: 'ambiguous',
        bindings: [binding({ state: 'ambiguous' }), binding({ slot: 'zeta-slot-2', state: 'ambiguous' })],
        preference: { status: 'recorded', summary: 'Option D' },
      }),
    ],
  }

  it('renders three homes, six participants, the preference caveat and no write controls', () => {
    const html = renderToStaticMarkup(createElement(StrategyOverview as never, { data: payload } as never))
    assert.equal((html.match(/data-testid="strategy-home-card"/g) || []).length, 3)
    assert.equal((html.match(/data-testid="strategy-participant"/g) || []).length, 6)
    assert.match(html, /data-testid="strategy-preference-caveat"/)
    assert.match(html, /Preference is not consent, availability, or proof of an active chat\./)
    assert.match(html, /data-home-state="stale"/)
    assert.match(html, /data-pairing-state="mismatch"/)
    assert.match(html, /data-pairing-state="stale"/)
    assert.match(html, /data-pairing-state="unbound"/)
    assert.match(html, /data-pairing-state="unknown"/)
    assert.match(html, /data-pairing-state="ambiguous"/)
    assert.match(html, /data-observed="harness" data-field-state="mismatch"/)
    assert.match(html, /data-preference-status="recorded"/)
    assert.match(html, /data-preference-status="not_recorded"/)
    assert.match(html, /href="#\/strategy\/discussions\/topic-alpha"/)
    assert.doesNotMatch(html, /<button|<form|<input|<textarea|<select/i)
  })

  it('renders explicit historical model attribution and redacts sensitive tokens', () => {
    const html = renderToStaticMarkup(
      createElement(StrategyOverview as never, {
        data: {
          ...payload,
          homes: [
            home('alpha', {
              current_focus: 'Focus (ses_fixture_must_not_render)',
              root_ref: 'root-ref-must-not-render',
            } as never),
          ],
          participants: [
            participant({
              session_id: 'ses_participant_must_not_render',
              root_ref: 'root-ref-must-not-render',
              binding: binding({ alias: 'binding-alias-must-not-render' }),
            }),
          ],
        },
      } as never),
    )
    assert.match(html, /model-alpha-history/)
    assert.match(html, /actor-alpha-history/)
    assert.match(html, /model-alpha-original/)
    assert.match(html, /model-alpha-current/)
    assert.doesNotMatch(html, /ses_fixture_must_not_render/)
    assert.doesNotMatch(html, /ses_participant_must_not_render/)
    assert.doesNotMatch(html, /root-ref-must-not-render/)
    assert.doesNotMatch(html, /binding-alias-must-not-render/)
  })
})