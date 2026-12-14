import { useCallback, useEffect, useRef, useState } from 'react'
import { getPushVapidKey, sendTestWebPush, subscribeWebPush, unsubscribeWebPush } from '../api'
import {
  deriveWebPushStatus,
  isIosDevice,
  isStandalonePwa,
  serializePushSubscription,
  urlBase64ToUint8Array,
  webPushGuidance,
  webPushStatusLabel,
  webPushStatusText,
  type WebPushStatus,
} from './webPushModel'

export interface WebPushTestFeedback {
  ok: boolean
  text: string
}

export interface WebPushHandle {
  status: WebPushStatus
  statusLabel: string
  statusText: string
  guidance: string | null
  iosInstallRequired: boolean
  subscribed: boolean
  busy: boolean
  testing: boolean
  testFeedback: WebPushTestFeedback | null
  enable: () => Promise<void>
  disable: () => Promise<void>
  toggle: () => Promise<void>
  sendTest: () => Promise<void>
}

function browserSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof Notification !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window
  )
}

function browserSecure(): boolean {
  return typeof window !== 'undefined' && Boolean(window.isSecureContext)
}

function readPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') {
    return 'unsupported'
  }
  return Notification.permission
}

export function useWebPush(onToast?: (msg: string) => void): WebPushHandle {
  const [supported] = useState(browserSupported)
  const [secureContext] = useState(browserSecure)
  const [iosDevice] = useState(() => isIosDevice())
  const [standalone, setStandalone] = useState(() => isStandalonePwa())
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(readPermission)
  const [vapidPublicKey, setVapidPublicKey] = useState<string | null>(null)
  const [vapidConfigured, setVapidConfigured] = useState(false)
  const [subscribed, setSubscribed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testFeedback, setTestFeedback] = useState<WebPushTestFeedback | null>(null)
  const toastRef = useRef(onToast)
  toastRef.current = onToast

  const iosInstallRequired = iosDevice && !standalone

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(display-mode: standalone)')
    const onChange = () => setStandalone(isStandalonePwa())
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [])

  const refreshState = useCallback(async () => {
    setPermission(readPermission())
    if (iosInstallRequired || !supported || !secureContext) {
      setLoading(false)
      return
    }
    try {
      const vapid = await getPushVapidKey()
      const hasKey = Boolean(vapid.configured && vapid.public_key)
      setVapidPublicKey(vapid.public_key)
      setVapidConfigured(hasKey)
      if (hasKey && 'serviceWorker' in navigator) {
        try {
          const reg = await navigator.serviceWorker.getRegistration('/')
          const existing = reg?.pushManager ? await reg.pushManager.getSubscription() : null
          setSubscribed(Boolean(existing))
        } catch {
          setSubscribed(false)
        }
      } else {
        setSubscribed(false)
      }
    } catch {
      setVapidConfigured(false)
      setVapidPublicKey(null)
      setSubscribed(false)
    } finally {
      setLoading(false)
    }
  }, [iosInstallRequired, supported, secureContext])

  useEffect(() => {
    void refreshState()
  }, [refreshState])

  const status = deriveWebPushStatus({
    supported,
    secureContext,
    permission,
    vapidConfigured,
    subscribed,
    loading,
    iosInstallRequired,
  })

  const enable = useCallback(async () => {
    if (busy) return
    if (iosInstallRequired) {
      toastRef.current?.('Add Amaryl to your Home Screen from Share to enable iOS notifications.')
      return
    }
    if (!supported) {
      toastRef.current?.('Web Push notifications are not supported in this browser.')
      return
    }
    if (!secureContext) {
      toastRef.current?.('Web Push requires a secure HTTPS origin.')
      return
    }
    const curPerm = readPermission()
    setPermission(curPerm)
    if (curPerm === 'denied') {
      toastRef.current?.('Push notifications are blocked in site settings.')
      return
    }

    // Request permission immediately inside the user tap gesture (required by iOS Safari 16.4+).
    const permPromise =
      curPerm === 'default' ? Notification.requestPermission() : Promise.resolve(curPerm as NotificationPermission)

    setBusy(true)
    setTestFeedback(null)
    try {
      const nextPerm = await permPromise
      setPermission(nextPerm)
      if (nextPerm !== 'granted') {
        toastRef.current?.(
          nextPerm === 'denied'
            ? 'Push notifications blocked in site settings.'
            : 'Push notification permission was not granted.',
        )
        return
      }

      let reg = await navigator.serviceWorker.getRegistration('/')
      if (!reg) {
        reg = await navigator.serviceWorker.register('/sw.js')
      }
      const readyReg = await navigator.serviceWorker.ready
      const activeReg = readyReg || reg

      const vapid = await getPushVapidKey()
      const key = (vapid.configured && vapid.public_key ? vapid.public_key : vapidPublicKey) || ''
      if (!key) {
        setVapidConfigured(false)
        setVapidPublicKey(null)
        throw new Error('Web Push is not configured on this server.')
      }
      setVapidConfigured(true)
      setVapidPublicKey(key)

      const sub =
        (await activeReg.pushManager.getSubscription()) ||
        (await activeReg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(key),
        }))
      const payload = serializePushSubscription(sub, navigator.userAgent)
      const res = await subscribeWebPush(payload)
      if (!res.ok) {
        throw new Error(res.reason || 'Push subscription was rejected.')
      }
      setSubscribed(true)
      toastRef.current?.('Push notifications enabled for this device.')
    } catch (err) {
      toastRef.current?.(err instanceof Error ? err.message : 'Failed to enable push notifications.')
    } finally {
      setBusy(false)
    }
  }, [busy, iosInstallRequired, supported, secureContext, vapidPublicKey])

  const disable = useCallback(async () => {
    if (busy || !supported) return
    setBusy(true)
    setTestFeedback(null)
    try {
      const reg = await navigator.serviceWorker.getRegistration('/')
      const currentSub = reg?.pushManager ? await reg.pushManager.getSubscription() : null
      if (currentSub) {
        try {
          await unsubscribeWebPush(currentSub.endpoint)
        } catch {
          /* best effort server delete */
        }
        await currentSub.unsubscribe()
      }
      setSubscribed(false)
      toastRef.current?.('Push notifications disabled.')
    } catch (err) {
      toastRef.current?.(err instanceof Error ? err.message : 'Failed to disable push notifications.')
    } finally {
      setBusy(false)
    }
  }, [busy, supported])

  const toggle = useCallback(async () => {
    if (subscribed) {
      await disable()
    } else {
      await enable()
    }
  }, [subscribed, disable, enable])

  const sendTest = useCallback(async () => {
    if (testing || busy) return
    setTesting(true)
    setTestFeedback(null)
    try {
      const res = await sendTestWebPush()
      if (res.ok) {
        const msg = 'Test alert sent — check your lock screen.'
        setTestFeedback({ ok: true, text: msg })
        toastRef.current?.(msg)
      } else {
        const msg = res.detail || 'Test alert could not be delivered.'
        setTestFeedback({ ok: false, text: msg })
        toastRef.current?.(msg)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to send test alert.'
      setTestFeedback({ ok: false, text: msg })
      toastRef.current?.(msg)
    } finally {
      setTesting(false)
    }
  }, [testing, busy])

  return {
    status,
    statusLabel: webPushStatusLabel(status),
    statusText: webPushStatusText(status),
    guidance: webPushGuidance(status),
    iosInstallRequired,
    subscribed,
    busy,
    testing,
    testFeedback,
    enable,
    disable,
    toggle,
    sendTest,
  }
}
