import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseSchemes } from '../src/lib/schemes.ts'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { cn } from '../src/lib/utils.ts'
import { matchMediaQuery } from '../src/hooks/useMediaQuery.ts'

const SRC_ROOT = path.resolve(import.meta.dirname, '../src')
const UI_DIR = path.join(SRC_ROOT, 'components/ui')

const EXPECTED_UI_PRIMITIVES = [
  'badge.tsx',
  'button.tsx',
  'card.tsx',
  'chart.tsx',
  'checkbox.tsx',
  'collapsible.tsx',
  'command.tsx',
  'dialog.tsx',
  'drawer.tsx',
  'dropdown-menu.tsx',
  'input.tsx',
  'popover.tsx',
  'progress.tsx',
  'responsive-sheet.tsx',
  'scroll-area.tsx',
  'select.tsx',
  'separator.tsx',
  'sheet.tsx',
  'slider.tsx',
  'switch.tsx',
  'table.tsx',
  'tabs.tsx',
  'textarea.tsx',
  'tooltip.tsx',
]

const ANTI_SLOP_PATTERN =
  /\b(zinc|slate|gray|neutral|stone)-\d|\[#[0-9a-f]{3,8}\]|\bdark:|\bring-offset-|\brounded-(xl|2xl|3xl)\b/i

describe('UI Foundation utilities and hooks', () => {
  it('cn() merges conditional classes and resolves Tailwind conflicts', () => {
    assert.equal(cn('px-2 py-1', false && 'hidden', 'px-4'), 'py-1 px-4')
    assert.equal(cn('bg-card text-muted-foreground', 'bg-accent text-foreground'), 'bg-accent text-foreground')
    assert.equal(cn('rounded-md', undefined, null, 'border border-border'), 'rounded-md border border-border')
  })

  it('matchMediaQuery safely falls back to false in Node without window.matchMedia', () => {
    assert.equal(matchMediaQuery('(max-width: 640px)'), false)
    assert.equal(matchMediaQuery('(prefers-color-scheme: dark)'), false)
  })
})

describe('Obsidian-plum semantic tokens and Tailwind v4 wiring', () => {
  it('defines all required shadcn semantic tokens and @theme inline mappings in tokens.css', () => {
    const tokensCss = readFileSync(path.join(SRC_ROOT, 'tokens.css'), 'utf8')
    const stylesCss = readFileSync(path.join(SRC_ROOT, 'styles.css'), 'utf8')
    const mainTsx = readFileSync(path.join(SRC_ROOT, 'main.tsx'), 'utf8')

    const requiredRootTokens = [
      '--background: #0e0b0f;',
      '--foreground: #f4f2f4;',
      '--card: #111015;',
      '--card-foreground: #f4f2f4;',
      '--popover: #141116;',
      '--popover-foreground: #f4f2f4;',
      '--primary: #8835df;',
      '--primary-foreground: #f4f2f4;',
      '--secondary: #222026;',
      '--secondary-foreground: #f4f2f4;',
      '--muted: #141116;',
      '--muted-foreground: #96909b;',
      '--accent: #29232d;',
      '--accent-foreground: #f4f2f4;',
      '--destructive: #f26064;',
      '--destructive-foreground: #f4f2f4;',
      '--border: #28242c;',
      '--input: #39333e;',
      '--ring: #9839e8;',
      '--chart-1: #a571e4;',
      '--chart-2: #28c840;',
      '--chart-3: #f3bd60;',
      '--chart-4: #96909b;',
      '--chart-5: #68626d;',
      '--radius: 8px;',
      '--sidebar: #09080b;',
      '--sidebar-foreground: #f4f2f4;',
      '--sidebar-border: #252127;',
      '--sidebar-accent: #29232d;',
      '--sidebar-accent-foreground: #f4f2f4;',
      '--shadow-popover: 0 8px 24px rgb(0 0 0 / 0.45);',
    ]

    // Every shadcn token resolves, through the scheme layer, to the calm palette the app shipped
    // before schemes existed (calm is opt-in now; the test reads the calm block, not the default). tokens.css itself holds no literal: the values live in src/schemes/.
    const schemesCss =
      readFileSync(path.join(SRC_ROOT, 'schemes/primitives.css'), 'utf8') +
      readFileSync(path.join(SRC_ROOT, 'schemes/surfaces.css'), 'utf8')
    const calm = parseSchemes(schemesCss).calm
    const resolve = (name: string): string => {
      const decl = tokensCss.split('\n').find((l) => !l.includes('@theme') && l.trim().startsWith(name + ':'))
      assert.ok(decl, `tokens.css missing ${name}`)
      const m = [null, decl.slice(decl.indexOf(':') + 1).split(';')[0].trim()]
      assert.ok(m, `tokens.css missing ${name}`)
      let v = m[1].trim()
      const seen = new Set<string>()
      while (v.startsWith('var(')) {
        const inner = v.slice(4, -1)
        assert.ok(!seen.has(inner), `${name} cycles through ${inner}`)
        seen.add(inner)
        assert.ok(calm[inner], `calm scheme does not define ${inner} (needed by ${name})`)
        v = calm[inner]
      }
      return v
    }
    for (const token of requiredRootTokens) {
      const [name, literal] = token.split(': ')
      assert.equal(resolve(name) + ';', literal, `${name} no longer resolves to the shipped colour`)
    }
    assert.doesNotMatch(tokensCss, /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\boklch\(/, 'tokens.css must hold no literal colour')

    assert.ok(tokensCss.includes('@theme inline'), 'tokens.css missing @theme inline block')
    assert.ok(tokensCss.includes('--color-background: var(--background);'))
    assert.ok(tokensCss.includes('--color-card: var(--card);'))
    assert.ok(tokensCss.includes('--color-popover: var(--popover);'))
    assert.ok(tokensCss.includes('--color-primary: var(--primary);'))
    assert.ok(tokensCss.includes('--color-border: var(--border);'))
    assert.ok(tokensCss.includes('--color-ring: var(--ring);'))
    assert.ok(tokensCss.includes('--color-chart-1: var(--chart-1);'))
    assert.ok(tokensCss.includes('--color-chart-5: var(--chart-5);'))

    // Legacy Juice tokens preserved, resolved through the scheme layer to the shipped colours
    assert.equal(resolve('--color-bg-0') + ';', '#09080b;')
    assert.equal(resolve('--color-sidebar') + ';', '#161318;')
    // The Tailwind `accent` palette is the raised surface (the same one as --accent), so bg-accent
    // hover washes and active segments never paint the saturated fill under light ink; the brand
    // fill is `accent-fill`, with the on-accent ink as its foreground.
    assert.equal(resolve('--color-accent') + ';', resolve('--accent') + ';')
    assert.equal(resolve('--color-accent-foreground') + ';', resolve('--accent-foreground') + ';')
    assert.equal(resolve('--color-accent-fill') + ';', '#8835df;')
    assert.equal(resolve('--color-accent-fill-foreground') + ';', calm['--c-on-accent'] + ';')

    assert.ok(stylesCss.includes('@import "tw-animate-css";'), 'styles.css missing tw-animate-css import')
    assert.match(mainTsx, /<TooltipProvider delayDuration=\{250\}>/)
  })
})

describe('Token discipline & anti-slop guard for components/ui/*', () => {
  it('ships all 24 expected primitives and enforces zero raw gray/hex/dark:/ring-offset/rounded-xl+ classes', () => {
    const actualFiles = readdirSync(UI_DIR)
      .filter((name) => name.endsWith('.tsx'))
      .sort()

    assert.deepEqual(actualFiles, EXPECTED_UI_PRIMITIVES)

    const violations: string[] = []
    for (const file of actualFiles) {
      const content = readFileSync(path.join(UI_DIR, file), 'utf8')
      const lines = content.split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        const match = lines[i].match(ANTI_SLOP_PATTERN)
        if (match) {
          violations.push(`${file}:${i + 1}: forbidden token "${match[0]}"`)
        }
      }
    }

    assert.deepEqual(violations, [], `Anti-slop violations found:\n${violations.join('\n')}`)
  })
})
