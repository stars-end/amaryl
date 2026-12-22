import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import type { AgyAccountQuota, AgySessionSnapshot, UsageResponse } from '../src/types.ts'
import {
  appendOptimisticUserMessage,
  applyDeltaEvents,
  reconcileSnapshot,
} from '../src/hooks/agyStreamState.ts'
import {
  formatAgyAccountSummary,
  resolveAgyAccounts,
  shouldShowAgyAccountSwitcher,
} from '../src/views/fleetUsageModel.ts'

describe('Antigravity multi-account switcher model & UI contracts', () => {
  it('hides switcher when unconfigured or single-account and shows when >= 2 accounts exist', () => {
    assert.equal(shouldShowAgyAccountSwitcher([]), false)
    assert.equal(shouldShowAgyAccountSwitcher(null), false)
    assert.equal(
      shouldShowAgyAccountSwitcher([
        {
          id: 'primary',
          label: 'Primary',
          app_data_dir: 'antigravity-cli',
          active: true,
          available: true,
          signed_in: true,
        },
      ]),
      false,
    )
    assert.equal(
      shouldShowAgyAccountSwitcher([
        {
          id: 'primary',
          label: 'Primary',
          app_data_dir: 'antigravity-cli',
          active: true,
          available: true,
          signed_in: true,
        },
        {
          id: 'secondary',
          label: 'Secondary',
          app_data_dir: 'antigravity-secondary',
          active: false,
          available: false,
          signed_in: false,
        },
      ]),
      true,
    )
  })

  it('formats remaining quota percentages, low-runway tones, and Sign in badges', () => {
    const signedInHealthy: AgyAccountQuota = {
      id: 'secondary',
      label: 'Secondary',
      app_data_dir: 'antigravity-secondary',
      active: false,
      available: true,
      signed_in: true,
      gemini_5h_pct: 94,
      gemini_weekly_pct: 86,
      claude_5h_pct: 100,
      claude_weekly_pct: 92,
    }
    const s1 = formatAgyAccountSummary(signedInHealthy)
    assert.equal(s1.badgeText, '7d 86% · 5h 94%')
    assert.equal(s1.tone, 'live')

    const signedInLow: AgyAccountQuota = {
      ...signedInHealthy,
      id: 'primary',
      label: 'Primary',
      gemini_5h_pct: 69,
      gemini_weekly_pct: 8,
    }
    const s2 = formatAgyAccountSummary(signedInLow)
    assert.equal(s2.badgeText, '7d 8% · 5h 69%')
    assert.equal(s2.tone, 'risk')

    const unauthenticated: AgyAccountQuota = {
      id: 'extra',
      label: 'Extra',
      app_data_dir: 'antigravity-extra',
      active: false,
      available: false,
      signed_in: false,
      error: 'Please sign in',
    }
    const s3 = formatAgyAccountSummary(unauthenticated)
    assert.equal(s3.badgeText, 'Sign in')
    assert.equal(s3.tone, 'attn')
  })

  it('resolves accounts from explicit /api/agy/accounts response with fallback to usage.agy.accounts', () => {
    const usageOnly: UsageResponse = {
      as_of: '2026-12-09T12:00:00Z',
      unit: 'left',
      gateway: { available: false, gateway_alive: false, version: '', providers: [] },
      agy: {
        available: true,
        updated_at: '2026-12-09T12:00:00Z',
        stale: false,
        error: '',
        groups: [],
        active_account: 'primary',
        accounts: [
          {
            id: 'primary',
            label: 'Primary',
            app_data_dir: 'antigravity-cli',
            active: true,
            available: true,
            signed_in: true,
          },
          {
            id: 'secondary',
            label: 'Secondary',
            app_data_dir: 'antigravity-secondary',
            active: false,
            available: true,
            signed_in: true,
          },
        ],
      },
    }
    const fromUsage = resolveAgyAccounts(usageOnly, null)
    assert.equal(fromUsage.activeAccount, 'primary')
    assert.equal(fromUsage.accounts.length, 2)

    const fromResp = resolveAgyAccounts(usageOnly, {
      ok: true,
      active_account: 'secondary',
      accounts: [
        { ...usageOnly.agy.accounts![0], active: false },
        { ...usageOnly.agy.accounts![1], active: true },
      ],
    })
    assert.equal(fromResp.activeAccount, 'secondary')
  })

  it('wires WebAuthn challenge signing, SSE agy_account_changed, and refresh contracts in source', () => {
    const srcRoot = path.resolve(import.meta.dirname, '../src')
    const apiSrc = readFileSync(path.join(srcRoot, 'api.ts'), 'utf8')
    const appSrc = readFileSync(path.join(srcRoot, 'App.tsx'), 'utf8')
    const settingsSrc = readFileSync(path.join(srcRoot, 'shell/SettingsDialog.tsx'), 'utf8')
    const popSrc = readFileSync(path.join(srcRoot, 'shell/HostStatusPopover.tsx'), 'utf8')
    const fleetUsageSrc = readFileSync(path.join(srcRoot, 'views/FleetUsageView.tsx'), 'utf8')
    const usageCardSrc = readFileSync(path.join(srcRoot, 'shell/UsageCard.tsx'), 'utf8')

    assert.match(apiSrc, /signWriteChallenge\('agy_account',\s*'',\s*\{\s*account_id:\s*cleanId\s*\}\)/)
    assert.match(apiSrc, /\/api\/agy\/account/)
    assert.match(apiSrc, /\/api\/agy\/accounts/)

    assert.match(appSrc, /switchAgyAccount\(accountId\)/)
    assert.match(appSrc, /refreshUsage\(true\)/)
    assert.match(appSrc, /getAgyAccounts\(false\)/)
    assert.match(appSrc, /getAgySessions\(\)/)
    assert.match(appSrc, /addEventListener\('agy_account_changed'/)

    // The switcher is a quota/pool operation, so it renders in Fleet > Usage & Quotas
    // (passed App -> FleetView -> FleetUsageView), never in Settings or the shell chrome.
    assert.doesNotMatch(settingsSrc, /AgyAccountSwitcher|agyAccounts|onSwitchAgyAccount/)
    assert.doesNotMatch(popSrc, /AgyAccountSwitcher/)
    assert.doesNotMatch(usageCardSrc, /AgyAccountSwitcher/)

    const fleetViewSrc = readFileSync(path.join(srcRoot, 'views/FleetView.tsx'), 'utf8')
    assert.match(fleetViewSrc, /agyAccounts\?: AgyAccountsResponse \| null/)
    assert.match(fleetViewSrc, /switchingAgyAccount\?: string \| null/)
    assert.match(fleetViewSrc, /agySwitchError\?: string \| null/)
    assert.match(fleetViewSrc, /onSwitchAgyAccount\?: \(accountId: string\) => Promise<void> \| void/)
    assert.match(
      fleetViewSrc,
      /<FleetUsageView[\s\S]*?agyAccounts=\{agyAccounts\}[\s\S]*?switchingAgyAccount=\{switchingAgyAccount\}[\s\S]*?agySwitchError=\{agySwitchError\}[\s\S]*?onSwitchAgyAccount=\{onSwitchAgyAccount\}/,
    )

    // Inside the LLM quotas & logins card, the explicit accounts response wins over usage.agy.
    assert.match(fleetUsageSrc, /resolveAgyAccounts\(data, agyAccounts\)/)
    assert.match(
      fleetUsageSrc,
      /data-card="llm-logins"[\s\S]*?<AgyAccountSwitcher[\s\S]*?accounts=\{configuredAgyAccounts\}[\s\S]*?switchingAccountId=\{switchingAgyAccount\}[\s\S]*?error=\{agySwitchError\}[\s\S]*?onSwitch=\{onSwitchAgyAccount\}[\s\S]*?<\/Card>/,
    )
  })

  it('mounts the switcher on the FleetView (not SettingsDialog) from App', () => {
    const appSrc = readFileSync(path.resolve(import.meta.dirname, '../src/App.tsx'), 'utf8')
    const fleetMount = /<FleetView[\s\S]*?\/>/.exec(appSrc)?.[0] ?? ''
    assert.ok(fleetMount, 'FleetView mount present')
    assert.match(fleetMount, /agyAccounts=\{agyAccounts\}/)
    assert.match(fleetMount, /switchingAgyAccount=\{switchingAgyAccount\}/)
    assert.match(fleetMount, /agySwitchError=\{agySwitchError\}/)
    assert.match(fleetMount, /onSwitchAgyAccount=\{handleSwitchAgyAccount\}/)

    const settingsMount = /<SettingsDialog[\s\S]*?\/>/.exec(appSrc)?.[0] ?? ''
    assert.ok(settingsMount, 'SettingsDialog mount present')
    assert.doesNotMatch(settingsMount, /agyAccounts|switchingAgyAccount|agySwitchError|onSwitchAgyAccount/)
  })

  it('tracks carry_over preview, optimistic carryover badges, clear reconciliation, and UI contracts', () => {
    const srcRoot = path.resolve(import.meta.dirname, '../src')
    const apiSrc = readFileSync(path.join(srcRoot, 'api.ts'), 'utf8')
    const paneSrc = readFileSync(path.join(srcRoot, 'components/AgySessionPane.tsx'), 'utf8')
    const primitivesSrc = readFileSync(path.join(srcRoot, 'components/sessionViewPrimitives.tsx'), 'utf8')

    assert.match(apiSrc, /carry_over:\s*carryOver/)
    assert.match(apiSrc, /clearAgyCarryover/)
    assert.match(apiSrc, /\/carryover/)
    assert.match(paneSrc, /data-testid="agy-carryover-history"/)
    assert.match(paneSrc, /data-testid="agy-carryover-clear"/)
    assert.match(paneSrc, /data-testid="agy-carryover-toggle"/)
    assert.match(primitivesSrc, /data-testid="agy-user-carryover-badge"/)

    const baseSnap: AgySessionSnapshot = {
      target_name: 'workspace:agy',
      label: 'workspace · agy',
      session_id: 'sid-sec-1',
      cwd: '/tmp/workspace',
      title: 'workspace · agy',
      adhoc: false,
      state: 'idle',
      loaded: true,
      messages: [],
      config_options: [],
      carry_over: {
        from_account: 'primary',
        from_label: 'Primary',
        to_account: 'secondary',
        to_label: 'Secondary',
        turn_count: 2,
        captured_at: '2026-12-09T19:25:00Z',
        preview_messages: [
          { role: 'user', text: 'Inspect bd-42' },
          { role: 'assistant', text: 'Found root cause in worker.py' },
        ],
      },
    }

    // 1. reconcileSnapshot keeps identical carry_over by ref and reflects cleared carry_over: null
    const clearedSnap = reconcileSnapshot(baseSnap, { ...baseSnap, carry_over: null })
    assert.equal(clearedSnap.carry_over, null)

    // 2. Optimistic user prompt inherits carried_over_from/turns, and server user_message keeps consumed carry_over attached to to_session_id
    const afterOpt = appendOptimisticUserMessage(baseSnap, {
      id: 'opt-1',
      role: 'user',
      text: 'Continue fix',
      source: 'web',
    })
    assert.ok(afterOpt)
    assert.equal(afterOpt.messages[0].carried_over_from, 'Primary')
    assert.equal(afterOpt.messages[0].carried_over_turns, 2)

    const consumedCarryover = {
      ...baseSnap.carry_over!,
      consumed: true,
      to_session_id: 'sid-sec-1',
    }
    const afterDelta = applyDeltaEvents(afterOpt, [
      {
        type: 'user_message',
        payload: {
          message: {
            id: 'u-srv-1',
            role: 'user',
            text: 'Continue fix',
            source: 'web',
            carried_over_from: 'Primary',
            carried_over_turns: 2,
          },
          carry_over: consumedCarryover,
          state: 'working',
        },
      },
    ])
    assert.ok(afterDelta)
    assert.equal(afterDelta.messages.length, 1)
    assert.equal(afterDelta.messages[0].id, 'u-srv-1')
    assert.equal(afterDelta.messages[0].carried_over_from, 'Primary')
    assert.equal(afterDelta.messages[0].carried_over_turns, 2)
    assert.equal(afterDelta.carry_over?.consumed, true)
    assert.equal(afterDelta.carry_over?.to_session_id, 'sid-sec-1')
    assert.equal(afterDelta.carry_over?.preview_messages?.length, 2)

    // 3. Subsequent turns on consumed carry_over do NOT auto-attach optimistic carryover badges
    const afterSecondOpt = appendOptimisticUserMessage(afterDelta, {
      id: 'opt-2',
      role: 'user',
      text: 'Turn 2 without carryover',
      source: 'web',
    })
    assert.ok(afterSecondOpt)
    assert.equal(afterSecondOpt.messages[1].carried_over_from, undefined)
    assert.equal(afterSecondOpt.carry_over?.consumed, true)
  })
})
