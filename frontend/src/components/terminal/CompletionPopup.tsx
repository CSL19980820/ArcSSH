import React, { useEffect, useRef } from 'react'
import { Code2, Folder, History, Terminal, Zap } from '@/components/icons'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import type { CommandCompletionItem } from '@/types/arcssh'

export interface CompletionPopupProps {
  visible: boolean
  items: CommandCompletionItem[]
  selectedIndex: number
  position: { x: number; y: number; flipUp?: boolean }
  onSelectIndex: (index: number) => void
  onCommitItem: (item: CommandCompletionItem) => void
  onDismiss: () => void
}

function getKindMeta(kind: string, isZh: boolean): {
  label: string
  badgeClass: string
  Icon: React.ComponentType<{ className?: string }>
} {
  const norm = kind.toLowerCase()
  if (norm === 'history') {
    return {
      label: isZh ? '历史' : 'History',
      badgeClass: 'bg-brand/15 text-brand',
      Icon: History
    }
  }
  if (norm === 'snippet') {
    return {
      label: isZh ? '片段' : 'Snippet',
      badgeClass: 'bg-warning/15 text-warning',
      Icon: Code2
    }
  }
  if (norm === 'path' || norm === 'dir' || norm === 'file') {
    return {
      label: isZh ? '路径' : 'Path',
      badgeClass: 'bg-emerald-500/15 text-emerald-500',
      Icon: Folder
    }
  }
  if (norm === 'flag' || norm === 'subcommand' || norm === 'arg') {
    return {
      label: isZh ? '参数' : 'Arg',
      badgeClass: 'bg-sky-500/15 text-sky-500',
      Icon: Zap
    }
  }
  return {
    label: isZh ? '命令' : 'CLI',
    badgeClass: 'bg-surface-3 text-muted-foreground',
    Icon: Terminal
  }
}

export const CompletionPopup: React.FC<CompletionPopupProps> = ({
  visible,
  items,
  selectedIndex,
  position,
  onSelectIndex,
  onCommitItem,
  onDismiss
}) => {
  const { isZh } = useI18n()
  const listRef = useRef<HTMLDivElement | null>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])

  useEffect(() => {
    if (selectedIndex >= 0) {
      itemRefs.current[selectedIndex]?.scrollIntoView({ block: 'nearest' })
    }
  }, [selectedIndex])

  if (!visible || items.length === 0) return null

  return (
    <div
      role="listbox"
      aria-label={isZh ? '命令智能补全' : 'Command completions'}
      onMouseDown={(e) => {
        // 阻止抢走 xterm textarea 焦点
        e.preventDefault()
      }}
      style={{
        left: `${Math.max(8, position.x)}px`,
        top: `${Math.max(8, position.y)}px`,
        transform: position.flipUp ? 'translateY(-100%)' : undefined
      }}
      className="pointer-events-auto absolute z-30 w-[min(420px,calc(100%-16px))] overflow-hidden rounded-lg border border-line-default bg-surface-2/98 shadow-lg backdrop-blur-md"
    >
      <div
        ref={listRef}
        className="max-h-56 overflow-y-auto py-1"
      >
        {items.map((item, idx) => {
          const isSelected = idx === selectedIndex
          const meta = getKindMeta(item.kind || '', isZh)
          const Icon = meta.Icon
          return (
            <button
              key={`${item.kind}:${item.insertText || item.label}:${idx}`}
              ref={(el) => {
                itemRefs.current[idx] = el
              }}
              type="button"
              role="option"
              aria-selected={isSelected}
              onMouseEnter={() => onSelectIndex(idx)}
              onClick={() => onCommitItem(item)}
              className={cn(
                'flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors',
                isSelected ? 'bg-selected text-foreground' : 'text-foreground/90 hover:bg-hover'
              )}
            >
              <Icon className="size-3.5 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono text-[12px] font-medium">
                  {item.label || item.insertText}
                </div>
                {(item.detail || item.description) && (
                  <div className="truncate text-[10px] text-muted-foreground">
                    {item.detail || item.description}
                  </div>
                )}
              </div>
              <span
                className={cn(
                  'shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium',
                  meta.badgeClass
                )}
              >
                {meta.label}
              </span>
            </button>
          )
        })}
      </div>

      <div className="flex items-center justify-between border-t border-line-subtle bg-surface-1/80 px-2.5 py-1 text-[10px] text-muted-foreground">
        <span>
          {isZh ? '↑↓ 选择 · Tab / 点击填入' : '↑↓ Select · Tab / Click to insert'}
        </span>
        <button
          type="button"
          onClick={onDismiss}
          className="rounded px-1 py-0.5 hover:bg-hover hover:text-foreground"
        >
          Esc
        </button>
      </div>
    </div>
  )
}

export default CompletionPopup
