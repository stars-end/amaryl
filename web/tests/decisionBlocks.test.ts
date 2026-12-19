import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  diffImpactFor,
  isSafeEvidenceImageUrl,
  mermaidEvidenceFor,
  optionCardsFor,
  receiptFor,
  screenshotCompareFor,
  spendMeterPct,
  money,
} from '../src/lib/decisionBlocks.ts'
import { loadTsx } from './helpers/loadTsx.ts'

const { DiffImpactBlock, MermaidEvidenceBlock, OptionCardsBlock, ReceiptStripBlock, ScreenshotCompareBlock } = (await loadTsx('src/components/decision-blocks/DecisionBlocks.tsx')) as Record<string, (p: never) => unknown>

const shots = [
  { kind: 'image', role: 'before', href: 'https://example.com/before.png', caption: 'old form', text: 'old form' },
  { kind: 'image', role: 'after', href: 'https://example.com/after.png', caption: 'new form', text: 'new form' },
]

describe('before/after screenshot compare (bd-hdmub.4.2)', () => {
  it('builds a compare only when both roles have a safe https source', () => {
    const c = screenshotCompareFor(shots)
    assert.ok(c)
    assert.equal(c.before.src, 'https://example.com/before.png')
    assert.equal(c.after.caption, 'new form')
    assert.equal(screenshotCompareFor(shots.slice(0, 1)), null)
    assert.equal(screenshotCompareFor([{ kind: 'image', role: 'after', href: 'https://x/a.png', text: '' }]), null)
    assert.equal(screenshotCompareFor([{ ...shots[0] }, { ...shots[1], href: 'http://example.com/after.png' }]), null)
  })

  it('refuses every non-https scheme and malformed URLs', () => {
    for (const bad of ['http://a/b.png', 'data:image/png;base64,AAAA', 'javascript:alert(1)', '//a/b.png', 'file:///x', 'blob:https://a', '/api/attachment/x.png', 'a b.png', '']) {
      assert.equal(isSafeEvidenceImageUrl(bad), false, bad)
    }
    assert.equal(isSafeEvidenceImageUrl('https://example.com/x.png?size=2#frag'), true)
    assert.equal(isSafeEvidenceImageUrl(undefined), false)
  })

  it('renders both screenshots lazy, no-referrer, with lightbox buttons; nothing without data', () => {
    const html = renderToStaticMarkup(createElement(ScreenshotCompareBlock as any, { compare: screenshotCompareFor(shots)! }))
    assert.match(html, /data-testid="ask-screenshot-compare"/)
    assert.match(html, /data-testid="ask-screenshot-before"/)
    assert.match(html, /data-testid="ask-screenshot-after"/)
    assert.equal((html.match(/loading="lazy"/g) || []).length >= 2, true)
    assert.equal((html.match(/referrerpolicy="no-referrer"/gi) || []).length >= 2, true)
    assert.match(html, /aria-label="Open before screenshot: old form"/)
    assert.match(html, /old form/)
    // No <img> is emitted without a src the model accepted.
    assert.doesNotMatch(html, /<img(?![^>]*src=)/)
  })
})

describe('mermaid evidence + diff-impact bar (bd-hdmub.4.2)', () => {
  it('picks the first non-empty mermaid source and renders the loading state (no SVG before the chunk loads)', () => {
    assert.equal(mermaidEvidenceFor([{ kind: 'text', text: 'x' }]), null)
    assert.equal(mermaidEvidenceFor([{ kind: 'mermaid', text: '  ' }]), null)
    const code = mermaidEvidenceFor([{ kind: 'mermaid', text: ' flowchart LR; A --> B ' }])
    assert.equal(code, 'flowchart LR; A --> B')
    const html = renderToStaticMarkup(createElement(MermaidEvidenceBlock as any, { code: code! }))
    assert.match(html, /data-testid="ask-mermaid"/)
    assert.match(html, /data-testid="ask-mermaid-loading"/)
    assert.doesNotMatch(html, /ask-mermaid-svg/)
    assert.doesNotMatch(html, /flowchart/) // source is not injected as markup before rendering
  })

  it('falls back to escaped source text for an oversized diagram', () => {
    const code = 'graph LR; A --> B; '.repeat(3000)
    const html = renderToStaticMarkup(createElement(MermaidEvidenceBlock as any, { code }))
    assert.match(html, /data-testid="ask-mermaid-fallback"/)
    assert.doesNotMatch(html, /ask-mermaid-svg/)
    assert.doesNotMatch(html, /dangerouslySetInnerHTML/)
  })

  it('builds the diff-impact bar only for a linked PR with at least one count', () => {
    assert.equal(diffImpactFor(null), null)
    assert.equal(diffImpactFor({ pr: '#412' }), null)
    assert.equal(diffImpactFor({ pr: '', pr_additions: 3 }), null)
    const impact = diffImpactFor({ pr: '#412', pr_additions: 84, pr_deletions: 19, pr_files: 6, ci: 'passing', key_hunk: '- a\n+ b' })
    assert.deepEqual(impact, { pr: '#412', additions: 84, deletions: 19, files: 6, ci: 'passing', keyHunk: '- a\n+ b' })
    assert.deepEqual(diffImpactFor({ pr: '#7', pr_files: 2 }), { pr: '#7', additions: 0, deletions: 0, files: 2, ci: '', keyHunk: '' })
  })

  it('renders +N/-M, files, CI and the collapsible hunk', () => {
    const impact = diffImpactFor({ pr: '#412', pr_additions: 84, pr_deletions: 19, pr_files: 6, ci: 'green', key_hunk: '<script>x</script>' })!
    const closed = renderToStaticMarkup(createElement(DiffImpactBlock as any, { impact }))
    assert.match(closed, /data-testid="ask-diff-impact"/)
    assert.match(closed, /\+84/)
    assert.match(closed, /-19/)
    assert.match(closed, /6 files/)
    assert.match(closed, /CI green/)
    assert.match(closed, /Key hunk/)
    assert.match(closed, /aria-expanded="false"/)
    assert.doesNotMatch(closed, /data-testid="ask-diff-hunk"/) // collapsed by default
    const open = renderToStaticMarkup(createElement(DiffImpactBlock as any, { impact, defaultOpen: true }))
    assert.match(open, /data-testid="ask-diff-hunk"/)
    // Hunk text is React-escaped; a script in a hunk can never execute.
    assert.doesNotMatch(open, /<script>/)
    assert.match(open, /&lt;script&gt;/)
    // No hunk -> no toggle.
    assert.doesNotMatch(renderToStaticMarkup(createElement(DiffImpactBlock as any, { impact: diffImpactFor({ pr: '#1', pr_files: 1 })! })), /Key hunk/)
    // Singular
    assert.match(renderToStaticMarkup(createElement(DiffImpactBlock as any, { impact: diffImpactFor({ pr: '#7', pr_files: 1 })! })), /1 file</)
  })
})

describe('receipt strip (bd-hdmub.4.2)', () => {
  it('renders only for Red Zone, spend, release (env) or irreversible asks', () => {
    assert.equal(receiptFor({ redZone: '', context: { reversibility: 'reversible' } }), null)
    assert.equal(receiptFor({ redZone: '' }), null)
    const r = receiptFor({ redZone: 'One-way migration.', context: { target_env: 'production', reversibility: 'irreversible', spend_cap: 400, spend_used: 120 } })
    assert.deepEqual(r, { redZone: 'One-way migration.', targetEnv: 'production', irreversible: true, spendCap: 400, spendUsed: 120 })
    assert.equal(receiptFor({ redZone: '', context: { target_env: 'staging' } })?.targetEnv, 'staging')
    assert.equal(receiptFor({ redZone: '', context: { spend_cap: 10 } })?.spendUsed, null)
  })

  it('meter and money formatting are clamped and plain', () => {
    assert.equal(spendMeterPct(400, 120), 30)
    assert.equal(spendMeterPct(100, 500), 100)
    assert.equal(spendMeterPct(100, -5), 0)
    assert.equal(spendMeterPct(0, 10), null)
    assert.equal(spendMeterPct(null, 10), null)
    assert.equal(money(400), '$400')
    assert.equal(money(120.5), '$120.50')
  })

  it('renders target env, spend cap meter and the irreversible callout', () => {
    const html = renderToStaticMarkup(createElement(ReceiptStripBlock as any, { receipt: receiptFor({ redZone: 'One-way.', context: { target_env: 'production', reversibility: 'irreversible', spend_cap: 400, spend_used: 360 } })! }))
    assert.match(html, /data-testid="ask-receipt-strip"/)
    assert.match(html, /data-testid="ask-receipt-red-zone"/)
    assert.match(html, /data-testid="ask-receipt-env"[^>]*>[\s\S]*production/)
    assert.match(html, /data-testid="ask-receipt-irreversible"/)
    assert.match(html, /role="meter"/)
    assert.match(html, /aria-valuenow="90"/)
    assert.match(html, /\$360/)
    assert.match(html, /\$400/)
  })
})

describe('provenance on owner-asserted strips (Needs Decision v1.1)', () => {
  const impact = diffImpactFor({ pr: '#412', pr_additions: 84, pr_deletions: 19, pr_files: 6, ci: 'green', key_hunk: '- a\n+ b' })!
  const receipt = receiptFor({ redZone: 'One-way.', context: { target_env: 'production', reversibility: 'irreversible', spend_cap: 400, spend_used: 360 } })!

  it('each strip ends with "per <owner> · <age>" so agent-asserted facts never read as board-verified', () => {
    const diff = renderToStaticMarkup(createElement(DiffImpactBlock as any, { impact, provenance: 'per Helios agent · 2h' }))
    assert.match(diff, /data-testid="ask-diff-provenance"[^>]*>[\s\S]*per Helios agent · 2h/)
    const rcpt = renderToStaticMarkup(createElement(ReceiptStripBlock as any, { receipt, provenance: 'per Helios agent · 2h' }))
    assert.match(rcpt, /data-testid="ask-receipt-provenance"[^>]*>[\s\S]*per Helios agent · 2h/)
  })

  it('renders no provenance at all without an owner, so a strip never claims a source it lacks', () => {
    for (const html of [
      renderToStaticMarkup(createElement(DiffImpactBlock as any, { impact })),
      renderToStaticMarkup(createElement(DiffImpactBlock as any, { impact, provenance: '   ' })),
      renderToStaticMarkup(createElement(ReceiptStripBlock as any, { receipt })),
    ]) {
      assert.doesNotMatch(html, /provenance/)
      assert.doesNotMatch(html, /per /)
    }
  })

  it('keeps the provenance after the facts, so it reads as a byline and not as a leading value', () => {
    const diff = renderToStaticMarkup(createElement(DiffImpactBlock as any, { impact, provenance: 'per Helios agent · 2h' }))
    assert.ok(diff.indexOf('+84') < diff.indexOf('per Helios agent'), '+84 precedes the byline')
    assert.ok(diff.indexOf('CI green') < diff.indexOf('per Helios agent'), 'CI precedes the byline')
    const rcpt = renderToStaticMarkup(createElement(ReceiptStripBlock as any, { receipt, provenance: 'per Helios agent · 2h' }))
    assert.ok(rcpt.indexOf('$400') < rcpt.indexOf('per Helios agent'), 'the spend cap precedes the byline')
  })
})

describe('side-by-side option cards (bd-hdmub.4.2)', () => {
  const options = ['Cut over at 02:00', 'Cut over now', 'Keep the old indexer']
  const details = [
    { label: 'Cut over at 02:00', consequence: 'Five minutes of stale reads', tags: ['fast', 'night window'] },
    { label: 'Keep the old indexer', consequence: 'No change', tags: ['safe'] },
  ]

  it('needs at least two detailed listed options; the recommendation is preselected', () => {
    assert.deepEqual(optionCardsFor({ options: ['Only one'], details }), [])
    assert.deepEqual(optionCardsFor({ options, details: details.slice(0, 1) }), [])
    assert.deepEqual(optionCardsFor({ options: ['A', 'B'], details: [{ label: 'Not listed', consequence: 'x' }, { label: 'B', consequence: 'y' }] }), [])
    const cards = optionCardsFor({ options, details, recIndex: 0 })
    assert.equal(cards.length, 3)
    assert.equal(cards[0].recommended, true)
    assert.equal(cards[1].recommended, false)
    assert.equal(cards[1].consequence, '')
    assert.equal(cards[2].tags[0], 'safe')
    assert.equal(optionCardsFor({ options, details, recIndex: null }).some((c) => c.recommended), false)
  })

  it('renders a radiogroup with one checked card and keyboard-reachable buttons', () => {
    const html = renderToStaticMarkup(createElement(OptionCardsBlock as any, { cards: optionCardsFor({ options, details, recIndex: 0 }), selectedKey: 'opt:0', onSelect: () => {}, labelId: 'lbl' }))
    assert.match(html, /role="radiogroup"/)
    assert.equal((html.match(/role="radio"/g) || []).length, 3)
    assert.equal((html.match(/aria-checked="true"/g) || []).length, 1)
    assert.equal((html.match(/data-testid="ask-option-card"/g) || []).length, 3)
    assert.match(html, /data-recommended="true"/)
    assert.match(html, /Five minutes of stale reads/)
    assert.match(html, /night window/)
    assert.match(html, /type="button"/) // real buttons: Tab/Enter/Space come for free
  })
})
