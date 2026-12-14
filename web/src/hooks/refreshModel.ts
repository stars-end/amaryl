export function normalizeBuildId(build: string | null | undefined): string {
  const clean = (build || '').trim()
  return clean === '__AMARYL_BUILD__' ? '' : clean
}

export function resolveBootBuildId(
  metaBuild: string | null | undefined,
  initialHealthBuild?: string | null | undefined,
): string {
  const fromMeta = normalizeBuildId(metaBuild)
  if (fromMeta) return fromMeta
  return normalizeBuildId(initialHealthBuild)
}

export function shouldReloadOnRefresh(opts: {
  shiftKey?: boolean
  bootBuildId: string
  healthBuild?: string | null | undefined
  staleBuild?: boolean
}): boolean {
  if (opts.shiftKey) return true
  if (opts.staleBuild) return true
  const current = normalizeBuildId(opts.bootBuildId)
  const latest = normalizeBuildId(opts.healthBuild)
  return Boolean(current && latest && current !== latest)
}

export interface FullReloadDeps {
  getRegistration?: () => Promise<{ update?: () => Promise<unknown> | unknown } | undefined>
  reload?: () => void
  timeoutMs?: number
}

/**
 * Trigger Service Worker update check (if registered) and perform a full page reload
 * so desktop and mobile/PWA users pick up newly deployed builds cleanly.
 */
export async function performFullReload(deps?: FullReloadDeps): Promise<void> {
  const getRegistration =
    deps?.getRegistration ??
    (typeof navigator !== 'undefined' && navigator.serviceWorker?.getRegistration
      ? () => navigator.serviceWorker.getRegistration()
      : undefined)
  const reload = deps?.reload ?? (() => window.location.reload())
  const timeoutMs = deps?.timeoutMs ?? 250

  if (getRegistration) {
    try {
      await Promise.race([
        Promise.resolve(getRegistration())
          .then((reg) => reg?.update?.())
          .catch(() => {}),
        new Promise<void>((resolve) => globalThis.setTimeout(resolve, timeoutMs)),
      ])
    } catch {
      /* ignore Service Worker update errors */
    }
  }
  reload()
}
