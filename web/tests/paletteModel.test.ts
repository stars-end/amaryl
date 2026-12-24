/**
 * Cmd+K Quick Search: the five scopes and title-first ranking.
 *
 *   scope tabs     All | Sessions | Artifacts | Issues | Commands; Tab / Shift+Tab cycle and wrap
 *   scope filter   a named scope keeps only its own groups; All keeps every row in the
 *                  app's attention order
 *   title-first    a label prefix outranks a label word start, which outranks a label
 *                  substring, which outranks a match on the sub line / keywords / the row's
 *                  id alone; every query token must match; equal scores keep the attention order
 *   by id          every row is found by the id it opens with, in that lowest tier
 *   sources        issues and artifacts become rows from the board / listing the app
 *                  already holds; a malformed entry (a non-store artifact id) yields no row
 *   empty scope    a scope with nothing of its own is an empty list, never a throw
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  PALETTE_SCOPES,
  TITLE_SCORE,
  artifactRows,
  groupRows,
  issueRows,
  nextScope,
  rankTitleFirst,
  scopeRows,
  titleFirstScore,
  type PaletteGroup,
  type PaletteScope,
} from '../src/shell/paletteModel.ts'
import type { CompactIssue } from '../src/types.ts'
import type { ArtifactManifest } from '../src/lib/artifactsGallery.ts'

const HEX = 'a'.repeat(64)
const HEX2 = 'b'.repeat(64)

const row = (id: string, group: PaletteGroup, label: string, extra: Partial<{ sub: string; keywords: string }> = {}) => ({
  id,
  group,
  label,
  ...extra,
})

const issue = (id: string, title: string, extra: Partial<CompactIssue> = {}): CompactIssue => ({
  id,
  title,
  status: 'in_progress',
  human_status: 'in progress',
  assignee: '',
  ...extra,
})

const manifest = (id: string, title: string, extra: Partial<ArtifactManifest> = {}): ArtifactManifest => ({
  id,
  title,
  repo: 'lumen-park',
  ownerTarget: 'lumen-park:oc',
  ownerHarness: 'opencode',
  createdAt: '2026-06-02T09:30:00Z',
  status: 'published',
  files: [],
  widgets: [],
  ...extra,
})

describe('palette scopes: the five tabs', () => {
  it('is exactly All, Sessions, Artifacts, Issues, Commands, in that order', () => {
    assert.deepEqual(PALETTE_SCOPES.map((s) => s.label), ['All', 'Sessions', 'Artifacts', 'Issues', 'Commands'])
    assert.deepEqual(PALETTE_SCOPES.map((s) => s.key), ['all', 'sessions', 'artifacts', 'issues', 'commands'])
  })

  it('Tab cycles forward through every scope and wraps; Shift+Tab cycles back and wraps', () => {
    const keys = PALETTE_SCOPES.map((s) => s.key)
    const seen: PaletteScope[] = []
    let cur: PaletteScope = 'all'
    for (let i = 0; i < keys.length; i += 1) {
      cur = nextScope(cur, 1)
      seen.push(cur)
    }
    assert.deepEqual(seen, [...keys.slice(1), 'all'], 'one full cycle visits every other scope and comes home')
    assert.equal(nextScope('all', -1), 'commands', 'back from All wraps to the last tab')
    assert.equal(nextScope('sessions', -1), 'all')
  })
})

describe('palette scopes: filtering', () => {
  const rows = [
    row('ask:fx-1', 'Needs you', 'Ship the retry patch?'),
    row('s:lumen-park:oc', 'Sessions', 'lumen-park'),
    row('artifact:' + HEX, 'Artifacts', 'Order confirmation screen'),
    row('issue:fx-201', 'Issues', 'Tighten fixture search ranking'),
    row('view:home', 'Go to', 'Home'),
    row('act:sync', 'Actions', 'Sync now'),
  ]

  it('All keeps every row, in the attention order given', () => {
    assert.deepEqual(scopeRows(rows, 'all').map((r) => r.id), rows.map((r) => r.id))
  })

  it('each named scope keeps only its own groups', () => {
    assert.deepEqual(scopeRows(rows, 'sessions').map((r) => r.id), ['s:lumen-park:oc'])
    assert.deepEqual(scopeRows(rows, 'artifacts').map((r) => r.id), ['artifact:' + HEX])
    assert.deepEqual(scopeRows(rows, 'issues').map((r) => r.id), ['issue:fx-201'])
    // Commands are the views and the actions together.
    assert.deepEqual(scopeRows(rows, 'commands').map((r) => r.id), ['view:home', 'act:sync'])
  })

  it('Needs-you asks stay under All; no tab drops them from the unscoped list', () => {
    assert.ok(scopeRows(rows, 'all').some((r) => r.group === 'Needs you'))
    for (const s of ['sessions', 'artifacts', 'issues', 'commands'] as const) {
      assert.equal(scopeRows(rows, s).some((r) => r.group === 'Needs you'), false, s)
    }
  })

  it('a scope with nothing of its own is an empty list, never a throw, for any input', () => {
    assert.deepEqual(scopeRows([], 'artifacts'), [])
    assert.deepEqual(scopeRows([row('a', 'Actions', 'A')], 'sessions'), [])
    assert.deepEqual(scopeRows([row('a', 'Needs you', 'A')], 'issues'), [])
  })

  it('groups rows by heading in a fixed order and leaves out an empty heading', () => {
    const grouped = groupRows([row('a', 'Actions', 'A'), row('b', 'Sessions', 'B'), row('c', 'Actions', 'C'), row('d', 'Artifacts', 'D')])
    assert.deepEqual(
      grouped.map(([g, own]) => [g, own.map((r) => r.id)]),
      [
        ['Sessions', ['b']],
        ['Artifacts', ['d']],
        ['Actions', ['a', 'c']],
      ],
    )
    assert.deepEqual(groupRows([]), [])
  })
})

describe('palette sources: issues and artifacts from data the app already holds', () => {
  it('an issue row is titled by its issue, with id and status on the sub line and the status as a keyword', () => {
    const [r] = issueRows([issue('fx-201', 'Tighten fixture search ranking', { human_status: 'in progress' })], 25)
    assert.equal(r.id, 'issue:fx-201')
    assert.equal(r.group, 'Issues')
    assert.equal(r.label, 'Tighten fixture search ranking')
    assert.equal(r.sub, 'fx-201 · in progress')
    assert.equal(r.keywords, 'in progress')
    // The id is found through the row's own id, not a copy of it in the keywords.
    assert.equal(titleFirstScore(r, 'fx-201'), TITLE_SCORE.elsewhere)
    assert.equal(titleFirstScore(r, 'fx-20'), TITLE_SCORE.elsewhere)
  })

  it('issue rows are capped and an empty board yields no row', () => {
    const many = Array.from({ length: 40 }, (_, i) => issue(`fx-${i}`, `Issue ${i}`))
    assert.equal(issueRows(many, 25).length, 25)
    assert.equal(issueRows(many, 0).length, 0)
    assert.deepEqual(issueRows([], 25), [])
    // A cap below zero is an empty list, not slice(-n) keeping the tail.
    assert.equal(issueRows(many, -3).length, 0)
  })

  it('an artifact row is titled by the artifact, the repository on the sub line, newest first as listed', () => {
    const [r, second] = artifactRows([manifest(HEX2, 'Pricing spec'), manifest(HEX, 'Order confirmation screen', { repo: 'harbor-lane' })])
    assert.equal(r.id, 'artifact:' + HEX2)
    assert.equal(r.group, 'Artifacts')
    assert.equal(r.label, 'Pricing spec')
    assert.equal(r.sub, 'lumen-park · lumen-park:oc')
    assert.equal(second.sub, 'harbor-lane · lumen-park:oc')
  })

  it('a manifest without a store id yields no row; one without a title falls back to its repository', () => {
    assert.deepEqual(artifactRows([manifest('', 'No id'), manifest('../etc', 'Traversal'), null as unknown as ArtifactManifest]), [])
    const [titled, untitled] = artifactRows([manifest(HEX, '  '), manifest(HEX2, '', { repo: '' })])
    assert.equal(titled.label, 'lumen-park')
    assert.equal(untitled.label, 'Artifact')
  })

  it('artifact kinds are keywords, so "html" or "md" finds by what the artifact is', () => {
    const [r] = artifactRows([manifest(HEX, 'Checkout flow prototype', { files: [{ name: 'a.html', path: 'files/x', kind: 'html', mime: 'text/html', bytes: 1, sha256: 'x' }] })])
    assert.equal(titleFirstScore(r, 'html') > 0, true)
    assert.equal(titleFirstScore(r, 'mp4'), 0)
  })
})

describe('title-first ranking', () => {
  it('scores a label prefix above a label word start, a label substring, and a keyword-only match', () => {
    assert.equal(titleFirstScore(row('a', 'Sessions', 'Fixture question'), 'fixture'), TITLE_SCORE.prefix)
    assert.equal(titleFirstScore(row('a', 'Sessions', 'Fixture question'), 'ques'), TITLE_SCORE.wordStart)
    assert.equal(titleFirstScore(row('a', 'Sessions', 'Fixture question'), 'quest'), TITLE_SCORE.wordStart)
    assert.equal(titleFirstScore(row('a', 'Sessions', 'Fixture question'), 'estion'), TITLE_SCORE.contains)
    assert.equal(titleFirstScore(row('a', 'Sessions', 'Other', { keywords: 'fx-231', sub: 'fx-231 · in progress' }), 'fixture'), 0)
    assert.equal(titleFirstScore(row('a', 'Sessions', 'Other', { keywords: 'fx-231' }), 'fx-231'), TITLE_SCORE.elsewhere)
    assert.equal(titleFirstScore(row('a', 'Sessions', 'Other', { sub: 'running · lab-3' }), 'lab-3'), TITLE_SCORE.elsewhere)
    assert.ok(TITLE_SCORE.prefix > TITLE_SCORE.wordStart && TITLE_SCORE.wordStart > TITLE_SCORE.contains && TITLE_SCORE.contains > TITLE_SCORE.elsewhere)
  })

  it('is case-insensitive and ignores surrounding whitespace; an empty query scores every row', () => {
    assert.equal(titleFirstScore(row('a', 'Sessions', 'Fixture question'), '  FIXTURE '), TITLE_SCORE.prefix)
    assert.equal(titleFirstScore(row('a', 'Sessions', 'Anything'), '   '), TITLE_SCORE.prefix)
    assert.equal(titleFirstScore(row('a', 'Sessions', ''), ''), TITLE_SCORE.prefix)
  })

  it('every token must match; the weakest token decides the tier', () => {
    const r = row('a', 'Sessions', 'Fix the ranking', { keywords: 'fx-201' })
    assert.equal(titleFirstScore(r, 'fix ran'), TITLE_SCORE.wordStart, 'two label word starts')
    assert.equal(titleFirstScore(r, 'fix ranking'), TITLE_SCORE.wordStart, 'a skipped word ("the") keeps it a word-start match, not a prefix')
    assert.equal(titleFirstScore(r, 'fix fx-201'), TITLE_SCORE.elsewhere, 'one token only matches a keyword')
    assert.equal(titleFirstScore(r, 'fix nothing-here'), 0, 'one unmatched token drops the row')
    assert.equal(titleFirstScore(r, 'fx-201 fix'), TITLE_SCORE.elsewhere, 'token order does not matter')
  })

  it('treats a query with regex metacharacters as literal text', () => {
    assert.equal(titleFirstScore(row('a', 'Sessions', 'a.b'), 'a.b'), TITLE_SCORE.prefix)
    assert.equal(titleFirstScore(row('a', 'Sessions', 'axb'), 'a.b'), 0, 'the dot is a dot, not any character')
    assert.equal(titleFirstScore(row('a', 'Sessions', 'C++ build'), 'c++'), TITLE_SCORE.prefix)
    assert.equal(titleFirstScore(row('a', 'Sessions', 'Build C++ later'), 'c++'), TITLE_SCORE.wordStart)
    assert.equal(titleFirstScore(row('a', 'Sessions', '(wip) thing'), '(wip'), TITLE_SCORE.prefix)
  })

  it('a word start is a letter/digit boundary, so a token inside a word is only a substring', () => {
    assert.equal(titleFirstScore(row('a', 'Sessions', 'Checkout-flow'), 'flow'), TITLE_SCORE.wordStart)
    assert.equal(titleFirstScore(row('a', 'Sessions', 'lumen-park'), 'park'), TITLE_SCORE.wordStart)
    assert.equal(titleFirstScore(row('a', 'Sessions', 'unparked'), 'park'), TITLE_SCORE.contains)
  })

  it('ranks best first and, for equal scores, keeps the attention order it was given', () => {
    const rows = [
      row('s:z', 'Sessions', 'Zeta session', { keywords: 'alpha' }), // keyword only
      row('s:m', 'Sessions', 'Alpha mid: a much longer label', { sub: 'x' }), // prefix too, but a longer title
      row('s:p', 'Sessions', 'Alpha prefix'), // prefix
      row('s:n', 'Sessions', 'Nothing here'), // no match
      row('s:m2', 'Sessions', 'Also alpha here'), // word start, after s:m
    ]
    assert.deepEqual(rankTitleFirst(rows, 'alpha').map((r) => r.id), ['s:p', 's:m', 's:m2', 's:z'])
  })

  it('among label prefixes the shorter title wins; other ties keep the input order', () => {
    const rows = [row('s:long', 'Sessions', 'Home and away'), row('s:short', 'Sessions', 'Home')]
    assert.deepEqual(rankTitleFirst(rows, 'home').map((r) => r.id), ['s:short', 's:long'])
    // Not a prefix tie: word-start ties are left in attention order even when lengths differ.
    const starts = [row('s:long', 'Sessions', 'My home page with a long tail'), row('s:short', 'Sessions', 'Our home')]
    assert.deepEqual(rankTitleFirst(starts, 'home').map((r) => r.id), ['s:long', 's:short'])
  })

  it('with no query returns the input order untouched, and never mutates its input', () => {
    const rows = [row('b', 'Sessions', 'B'), row('a', 'Sessions', 'A')]
    const snapshot = rows.map((r) => r.id)
    assert.deepEqual(rankTitleFirst(rows, '').map((r) => r.id), snapshot)
    assert.deepEqual(rankTitleFirst(rows, '  ').map((r) => r.id), snapshot)
    assert.deepEqual(rows.map((r) => r.id), snapshot, 'the input array is not reordered')
    assert.deepEqual(rankTitleFirst([], 'anything'), [])
  })

  it('the scope filter and the ranking compose: a scoped, ranked list holds only that scope', () => {
    const rows = [
      row('view:home', 'Go to', 'Home'),
      row('act:help', 'Actions', 'Keyboard shortcuts'),
      row('s:home-agent', 'Sessions', 'home-agent'),
    ]
    assert.deepEqual(rankTitleFirst(scopeRows(rows, 'commands'), 'home').map((r) => r.id), ['view:home'])
    assert.deepEqual(rankTitleFirst(scopeRows(rows, 'sessions'), 'home').map((r) => r.id), ['s:home-agent'])
  })

  it('every row is found by the id it opens with, whatever its group and without a keyword for it', () => {
    // A lead session row as the app builds it: no keywords, the session title on the sub line.
    const lead = row('s:lumen-park:oc', 'Sessions', 'lumen-park', { sub: 'lumen-park lead' })
    assert.equal(titleFirstScore(lead, 's:lumen-park:oc'), TITLE_SCORE.elsewhere)
    assert.equal(titleFirstScore(lead, 's:lumen-park'), TITLE_SCORE.elsewhere)
    assert.equal(titleFirstScore(lead, 'lumen-park:oc'), TITLE_SCORE.elsewhere)
    const worker = row('worker:w_qf_3', 'Sessions', 'Cut over the read replica?', { sub: 'quill-ferry worker · running' })
    assert.equal(titleFirstScore(worker, 'worker:w_qf_3'), TITLE_SCORE.elsewhere)
    const view = row('view:issues-triage', 'Go to', 'Issues · Triage')
    assert.equal(titleFirstScore(view, 'issues-triage'), TITLE_SCORE.elsewhere)
    // The id is the lowest tier: a token in a title outranks the same token found in another row's id.
    const byTitle = row('act:x', 'Actions', 'Triage the board')
    assert.equal(titleFirstScore(byTitle, 'triage'), TITLE_SCORE.prefix)
    assert.deepEqual(rankTitleFirst([view, byTitle], 'triage').map((r) => r.id), ['act:x', 'view:issues-triage'])
  })

  it('an id match ranks with the attention order among equals and still needs every token', () => {
    const a = row('s:a:oc', 'Sessions', 'Alpha', { sub: 'idle' })
    const b = row('s:b:oc', 'Sessions', 'Beta', { sub: 'working' })
    assert.deepEqual(rankTitleFirst([a, b], ':oc').map((r) => r.id), ['s:a:oc', 's:b:oc'], 'equal id matches keep the input order')
    assert.equal(titleFirstScore(a, 'a:oc working'), 0, 'one unmatched token drops the row')
    assert.equal(titleFirstScore(b, 'b:oc working'), TITLE_SCORE.elsewhere, 'id and sub line may each supply a token')
    // A missing id is not a match for anything, and the empty query still scores every row.
    assert.equal(titleFirstScore({ id: '', group: 'Actions', label: 'No id' }, 'no-id'), 0)
    assert.equal(titleFirstScore({ id: '', group: 'Actions', label: 'No id' }, ''), TITLE_SCORE.prefix)
  })
})
