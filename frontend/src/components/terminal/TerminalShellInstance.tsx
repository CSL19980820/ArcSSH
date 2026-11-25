import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, RotateCcw, X } from 'lucide-react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import '@xterm/xterm/css/xterm.css'
import { useHostsStore } from '@/stores/hostsStore'
import { registerTerminalWriter, unregisterTerminalWriter } from '@/stores/sessionsStore'
import type { ShellInfo } from '@/types/arcssh'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

export interface TerminalShellHandle {
  clearTerminal: () => void
  toggleSearch: () => void
  focusTerminal: () => void
}

interface TerminalShellProps {
  shell: ShellInfo
  active: boolean
  layoutTick: number
  onReopen: () => void
}

const utf8Encoder = new TextEncoder()

export const TerminalShellInstance = forwardRef<TerminalShellHandle, TerminalShellProps>(
  function TerminalShellInstance({ shell, active, layoutTick, onReopen }, ref) {
    const fontSize = useHostsStore((s) => s.prefs.fontSize)
    const fontFamily = useHostsStore((s) => s.prefs.fontFamily)
    const scrollback = useHostsStore((s) => s.prefs.scrollback)

    const containerRef = useRef<HTMLDivElement | null>(null)
    const termRef = useRef<Terminal | null>(null)
    const fitRef = useRef<FitAddon | null>(null)
    const searchRef = useRef<SearchAddon | null>(null)
    const wsRef = useRef<WebSocket | null>(null)
    const activeRef = useRef(active)
    activeRef.current = active

    const [searchOpen, setSearchOpen] = useState(false)
    const [searchQuery, setSearchQuery] = useState('')
    const [exited, setExited] = useState(false)
    const [exitReason, setExitReason] = useState('')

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
      focusTerminal: () => termRef.current?.focus()
    }))

    useEffect(() => {
      const el = containerRef.current
      if (!el) return

      let disposed = false
      let rafId = 0
      let webglAddon: WebglAddon | null = null

      const term = new Terminal({
        cursorBlink: true,
        cursorStyle: 'block',
        scrollback: scrollback || 5000,
        fontSize: fontSize || 14,
        fontFamily: fontFamily || "'Cascadia Mono', Consolas, monospace",
        allowProposedApi: true,
        theme: {
          background: '#0b0c0e',
          foreground: '#e6edf3',
          cursor: '#3fb950',
          cursorAccent: '#0b0c0e',
          selectionBackground: 'rgba(63, 185, 80, 0.28)',
          black: '#1f2328',
          red: '#f85149',
          green: '#3fb950',
          yellow: '#d29922',
          blue: '#58a6ff',
          magenta: '#bc8cff',
          cyan: '#39c5cf',
          white: '#d0d7de',
          brightBlack: '#6e7681',
          brightRed: '#ff7b72',
          brightGreen: '#56d364',
          brightYellow: '#e3b341',
          brightBlue: '#79c0ff',
          brightMagenta: '#d2a8ff',
          brightCyan: '#56d4dd',
          brightWhite: '#ffffff'
        }
      })

      const fitAddon = new FitAddon()
      const searchAddon = new SearchAddon()
      term.loadAddon(fitAddon)
      term.loadAddon(searchAddon)
      term.loadAddon(new WebLinksAddon())
      term.open(el)

      try {
        const addon = new WebglAddon()
        addon.onContextLoss(() => {
          addon.dispose()
          if (webglAddon === addon) webglAddon = null
        })
        term.loadAddon(addon)
        webglAddon = addon
      } catch {
        webglAddon = null
      }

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
            if (t) sendInput(t)
          })
          return false
        }
        return true
      })

      term.onData((data) => sendInput(data))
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
        triggerRafFit()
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
        webglAddon?.dispose()
        webglAddon = null
        term.dispose()
        termRef.current = null
        fitRef.current = null
        searchRef.current = null
      }
    }, [shell.shellId, shell.wsUrl])

    useEffect(() => {
      if (active) {
        const id = requestAnimationFrame(() => {
          scheduleFit()
          termRef.current?.focus()
        })
        return () => cancelAnimationFrame(id)
      }
    }, [active, layoutTick])

    useEffect(() => {
      const term = termRef.current
      if (!term) return
      term.options.fontSize = fontSize || 14
      term.options.fontFamily = fontFamily || "'Cascadia Mono', Consolas, monospace"
      term.options.scrollback = scrollback || 5000
      scheduleFit()
    }, [fontSize, fontFamily, scrollback])

    return (
      <div
        className="relative h-full w-full bg-[#0b0c0e]"
        onContextMenu={(e) => {
          e.preventDefault()
          void navigator.clipboard
            .readText()
            .then((text) => {
              if (text) sendInput(text)
            })
            .catch(() => {})
        }}
      >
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
          <div className="absolute left-1/2 top-2 z-10 flex -translate-x-1/2 items-center gap-3 rounded-md border bg-popover/95 px-3 py-1.5 text-xs text-amber-400 shadow-md">
            <span>{exitReason}</span>
            <Button size="xs" onClick={onReopen}>
              <RotateCcw className="size-3" />
              <span>重新打开终端</span>
            </Button>
          </div>
        )}

        <div ref={containerRef} className="arc-xterm-host" />
      </div>
    )
  }
)
