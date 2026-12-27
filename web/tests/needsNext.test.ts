// "Send, then Next" triage: next-item selection, preview copy, keyboard stepping
// and the post-answer advance only fire when the answered ask leaves the live list.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { ReactElement } from 'react'
import { loadTsx } from './helpers/loadTsx.ts'
import type { QueueItem } from '../src/types.ts'

const dom = await import('./helpers/interactiveDom.ts')
const interactive = dom.installInteractiveDom()
const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act } = React
const { NeedsView, actionableNeeds, nextIdAfterAnswer, nextNeedsItem, nextNeedsPreview, previousNeedsItem, stepNeedsSelection } =
  (await loadTsx('src/views/NeedsView.tsx')) as {
    NeedsView: (props: any) => ReactElement
    actionableNeeds: (needs: readonly QueueItem[]) => QueueItem[]
    nextIdAfterAnswer: (order: readonly string[], remaining: readonly QueueItem[], answeredId: string) => string | null
    nextNeedsItem: (needs: readonly QueueItem[], selectedId: string | null) => QueueItem | null
    nextNeedsPreview: (needs: readonly QueueItem[], selectedId: string | null) => string
    previousNeedsItem: (needs: readonly QueueItem[], selectedId: string | null) => QueueItem | null
    stepNeedsSelection: (needs: readonly QueueItem[], selectedId: string | null, direction: 1 | -1) => string | null
  }

const gate = (id: string, over: Partial<QueueItem> = {}): QueueItem => ({
  id,
  title: id,
  ask_headline: `Ask ${id}`,
  ask: `Ask ${id}`,
  section: 'NEEDS YOU',
  needs_you: true,
  updated_at: '2026-01-10T00:00:00Z',
  ...over,
})

describe('Needs Decision next-item selection and advance', () => {
  const needs = [
    gate('a', { effective_priority: 0 }),
    gate('b', { effective_priority: 1 }),
    gate('c', { effective_priority: 2 }),
    gate('w', { effective_priority: 0, withdraw_requested: true }),
  ]

  it('treats live asks in flat order as actionable and skips withdrawn ones', () => {
    assert.deepEqual(actionableNeeds(needs).map((i) => i.id), ['a', 'b', 'c'])
    assert.deepEqual(actionableNeeds([...needs].reverse()).map((i) => i.id), ['a', 'b', 'c'])
  })

  it('picks the next actionable ask, wrapping, and returns null for a single ask', () => {
    assert.equal(nextNeedsItem(needs, 'a')?.id, 'b')
    assert.equal(nextNeedsItem(needs, 'b')?.id, 'c')
    assert.equal(nextNeedsItem(needs, 'c')?.id, 'a', 'last ask wraps to the first')
    assert.equal(nextNeedsItem(needs, null)?.id, 'a')
    assert.equal(nextNeedsItem([gate('only')], 'only'), null)
    assert.equal(previousNeedsItem(needs, 'a')?.id, 'c')
  })

  it('builds the compact "Next up: <title>" preview from the row headline', () => {
    assert.equal(nextNeedsPreview(needs, 'a'), 'Next up: Ask b')
    assert.equal(nextNeedsPreview(needs, 'b'), 'Next up: Ask c')
    assert.equal(nextNeedsPreview([gate('only')], 'only'), '')
    assert.equal(
      nextNeedsPreview([gate('a'), gate('b', { ask_headline: '', ask: '', title: 'Fallback title' })], 'a'),
      'Next up: Fallback title',
    )
  })

  it('steps forward and backward with the keyboard, skipping withdrawn asks', () => {
    assert.equal(stepNeedsSelection(needs, 'a', 1), 'b')
    assert.equal(stepNeedsSelection(needs, 'c', 1), 'a')
    assert.equal(stepNeedsSelection(needs, 'a', -1), 'c')
    assert.equal(stepNeedsSelection(needs, null, 1), 'a')
    assert.equal(stepNeedsSelection(needs, null, -1), 'c')
    assert.equal(stepNeedsSelection([gate('only')], 'only', 1), null)
  })

  it('advances after an answer only once the answered ask is gone from the live list', () => {
    const order = ['a', 'b', 'c']
    // Successful answer: b left the list; focus goes to c, the next one after it.
    assert.equal(nextIdAfterAnswer(order, [gate('a'), gate('c')], 'b'), 'c')
    // Answering the last ask wraps to the first remaining ask.
    assert.equal(nextIdAfterAnswer(order, [gate('a'), gate('b')], 'c'), 'a')
    // A stale-revision conflict or first-answer-wins rejection keeps b live: no advance.
    assert.equal(nextIdAfterAnswer(order, [gate('a'), gate('b'), gate('c')], 'b'), null)
    // Nothing left after the answer: stay put with no next target.
    assert.equal(nextIdAfterAnswer(['only'], [], 'only'), null)
  })
})

async function mount(element: ReactElement) {
  const host = interactive.document.createElement('div')
  interactive.document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(element)
  })
  return {
    host,
    async rerender(next: ReactElement) {
      await act(async () => root.render(next))
    },
    async close() {
      await act(async () => root.unmount())
      host.remove()
    },
  }
}

describe('NeedsView preview and keyboard advance', () => {
  it('renders "Next up" near the answer action and advances on click and j', async () => {
    const needs = [gate('a'), gate('b'), gate('c')]
    const picked: string[] = []
    const view = await mount(
      React.createElement(NeedsView, {
        needs,
        waiting: [],
        selectedId: 'a',
        showList: true,
        showAsk: true,
        onSelect: (id: string) => picked.push(id),
        ask: React.createElement('div', { 'data-testid': 'fake-answer-action' }, 'Answer'),
      }),
    )
    try {
      const preview = view.host.querySelector('[data-testid="needs-next-up-preview"]')
      assert.ok(preview, 'next-up preview renders near the answer action')
      assert.match(preview.textContent ?? '', /^Next up: Ask b$/)
      await act(async () => {
        ;(preview as HTMLButtonElement).click()
      })
      assert.deepEqual(picked, ['b'])

      await view.rerender(
        React.createElement(NeedsView, {
          needs,
          waiting: [],
          selectedId: 'b',
          showList: true,
          showAsk: true,
          onSelect: (id: string) => picked.push(id),
          ask: React.createElement('div', { 'data-testid': 'fake-answer-action' }, 'Answer'),
        }),
      )
      assert.match(view.host.querySelector('[data-testid="needs-next-up-preview"]')?.textContent ?? '', /^Next up: Ask c$/)
      const keyEvent = new interactive.window.Event('keydown', { bubbles: true, cancelable: true }) as any
      keyEvent.key = 'j'
      await act(async () => {
        interactive.window.dispatchEvent(keyEvent)
      })
      assert.deepEqual(picked, ['b', 'c'])
    } finally {
      await view.close()
    }
  })

  it('advances to the next ask after the answered ask leaves the list, but not while it stays live', async () => {
    const picked: string[] = []
    const needs = [gate('a'), gate('b'), gate('c')]
    const view = await mount(
      React.createElement(NeedsView, {
        needs,
        waiting: [],
        selectedId: 'b',
        showList: true,
        showAsk: true,
        onSelect: (id: string) => picked.push(id),
        ask: React.createElement('div', null, 'Answer'),
      }),
    )
    try {
      // Conflict / stale guard keeps b in the list: nothing advances.
      await view.rerender(
        React.createElement(NeedsView, {
          needs,
          waiting: [],
          selectedId: 'b',
          showList: true,
          showAsk: true,
          onSelect: (id: string) => picked.push(id),
          ask: React.createElement('div', null, 'Answer'),
        }),
      )
      assert.deepEqual(picked, [], 'a live answered ask never advances the list')
      // Successful answer removes b: advance to c.
      await view.rerender(
        React.createElement(NeedsView, {
          needs: [gate('a'), gate('c')],
          waiting: [],
          selectedId: 'b',
          showList: true,
          showAsk: true,
          onSelect: (id: string) => picked.push(id),
          ask: React.createElement('div', null, 'Answer'),
        }),
      )
      assert.deepEqual(picked, ['c'])
    } finally {
      await view.close()
    }
  })
})
