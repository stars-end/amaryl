import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { leadDisplayName, targetDisplayLabel } from '../src/sessions/labels.ts'
import type { LeadRow } from '../src/types.ts'

const lead = (opts: Partial<LeadRow>): LeadRow => ({
  lead: '',
  slug: 'atlas-core',
  state: 'idle',
  receipt_age: '',
  active_workers_estimate: false,
  stale_workers: 0,
  is_stale: false,
  current: null,
  ...opts,
})

describe('lead display_name (display-only label)', () => {
  it('falls back to the repo, then the slug, when display_name is unset', () => {
    assert.equal(leadDisplayName(lead({ repo: 'atlas' })), 'atlas')
    assert.equal(leadDisplayName(lead({})), 'atlas-core')
    assert.equal(leadDisplayName(undefined, 'fallback'), 'fallback')
  })

  it('prefers display_name over the repo and slug', () => {
    assert.equal(leadDisplayName(lead({ repo: 'atlas', display_name: 'Atlas Core Pro' })), 'Atlas Core Pro')
    // A blank display_name is treated as unset.
    assert.equal(leadDisplayName(lead({ repo: 'atlas', display_name: '   ' })), 'atlas')
  })

  it('renders the agy harness marker on the display label, never on a routing key', () => {
    assert.equal(targetDisplayLabel('atlas-core:agy', lead({ display_name: 'Atlas Core Pro' })), 'Atlas Core Pro · agy')
    assert.equal(targetDisplayLabel('atlas-core:oc', lead({ display_name: 'Atlas Core Pro' })), 'Atlas Core Pro')
    // Unrelated target: untouched.
    assert.equal(targetDisplayLabel('other-app:agy', lead({ display_name: 'Atlas Core Pro' })), 'other-app · agy')
    assert.equal(targetDisplayLabel('atlas-core:agy', undefined), 'atlas-core · agy')
  })
})
