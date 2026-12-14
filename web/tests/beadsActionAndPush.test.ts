import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  buildBeadActionCanonicalPayload,
  formatBeadActionToast,
  resolveDefaultLeadForIntent,
  sliceIssueComments,
} from '../src/hooks/beadActionModel.ts'
import {
  IOS_ADD_TO_HOME_SCREEN_GUIDANCE,
  arrayBufferToBase64Url,
  deriveWebPushStatus,
  isIosDevice,
  isStandalonePwa,
  serializePushSubscription,
  urlBase64ToUint8Array,
  webPushGuidance,
  webPushStatusLabel,
  webPushStatusText,
} from '../src/hooks/webPushModel.ts'
import { parseHash } from '../src/app/route.ts'
import type { LeadRow } from '../src/types.ts'

describe('Bead action canonical payloads and helpers (bd-5khg4.9)', () => {
  it('builds canonical WebAuthn payloads matching server verification rules', () => {
    assert.deepEqual(
      buildBeadActionCanonicalPayload({ action: 'comment', body: '  Ship it  ' }),
      { action: 'comment', body: 'Ship it' },
    )
    assert.deepEqual(
      buildBeadActionCanonicalPayload({ action: 'set_priority', priority: 0 }),
      { action: 'set_priority', priority: 0 },
    )
    assert.deepEqual(
      buildBeadActionCanonicalPayload({ action: 'close', reason: '  Done  ' }),
      { action: 'close', reason: 'Done' },
    )
    assert.deepEqual(
      buildBeadActionCanonicalPayload({
        action: 'dispatch_to_lead',
        lead: '  Atlas Core ',
        reason: ' Take over ',
      }),
      { action: 'dispatch_to_lead', lead: 'Atlas Core', body: 'Take over' },
    )
  })

  it('resolves matching lead for an unclaimed intent with default fallback', () => {
    const leads: LeadRow[] = [
      {
        lead: 'Atlas Core',
        slug: 'atlas-core',
        repo: 'atlas',
        state: 'working',
        receipt_age: '2m',
        active_workers: 1,
        active_workers_estimate: false,
        stale_workers: 0,
        is_stale: false,
        current: null,
        aliases: ['atlas-api'],
      },
      {
        lead: 'Helios API',
        slug: 'helios-api',
        repo: 'helios',
        state: 'idle',
        receipt_age: '5m',
        active_workers: 0,
        active_workers_estimate: false,
        stale_workers: 1,
        is_stale: false,
        default: true,
        current: null,
      },
    ]

    assert.equal(resolveDefaultLeadForIntent({ repo: 'atlas-api' }, leads), 'Atlas Core')
    assert.equal(resolveDefaultLeadForIntent({ repo: 'unknown-repo' }, leads), 'Helios API')
    assert.equal(resolveDefaultLeadForIntent({ repo: '' }, []), '')
  })

  it('slices detail comments to 25 unless expanded and formats toasts', () => {
    const comments = Array.from({ length: 30 }, (_, idx) => ({ id: `c-${idx}` }))
    const collapsed = sliceIssueComments(comments, false, 25)
    assert.equal(collapsed.visible.length, 25)
    assert.equal(collapsed.hiddenCount, 5)

    const expanded = sliceIssueComments(comments, true, 25)
    assert.equal(expanded.visible.length, 30)
    assert.equal(expanded.hiddenCount, 0)

    assert.equal(
      formatBeadActionToast('dispatch_to_lead', 'bd-99', { lead: 'Atlas Core' }),
      'Dispatched bd-99 to Atlas Core.',
    )
  })
})

describe('Web Push subscription helpers, VAPID encoding, and status labels (bd-5khg4.4)', () => {
  it('converts base64url VAPID keys and serializes PushSubscription records', () => {
    const raw = new Uint8Array(65)
    raw[0] = 0x04
    for (let i = 1; i < 65; i += 1) raw[i] = i
    const b64u = arrayBufferToBase64Url(raw.buffer)
    const decoded = urlBase64ToUint8Array(b64u)
    assert.deepEqual(Array.from(decoded), Array.from(raw))

    const serialized = serializePushSubscription(
      {
        endpoint: 'https://push.example.com/sub/123',
        toJSON: () => ({
          endpoint: 'https://push.example.com/sub/123',
          keys: { p256dh: 'p256dh-example-key', auth: 'auth-example-key' },
        }),
      },
      'ExampleAgent/1.0',
    )
    assert.deepEqual(serialized, {
      endpoint: 'https://push.example.com/sub/123',
      keys: { p256dh: 'p256dh-example-key', auth: 'auth-example-key' },
      user_agent: 'ExampleAgent/1.0',
    })

    // Also falls back cleanly to getKey() if toJSON omits keys
    const fallbackSerialized = serializePushSubscription({
      endpoint: 'https://push.example.com/sub/456',
      getKey: (name) => (name === 'p256dh' ? new Uint8Array([1, 2, 3]).buffer : new Uint8Array([4, 5, 6]).buffer),
    })
    assert.equal(fallbackSerialized.endpoint, 'https://push.example.com/sub/456')
    assert.ok(fallbackSerialized.keys.p256dh.length > 0)
    assert.ok(fallbackSerialized.keys.auth.length > 0)
  })

  it('derives accurate status and user-facing labels across all browser/origin states', () => {
    assert.equal(
      webPushStatusLabel(
        deriveWebPushStatus({
          supported: false,
          secureContext: true,
          permission: 'default',
          vapidConfigured: true,
          subscribed: false,
        }),
      ),
      'Not supported',
    )
    assert.equal(
      webPushStatusLabel(
        deriveWebPushStatus({
          supported: true,
          secureContext: false,
          permission: 'default',
          vapidConfigured: true,
          subscribed: false,
        }),
      ),
      'Unavailable on this origin',
    )
    assert.equal(
      webPushStatusLabel(
        deriveWebPushStatus({
          supported: true,
          secureContext: true,
          permission: 'denied',
          vapidConfigured: true,
          subscribed: false,
        }),
      ),
      'Blocked',
    )
    assert.equal(
      webPushStatusLabel(
        deriveWebPushStatus({
          supported: true,
          secureContext: true,
          permission: 'granted',
          vapidConfigured: false,
          subscribed: false,
        }),
      ),
      'Unavailable on this origin',
    )
    assert.equal(
      webPushStatusLabel(
        deriveWebPushStatus({
          supported: true,
          secureContext: true,
          permission: 'granted',
          vapidConfigured: true,
          subscribed: true,
        }),
      ),
      'Subscribed',
    )
  })

  it('preserves cache build stamp and native push listeners in sw.js and component contracts', () => {
    const sw = readFileSync(fileURLToPath(new URL('../public/sw.js', import.meta.url)), 'utf-8')
    const modal = readFileSync(fileURLToPath(new URL('../src/components/IssueDetailModal.tsx', import.meta.url)), 'utf-8')
    const home = readFileSync(fileURLToPath(new URL('../src/views/HomeView.tsx', import.meta.url)), 'utf-8')
    const triage = readFileSync(fileURLToPath(new URL('../src/components/TriageView.tsx', import.meta.url)), 'utf-8')
    const work = readFileSync(fileURLToPath(new URL('../src/components/WorkView.tsx', import.meta.url)), 'utf-8')

    assert.match(sw, /amaryl-shell-__AMARYL_BUILD__/)
    assert.match(sw, /self\.addEventListener\('push'/)
    assert.match(sw, /self\.addEventListener\('notificationclick'/)
    assert.match(sw, /badge:\s*'\/icon-192\.png'/)
    assert.match(sw, /amaryl:navigate/)
    assert.match(modal, /Blocked by/)
    assert.match(modal, /Blocks/)
    assert.match(modal, /Show all comments/)
    assert.match(modal, /Dispatch to lead/)
    assert.match(home, /stale_workers/)
    assert.match(triage, /UnclaimedIntents/)
    assert.match(work, /UnclaimedIntents/)
  })

  it('detects iOS Safari tab vs standalone PWA, exposes clear statuses/guidance, and preserves gesture-first permission request', () => {
    assert.equal(
      isIosDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15', 'iPhone', 5),
      true,
    )
    assert.equal(
      isIosDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 'MacIntel', 5),
      true,
    )
    assert.equal(
      isIosDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36', 'MacIntel', 0),
      false,
    )
    assert.equal(isStandalonePwa({ matchMediaStandalone: false, navigatorStandalone: false }), false)
    assert.equal(isStandalonePwa({ matchMediaStandalone: false, navigatorStandalone: true }), true)
    assert.equal(isStandalonePwa({ matchMediaStandalone: true, navigatorStandalone: false }), true)

    const iosTabStatus = deriveWebPushStatus({
      supported: false,
      secureContext: true,
      permission: 'unsupported',
      vapidConfigured: false,
      subscribed: false,
      iosInstallRequired: true,
    })
    assert.equal(iosTabStatus, 'ios_install_required')
    assert.equal(webPushStatusText(iosTabStatus), 'Add to Home Screen')
    assert.equal(webPushGuidance(iosTabStatus), IOS_ADD_TO_HOME_SCREEN_GUIDANCE)
    assert.equal(webPushStatusText('subscribed'), 'Notifications on')
    assert.equal(webPushStatusText('unsubscribed'), 'Off on this device')
    assert.equal(webPushStatusText('blocked'), 'Blocked in Settings')
    assert.equal(webPushStatusText('unavailable'), 'Not configured')

    assert.deepEqual(parseHash('#/needs-you'), { name: 'needs' })
    assert.deepEqual(parseHash('#/needs/bd-42'), { name: 'needs', id: 'bd-42' })

    const hookSrc = readFileSync(fileURLToPath(new URL('../src/hooks/useWebPush.ts', import.meta.url)), 'utf-8')
    const ctrlSrc = readFileSync(fileURLToPath(new URL('../src/shell/PushNotificationControl.tsx', import.meta.url)), 'utf-8')
    // Notification.requestPermission() must be invoked before awaiting serviceWorker/fetch so iOS Safari retains user gesture
    assert.ok(hookSrc.indexOf('Notification.requestPermission()') < hookSrc.indexOf('navigator.serviceWorker.ready'))
    assert.match(hookSrc, /sendTestWebPush/)
    assert.match(ctrlSrc, /Send test alert/)
    assert.match(ctrlSrc, /Disable/)
  })
})
