// Holding a value still while a pointer press is in progress.
//
// Pressing into a pane activates it on pointerdown (sessions/SessionCanvas.tsx), and
// the Artifact pane beside Sessions follows the focused session. If the follow column
// opened, closed or switched content between the pointer going down and its click
// landing, the grid would reflow under the held pointer and the click would miss the
// control it was aimed at. So the followed session is held still for the duration of
// the press and adopted right after the click that ends it; keyboard focus has no
// press around it and is adopted at once.
//
// Most presses change nothing (the click lands in the pane that was already focused):
// those render nothing at all, so the hook costs a click only two listener calls.
import { useEffect, useRef, useState } from 'react'

const PRESS_START = 'pointerdown'
const PRESS_END = ['pointerup', 'pointercancel'] as const

/**
 * `value`, held at its last settled value while a pointer press is in progress and
 * adopted once the press has ended and the click it produced has been dispatched.
 */
export function useHeldWhilePointer<T>(value: T): T {
  const [shown, setShown] = useState(value)
  const heldRef = useRef(false)
  // The latest `value`, read by the release timer without re-subscribing it.
  const valueRef = useRef(value)
  valueRef.current = value
  // The value last rendered, so a release that changes nothing renders nothing.
  const shownRef = useRef(value)
  const adopt = (next: T) => {
    if (Object.is(shownRef.current, next)) return
    shownRef.current = next
    setShown(next)
  }

  useEffect(() => {
    const hold = () => {
      heldRef.current = true
    }
    const release = () => {
      if (!heldRef.current) return
      heldRef.current = false
      // A timer, not a state update here: the browser dispatches the click that ends the
      // gesture right after pointerup, and a reflow before it would move the control the
      // click is aimed at. The timer runs after the click has landed.
      window.setTimeout(() => {
        if (!heldRef.current) adopt(valueRef.current)
      }, 0)
    }
    window.addEventListener(PRESS_START, hold, true)
    for (const type of PRESS_END) window.addEventListener(type, release, true)
    window.addEventListener('blur', release)
    return () => {
      window.removeEventListener(PRESS_START, hold, true)
      for (const type of PRESS_END) window.removeEventListener(type, release, true)
      window.removeEventListener('blur', release)
    }
  }, [])

  useEffect(() => {
    if (!heldRef.current) adopt(value)
  }, [value])

  return shown
}