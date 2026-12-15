import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, File, Folder } from '@/components/icons'
import { onEvent } from '@/api/backend'
import { sftpExtApi } from '@/components/sftp/sftpApi'
import { formatFileSize, formatModTime } from '@/components/sftp/sftpCache'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { useUiStore } from '@/stores/uiStore'
import type { SftpConflictItem } from '@/types/arcssh'

/**
 * Global SFTP name-collision guard dialog.
 * Subscribes to `sftp:conflict` events and lets the user decide per item or for the entire batch:
 * skip / keep-both / merge (default safe focus for directories) / overwrite / cancel.
 */
export function SftpConflictDialog() {
  const queue = useUiStore((s) => s.sftpConflictQueue)
  const [applyToAll, setApplyToAll] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    const off = onEvent<SftpConflictItem>('sftp:conflict', (item) => {
      if (!item?.transferId) return
      useUiStore.getState().enqueueSftpConflict(item)
    })
    return off
  }, [])

  const current = queue[0] ?? null

  useEffect(() => {
    setApplyToAll(false)
    setSubmitting(false)
  }, [current?.transferId, current?.dstPath])

  if (!current) return null

  const baseName = current.dstPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || current.dstPath
  const directionLabel = current.direction === 'download' ? '下载到本地' : '上传到服务器'

  const respond = async (action: 'skip' | 'keep-both' | 'merge' | 'overwrite' | 'cancel') => {
    if (submitting) return
    setSubmitting(true)
    try {
      await sftpExtApi.sftpResolveConflict(current.transferId, action, applyToAll)
      if (applyToAll) {
        useUiStore.getState().clearSftpConflicts()
      } else {
        useUiStore.getState().shiftSftpConflict(current.transferId)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
      useUiStore.getState().shiftSftpConflict(current.transferId)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <AlertDialog open={true}>
      <AlertDialogContent
        onEscapeKeyDown={(e) => {
          e.preventDefault()
          void respond('skip')
        }}
        className="flex flex-col gap-0 overflow-hidden border border-line bg-surface-3 p-0 shadow-[var(--shadow-dialog)] sm:max-w-[520px]"
      >
        <AlertDialogHeader className="border-b border-line-subtle px-4 py-3">
          <div className="flex w-full min-w-0 items-center gap-2.5">
            {current.isDir ? (
              <Folder className="size-5 shrink-0 text-warning" />
            ) : (
              <File className="size-5 shrink-0 text-warning" />
            )}
            <AlertDialogTitle
              title={`目标${current.isDir ? '文件夹' : '文件'}已存在：${baseName}`}
              className="min-w-0 flex-1 truncate text-md font-semibold"
            >
              目标{current.isDir ? '文件夹' : '文件'}已存在：{baseName}
            </AlertDialogTitle>
            {queue.length > 1 && (
              <span className="ml-auto shrink-0 rounded-full bg-surface-2 px-2 py-0.5 font-mono text-xs text-muted-foreground tabular-nums">
                1 / {queue.length}
              </span>
            )}
          </div>
          <AlertDialogDescription className="sr-only">
            {directionLabel}发现同名项，请选择冲突处理方式。
          </AlertDialogDescription>
        </AlertDialogHeader>

        <div className="space-y-3 px-4 py-3.5 text-sm">
          <div className="grid grid-cols-1 gap-2 rounded-lg border border-line-subtle bg-surface-2/70 p-3 font-mono text-xs">
            <div className="flex items-start justify-between gap-3">
              <span className="shrink-0 text-muted-foreground">来源 ({directionLabel})</span>
              <span className="min-w-0 break-all text-right text-foreground">{current.srcPath}</span>
            </div>
            <div className="flex items-start justify-between gap-3">
              <span className="shrink-0 text-muted-foreground">目标路径</span>
              <span className="min-w-0 break-all text-right text-foreground">{current.dstPath}</span>
            </div>
            {!current.isDir && (
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-line-subtle pt-2 text-muted-foreground">
                <span>来源大小：{formatFileSize(current.srcSize)}</span>
                <span>
                  现有大小：{formatFileSize(current.dstSize)}
                  {current.dstMtime > 0 ? ` · ${formatModTime(current.dstMtime)}` : ''}
                </span>
              </div>
            )}
          </div>

          {current.isDir && (
            <div className="flex items-start gap-2 rounded-lg border border-danger/40 bg-[var(--status-danger-bg)] px-3 py-2 text-xs text-danger">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <span>选择「覆盖替换」将先清空现有目标文件夹内全部内容，推荐优先使用「合并」。</span>
            </div>
          )}

          <label className="flex cursor-pointer items-center gap-2 pt-1 text-xs text-foreground select-none">
            <Checkbox
              checked={applyToAll}
              onCheckedChange={(checked) => setApplyToAll(Boolean(checked))}
            />
            <span>应用到当前批次全部剩余冲突</span>
          </label>
        </div>

        <AlertDialogFooter className="flex w-full flex-wrap items-center justify-end gap-2 border-t border-line-subtle px-4 py-2.5 sm:flex-row">
          <Button
            variant="ghost"
            size="md"
            className="mr-auto"
            disabled={submitting}
            onClick={() => void respond('cancel')}
          >
            中止传输
          </Button>
          <Button
            variant="secondary"
            size="md"
            disabled={submitting}
            onClick={() => void respond('skip')}
          >
            跳过
          </Button>
          <Button
            variant="secondary"
            size="md"
            disabled={submitting}
            onClick={() => void respond('keep-both')}
          >
            保留副本
          </Button>
          {current.isDir ? (
            <>
              <Button
                variant="destructive-outline"
                size="md"
                disabled={submitting}
                onClick={() => void respond('overwrite')}
              >
                覆盖替换
              </Button>
              <Button
                size="md"
                autoFocus
                disabled={submitting}
                onClick={() => void respond('merge')}
              >
                合并目录
              </Button>
            </>
          ) : (
            <Button
              size="md"
              autoFocus
              disabled={submitting}
              onClick={() => void respond('overwrite')}
            >
              覆盖替换
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
