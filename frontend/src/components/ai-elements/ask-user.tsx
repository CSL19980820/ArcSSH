import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronRight, Clock, Loader2, Sparkles, X } from '@/components/icons'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import type { AiQuestionAnswer, AiQuestionRequest, AiQuestionResponse } from '@/types/arcssh'

interface AskUserCardProps {
  req: AiQuestionRequest
  onRespond: (resp: AiQuestionResponse) => Promise<void>
}

interface DraftAnswerState {
  selected: string[]
  customText: string
}

export function AskUserCard({ req, onRespond }: AskUserCardProps) {
  const { t } = useI18n()
  const questions = req.questions ?? []
  const [stepIndex, setStepIndex] = useState(0)
  const [drafts, setDrafts] = useState<Record<string, DraftAnswerState>>({})
  const [busy, setBusy] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const bodyRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setStepIndex(0)
    setDrafts({})
    setErrorMsg('')
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [req.requestId])

  const safeIndex = questions.length > 0 ? Math.min(stepIndex, questions.length - 1) : 0

  useEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0
    }
  }, [req.requestId, safeIndex])

  const remainSec = Math.max(0, Math.ceil((req.expiresAt - now) / 1000))
  const urgent = remainSec <= 30

  const isQuestionAnswered = (qId: string): boolean => {
    const d = drafts[qId]
    if (!d) return false
    return d.selected.length > 0 || d.customText.trim().length > 0
  }

  const answeredCount = useMemo(
    () => questions.filter((q) => isQuestionAnswered(q.id)).length,
    [questions, drafts]
  )
  const anyAnswered = answeredCount > 0

  if (questions.length === 0) return null

  const isMultiQuestion = questions.length > 1
  const currentQ = questions[safeIndex]
  const currentDraft = drafts[currentQ.id] ?? { selected: [], customText: '' }
  const isMultiSelect = Boolean(currentQ.multiSelect)
  const allowCustom = currentQ.allowCustom !== false

  const toggleOption = (label: string) => {
    setErrorMsg('')
    setDrafts((prev) => {
      const cur = prev[currentQ.id] ?? { selected: [], customText: '' }
      let nextSelected: string[]
      if (isMultiSelect) {
        nextSelected = cur.selected.includes(label)
          ? cur.selected.filter((x) => x !== label)
          : [...cur.selected, label]
      } else {
        nextSelected = cur.selected.includes(label) ? [] : [label]
      }
      return {
        ...prev,
        [currentQ.id]: { ...cur, selected: nextSelected }
      }
    })
  }

  const updateCustomText = (value: string) => {
    setErrorMsg('')
    setDrafts((prev) => {
      const cur = prev[currentQ.id] ?? { selected: [], customText: '' }
      return {
        ...prev,
        [currentQ.id]: { ...cur, customText: value }
      }
    })
  }

  const handleSubmit = async (cancelled: boolean) => {
    if (busy) return
    setBusy(true)
    setErrorMsg('')
    try {
      const answers: AiQuestionAnswer[] = cancelled
        ? []
        : questions.map((q) => {
            const d = drafts[q.id]
            return {
              questionId: q.id,
              selected: d?.selected ?? [],
              customText: d?.customText.trim() || undefined
            }
          })
      await onRespond({
        requestId: req.requestId,
        cancelled,
        answers
      })
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const headerTitle = req.title?.trim() || currentQ.header?.trim() || t('ai.askUserTitle')
  const hasPrev = safeIndex > 0
  const hasNext = safeIndex < questions.length - 1

  return (
    <div className="flex max-h-[52vh] flex-col overflow-hidden rounded-xl border border-brand/40 bg-surface-1 text-sm shadow-[var(--shadow-card)]">
      {/* 固定顶栏：标题、题号与倒计时 */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-line-subtle bg-surface-2/45 px-3">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 font-medium text-foreground">
          <Sparkles className="size-3.5 shrink-0 text-brand" />
          <span className="truncate text-xs font-semibold" title={headerTitle}>
            {headerTitle}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {isMultiQuestion && (
            <Badge variant="outline" className="h-5 px-1.5 font-mono text-[10px] tabular-nums">
              {safeIndex + 1}/{questions.length}
            </Badge>
          )}
          <Badge
            variant={urgent ? 'warning' : 'secondary'}
            className="h-5 gap-1 px-1.5 font-mono text-[10px] tabular-nums"
          >
            <Clock className="size-2.5" />
            <span>{remainSec}s</span>
          </Badge>
        </div>
      </div>

      {/* 多题单行步骤条：固定高度不折行，支持横向轻滚 */}
      {isMultiQuestion && (
        <div className="flex h-8 shrink-0 items-center gap-1 overflow-x-auto border-b border-line-subtle bg-surface-1 px-2.5">
          {questions.map((q, idx) => {
            const active = idx === safeIndex
            const answered = isQuestionAnswered(q.id)
            return (
              <button
                key={q.id}
                type="button"
                onClick={() => setStepIndex(idx)}
                className={cn(
                  'inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2 text-[11px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                  active
                    ? 'border-brand/55 bg-selected font-medium text-foreground'
                    : 'border-transparent bg-surface-2/70 text-muted-foreground hover:bg-hover hover:text-foreground'
                )}
              >
                {answered ? (
                  <Check className="size-3 shrink-0 text-success" />
                ) : (
                  <span className="font-mono text-[10px] text-subtle-foreground tabular-nums">
                    {idx + 1}
                  </span>
                )}
                <span className="max-w-28 truncate">
                  {q.header?.trim() || q.question}
                </span>
              </button>
            )
          })}
        </div>
      )}

      {/* 中间独立滚动内容区：多题严格锁高，单题限高内滚，底栏始终不跳动 */}
      <div
        ref={bodyRef}
        className={cn(
          'min-h-0 space-y-2.5 overflow-y-auto px-3 py-2.5',
          isMultiQuestion ? 'h-[208px] flex-initial' : 'min-h-[120px] max-h-[220px]'
        )}
      >
        {/* 题干与单/多选标识 */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1 text-[13px] leading-snug font-medium text-foreground">
            {currentQ.question}
          </div>
          <Badge variant="outline" className="mt-0.5 shrink-0 px-1.5 py-0 text-[10px]">
            {isMultiSelect ? t('ai.askUserMulti') : t('ai.askUserSingle')}
          </Badge>
        </div>

        {/* 选项列表 */}
        {currentQ.options.length > 0 && (
          <div className="space-y-1.5">
            {currentQ.options.map((opt, idx) => {
              const selected = currentDraft.selected.includes(opt.label)
              return (
                <button
                  key={`${currentQ.id}-${opt.label}-${idx}`}
                  type="button"
                  disabled={busy}
                  onClick={() => toggleOption(opt.label)}
                  className={cn(
                    'flex w-full items-start gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                    selected
                      ? 'border-brand/60 bg-selected/90 text-foreground'
                      : 'border-line-subtle bg-surface-2/55 text-foreground hover:border-line hover:bg-hover'
                  )}
                >
                  <div className="mt-0.5 flex shrink-0 items-center">
                    {isMultiSelect ? (
                      <Checkbox checked={selected} tabIndex={-1} aria-hidden="true" />
                    ) : (
                      <span
                        className={cn(
                          'inline-flex size-4 items-center justify-center rounded-full border font-mono text-[10px] tabular-nums transition-colors',
                          selected
                            ? 'border-brand bg-brand font-semibold text-brand-foreground'
                            : 'border-line-strong text-muted-foreground'
                        )}
                      >
                        {idx + 1}
                      </span>
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium leading-snug">{opt.label}</div>
                    {opt.description && (
                      <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
                        {opt.description}
                      </div>
                    )}
                  </div>
                  {selected && !isMultiSelect && (
                    <Check className="mt-0.5 size-3.5 shrink-0 text-brand" />
                  )}
                </button>
              )
            })}
          </div>
        )}

        {/* 自定义自由回答输入 */}
        {allowCustom && (
          <Input
            value={currentDraft.customText}
            disabled={busy}
            onChange={(e) => updateCustomText(e.target.value)}
            placeholder={t('ai.askUserCustomPlaceholder')}
            className="h-8 text-xs"
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && anyAnswered) {
                e.preventDefault()
                void handleSubmit(false)
              }
            }}
          />
        )}
      </div>

      {/* 固定报错区（有错才现，不藏在滚动区底部） */}
      {errorMsg && (
        <div className="shrink-0 border-t border-danger/25 bg-[var(--status-danger-bg)] px-3 py-1.5 text-xs text-danger">
          {errorMsg}
        </div>
      )}

      {/* 固定锚定操作栏：高度与按钮位置跨题完全一致 */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-t border-line-subtle bg-surface-2/45 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void handleSubmit(true)}
            className="h-7 px-2 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3.5" />
            <span>{t('ai.askUserSkip')}</span>
          </Button>
          {isMultiQuestion && (
            <span className="truncate font-mono text-[11px] text-subtle-foreground tabular-nums">
              {t('ai.askUserAnsweredCount', { done: answeredCount, total: questions.length })}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {isMultiQuestion && (
            <>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy || !hasPrev}
                onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
                className="h-7 px-2.5"
              >
                <ChevronRight className="size-3.5 rotate-180" />
                <span>{t('ai.askUserPrev')}</span>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy || !hasNext}
                onClick={() => setStepIndex((i) => Math.min(questions.length - 1, i + 1))}
                className="h-7 px-2.5"
              >
                <span>{t('ai.askUserNext')}</span>
                <ChevronRight className="size-3.5" />
              </Button>
            </>
          )}
          <Button
            type="button"
            size="sm"
            disabled={busy || !anyAnswered}
            onClick={() => void handleSubmit(false)}
            className="h-7 px-3"
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
            <span>{t('ai.askUserSubmit')}</span>
          </Button>
        </div>
      </div>
    </div>
  )
}
