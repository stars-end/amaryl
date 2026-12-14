import { useCallback, useEffect, useState } from 'react'

export type TranscriptSize = 's' | 'm' | 'l'

export const TRANSCRIPT_SIZE_STORAGE_KEY = 'amaryl:transcript-size'
export const DEFAULT_TRANSCRIPT_SIZE: TranscriptSize = 'm'
export const TRANSCRIPT_SIZE_EVENT = 'amaryl:transcript-size-change'

export interface TranscriptSizeOption {
  id: TranscriptSize
  label: string
  desktopPx: number
  mobilePx: number
  title: string
}

export const TRANSCRIPT_SIZE_OPTIONS: readonly TranscriptSizeOption[] = [
  { id: 's', label: 'S', desktopPx: 13.5, mobilePx: 13.5, title: 'Compact text (13.5px)' },
  { id: 'm', label: 'M', desktopPx: 15, mobilePx: 15.5, title: 'Default reading size (15px)' },
  { id: 'l', label: 'L', desktopPx: 17, mobilePx: 17, title: 'Large text (17px)' },
] as const

export function normalizeTranscriptSize(raw: unknown): TranscriptSize {
  if (typeof raw !== 'string') return DEFAULT_TRANSCRIPT_SIZE
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === 's' || trimmed === 'm' || trimmed === 'l') return trimmed
  return DEFAULT_TRANSCRIPT_SIZE
}

export function loadTranscriptSize(storage?: Pick<Storage, 'getItem'> | null): TranscriptSize {
  try {
    const store = storage !== undefined ? storage : typeof window !== 'undefined' ? window.localStorage : null
    const stored = store?.getItem(TRANSCRIPT_SIZE_STORAGE_KEY)
    if (stored != null && stored.trim() !== '') {
      return normalizeTranscriptSize(stored)
    }
  } catch {
    // fall through to DOM dataset / default
  }
  if (storage === undefined && typeof document !== 'undefined') {
    const domSize = document.documentElement?.dataset?.transcriptSize
    if (domSize) return normalizeTranscriptSize(domSize)
  }
  return DEFAULT_TRANSCRIPT_SIZE
}

export function saveTranscriptSize(
  size: TranscriptSize,
  storage?: Pick<Storage, 'setItem'> | null,
): TranscriptSize {
  const normalized = normalizeTranscriptSize(size)
  try {
    const store = storage !== undefined ? storage : typeof window !== 'undefined' ? window.localStorage : null
    store?.setItem(TRANSCRIPT_SIZE_STORAGE_KEY, normalized)
  } catch {
    // ignore storage errors
  }
  return normalized
}

export function applyTranscriptSizeToDom(
  size: TranscriptSize,
  rootEl?: HTMLElement | null,
): TranscriptSize {
  const normalized = normalizeTranscriptSize(size)
  const target = rootEl !== undefined ? rootEl : typeof document !== 'undefined' ? document.documentElement : null
  if (target) {
    target.dataset.transcriptSize = normalized
  }
  return normalized
}

export function useTranscriptSize(): [TranscriptSize, (next: TranscriptSize) => void] {
  const [size, setSizeState] = useState<TranscriptSize>(() => {
    const initial = loadTranscriptSize()
    applyTranscriptSizeToDom(initial)
    return initial
  })

  useEffect(() => {
    applyTranscriptSizeToDom(size)
  }, [size])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onCustom = (e: Event) => {
      const detail = (e as CustomEvent<unknown>).detail
      const next = normalizeTranscriptSize(detail)
      applyTranscriptSizeToDom(next)
      setSizeState((cur) => (cur === next ? cur : next))
    }
    const onStorage = (e: StorageEvent) => {
      if (e.key !== TRANSCRIPT_SIZE_STORAGE_KEY) return
      const next = normalizeTranscriptSize(e.newValue)
      applyTranscriptSizeToDom(next)
      setSizeState((cur) => (cur === next ? cur : next))
    }
    window.addEventListener(TRANSCRIPT_SIZE_EVENT, onCustom)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(TRANSCRIPT_SIZE_EVENT, onCustom)
      window.removeEventListener('storage', onStorage)
    }
  }, [])

  const updateSize = useCallback((nextRaw: TranscriptSize) => {
    const next = saveTranscriptSize(nextRaw)
    applyTranscriptSizeToDom(next)
    setSizeState(next)
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      try {
        window.dispatchEvent(new CustomEvent(TRANSCRIPT_SIZE_EVENT, { detail: next }))
      } catch {
        // ignore environments without CustomEvent constructor
      }
    }
  }, [])

  return [size, updateSize]
}
