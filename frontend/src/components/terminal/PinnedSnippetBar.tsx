import React, { useCallback, useEffect, useMemo, useState } from 'react'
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
}

export const PinnedSnippetBar = React.memo(function PinnedSnippetBar({
  sessionId,
  shellId
}: PinnedSnippetBarProps) {
  const showSnippetBar = useHostsStore((s) => s.prefs.showSnippetBar)
  const { snippets, loaded, loadSnippets } = useSnippetsStore(
    useShallow((s) => ({
      snippets: s.snippets,
      loaded: s.loaded,
      loadSnippets: s.loadSnippets
    }))
  )

  const [varPrompt, setVarPrompt] = useState<{ snippet: Snippet; execute: boolean } | null>(null)

  useEffect(() => {
    if (showSnippetBar && !loaded) {
      void loadSnippets().catch(() => {})
    }
  }, [showSnippetBar, loaded, loadSnippets])

  const pinnedSnippets = useMemo(() => selectPinnedSnippets(snippets), [snippets])

  const handleTrigger = useCallback(
    (snippet: Snippet, execute: boolean) => {
      if (extractTemplateVars(snippet.body).length > 0) {
        setVarPrompt({ snippet, execute })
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

  if (!showSnippetBar || pinnedSnippets.length === 0) return null

  return (
    <>
      <div className="no-scrollbar flex h-8 shrink-0 items-center gap-2 overflow-x-auto border-t border-line-subtle bg-surface-1 px-2.5 select-none">
        <span
          title="置顶快捷命令"
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-subtle-foreground"
        >
          <Pin className="size-3.5" />
        </span>
        <div className="flex min-w-0 items-center gap-1.5">
          {pinnedSnippets.map((item) => (
            <div
              key={item.id}
              className={cn(
                'inline-flex h-6 shrink-0 items-center overflow-hidden rounded-md text-sm transition-colors duration-150',
                item.dangerous
                  ? 'bg-[var(--status-danger-bg)] text-danger'
                  : 'bg-hover text-foreground hover:bg-selected'
              )}
            >
              <button
                type="button"
                title={`${item.body}\n点击填入 · ${modKeyLabel()}+点击立即执行`}
                onClick={(e) => handleTrigger(item, e.ctrlKey || e.metaKey)}
                className="inline-flex h-full items-center gap-1.5 px-2 transition-colors duration-150 hover:bg-hover"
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
                onClick={() => handleTrigger(item, true)}
                className={cn(
                  'inline-flex h-full items-center border-l border-line-subtle px-1.5 transition-colors duration-150',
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
          if (!varPrompt) return
          dispatchSnippetCommand({
            snippet: varPrompt.snippet,
            command: rendered,
            execute,
            sessionId,
            shellId
          })
        }}
      />
    </>
  )
})
