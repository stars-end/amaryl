import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import {
  normalizeBuildId,
  performFullReload,
  resolveBootBuildId,
  shouldReloadOnRefresh,
} from '../src/hooks/refreshModel.ts'

describe('Top-right Refresh model and build-change reload logic', () => {
  it('resolves boot build id from meta tag with fallback to initial health build', () => {
    assert.equal(normalizeBuildId('__AMARYL_BUILD__'), '')
    assert.equal(normalizeBuildId('  550a7dee56  '), '550a7dee56')
    assert.equal(resolveBootBuildId('550a7dee56', 'other12345'), '550a7dee56')
    assert.equal(resolveBootBuildId('__AMARYL_BUILD__', 'abc123def4'), 'abc123def4')
    assert.equal(resolveBootBuildId('', ''), '')
  })

  it('detects when full reload is needed on build change, stale flag, or Shift+click', () => {
    assert.equal(
      shouldReloadOnRefresh({
        shiftKey: false,
        bootBuildId: '550a7dee56',
        healthBuild: '550a7dee56',
        staleBuild: false,
      }),
      false,
    )
    assert.equal(
      shouldReloadOnRefresh({
        shiftKey: false,
        bootBuildId: '550a7dee56',
        healthBuild: '9988aabbcc',
        staleBuild: false,
      }),
      true,
    )
    assert.equal(
      shouldReloadOnRefresh({
        shiftKey: true,
        bootBuildId: '550a7dee56',
        healthBuild: '550a7dee56',
        staleBuild: false,
      }),
      true,
    )
    assert.equal(
      shouldReloadOnRefresh({
        shiftKey: false,
        bootBuildId: '550a7dee56',
        healthBuild: '550a7dee56',
        staleBuild: true,
      }),
      true,
    )
    assert.equal(
      shouldReloadOnRefresh({
        shiftKey: false,
        bootBuildId: '',
        healthBuild: '550a7dee56',
        staleBuild: false,
      }),
      false,
    )
  })

  it('updates Service Worker registration before reloading and never hangs on SW failures', async () => {
    let updateCalled = 0
    let reloadCalled = 0
    await performFullReload({
      getRegistration: async () => ({
        update: async () => {
          updateCalled += 1
        },
      }),
      reload: () => {
        reloadCalled += 1
      },
      timeoutMs: 200,
    })
    assert.equal(updateCalled, 1)
    assert.equal(reloadCalled, 1)

    // Missing SW registration still reloads
    let noSwReload = 0
    await performFullReload({
      getRegistration: async () => undefined,
      reload: () => {
        noSwReload += 1
      },
    })
    assert.equal(noSwReload, 1)

    // Rejected SW update still reloads
    let rejectedReload = 0
    await performFullReload({
      getRegistration: async () => ({
        update: () => Promise.reject(new Error('sw offline')),
      }),
      reload: () => {
        rejectedReload += 1
      },
    })
    assert.equal(rejectedReload, 1)

    // Stalled SW registration hits timeoutMs cleanly and still reloads
    let stalledReload = 0
    await performFullReload({
      getRegistration: () => new Promise(() => {}),
      reload: () => {
        stalledReload += 1
      },
      timeoutMs: 15,
    })
    assert.equal(stalledReload, 1)
  })

  it('wires RefreshButton and smart in-place refresh contracts across all views and shells', () => {
    const srcRoot = path.resolve(import.meta.dirname, '../src')
    const read = (rel: string) => readFileSync(path.join(srcRoot, rel), 'utf8')

    const btnSrc = read('shell/RefreshButton.tsx')
    assert.match(btnSrc, /aria-label="Refresh"/)
    assert.match(btnSrc, /title="Refresh \(Shift\+click for full reload\)"/)
    assert.match(btnSrc, /disabled=\{refreshing\}/)
    assert.match(btnSrc, /onRefresh\(e\.shiftKey\)/)

    const apiSrc = read('api.ts')
    assert.match(apiSrc, /'\/api\/health'[\s\S]*cache:\s*'no-store'/)

    const appSrc = read('App.tsx')
    assert.match(appSrc, /handleGlobalRefresh/)
    assert.match(appSrc, /shouldReloadOnRefresh\(/)
    assert.match(appSrc, /performFullReload\(/)
    assert.match(appSrc, /triggerRefresh\(/)
    assert.match(appSrc, /loadAll\(\{\s*prefetchedHealth:\s*health\s*\}\)/)
    assert.match(appSrc, /fetchAlerts\(/)
    assert.match(appSrc, /refreshUsage\(true\)/)
    assert.match(appSrc, /getAgyAccounts\(false\)/)
    assert.match(appSrc, /getAgySessions\(\)/)
    assert.match(appSrc, /refreshSessions\(\)/)
    assert.match(appSrc, /activeRefreshersRef\.current/)
    assert.equal(appSrc.includes('opencodeIframeUrls'), false)
    assert.equal(appSrc.includes('isOpenCodeIframeUrl'), false)
    assert.match(appSrc, /<RefreshButton\s+variant="phone"/)

    const canvasSrc = read('sessions/SessionCanvas.tsx')
    assert.match(canvasSrc, /<RefreshButton\s+refreshing=\{refreshing\}\s+onRefresh=\{onRefresh\}/)
    assert.match(canvasSrc, /variant="phone"/)

    for (const viewFile of [
      'views/HomeView.tsx',
      'components/WorkView.tsx',
      'components/TriageView.tsx',
      'views/FleetView.tsx',
      'components/FullIssuesView.tsx',
      'views/NeedsView.tsx',
      'components/AskView.tsx',
    ]) {
      assert.match(read(viewFile), /<RefreshButton\b/, `Expected <RefreshButton in ${viewFile}`)
    }

    const shellCss = read('shell/shell.css')
    assert.match(shellCss, /prefers-reduced-motion:\s*no-preference/)
    assert.match(shellCss, /am-refresh-spin/)
  })
})
