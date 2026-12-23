import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  buildQrPath,
  formatPairingExpiry,
  isRexPairLink,
  pairingExpiresAt,
  pairingReadiness,
} from '../src/views/rexPairingModel.ts'
import type { RexPairingInfo, RexPairingStatus } from '../src/types.ts'

function status(overrides: Partial<RexPairingStatus>): RexPairingStatus {
  return { available: true, ready: false, state: 'unavailable', warning: '', ...overrides }
}

function info(overrides: Partial<RexPairingInfo>): RexPairingInfo {
  return {
    available: true,
    ready: true,
    state: 'ready',
    warning: '',
    deep_link: 'rex://pair?token=synthetic-pair-token-9c4f2a',
    qr_payload: 'rex://pair?token=synthetic-pair-token-9c4f2a',
    qr_matrix: [[1, 0], [0, 1]],
    qr_error: '',
    expires_at: '2026-12-23T22:05:00Z',
    expires_in_seconds: 300,
    checked_at: '2026-12-23T22:00:00Z',
    ...overrides,
  }
}

describe('Rex pairing Fleet model', () => {
  it('maps readiness states to labels, warnings and tones without exposing tokens', () => {
    assert.deepEqual(pairingReadiness(status({ state: 'expired', warning: 'Rex pairing code expired.' })), {
      state: 'expired',
      label: 'Expired',
      warning: 'Rex pairing code expired.',
      tone: 'attn',
    })
    assert.equal(pairingReadiness(status({ state: 'not_ready' })).warning, 'Rex pairing is not ready.')
    assert.equal(pairingReadiness(status({ state: 'unavailable' })).tone, 'muted')
    assert.equal(pairingReadiness(status({ ready: true, state: 'ready' })).warning, '')
    assert.equal(pairingReadiness(null).state, 'unavailable')
  })

  it('accepts only rex://pair deep links', () => {
    assert.equal(isRexPairLink('rex://pair?token=synthetic-pair-token-9c4f2a'), true)
    assert.equal(isRexPairLink('rex://pair'), true)
    assert.equal(isRexPairLink('https://example.com/rex://pair?token=x'), false)
    assert.equal(isRexPairLink('rex://pairing?token=x'), false)
    assert.equal(isRexPairLink(''), false)
  })

  it('builds a compact SVG path from a server QR matrix with a quiet zone', () => {
    const qr = buildQrPath([[1, 0, 1], [0, 1, 0]], 2)
    assert.equal(qr.size, 7)
    assert.equal(qr.d, 'M2 2h1v1h-1zM4 2h1v1h-1zM3 3h1v1h-1z')
    assert.deepEqual(buildQrPath([]), { d: '', size: 0 })
  })

  it('formats expiry countdowns and falls back to expires_in_seconds', () => {
    const sample = info({ expires_at: '' , expires_in_seconds: 90 })
    const at = pairingExpiresAt(sample, 1_000_000)
    assert.equal(at, 1_090_000)
    assert.equal(formatPairingExpiry(at, 1_000_000), 'Expires in 1:30')
    assert.match(formatPairingExpiry(at, 1_200_000), /expired/i)
    assert.match(formatPairingExpiry(null, 0), /expires/i)
  })
})
