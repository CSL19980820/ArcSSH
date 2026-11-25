import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, FileUp, PlugZap, RotateCcw, X } from 'lucide-react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import '@xterm/xterm/css/xterm.css'
import {
  ARCSSH_REMOTE_DRAG_MIME,
  quoteShellPath,
  type RemoteDragPayload
} from '@/lib/remoteDrag'
import { resolveEffectiveTerminalTheme } from '@/lib/themes'
import { useHostsStore } from '@/stores/hostsStore'
import {
  registerTerminalWriter,
  unregisterTerminalWriter,
  useSessionsStore
} from '@/stores/sessionsStore'
import type { ShellInfo } from '@/types/arcssh'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

export interface TerminalShellHandle {
  clearTerminal: () => void
  toggleSearch: () => void
  focusTerminal: () => void
  sendText: (text: string) => void
}

interface TerminalShellProps {
  shell: ShellInfo
  active: boolean
  layoutTick: number
  onReopen: () => void
  onReconnectHost?: () => void
  onUserInput?: (data: string) => void
}

const utf8Encoder = new TextEncoder()

export const TerminalShellInstance = forwardRef<TerminalShellHandle, TerminalShellProps>(
  function TerminalShellInstance(
    { shell, active, layoutTick, onReopen, onReconnectHost, onUserInput },
    ref
  ) {
    const themeId = useHostsStore((s) => s.prefs.theme)
    const accentColor = useHostsStore((s) => s.prefs.accentColor)
    const fontSize = useHostsStore((s) => s.prefs.fontSize)
    const fontFamily = useHostsStore((s) => s.prefs.fontFamily)
    const lineHeight = useHostsStore((s) => s.prefs.terminalLineHeight)
    const cursorStyle = useHostsStore((s) => s.prefs.terminalCursorStyle)
    const scrollback = useHostsStore((s) => s.prefs.scrollback)

    const containerRef = useRef<HTMLDivElement | null>(null)
    const termRef = useRef<Terminal | null>(null)
    const fitRef = useRef<FitAddon | null>(null)
    const searchRef = useRef<SearchAddon | null>(null)
    const wsRef = useRef<WebSocket | null>(null)
    const webglRef = useRef<WebglAddon | null>(null)
    const lastSizeRef = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 })
    const activeRef = useRef(active)
    activeRef.current = active
    const onUserInputRef = useRef(onUserInput)
    onUserInputRef.current = onUserInput

    const [searchOpen, setSearchOpen] = useState(false)
    const [searchQuery, setSearchQuery] = useState('')
    const [exited, setExited] = useState(false)
    const [exitReason, setExitReason] = useState('')
    const [dropHint, setDropHint] = useState(false)

    const sendInput = (text: string) => {
      const sock = wsRef.current
      if (!sock || sock.readyState !== WebSocket.OPEN) return
      const payload = utf8Encoder.encode(text)
      const frame = new Uint8Array(payload.length + 1)
      frame[0] = 0x00
      frame.set(payload, 1)
      sock.send(frame.buffer)
    }

    const sendResize = (cols: number, rows: number) => {
      const sock = wsRef.current
      if (!sock || sock.readyState !== WebSocket.OPEN || cols <= 0 || rows <= 0) return
      if (lastSizeRef.current.cols === cols && lastSizeRef.current.rows === rows) return
      lastSizeRef.current = { cols, rows }
      sock.send(JSON.stringify({ type: 'resize', cols, rows }))
    }

    const scheduleFit = () => {
      const el = containerRef.current
      const fit = fitRef.current
      const term = termRef.current
      if (!activeRef.current || !el || !fit || !term) return
      if (el.clientWidth === 0 || el.clientHeight === 0) return
      fit.fit()
      sendResize(term.cols, term.rows)
    }

    useImperativeHandle(ref, () => ({
      clearTerminal: () => termRef.current?.clear(),
      toggleSearch: () => setSearchOpen((v) => !v),
      focusTerminal: () => termRef.current?.focus(),
      sendText: (text: string) => sendInput(text)
    }))

    useEffect(() => {
      const el = containerRef.current
      if (!el) return

      let disposed = false
      let rafId = 0
      const { terminal: initialTheme } = resolveEffectiveTerminalTheme({
        theme: themeId,
        accentColor
      })

      const term = new Terminal({
        cursorBlink: true,
        cursorStyle: cursorStyle || 'block',
        lineHeight: lineHeight || 1.25,
        scrollback: scrollback || 3000,
        fontSize: fontSize || 14,
        fontFamily: fontFamily || "'Cascadia Mono', 'JetBrains Mono', Consolas, monospace",
        allowProposedApi: true,
        theme: initialTheme
      })

      const fitAddon = new FitAddon()
      const searchAddon = new SearchAddon()
      term.loadAddon(fitAddon)
      term.loadAddon(searchAddon)
      term.loadAddon(new WebLinksAddon())
      term.open(el)

      termRef.current = term
      fitRef.current = fitAddon
      searchRef.current = searchAddon

      term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
        if (ev.type !== 'keydown') return true
        if (ev.ctrlKey && ev.key.toLowerCase() === 'f') {
          ev.preventDefault()
          setSearchOpen((v) => !v)
          return false
        }
        if (ev.ctrlKey && ev.shiftKey && ev.key.toLowerCase() === 'c') {
          const sel = term.getSelection()
          if (sel) void navigator.clipboard.writeText(sel)
          return false
        }
        if (ev.ctrlKey && ev.shiftKey && ev.key.toLowerCase() === 'v') {
          void navigator.clipboard.readText().then((t) => {
            if (t) {
              sendInput(t)
              onUserInputRef.current?.(t)
            }
          })
          return false
        }
        return true
      })

      term.onData((data) => {
        sendInput(data)
        onUserInputRef.current?.(data)
      })
      term.onResize(({ cols, rows }) => sendResize(cols, rows))
      registerTerminalWriter(shell.shellId, sendInput)

      const triggerRafFit = () => {
        if (rafId) cancelAnimationFrame(rafId)
        rafId = requestAnimationFrame(() => {
          rafId = 0
          if (!disposed) scheduleFit()
        })
      }

      const observer = new ResizeObserver(triggerRafFit)
      observer.observe(el)

      const sock = new WebSocket(shell.wsUrl)
      sock.binaryType = 'arraybuffer'
      wsRef.current = sock

      sock.onopen = () => {
        lastSizeRef.current = { cols: 0, rows: 0 }
        triggerRafFit()
        const queued = useSessionsStore.getState().consumePendingShellCommand(shell.shellId)
        if (queued) sendInput(queued)
      }

      sock.onmessage = (ev) => {
        if (disposed) return
        if (ev.data instanceof ArrayBuffer) {
          const view = new Uint8Array(ev.data)
          if (view.length > 1 && view[0] === 0x00) {
            term.write(view.subarray(1))
          }
          return
        }
        if (typeof ev.data === 'string') {
          try {
            const ctrl = JSON.parse(ev.data) as { type: string; code?: number; reason?: string }
            if (ctrl.type === 'exit') {
              setExited(true)
              const reason = ctrl.reason || `退出码 ${ctrl.code ?? 0}`
              setExitReason(reason)
              term.writeln(`\r\n\x1b[33m[终端已关闭: ${reason}]\x1b[0m`)
            }
          } catch {
            // Ignore non-JSON control text
          }
        }
      }

      sock.onclose = () => {
        if (!disposed) {
          setExited(true)
          setExitReason((prev) => prev || '连接已断开')
        }
      }

      triggerRafFit()

      return () => {
        disposed = true
        if (rafId) cancelAnimationFrame(rafId)
        unregisterTerminalWriter(shell.shellId)
        observer.disconnect()
        sock.onclose = null
        sock.close()
        wsRef.current = null
        webglRef.current?.dispose()
        webglRef.current = null
        term.dispose()
        termRef.current = null
        fitRef.current = null
        searchRef.current = null
      }
    }, [shell.shellId, shell.wsUrl])

    // Attach WebGL renderer only while this terminal tab is visible to keep GPU/RAM footprint lean.
    useEffect(() => {
      const term = termRef.current
      if (!term) return

      if (!active) {
        webglRef.current?.dispose()
        webglRef.current = null
        return
      }

      if (!webglRef.current) {
        try {
          const addon = new WebglAddon()
          addon.onContextLoss(() => {
            addon.dispose()
            if (webglRef.current === addon) webglRef.current = null
          })
          term.loadAddon(addon)
          webglRef.current = addon
        } catch {
          webglRef.current = null
        }
      }

      const id = requestAnimationFrame(() => {
        scheduleFit()
        termRef.current?.focus()
      })
      return () => cancelAnimationFrame(id)
    }, [active, layoutTick])

    useEffect(() => {
      const term = termRef.current
      if (!term) return
      const { terminal: effectiveTheme } = resolveEffectiveTerminalTheme({
        theme: themeId,
        accentColor
      })
      term.options.theme = effectiveTheme
      term.options.fontSize = fontSize || 14
      term.options.fontFamily =
        fontFamily || "'Cascadia Mono', 'JetBrains Mono', Consolas, monospace"
      term.options.lineHeight = lineHeight || 1.25
      term.options.cursorStyle = cursorStyle || 'block'
      term.options.scrollback = scrollback || 3000
      scheduleFit()
    }, [themeId, accentColor, fontSize, fontFamily, lineHeight, cursorStyle, scrollback])

    const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
      if (!e.dataTransfer?.types.includes(ARCSSH_REMOTE_DRAG_MIME)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      if (!dropHint) setDropHint(true)
    }

    const handleDragLeave = () => {
      if (dropHint) setDropHint(false)
    }

    const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
      if (!e.dataTransfer?.types.includes(ARCSSH_REMOTE_DRAG_MIME)) return
      e.preventDefault()
      setDropHint(false)
      let remotePath = ''
      const rawJson = e.dataTransfer.getData(ARCSSH_REMOTE_DRAG_MIME)
      if (rawJson) {
        try {
          remotePath = (JSON.parse(rawJson) as RemoteDragPayload).path || ''
        } catch {
          remotePath = ''
        }
      }
      if (!remotePath) {
        remotePath = e.dataTransfer.getData('text/plain') || ''
      }
      if (!remotePath) return
      const snippet = `${quoteShellPath(remotePath)} `
      sendInput(snippet)
      onUserInputRef.current?.(snippet)
      termRef.current?.focus()
    }

    return (
      <div
        className={cn(
          'relative h-full w-full bg-terminal transition-shadow',
          dropHint && 'ring-2 ring-inset ring-primary/80'
        )}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onContextMenu={(e) => {
          e.preventDefault()
          void navigator.clipboard
            .readText()
            .then((text) => {
              if (text) {
                sendInput(text)
                onUserInputRef.current?.(text)
              }
            })
            .catch(() => {})
        }}
      >
        {dropHint && (
          <div className="pointer-events-none absolute right-3 top-2 z-20 inline-flex items-center gap-1.5 rounded-md border border-primary/50 bg-popover/95 px-2.5 py-1 text-xs font-medium text-primary shadow">
            <FileUp className="size-3.5" />
            <span>释放以插入远端路径</span>
          </div>
        )}

        {searchOpen && (
          <div className="absolute right-3.5 top-2 z-10 flex items-center gap-1 rounded-md border bg-popover p-1 shadow-md">
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="查找终端输出..."
              autoFocus
              className="h-6 w-48 text-xs"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && searchQuery) searchRef.current?.findNext(searchQuery)
                if (e.key === 'Escape') setSearchOpen(false)
              }}
            />
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={() => searchQuery && searchRef.current?.findPrevious(searchQuery)}
            >
              <ChevronUp className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={() => searchQuery && searchRef.current?.findNext(searchQuery)}
            >
              <ChevronDown className="size-3.5" />
            </Button>
            <Button variant="ghost" size="icon-xs" onClick={() => setSearchOpen(false)}>
              <X className="size-3.5" />
            </Button>
          </div>
        )}

        {exited && (
          <div className="absolute left-1/2 top-2 z-10 flex -translate-x-1/2 items-center gap-2.5 rounded-md border bg-popover/95 px-3 py-1.5 text-xs text-amber-600 dark:text-amber-300 shadow-md">
            <span>{exitReason}</span>
            <Button size="xs" variant="secondary" onClick={onReopen}>
              <RotateCcw className="size-3" />
              <span>重新打开终端</span>
            </Button>
            {onReconnectHost && (
              <Button size="xs" onClick={onReconnectHost}>
                <PlugZap className="size-3" />
                <span>重连主机</span>
              </Button>
            )}
          </div>
        )}

        <div ref={containerRef} className="arc-xterm-host" />
      </div>
    )
  }
)
