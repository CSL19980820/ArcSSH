import React, { useEffect, useState } from 'react'
import { toast } from 'sonner'
import {
  AlertTriangle,
  Check,
  Download,
  FolderOpen,
  Loader2,
  Upload,
  X
} from '@/components/icons'
import { backendApi } from '@/api/backend'
import { sftpExtApi } from '@/components/sftp/sftpApi'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  type InbandTransferPromptEvent,
  onInbandTransferPrompt,
  onTransferBanner,
  respondInbandTransferBridge
} from '@/components/terminal/terminalBackendBridge'
import { useI18n } from '@/lib/i18n'
import { useHostsStore } from '@/stores/hostsStore'
import type { TransferBannerEvent } from '@/types/arcssh'

export interface InbandTransferBarProps {
  sessionId: string
  shellId: string
}

function fmtBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let v = bytes
  let idx = 0
  while (v >= 1024 && idx < units.length - 1) {
    v /= 1024
    idx += 1
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[idx]}`
}

export const InbandTransferBar: React.FC<InbandTransferBarProps> = ({ sessionId, shellId }) => {
  const { isZh } = useI18n()
  const defaultDownloadDir = useHostsStore((s) => s.prefs.defaultDownloadDir)
  const [prompt, setPrompt] = useState<InbandTransferPromptEvent | null>(null)
  const [banner, setBanner] = useState<TransferBannerEvent | null>(null)
  const [saveDir, setSaveDir] = useState('')
  const [submitting, setSubmitting] = useState(false)

  // 初始化默认接收目录
  useEffect(() => {
    if (defaultDownloadDir?.trim()) {
      setSaveDir(defaultDownloadDir.trim())
      return
    }
    void sftpExtApi
      .localFsHomeDir()
      .then((dir) => {
        if (dir) setSaveDir((prev) => prev || dir)
      })
      .catch(() => {})
  }, [defaultDownloadDir])

  useEffect(() => {
    const offPrompt = onInbandTransferPrompt((ev) => {
      if (ev.sessionId !== sessionId) return
      if (ev.shellId && shellId && ev.shellId !== shellId) return
      setPrompt(ev)
      setSubmitting(false)
    })

    const offBanner = onTransferBanner((ev) => {
      if (ev.sessionId !== sessionId) return
      if (ev.shellId && shellId && ev.shellId !== shellId) return
      setBanner(ev)
      if (ev.state === 'transferring' || ev.state === 'completed' || ev.state === 'cancelled') {
        setPrompt((cur) => (cur && cur.protocol === ev.protocol ? null : cur))
      }
    })

    return () => {
      offPrompt()
      offBanner()
    }
  }, [sessionId, shellId])

  // 完成或取消后 6 秒自动隐藏横幅
  useEffect(() => {
    if (!banner) return
    if (banner.state !== 'completed' && banner.state !== 'cancelled') return
    const timer = window.setTimeout(() => {
      setBanner((cur) => (cur?.updatedAt === banner.updatedAt ? null : cur))
    }, 6000)
    return () => window.clearTimeout(timer)
  }, [banner])

  const handleRespond = async (accept: boolean) => {
    if (!prompt || submitting) return
    setSubmitting(true)
    try {
      await respondInbandTransferBridge(
        prompt.transferId,
        accept,
        accept ? saveDir.trim() : ''
      )
      if (!accept) {
        toast.info(isZh ? '已拒绝带内传输' : 'In-band transfer declined')
      }
      setPrompt(null)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleCancelActive = async () => {
    if (prompt) {
      await handleRespond(false)
      return
    }
    if (banner && banner.state === 'error') {
      setBanner(null)
      return
    }
    // 若底层带有关联 transferId（由 sftpCancelTransfer 兼容）或发送 Ctrl+C 取消提示
    if (banner?.cancellable) {
      await backendApi.sftpCancelTransfer(sessionId).catch(() => {})
    }
    setBanner(null)
  }

  if (!prompt && !banner) return null

  if (prompt) {
    const isReceive = prompt.direction.toLowerCase() !== 'upload' && prompt.direction.toLowerCase() !== 'send'
    const protoLabel = (prompt.protocol || 'zmodem').toUpperCase()
    return (
      <div className="pointer-events-auto mx-3 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-brand/40 bg-surface-2/95 px-3 py-2 text-xs shadow-md backdrop-blur-md">
        <div className="flex min-w-0 items-center gap-2">
          {isReceive ? (
            <Download className="size-4 shrink-0 text-brand" />
          ) : (
            <Upload className="size-4 shrink-0 text-brand" />
          )}
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <span>
                {isZh
                  ? isReceive
                    ? `检测到 ${protoLabel} 带内接收请求`
                    : `检测到 ${protoLabel} 带内发送请求`
                  : `${protoLabel} ${isReceive ? 'Receive' : 'Send'} Request`}
              </span>
              {prompt.directory && (
                <span className="rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {isZh ? '目录' : 'Directory'}
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-1.5">
          {isReceive && (
            <div className="flex min-w-[200px] max-w-[320px] flex-1 items-center gap-1">
              <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
              <Input
                value={saveDir}
                onChange={(e) => setSaveDir(e.target.value)}
                placeholder={isZh ? '保存目录（留空则弹出选择或使用默认目录）' : 'Save directory'}
                className="h-7 text-xs font-mono"
              />
            </div>
          )}
          <Button
            size="xs"
            variant="ghost"
            disabled={submitting}
            onClick={() => void handleRespond(false)}
          >
            <X className="mr-1 size-3" />
            {isZh ? '拒绝' : 'Decline'}
          </Button>
          <Button
            size="xs"
            variant="default"
            disabled={submitting}
            onClick={() => void handleRespond(true)}
          >
            {submitting ? (
              <Loader2 className="mr-1 size-3 animate-spin" />
            ) : (
              <Check className="mr-1 size-3" />
            )}
            {isZh ? (isReceive ? '确认接收' : '选择文件发送') : isReceive ? 'Accept' : 'Choose & Send'}
          </Button>
        </div>
      </div>
    )
  }

  if (!banner) return null
  const isError = banner.state === 'error'
  const isDone = banner.state === 'completed'
  const isCancelled = banner.state === 'cancelled'
  const pct = Math.max(0, Math.min(100, Math.round(banner.percent ?? 0)))
  const protoLabel = (banner.protocol || 'zmodem').toUpperCase()
  const dirLabel =
    banner.direction === 'upload' || banner.direction === 'send'
      ? isZh
        ? '发送'
        : 'Upload'
      : isZh
        ? '接收'
        : 'Download'

  return (
    <div className="pointer-events-auto mx-3 mb-2 rounded-lg border border-line-default bg-surface-2/95 px-3 py-2 text-xs shadow-md backdrop-blur-md">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {isError ? (
            <AlertTriangle className="size-4 shrink-0 text-danger" />
          ) : isDone ? (
            <Check className="size-4 shrink-0 text-emerald-500" />
          ) : (
            <Loader2 className="size-4 shrink-0 animate-spin text-brand" />
          )}
          <span className="shrink-0 font-medium text-foreground">
            {protoLabel} · {dirLabel}
          </span>
          {banner.fileName && (
            <span className="truncate font-mono text-muted-foreground">{banner.fileName}</span>
          )}
          {banner.fileCount && banner.fileCount > 1 && (
            <span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">
              ({banner.fileIndex ?? 1}/{banner.fileCount})
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {!isError && !isDone && !isCancelled && (
            <span className="tabular-nums text-[11px] text-muted-foreground">
              {fmtBytes(banner.bytesDone)}
              {banner.bytesTotal ? ` / ${fmtBytes(banner.bytesTotal)}` : ''}
              {banner.bytesPerSec ? ` · ${fmtBytes(banner.bytesPerSec)}/s` : ''}
              {` · ${pct}%`}
            </span>
          )}
          {isError && (
            <span className="max-w-[260px] truncate text-danger">
              {banner.error || (isZh ? '传输失败' : 'Transfer failed')}
            </span>
          )}
          <button
            type="button"
            onClick={() => void handleCancelActive()}
            className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-hover hover:text-foreground"
            aria-label={isZh ? '关闭或取消传输' : 'Dismiss or cancel transfer'}
          >
            <X className="size-3.5" />
          </button>
        </div>
      </div>

      {!isError && !isDone && !isCancelled && (
        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-surface-3">
          <div
            className="h-full rounded-full bg-brand transition-[width] duration-200"
            style={{ width: `${Math.max(4, pct)}%` }}
          />
        </div>
      )}
    </div>
  )
}

export default InbandTransferBar
