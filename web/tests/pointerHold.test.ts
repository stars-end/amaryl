/**
 * The Artifact pane's follow column is held still while a pointer press is in progress
 * (lib/pointerHold.ts). Pressing into a pane activates it on pointerdown, and the follow
 * column opening, closing or switching content between the pointer going down and its
 * click landing would reflow the grid under the pointer, so the click would miss the
 * control it was aimed at. The followed session is adopted right after the press ends;
 * keyboard focus (no press around it) is adopted at once.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { parseHTML } from 'linkedom'
import { loadTsx } from './helpers/loadTsx.ts'

const { installDomGlobals } = await import('./helpers/installDom.ts')
installDomGlobals()
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const win = (parseHTML('<html><body></body></html>').window ?? {}) as unknown as {
  Event: new (type: string, init?: { bubbles?: boolean }) => Event
}
const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act } = React

const mod = (await loadTsx('src/lib/pointerHold.ts')) as {
  useHeldWhilePointer: <T>(value: T) => T
}

function Harness({ value }: { value: string }) {
  const shown = mod.useHeldWhilePointer(value)
  return createElement('div', { 'data-shown': shown })
}

async function mount(value: string) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const render = (v: string) => act(async () => { root.render(createElement(Harness as never, { value: v } as never)) })
  await render(value)
  return {
    shown: () => host.querySelector('div')?.getAttribute('data-shown') ?? null,
    render,
    async close() {
      await act(async () => root.unmount())
      host.remove()
    },
  }
}

const fire = (type: string) => {
  window.dispatchEvent(new win.Event(type, { bubbles: true }))
}
/** Let the post-release timer run and flush React's state update. */
const settle = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 5))
  })
}

describe('useHeldWhilePointer', () => {
  it('follows the value at once when no press is in progress (keyboard focus, shortcuts)', async () => {
    const h = await mount('a')
    assert.equal(h.shown(), 'a')
    await h.render('b')
    assert.equal(h.shown(), 'b', 'a value change with no press is adopted at once')
    await h.close()
  })

  it('holds the value from pointerdown until after the click that ends the press', async () => {
    const h = await mount('a')
    fire('pointerdown')
    await h.render('b')
    assert.equal(h.shown(), 'a', 'a press in progress holds the value still')
    // The browser dispatches click right after pointerup: the value is still held there,
    // so the workspace cannot reflow under the pointer before the click lands.
    fire('pointerup')
    fire('click')
    assert.equal(h.shown(), 'a', 'the value is not adopted before the click has landed')
    await settle()
    assert.equal(h.shown(), 'b', 'the value is adopted once the press is over')
    await h.close()
  })

  it('releases on pointercancel and on the window losing focus', async () => {
    for (const end of ['pointercancel', 'blur']) {
      const h = await mount('a')
      await act(async () => { fire('pointerdown') })
      await h.render('b')
      assert.equal(h.shown(), 'a')
      await act(async () => { fire(end) })
      await settle()
      assert.equal(h.shown(), 'b', `released by ${end}`)
      await h.close()
    }
  })

  it('keeps holding while the value keeps changing, and settles on the latest', async () => {
    const h = await mount('a')
    await act(async () => { fire('pointerdown') })
    await h.render('b')
    await h.render('c')
    assert.equal(h.shown(), 'a')
    await act(async () => { fire('pointerup') })
    await h.render('d')
    await settle()
    assert.equal(h.shown(), 'd', 'the latest value wins')
    await h.close()
  })

  it('a new press before the release timer runs keeps the value held until that press ends', async () => {
    const h = await mount('a')
    await act(async () => { fire('pointerdown') })
    await h.render('b')
    // Both events in one tick: the new press arrives before the 0ms release timer can run,
    // whatever the event loop does between two awaited acts on a busy CI runner.
    await act(async () => {
      fire('pointerup')
      fire('pointerdown')
    })
    await settle()
    assert.equal(h.shown(), 'a', 'the pending release does not apply while another press is held')
    await h.render('c')
    await act(async () => { fire('pointerup') })
    await settle()
    assert.equal(h.shown(), 'c')
    await h.close()
  })

  it('a press that changes nothing renders nothing (most clicks land in the pane already focused)', async () => {
    let renders = 0
    function Probe({ value }: { value: string }) {
      renders += 1
      const shown = mod.useHeldWhilePointer(value)
      return createElement('div', { 'data-shown': shown })
    }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const render = (v: string) => act(async () => { root.render(createElement(Probe as never, { value: v } as never)) })
    await render('a')
    const base = renders
    fire('pointerdown')
    fire('pointerup')
    fire('click')
    await settle()
    assert.equal(renders, base, 'a press whose value did not change must not re-render')
    // A re-render from elsewhere (a parent update) with the same value is not doubled either.
    await render('a')
    assert.equal(renders, base + 1)
    await act(async () => root.unmount())
    host.remove()
  })

  it('ignores release events that end no press', async () => {
    const h = await mount('a')
    await act(async () => { fire('pointerup'); fire('pointercancel'); fire('blur') })
    await h.render('b')
    assert.equal(h.shown(), 'b')
    await settle()
    assert.equal(h.shown(), 'b')
    await h.close()
  })
})