import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Code2, ExternalLink, FileCode2, FolderOpen } from '@/components/icons'
import {
  type DetectedEditor,
  extractFileExtension,
  saveFileAssociation,
  sftpExtApi
} from '@/components/sftp/sftpApi'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import type { SftpEntry } from '@/types/arcssh'

export interface FileOpenerDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  entry: SftpEntry | null
  onOpenBuiltin: (entry: SftpEntry) => void
}

/**
 * File opener selection dialog with per-extension association memory,
 * external program launch + automatic save sync-back, and local IDE SSH Bridge launch.
 */
export function FileOpenerDialog({
  open,
  onOpenChange,
  sessionId,
  entry,
  onOpenBuiltin
}: FileOpenerDialogProps) {
  const [remember, setRemember] = useState(true)
  const [customAppPath, setCustomAppPath] = useState('')
  const [editors, setEditors] = useState<DetectedEditor[]>([])
  const [loadingEditors, setLoadingEditors] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!open) return
    setCustomAppPath('')
    setBusy(false)
    setLoadingEditors(true)
    void sftpExtApi
      .sftpListLocalEditors()
      .then((list) => setEditors((list || []).filter((e) => e.installed)))
      .catch(() => setEditors([]))
      .finally(() => setLoadingEditors(false))
  }, [open])

  if (!entry) return null

  const ext = extractFileExtension(entry.name)

  const handleBuiltin = () => {
    if (remember && ext) saveFileAssociation(ext, { mode: 'builtin' })
    onOpenChange(false)
    onOpenBuiltin(entry)
  }

  const handleExternal = async (appPath: string) => {
    if (busy) return
    setBusy(true)
    try {
      await sftpExtApi.sftpOpenExternal(sessionId, entry.rawPath ?? entry.path, appPath)
      if (remember && ext) {
        saveFileAssociation(ext, appPath ? { mode: 'custom', appPath } : { mode: 'system' })
      }
      toast.success(`已使用外部程序打开 ${entry.name}，保存后将自动同步回服务器`)
      onOpenChange(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleOpenInIDE = async (editorId: string, editorName: string) => {
    if (busy) return
    setBusy(true)
    try {
      await sftpExtApi.sftpOpenInLocalIDE(sessionId, entry.rawPath ?? entry.path, editorId, entry.isDir)
      if (remember && ext && !entry.isDir) {
        saveFileAssociation(ext, { mode: 'ide', editorId })
      }
      toast.success(`正在通过原生 SSH Bridge 启动 ${editorName}`)
      onOpenChange(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AppModal
      open={open}
      onOpenChange={onOpenChange}
      title={`选择打开方式 · ${entry.name}`}
      icon={<ExternalLink className="size-4" />}
      size="md"
      footerRight={
        <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
          关闭
        </Button>
      }
    >
      <div className="space-y-3">
        <div className="grid grid-cols-1 gap-2">
          {!entry.isDir && (
            <button
              type="button"
              disabled={busy}
              onClick={handleBuiltin}
              className="flex items-center gap-3 rounded-lg border border-line-subtle bg-surface-2/70 px-3.5 py-2.5 text-left transition-colors hover:border-brand/50 hover:bg-hover"
            >
              <FileCode2 className="size-4 shrink-0 text-brand" />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-foreground">内置编辑器</div>
                <div className="text-xs text-muted-foreground">支持编码切换与自动备份</div>
              </div>
            </button>
          )}

          {!entry.isDir && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleExternal('')}
              className="flex items-center gap-3 rounded-lg border border-line-subtle bg-surface-2/70 px-3.5 py-2.5 text-left transition-colors hover:border-brand/50 hover:bg-hover"
            >
              <ExternalLink className="size-4 shrink-0 text-info" />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-foreground">系统默认应用</div>
                <div className="text-xs text-muted-foreground">本地保存后自动同步回远端</div>
              </div>
            </button>
          )}

          {editors.length > 0 ? (
            <div className="space-y-1.5 rounded-lg border border-line-subtle bg-surface-2/45 p-3">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Code2 className="size-3.5 text-brand" />
                <span>直连本机 IDE</span>
              </div>
              <div className="flex flex-wrap gap-1.5 pt-1">
                {editors.map((ed) => (
                  <Button
                    key={ed.id}
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() => void handleOpenInIDE(ed.id, ed.name)}
                  >
                    {entry.isDir ? <FolderOpen className="size-3.5" /> : <Code2 className="size-3.5" />}
                    <span>在 {ed.name} 中打开</span>
                  </Button>
                ))}
              </div>
            </div>
          ) : entry.isDir ? (
            <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-line-subtle bg-surface-2/45 px-4 py-6 text-center">
              <Code2 className="size-6 text-subtle-foreground" />
              <div className="text-sm font-medium text-foreground">
                {loadingEditors ? '正在检测本机 IDE...' : '未检测到可用本机 IDE'}
              </div>
              {!loadingEditors && (
                <div className="text-xs text-muted-foreground">
                  安装 VS Code、Cursor 或 JetBrains 后即可直接打开远端目录
                </div>
              )}
            </div>
          ) : null}

          {!entry.isDir && (
            <div className="flex items-center gap-2 rounded-lg border border-line-subtle bg-surface-2/45 p-2.5">
              <Input
                value={customAppPath}
                onChange={(e) => setCustomAppPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !busy && customAppPath.trim()) {
                    e.preventDefault()
                    void handleExternal(customAppPath.trim())
                  }
                }}
                placeholder="输入指定本机程序路径（如 notepad++.exe）"
                className="h-7 flex-1 font-mono text-xs"
              />
              <Button
                variant="secondary"
                size="md"
                disabled={busy || !customAppPath.trim()}
                onClick={() => void handleExternal(customAppPath.trim())}
              >
                用此程序打开
              </Button>
            </div>
          )}
        </div>

        {ext && !entry.isDir && (
          <label className="flex cursor-pointer items-center gap-2 pt-1 text-xs text-foreground select-none">
            <Checkbox
              checked={remember}
              onCheckedChange={(checked) => setRemember(Boolean(checked))}
            />
            <span>记住 {ext} 扩展名的默认打开方式</span>
          </label>
        )}
      </div>
    </AppModal>
  )
}
