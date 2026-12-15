import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Edit3,
  Eye,
  ListChecks,
  ShieldAlert,
  WrapText
} from '@/components/icons'
import { useUiStore } from '@/stores/uiStore'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'

const PREVIEW_COLLAPSED_LINES = 8
const LINE_BY_LINE_DELAY_MS = 50

const DANGER_TOKEN_REGEX =
  /(\brm\s+-[^\s]*[rf][^\s]*|\brm\s+|--no-preserve-root|\bshutdown\b|\breboot\b|\bpoweroff\b|\bhalt\b|\binit\s+[06]\b|\bmkfs(?:\.[a-z0-9]+)?\b|\bdd\s+if=|\bdrop\s+(?:database|table|schema)\b|\btruncate\s+table\b|\bdelete\s+from\b|\bchmod\s+-R\s+777\b|\bchown\s+-R\b|\bkill\s+-9\b|\bpkill\b|\bsystemctl\s+(?:stop|disable|restart)\b|>\s*\/dev\/(?:sd|vd|nvme|hd)[a-z0-9]*|:\(\)\s*\{)/gi

export function detectDangerousKeywords(text: string): string[] {
  const found = new Set<string>()
  const re = new RegExp(DANGER_TOKEN_REGEX.source, 'gi')
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const token = m[0].trim()
    if (token) found.add(token)
    if (found.size >= 6) break
  }
  return Array.from(found)
}

function renderHighlightedLine(line: string) {
  if (!line) return <span>&nbsp;</span>
  const re = new RegExp(DANGER_TOKEN_REGEX.source, 'gi')
  const parts: Array<{ text: string; danger: boolean }> = []
  let lastIdx = 0
  let match: RegExpExecArray | null

  while ((match = re.exec(line)) !== null) {
    const start = match.index
    if (start > lastIdx) {
      parts.push({ text: line.slice(lastIdx, start), danger: false })
    }
    parts.push({ text: match[0], danger: true })
    lastIdx = start + match[0].length
    if (match[0].length === 0) break
  }
  if (lastIdx < line.length) {
    parts.push({ text: line.slice(lastIdx), danger: false })
  }

  return parts.map((part, idx) =>
    part.danger ? (
      <mark
        key={idx}
        className="rounded-sm bg-[var(--status-danger-bg)] px-0.5 font-semibold text-danger"
      >
        {part.text}
      </mark>
    ) : (
      <Fragment key={idx}>{part.text}</Fragment>
    )
  )
}

function mergeToSingleLine(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const chunks: string[] = []
  for (const raw of lines) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (trimmed.endsWith('\\')) {
      const stripped = trimmed.slice(0, -1).trimEnd()
      if (stripped) chunks.push(stripped)
    } else {
      chunks.push(trimmed)
    }
  }
  return chunks.join(' ')
}

function sendLinesThrottled(text: string, onDeliver: (chunk: string) => void): void {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')
  const hasTrailingNewline = normalized.endsWith('\n')
  const items = hasTrailingNewline ? lines.slice(0, -1) : lines
  if (items.length === 0) return

  items.forEach((line, idx) => {
    const isLast = idx === items.length - 1
    const chunk = isLast && !hasTrailingNewline ? line : `${line}\n`
    if (!chunk) return
    if (idx === 0) {
      onDeliver(chunk)
    } else {
      window.setTimeout(() => {
        onDeliver(chunk)
      }, idx * LINE_BY_LINE_DELAY_MS)
    }
  })
}

export function MultiLinePasteDialog() {
  const request = useUiStore((s) => s.pasteConfirm)
  if (!request) return null
  return <MultiLinePasteDialogBody />
}

function MultiLinePasteDialogBody() {
  const request = useUiStore((s) => s.pasteConfirm)
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draftText, setDraftText] = useState(() => request?.text ?? '')

  useEffect(() => {
    setDraftText(request?.text ?? '')
    setExpanded(false)
    setEditing(false)
    const id = requestAnimationFrame(() => {
      cancelBtnRef.current?.focus()
    })
    return () => cancelAnimationFrame(id)
  }, [request])

  const lines = useMemo(() => {
    return draftText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  }, [draftText])

  const dangerousHits = useMemo(() => detectDangerousKeywords(draftText), [draftText])

  if (!request) return null

  const hasDanger = dangerousHits.length > 0
  const hasMoreLines = lines.length > PREVIEW_COLLAPSED_LINES
  const visibleLines = expanded ? lines : lines.slice(0, PREVIEW_COLLAPSED_LINES)
  const lineCount = lines.length
  const isModified = draftText !== request.text

  const handleCancel = () => {
    useUiStore.getState().resolvePasteConfirm(false)
  }

  const handleConfirmCurrent = () => {
    const current = useUiStore.getState().pasteConfirm
    useUiStore.setState({ pasteConfirm: null })
    if (!current) return
    if (draftText) {
      current.onConfirm(draftText)
    } else {
      current.onCancel?.()
    }
  }

  const handleSendLineByLine = () => {
    const current = useUiStore.getState().pasteConfirm
    useUiStore.setState({ pasteConfirm: null })
    if (!current) return
    if (draftText) {
      sendLinesThrottled(draftText, current.onConfirm)
    } else {
      current.onCancel?.()
    }
  }

  const handleMergeSingleLine = () => {
    const current = useUiStore.getState().pasteConfirm
    useUiStore.setState({ pasteConfirm: null })
    if (!current) return
    const merged = mergeToSingleLine(draftText)
    if (merged) {
      current.onConfirm(merged)
    } else {
      current.onCancel?.()
    }
  }

  return (
    <AppModal
      open
      onOpenChange={(open) => {
        if (!open) handleCancel()
      }}
      title={hasDanger ? '检测到高危多行粘贴' : '确认粘贴多行内容'}
      description={
        <span className="inline-flex flex-wrap items-center gap-1.5 tabular-nums">
          <span>共 {lineCount} 行</span>
          {isModified && (
            <span className="rounded-sm bg-selected px-1.5 text-xs text-foreground">已修改</span>
          )}
          {request.targetLabel && <span>· 目标：{request.targetLabel}</span>}
          {request.isProduction && (
            <span className="shrink-0 whitespace-nowrap rounded-sm bg-[var(--status-danger-bg)] px-1.5 text-xs font-medium text-danger">
              生产
            </span>
          )}
        </span>
      }
      icon={
        hasDanger ? (
          <ShieldAlert className="size-4" />
        ) : (
          <AlertTriangle className="size-4" />
        )
      }
      tone={hasDanger || request.isProduction ? 'danger' : 'warning'}
      size="lg"
      footerLeft={
        hasDanger ? (
          <span
            title={
              request.isProduction
                ? '生产主机含高危指令，请核对后再发送'
                : '含高危指令，请核对后再发送'
            }
            className="min-w-0 truncate text-xs font-medium text-danger sm:text-sm"
          >
            {request.isProduction ? '生产主机含高危指令，请核对后发送' : '含高危指令，请核对后发送'}
          </span>
        ) : request.isProduction ? (
          <span
            title="目标含生产主机，请核对内容"
            className="min-w-0 truncate text-xs font-medium text-danger sm:text-sm"
          >
            目标含生产主机，请核对内容
          </span>
        ) : undefined
      }
      footerRight={
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <Button ref={cancelBtnRef} variant="secondary" size="md" onClick={handleCancel}>
            取消
          </Button>
          <Button
            variant="secondary"
            size="md"
            disabled={!draftText}
            title="移除换行与续行符，合并为单行命令后发送"
            onClick={handleMergeSingleLine}
          >
            <WrapText className="size-3.5" />
            <span>合并单行</span>
          </Button>
          <Button
            variant="secondary"
            size="md"
            disabled={!draftText}
            title="按每行 50ms 间隔逐行发送，防止网络设备或老旧终端丢字符"
            onClick={handleSendLineByLine}
          >
            <ListChecks className="size-3.5" />
            <span>逐行发送</span>
          </Button>
          <Button
            variant={hasDanger ? 'destructive' : 'default'}
            size="md"
            disabled={!draftText}
            onClick={handleConfirmCurrent}
          >
            粘贴并执行
          </Button>
        </div>
      }
    >
      <div className="space-y-2.5">
        <div className="flex items-center justify-end gap-1.5">
          {isModified && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setDraftText(request.text)}
            >
              还原原文
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            size="xs"
            onClick={() => setEditing((v) => !v)}
          >
            {editing ? (
              <>
                <Eye className="size-3.5" />
                <span>高亮预览</span>
              </>
            ) : (
              <>
                <Edit3 className="size-3.5" />
                <span>原地编辑</span>
              </>
            )}
          </Button>
        </div>

        <div className="overflow-hidden rounded-lg border border-line-subtle bg-terminal">
          {editing ? (
            <textarea
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
              spellCheck={false}
              rows={Math.min(14, Math.max(6, lines.length + 1))}
              className="block max-h-72 w-full resize-y bg-transparent p-3 font-mono text-sm leading-relaxed text-foreground outline-none"
            />
          ) : (
            <>
              <div className="max-h-60 overflow-auto p-3 font-mono text-sm leading-relaxed">
                {visibleLines.map((line, index) => (
                  <div key={index} className="flex gap-3">
                    <span className="min-w-8 shrink-0 select-none text-right text-xs text-subtle-foreground tabular-nums">
                      {index + 1}
                    </span>
                    <span className="min-w-0 flex-1 whitespace-pre-wrap break-all text-foreground">
                      {renderHighlightedLine(line)}
                    </span>
                  </div>
                ))}
              </div>
              {hasMoreLines && (
                <button
                  type="button"
                  onClick={() => setExpanded((v) => !v)}
                  className="flex h-7 w-full items-center justify-center gap-1 border-t border-line-subtle bg-surface-1 text-xs text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
                >
                  {expanded ? (
                    <>
                      <ChevronUp className="size-3.5" />
                      <span>收起预览</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown className="size-3.5" />
                      <span>展开剩余 {lines.length - PREVIEW_COLLAPSED_LINES} 行</span>
                    </>
                  )}
                </button>
              )}
            </>
          )}
        </div>

        {hasDanger && (
          <div className="flex flex-wrap items-center gap-1.5">
            {dangerousHits.map((token) => (
              <span
                key={token}
                className="rounded-sm bg-[var(--status-danger-bg)] px-1.5 py-0.5 font-mono text-xs text-danger"
              >
                {token}
              </span>
            ))}
          </div>
        )}
      </div>
    </AppModal>
  )
}

export function DangerousCommandDialog() {
  const request = useUiStore((s) => s.dangerousCommandConfirm)
  if (!request) return null
  return <DangerousCommandDialogBody />
}

function DangerousCommandDialogBody() {
  const request = useUiStore((s) => s.dangerousCommandConfirm)
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null)

  const lines = useMemo(() => {
    if (!request) return []
    return request.command.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  }, [request])

  useEffect(() => {
    const id = requestAnimationFrame(() => {
      cancelBtnRef.current?.focus()
    })
    return () => cancelAnimationFrame(id)
  }, [request])

  if (!request) return null

  const handleCancel = () => {
    useUiStore.getState().resolveDangerousCommandConfirm(false)
  }

  const handleConfirm = () => {
    useUiStore.getState().resolveDangerousCommandConfirm(true)
  }

  return (
    <AppModal
      open
      onOpenChange={(open) => {
        if (!open) handleCancel()
      }}
      title={request.title || '确认执行高危命令'}
      description={
        request.targetLabel || request.isProduction ? (
          <span className="inline-flex flex-wrap items-center gap-1.5">
            {request.targetLabel && <span>目标终端：{request.targetLabel}</span>}
            {request.isProduction && (
              <span className="shrink-0 whitespace-nowrap rounded-sm bg-[var(--status-danger-bg)] px-1.5 text-xs font-medium text-danger">
                生产
              </span>
            )}
          </span>
        ) : undefined
      }
      icon={<ShieldAlert className="size-4" />}
      tone="danger"
      size="md"
      footerLeft={<span className="text-sm font-medium text-danger">命令将在目标终端立即执行</span>}
      footerRight={
        <>
          <Button ref={cancelBtnRef} variant="secondary" size="lg" onClick={handleCancel}>
            取消
          </Button>
          <Button variant="destructive" size="lg" onClick={handleConfirm}>
            确认执行
          </Button>
        </>
      }
    >
      <div className="max-h-56 overflow-auto rounded-lg border border-line-subtle bg-terminal p-3 font-mono text-sm leading-relaxed">
        {lines.map((line, index) => (
          <div key={index} className="whitespace-pre-wrap break-all text-foreground">
            {renderHighlightedLine(line)}
          </div>
        ))}
      </div>
    </AppModal>
  )
}

export function TerminalConfirmDialogs() {
  return (
    <>
      <MultiLinePasteDialog />
      <DangerousCommandDialog />
    </>
  )
}
