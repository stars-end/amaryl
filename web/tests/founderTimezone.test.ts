import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

/**
 * The founder clock is America/Los_Angeles (configurable), whatever timezone the
 * host VM or browser runs in. The runner (`npm test`, CI, e2e) executes this file
 * twice: once under TZ=Europe/Berlin and once under TZ=UTC; both must print PT.
 */
const { formatPT, formatPTTooltip, setDisplayTimeZone, getDisplayTimeZone, DEFAULT_TIMEZONE } = await import('../src/utils/time.ts')
const { formatBriefTime } = await import('../src/views/homeScopesModel.ts')

/** 2026-12-17T06:46:00Z = Dec 16 2026 10:46 PM PT = Dec 17 07:46 CET */
const EVENING_PT = '2026-12-17T06:46:00Z'
const NOW_MS = new Date('2026-12-17T06:50:00Z').getTime()

describe(`founder timezone (host TZ=${process.env.TZ || 'unset'})`, () => {
  it('defaults to America/Los_Angeles, not the host zone', () => {
    setDisplayTimeZone(undefined)
    assert.equal(DEFAULT_TIMEZONE, 'America/Los_Angeles')
    assert.equal(getDisplayTimeZone(), 'America/Los_Angeles')
    // Sanity-check the harness: this host is not on the founder clock (its UTC
    // offset differs from PT's right now), so the PT assertions below are meaningful.
    const offsetMin = (timeZone: string) => {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }).formatToParts(new Date())
      const off = parts.find((p) => p.type === 'timeZoneName')?.value || ''
      const m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(off)
      if (!m) return 0
      return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0))
    }
    const host = new Intl.DateTimeFormat().resolvedOptions().timeZone
    if (host !== DEFAULT_TIMEZONE) assert.notEqual(offsetMin(host), offsetMin(DEFAULT_TIMEZONE))
  })

  it('renders a CET "morning" timestamp as the PT evening before', () => {
    setDisplayTimeZone(undefined)
    assert.equal(formatPT(EVENING_PT, { now: NOW_MS, exactZoneLabel: true }), '10:46 PM PST')
    assert.equal(formatPT(EVENING_PT, { now: NOW_MS, alwaysIncludeDate: true }), 'Dec 16 · 10:46 PM PT')
    assert.equal(formatPTTooltip(EVENING_PT), 'Wed, Dec 16, 2026, 10:46:00 PM PST')
  })


  it('follows a configured timezone from the board internals', () => {
    setDisplayTimeZone('America/New_York')
    try {
      assert.equal(getDisplayTimeZone(), 'America/New_York')
      assert.equal(formatPT(EVENING_PT, { now: NOW_MS }), '1:46 AM EST')
    } finally {
      setDisplayTimeZone(undefined)
    }
    // junk falls back to PT, never UTC
    setDisplayTimeZone('Not/AZone')
    assert.equal(getDisplayTimeZone(), 'America/Los_Angeles')
    setDisplayTimeZone(undefined)
  })

  it('brief timestamps follow the configured zone (not a hardcoded one)', () => {
    setDisplayTimeZone('America/New_York')
    try {
      // 06:15Z is 01:15 AM in New York and 10:15 PM the day before in Los Angeles.
      assert.equal(formatBriefTime('2026-12-17T06:15:00Z', new Date('2026-12-17T06:50:00Z').getTime()), '1:15 AM')
    } finally {
      setDisplayTimeZone(undefined)
    }
  })

  it('AI brief (digest) timestamps are PT under a non-PT host', () => {
    setDisplayTimeZone(undefined)
    assert.equal(formatBriefTime('2026-12-17T06:15:00Z', NOW_MS), '10:15 PM')
    assert.equal(formatBriefTime('2026-12-16T06:15:00Z', NOW_MS), 'Yesterday 10:15 PM')
    assert.equal(formatBriefTime('2026-12-10T06:15:00Z', NOW_MS), 'Dec 9')
  })

  it('feed and chat headers format in PT', () => {
    setDisplayTimeZone(undefined)
    assert.equal(formatPT('2026-12-17T04:00:00Z', { now: NOW_MS }), '8:00 PM PT')
  })
})
