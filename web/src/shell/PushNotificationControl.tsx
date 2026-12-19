import { useState } from 'react'
import { Bell, BellOff, BellRing, Send, Volume2, VolumeX } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import type { WebPushHandle } from '../hooks/useWebPush'

export interface PushAlertCardProps {
  webPush: WebPushHandle
  notificationsEnabled?: boolean
  chimeEnabled?: boolean
  onToggleNotifications?: () => void
  onToggleChime?: () => void
  compact?: boolean
}

export function PushAlertCard({
  webPush,
  notificationsEnabled,
  chimeEnabled,
  onToggleNotifications,
  onToggleChime,
  compact = false,
}: PushAlertCardProps) {
  const { status, statusText, guidance, subscribed, busy, testing, testFeedback } = webPush

  const icon =
    status === 'subscribed' ? (
      <BellRing size={13} className="shrink-0 text-[var(--color-live)]" aria-hidden />
    ) : status === 'blocked' || status === 'unavailable' || status === 'unsupported' ? (
      <BellOff size={13} className="shrink-0 text-muted-foreground" aria-hidden />
    ) : (
      <Bell size={13} className="shrink-0 text-muted-foreground" aria-hidden />
    )

  // Unsubscribed is a quiet default, not an alarm: muted text next to the Enable button.
  const isQuietOff = status === 'unsubscribed'
  const badgeVariant = status === 'subscribed' ? 'live' : status === 'ios_install_required' ? 'attn' : 'outline'

  return (
    <div
      className={cn(
        'flex flex-col gap-2 rounded-lg border border-border bg-card p-3 text-xs text-card-foreground',
        compact && 'border-0 bg-transparent p-3',
      )}
      data-status={status}
      data-compact={compact ? 'true' : undefined}
      data-testid="push-alert-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {icon}
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-xs font-medium text-foreground">Push alerts</span>
            {isQuietOff ? (
              <span
                className="w-fit text-[11px] text-muted-foreground"
                data-quiet="true"
                data-testid="push-status-quiet"
              >
                {statusText}
              </span>
            ) : (
              <Badge variant={badgeVariant} className="w-fit text-[10px]">
                {statusText}
              </Badge>
            )}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {status === 'unsubscribed' && (
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={busy}
              onClick={() => void webPush.enable()}
            >
              {busy ? 'Enabling…' : 'Enable'}
            </Button>
          )}
          {subscribed && (
            <>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={testing || busy}
                onClick={() => void webPush.sendTest()}
              >
                <Send size={11} aria-hidden />
                <span>{testing ? 'Sending…' : 'Send test alert'}</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || testing}
                onClick={() => void webPush.disable()}
              >
                {busy ? 'Updating…' : 'Disable'}
              </Button>
            </>
          )}
        </div>
      </div>

      {guidance && (
        <p className="m-0 text-[11px] leading-4 text-muted-foreground" role={status === 'blocked' ? 'alert' : 'note'}>
          {guidance}
        </p>
      )}

      {testFeedback && (
        <p
          className={cn(
            'm-0 rounded-sm border px-2 py-1 text-[11px] leading-4',
            testFeedback.ok
              ? 'border-[var(--color-live)]/30 bg-[var(--live-bg)] text-[var(--color-live)]'
              : 'border-[var(--risk-border)] bg-[var(--risk-bg)] text-destructive',
          )}
          data-ok={testFeedback.ok ? 'true' : 'false'}
          role="status"
        >
          {testFeedback.text}
        </p>
      )}

      {(onToggleNotifications || onToggleChime) && (
        <div className="flex flex-col gap-1.5 border-t border-border pt-2">
          {onToggleNotifications && typeof Notification !== 'undefined' && (
            <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-muted-foreground hover:text-foreground">
              <span className="inline-flex items-center gap-1.5">
                {notificationsEnabled ? <Bell size={12} aria-hidden /> : <BellOff size={12} aria-hidden />}
                <span>{notificationsEnabled ? 'In-tab alerts on' : 'In-tab alerts off'}</span>
              </span>
              <Switch
                checked={Boolean(notificationsEnabled)}
                onCheckedChange={() => onToggleNotifications()}
                aria-label={notificationsEnabled ? 'Disable in-tab alerts' : 'Enable in-tab alerts'}
              />
            </label>
          )}
          {onToggleChime && (
            <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-muted-foreground hover:text-foreground">
              <span className="inline-flex items-center gap-1.5">
                {chimeEnabled ? <Volume2 size={12} aria-hidden /> : <VolumeX size={12} aria-hidden />}
                <span>{chimeEnabled ? 'Chime on' : 'Chime muted'}</span>
              </span>
              <Switch
                checked={Boolean(chimeEnabled)}
                onCheckedChange={() => onToggleChime()}
                aria-label={chimeEnabled ? 'Mute chime' : 'Enable chime'}
              />
            </label>
          )}
        </div>
      )}
    </div>
  )
}

export interface PushNotificationBellProps {
  webPush: WebPushHandle
  variant?: 'topbar' | 'phone'
  className?: string
  notificationsEnabled?: boolean
  chimeEnabled?: boolean
  onToggleNotifications?: () => void
  onToggleChime?: () => void
}

export function PushNotificationBell({
  webPush,
  variant = 'topbar',
  className = '',
  notificationsEnabled,
  chimeEnabled,
  onToggleNotifications,
  onToggleChime,
}: PushNotificationBellProps) {
  const [open, setOpen] = useState(false)
  const iconSize = variant === 'phone' ? 17 : 13
  const { status, statusText } = webPush

  // Muted-bell rule: blocked/unavailable/unsupported states stay muted with NO red dot.
  const dotTone =
    status === 'subscribed'
      ? 'bg-[var(--color-live)]'
      : status === 'ios_install_required'
        ? 'bg-[var(--color-attn)]'
        : null

  const icon =
    status === 'subscribed' ? (
      <BellRing size={iconSize} strokeWidth={1.85} aria-hidden />
    ) : status === 'blocked' || status === 'unavailable' || status === 'unsupported' ? (
      <BellOff size={iconSize} strokeWidth={1.85} aria-hidden />
    ) : (
      <Bell size={iconSize} strokeWidth={1.85} aria-hidden />
    )

  return (
    <div className={cn('relative inline-flex shrink-0 items-center', className)}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant={variant === 'phone' ? 'ghost' : 'outline'}
            size="icon"
            className={cn(
              'relative shrink-0 p-0',
              variant === 'phone'
                ? 'size-9 max-sm:size-9 border-transparent bg-transparent text-foreground active:bg-accent'
                : 'size-7 max-sm:size-7 border-border bg-card text-muted-foreground hover:border-input hover:bg-accent hover:text-foreground',
              status === 'subscribed' && 'text-foreground',
            )}
            data-status={status}
            data-testid="push-bell-btn"
            aria-label={`Push notifications (${statusText})`}
            title={`Push notifications · ${statusText}`}
          >
            {icon}
            {dotTone && (
              <span
                className={cn(
                  'pointer-events-none absolute size-1.5 rounded-full',
                  variant === 'phone' ? 'top-1.5 right-1.5' : 'top-1 right-1',
                  dotTone,
                )}
                data-status={status}
                aria-hidden
              />
            )}
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          sideOffset={6}
          role="dialog"
          aria-label="Push notifications"
          data-testid="push-popover"
          className="w-[min(320px,calc(100vw-24px))] p-0"
        >
          <PushAlertCard
            webPush={webPush}
            compact
            notificationsEnabled={notificationsEnabled}
            chimeEnabled={chimeEnabled}
            onToggleNotifications={onToggleNotifications}
            onToggleChime={onToggleChime}
          />
        </PopoverContent>
      </Popover>
    </div>
  )
}
