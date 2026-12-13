import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  Download,
  ExternalLink,
  GitCompareArrows,
  Lock,
  Maximize2,
  Minimize2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Undo2,
  WrapText,
  X
} from '@/components/icons'
import { backendApi, isWailsRuntime } from '@/api/backend'
import { copyTextCrossPlatform, isMacOS, modKeyLabel } from '@/lib/platform'
import { focusTerminal } from '@/lib/terminalRegistry'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { type EditorTabItem, useUiStore } from '@/stores/uiStore'
import type { EditorTabSize } from '@/types/arcssh'
import {
  buildUnsavedLineDiff,
  CodeMirrorDocument,
  type CodeMirrorDocumentHandle,
  type CodeMirrorDocumentStatus,
  detectLanguageSpec,
  type DiffLineItem,
  type DocumentDiffSnapshot,
  type FileEncoding,
  formatEditorFileSize,
  isLikelyPreviewableTextFile,
  type LanguageSpec,
  LineDiffViewer,
  type LineEnding,
  normalizeFileEncoding
} from '@/components/sftp/CodeMirrorDocument'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { AppModal, ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

export {
  CodeMirrorDocument,
  detectLanguageSpec,
  formatEditorFileSize,
  isLikelyPreviewableTextFile,
  normalizeFileEncoding
}
export type {
  CodeMirrorDocumentHandle,
  CodeMirrorDocumentStatus,
  DocumentDiffSnapshot,
  FileEncoding,
  LanguageSpec,
  LineEnding
}

export const FOCUS_EDITOR_EVENT = 'arcssh:focus-editor'
const EMPTY_EDITOR_TABS: EditorTabItem[] = []

function triggerBrowserFileDownload(sessionId: string, remotePath: string, fileName: string) {
  const url = `/api/sftp/download?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(remotePath)}`
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
}

export interface InlineFileEditorPaneProps {
  sessionId: string
  shellId?: string
  maximized?: boolean
  headerPrefix?: React.ReactNode
}

const DEFAULT_DOC_STATUS: CodeMirrorDocumentStatus = {
  loading: true,
  saving: false,
  dirty: false,
  encoding: 'utf-8',
  lineEnding: 'LF',
  fileSize: 0,
  langLabel: '纯文本',
  readOnly: false,
  readOnlyReason: '',
  binaryGuard: false,
  loadError: '',
  editorReady: false,
  cursorLine: 1,
  cursorCol: 1,
  isLargeFile: false,
  canUndo: false,
  canRedo: false
}

interface UnsavedDiffModalState {
  fileName: string
  remotePath: string
  snapshot: DocumentDiffSnapshot
}

export const InlineFileEditorPane = memo(function InlineFileEditorPane({
  sessionId,
  shellId,
  maximized = false,
  headerPrefix
}: InlineFileEditorPaneProps) {
  const editorState = useUiStore((s) => s.editorBySession[sessionId])
  const editorWordWrap = useHostsStore((s) => s.prefs.editorWordWrap)
  const editorTabSize = useHostsStore((s) => s.prefs.editorTabSize)
  const editorFontSize = useHostsStore((s) => s.prefs.editorFontSize)
  const defaultDownloadDir = useHostsStore((s) => s.prefs.defaultDownloadDir)

  const tabs = editorState?.tabs ?? EMPTY_EDITOR_TABS
  const activePath = editorState?.activePath ?? null
  const activeTab = useMemo(
    () => tabs.find((t) => t.remotePath === activePath) ?? tabs[0] ?? null,
    [tabs, activePath]
  )

  const docRefs = useRef<Map<string, CodeMirrorDocumentHandle>>(new Map())
  const [statusByPath, setStatusByPath] = useState<Record<string, CodeMirrorDocumentStatus>>({})
  const [confirmCloseTab, setConfirmCloseTab] = useState<EditorTabItem | null>(null)
  const [closingBusy, setClosingBusy] = useState(false)
  const [confirmRevertOpen, setConfirmRevertOpen] = useState(false)
  const [diffModal, setDiffModal] = useState<UnsavedDiffModalState | null>(null)
  const [diffOnlyChanges, setDiffOnlyChanges] = useState(true)

  const modLabel = modKeyLabel()
  const mac = isMacOS()
  const saveKey = mac ? `${modLabel}S` : `${modLabel}+S`
  const findKey = mac ? `${modLabel}F` : `${modLabel}+F`
  const undoKey = mac ? `${modLabel}Z` : `${modLabel}+Z`
  const redoKey = mac ? `⇧${modLabel}Z` : `${modLabel}+Y`

  useEffect(() => {
    const onFocusEditor = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string }>).detail
      if (detail?.sessionId && detail.sessionId !== sessionId) return
      const targetPath = useUiStore.getState().editorBySession[sessionId]?.activePath
      if (targetPath) requestAnimationFrame(() => docRefs.current.get(targetPath)?.focus())
    }
    window.addEventListener(FOCUS_EDITOR_EVENT, onFocusEditor)
    return () => window.removeEventListener(FOCUS_EDITOR_EVENT, onFocusEditor)
  }, [sessionId])

  useEffect(() => {
    if (!maximized) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const activeEl = document.activeElement
      if (activeEl && activeEl.closest('.cm-search')) return
      if (confirmCloseTab || document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      e.preventDefault()
      e.stopPropagation()
      useUiStore.getState().setEditorMaximized(sessionId, false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [maximized, sessionId, confirmCloseTab])

  const handleDocStatus = useCallback(
    (remotePath: string, status: CodeMirrorDocumentStatus) => {
      setStatusByPath((prev) => {
        const cur = prev[remotePath]
        if (
          cur &&
          cur.loading === status.loading &&
          cur.saving === status.saving &&
          cur.dirty === status.dirty &&
          cur.encoding === status.encoding &&
          cur.lineEnding === status.lineEnding &&
          cur.fileSize === status.fileSize &&
          cur.langLabel === status.langLabel &&
          cur.readOnly === status.readOnly &&
          cur.readOnlyReason === status.readOnlyReason &&
          cur.binaryGuard === status.binaryGuard &&
          cur.loadError === status.loadError &&
          cur.editorReady === status.editorReady &&
          cur.cursorLine === status.cursorLine &&
          cur.cursorCol === status.cursorCol &&
          cur.isLargeFile === status.isLargeFile &&
          cur.canUndo === status.canUndo &&
          cur.canRedo === status.canRedo
        ) {
          return prev
        }
        return { ...prev, [remotePath]: status }
      })
      useUiStore.getState().setEditorTabMeta(sessionId, remotePath, {
        dirty: status.dirty,
        readOnly: status.readOnly
      })
    },
    [sessionId]
  )

  const finishCloseTab = useCallback(
    (tabItem: EditorTabItem) => {
      setConfirmCloseTab(null)
      docRefs.current.delete(tabItem.remotePath)
      setStatusByPath((prev) => {
        if (!(tabItem.remotePath in prev)) return prev
        const next = { ...prev }
        delete next[tabItem.remotePath]
        return next
      })
      const remainingBefore = useUiStore.getState().editorBySession[sessionId]?.tabs.length ?? 0
      useUiStore.getState().closeEditorTab(sessionId, tabItem.remotePath)
      if (remainingBefore <= 1 && shellId) {
        requestAnimationFrame(() => focusTerminal(shellId))
      }
    },
    [sessionId, shellId]
  )

  const requestCloseTab = useCallback(
    (tabItem: EditorTabItem) => {
      const handle = docRefs.current.get(tabItem.remotePath)
      if (handle?.isDirty() ?? tabItem.dirty) {
        useUiStore.getState().setActiveEditorTab(sessionId, tabItem.remotePath)
        setConfirmCloseTab(tabItem)
        return
      }
      finishCloseTab(tabItem)
    },
    [sessionId, finishCloseTab]
  )

  const handleSaveAndCloseTab = async () => {
    if (!confirmCloseTab) return
    const handle = docRefs.current.get(confirmCloseTab.remotePath)
    if (!handle) {
      finishCloseTab(confirmCloseTab)
      return
    }
    setClosingBusy(true)
    const ok = await handle.save()
    setClosingBusy(false)
    if (ok) finishCloseTab(confirmCloseTab)
    else setConfirmCloseTab(null)
  }

  const effectiveFontSize =
    typeof editorFontSize === 'number' && editorFontSize >= 11 && editorFontSize <= 20
      ? editorFontSize
      : 13

  const handleStepFontSize = (delta: number) => {
    const next = Math.max(11, Math.min(20, effectiveFontSize + delta))
    if (next === effectiveFontSize) return
    void useHostsStore.getState().updatePrefs({ editorFontSize: next })
    toast.info(`字号：${next}px`)
  }

  const handleDownloadActiveFile = async () => {
    if (!activeTab) return
    if (!isWailsRuntime()) {
      triggerBrowserFileDownload(sessionId, activeTab.remotePath, activeTab.fileName)
      toast.success(`已开始下载 ${activeTab.fileName}`)
      return
    }
    try {
      if (!defaultDownloadDir.trim()) {
        const saved = await backendApi.sftpDownloadDialog(sessionId, activeTab.remotePath)
        if (saved) toast.success(`已开始下载 ${activeTab.fileName}`)
      } else {
        await backendApi.sftpDownloadPaths(sessionId, [activeTab.remotePath], '')
        toast.success(`已开始下载 ${activeTab.fileName}`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const computedUnsavedDiff = useMemo(() => {
    if (!diffModal) return null
    return buildUnsavedLineDiff(diffModal.snapshot.savedText, diffModal.snapshot.currentText)
  }, [diffModal])

  const filteredDiffLines = useMemo(() => {
    if (!computedUnsavedDiff) return []
    const all = computedUnsavedDiff.lines
    if (!diffOnlyChanges) return all
    const keep = new Uint8Array(all.length)
    for (let i = 0; i < all.length; i += 1) {
      if (all[i].type !== 'same') {
        for (let k = Math.max(0, i - 2); k <= Math.min(all.length - 1, i + 2); k += 1) keep[k] = 1
      }
    }
    const result: DiffLineItem[] = []
    let skipped = 0
    for (let i = 0; i < all.length; i += 1) {
      if (keep[i]) {
        if (skipped > 0) {
          result.push({ type: 'gap', hiddenCount: skipped })
          skipped = 0
        }
        result.push(all[i])
      } else {
        skipped += 1
      }
    }
    if (skipped > 0) result.push({ type: 'gap', hiddenCount: skipped })
    return result
  }, [computedUnsavedDiff, diffOnlyChanges])

  if (!activeTab) return null

  const activeStatus = statusByPath[activeTab.remotePath] ?? DEFAULT_DOC_STATUS
  const activeHandle = docRefs.current.get(activeTab.remotePath)

  const toolbarGroups: Array<
    Array<{
      key: string
      label: string
      tip: string
      icon: React.ReactNode
      disabled?: boolean
      pressed?: boolean
      className?: string
      onClick: (e: React.MouseEvent<HTMLButtonElement>) => void
    }>
  > = [
    [
      {
        key: 'save',
        label: '保存',
        tip: `保存 (${saveKey})`,
        icon: <Save className="size-3.5" />,
        disabled:
          activeStatus.loading ||
          activeStatus.saving ||
          activeStatus.binaryGuard ||
          Boolean(activeStatus.loadError) ||
          !activeStatus.dirty ||
          activeStatus.readOnly,
        className: activeStatus.dirty && !activeStatus.readOnly ? 'text-foreground' : undefined,
        onClick: () => void activeHandle?.save()
      },
      {
        key: 'undo',
        label: '撤销',
        tip: `撤销 (${undoKey})`,
        icon: <Undo2 className="size-3.5" />,
        disabled: !activeStatus.editorReady || activeStatus.readOnly || !activeStatus.canUndo,
        onClick: () => activeHandle?.undo()
      },
      {
        key: 'redo',
        label: '重做',
        tip: `重做 (${redoKey})`,
        icon: <Undo2 className="size-3.5 scale-x-[-1]" />,
        disabled: !activeStatus.editorReady || activeStatus.readOnly || !activeStatus.canRedo,
        onClick: () => activeHandle?.redo()
      },
      {
        key: 'revert',
        label: '复原',
        tip: '复原未保存改动',
        icon: <RotateCcw className="size-3.5" />,
        disabled: !activeStatus.editorReady || activeStatus.readOnly || !activeStatus.dirty || activeStatus.saving,
        onClick: () => setConfirmRevertOpen(true)
      },
      {
        key: 'diff',
        label: '对比改动',
        tip: '对比未保存改动',
        icon: <GitCompareArrows className="size-3.5" />,
        disabled: !activeStatus.editorReady || !activeStatus.dirty,
        className: activeStatus.dirty ? 'text-foreground' : undefined,
        onClick: () => {
          const snapshot = docRefs.current.get(activeTab.remotePath)?.getDiffData()
          if (snapshot) {
            setDiffModal({ fileName: activeTab.fileName, remotePath: activeTab.remotePath, snapshot })
          }
        }
      }
    ],
    [
      {
        key: 'search',
        label: '查找',
        tip: `查找与替换 (${findKey})`,
        icon: <Search className="size-3.5" />,
        disabled: !activeStatus.editorReady,
        onClick: () => activeHandle?.openSearch()
      },
      {
        key: 'wrap',
        label: '自动换行',
        tip: editorWordWrap ? '自动换行：已开启' : '自动换行：已关闭',
        icon: <WrapText className="size-3.5" />,
        pressed: editorWordWrap,
        onClick: () => void useHostsStore.getState().updatePrefs({ editorWordWrap: !editorWordWrap })
      },
      {
        key: 'font-down',
        label: '缩小字号',
        tip: `缩小字号 (${effectiveFontSize}px)`,
        icon: <Minus className="size-3.5" />,
        disabled: effectiveFontSize <= 11,
        onClick: () => handleStepFontSize(-1)
      },
      {
        key: 'font-up',
        label: '放大字号',
        tip: `放大字号 (${effectiveFontSize}px)`,
        icon: <Plus className="size-3.5" />,
        disabled: effectiveFontSize >= 20,
        onClick: () => handleStepFontSize(1)
      }
    ],
    [
      {
        key: 'download',
        label: '下载文件',
        tip: '下载文件',
        icon: <Download className="size-3.5" />,
        disabled: activeStatus.loading,
        onClick: () => void handleDownloadActiveFile()
      },
      {
        key: 'reload',
        label: '重新加载',
        tip: '重新加载',
        icon: <RefreshCw className={cn('size-3.5', activeStatus.loading && 'animate-spin')} />,
        disabled: activeStatus.loading || activeStatus.saving,
        onClick: () => activeHandle?.reload()
      },
      {
        key: 'modal',
        label: '在弹窗中打开',
        tip: '在弹窗中打开',
        icon: <ExternalLink className="size-3.5" />,
        onClick: () => {
          if (activeStatus.dirty) {
            toast.info('请先保存修改后再在弹窗中打开')
            return
          }
          useUiStore.getState().openFileEditorInModal(sessionId, activeTab.remotePath, activeTab.fileName)
        }
      },
      {
        key: 'max',
        label: maximized ? '还原分栏' : '放大铺满',
        tip: maximized ? '还原分栏 (Esc)' : '放大铺满',
        icon: maximized ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />,
        pressed: maximized,
        onClick: (e) => {
          e.currentTarget.blur()
          useUiStore.getState().toggleEditorMaximized(sessionId)
        }
      },
      {
        key: 'close',
        label: '收起编辑器',
        tip: '收起编辑器',
        icon: <X className="size-3" />,
        onClick: () => {
          useUiStore.getState().setEditorPanelOpen(sessionId, false)
          if (shellId) requestAnimationFrame(() => focusTerminal(shellId))
        }
      }
    ]
  ]

  return (
    <div
      data-inline-editor-session={sessionId}
      className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-surface-2"
    >
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-line-subtle bg-surface-1 select-none">
        <div className="flex h-full min-w-0 flex-1 items-center overflow-hidden">
          {headerPrefix && (
            <div className="flex shrink-0 items-center border-r border-line-subtle px-2">
              {headerPrefix}
            </div>
          )}

          <div role="tablist" className="no-scrollbar flex h-full min-w-0 flex-1 items-center overflow-x-auto">
            {tabs.map((tabItem) => {
              const isActive = tabItem.remotePath === activeTab.remotePath
              return (
                <div
                  key={tabItem.remotePath}
                  role="tab"
                  aria-selected={isActive}
                  title={tabItem.remotePath}
                  onClick={() => useUiStore.getState().setActiveEditorTab(sessionId, tabItem.remotePath)}
                  onDoubleClick={() => useUiStore.getState().pinEditorTab(sessionId, tabItem.remotePath)}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault()
                      requestCloseTab(tabItem)
                    }
                  }}
                  className={cn(
                    'group relative flex h-full max-w-[200px] shrink-0 cursor-pointer items-center gap-1.5 border-r border-line-subtle px-2.5 text-base transition-colors duration-150',
                    isActive
                      ? 'bg-surface-2 font-medium text-foreground'
                      : 'text-muted-foreground hover:bg-hover hover:text-foreground'
                  )}
                >
                  {tabItem.readOnly && <Lock className="size-3 shrink-0 text-warning" aria-label="只读" />}
                  <span className={cn('min-w-0 truncate', tabItem.preview && 'pr-0.5 italic')}>
                    {tabItem.fileName}
                  </span>
                  <button
                    type="button"
                    aria-label={`关闭 ${tabItem.fileName}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      requestCloseTab(tabItem)
                    }}
                    className="relative inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-selected hover:text-foreground"
                  >
                    {tabItem.dirty && (
                      <span
                        aria-hidden="true"
                        className="size-1.5 rounded-full bg-warning group-hover:hidden"
                      />
                    )}
                    <X
                      className={cn(
                        'size-3',
                        tabItem.dirty
                          ? 'hidden group-hover:block'
                          : isActive
                            ? 'opacity-70 group-hover:opacity-100'
                            : 'opacity-0 group-hover:opacity-100'
                      )}
                    />
                  </button>
                </div>
              )
            })}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5 border-l border-line-subtle px-1.5">
          {toolbarGroups.map((group, gIdx) => (
            <React.Fragment key={gIdx}>
              {gIdx > 0 && <div className="mx-0.5 h-3.5 w-px bg-line-subtle" aria-hidden="true" />}
              {group.map((btn) => (
                <Tooltip key={btn.key}>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={btn.label}
                      aria-pressed={btn.pressed}
                      disabled={btn.disabled}
                      className={btn.className}
                      onClick={btn.onClick}
                    >
                      {btn.icon}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{btn.tip}</TooltipContent>
                </Tooltip>
              ))}
            </React.Fragment>
          ))}
        </div>
      </div>

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {tabs.map((tabItem) => (
          <CodeMirrorDocument
            key={tabItem.remotePath}
            ref={(instance) => {
              if (instance) docRefs.current.set(tabItem.remotePath, instance)
              else docRefs.current.delete(tabItem.remotePath)
            }}
            sessionId={sessionId}
            remotePath={tabItem.remotePath}
            fileName={tabItem.fileName}
            active={tabItem.remotePath === activeTab.remotePath}
            onStatusChange={(st) => handleDocStatus(tabItem.remotePath, st)}
            onRequestClose={() => requestCloseTab(tabItem)}
            onCancelBinary={() => finishCloseTab(tabItem)}
          />
        ))}
      </div>

      <div className="flex h-6 shrink-0 items-center justify-between gap-2 border-t border-line-subtle bg-surface-1 px-2.5 text-xs text-muted-foreground select-none">
        <button
          type="button"
          title={`复制路径：${activeTab.remotePath}`}
          onClick={() => {
            void copyTextCrossPlatform(activeTab.remotePath).then((ok) => {
              if (ok) toast.success('已复制远端路径')
            })
          }}
          className="min-w-0 truncate font-mono text-xs text-subtle-foreground transition-colors hover:text-foreground"
        >
          {activeTab.remotePath}
        </button>

        <div className="flex shrink-0 items-center gap-2.5 tabular-nums">
          <span>
            行 {activeStatus.cursorLine}:列 {activeStatus.cursorCol}
          </span>

          <Select
            value={activeStatus.encoding}
            onValueChange={(val) => activeHandle?.changeEncoding(normalizeFileEncoding(val))}
            disabled={activeStatus.loading || activeStatus.saving}
          >
            <SelectTrigger
              size="xs"
              className="h-5 w-auto gap-1 border-0 bg-transparent px-1 font-mono text-xs text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:ring-1"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="utf-8">UTF-8</SelectItem>
              <SelectItem value="gbk">GBK</SelectItem>
            </SelectContent>
          </Select>

          <button
            type="button"
            disabled={activeStatus.loading || activeStatus.saving || activeStatus.readOnly}
            title={`切换换行符 (${activeStatus.lineEnding})`}
            onClick={() => activeHandle?.toggleLineEnding()}
            className="rounded-sm px-1 py-0.5 font-mono transition-colors hover:bg-hover hover:text-foreground disabled:opacity-50"
          >
            {activeStatus.lineEnding}
          </button>

          <span>{activeStatus.langLabel}</span>

          <button
            type="button"
            title="切换缩进宽度"
            onClick={() => {
              const next: EditorTabSize = editorTabSize === 2 ? 4 : editorTabSize === 4 ? 8 : 2
              void useHostsStore.getState().updatePrefs({ editorTabSize: next })
            }}
            className="rounded-sm px-1 py-0.5 transition-colors hover:bg-hover hover:text-foreground"
          >
            空格 {editorTabSize || 2}
          </button>

          {activeStatus.fileSize > 0 && (
            <span className="hidden font-mono sm:inline">
              {formatEditorFileSize(activeStatus.fileSize)}
            </span>
          )}

          <span className={activeStatus.readOnly ? 'text-warning' : 'text-subtle-foreground'}>
            {activeStatus.readOnly ? '只读' : '可写'}
          </span>
        </div>
      </div>

      <ConfirmDialog
        open={confirmRevertOpen}
        onOpenChange={setConfirmRevertOpen}
        tone="warning"
        title={`复原「${activeTab.fileName}」？`}
        description="未保存修改将撤销并恢复为上次保存内容。"
        confirmText="确认复原"
        onConfirm={() => {
          setConfirmRevertOpen(false)
          activeHandle?.revert()
        }}
      />

      <AppModal
        open={diffModal !== null}
        onOpenChange={(open) => {
          if (!open) setDiffModal(null)
        }}
        title={diffModal ? `改动对比 · ${diffModal.fileName}` : '改动对比'}
        description={
          diffModal ? (
            <div className="flex flex-wrap items-center gap-2 font-mono text-xs tabular-nums">
              <span className="truncate text-muted-foreground">{diffModal.remotePath}</span>
              {computedUnsavedDiff && (
                <>
                  <span className="rounded-sm bg-[var(--status-success-bg)] px-1.5 py-0.5 font-medium text-success">
                    +{computedUnsavedDiff.added}
                  </span>
                  <span className="rounded-sm bg-[var(--status-danger-bg)] px-1.5 py-0.5 font-medium text-danger">
                    -{computedUnsavedDiff.removed}
                  </span>
                </>
              )}
              {diffModal.snapshot.savedLineEnding !== diffModal.snapshot.currentLineEnding && (
                <span className="rounded-sm bg-[var(--status-warning-bg)] px-1.5 py-0.5 font-medium text-warning">
                  {diffModal.snapshot.savedLineEnding} → {diffModal.snapshot.currentLineEnding}
                </span>
              )}
            </div>
          ) : undefined
        }
        icon={<GitCompareArrows className="size-4" />}
        size="lg"
        height="lg"
        bodyScrollable={false}
        bodyPadding="none"
        bodyClassName="flex flex-col p-4"
        footerLeft={
          <Button variant="ghost" size="sm" onClick={() => setDiffOnlyChanges((v) => !v)}>
            {diffOnlyChanges ? '显示全文' : '仅看变更行'}
          </Button>
        }
        footerRight={
          <>
            <Button variant="secondary" size="lg" onClick={() => setDiffModal(null)}>
              关闭
            </Button>
            <Button
              size="lg"
              disabled={activeStatus.saving || activeStatus.readOnly}
              onClick={async () => {
                const ok = await activeHandle?.save()
                if (ok) setDiffModal(null)
              }}
            >
              <Save className="size-4" />
              <span>{activeStatus.saving ? '保存中...' : '保存修改'}</span>
            </Button>
          </>
        }
      >
        <div className="min-h-0 flex-1 overflow-auto rounded-lg bg-terminal font-mono text-xs leading-5 tabular-nums">
          {computedUnsavedDiff &&
          computedUnsavedDiff.added === 0 &&
          computedUnsavedDiff.removed === 0 ? (
            <div className="flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground">
              {diffModal && diffModal.snapshot.savedLineEnding !== diffModal.snapshot.currentLineEnding
                ? `仅换行符变更 (${diffModal.snapshot.savedLineEnding} → ${diffModal.snapshot.currentLineEnding})`
                : '与上次保存一致'}
            </div>
          ) : (
            <LineDiffViewer lines={filteredDiffLines} dualLineCols />
          )}
        </div>
      </AppModal>

      <AlertDialog
        open={confirmCloseTab !== null}
        onOpenChange={(open) => !open && setConfirmCloseTab(null)}
      >
        <AlertDialogContent className="flex flex-col gap-0 overflow-hidden border border-line bg-surface-3 p-0 shadow-[var(--shadow-dialog)] sm:max-w-[420px]">
          <AlertDialogHeader className="border-b border-line-subtle px-5 py-4">
            <AlertDialogTitle className="text-md font-semibold">
              保存「{confirmCloseTab?.fileName}」的修改？
            </AlertDialogTitle>
            <AlertDialogDescription className="sr-only">
              关闭前是否保存「{confirmCloseTab?.fileName}」的改动？
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="px-5 py-3">
            <Button
              variant="secondary"
              size="lg"
              disabled={closingBusy}
              onClick={() => {
                const target = confirmCloseTab
                setConfirmCloseTab(null)
                if (target) requestAnimationFrame(() => docRefs.current.get(target.remotePath)?.focus())
              }}
            >
              继续编辑
            </Button>
            <Button
              variant="destructive-outline"
              size="lg"
              disabled={closingBusy}
              onClick={() => {
                if (confirmCloseTab) finishCloseTab(confirmCloseTab)
              }}
            >
              放弃修改
            </Button>
            <Button size="lg" disabled={closingBusy} onClick={() => void handleSaveAndCloseTab()}>
              {closingBusy ? '保存中...' : '保存并关闭'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
})

export default InlineFileEditorPane
