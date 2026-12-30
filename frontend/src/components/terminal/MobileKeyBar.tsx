import React, { useCallback, useEffect, useSyncExternalStore } from 'react'
import { ClipboardPaste, KeyboardOff } from '@/components/icons'
import { toast } from 'sonner'
import {
  isAndroidApp,
  isDesktopShell,
  triggerHapticTick,
  useIsMobileViewport
} from '@/lib/platform'
import { focusTerminal, sendInputToTerminal } from '@/lib/terminalRegistry'
import { useSessionsStore } from '@/stores/sessionsStore'
import { cn } from '@/lib/utils'

export const TERMINAL_PASTE_EVENT = 'arcssh:terminal-paste'

interface StickyModState {
  ctrl: boolean
  alt: boolean
}

const DEFAULT_MOD_STATE: StickyModState = { ctrl: false, alt: false }
const stickyModsByShell = new Map<string, StickyModState>()
const stickyListeners = new Map<string, Set<() => void>>()

function notifySticky(shellId: string): void {
  const set = stickyListeners.get(shellId)
  if (!set) return
  for (const fn of set) fn()
}

function getStickySnapshot(shellId: string): StickyModState {
  if (!shellId) return DEFAULT_MOD_STATE
  return stickyModsByShell.get(shellId) ?? DEFAULT_MOD_STATE
}

function setStickyState(shellId: string, next: StickyModState): void {
  if (!shellId) return
  const prev = stickyModsByShell.get(shellId)
  if (prev && prev.ctrl === next.ctrl && prev.alt === next.alt) return
  if (!next.ctrl && !next.alt) {
    stickyModsByShell.delete(shellId)
  } else {
    stickyModsByShell.set(shellId, next)
  }
  notifySticky(shellId)
}

function subscribeSticky(shellId: string, listener: () => void): () => void {
  if (!shellId) return () => {}
  let set = stickyListeners.get(shellId)
  if (!set) {
    set = new Set()
    stickyListeners.set(shellId, set)
  }
  set.add(listener)
  return () => {
    const cur = stickyListeners.get(shellId)
    if (!cur) return
    cur.delete(listener)
    if (cur.size === 0) stickyListeners.delete(shellId)
  }
}

export function clearStickyModifiers(shellId: string): void {
  if (!shellId || !stickyModsByShell.has(shellId)) return
  stickyModsByShell.delete(shellId)
  notifySticky(shellId)
}

function toCtrlChar(ch: string): string | null {
  if (ch.length !== 1) return null
  const code = ch.charCodeAt(0)
  if (code >= 97 && code <= 122) return String.fromCharCode(code - 96)
  if (code >= 65 && code <= 90) return String.fromCharCode(code - 64)
  if (ch === '@') return '\x00'
  if (ch === '[') return '\x1b'
  if (ch === '\\') return '\x1c'
  if (ch === ']') return '\x1d'
  if (ch === '^') return '\x1e'
  if (ch === '_') return '\x1f'
  if (ch === '?') return '\x7f'
  return null
}

export function consumeStickyModifiers(shellId: string, data: string): string {
  if (!shellId || !data) return data
  const mod = stickyModsByShell.get(shellId)
  if (!mod || (!mod.ctrl && !mod.alt)) return data

  let transformed = data
  if (mod.ctrl && data.length === 1) {
    const ctrlChar = toCtrlChar(data)
    if (ctrlChar !== null) {
      transformed = ctrlChar
    }
  }
  if (mod.alt && !transformed.startsWith('\x1b')) {
    transformed = `\x1b${transformed}`
  }

  setStickyState(shellId, DEFAULT_MOD_STATE)
  return transformed
}

interface QuickComboKey {
  label: string
  seq: string
  title?: string
}

const COMBO_KEYS: readonly QuickComboKey[] = [
  { label: 'Ctrl+C', seq: '\x03', title: '中断当前命令 (SIGINT)' },
  { label: 'Ctrl+D', seq: '\x04', title: '退出 / EOF' },
  { label: 'Ctrl+Z', seq: '\x1a', title: '挂起前台任务' },
  { label: 'Ctrl+L', seq: '\x0c', title: '清屏' },
  { label: 'Ctrl+R', seq: '\x12', title: '远端历史反搜' },
  { label: 'Home', seq: '\x1b[H', title: '行首' },
  { label: 'End', seq: '\x1b[F', title: '行尾' },
  { label: 'PgUp', seq: '\x1b[5~', title: '向上翻页' },
  { label: 'PgDn', seq: '\x1b[6~', title: '向下翻页' }
]

const ARROW_KEYS: ReadonlyArray<{
  label: string
  baseSeq: string
  ctrlSeq: string
  altSeq: string
  title: string
}> = [
  { label: '←', baseSeq: '\x1b[D', ctrlSeq: '\x1b[1;5D', altSeq: '\x1b[1;3D', title: '左方向键' },
  { label: '↓', baseSeq: '\x1b[B', ctrlSeq: '\x1b[1;5B', altSeq: '\x1b[1;3B', title: '下方向键' },
  { label: '↑', baseSeq: '\x1b[A', ctrlSeq: '\x1b[1;5A', altSeq: '\x1b[1;3A', title: '上方向键' },
  { label: '→', baseSeq: '\x1b[C', ctrlSeq: '\x1b[1;5C', altSeq: '\x1b[1;3C', title: '右方向键' }
]

const SYMBOL_KEYS: readonly string[] = ['|', '/', '~', '-']

function isPureTouchOnlyDevice(): boolean {
  if (typeof window === 'undefined') return false
  if (isAndroidApp()) return true
  if (isDesktopShell()) return false
  if (window.innerWidth >= 1024) return false
  try {
    return window.matchMedia('(pointer: coarse) and (hover: none)').matches
  } catch {
    return false
  }
}

export function useShouldShowMobileKeyBar(): boolean {
  const isMobileViewport = useIsMobileViewport()
  const isCompactWidth = useIsMobileViewport(1024)
  if (isAndroidApp()) return true
  if (isDesktopShell()) return false
  if (!isCompactWidth) return false
  return isMobileViewport || isPureTouchOnlyDevice()
}

export interface MobileKeyBarProps {
  sessionId: string
  shellId: string
  visible?: boolean
}

export const MobileKeyBar = React.memo(function MobileKeyBar({
  sessionId,
  shellId,
  visible = true
}: MobileKeyBarProps) {
  const mobileEligible = useShouldShowMobileKeyBar()
  const shouldShow = visible && Boolean(shellId) && mobileEligible

  const subscribe = useCallback(
    (cb: () => void) => subscribeSticky(shellId, cb),
    [shellId]
  )
  const getSnapshot = useCallback(() => getStickySnapshot(shellId), [shellId])
  const mods = useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_MOD_STATE)

  useEffect(() => {
    return () => {
      clearStickyModifiers(shellId)
    }
  }, [shellId])

  const sendSequence = useCallback(
    (seq: string) => {
      if (!shellId || !seq) return
      if (!sendInputToTerminal(shellId, seq)) {
        toast.warning('当前终端未就绪', { id: 'mobile-terminal-not-ready' })
        return
      }
      triggerHapticTick()
      const state = useSessionsStore.getState()
      if (state.broadcast.enabled && state.broadcast.inputMode === 'realtime') {
        state.sendBroadcastInput(seq, shellId)
      }
      focusTerminal(shellId)
    },
    [shellId]
  )

  const handleToggleCtrl = useCallback(() => {
    triggerHapticTick()
    const cur = getStickySnapshot(shellId)
    setStickyState(shellId, { ...cur, ctrl: !cur.ctrl })
    focusTerminal(shellId)
  }, [shellId])

  const handleToggleAlt = useCallback(() => {
    triggerHapticTick()
    const cur = getStickySnapshot(shellId)
    setStickyState(shellId, { ...cur, alt: !cur.alt })
    focusTerminal(shellId)
  }, [shellId])

  const handleArrow = useCallback(
    (item: (typeof ARROW_KEYS)[number]) => {
      const cur = getStickySnapshot(shellId)
      let seq = item.baseSeq
      if (cur.ctrl) seq = item.ctrlSeq
      else if (cur.alt) seq = item.altSeq
      if (cur.ctrl || cur.alt) {
        setStickyState(shellId, DEFAULT_MOD_STATE)
      }
      sendSequence(seq)
    },
    [sendSequence, shellId]
  )

  const handleSymbolOrChar = useCallback(
    (ch: string) => {
      const effective = consumeStickyModifiers(shellId, ch)
      sendSequence(effective)
    },
    [sendSequence, shellId]
  )

  const handlePaste = useCallback(() => {
    triggerHapticTick()
    window.dispatchEvent(
      new CustomEvent(TERMINAL_PASTE_EVENT, {
        detail: { sessionId, shellId }
      })
    )
  }, [sessionId, shellId])

  const handleDismissKeyboard = useCallback(() => {
    triggerHapticTick()
    clearStickyModifiers(shellId)
    const active = document.activeElement
    if (active instanceof HTMLElement) {
      active.blur()
    }
  }, [shellId])

  if (!shouldShow) return null

  const preventFocusLoss = (e: React.SyntheticEvent) => {
    e.preventDefault()
  }

  return (
    <div
      data-mobile-keybar="true"
      className="shrink-0 select-none border-t border-line-subtle bg-surface-1 px-2 pt-1.5 pb-[calc(6px+var(--safe-area-bottom,0px))]"
    >
      {/* 第一行：高频功能键与粘滞 Ctrl / Alt（40px 舒适触控高度） */}
      <div className="no-scrollbar flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-1.5">
        <KeyButton
          label="Esc"
          title="Escape"
          onPrevent={preventFocusLoss}
          onPress={() => handleSymbolOrChar('\x1b')}
        />
        <KeyButton
          label="Tab"
          title="Tab 补全"
          onPrevent={preventFocusLoss}
          onPress={() => handleSymbolOrChar('\t')}
        />
        <KeyButton
          label="Ctrl"
          title="粘滞 Ctrl（点击后再敲字母）"
          active={mods.ctrl}
          onPrevent={preventFocusLoss}
          onPress={handleToggleCtrl}
        />
        <KeyButton
          label="Alt"
          title="粘滞 Alt / Meta"
          active={mods.alt}
          onPrevent={preventFocusLoss}
          onPress={handleToggleAlt}
        />

        <span className="w-1 shrink-0" aria-hidden="true" />

        {ARROW_KEYS.map((arrow) => (
          <KeyButton
            key={arrow.label}
            label={arrow.label}
            title={arrow.title}
            mono
            onPrevent={preventFocusLoss}
            onPress={() => handleArrow(arrow)}
          />
        ))}

        <span className="w-1 shrink-0" aria-hidden="true" />

        {SYMBOL_KEYS.map((sym) => (
          <KeyButton
            key={sym}
            label={sym}
            mono
            onPrevent={preventFocusLoss}
            onPress={() => handleSymbolOrChar(sym)}
          />
        ))}

        <span className="w-1 shrink-0" aria-hidden="true" />

        <button
          type="button"
          tabIndex={-1}
          title="粘贴到终端"
          onMouseDown={preventFocusLoss}
          onClick={handlePaste}
          className="inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-md bg-hover px-3 text-base font-medium text-foreground transition-colors active:scale-95 active:bg-pressed"
        >
          <ClipboardPaste className="size-4 text-muted-foreground" />
          <span>粘贴</span>
        </button>

        <button
          type="button"
          tabIndex={-1}
          title="收起软键盘"
          onClick={handleDismissKeyboard}
          className="inline-flex h-10 min-w-10 shrink-0 items-center justify-center rounded-md bg-hover px-2.5 text-muted-foreground transition-colors active:scale-95 active:bg-pressed active:text-foreground"
        >
          <KeyboardOff className="size-4" />
        </button>
      </div>

      {/* 第二行：常用组合一键直发（36px 舒适触控高度） */}
      <div className="no-scrollbar flex flex-nowrap items-center gap-1.5 overflow-x-auto">
        {COMBO_KEYS.map((item) => (
          <button
            key={item.label}
            type="button"
            tabIndex={-1}
            title={item.title}
            onMouseDown={preventFocusLoss}
            onClick={() => {
              clearStickyModifiers(shellId)
              sendSequence(item.seq)
            }}
            className="inline-flex h-9 shrink-0 items-center justify-center rounded-md bg-surface-2 px-3 font-mono text-sm text-muted-foreground transition-colors active:scale-95 active:bg-pressed active:text-foreground"
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  )
})

function KeyButton({
  label,
  title,
  active = false,
  mono = false,
  onPrevent,
  onPress
}: {
  label: string
  title?: string
  active?: boolean
  mono?: boolean
  onPrevent: (e: React.SyntheticEvent) => void
  onPress: () => void
}) {
  return (
    <button
      type="button"
      tabIndex={-1}
      title={title}
      aria-pressed={active || undefined}
      onMouseDown={onPrevent}
      onClick={onPress}
      className={cn(
        'inline-flex h-10 min-w-10 shrink-0 items-center justify-center rounded-md px-2.5 text-base font-medium transition-colors active:scale-95',
        mono && 'font-mono',
        active
          ? 'bg-brand text-brand-foreground'
          : 'bg-hover text-foreground active:bg-pressed'
      )}
    >
      {label}
    </button>
  )
}
