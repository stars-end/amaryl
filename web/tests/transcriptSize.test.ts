import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import {
  DEFAULT_TRANSCRIPT_SIZE,
  TRANSCRIPT_SIZE_EVENT,
  TRANSCRIPT_SIZE_STORAGE_KEY,
  applyTranscriptSizeToDom,
  loadTranscriptSize,
  saveTranscriptSize,
} from '../src/hooks/transcriptSize.ts'

const SRC_ROOT = path.resolve(import.meta.dirname, '../src')
const ANTI_SLOP_PATTERN =
  /\b(zinc|slate|gray|neutral|stone)-\d|\[#[0-9a-f]{3,8}\]|\bdark:|\bring-offset-|\brounded-(xl|2xl|3xl)\b/i

describe('transcriptSize cross-pane scaling & virtualizer re-measurement', () => {
  it('keeps AgySessionPane off-screen row measurements intact on transcriptSize change', () => {
    const agySrc = readFileSync(path.join(SRC_ROOT, 'components/AgySessionPane.tsx'), 'utf8')
    assert.match(agySrc, /lastMeasuredSizeRef\s*=\s*useRef\(transcriptSize\)/, 'AgySessionPane: missing lastMeasuredSizeRef tracking')
    const effectMatch = agySrc.match(
      /useEffect\(\(\)\s*=>\s*\{[\s\S]*?lastMeasuredSizeRef\.current\s*===\s*transcriptSize[\s\S]*?\},\s*\[transcriptSize,\s*active/,
    )
    assert.ok(effectMatch, 'AgySessionPane: missing transcriptSize effect')
    assert.doesNotMatch(
      effectMatch[0],
      /\.measure\(\)/,
      'AgySessionPane: transcriptSize effect must not wipe the full item-size cache',
    )
    assert.match(
      effectMatch[0],
      /remeasureMountedRows/,
      'AgySessionPane: transcriptSize effect should re-measure only mounted rows',
    )
    assert.match(agySrc, /data-transcript-size=\{transcriptSize\}/, 'AgySessionPane: missing scoped data-transcript-size')
    assert.match(agySrc, /<TranscriptSizeToggle\s+size=\{transcriptSize\}\s+onChange=\{setTranscriptSize\}\s*\/>/)

    const ocSrc = readFileSync(path.join(SRC_ROOT, 'components/OpenCodeSessionPane.tsx'), 'utf8')
    assert.match(ocSrc, /lastMeasuredSizeRef\s*=\s*useRef\(transcriptSize\)/, 'OpenCodeSessionPane: missing lastMeasuredSizeRef tracking')
    assert.match(
      ocSrc,
      /useEffect\(\(\)\s*=>\s*\{[\s\S]*?lastMeasuredSizeRef\.current\s*===\s*transcriptSize[\s\S]*?\.measure\(\)[\s\S]*?\.measureElement\(row\)[\s\S]*?\},\s*\[transcriptSize,\s*active/,
      'OpenCodeSessionPane: missing useEffect re-measuring virtualizer and mounted rows on transcriptSize/active change',
    )
    assert.match(ocSrc, /data-transcript-size=\{transcriptSize\}/, 'OpenCodeSessionPane: missing scoped data-transcript-size')
    assert.match(ocSrc, /<TranscriptSizeToggle\s+size=\{transcriptSize\}\s+onChange=\{setTranscriptSize\}\s*\/>/)
  })

  it('scopes --transcript-font-size on both :root and pane [data-transcript-size] selectors and scales all prose/terminal rules', () => {
    const tokensCss = readFileSync(path.join(SRC_ROOT, 'tokens.css'), 'utf8') + readFileSync(path.join(SRC_ROOT, 'schemes/surfaces.css'), 'utf8')
    const agyCss = readFileSync(path.join(SRC_ROOT, 'components/agy-pane.css'), 'utf8')

    for (const selector of [
      ":root[data-transcript-size='s'],\n[data-transcript-size='s']",
      ":root[data-transcript-size='m'],\n[data-transcript-size='m']",
      ":root[data-transcript-size='l'],\n[data-transcript-size='l']",
      ":root[data-transcript-size='m'],\n  [data-transcript-size='m']",
    ]) {
      assert.ok(tokensCss.includes(selector), `tokens.css missing scoped selector pair:\n${selector}`)
    }

    assert.match(agyCss, /\.agy-text\s*\{[\s\S]*?font-size:\s*var\(--transcript-font-size\);/)
    assert.match(agyCss, /\.agy-md\s*\{[\s\S]*?font-size:\s*var\(--transcript-font-size\);/)
    assert.match(agyCss, /\.rex-term__canvas\s*\{[\s\S]*?font-size:\s*calc\(var\(--transcript-font-size\)/)
    assert.ok(agyCss.split('\n').length <= 250, `agy-pane.css exceeded 250 LOC budget (${agyCss.split('\n').length})`)
  })

  it('wires useTranscriptSize and removes fixed text-* overrides on prose across all session panes', () => {
    const primitivesSrc = readFileSync(path.join(SRC_ROOT, 'components/sessionViewPrimitives.tsx'), 'utf8')
    const agySrc = readFileSync(path.join(SRC_ROOT, 'components/AgySessionPane.tsx'), 'utf8')
    const ocSrc = readFileSync(path.join(SRC_ROOT, 'components/OpenCodeSessionPane.tsx'), 'utf8')
    const rexSrc = readFileSync(path.join(SRC_ROOT, 'components/RexTerminalPane.tsx'), 'utf8')
    const cfSrc = readFileSync(path.join(SRC_ROOT, 'components/CfHarnessPane.tsx'), 'utf8')
    const composerSrc = readFileSync(path.join(SRC_ROOT, 'components/AgyComposer.tsx'), 'utf8')

    // Zero hardcoded text-xs / text-[13px] on .agy-text or .rex-term__canvas prose elements
    for (const [name, src] of [
      ['sessionViewPrimitives.tsx', primitivesSrc],
      ['AgySessionPane.tsx', agySrc],
      ['OpenCodeSessionPane.tsx', ocSrc],
      ['RexTerminalPane.tsx', rexSrc],
      ['CfHarnessPane.tsx', cfSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /className="[^"]*\bagy-text\b[^"]*\btext-(?:xs|sm|\[1[0-4]px\])/,
        `${name}: fixed font-size utility found on .agy-text prose container`,
      )
      assert.doesNotMatch(
        src,
        /className="[^"]*\brex-term__canvas\b[^"]*\btext-\[1[0-4]px\]/,
        `${name}: fixed font-size utility found on .rex-term__canvas`,
      )
    }

    // Thinking wrapper around SimpleMarkdown must not force text-xs
    assert.doesNotMatch(
      primitivesSrc,
      /text-xs[^"]*">\s*<SimpleMarkdown/,
      'sessionViewPrimitives.tsx: fixed text-xs wrapper found around SimpleMarkdown',
    )

    // RexTerminalPane and CfHarnessPane also sync with shared S/M/L transcript size
    for (const [name, src] of [
      ['RexTerminalPane.tsx', rexSrc],
      ['CfHarnessPane.tsx', cfSrc],
    ] as const) {
      assert.match(src, /useTranscriptSize/, `${name}: missing useTranscriptSize hook`)
      assert.match(src, /data-transcript-size=\{transcriptSize\}/, `${name}: missing data-transcript-size`)
      assert.match(src, /<TranscriptSizeToggle\s+size=\{transcriptSize\}\s+onChange=\{setTranscriptSize\}\s*\/>/)
      assert.match(src, /agy-composer__input/, `${name}: composer should scale with agy-composer__input`)
    }

    // AgyComposer explicitly overrides Textarea base text-[13px] with var(--transcript-font-size)
    assert.match(composerSrc, /agy-composer__input[^"]*text-\[length:var\(--transcript-font-size\)\]/)

    // Enforce Opus 5.5 token discipline on every modified TSX file
    for (const [name, src] of [
      ['sessionViewPrimitives.tsx', primitivesSrc],
      ['AgySessionPane.tsx', agySrc],
      ['OpenCodeSessionPane.tsx', ocSrc],
      ['RexTerminalPane.tsx', rexSrc],
      ['CfHarnessPane.tsx', cfSrc],
      ['AgyComposer.tsx', composerSrc],
    ] as const) {
      const m = src.match(ANTI_SLOP_PATTERN)
      assert.equal(m, null, `${name}: forbidden anti-slop token "${m?.[0]}"`)
    }
  })

  it('preserves explicit storage lookup and falls back to DOM dataset when storage is absent', () => {
    assert.equal(TRANSCRIPT_SIZE_STORAGE_KEY, 'amaryl:transcript-size')
    assert.equal(TRANSCRIPT_SIZE_EVENT, 'amaryl:transcript-size-change')
    assert.equal(DEFAULT_TRANSCRIPT_SIZE, 'm')

    const throwingStorage = {
      getItem: () => {
        throw new Error('storage blocked')
      },
      setItem: () => {
        throw new Error('storage blocked')
      },
    }
    assert.equal(loadTranscriptSize(throwingStorage), 'm')
    assert.equal(saveTranscriptSize('l', throwingStorage), 'l')

    const prevDoc = (globalThis as Record<string, unknown>).document
    try {
      const fakeRoot = { dataset: {} as DOMStringMap } as HTMLElement
      applyTranscriptSizeToDom('l', fakeRoot)
      ;(globalThis as Record<string, unknown>).document = { documentElement: fakeRoot }
      assert.equal(loadTranscriptSize(), 'l')
    } finally {
      if (prevDoc === undefined) {
        delete (globalThis as Record<string, unknown>).document
      } else {
        ;(globalThis as Record<string, unknown>).document = prevDoc
      }
    }
  })
})
