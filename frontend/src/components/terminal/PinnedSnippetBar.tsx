import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { Pin, Play, ShieldAlert, Terminal } from '@/components/icons'
import { modKeyLabel } from '@/lib/platform'
import { useHostsStore } from '@/stores/hostsStore'
import { selectPinnedSnippets, useSnippetsStore } from '@/stores/snippetsStore'
import type { Snippet } from '@/types/arcssh'
import {
  dispatchSnippetCommand,
  extractTemplateVars,
  SnippetVariablesDialog
} from '@/components/terminal/SnippetsPopover'
import { cn } from '@/lib/utils'

export interface PinnedSnippetBarProps {
  sessionId: string
  shellId: string
  visible?: boolean
}

export const PinnedSnippetBar = React.memo(function PinnedSnippetBar({
  sessionId,
  shellId,
  visible = true
}: PinnedSnippetBarProps) {
  const showSnippetBar = useHostsStore((s) => s.prefs.showSnippetBar)
  const { snippets, loaded, loadSnippets } = useSnippetsStore(
    useShallow((s) => ({
      snippets: s.snippets,
      loaded: s.loaded,
      loadSnippets: s.loadSnippets
    }))
  )

  const [varPrompt, setVarPrompt] = useState<{
    snippet: Snippet; execute: boolean; sessionId: string; shellId: string
  } | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [fadeState, setFadeState] = useState<'none' | 'left' | 'right' | 'both'>('none')

  useEffect(() => {
    if (showSnippetBar && !loaded) {
      void loadSnippets().catch(() => {})
    }
  }, [showSnippetBar, loaded, loadSnippets])

  const pinnedSnippets = useMemo(() => selectPinnedSnippets(snippets), [snippets])

  const handleTrigger = useCallback(
    (snippet: Snippet, execute: boolean) => {
      if (extractTemplateVars(snippet.body).length > 0) {
        setVarPrompt({ snippet, execute, sessionId, shellId })
        return
      }
      dispatchSnippetCommand({
        snippet,
        command: snippet.body,
        execute,
        sessionId,
        shellId
      })
    },
    [sessionId, shellId]
  )

  // 响应片段单条快捷键（如 Alt+1 / Ctrl+Shift+9）；仅当前可见工作区响应，防止多标签串台
  useEffect(() => {
    if (!visible) return
    const withShortcut = snippets.filter((s) => Boolean(s.shortkey?.trim()))
    if (withShortcut.length === 0) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat) return
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return
      }
      const parts: string[] = []
      if (e.ctrlKey || e.metaKey) parts.push('ctrl')
      if (e.altKey) parts.push('alt')
      if (e.shiftKey) parts.push('shift')
      const key = e.key.toLowerCase()
      if (!['control', 'meta', 'alt', 'shift'].includes(key)) {
        parts.push(key)
      }
      const combo = parts.join('+')
      if (!combo) return
      const hit = withShortcut.find(
        (s) => (s.shortkey ?? '').trim().toLowerCase().replace(/cmd|meta/g, 'ctrl') === combo
      )
      if (hit) {
        e.preventDefault()
        handleTrigger(hit, false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [visible, snippets, handleTrigger])

  const syncFadeState = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const maxScroll = el.scrollWidth - el.clientWidth
    if (maxScroll <= 2) {
      setFadeState('none')
      return
    }
    const hasLeft = el.scrollLeft > 2
    const hasRight = el.scrollLeft < maxScroll - 2
    setFadeState(hasLeft && hasRight ? 'both' : hasLeft ? 'left' : hasRight ? 'right' : 'none')
  }, [])

  useEffect(() => {
    if (!showSnippetBar || pinnedSnippets.length === 0) return
    syncFadeState()
    const el = scrollRef.current
    if (!el) return
    const ro = new ResizeObserver(syncFadeState)
    ro.observe(el)
    return () => ro.disconnect()
  }, [showSnippetBar, pinnedSnippets.length, syncFadeState])

  const handleWheelScroll = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      const el = scrollRef.current
      if (!el || el.scrollWidth <= el.clientWidth) return
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        el.scrollLeft += e.deltaY
        syncFadeState()
      }
    },
    [syncFadeState]
  )

  if (!showSnippetBar || pinnedSnippets.length === 0) return null

  const fadeClass =
    fadeState === 'both'
      ? 'arc-tabs-fade-both'
      : fadeState === 'left'
        ? 'arc-tabs-fade-left'
        : fadeState === 'right'
          ? 'arc-tabs-fade-right'
          : ''

  return (
    <>
      <div className="flex h-8 shrink-0 items-center gap-2 border-t border-line-subtle bg-surface-1 px-2.5 select-none">
        <span
          title="置顶快捷命令"
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-subtle-foreground"
        >
          <Pin className="size-3.5" />
        </span>
        <div
          ref={scrollRef}
          onScroll={syncFadeState}
          onWheel={handleWheelScroll}
          className={cn(
            'no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto',
            fadeClass
          )}
        >
          {pinnedSnippets.map((item) => (
            <div
              key={item.id}
              className={cn(
                'inline-flex h-6 shrink-0 items-center overflow-hidden rounded-md text-sm transition-colors duration-150',
                item.dangerous
                  ? 'border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-danger'
                  : 'border border-line-subtle bg-surface-2/80 text-foreground hover:bg-selected'
              )}
            >
              <button
                type="button"
                title={`${item.body}\n点击填入 · ${modKeyLabel()}+点击立即执行`}
                onClick={(e) => handleTrigger(item, e.ctrlKey || e.metaKey)}
                className="inline-flex h-full items-center gap-1.5 px-2 transition-colors duration-150 hover:bg-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40"
              >
                {item.dangerous ? (
                  <ShieldAlert className="size-3.5 shrink-0" />
                ) : (
                  <Terminal className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="max-w-[140px] truncate font-medium">{item.name}</span>
              </button>
              <button
                type="button"
                title={item.dangerous ? '立即执行（需二次确认）' : '立即执行'}
                aria-label={`立即执行 ${item.name}`}
                onClick={() => handleTrigger(item, true)}
                className={cn(
                  'inline-flex h-full items-center border-l border-line-subtle px-1.5 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40',
                  item.dangerous
                    ? 'hover:bg-[var(--status-danger-border)]'
                    : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                )}
              >
                <Play className="size-3" />
              </button>
            </div>
          ))}
        </div>
      </div>

      <SnippetVariablesDialog
        snippet={varPrompt?.snippet ?? null}
        initialExecute={varPrompt?.execute ?? false}
        onClose={() => setVarPrompt(null)}
        onSubmit={(rendered, execute) => {
          if (!varPrompt) return false
          return dispatchSnippetCommand({
            snippet: varPrompt.snippet,
            command: rendered,
            execute,
            sessionId: varPrompt.sessionId,
            shellId: varPrompt.shellId
          })
        }}
      />
    </>
  )
})
