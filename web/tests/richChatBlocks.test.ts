import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { parseMarkdown } from '../src/components/markdownParser.ts'
import {
  isSafeImageSrc,
  MAX_RICH_BLOCKS_PER_MESSAGE,
  parseAmarylUiBlock,
  resolveRichBlocks,
} from '../src/components/chat-blocks/schema.ts'

describe('amaryl-ui declarative chat block schema & parser', () => {
  it('parses kpi blocks and clamps progress percentages to [0, 100]', () => {
    const spec = parseAmarylUiBlock(
      JSON.stringify({
        type: 'kpi',
        title: 'Eval Budget & Latency',
        items: [
          { label: 'Spend', value: '$1.42', target: '$5.00', pct: 28.4, tone: 'good' },
          { label: 'Warm p95', value: '310', unit: 'ms', delta: '-42ms', pct: 140, tone: 'ok' },
          { label: 'Pass rate', value: '94%', pct: -5, tone: 'warn' },
        ],
      }),
    )
    assert.ok(spec && spec.type === 'kpi')
    assert.equal(spec.items.length, 3)
    assert.equal(spec.items[0].pct, 28.4)
    assert.equal(spec.items[1].pct, 100)
    assert.equal(spec.items[1].tone, 'good')
    assert.equal(spec.items[2].pct, 0)
    assert.equal(spec.items[2].tone, 'warn')
  })

  it('parses waterfall blocks with sequential default offsets and explicit parallel offsets', () => {
    const spec = parseAmarylUiBlock(
      JSON.stringify({
        type: 'waterfall',
        title: 'Cold Start Phases',
        unit: 'ms',
        budget: 1500,
        steps: [
          { label: 'Hook 1', duration: 240, tone: 'primary' },
          { label: 'Query engine', duration: 610, tone: 'warn' },
          { label: 'Model stream', duration: 480, offset: 500, detail: 'overlapped', tone: 'good' },
        ],
      }),
    )
    assert.ok(spec && spec.type === 'waterfall')
    assert.equal(spec.steps[0].offset, 0)
    assert.equal(spec.steps[1].offset, 240)
    assert.equal(spec.steps[2].offset, 500)
    assert.equal(spec.total, 980)
    assert.equal(spec.budget, 1500)
  })

  it('parses scorecard blocks with pass/fail/flipped badges and metric columns', () => {
    const spec = parseAmarylUiBlock(
      JSON.stringify({
        type: 'scorecard',
        title: 'Eval Run #42',
        columns: [
          { key: 'lat', label: 'Latency', align: 'right' },
          { key: 'cost', label: 'Cost', align: 'right' },
        ],
        rows: [
          { name: 'Case A', status: 'flipped_pass', score: '0.96', delta: '+0.12', metrics: { lat: '410ms', cost: '$0.02' } },
          { name: 'Case B', status: 'flipped_fail', score: '0.41', note: 'Missing citation', metrics: { lat: '820ms' } },
        ],
      }),
    )
    assert.ok(spec && spec.type === 'scorecard')
    assert.equal(spec.columns.length, 2)
    assert.equal(spec.rows[0].status, 'flipped_pass')
    assert.equal(spec.rows[1].status, 'flipped_fail')
    assert.equal(spec.rows[0].metrics.lat, '410ms')
  })

  it('parses image-compare blocks and rejects unsafe image URLs', () => {
    const png1x1 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const valid = parseAmarylUiBlock(
      JSON.stringify({
        type: 'image-compare',
        title: 'Sidebar readability',
        viewport: '390px',
        before: { src: '/api/artifacts/before.png', label: 'Before' },
        after: { src: png1x1, label: 'After', caption: 'Higher contrast' },
      }),
    )
    assert.ok(valid && valid.type === 'image-compare')
    assert.equal(valid.viewport, '390px')
    assert.equal(valid.after.caption, 'Higher contrast')

    assert.equal(isSafeImageSrc('javascript:alert(1)'), false)
    assert.equal(isSafeImageSrc('data:text/html;base64,PHNjcmlwdD4='), false)
    assert.equal(isSafeImageSrc('//untrusted.example/img.png'), false)
    assert.equal(isSafeImageSrc('https://example.com/shot.png'), true)

    const unsafe = parseAmarylUiBlock(
      JSON.stringify({
        type: 'image-compare',
        before: { src: 'javascript:alert(1)', label: 'Before' },
        after: { src: png1x1, label: 'After' },
      }),
    )
    assert.equal(unsafe, null)
  })

  it('parses decision blocks with cost, recommendation highlight, and reply payloads', () => {
    const spec = parseAmarylUiBlock(
      JSON.stringify({
        type: 'decision',
        title: 'Run full benchmark sweep?',
        ask: 'Approving runs 40 fixtures against the candidate model.',
        cost: '$1.85',
        recommendation: 'run',
        options: [
          { id: 'run', label: 'Approve sweep', description: 'Runs all 40 cases (~4 min)', reply: 'Approved: run full benchmark sweep' },
          { id: 'sample', label: 'Run 10-case sample', cost: '$0.45', reply: 'Run 10-case sample only' },
        ],
      }),
    )
    assert.ok(spec && spec.type === 'decision')
    assert.equal(spec.cost, '$1.85')
    assert.equal(spec.options[0].recommended, true)
    assert.equal(spec.options[0].tone, 'primary')
    assert.equal(spec.options[1].recommended, false)
    assert.equal(spec.options[1].cost, '$0.45')
  })

  it('degrades invalid JSON or unknown types cleanly to plain markdown code blocks', () => {
    const md = [
      'Here is a broken payload:',
      '```amaryl-ui',
      '{ not valid json',
      '```',
      '```amaryl-ui',
      '{"type":"html","body":"<script>alert(1)</script>"}',
      '```',
    ].join('\n')

    const resolved = resolveRichBlocks(parseMarkdown(md))
    assert.equal(resolved.filter((b) => b.kind !== 'markdown').length, 0)
    assert.equal(resolved.filter((b) => b.kind === 'markdown' && b.block.type === 'code').length, 2)
  })

  it('enforces the per-message cap of 2 rich blocks across amaryl-ui and mermaid', () => {
    assert.equal(MAX_RICH_BLOCKS_PER_MESSAGE, 2)
    const md = [
      '```amaryl-ui',
      '{"type":"kpi","items":[{"label":"A","value":"1"}]}',
      '```',
      '```mermaid',
      'flowchart LR\n  A --> B',
      '```',
      '```amaryl-ui',
      '{"type":"kpi","items":[{"label":"Third","value":"3"}]}',
      '```',
    ].join('\n')

    const resolved = resolveRichBlocks(parseMarkdown(md))
    assert.equal(resolved[0].kind, 'amaryl-ui')
    assert.equal(resolved[1].kind, 'mermaid')
    assert.equal(resolved[2].kind, 'markdown')
    assert.equal(resolved[2].block.type, 'code')
  })

  it('enforces Obsidian-plum token discipline in AmarylRichBlock.tsx', () => {
    const src = readFileSync(
      path.resolve(import.meta.dirname, '../src/components/chat-blocks/AmarylRichBlock.tsx'),
      'utf8',
    )
    const antiSlop = /\b(zinc|slate|gray|neutral|stone)-\d|\[#[0-9a-f]{3,8}\]|\bdark:|\bring-offset-|\brounded-(xl|2xl|3xl)\b/i
    assert.equal(antiSlop.test(src), false, 'AmarylRichBlock.tsx must use Obsidian-plum semantic tokens only')
  })
})
