/** Context X-Ray, quota-exhausted classification, and compact thinking headline helpers. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  classifyQuotaExhausted,
  quotaBannerMessage,
} from '../src/lib/quotaExhausted.ts'
import {
  formatCompactTokens,
  growthHint,
  normalizeContextXray,
  sourceShare,
  windowFillPct,
} from '../src/lib/contextXray.ts'
import {
  firstReasoningLine,
  resolveThinkingHeadline,
  resolveThinkingTooltip,
  singleLineHeadline,
} from '../src/lib/thinkingHeadlines.ts'
import { loadTsx } from './helpers/loadTsx.ts'

test('quota classifier recognizes structured flag and exact ACP/quota errors only', () => {
  assert.equal(classifyQuotaExhausted({ quota_exhausted: true }), true)
  assert.equal(classifyQuotaExhausted({ error: 'ACP RPC error -32003: quota' }), true)
  assert.equal(classifyQuotaExhausted({ error: '{"type":"provider.quota"}' }), true)
  assert.equal(classifyQuotaExhausted({ error: 'quota_exhausted' }), true)
  assert.equal(classifyQuotaExhausted({ error: 'Quota exhausted for today' }), true)
  assert.equal(classifyQuotaExhausted({ error: 'usage limit reached' }), true)
  assert.equal(classifyQuotaExhausted({ error: 'usage limit exhausted' }), true)
  assert.equal(classifyQuotaExhausted({ error: 'upstream timeout' }), false)
  assert.equal(classifyQuotaExhausted({ error: 'error code -32000' }), false)
  assert.equal(classifyQuotaExhausted({ quota_exhausted: false }), false)
  assert.equal(classifyQuotaExhausted(null), false)
  assert.match(quotaBannerMessage('Primary'), /Primary's quota is exhausted/)
})

test('context normalization keeps upstream stats and derives a fallback when absent', () => {
  const upstream = normalizeContextXray(
    {
      used: 128000,
      size: 200000,
      sources: { system: 10000, tools: 30000, messages: 78000, cache: 10000, media: 0 },
      compactions: 2,
      turns: [
        { turn: 1, tokens: 40000, cache_read: 30000 },
        { turn: 2, tokens: 50000, cache_read: 40000 },
        { turn: 3, tokens: 55000, cache_read: 5000 },
        { turn: 4, tokens: 60000, cache_read: 40000 },
      ],
      cache_busts: 1,
      origin: 'upstream',
    },
    null,
  )
  assert.ok(upstream)
  assert.equal(upstream.origin, 'upstream')
  assert.equal(upstream.used, 128000)
  assert.equal(upstream.size, 200000)
  assert.equal(windowFillPct(upstream), 64)
  assert.equal(windowFillPct({ ...upstream, used: 190000 }), 95)
  assert.equal(growthHint(upstream), 'growing')
  assert.equal(upstream.cache_busts, 1)
  assert.ok(sourceShare(upstream, 'tools') > 0.2 && sourceShare(upstream, 'tools') < 0.25)
  assert.equal(upstream.turns[2].cache_bust, true)
  const backendDerived = normalizeContextXray(
    { used: 30000, size: 120000, sources: { messages: 30000 }, origin: 'derived' },
    null,
  )
  assert.equal(backendDerived!.origin, 'derived')

  const runaway = normalizeContextXray(
    {
      used: 150000,
      size: 200000,
      sources: { messages: 150000 },
      turns: [
        { tokens: 20000 },
        { tokens: 40000 },
        { tokens: 80000 },
        { tokens: 140000 },
      ],
    },
    null,
  )
  assert.equal(growthHint(runaway!), 'runaway')
  const reset = normalizeContextXray(
    {
      used: 30000,
      size: 200000,
      turns: [{ tokens: 120000 }, { tokens: 30000 }],
    },
    null,
  )
  assert.equal(growthHint(reset!), 'compaction_reset')

  const tokens = { used: 30000, size: 120000, cache: { read: 12000, write: 3000 } }
  const fallbackMessages = [
    { role: 'system', text: 'You are helpful.' },
    { role: 'user', text: 'Explain the parser.' },
    {
      role: 'assistant',
      text: 'It parses tokens.',
      reasoning: 'Check the lexer first.',
      tools: [{ title: 'Read', input: 'parser.py', output: 'class Parser' }],
      tokens: { used: 18000, cache: { read: 15000, write: 1000 } },
    },
    { role: 'system', text: 'Compacted', source: 'compaction' },
  ]
  const derived = normalizeContextXray(null, { tokens, messages: fallbackMessages })
  assert.ok(derived)
  assert.equal(derived.origin, 'derived')
  assert.equal(derived.used, 30000)
  assert.equal(derived.size, 120000)
  assert.equal(derived.sources.cache, 15000)
  assert.ok(derived.sources.system > 0 && derived.sources.messages > 0 && derived.sources.tools > 0)
  assert.equal(derived.compactions, 1)
  assert.equal(derived.turns.length, 1)
  assert.equal(normalizeContextXray(null, { tokens: { used: 0 }, messages: [] }), null)
})

test('compact token formatting and thinking headlines', () => {
  assert.equal(formatCompactTokens(128000), '128k')
  assert.equal(formatCompactTokens(1234), '1.2k')
  assert.equal(formatCompactTokens(999), '999')
  assert.equal(formatCompactTokens(2_500_000), '2.5M')

  assert.equal(singleLineHeadline('  one\n two\tthree  '), 'one two three')
  assert.equal(singleLineHeadline('x'.repeat(200), 20).length, 20)
  assert.equal(firstReasoningLine('\n\n  first real line\nsecond'), 'first real line')
  assert.equal(
    resolveThinkingHeadline({
      thinking_title: 'Title',
      thinking_update: 'Latest update',
      thinking_updates: ['Earlier', 'Earlier two'],
    }),
    'Latest update',
  )
  assert.equal(
    resolveThinkingHeadline({ thinking_title: 'Title', thoughts: 'fallback line' }),
    'Title',
  )
  assert.equal(
    resolveThinkingHeadline({ thinking_updates: ['Old step', 'Newest step'] }),
    'Newest step',
  )
  assert.equal(
    resolveThinkingHeadline({ thoughts: '\n  Reasoning first line\nmore' }),
    'Reasoning first line',
  )
  assert.equal(resolveThinkingHeadline({}), '')
  assert.equal(
    resolveThinkingTooltip({ thinking_title: 'Plan', thinking_update: 'Read file' }),
    'Plan · Read file',
  )
  assert.equal(resolveThinkingTooltip({ thoughts: 'Only reasoning' }), 'Only reasoning')
})

test('quota banner and context x-ray render meaningful, accessible markup', async () => {
  const { QuotaExhaustedBanner } = (await loadTsx('src/components/QuotaExhaustedBanner.tsx')) as {
    QuotaExhaustedBanner: (p: Record<string, unknown>) => unknown
  }
  assert.equal(
    renderToStaticMarkup(createElement(QuotaExhaustedBanner, { input: { error: 'timeout' } })),
    '',
  )
  const quotaHtml = renderToStaticMarkup(
    createElement(QuotaExhaustedBanner, {
      input: { quota_exhausted: true, error: 'ACP RPC error -32003' },
      accountLabel: 'Primary',
    }),
  )
  assert.match(quotaHtml, /quota-exhausted-banner/)
  assert.match(quotaHtml, /Primary/)
  assert.match(quotaHtml, /quota is exhausted/)
  assert.match(quotaHtml, /Switch account/)
  assert.match(quotaHtml, /Open Quotas/)

  const { ContextXRayDrawer } = (await loadTsx('src/components/ContextXRayDrawer.tsx')) as {
    ContextXRayDrawer: (p: Record<string, unknown>) => unknown
  }
  const stats = normalizeContextXray(
    {
      used: 100000,
      size: 200000,
      sources: { system: 10000, tools: 20000, messages: 60000, cache: 5000, media: 0 },
      compactions: 2,
      turns: [
        { turn: 1, tokens: 30000, cache_read: 20000 },
        { turn: 2, tokens: 60000, cache_read: 500 },
      ],
      origin: 'upstream',
    },
    null,
  )
  assert.equal(
    renderToStaticMarkup(
      createElement(ContextXRayDrawer, { open: false, onClose: () => {}, stats, sessionLabel: 'Demo' }),
    ),
    '',
  )
  const drawerHtml = renderToStaticMarkup(
    createElement(ContextXRayDrawer, {
      open: true,
      onClose: () => {},
      stats,
      sessionLabel: 'Demo session',
      model: 'fixture-model',
    }),
  )
  assert.match(drawerHtml, /Context X-Ray/)
  assert.match(drawerHtml, /context-xray-drawer/)
  assert.match(drawerHtml, /100k/)
  assert.match(drawerHtml, /200k/)
  assert.match(drawerHtml, /50%/)
  assert.match(drawerHtml, /xray-compaction-count[^>]*>2</)
  assert.match(drawerHtml, /xray-cache-busts/)
  assert.match(drawerHtml, /Compaction reset|Growing|Runaway loop risk|Steady/)
})
