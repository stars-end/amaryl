/**
 * Two-row pane headers and the wide session dropdown (founder decision, sessions view).
 *
 * Pinned by source assertions, so a refactor of the panes cannot quietly bring back the
 * single cramped 38px strip where the title was 11px muted and hidden at 4x1:
 *
 *   header   Row 1 = switcher + session title (>= 15px semibold, always shown) + actions;
 *            Row 2 = model / effort / view / size / tokens and secondary controls (11px).
 *   token    --pane-header-h names the full two-row height, so the floating slot toast
 *            layer (toolbar + header + gap) stays below Row 2.
 *   switcher the desktop list is >= 540px wide (clamped to the viewport) and the row
 *            title wraps to two lines instead of truncating.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')
const PANES = ['../src/sessions/SessionCanvas.tsx', '../src/components/OpenCodeSessionPane.tsx', '../src/components/AgySessionPane.tsx', '../src/components/CfHarnessPane.tsx']

describe('two-row pane header', () => {
  it('every pane surface splits its header into a Row 1 (identity + title + actions) and a Row 2 (controls)', () => {
    for (const f of PANES) {
      const src = read(f)
      // The header box no longer carries the fixed 28px (h-7) height: it holds two rows and is sized by the token.
      const header = /className="am-pane-hd am-pane-hd--[a-z]+[^"]*"/.exec(src)?.[0] ?? /className="am-pane-toolbar am-pane-hd[^"]*"/.exec(src)?.[0] ?? ''
      assert.match(header, /\bam-pane-hd--rows\b/, `${f}: header declares the two-row layout`)
      assert.doesNotMatch(header, /\bh-7\b|\bh-\[/, `${f}: the fixed single-row h-7 header is gone`)
      assert.match(src, /am-pane-hd__r1/, `${f}: Row 1`)
      assert.match(src, /am-pane-hd__r2/, `${f}: Row 2`)
      // Row 1 comes first in the header and holds the title; Row 2 follows with the controls.
      const r1 = src.indexOf('am-pane-hd__r1')
      const r2 = src.indexOf('am-pane-hd__r2')
      const headerStart = src.indexOf('am-pane-hd--rows')
      assert.ok(headerStart < r1 && r1 < r2, `${f}: Row 1 precedes Row 2`)
    }
  })

  it('Row 1 shows the session title at >= 15px semibold in the foreground ink, never hidden by a container query', () => {
    for (const f of PANES) {
      const src = read(f)
      const at = src.indexOf('data-testid="pane-header-title"')
      const title = src.slice(Math.max(0, at - 260), at + 60)
      assert.ok(at > 0, `${f}: Row 1 carries the title test id`)
      assert.match(title, /text-\[(15|16)px\]/, `${f}: title is 15-16px`)
      assert.match(title, /font-semibold|font-bold/, `${f}: title is semibold`)
      assert.match(title, /text-foreground/, `${f}: title uses the foreground ink, not muted`)
    }
    const shell = read('../src/shell/shell.css')
    // No container tier may hide the title any more: the title is the point of Row 1.
    const tiers = shell.slice(shell.indexOf('@container am-pane'))
    assert.doesNotMatch(tiers, /\.am-pane-hd__title \{ display: none; \}/, 'no container query hides the title')
    // The switcher trigger is Row 1's primary identity at every tier: when the adjacent title repeats
    // it, the copy is dropped everywhere (the trigger always spells out `<repo> / <title>`; it never
    // shrinks down to `[N] ● ▾`).
    assert.match(shell, /\.am-pane-hd__title\[data-redundant='true'\] \{ display: none; \}/)
    const narrowTier = tiers.slice(tiers.indexOf('@container am-pane (max-width: 280px)'))
    assert.doesNotMatch(narrowTier, /\.am-pane-hd__title\[data-redundant='true'\]/)
    for (const f of PANES) assert.match(read(f), /data-redundant=\{(?:chrome\?|d)\.titleRepeatsTrigger \|\| undefined\}/, `${f}: Row 1 title yields to the trigger`)
    // Inside the fixed-height header the title is one line that gives way with an ellipsis (never by
    // hiding); the full title is on the element and wraps in the dropdown rows.
    assert.match(shell, /\.am-pane-hd__title \{ max-width: 100%; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; \}/)
  })

  it('the header token names the two-row height and the toast layer still clears it', () => {
    const pane = read('../src/schemes/pane.css')
    const shell = read('../src/shell/shell.css')
    const base = /--pane-header-h: (\d+)px;/.exec(pane.slice(0, pane.indexOf("data-arrangement='row'")))
    const row = /\.am-quad-grid\[data-arrangement='row'\] \.am-pane-frame \{ --pane-header-h: (\d+)px; \}/.exec(pane)
    assert.ok(base && Number(base[1]) >= 56, `base header ${base?.[1]}px: two rows need at least 56px`)
    assert.ok(row && Number(row[1]) >= 60, `4x1 header ${row?.[1]}px: two rows need at least 60px`)
    // The shell mirrors the token for the portalled toast layer; it must match the pane values.
    const shellBase = /\.oc-shell \{ --pane-header-h: (\d+)px; \}/.exec(shell)
    const shellRow = /\.oc-shell\[data-quad-arrangement='row'\] \{ --pane-header-h: (\d+)px; \}/.exec(shell)
    assert.equal(shellBase?.[1], base?.[1], 'shell --pane-header-h mirrors the pane token')
    assert.equal(shellRow?.[1], row?.[1], 'shell 4x1 --pane-header-h mirrors the pane token')
    assert.match(read('../src/sessions/SessionCanvas.tsx'), /top-\[calc\(var\(--toolbar-h\)\+var\(--pane-header-h\)\+8px\)\]/)
  })

  it('the Agy Row 1 text actions (Threads, + New) go icon-only in the compact pane tier, and never lose their name', () => {
    const shell = read('../src/shell/shell.css')
    const agy = read('../src/components/AgySessionPane.tsx')
    // Both buttons carry the icon, the word and an accessible name, so the name survives when the
    // compact tier hides the word (aria-label names the button; the visible word is not its name source).
    for (const [label, word, icon] of [['Threads', 'Threads', 'History'], ['+ New', '+ New', 'MessageSquarePlus']]) {
      const at = agy.indexOf(`aria-label="${label}"`)
      assert.ok(at > 0, `${label}: the button has an aria-label`)
      const button = agy.slice(at, agy.indexOf('</Button>', at))
      assert.match(button, new RegExp(`<${icon} [^>]*am-pane-hd__action-icon`), `${label}: carries its ${icon} icon`)
      assert.ok(button.includes(`am-pane-hd__action-word">${word}<`), `${label}: carries its word`)
      assert.match(button, /title="[^"]+"/, `${label}: keeps its tooltip`)
    }
    // The compact tier hides the word and paints the icon in the SAME container query. Its icon rule is
    // prefixed (.am-pane-frame) so it outranks the unconditional default below whatever the source
    // order: a same-specificity default placed after this block wins instead, and the compact tier shows
    // empty icon buttons (the identity still fits, so the e2e fit gates alone stay green).
    // The icon buttons are the same 1.5rem box as the other Row 1 icon buttons (size-6, 19.5px at
    // the 13px root): the old 24px was wider than every control beside them and, with gap-1.5,
    // clipped the switcher title by ~9px in the 1440x900 2x1 agy column.
    const compact = /@container am-pane \(max-width: (\d+)px\) \{\s*\.am-pane-hd__action-word \{ display: none; \}\s*\.am-pane-hd__action \{ width: 1\.5rem; padding: 0; \}\s*(\.am-pane-frame )?\.am-pane-hd__action-icon \{ display: block; \}/.exec(shell)
    assert.ok(compact, 'the compact tier hides the words and shows the icons together')
    // The compact tier also tightens the Agy tail's gaps (gap-1.5 -> gap-1): the footprint, not
    // only the words, gives the trigger label its room. Scoped to the agy header: the OpenCode
    // Row 1 tail already uses gap-0.5 and must not be widened.
    assert.match(shell, /\.am-pane-hd--agy > \.am-pane-hd__r1 > \.am-pane-hd__tail \{ gap: 0\.25rem; \}/, 'the compact tier tightens the agy tail gap')
    assert.equal((shell.match(/\.am-pane-hd__r1 > \.am-pane-hd__tail \{ gap:/g) || []).length, 1, 'only the agy tail gap is overridden, inside the compact tier')
    // Above the 400px middle tier: a 2x1 column is ~410-480px, where the words squeezed the trigger
    // label. Below a 4x1 column (~690px), where Row 1 keeps its text buttons.
    assert.ok(Number(compact[1]) > 400 && Number(compact[1]) < 600, `compact tier at ${compact[1]}px`)
    assert.equal(compact[2], '.am-pane-frame ', 'the compact tier icon rule is prefixed, so it outranks the default')
    // The icon default is the bare class, and it is the only other rule for the icon: a bare selector is
    // what the prefixed compact-tier rule outranks, and it is no @media / @container rule, so the phone
    // header (no size container) never paints the icon beside its word either.
    const defaults = shell.match(/^[^\n]*\.am-pane-hd__action-icon \{ display: none; \}/gm) ?? []
    assert.equal(defaults.length, 1, 'exactly one icon default')
    assert.equal(defaults[0], '.am-pane-hd__action-icon { display: none; }', 'the icon default is a bare class (no .am-pane-frame prefix), so the compact tier outranks it')
    assert.equal((shell.match(/\.am-pane-hd__action-icon \{ display:/g) || []).length, 2, 'the icon has exactly two display rules: the default and the compact tier')
  })

  it('the header is a fixed-height two-row box on desktop, and may wrap on phone', () => {
    const shell = read('../src/shell/shell.css')
    assert.match(shell, /\.am-pane-hd \{ height: var\(--pane-header-h\); min-height: var\(--pane-header-h\);/)
    assert.match(shell, /\.am-pane-hd__r1 \{ flex: 1 1 auto; min-height: 0;/)
    assert.match(shell, /\.am-pane-hd__r2 \{ flex: 0 0 auto;/)
    const phone = shell.slice(shell.indexOf('@media (max-width: 767px)', shell.indexOf('Pane headers')))
    assert.match(phone, /\.am-pane-hd\.am-pane-hd \{ height: auto;/)
    // Row 2 stays inside the pane width, wraps instead of widening the header past 390px,
    // and drops its secondary info badges on the phone (the X-Ray button stays usable).
    assert.match(phone, /\.am-pane-hd__r2 \{ flex-wrap: wrap; width: 100%; \}/)
    assert.match(phone, /\.am-pane-hd__r2 \.am-pane-hd__info \{ display: none; \}/)
  })
})

describe('wide session switcher dropdown', () => {
  const switcher = read('../src/sessions/PaneSessionSwitcher.tsx')

  it('the list is at least 540px wide, clamped to the viewport (desktop only: the phone switches through its sessions sheet)', () => {
    const list = switcher.slice(switcher.indexOf('data-testid="session-switcher-list"'))
    // In pixels, not rem: the app's root font size is 13px, so `34rem` would render 442px.
    const px = /w-\[min\((\d+)px,calc\(100vw-1rem\)\)\]/.exec(switcher)
    assert.ok(px && Number(px[1]) >= 540, `desktop width ${px?.[1]}px is below 540px`)
    assert.doesNotMatch(switcher, /'w-\[min\(\d+rem/, 'the desktop width is not rem-based (13px root font)')
    assert.doesNotMatch(switcher, /'w-72'/, 'the old 288px list is gone')
    assert.doesNotMatch(switcher, /phone \?/, 'the dropdown has no phone branch (the phone switches through its sessions sheet)')
    assert.ok(list.length > 0)
  })

  it('row titles are 13-14px and wrap to two lines instead of truncating', () => {
    const row = switcher.slice(switcher.indexOf("'am-switcher__row flex"), switcher.indexOf("'am-switcher__row flex") + 1600)
    const label = row.slice(0, row.indexOf('</button>'))
    assert.match(row.slice(0, row.indexOf('role="option"')), /text-\[14px\]/, 'row text is 14px (acceptance: >= 14px)')
    assert.match(label, /am-switcher__title[^>]*line-clamp-2/, 'the title clamps at two lines (wraps, no single-line ellipsis)')
    assert.doesNotMatch(label, /<span className="truncate font-medium">\{r\.label\}<\/span>/, 'the single-line truncating label is gone')
  })
})
