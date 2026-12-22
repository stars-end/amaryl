/**
 * The error pill and list an HTML artifact's frame reports surface in: host chrome
 * around text that came across the postMessage channel. The pill sits in the one
 * `h-9` bar row and the list is a sibling row under it, so neither can wrap the
 * bar on a phone. Error text is a text node, never markup.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsx } from './helpers/loadTsx.ts'
import { ARTIFACT_MESSAGE_TYPE, type ArtifactError } from '../src/lib/artifactMessages.ts'

const { ArtifactErrorsPill, ArtifactErrorsList } = (await loadTsx('src/components/artifacts/ArtifactErrorPanel.tsx')) as Record<
  string,
  (p: never) => unknown
>

const SHA = 'e'.repeat(64)
const ERRORS: ArtifactError[] = [
  { type: ARTIFACT_MESSAGE_TYPE, sha: SHA, kind: 'runtime', text: 'TypeError: boom' },
  { type: ARTIFACT_MESSAGE_TYPE, sha: SHA, kind: 'csp', text: 'Blocked by connect-src (to https://api.example.test)' },
]

const pill = (props: Record<string, unknown>): string =>
  renderToStaticMarkup(createElement(ArtifactErrorsPill as never, { listId: 'errors-list', open: false, onToggle: () => {}, ...props } as never))
const list = (props: Record<string, unknown>): string =>
  renderToStaticMarkup(createElement(ArtifactErrorsList as never, { listId: 'errors-list', ...props } as never))

describe('ArtifactErrorsPill', () => {
  it('renders nothing at all when there are no errors', () => {
    assert.equal(pill({ errors: [] }), '')
    assert.equal(list({ errors: [] }), '')
  })

  it('is a button in the bar: a subtle count that names the errors and says whether the list is open', () => {
    const html = pill({ errors: ERRORS })
    const button = /<button\b[^>]*>/i.exec(html)?.[0] ?? ''
    assert.match(button, /data-testid="artifact-errors-toggle"/)
    assert.match(button, /aria-expanded="false"/)
    assert.match(button, /aria-controls="errors-list"/)
    assert.match(button, /aria-label="2 errors in this artifact\. Show them\."/)
    assert.match(button, /data-count="2"/)
    assert.match(button, /shrink-0/, 'never squeezed out of the single-row bar')
    assert.ok(html.includes('2 errors'))
    assert.match(pill({ errors: ERRORS, open: true }), /aria-expanded="true"/)
    assert.doesNotMatch(html, /TypeError: boom/, 'the pill carries the count, not the errors')
  })

  it('is singular for one error, and never counts past what the list can show', () => {
    assert.match(pill({ errors: [ERRORS[0]] }), /aria-label="1 error in this artifact\. Show them\."/)
    const many = Array.from({ length: 25 }, (_, i): ArtifactError => ({ type: ARTIFACT_MESSAGE_TYPE, sha: SHA, kind: 'console', text: `e${i}` }))
    assert.match(pill({ errors: many }), /data-count="20"/)
    assert.match(pill({ errors: many }), /aria-label="20 errors in this artifact\. Show them\."/)
  })
})

describe('ArtifactErrorsList', () => {
  it('lists every error as plain text, first raised first shown, with its kind in words', () => {
    const html = list({ errors: ERRORS, onSend: () => true })
    assert.match(html, /<ol\b[^>]*id="errors-list"[^>]*data-testid="artifact-errors-list"/)
    assert.match(html, /aria-label="Errors from the sandboxed artifact frame"/)
    const rows = [...html.matchAll(/<li\b[^>]*data-testid="artifact-errors-row"[^>]*data-kind="([a-z]+)"/g)].map((m) => m[1])
    assert.deepEqual(rows, ['runtime', 'csp'])
    assert.ok(html.includes('Uncaught error'))
    assert.ok(html.includes('Content Security Policy'))
    assert.ok(html.includes('TypeError: boom'))
    assert.ok(html.includes('Blocked by connect-src'))
    // Said out loud, because the text really is the artifact's own output.
    assert.match(html, /Untrusted output of the artifact/)
  })

  it('renders a hostile message as text, never as markup', () => {
    const html = list({
      errors: [{ type: ARTIFACT_MESSAGE_TYPE, sha: SHA, kind: 'console', text: '<img src=x onerror=alert(1)><b>bold</b>' }],
    })
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;&lt;b&gt;bold&lt;/b&gt;'))
    assert.doesNotMatch(html, /<img|<b>|<script/i)
  })

  it('is capped at the 20 the channel allows', () => {
    const many = Array.from({ length: 25 }, (_, i): ArtifactError => ({ type: ARTIFACT_MESSAGE_TYPE, sha: SHA, kind: 'console', text: `e${i}` }))
    assert.equal((list({ errors: many }).match(/data-testid="artifact-errors-row"/g) ?? []).length, 20)
  })

  it('caps the list height and scrolls internally so twenty errors cannot push the frame away', () => {
    const html = list({ errors: ERRORS, onSend: () => true })
    const ol = /<ol\b[^>]*data-testid="artifact-errors-list"[^>]*>/i.exec(html)?.[0] ?? ''
    assert.match(ol, /max-h-\[40vh\]/)
    assert.match(ol, /overflow-y-auto/)
    assert.match(ol, /overscroll-contain/)
  })

  it('offers Send errors to draft, saying that nothing is sent', () => {
    const html = list({ errors: ERRORS, onSend: () => true })
    const send = /<button\b[^>]*data-testid="artifact-errors-send"[^>]*>/i.exec(html)?.[0] ?? ''
    assert.ok(send, 'the send button is present when a draft can be queued')
    assert.doesNotMatch(send, /\sdisabled=""/)
    assert.match(send, /aria-disabled="false"/)
    assert.match(send, /title="Queue these errors into the composer of the session that made this artifact\. Nothing is sent until you press Send\."/)
    assert.ok(html.includes('Send errors to draft'))
  })

  it('keeps Send errors to draft visible but disabled, with the reason, when no session is wired', () => {
    const html = list({ errors: ERRORS })
    const send = /<button\b[^>]*data-testid="artifact-errors-send"[^>]*>/i.exec(html)?.[0] ?? ''
    assert.ok(send, 'a control that vanishes is unaccounted for')
    assert.match(send, /\sdisabled=""/)
    assert.match(send, /aria-disabled="true"/)
    assert.match(send, /title="No session owns this artifact, so there is nowhere to draft the errors\."/)
  })

  it('says a caller-supplied reason when the owner was found not to be live', () => {
    const html = list({ errors: ERRORS, unavailableReason: 'No live session owns this artifact, so there is nowhere to draft the errors.' })
    const send = /<button\b[^>]*data-testid="artifact-errors-send"[^>]*>/i.exec(html)?.[0] ?? ''
    assert.match(send, /\sdisabled=""/)
    assert.match(send, /title="No live session owns this artifact, so there is nowhere to draft the errors\."/)
  })

  it('shows the note from a send attempt, and nothing when there was none', () => {
    const withNote = list({ errors: ERRORS, onSend: () => true, sendNote: 'Draft queued in the owning session’s composer. Nothing was sent.' })
    assert.match(withNote, /role="status"[^>]*data-testid="artifact-errors-note"/)
    assert.doesNotMatch(list({ errors: ERRORS, onSend: () => true }), /artifact-errors-note/)
  })

  it('never uses raw HTML', () => {
    const source = readFileSync(new URL('../src/components/artifacts/ArtifactErrorPanel.tsx', import.meta.url), 'utf8')
    assert.doesNotMatch(source, /dangerouslySetInnerHTML|innerHTML/)
  })
})
