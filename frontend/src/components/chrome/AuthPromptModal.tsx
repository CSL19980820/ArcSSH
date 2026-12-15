import { useEffect, useState, type FormEvent } from 'react'
import { toast } from 'sonner'
import { Eye, EyeOff, KeyRound, Lock, ShieldCheck } from '@/components/icons'
import { backendApi } from '@/api/backend'
import { useI18n } from '@/lib/i18n'
import { useUiStore } from '@/stores/uiStore'
import type { AuthPromptChallenge } from '@/types/arcssh'
import { AppModal } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SectionCard, SettingRow } from '@/components/ui/surface'

function resolvePromptHeading(
  title: string,
  isFido: boolean,
  isZh: boolean
): { heading: string; icon: 'password' | 'key' | 'otp' } {
  if (isFido) {
    return {
      heading: isZh ? '硬件安全密钥确认 (FIDO2)' : 'Security Key Verification (FIDO2)',
      icon: 'key'
    }
  }
  const lower = title.trim().toLowerCase()
  if (lower === 'password') {
    return { heading: '请输入登录密码', icon: 'password' }
  }
  if (lower === 'passphrase') {
    return { heading: '请输入私钥口令', icon: 'key' }
  }
  return { heading: '交互式二次验证', icon: 'otp' }
}

function isFidoTouchOnlyPrompt(promptText: string): boolean {
  const lower = promptText.toLowerCase()
  const asksSecret =
    lower.includes('pin') ||
    lower.includes('passphrase') ||
    lower.includes('password') ||
    lower.includes('口令') ||
    lower.includes('密码')
  const asksTouch =
    lower.includes('touch') ||
    lower.includes('presence') ||
    lower.includes('tap') ||
    lower.includes('confirm') ||
    lower.includes('触摸') ||
    lower.includes('轻按')
  return asksTouch && !asksSecret
}

function AuthPromptModalInner({ challenge }: { challenge: AuthPromptChallenge }) {
  const { isZh } = useI18n()
  const shiftAuthPrompt = useUiStore((s) => s.shiftAuthPrompt)
  const fidoMeta = useUiStore((s) => s.fidoPromptsById[challenge.challengeId])
  const isFido = Boolean(fidoMeta)

  const questions = challenge.questions?.length
    ? challenge.questions
    : [{ prompt: fidoMeta?.prompt || '请输入验证凭据', echo: false }]

  const fidoPromptText = fidoMeta?.prompt || challenge.instruction || questions[0]?.prompt || ''
  const touchOnly = isFido && isFidoTouchOnlyPrompt(fidoPromptText)

  const [answers, setAnswers] = useState<string[]>(() => questions.map(() => ''))
  const [visibleMap, setVisibleMap] = useState<Record<number, boolean>>({})
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    const qs = challenge.questions?.length
      ? challenge.questions
      : [{ prompt: fidoMeta?.prompt || '请输入验证凭据', echo: false }]
    setAnswers(qs.map(() => ''))
    setVisibleMap({})
    setSubmitting(false)
  }, [challenge.challengeId, fidoMeta?.prompt])

  const { heading, icon } = resolvePromptHeading(challenge.title || '', isFido, isZh)
  const targetHost = fidoMeta?.host || challenge.host
  const targetUser = fidoMeta?.username || challenge.username
  const targetPort = fidoMeta?.port || challenge.port || 22
  const targetLabel = targetHost ? `${targetUser ? `${targetUser}@` : ''}${targetHost}:${targetPort}` : ''

  const handleRespond = async (accept: boolean) => {
    if (submitting) return
    setSubmitting(true)
    try {
      if (isFido) {
        await backendApi.respondFidoAskpass(
          challenge.challengeId,
          accept ? (answers[0] ?? '') : '',
          !accept
        )
      } else {
        await backendApi.respondAuthPrompt(
          challenge.challengeId,
          accept ? answers : [],
          accept
        )
      }
      shiftAuthPrompt(challenge.challengeId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
      shiftAuthPrompt(challenge.challengeId)
    } finally {
      setSubmitting(false)
    }
  }

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    void handleRespond(true)
  }

  const iconNode =
    icon === 'key' ? (
      <KeyRound className="size-4" />
    ) : icon === 'password' ? (
      <Lock className="size-4" />
    ) : (
      <ShieldCheck className="size-4" />
    )

  return (
    <AppModal
      open
      title={heading}
      description={targetLabel}
      icon={iconNode}
      size="sm"
      showCloseButton={false}
      preventOutsideClose
      onEscapeKeyDown={(e) => {
        e.preventDefault()
        void handleRespond(false)
      }}
      footerRight={
        <>
          <Button
            type="button"
            variant="secondary"
            size="lg"
            disabled={submitting}
            onClick={() => void handleRespond(false)}
          >
            取消连接
          </Button>
          <Button type="submit" form="auth-prompt-form" size="lg" disabled={submitting}>
            {submitting
              ? isZh
                ? '验证中...'
                : 'Verifying...'
              : touchOnly
                ? isZh
                  ? '我已触摸确认'
                  : 'Confirm Touch'
                : isZh
                  ? '提交验证'
                  : 'Submit'}
          </Button>
        </>
      }
    >
      <form id="auth-prompt-form" onSubmit={handleSubmit} className="space-y-3">
        {(challenge.instruction || isFido) && (
          <div className="rounded-lg bg-group px-3 py-2 text-sm leading-relaxed text-foreground whitespace-pre-wrap">
            {isFido
              ? touchOnly
                ? isZh
                  ? `请触摸或轻按您的硬件安全密钥，然后点击确认：${fidoPromptText}`
                  : `Touch your security key, then confirm: ${fidoPromptText}`
                : fidoPromptText || challenge.instruction
              : challenge.instruction}
          </div>
        )}

        {!touchOnly && (
          <SectionCard padding="none">
            {questions.map((q, idx) => {
            const isHidden = !q.echo && !visibleMap[idx]
            return (
              <SettingRow
                key={idx}
                label={q.prompt || `验证项 ${idx + 1}`}
                controlClassName="w-48 shrink-0"
              >
                <div className="relative w-full">
                  <Input
                    type={isHidden ? 'password' : 'text'}
                    value={answers[idx] ?? ''}
                    onChange={(e) => {
                      const val = e.target.value
                      setAnswers((prev) => prev.map((item, i) => (i === idx ? val : item)))
                    }}
                    autoFocus={idx === 0}
                    autoComplete="off"
                    className={!q.echo ? 'pr-8 font-mono' : 'font-mono'}
                  />
                  {!q.echo && (
                    <button
                      type="button"
                      tabIndex={-1}
                      onClick={() =>
                        setVisibleMap((prev) => ({ ...prev, [idx]: !prev[idx] }))
                      }
                      className="absolute right-1 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
                      aria-label={visibleMap[idx] ? '隐藏输入' : '显示输入'}
                    >
                      {visibleMap[idx] ? (
                        <EyeOff className="size-3.5" />
                      ) : (
                        <Eye className="size-3.5" />
                      )}
                    </button>
                  )}
                </div>
              </SettingRow>
            )
          })}
        </SectionCard>
        )}
      </form>
    </AppModal>
  )
}

export function AuthPromptModal() {
  const current = useUiStore((s) => s.authPromptQueue[0] ?? null)
  if (!current) return null
  return <AuthPromptModalInner challenge={current} />
}

export default AuthPromptModal
