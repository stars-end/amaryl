import { useCallback, useEffect, useState } from 'react'

import {
  DEFAULT_PANE_TINT,
  DEFAULT_SCHEME,
  SCHEMES,
  normalizePaneTint,
  normalizeScheme,
  type PaneTint,
  type SchemeName,
} from '../lib/schemes.ts'

/** Colour scheme and pane tint are device preferences: stored locally, never synced to the server. */
export const APPEARANCE_STORAGE_KEY = 'amaryl:appearance'

export interface Appearance {
  scheme: SchemeName
  paneTint: PaneTint
}

export const DEFAULT_APPEARANCE: Appearance = { scheme: DEFAULT_SCHEME, paneTint: DEFAULT_PANE_TINT }

export function normalizeAppearance(raw: unknown): Appearance {
  const obj = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  return { scheme: normalizeScheme(obj.scheme), paneTint: normalizePaneTint(obj.paneTint) }
}

export function loadAppearance(storage?: Pick<Storage, 'getItem'> | null): Appearance {
  try {
    const store = storage !== undefined ? storage : typeof window !== 'undefined' ? window.localStorage : null
    const stored = store?.getItem(APPEARANCE_STORAGE_KEY)
    if (stored != null && stored.trim() !== '') return normalizeAppearance(JSON.parse(stored))
  } catch {
    // fall through to the DOM dataset / default
  }
  if (storage === undefined && typeof document !== 'undefined') {
    const ds = document.documentElement?.dataset
    if (ds.scheme || ds.paneTint) return normalizeAppearance({ scheme: ds.scheme, paneTint: ds.paneTint })
  }
  return DEFAULT_APPEARANCE
}

/** True when the device stores an explicit, valid global scheme choice. */
export function hasExplicitScheme(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const store = storage !== undefined ? storage : typeof window !== 'undefined' ? window.localStorage : null
    const stored = store?.getItem(APPEARANCE_STORAGE_KEY)
    if (stored == null || stored.trim() === '') return false
    const parsed = JSON.parse(stored)
    if (!parsed || typeof parsed !== 'object') return false
    const raw = (parsed as Record<string, unknown>).scheme
    if (typeof raw !== 'string') return false
    const v = raw.trim().toLowerCase()
    return (SCHEMES as readonly string[]).includes(v)
  } catch {
    return false
  }
}

export function saveAppearance(next: Appearance, storage?: Pick<Storage, 'setItem'> | null): Appearance {
  const normalized = normalizeAppearance(next)
  try {
    const store = storage !== undefined ? storage : typeof window !== 'undefined' ? window.localStorage : null
    store?.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(normalized))
  } catch {
    // ignore storage errors
  }
  return normalized
}

/** Put the scheme and tint level on the root: every scheme-scoped rule keys off these two attributes. */
export function applyAppearanceToDom(next: Appearance, rootEl?: HTMLElement | null): Appearance {
  const normalized = normalizeAppearance(next)
  const target = rootEl !== undefined ? rootEl : typeof document !== 'undefined' ? document.documentElement : null
  if (target) {
    target.dataset.scheme = normalized.scheme
    target.dataset.paneTint = normalized.paneTint
  }
  return normalized
}

export function useAppearance(): [Appearance, (patch: Partial<Appearance>) => void] {
  const [appearance, setAppearance] = useState<Appearance>(() => {
    const initial = loadAppearance()
    applyAppearanceToDom(initial)
    return initial
  })

  useEffect(() => {
    applyAppearanceToDom(appearance)
  }, [appearance])

  const update = useCallback((patch: Partial<Appearance>) => {
    setAppearance((cur) => saveAppearance({ ...cur, ...patch }))
  }, [])

  return [appearance, update]
}
