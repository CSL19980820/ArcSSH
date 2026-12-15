import React, { useEffect, useRef } from 'react'
import { AlertTriangle, Check } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { AppModal } from '@/components/ui/app-dialog'
import { useI18n } from '@/lib/i18n'
import type { InputCompatIssue } from '@/lib/inputCompat'

export interface InputCompatDialogProps {
  open: boolean
  rawText: string
  fixedText: string
  issues: InputCompatIssue[]
  onUseAscii: () => void
  onKeepOriginal: () => void
  onCancel: () => void
}

function describeChar(ch: string, isZh: boolean): string {
  if (ch === '\u3000') return isZh ? '全角空格' : 'IDEOGRAPHIC SPACE'
  if (ch === '\u00a0') return isZh ? '不间断空格' : 'NBSP'
  return ch
}

export const InputCompatDialog: React.FC<InputCompatDialogProps> = ({
  open,
  rawText,
  fixedText,
  issues,
  onUseAscii,
  onKeepOriginal,
  onCancel
}) => {
  const { isZh } = useI18n()
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null)

  // 安全默认：打开后将初始焦点落在“取消”上，避免误敲回车/空格直接改写或发送
  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      cancelBtnRef.current?.focus()
    }, 30)
    return () => window.clearTimeout(timer)
  }, [open])

  // 合并相同码点展示，避免长粘贴刷屏
  const distinctIssues = React.useMemo(() => {
    const map = new Map<string, InputCompatIssue & { count: number }>()
    for (const issue of issues) {
      const prev = map.get(issue.codePointHex)
      if (prev) {
        prev.count += 1
      } else {
        map.set(issue.codePointHex, { ...issue, count: 1 })
      }
    }
    return Array.from(map.values())
  }, [issues])

  return (
    <AppModal
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel()
      }}
      title={isZh ? '检测到全角误触符号' : 'Fullwidth Punctuation Detected'}
      description={
        isZh
          ? '以下符号位于引号或转义外，可能被远端 Shell 视为非法参数（确认仅发送文本，不会代发回车）'
          : 'Unquoted fullwidth symbols detected. Confirmation sends text only without Enter.'
      }
      icon={<AlertTriangle className="size-4" />}
      tone="warning"
      size="md"
      footerLeft={
        <span className="text-[11px] text-muted-foreground tabular-nums">
          {isZh ? `共 ${issues.length} 处` : `${issues.length} occurrences`}
        </span>
      }
      footerRight={
        <>
          <Button
            ref={cancelBtnRef}
            variant="ghost"
            size="sm"
            onClick={onCancel}
            autoFocus
          >
            {isZh ? '取消' : 'Cancel'}
          </Button>
          <Button variant="secondary" size="sm" onClick={onKeepOriginal}>
            {isZh ? '保留原样' : 'Keep Original'}
          </Button>
          <Button variant="default" size="sm" onClick={onUseAscii}>
            <Check className="mr-1 size-3.5" />
            {isZh ? '改用 ASCII' : 'Use ASCII'}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-xs">
        <div className="flex flex-wrap gap-1.5">
          {distinctIssues.map((item) => (
            <div
              key={item.codePointHex}
              className="inline-flex items-center gap-1.5 rounded-md border border-warning/30 bg-warning/10 px-2 py-1"
            >
              <code className="rounded bg-surface-1 px-1 py-0.5 font-mono text-foreground">
                {describeChar(item.original, isZh)}
              </code>
              <span className="font-mono text-[11px] text-warning">{item.codePointHex}</span>
              <span className="text-muted-foreground">→</span>
              <code className="rounded bg-surface-1 px-1 py-0.5 font-mono text-foreground">
                {item.replacement === ' ' ? 'SPACE' : item.replacement}
              </code>
              <span className="text-muted-foreground">
                {isZh ? item.labelZh : item.labelEn}
                {item.count > 1 ? ` ×${item.count}` : ''}
              </span>
            </div>
          ))}
        </div>

        <div className="space-y-2">
          <div>
            <div className="mb-1 text-[11px] font-medium text-muted-foreground">
              {isZh ? '原输入内容' : 'Original'}
            </div>
            <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-md border border-line-subtle bg-surface-1 px-2.5 py-2 font-mono text-[12px] text-foreground">
              {rawText}
            </pre>
          </div>
          <div>
            <div className="mb-1 text-[11px] font-medium text-brand">
              {isZh ? '替换为 ASCII 后' : 'ASCII Converted'}
            </div>
            <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-md border border-brand/30 bg-brand/5 px-2.5 py-2 font-mono text-[12px] text-foreground">
              {fixedText}
            </pre>
          </div>
        </div>
      </div>
    </AppModal>
  )
}

export default InputCompatDialog
