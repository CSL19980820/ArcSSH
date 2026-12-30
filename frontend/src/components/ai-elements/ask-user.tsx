import { useEffect, useMemo, useRef, useState } from 'react'
import { PromptAction, PromptTimer } from '@/components/ai-elements/prompt-controls'
import { ArrowLeft, ArrowRight, Check, Sparkles, X } from '@/components/icons'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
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
  const [pending, setPending] = useState<'skip' | 'submit' | null>(null)
  const busy = pending !== null
  const [errorMsg, setErrorMsg] = useState('')
  const bodyRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setStepIndex(0)
    setDrafts({})
    setErrorMsg('')
  }, [req.requestId])

  const safeIndex = questions.length > 0 ? Math.min(stepIndex, questions.length - 1) : 0

  useEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0
    }
  }, [req.requestId, safeIndex])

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
    setPending(cancelled ? 'skip' : 'submit')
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
      setPending(null)
    }
  }

  const headerTitle = req.title?.trim() || currentQ.header?.trim() || t('ai.askUserTitle')
  const hasPrev = safeIndex > 0
  const hasNext = safeIndex < questions.length - 1

  return (
    <div className="@container flex max-h-[52vh] flex-col overflow-hidden rounded-lg border border-line bg-surface-1 text-sm shadow-[var(--shadow-card)]">
      {/* 固定顶栏：标题、题号与倒计时 */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-3">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 font-medium text-foreground">
          <Sparkles className="size-4 shrink-0 text-brand" aria-hidden="true" />
          <span className="truncate text-base font-semibold" title={headerTitle}>
            {headerTitle}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {isMultiQuestion && (
            <Badge variant="outline" className="h-5 px-1.5 text-sm tabular-nums">
              {safeIndex + 1}/{questions.length}
            </Badge>
          )}
          <PromptTimer expiresAt={req.expiresAt} />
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
                aria-current={active ? 'step' : undefined}
                onClick={() => setStepIndex(idx)}
                className={cn(
                  'inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                  active
                    ? 'border-brand/55 bg-selected font-medium text-foreground'
                    : 'border-transparent bg-surface-2/70 text-muted-foreground hover:bg-hover hover:text-foreground'
                )}
              >
                {answered ? (
                  <Check className="size-3.5 shrink-0 text-success" />
                ) : (
                  <span className="w-3.5 text-center text-sm text-muted-foreground tabular-nums">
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
          <div className="min-w-0 flex-1 text-base font-medium text-foreground [overflow-wrap:anywhere]">
            {currentQ.question}
          </div>
          <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-sm">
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
                  aria-pressed={selected}
                  disabled={busy}
                  onClick={() => toggleOption(opt.label)}
                  className={cn(
                    'flex w-full items-start gap-2 rounded-md border px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                    selected
                      ? 'border-brand/60 bg-brand/10 text-foreground'
                      : 'border-line-subtle bg-surface-2/55 text-foreground hover:border-line hover:bg-hover'
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'mt-px inline-flex size-4 shrink-0 items-center justify-center border text-sm tabular-nums',
                      isMultiSelect ? 'rounded-sm' : 'rounded-full',
                      selected ? 'border-brand bg-brand text-brand-foreground' : 'border-line-strong text-muted-foreground'
                    )}
                  >
                    {selected ? <Check weight="bold" className="size-3" /> : !isMultiSelect && idx + 1}
                  </span>
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                    <span className="block text-base font-medium">{opt.label}</span>
                    {opt.description && (
                      <span className="mt-0.5 block text-sm leading-snug text-muted-foreground">
                        {opt.description}
                      </span>
                    )}
                  </span>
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
            className="h-8 text-base"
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
        <div className="shrink-0 border-t border-danger/25 bg-[var(--status-danger-bg)] px-3 py-1.5 text-sm text-danger">
          {errorMsg}
        </div>
      )}

      {/* 换题时保留右侧操作组 */}
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line-subtle px-3 py-2">
        {isMultiQuestion && (
          <div className="mr-auto flex items-center gap-1">
            <span className="mr-1 hidden text-sm text-muted-foreground tabular-nums @[490px]:inline">
              {t('ai.askUserAnsweredCount', { done: answeredCount, total: questions.length })}
            </span>
            <Button
              size="lg"
              variant="ghost"
              aria-label={t('ai.askUserPrev')}
              title={t('ai.askUserPrev')}
              disabled={busy || !hasPrev}
              onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
              className="px-2"
            >
              <ArrowLeft aria-hidden="true" />
              <span className="hidden @[400px]:inline">{t('ai.askUserPrev')}</span>
            </Button>
            <Button
              size="lg"
              variant="ghost"
              aria-label={t('ai.askUserNext')}
              title={t('ai.askUserNext')}
              disabled={busy || !hasNext}
              onClick={() => setStepIndex((i) => Math.min(questions.length - 1, i + 1))}
              className="px-2"
            >
              <ArrowRight aria-hidden="true" />
              <span className="hidden @[400px]:inline">{t('ai.askUserNext')}</span>
            </Button>
          </div>
        )}
        <div className="flex shrink-0 items-center gap-2">
          <PromptAction
            icon={X}
            variant="outline"
            disabled={busy}
            pending={pending === 'skip'}
            onClick={() => void handleSubmit(true)}
          >
            {t('ai.askUserSkip')}
          </PromptAction>
          <PromptAction
            icon={Check}
            disabled={busy || !anyAnswered}
            pending={pending === 'submit'}
            onClick={() => void handleSubmit(false)}
          >
            {t('ai.askUserSubmit')}
          </PromptAction>
        </div>
      </div>
    </div>
  )
}
