import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, FileCode2, LogOut } from '@/components/icons'
import { backendApi, isWailsRuntime, quitApp } from '@/api/backend'
import { useSessionsStore } from '@/stores/sessionsStore'
import { getDirtyEditorFiles, saveAllDirtyEditors, useUiStore } from '@/stores/uiStore'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'

function QuitConfirmDialogInner() {
  const setOpen = useUiStore((s) => s.setQuitConfirmOpen)
  const sessions = useSessionsStore((s) => s.sessions)
  const sessionById = useSessionsStore((s) => s.sessionById)
  const activeSessions = useMemo(
    () => sessions.filter((item) => item.status === 'connected' || item.status === 'connecting'),
    [sessions]
  )
  const editorBySession = useUiStore((s) => s.editorBySession)
  const dirtyFiles = useMemo(() => getDirtyEditorFiles(), [editorBySession])

  const [quitting, setQuitting] = useState(false)
  const [savingAll, setSavingAll] = useState(false)

  const previewNames = activeSessions.slice(0, 6)
  const overflowCount = Math.max(0, activeSessions.length - previewNames.length)
  const busy = quitting || savingAll

  const executeQuit = async () => {
    setQuitting(true)
    if (isWailsRuntime()) {
      try {
        await backendApi.forceQuit()
        return
      } catch {
        // 降级走常规退出
      }
    }
    quitApp()
  }

  const handleMinimizeToTray = async () => {
    if (busy) return
    setOpen(false)
    if (isWailsRuntime()) {
      await backendApi.hideToTray().catch(() => {})
    }
  }

  const handleConfirmQuit = async () => {
    if (busy) return
    await executeQuit()
  }

  const handleSaveAllAndQuit = async () => {
    if (busy) return
    setSavingAll(true)
    try {
      const allSaved = await saveAllDirtyEditors()
      if (!allSaved) {
        const remaining = getDirtyEditorFiles()
        toast.warning('部分文件保存失败或存在远端冲突，请处理后再退出')
        if (remaining[0]?.sessionId && !remaining[0].modal) {
          useSessionsStore.getState().switchToSession(remaining[0].sessionId)
          useUiStore.getState().setActiveEditorTab(remaining[0].sessionId, remaining[0].remotePath)
        }
        setOpen(false)
        return
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
      setSavingAll(false)
      return
    } finally {
      setSavingAll(false)
    }
    await executeQuit()
  }

  // 存在未保存远端文件时，提供三按钮防丢确认（保存全部并退出 / 不保存直接退出 / 取消）
  if (dirtyFiles.length > 0) {
    return (
      <AppModal
        open
        onOpenChange={(next) => {
          if (!busy) setOpen(next)
        }}
        tone="warning"
        icon={<AlertTriangle className="size-4" />}
        title={`退出前保存 ${dirtyFiles.length} 个未保存文件`}
        size="md"
        footerRight={
          <>
            <Button
              variant="secondary"
              size="lg"
              disabled={busy}
              onClick={() => setOpen(false)}
            >
              取消
            </Button>
            <Button
              variant="destructive-outline"
              size="lg"
              disabled={busy}
              onClick={() => void handleConfirmQuit()}
            >
              不保存直接退出
            </Button>
            <Button
              variant="default"
              size="lg"
              disabled={busy}
              onClick={() => void handleSaveAllAndQuit()}
            >
              {savingAll ? '保存中...' : quitting ? '退出中...' : '保存全部并退出'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="max-h-52 overflow-y-auto rounded-lg bg-group arc-group-divided">
            {dirtyFiles.map((file) => {
              const sess = sessionById[file.sessionId]
              const hostName = sess?.hostName || 'SSH 会话'
              return (
                <div
                  key={`${file.sessionId}::${file.remotePath}::${file.modal ? 'modal' : 'inline'}`}
                  className="flex items-center justify-between gap-3 px-3.5 py-2"
                  title={`${hostName}:${file.remotePath}`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="size-1.5 shrink-0 rounded-full bg-warning" />
                    <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
                      <div className="truncate text-base font-medium text-foreground">
                        {file.fileName}{file.modal && '（弹窗）'}
                      </div>
                      <div className="truncate font-mono text-xs text-muted-foreground">
                        {file.remotePath}
                      </div>
                    </div>
                  </div>
                  <span className="shrink-0 rounded-sm bg-hover px-1.5 py-0.5 text-xs text-muted-foreground">
                    {hostName}
                  </span>
                </div>
              )
            })}
          </div>

          {previewNames.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {previewNames.map((s) => (
                <span
                  key={s.sessionId}
                  className="inline-flex items-center gap-1.5 rounded-sm bg-group px-2 py-0.5 text-xs text-foreground"
                >
                  <span
                    className={
                      s.status === 'connecting'
                        ? 'size-1.5 shrink-0 rounded-full bg-warning animate-pulse'
                        : 'size-1.5 shrink-0 rounded-full bg-success'
                    }
                  />
                  <span className="max-w-40 truncate">{s.hostName}</span>
                </span>
              ))}
              {overflowCount > 0 && (
                <span className="inline-flex items-center rounded-sm bg-group px-2 py-0.5 text-xs text-muted-foreground tabular-nums">
                  等 {activeSessions.length} 台
                </span>
              )}
            </div>
          )}
        </div>
      </AppModal>
    )
  }

  return (
    <AppModal
      open
      onOpenChange={(next) => {
        if (!busy) setOpen(next)
      }}
      tone="warning"
      icon={<LogOut className="size-4" />}
      title="退出应用"
      description={
        activeSessions.length > 0
          ? `有 ${activeSessions.length} 个活跃会话，退出将全部断开。`
          : '确定退出当前应用？'
      }
      size="sm"
      footerRight={
        <>
          <Button
            variant="secondary"
            size="lg"
            disabled={busy}
            onClick={() => setOpen(false)}
          >
            取消
          </Button>
          {isWailsRuntime() && activeSessions.length > 0 && (
            <Button
              variant="secondary"
              size="lg"
              disabled={busy}
              onClick={() => void handleMinimizeToTray()}
            >
              最小化到托盘
            </Button>
          )}
          <Button
            variant="destructive"
            size="lg"
            disabled={busy}
            onClick={() => void handleConfirmQuit()}
          >
            {quitting ? '退出中...' : '仍要退出'}
          </Button>
        </>
      }
    >
      {previewNames.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {previewNames.map((s) => (
            <span
              key={s.sessionId}
              className="inline-flex items-center gap-1.5 rounded-sm bg-group px-2 py-0.5 text-xs text-foreground"
            >
              <span
                className={
                  s.status === 'connecting'
                    ? 'size-1.5 shrink-0 rounded-full bg-warning animate-pulse'
                    : 'size-1.5 shrink-0 rounded-full bg-success'
                }
              />
              <span className="max-w-40 truncate">{s.hostName}</span>
            </span>
          ))}
          {overflowCount > 0 && (
            <span className="inline-flex items-center rounded-sm bg-group px-2 py-0.5 text-xs text-muted-foreground tabular-nums">
              等 {activeSessions.length} 台
            </span>
          )}
        </div>
      )}
    </AppModal>
  )
}

export function QuitConfirmDialog() {
  const open = useUiStore((s) => s.quitConfirmOpen)
  if (!open) return null
  return <QuitConfirmDialogInner />
}

export default QuitConfirmDialog
