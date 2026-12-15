export const DEMO_BANNER_DISMISSED_KEY = 'amaryl.demo.banner.dismissed.v1'

type ReadableStorage = {
  getItem(key: string): string | null
}

type WritableStorage = {
  setItem(key: string, value: string): void
}

function defaultStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

export function shouldShowDemoBanner(isDemo: boolean | undefined, dismissed: boolean): boolean {
  return Boolean(isDemo) && !dismissed
}

export function loadDemoBannerDismissed(storage: ReadableStorage | null = defaultStorage()): boolean {
  try {
    return storage?.getItem(DEMO_BANNER_DISMISSED_KEY) === '1'
  } catch {
    return false
  }
}

export function saveDemoBannerDismissed(dismissed: boolean, storage: WritableStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(DEMO_BANNER_DISMISSED_KEY, dismissed ? '1' : '0')
  } catch {
    /* ignore */
  }
}
