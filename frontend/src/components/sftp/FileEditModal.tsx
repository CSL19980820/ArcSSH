import { useCallback, useRef, useState } from 'react'
import { Crosshair, Edit3, Lock, RefreshCw, Save, ScrollText, Search, WrapText } from '@/components/icons'
import { isMacOS, modKeyLabel } from '@/lib/platform'
import { focusTerminal } from '@/lib/terminalRegistry'
import { useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { type FileEditorTarget, useUiStore } from '@/stores/uiStore'
import type { EditorTabSize } from '@/types/arcssh'
import {
  CodeMirrorDocument,
  type CodeMirrorDocumentHandle,
  type CodeMirrorDocumentStatus,
  formatEditorFileSize,
  normalizeFileEncoding
} from '@/components/sftp/InlineFileEditorPane'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { AppModal } from '@/components/ui/app-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { StatusBadge } from '@/components/ui/status-badge'

const INITIAL_STATUS: CodeMirrorDocumentStatus = {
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
  viewerMode: 'edit',
  canSwitchToEdit: false,
  isLikelyLog: false
}

/**
 * 弹窗模式在线文件编辑器：复用 CodeMirrorDocument 共享内核，
 * 在偏好为“弹窗模式”或点击内联编辑器“在弹窗中打开”时按需挂载。
 */
export function FileEditModal() {
  const target = useUiStore((s) => s.fileEditorTarget)
  if (!target) return null
  return <FileEditModalInner target={target} />
}

function FileEditModalInner({ target }: { target: FileEditorTarget }) {
  const { sessionId, remotePath } = target
  const fileName = target.fileName || remotePath.split('/').pop() || remotePath

  const editorWordWrap = useHostsStore((s) => s.prefs.editorWordWrap)
  const editorTabSize = useHostsStore((s) => s.prefs.editorTabSize)
  const maxEditFileSizeMB = useHostsStore((s) => s.prefs.maxEditFileSizeMB)

  const docRef = useRef<CodeMirrorDocumentHandle | null>(null)
  const [status, setStatus] = useState<CodeMirrorDocumentStatus>(INITIAL_STATUS)
  const [unsavedConfirmOpen, setUnsavedConfirmOpen] = useState(false)

  const modLabel = modKeyLabel()
  const mac = isMacOS()
  const saveShortcutLabel = mac ? `${modLabel}S` : `${modLabel}+S`
  const findShortcutLabel = mac ? `${modLabel}F` : `${modLabel}+F`
  const replaceShortcutLabel = mac ? `${modLabel}R` : `${modLabel}+R`
  const gotoShortcutLabel = mac ? `${modLabel}G` : `${modLabel}+G`

  const isLargeViewerMode = status.viewerMode === 'large'
  const canSwitchToLargeMode =
    !isLargeViewerMode &&
    !status.dirty &&
    !status.loading &&
    !status.binaryGuard &&
    !status.loadError

  const closeAndRestoreFocus = useCallback(() => {
    setUnsavedConfirmOpen(false)
    useUiStore.getState().closeFileEditor()
    requestAnimationFrame(() => {
      const shellId = useSessionsStore.getState().activeShellBySession[sessionId]
      if (shellId) focusTerminal(shellId)
    })
  }, [sessionId])

  const requestClose = useCallback(() => {
    if (docRef.current?.isDirty() ?? status.dirty) {
      setUnsavedConfirmOpen(true)
      return
    }
    closeAndRestoreFocus()
  }, [status.dirty, closeAndRestoreFocus])

  const handleSaveAndClose = async () => {
    const ok = await docRef.current?.save()
    if (ok) {
      closeAndRestoreFocus()
    } else {
      setUnsavedConfirmOpen(false)
    }
  }

  const handleCycleTabSize = () => {
    const next: EditorTabSize = editorTabSize === 2 ? 4 : editorTabSize === 4 ? 8 : 2
    void useHostsStore.getState().updatePrefs({ editorTabSize: next })
  }

  return (
    <>
      <AppModal
        open
        onOpenChange={(nextOpen) => {
          if (!nextOpen) requestClose()
        }}
        preventOutsideClose={status.dirty}
        onEscapeKeyDown={(e) => {
          const activeEl = document.activeElement
          if (
            (activeEl && activeEl.closest('[data-editor-find-bar], [data-editor-goto-bar], .cm-search')) ||
            document.querySelector('[role="dialog"] [data-editor-find-bar], [role="dialog"] [data-editor-goto-bar]')
          ) {
            e.preventDefault()
            return
          }
          if (docRef.current?.isDirty() ?? status.dirty) {
            e.preventDefault()
            setUnsavedConfirmOpen(true)
          }
        }}
        title={
          <span className="flex items-center gap-2">
            {status.readOnly && !isLargeViewerMode && <Lock className="size-3.5 shrink-0 text-warning" />}
            <span className="truncate">{fileName}</span>
            {status.saving ? <StatusBadge tone="info">保存中</StatusBadge>
              : status.dirty && <StatusBadge tone="warning">未保存</StatusBadge>}
            {isLargeViewerMode ? (
              <StatusBadge tone="info">{status.isLikelyLog ? '大日志 · 极速只读' : '极速只读'}</StatusBadge>
            ) : (
              <>
                {status.readOnly && <StatusBadge tone="warning">只读</StatusBadge>}
                {status.isLargeFile && <StatusBadge tone="info">大文件</StatusBadge>}
              </>
            )}
          </span>
        }
        description={<span className="selectable font-mono text-sm">{remotePath}</span>}
        size="2xl"
        height="editor"
        bodyPadding="none"
        bodyScrollable={false}
        headerExtra={
          <div className="flex items-center gap-1.5">
            <Badge variant="secondary" className="font-normal">
              {status.langLabel}
            </Badge>

            {!isLargeViewerMode && (
              <Select
                value={status.encoding}
                onValueChange={(v) => docRef.current?.changeEncoding(normalizeFileEncoding(v))}
                disabled={status.loading || status.saving}
              >
                <SelectTrigger size="xs" className="w-auto min-w-[76px] font-mono text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="utf-8">UTF-8</SelectItem>
                  <SelectItem value="gbk">GBK</SelectItem>
                </SelectContent>
              </Select>
            )}

            {status.fileSize > 0 && (
              <Badge variant="secondary" className="font-mono font-normal tabular-nums">
                {formatEditorFileSize(status.fileSize)}
              </Badge>
            )}

            {isLargeViewerMode && status.canSwitchToEdit && (
              <Button
                size="xs"
                variant="secondary"
                title="文件在编辑上限内，切换可编辑模式"
                onClick={() => docRef.current?.switchViewerMode?.('edit')}
              >
                <Edit3 className="size-3" />
                <span>切换可编辑</span>
              </Button>
            )}

            {canSwitchToLargeMode && (
              <Button
                size="icon-xs"
                variant="ghost"
                title="切换到极速阅读模式"
                onClick={() => docRef.current?.switchViewerMode?.('large')}
              >
                <ScrollText className="size-3.5" />
              </Button>
            )}

            {!isLargeViewerMode && (
              <>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  title="重新加载"
                  disabled={status.loading || status.saving}
                  onClick={() => docRef.current?.reload()}
                >
                  <RefreshCw className={status.loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
                </Button>

                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-pressed={editorWordWrap}
                  title={editorWordWrap ? '自动换行：已开启' : '自动换行：已关闭'}
                  onClick={() =>
                    void useHostsStore.getState().updatePrefs({ editorWordWrap: !editorWordWrap })
                  }
                >
                  <WrapText className="size-3.5" />
                </Button>
              </>
            )}

            <Button
              size="icon-xs"
              variant="ghost"
              title={`跳转到行 (${gotoShortcutLabel})`}
              disabled={!status.editorReady}
              onClick={() => docRef.current?.openGotoLine?.()}
            >
              <Crosshair className="size-3.5" />
            </Button>

            {!isLargeViewerMode && !status.readOnly && (
              <Button
                size="icon-xs"
                variant="ghost"
                title={`替换 (${replaceShortcutLabel})`}
                disabled={!status.editorReady}
                onClick={() => docRef.current?.openReplace?.()}
              >
                <Edit3 className="size-3.5" />
              </Button>
            )}

            <Button
              size="icon-xs"
              variant="ghost"
              title={`查找 (${findShortcutLabel})`}
              disabled={!status.editorReady}
              onClick={() => docRef.current?.openSearch()}
            >
              <Search className="size-3.5" />
            </Button>
          </div>
        }
        footerLeft={
          isLargeViewerMode ? (
            <div className="flex items-center gap-2.5 text-sm text-muted-foreground tabular-nums">
              <span>
                行 {status.cursorLine}
                {typeof status.byteProgressPct === 'number'
                  ? ` · ${status.byteProgressPct.toFixed(1)}%`
                  : ''}
              </span>
              <span className="text-subtle-foreground">·</span>
              <span className="font-medium text-info">极速只读</span>
              {status.fileSize > 0 && (
                <>
                  <span className="text-subtle-foreground">·</span>
                  <span className="font-mono">{formatEditorFileSize(status.fileSize)}</span>
                </>
              )}
              <span className="hidden text-subtle-foreground sm:inline">·</span>
              <span className="hidden sm:inline">
                {findShortcutLabel} 查找 · {gotoShortcutLabel} 跳行
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-2.5 text-sm text-muted-foreground tabular-nums">
              <span>
                行 {status.cursorLine}, 列 {status.cursorCol}
              </span>
              <span className="text-subtle-foreground">·</span>
              <span className="font-mono">{status.lineEnding}</span>
              <span className="text-subtle-foreground">·</span>
              <button
                type="button"
                title="点击切换缩进宽度 (2 / 4 / 8)"
                onClick={handleCycleTabSize}
                className="rounded-sm px-1 py-0.5 transition-colors hover:bg-hover hover:text-foreground"
              >
                空格 {editorTabSize || 2}
              </button>
              <span className="hidden text-subtle-foreground sm:inline">·</span>
              <span className="hidden sm:inline">
                {saveShortcutLabel} 保存 · {findShortcutLabel} 查找 · {gotoShortcutLabel} 跳行 · 上限 {maxEditFileSizeMB || 5} MB
              </span>
            </div>
          )
        }
        footerRight={
          <>
            <Button variant="secondary" size="lg" onClick={requestClose}>
              关闭
            </Button>
            {!isLargeViewerMode && (
              <Button
                size="lg"
                title={`保存修改 (${saveShortcutLabel})`}
                disabled={
                  status.loading ||
                  status.saving ||
                  status.binaryGuard ||
                  Boolean(status.loadError) ||
                  !status.dirty ||
                  status.readOnly
                }
                onClick={() => void docRef.current?.save()}
              >
                <Save className="size-4" />
                <span>{status.saving ? '保存中...' : '保存'}</span>
              </Button>
            )}
          </>
        }
      >
        <CodeMirrorDocument
          ref={docRef}
          modal
          sessionId={sessionId}
          remotePath={remotePath}
          fileName={fileName}
          active
          viewerMode={target.viewerMode}
          onViewerModeChange={(next) =>
            useUiStore.getState().openFileEditorInModal(sessionId, remotePath, fileName, next)
          }
          onStatusChange={setStatus}
          onRequestClose={requestClose}
          onCancelBinary={closeAndRestoreFocus}
        />
      </AppModal>

      {/* 未保存关闭三选一确认框 */}
      <AlertDialog open={unsavedConfirmOpen} onOpenChange={setUnsavedConfirmOpen}>
        <AlertDialogContent className="flex flex-col gap-0 overflow-hidden border border-line bg-surface-3 p-0 shadow-[var(--shadow-dialog)] sm:max-w-[420px]">
          <AlertDialogHeader className="border-b border-line-subtle px-4 py-3">
            <AlertDialogTitle className="text-md font-semibold">
              保存「{fileName}」的修改？
            </AlertDialogTitle>
            <AlertDialogDescription className="sr-only">
              关闭前是否保存「{fileName}」的改动？
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="px-4 py-2.5">
            <Button
              variant="secondary"
              size="lg"
              disabled={status.saving}
              onClick={() => {
                setUnsavedConfirmOpen(false)
                requestAnimationFrame(() => docRef.current?.focus())
              }}
            >
              继续编辑
            </Button>
            <Button
              variant="destructive-outline"
              size="lg"
              disabled={status.saving}
              onClick={closeAndRestoreFocus}
            >
              放弃修改
            </Button>
            <Button size="lg" disabled={status.saving} onClick={() => void handleSaveAndClose()}>
              {status.saving ? '保存中...' : '保存并关闭'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export default FileEditModal
