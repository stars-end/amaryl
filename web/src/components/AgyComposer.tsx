import {
  forwardRef,
  memo,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
  type MutableRefObject,
} from 'react'
import { sessionStore } from '../sessions/sessionStore'
import { useMediaQuery } from '../hooks/useMediaQuery'
import { ArrowUp, CornerDownRight, HelpCircle, ImagePlus, Quote, Sparkles, Square, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Textarea } from '@/components/ui/textarea'
import { ComposerContext } from '../sessions/paneMeta'
import { formatContextChipLabel, formatContextPromptHeader } from '../views/homeScopesModel'
import { MicButton, VOICE_SHORTCUT_DISPLAY } from './MicButton'
import { insertTranscript } from '../lib/voiceModel'
import { useAudioCapabilities } from '../lib/audioCapabilities'
import type { AgySessionStatus } from '../views/agySessionStatusModel'

export interface PendingImage {
  id: string
  name: string
  mimeType: string
  data: string
  previewUrl: string
}

export interface QueuedPrompt {
  id: string
  text: string
  images: PendingImage[]
}

export interface CitationItem {
  id: string
  text: string
}

export interface AgyComposerHandle {
  addCitation: (text: string) => void
  prefillDraft: (text: string) => void
  clearAttachmentsAndCitations: () => void
  focus: () => void
}

export interface AgyComposerProps {
  label: string
  targetName?: string
  active?: boolean
  composerKind?: 'agy' | 'opencode'
  showImageAttach?: boolean
  isWorking: boolean
  sending: boolean
  /** Waiting-on-background status from the pane; when set, Enter holds and ⌘↵ sends now. */
  status?: AgySessionStatus
  queued: QueuedPrompt[]
  sentHistoryRef: MutableRefObject<string[]>
  onDispatchPrompt: (text: string, images: PendingImage[], mode: 'auto' | 'steer' | 'queue') => Promise<boolean>
  onSteerQueued: (id: string) => Promise<void>
  onRemoveQueued: (id: string) => void
  onTakeQueuedForEdit: (id: string) => QueuedPrompt | undefined
  onCancel: () => Promise<void>
}

function growTextarea(el: HTMLTextAreaElement | null) {
  if (!el) return
  if (!el.value) {
    el.style.height = ''
    return
  }
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 180)}px`
}

export const AgyComposer = memo(
  forwardRef<AgyComposerHandle, AgyComposerProps>(function AgyComposer(
    {
      label,
      targetName,
      active = true,
      composerKind = 'agy',
      showImageAttach = true,
      isWorking,
      sending,
      status,
      queued,
      sentHistoryRef,
      onDispatchPrompt,
      onSteerQueued,
      onRemoveQueued,
      onTakeQueuedForEdit,
      onCancel,
    },
    ref,
  ) {
    // The draft is session-keyed: it lives in the session store under the target name, so a
    // slot move or swap (which re-keys the pane by session, not slot) never loses it.
    const sessionKey = targetName || label
    const [draft, setDraftState] = useState(() => sessionStore.draft(sessionKey))
    const setDraft = useCallback(
      (next: string | ((cur: string) => string)) => {
        setDraftState((cur) => {
          const value = typeof next === 'function' ? next(cur) : next
          sessionStore.setDraft(sessionKey, value)
          return value
        })
      },
      [sessionKey],
    )
    const [incomingDraft, setIncomingDraft] = useState<{ text: string; label?: string } | null>(null)
    const waitingOnBackground = status?.kind === 'waiting' || status?.kind === 'stalled'
    const [images, setImages] = useState<PendingImage[]>([])
    const [citations, setCitations] = useState<CitationItem[]>([])
    // The composer is one line tall at rest. A full desktop placeholder wraps to a second line
    // there and is clipped inside the textarea, so the phone gets a shorter one.
    const phoneComposer = useMediaQuery('(max-width: 767px)')
    // The shortcut help row only lists dictation when the mic itself is on screen.
    const micShown = useAudioCapabilities().recordingSupported
    const composerCtx = useContext(ComposerContext)
    const contextItems = (targetName && composerCtx?.itemsByTarget[targetName]) || []
    const lastFocusTickRef = useRef(0)
    const claimedAutoIdRef = useRef<string | null>(null)
    const claimedDraftIdRef = useRef<string | null>(null)
    const draftRef = useRef(draft)
    draftRef.current = draft

    const inputRef = useRef<HTMLTextAreaElement>(null)
    const fileRef = useRef<HTMLInputElement>(null)

    // A transcript is text for the founder to review: it lands at the caret (or after the
    // draft) and nothing is sent until Send is pressed.
    const insertVoiceTranscript = useCallback(
      (text: string, caret: number | undefined) => {
        setDraft((cur) => insertTranscript(cur, text, caret === undefined ? 'append' : 'caret', caret))
        if (recallIdxRef.current >= 0) recallIdxRef.current = -1
        requestAnimationFrame(() => {
          growTextarea(inputRef.current)
          inputRef.current?.focus()
          if (caret !== undefined && inputRef.current) {
            const at = Math.min(caret + text.length + 1, inputRef.current.value.length)
            inputRef.current.setSelectionRange(at, at)
          }
        })
      },
      [setDraft],
    )
    const recallIdxRef = useRef<number>(-1)
    const recallDraftRef = useRef<string>('')

    useEffect(() => {
      if (!active || !targetName || !composerCtx) return
      if (composerCtx.focusTick > lastFocusTickRef.current && composerCtx.focusTarget === targetName) {
        lastFocusTickRef.current = composerCtx.focusTick
        const raf = requestAnimationFrame(() => {
          inputRef.current?.focus()
        })
        return () => cancelAnimationFrame(raf)
      }
    }, [active, targetName, composerCtx])

    useEffect(() => {
      if (!active || !targetName || !composerCtx) return
      const pending = composerCtx.pendingAutoSubmitByTarget[targetName]
      if (!pending || claimedAutoIdRef.current === pending.id) return
      claimedAutoIdRef.current = pending.id
      composerCtx.onClaimAutoSubmit(targetName, pending.id)
      const ctxHeader = pending.chips.length > 0 ? formatContextPromptHeader(pending.chips) : ''
      const fullText = [ctxHeader, pending.text].filter(Boolean).join('\n\n')
      if (!fullText) return
      void onDispatchPrompt(fullText, [], 'auto').then((ok) => {
        if (!ok) {
          setDraft((cur) => cur || pending.text)
          if (pending.chips.length > 0) {
            composerCtx.onRestoreItems(targetName, pending.chips)
          }
          requestAnimationFrame(() => {
            growTextarea(inputRef.current)
            inputRef.current?.focus()
          })
        }
      })
    }, [active, targetName, composerCtx, onDispatchPrompt])

    useEffect(() => {
      if (!active || !targetName || !composerCtx) return
      const pending = composerCtx.pendingDraftByTarget[targetName]
      if (!pending || claimedDraftIdRef.current === pending.id) return
      claimedDraftIdRef.current = pending.id
      composerCtx.onClaimDraft(targetName, pending.id)
      const incoming = pending.text.trim()
      if (!incoming) return
      if (draftRef.current.trim()) {
        setIncomingDraft({ text: incoming, label: pending.label })
      } else {
        setDraft(incoming)
        setIncomingDraft(null)
        requestAnimationFrame(() => {
          growTextarea(inputRef.current)
          inputRef.current?.focus()
        })
      }
    }, [active, targetName, composerCtx])

    useImperativeHandle(
      ref,
      () => ({
        addCitation(text: string) {
          setCitations((prev) => [
            ...prev,
            { id: `${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, text },
          ])
          inputRef.current?.focus()
        },
        prefillDraft(text: string) {
          setDraft(text)
          requestAnimationFrame(() => {
            growTextarea(inputRef.current)
            inputRef.current?.focus()
          })
        },
        clearAttachmentsAndCitations() {
          setCitations([])
          recallIdxRef.current = -1
        },
        focus() {
          inputRef.current?.focus()
        },
      }),
      [],
    )

    const attachImageFiles = useCallback(async (files: File[]) => {
      const next: PendingImage[] = []
      for (const file of files.slice(0, 4)) {
        if (!file.type.startsWith('image/')) continue
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result || ''))
          reader.onerror = () => reject(reader.error)
          reader.readAsDataURL(file)
        })
        const comma = dataUrl.indexOf(',')
        if (comma < 0) continue
        next.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name: file.name || `pasted-${next.length + 1}.png`,
          mimeType: file.type,
          data: dataUrl.slice(comma + 1),
          previewUrl: dataUrl,
        })
      }
      if (next.length > 0) {
        setImages((prev) => [...prev, ...next].slice(0, 4))
      }
    }, [])

    const onPickImages = async (e: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files || [])
      e.target.value = ''
      await attachImageFiles(files)
    }

    const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = Array.from(e.clipboardData?.items || [])
      const imgFiles: File[] = []
      for (const item of items) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile()
          if (f) imgFiles.push(f)
        }
      }
      if (imgFiles.length > 0) {
        const pastedText = e.clipboardData?.getData('text/plain') || ''
        if (!pastedText) e.preventDefault()
        void attachImageFiles(imgFiles)
      }
    }

    const composeWithCitations = (raw: string) => {
      const trimmed = raw.trim()
      const ctxHeader = contextItems.length > 0 ? formatContextPromptHeader(contextItems) : ''
      const cited =
        citations.length > 0
          ? citations
              .map((c) =>
                c.text
                  .split('\n')
                  .map((line) => `> ${line}`)
                  .join('\n'),
              )
              .join('\n\n')
          : ''
      return [ctxHeader, cited, trimmed].filter(Boolean).join('\n\n')
    }

    const submit = async (mode: 'auto' | 'steer' | 'queue' = 'auto') => {
      const fullText = composeWithCitations(draft)
      if (!fullText && images.length === 0) return
      const prevDraft = draft
      const prevImages = images
      const prevCitations = citations
      const prevContextItems = [...contextItems]
      setDraft('')
      setImages([])
      setCitations([])
      if (targetName && prevContextItems.length > 0) {
        composerCtx?.onConsumeItems(
          targetName,
          prevContextItems.map((it) => it.key),
        )
      }
      recallIdxRef.current = -1
      if (inputRef.current) inputRef.current.style.height = ''
      const ok = await onDispatchPrompt(fullText, prevImages, mode)
      if (!ok) {
        setDraft(prevDraft)
        setImages(prevImages)
        setCitations(prevCitations)
        if (targetName && prevContextItems.length > 0) {
          composerCtx?.onRestoreItems(targetName, prevContextItems)
        }
        requestAnimationFrame(() => growTextarea(inputRef.current))
      }
    }

    const handleEditQueued = (id: string) => {
      const item = onTakeQueuedForEdit(id)
      if (!item) return
      setDraft((cur) => (cur.trim() ? `${item.text}\n${cur}` : item.text))
      if (item.images.length) setImages((prev) => [...item.images, ...prev].slice(0, 4))
      requestAnimationFrame(() => {
        growTextarea(inputRef.current)
        inputRef.current?.focus()
      })
    }

    const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.nativeEvent.isComposing) return
      const mod = e.metaKey || e.ctrlKey
      if (e.key === 'Enter' && mod && e.shiftKey && queued.length > 0 && !draft.trim()) {
        e.preventDefault()
        void onSteerQueued(queued[0].id)
        return
      }
      if (e.key === 'Enter' && mod && !e.shiftKey) {
        e.preventDefault()
        void submit(isWorking ? 'steer' : 'auto')
        return
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        void submit('auto')
        return
      }
      const el = e.currentTarget
      const hist = sentHistoryRef.current
      if (
        e.key === 'ArrowUp' &&
        !e.shiftKey &&
        !mod &&
        hist.length > 0 &&
        el.selectionStart === 0 &&
        el.selectionEnd === 0
      ) {
        if (!draft.trim() || recallIdxRef.current >= 0) {
          e.preventDefault()
          if (recallIdxRef.current < 0) {
            recallDraftRef.current = draft
            recallIdxRef.current = hist.length - 1
          } else if (recallIdxRef.current > 0) {
            recallIdxRef.current -= 1
          }
          const nextVal = hist[recallIdxRef.current] ?? ''
          setDraft(nextVal)
          requestAnimationFrame(() => growTextarea(inputRef.current))
        }
        return
      }
      if (
        e.key === 'ArrowDown' &&
        !e.shiftKey &&
        !mod &&
        recallIdxRef.current >= 0 &&
        el.selectionStart === el.value.length
      ) {
        e.preventDefault()
        if (recallIdxRef.current < hist.length - 1) {
          recallIdxRef.current += 1
          setDraft(hist[recallIdxRef.current] ?? '')
        } else {
          recallIdxRef.current = -1
          setDraft(recallDraftRef.current)
        }
        requestAnimationFrame(() => growTextarea(inputRef.current))
      }
    }

    const hasContent = Boolean(draft.trim() || images.length > 0 || citations.length > 0 || contextItems.length > 0)

    return (
      <div
        className="agy-composer shrink-0 border-t border-border bg-card px-3 pt-2 pb-[calc(env(safe-area-inset-bottom,0px)+8px)]"
        data-voice={composerKind}
      >
        {queued.length > 0 && (
          <div
            className="mb-2 space-y-1 rounded-md border border-border bg-muted px-2.5 py-1.5 text-xs"
            role="region"
            aria-label="Queued follow-ups"
          >
            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span>Queued ({queued.length}) · not sent yet, delivers when the turn finishes</span>
              <span className="font-mono text-[10px]">⌘⇧↵ steer oldest</span>
            </div>
            {queued.map((q) => (
              <div key={q.id} className="flex items-center gap-1.5">
                <CornerDownRight size={11} className="shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1 truncate text-foreground">
                  {q.text || `[${q.images.length} image]`}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-5 px-1.5 text-[11px]"
                  onClick={() => void onSteerQueued(q.id)}
                  title="Send right now (steer)"
                >
                  Steer
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-5 px-1.5 text-[11px]"
                  onClick={() => handleEditQueued(q.id)}
                  title="Pull back into composer"
                >
                  Edit
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-5"
                  aria-label="Remove queued prompt"
                  onClick={() => onRemoveQueued(q.id)}
                >
                  <X size={11} />
                </Button>
              </div>
            ))}
          </div>
        )}

        {incomingDraft && (
          <div
            className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--color-accent-border)] bg-[var(--accent-bg)] px-2.5 py-1.5 text-xs"
            role="status"
            data-testid="composer-incoming-draft"
          >
            <span className="min-w-0 flex-1 text-foreground">
              {incomingDraft.label || 'Continuation draft ready'} — you have unsent text in this composer.
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="h-6 px-2 text-[11px]"
                onClick={() => {
                  const nextText = incomingDraft.text
                  setDraft(nextText)
                  setIncomingDraft(null)
                  requestAnimationFrame(() => {
                    growTextarea(inputRef.current)
                    inputRef.current?.focus()
                  })
                }}
              >
                Replace draft
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="h-6 px-2 text-[11px]"
                onClick={() => {
                  const nextText = `${draftRef.current.trimEnd()}\n\n${incomingDraft.text}`
                  setDraft(nextText)
                  setIncomingDraft(null)
                  requestAnimationFrame(() => {
                    growTextarea(inputRef.current)
                    inputRef.current?.focus()
                  })
                }}
              >
                Append
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-[11px]"
                onClick={() => setIncomingDraft(null)}
              >
                Discard
              </Button>
            </div>
          </div>
        )}

        <div className="flex flex-col gap-1 rounded-lg border border-input bg-background p-1.5 focus-within:border-ring focus-within:ring-1 focus-within:ring-ring">
          {contextItems.length > 0 && targetName && (
            <div className="space-y-1 px-1.5 pt-0.5">
              <div className="text-[10px] font-semibold tracking-wide text-[var(--color-accent-ink)] uppercase">
                From Home · ready to ask
              </div>
              <div className="flex flex-wrap gap-1.5" role="list" aria-label="Attached conversation context">
                {contextItems.map((item) => (
                  <Badge
                    key={item.key}
                    role="listitem"
                    variant="accent"
                    className="agy-context-chip max-w-full gap-1 pr-1"
                    data-kind={item.kind}
                  >
                    <Sparkles size={10} className="shrink-0" aria-hidden />
                    <span className="max-w-52 truncate">{formatContextChipLabel(item)}</span>
                    <button
                      type="button"
                      className="inline-flex size-4 cursor-pointer items-center justify-center rounded-sm hover:bg-accent"
                      aria-label={`Remove ${item.title} context`}
                      onClick={() => composerCtx?.onRemoveItem(targetName, item.key)}
                    >
                      <X size={11} />
                    </button>
                  </Badge>
                ))}
              </div>
            </div>
          )}

          {citations.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-1.5 pt-0.5">
              {citations.map((c) => (
                <Badge key={c.id} variant="secondary" className="max-w-full gap-1 pr-1">
                  <Quote size={10} className="shrink-0" aria-hidden />
                  <span className="max-w-60 truncate">
                    {c.text.slice(0, 72)}
                    {c.text.length > 72 ? '…' : ''}
                  </span>
                  <button
                    type="button"
                    className="inline-flex size-4 cursor-pointer items-center justify-center rounded-sm hover:bg-accent"
                    aria-label="Remove citation"
                    onClick={() => setCitations((prev) => prev.filter((x) => x.id !== c.id))}
                  >
                    <X size={11} />
                  </button>
                </Badge>
              ))}
            </div>
          )}

          {images.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-1.5 pt-0.5">
              {images.map((img) => (
                <Badge key={img.id} variant="secondary" className="gap-1.5 py-0.5 pr-1 pl-1">
                  <img src={img.previewUrl} alt={img.name} className="size-4 rounded-sm object-cover" />
                  <span className="max-w-28 truncate">{img.name.slice(0, 18)}</span>
                  <button
                    type="button"
                    className="inline-flex size-4 cursor-pointer items-center justify-center rounded-sm hover:bg-accent"
                    aria-label={`Remove ${img.name}`}
                    onClick={() => setImages((prev) => prev.filter((x) => x.id !== img.id))}
                  >
                    <X size={12} />
                  </button>
                </Badge>
              ))}
            </div>
          )}

          <Textarea
            ref={inputRef}
            data-composer={composerKind}
            className="agy-composer__input min-h-[34px] max-h-[180px] resize-none border-0 bg-transparent px-3 py-2 text-[length:var(--transcript-font-size)] leading-snug text-foreground shadow-none focus:outline-none focus-visible:outline-none focus-visible:ring-0"
            rows={1}
            placeholder={
              phoneComposer
                ? waitingOnBackground
                  ? 'Hold a message…'
                  : isWorking
                    ? 'Queue follow-up…'
                    : `Message ${label}…`
                : waitingOnBackground
                  ? status?.kind === 'stalled'
                    ? `Hold a message for ${label} (⌘↵ sends now and may interrupt the running background task)…`
                    : `Hold a message until the background task finishes (⌘↵ sends now and may interrupt the running background task)…`
                  : isWorking
                    ? `Queue follow-up for ${label} (⌘↵ to steer now)…`
                    : `Message ${label}… (↑ recalls history)`
            }
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value)
              if (recallIdxRef.current >= 0) recallIdxRef.current = -1
              growTextarea(e.currentTarget)
            }}
            onKeyDown={onKeyDown}
            onPaste={showImageAttach ? onPaste : undefined}
          />

          <div className="flex items-center justify-between gap-2 px-1.5 pb-0.5">
            <div className="flex items-center gap-1">
              {showImageAttach && (
                <>
                  <input
                    ref={fileRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    multiple
                    hidden
                    onChange={(e) => void onPickImages(e)}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-7 max-sm:size-9"
                    title="Attach a screenshot or image"
                    aria-label="Attach image"
                    onClick={() => fileRef.current?.click()}
                  >
                    <ImagePlus size={15} strokeWidth={1.75} />
                  </Button>
                </>
              )}
              <MicButton inputRef={inputRef} onTranscript={insertVoiceTranscript} />
              <Popover>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-7 text-muted-foreground max-sm:size-9"
                    aria-label="Composer shortcuts"
                    title="Composer shortcuts"
                  >
                    <HelpCircle size={13} />
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-60 space-y-1.5 p-2.5 text-xs">
                  <div className="font-medium text-foreground">Composer shortcuts</div>
                  <div className="flex justify-between text-muted-foreground">
                    <span>Send / Queue</span>
                    <kbd className="font-mono">Enter</kbd>
                  </div>
                  <div className="flex justify-between text-muted-foreground">
                    <span>Newline</span>
                    <kbd className="font-mono">Shift+Enter</kbd>
                  </div>
                  <div className="flex justify-between text-muted-foreground">
                    <span>Steer active turn</span>
                    <kbd className="font-mono">⌘↵</kbd>
                  </div>
                  <div className="flex justify-between text-muted-foreground">
                    <span>Recall prompt</span>
                    <kbd className="font-mono">↑ / ↓</kbd>
                  </div>
                  {micShown && (
                    <div className="flex justify-between text-muted-foreground">
                      <span>Dictate (hold to talk)</span>
                      <kbd className="font-mono">{VOICE_SHORTCUT_DISPLAY}</kbd>
                    </div>
                  )}
                  {showImageAttach && (
                    <div className="flex justify-between text-muted-foreground">
                      <span>Attach screenshot</span>
                      <kbd className="font-mono">Paste / ⌘V</kbd>
                    </div>
                  )}
                </PopoverContent>
              </Popover>
            </div>

            <span className="flex items-center gap-1.5">
              {isWorking && (
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  className="agy-stop"
                  title={
                    waitingOnBackground
                      ? 'Cancel the background task and discard the held message'
                      : 'Cancel the current turn'
                  }
                  onClick={() => void onCancel()}
                >
                  <Square size={9} fill="currentColor" aria-hidden />
                  <span>{waitingOnBackground ? 'Stop task' : 'Stop'}</span>
                </Button>
              )}
              {waitingOnBackground && hasContent && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="agy-send-now"
                  disabled={sending}
                  onClick={() => void submit('steer')}
                  title="Send now (⌘↵): may interrupt the running background task"
                >
                  Send now ⌘↵
                </Button>
              )}
              {isWorking && !waitingOnBackground && hasContent && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={sending}
                  onClick={() => void submit('steer')}
                  title="Send immediately to steer the active turn (⌘↵)"
                >
                  Steer ⌘↵
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                disabled={sending || !hasContent}
                onClick={() => void submit('auto')}
                title={
                  waitingOnBackground
                    ? 'Hold this message until the background task finishes (Enter); ⌘↵ sends now and may interrupt the running background task'
                    : isWorking
                      ? 'Queue follow-up for when this turn completes (Enter)'
                      : 'Send (Enter)'
                }
              >
                <span>{waitingOnBackground ? 'Hold' : isWorking ? 'Queue' : 'Send'}</span>
                <ArrowUp size={12} strokeWidth={2} aria-hidden />
              </Button>
            </span>
          </div>
        </div>
      </div>
    )
  }),
)
