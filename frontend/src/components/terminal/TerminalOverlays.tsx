import React from 'react'
import {
  BookMarked,
  Bot,
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  ClipboardPaste,
  Columns2,
  CopyPlus,
  Download,
  Eraser,
  FileCode2,
  FolderSync,
  PlugZap,
  RotateCcw,
  Rows2,
  Search,
  SquareCheckBig,
  X
} from '@/components/icons'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { shortcutHint } from '@/components/terminal/terminalUtils'

export type PopupMenuEntry =
  | { type: 'separator'; key: string }
  | {
      type?: 'item'
      key: string
      icon: React.ReactNode
      label: string
      shortcut?: string
      disabled?: boolean
      onClick: () => void
    }

export interface ContextMenuActions {
  bindings: Record<string, string>
  hasSelection: boolean
  onCopy: () => void
  onAskAi: () => void
  onPaste: () => void
  onSelectAll: () => void
  onClear: () => void
  onSearch: () => void
  onExportLog: () => void
  onSplitRight: () => void
  onSplitDown: () => void
  onOpenSnippets: () => void
  onSyncSftp: () => void
  onReconnect: () => void
  onDuplicate: () => void
}

export function buildTerminalContextMenuEntries(a: ContextMenuActions): PopupMenuEntry[] {
  return [
    { key: 'copy', icon: <ClipboardCopy className="size-3.5" />, label: '复制', shortcut: shortcutHint(a.bindings['terminal.copy']), disabled: !a.hasSelection, onClick: a.onCopy },
    { key: 'ai', icon: <Bot className="size-3.5" />, label: '问 AI 助手', disabled: !a.hasSelection, onClick: a.onAskAi },
    { key: 'paste', icon: <ClipboardPaste className="size-3.5" />, label: '粘贴', shortcut: shortcutHint(a.bindings['terminal.paste']), onClick: a.onPaste },
    { key: 'selectAll', icon: <SquareCheckBig className="size-3.5" />, label: '全选', onClick: a.onSelectAll },
    { key: 'clear', icon: <Eraser className="size-3.5" />, label: '清屏', shortcut: shortcutHint(a.bindings['terminal.clear']), onClick: a.onClear },
    { key: 'search', icon: <Search className="size-3.5" />, label: '查找', shortcut: shortcutHint(a.bindings['terminal.search']), onClick: a.onSearch },
    { key: 'export', icon: <Download className="size-3.5" />, label: '导出终端日志', shortcut: shortcutHint(a.bindings['terminal.exportLog']), onClick: a.onExportLog },
    { type: 'separator', key: 'sep-1' },
    { key: 'splitH', icon: <Columns2 className="size-3.5" />, label: '向右分屏', shortcut: shortcutHint(a.bindings['pane.splitRight']), onClick: a.onSplitRight },
    { key: 'splitV', icon: <Rows2 className="size-3.5" />, label: '向下分屏', shortcut: shortcutHint(a.bindings['pane.splitDown']), onClick: a.onSplitDown },
    { key: 'snippets', icon: <BookMarked className="size-3.5" />, label: '快捷命令', shortcut: shortcutHint(a.bindings['terminal.snippets']), onClick: a.onOpenSnippets },
    { key: 'syncSftp', icon: <FolderSync className="size-3.5" />, label: 'SFTP 同步当前目录', onClick: a.onSyncSftp },
    { type: 'separator', key: 'sep-2' },
    { key: 'reconnect', icon: <PlugZap className="size-3.5" />, label: '原地重连', onClick: a.onReconnect },
    { key: 'duplicate', icon: <CopyPlus className="size-3.5" />, label: '复制会话', onClick: a.onDuplicate }
  ]
}

export function buildTerminalPathMenuEntries(opts: {
  onLocate: () => void
  onEdit: () => void
  onCopyPath: () => void
}): PopupMenuEntry[] {
  return [
    { key: 'locate', icon: <FolderSync className="size-3.5" />, label: '定位到 SFTP', onClick: opts.onLocate },
    { key: 'edit', icon: <FileCode2 className="size-3.5" />, label: '在线编辑', onClick: opts.onEdit },
    { key: 'copyPath', icon: <ClipboardCopy className="size-3.5" />, label: '复制路径', onClick: opts.onCopyPath }
  ]
}

export function TerminalDisconnectBanner({
  isSessionDisconnected,
  isPrimaryReconnectPane,
  isShellMissingOrExited,
  reconnecting,
  autoReconnectCountdown,
  exitReason,
  exitCode,
  hasReopen,
  onCancelAutoReconnect,
  onReopen,
  onReconnect
}: {
  isSessionDisconnected: boolean
  isPrimaryReconnectPane: boolean
  isShellMissingOrExited: boolean
  reconnecting: boolean
  autoReconnectCountdown: number | null
  exitReason: string
  exitCode: number | null
  hasReopen: boolean
  onCancelAutoReconnect: () => void
  onReopen: () => void
  onReconnect: () => void
}) {
  const { isZh } = useI18n()
  const disconnected = exitCode === 0
    ? (isZh ? '终端已退出' : 'Terminal exited')
    : (isZh ? '会话连接已断开' : 'Disconnected')
  let status = exitReason || disconnected
  if (reconnecting) {
    status = isZh ? '正在重新连接…' : 'Reconnecting…'
  } else if (autoReconnectCountdown !== null) {
    status = isZh ? `${autoReconnectCountdown} 秒后自动重连` : `Reconnecting in ${autoReconnectCountdown}s`
  }
  return (
    <div
      className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-line-subtle bg-[var(--status-warning-bg)] px-2.5 text-sm select-none"
      onMouseDown={(e) => e.stopPropagation()}
    >
      {isSessionDisconnected && !isPrimaryReconnectPane ? (
        <span className="truncate text-warning">{isZh ? '连接已断开，等待主窗格重连' : 'Waiting for the main pane to reconnect'}</span>
      ) : (
        <>
          <span className="min-w-0 truncate font-medium text-warning">
            {status}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {autoReconnectCountdown !== null && (
              <Button size="xs" variant="ghost" onClick={onCancelAutoReconnect}>
                {isZh ? '取消' : 'Cancel'}
              </Button>
            )}
            {isShellMissingOrExited && hasReopen ? (
              <Button size="xs" variant="secondary" onClick={onReopen}>
                <RotateCcw className="size-3.5" />
                <span>{isZh ? '重新打开终端' : 'Reopen terminal'}</span>
              </Button>
            ) : (
              <Button size="xs" disabled={reconnecting} onClick={onReconnect}>
                <PlugZap className="size-3.5" />
                <span>{reconnecting ? (isZh ? '重连中' : 'Reconnecting') : (isZh ? '立即重连 (Enter)' : 'Reconnect now (Enter)')}</span>
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  )
}

export function TerminalSearchOverlay({
  inputRef,
  query,
  caseSensitive,
  wholeWord,
  regex,
  stats,
  onQueryChange,
  onToggleCase,
  onToggleWholeWord,
  onToggleRegex,
  onRunSearch,
  onClose
}: {
  inputRef: React.RefObject<HTMLInputElement | null>
  query: string
  caseSensitive: boolean
  wholeWord: boolean
  regex: boolean
  stats: { index: number; count: number }
  onQueryChange: (q: string) => void
  onToggleCase: () => void
  onToggleWholeWord: () => void
  onToggleRegex: () => void
  onRunSearch: (dir: 'prev' | 'next') => void
  onClose: () => void
}) {
  const countLabel = !query
    ? ''
    : stats.count > 0
      ? `${stats.index >= 0 ? stats.index + 1 : 0} / ${stats.count}`
      : '0 / 0'

  const toggles = [
    { key: 'case', label: 'Aa', title: '区分大小写', pressed: caseSensitive, toggle: onToggleCase },
    { key: 'word', label: 'W', title: '全词匹配', pressed: wholeWord, toggle: onToggleWholeWord },
    { key: 'regex', label: '.*', title: '正则表达式', pressed: regex, toggle: onToggleRegex }
  ]

  return (
    <div
      className="absolute right-3 top-2 z-20 flex items-center gap-1 rounded-lg border border-line bg-surface-3 p-1 shadow-[var(--shadow-popover)]"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <Input
        ref={inputRef}
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        placeholder="查找终端输出..."
        className="h-6 w-44 px-2 text-sm"
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            onRunSearch(e.shiftKey ? 'prev' : 'next')
          } else if (e.key === 'Escape') {
            e.preventDefault()
            onClose()
          }
        }}
      />
      {countLabel && (
        <span
          className={cn(
            'min-w-[44px] px-1 text-center font-mono text-xs tabular-nums',
            stats.count === 0 ? 'text-danger' : 'text-muted-foreground'
          )}
        >
          {countLabel}
        </span>
      )}
      {toggles.map((item) => (
        <Button
          key={item.key}
          variant="ghost"
          size="icon-xs"
          aria-pressed={item.pressed}
          title={item.title}
          className="font-mono text-xs"
          onClick={item.toggle}
        >
          {item.label}
        </Button>
      ))}
      <div className="ml-0.5 flex items-center gap-0.5">
        <Button variant="ghost" size="icon-xs" title="上一个 (Shift+Enter)" onClick={() => onRunSearch('prev')}>
          <ChevronUp className="size-3.5" />
        </Button>
        <Button variant="ghost" size="icon-xs" title="下一个 (Enter)" onClick={() => onRunSearch('next')}>
          <ChevronDown className="size-3.5" />
        </Button>
        <Button variant="ghost" size="icon-xs" title="关闭 (Esc)" onClick={onClose}>
          <X className="size-3" />
        </Button>
      </div>
    </div>
  )
}

export function TerminalSelectionBar({
  x,
  y,
  isPath,
  onCopy,
  onLocatePath,
  onAskAi,
  onSearch
}: {
  x: number
  y: number
  isPath: boolean
  onCopy: () => void
  onLocatePath: () => void
  onAskAi: () => void
  onSearch: () => void
}) {
  const actions = [
    { key: 'copy', icon: <ClipboardCopy className="size-3.5" />, label: '复制', onClick: onCopy },
    ...(isPath
      ? [{ key: 'locate', icon: <FolderSync className="size-3.5" />, label: '左侧定位', onClick: onLocatePath }]
      : []),
    { key: 'ai', icon: <Bot className="size-3.5" />, label: '问 AI', onClick: onAskAi },
    { key: 'search', icon: <Search className="size-3.5" />, label: '搜索', onClick: onSearch }
  ]

  return (
    <div
      className="absolute z-20 inline-flex h-7 items-center gap-0.5 rounded-lg border border-line bg-surface-3 px-1 text-sm text-foreground shadow-[var(--shadow-popover)]"
      style={{ left: `${x}px`, top: `${y}px` }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {actions.map((item) => (
        <Button key={item.key} variant="ghost" size="xs" onClick={item.onClick}>
          {item.icon}
          <span>{item.label}</span>
        </Button>
      ))}
    </div>
  )
}

export function TerminalPopupMenu({
  x,
  y,
  header,
  entries
}: {
  x: number
  y: number
  header?: string
  entries: PopupMenuEntry[]
}) {
  return (
    <div
      role="menu"
      className="fixed z-50 w-52 rounded-lg border border-line bg-surface-3 p-1 text-base text-foreground shadow-[var(--shadow-popover)]"
      style={{ left: `${x}px`, top: `${y}px` }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {header && (
        <div className="mb-1 truncate rounded-md bg-hover px-2 py-1 font-mono text-xs text-muted-foreground">
          {header}
        </div>
      )}
      {entries.map((entry) =>
        entry.type === 'separator' ? (
          <div key={entry.key} className="my-1 h-px bg-line-subtle" />
        ) : (
          <button
            key={entry.key}
            type="button"
            role="menuitem"
            disabled={entry.disabled}
            onClick={entry.onClick}
            className={cn(
              'flex h-7 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-sm transition-colors duration-150',
              entry.disabled ? 'cursor-not-allowed opacity-45' : 'text-foreground hover:bg-hover'
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className="text-muted-foreground">{entry.icon}</span>
              <span className="truncate">{entry.label}</span>
            </span>
            {entry.shortcut && (
              <span className="shrink-0 font-mono text-xs text-subtle-foreground">
                {entry.shortcut}
              </span>
            )}
          </button>
        )
      )}
    </div>
  )
}
