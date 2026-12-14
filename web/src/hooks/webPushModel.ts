export type WebPushStatus =
  | 'loading'
  | 'ios_install_required'
  | 'subscribed'
  | 'unsubscribed'
  | 'unsupported'
  | 'blocked'
  | 'unavailable'

export interface WebPushCapabilities {
  supported: boolean
  secureContext: boolean
  permission: 'default' | 'granted' | 'denied' | 'unsupported'
  vapidConfigured: boolean
  subscribed: boolean
  loading?: boolean
  iosInstallRequired?: boolean
}

export const IOS_ADD_TO_HOME_SCREEN_GUIDANCE =
  'On iPhone, tap Share → Add to Home Screen, then open Amaryl from your Home Screen to enable iOS notifications.'

export interface SerializedPushSubscription {
  endpoint: string
  keys: {
    p256dh: string
    auth: string
  }
  user_agent?: string
}

export interface PushSubscriptionLike {
  endpoint: string
  toJSON?: () => { endpoint?: string; keys?: { p256dh?: string; auth?: string } }
  getKey?: (name: 'p256dh' | 'auth') => ArrayBuffer | null
}

export function isIosDevice(
  userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : '',
  platform = typeof navigator !== 'undefined' ? navigator.platform : '',
  maxTouchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0,
): boolean {
  if (/iPad|iPhone|iPod/i.test(userAgent)) return true
  return platform === 'MacIntel' && maxTouchPoints > 1
}

export function isStandalonePwa(input?: {
  matchMediaStandalone?: boolean
  navigatorStandalone?: boolean
}): boolean {
  if (input) {
    return Boolean(input.matchMediaStandalone || input.navigatorStandalone)
  }
  if (typeof window === 'undefined') return false
  const mediaStandalone =
    typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches
  const navStandalone =
    typeof navigator !== 'undefined' &&
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone)
  return Boolean(mediaStandalone || navStandalone)
}

export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const clean = base64Url.trim().replace(/-/g, '+').replace(/_/g, '/')
  const pad = '='.repeat((4 - (clean.length % 4)) % 4)
  const binary = atob(clean + pad)
  const buf = new ArrayBuffer(binary.length)
  const out = new Uint8Array(buf)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

export function arrayBufferToBase64Url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  let str = ''
  for (let i = 0; i < bytes.length; i += 1) {
    str += String.fromCharCode(bytes[i])
  }
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function serializePushSubscription(
  sub: PushSubscriptionLike,
  userAgent?: string,
): SerializedPushSubscription {
  const json = typeof sub.toJSON === 'function' ? sub.toJSON() : undefined
  const endpoint = String(json?.endpoint || sub.endpoint || '').trim()
  let p256dh = String(json?.keys?.p256dh || '').trim()
  let auth = String(json?.keys?.auth || '').trim()
  if ((!p256dh || !auth) && typeof sub.getKey === 'function') {
    const rawKey = sub.getKey('p256dh')
    const rawAuth = sub.getKey('auth')
    if (!p256dh && rawKey) p256dh = arrayBufferToBase64Url(rawKey)
    if (!auth && rawAuth) auth = arrayBufferToBase64Url(rawAuth)
  }
  if (!endpoint || !p256dh || !auth) {
    throw new Error('Browser push subscription is missing required keys.')
  }
  const cleanUa = (userAgent || '').trim().slice(0, 512)
  return cleanUa
    ? { endpoint, keys: { p256dh, auth }, user_agent: cleanUa }
    : { endpoint, keys: { p256dh, auth } }
}

export function deriveWebPushStatus(caps: WebPushCapabilities): WebPushStatus {
  if (caps.iosInstallRequired) return 'ios_install_required'
  if (!caps.supported) return 'unsupported'
  if (!caps.secureContext) return 'unavailable'
  if (caps.permission === 'denied') return 'blocked'
  if (caps.loading) return 'loading'
  if (!caps.vapidConfigured) return 'unavailable'
  return caps.subscribed ? 'subscribed' : 'unsubscribed'
}

export function webPushStatusLabel(status: WebPushStatus): string {
  switch (status) {
    case 'subscribed':
      return 'Subscribed'
    case 'unsubscribed':
      return 'Not subscribed'
    case 'ios_install_required':
      return 'Add to Home Screen'
    case 'unsupported':
      return 'Not supported'
    case 'blocked':
      return 'Blocked'
    case 'unavailable':
      return 'Unavailable on this origin'
    case 'loading':
      return 'Checking…'
  }
}

export function webPushStatusText(status: WebPushStatus): string {
  switch (status) {
    case 'subscribed':
      return 'Notifications on'
    case 'unsubscribed':
      return 'Off on this device'
    case 'ios_install_required':
      return 'Add to Home Screen'
    case 'blocked':
      return 'Blocked in Settings'
    case 'unavailable':
      return 'Not configured'
    case 'unsupported':
      return 'Not supported'
    case 'loading':
      return 'Checking…'
  }
}

export function webPushGuidance(status: WebPushStatus): string | null {
  switch (status) {
    case 'ios_install_required':
      return IOS_ADD_TO_HOME_SCREEN_GUIDANCE
    case 'blocked':
      return 'Allow notifications for Amaryl in your browser or iOS Settings → Notifications.'
    case 'unavailable':
      return 'Web Push is not configured on this origin.'
    default:
      return null
  }
}
