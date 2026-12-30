import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent
} from 'react'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import { Send, ShieldAlert, ShieldCheck, Square } from '@/components/icons'
import { Context } from '@/components/ai-elements'
import { PromptAction } from '@/components/ai-elements/prompt-controls'
import { ModelPickerBar } from '@/components/pi/ModelPickerBar'
import { Separator } from '@/components/ui/separator'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useI18n } from '@/lib/i18n'
import { modKeyLabel } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { usePiStore, type AskAiPayload, type PiChatMessage } from '@/stores/piStore'

const MAX_TERMINAL_SNIPPET_LINES = 200
const INPUT_HEIGHT_STORAGE_KEY = 'arcssh:ai-input-height'
const INPUT_MIN_HEIGHT = 64
const INPUT_MAX_HEIGHT = 300
const INPUT_DEFAULT_HEIGHT = 84
const modeButtonClass = 'inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-sm whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40 @max-[360px]/composer:gap-1 @max-[360px]/composer:px-1'

function readStoredInputHeight(): number {
  if (typeof window === 'undefined') return INPUT_DEFAULT_HEIGHT
  try {
    const raw = window.localStorage.getItem(INPUT_HEIGHT_STORAGE_KEY)
    if (!raw) return INPUT_DEFAULT_HEIGHT
    const n = Number.parseInt(raw, 10)
    if (!Number.isFinite(n)) return INPUT_DEFAULT_HEIGHT
    return Math.min(INPUT_MAX_HEIGHT, Math.max(INPUT_MIN_HEIGHT, n))
  } catch {
    return INPUT_DEFAULT_HEIGHT
  }
}

function formatAskAiPrompt(payload: AskAiPayload, isZh: boolean): string {
  const rawLines = payload.text.replace(/\r\n/g, '\n').split('\n')
  const clipped = rawLines.length > MAX_TERMINAL_SNIPPET_LINES
  const snippet = clipped
    ? rawLines.slice(-MAX_TERMINAL_SNIPPET_LINES).join('\n')
    : payload.text.trim()

  const metaParts: string[] = []
  if (payload.hostName) metaParts.push(isZh ? `主机：${payload.hostName}` : `Host: ${payload.hostName}`)
  if (payload.cwd) metaParts.push(isZh ? `目录：${payload.cwd}` : `Dir: ${payload.cwd}`)
  if (clipped) {
    metaParts.push(
      isZh
        ? `已截取最后 ${MAX_TERMINAL_SNIPPET_LINES} 行`
        : `Last ${MAX_TERMINAL_SNIPPET_LINES} lines`
    )
  }

  const header = isZh
    ? metaParts.length > 0
      ? `请分析以下终端输出（${metaParts.join(' · ')}）：`
      : '请分析以下终端输出：'
    : metaParts.length > 0
      ? `Please analyze the following terminal output (${metaParts.join(' · ')}):`
      : 'Please analyze the following terminal output:'
  return `${header}\n\`\`\`\n${snippet}\n\`\`\``
}

function buildUsageSignature(messages: PiChatMessage[]): string {
  let sig = String(messages.length)
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role !== 'assistant') continue
    if (
      m.inputTokens != null ||
      m.outputTokens != null ||
      m.totalTokens != null ||
      m.contextUsed != null ||
      m.contextSize != null ||
      m.cacheReadTokens != null ||
      m.thoughtTokens != null ||
      m.elapsedMs != null ||
      m.stepCount != null
    ) {
      sig += `|${m.id}:${m.inputTokens ?? ''}:${m.outputTokens ?? ''}:${m.totalTokens ?? ''}:${m.contextUsed ?? ''}:${m.contextSize ?? ''}:${m.cacheReadTokens ?? ''}:${m.thoughtTokens ?? ''}:${m.elapsedMs ?? ''}:${m.firstTokenMs ?? ''}:${m.stepCount ?? ''}:${m.toolCalls.length}`
    }
  }
  return sig
}

/**
 * 独立隔离的上下文用量触发器：仅在 token/context/耗时统计签名变化时重渲染，
 * 避免流式文本每增一个字就重新扫描所有消息并重绘仪表盘。
 */
const DrawerContextUsage = memo(function DrawerContextUsage({ modelId }: { modelId: string }) {
  const usageSig = usePiStore((s) => buildUsageSignature(s.messages))
  const messages = usePiStore.getState().messages
  // 依赖 usageSig 触发受控刷新，保持对流式纯文字增量 0 重渲染
  void usageSig
  return <Context messages={messages} modelId={modelId} />
})

export interface PiComposerProps {
  activeDriverId: string
  activeDriverName?: string
  activeDriverReady: boolean
  focusSignal: number
  onSendPrompt: (text: string) => Promise<void>
  onRunInLocalTerminal: (cmd: string, titleLabel: string) => void | Promise<void>
}

/**
 * 独立封装的一体化 AI 输入卡片：
 * 1. promptInput 与高度调整状态全部下沉，打字与调高对消息列表、顶栏 0 重渲染；
 * 2. 高度拖拽采用直接修改 DOM 高度、松手落盘策略，拖拽全程 0 React 重渲染。
 */
export const PiComposer = memo(function PiComposer({
  activeDriverId,
  activeDriverName,
  activeDriverReady,
  focusSignal,
  onSendPrompt,
  onRunInLocalTerminal
}: PiComposerProps) {
  const { isZh, t } = useI18n()
  const {
    allowWrites,
    models,
    modelResult,
    modelsLoading,
    selectedModel,
    selectedThinking,
    running,
    pendingAskAi,
    setSelectedModel,
    setSelectedThinking,
    saveDriverModel,
    loadModels,
    setAllowWrites,
    consumePendingAskAi,
    abortRun
  } = usePiStore(
    useShallow((s) => ({
      allowWrites: Boolean(s.config?.allowWrites),
      models: s.models,
      modelResult: s.modelResult,
      modelsLoading: s.modelsLoading,
      selectedModel: s.selectedModel,
      selectedThinking: s.selectedThinking,
      running: s.running,
      pendingAskAi: s.pendingAskAi,
      setSelectedModel: s.setSelectedModel,
      setSelectedThinking: s.setSelectedThinking,
      saveDriverModel: s.saveDriverModel,
      loadModels: s.loadModels,
      setAllowWrites: s.setAllowWrites,
      consumePendingAskAi: s.consumePendingAskAi,
      abortRun: s.abortRun
    }))
  )

  const [promptInput, setPromptInput] = useState('')
  const [modeBusy, setModeBusy] = useState(false)
  const [draggingHeight, setDraggingHeight] = useState(false)
  const inputHeightRef = useRef<number>(readStoredInputHeight())
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const dragStartRef = useRef<{ y: number; h: number } | null>(null)

  useEffect(() => {
    if (focusSignal > 0) {
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [focusSignal])

  const submitCurrent = useCallback(
    async (explicitText?: string) => {
      const target = explicitText ?? promptInput
      if (!target.trim() || running) return
      if (explicitText === undefined) {
        setPromptInput('')
      }
      await onSendPrompt(target)
    },
    [promptInput, running, onSendPrompt]
  )

  useEffect(() => {
    if (!pendingAskAi) return
    const payload = consumePendingAskAi()
    if (!payload?.text?.trim()) return
    const formatted = formatAskAiPrompt(payload, isZh)
    if (payload.autoSend && !running && activeDriverReady) {
      void onSendPrompt(formatted)
      return
    }
    setPromptInput(formatted)
    requestAnimationFrame(() => {
      inputRef.current?.focus()
    })
  }, [pendingAskAi, consumePendingAskAi, running, activeDriverReady, onSendPrompt, isZh])

  // 零重渲染拖拽调整输入框高度
  useEffect(() => {
    if (!draggingHeight) return
    const prevCursor = document.body.style.cursor
    const prevSelect = document.body.style.userSelect
    document.body.style.cursor = 'row-resize'
    document.body.style.userSelect = 'none'

    const onMove = (e: PointerEvent) => {
      const start = dragStartRef.current
      if (!start) return
      const next = Math.min(
        INPUT_MAX_HEIGHT,
        Math.max(INPUT_MIN_HEIGHT, Math.round(start.h - (e.clientY - start.y)))
      )
      if (next !== inputHeightRef.current) {
        inputHeightRef.current = next
        if (inputRef.current) {
          inputRef.current.style.height = `${next}px`
        }
      }
    }
    const onEnd = () => {
      setDraggingHeight(false)
      dragStartRef.current = null
      try {
        window.localStorage.setItem(INPUT_HEIGHT_STORAGE_KEY, String(inputHeightRef.current))
      } catch {
        // ignore storage errors
      }
    }
    const endEvents = ['pointerup', 'pointercancel', 'blur'] as const
    window.addEventListener('pointermove', onMove)
    endEvents.forEach((ev) => window.addEventListener(ev, onEnd))
    return () => {
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevSelect
      window.removeEventListener('pointermove', onMove)
      endEvents.forEach((ev) => window.removeEventListener(ev, onEnd))
    }
  }, [draggingHeight])

  const handleHeightPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    dragStartRef.current = { y: e.clientY, h: inputHeightRef.current }
    setDraggingHeight(true)
  }, [])

  const handleHeightDoubleClick = useCallback(() => {
    inputHeightRef.current = INPUT_DEFAULT_HEIGHT
    if (inputRef.current) {
      inputRef.current.style.height = `${INPUT_DEFAULT_HEIGHT}px`
    }
    try {
      window.localStorage.setItem(INPUT_HEIGHT_STORAGE_KEY, String(INPUT_DEFAULT_HEIGHT))
    } catch {
      // ignore storage errors
    }
  }, [])

  const handleHeightKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown' && e.key !== 'Home') return
    e.preventDefault()
    const next =
      e.key === 'Home'
        ? INPUT_DEFAULT_HEIGHT
        : Math.min(
            INPUT_MAX_HEIGHT,
            Math.max(INPUT_MIN_HEIGHT, inputHeightRef.current + (e.key === 'ArrowUp' ? 16 : -16))
          )
    inputHeightRef.current = next
    if (inputRef.current) {
      inputRef.current.style.height = `${next}px`
    }
    try {
      window.localStorage.setItem(INPUT_HEIGHT_STORAGE_KEY, String(next))
    } catch {
      // ignore storage errors
    }
  }, [])

  const handleToggleWriteMode = useCallback(
    async (nextAllowWrites: boolean) => {
      if (modeBusy || nextAllowWrites === allowWrites) return
      setModeBusy(true)
      try {
        await setAllowWrites(nextAllowWrites)
        toast.success(
          nextAllowWrites
            ? isZh
              ? '已切换为「允许修改」模式'
              : 'Switched to Allow Writes'
            : isZh
              ? '已切换为「只读排查」模式'
              : 'Switched to Read-Only'
        )
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        setModeBusy(false)
      }
    },
    [modeBusy, allowWrites, setAllowWrites, isZh]
  )

  const handleSelectModel = useCallback(
    async (nextModel: string) => {
      const clean = nextModel.trim() || 'default'
      setSelectedModel(clean)
      if (activeDriverId) {
        try {
          await saveDriverModel(activeDriverId, clean, selectedThinking || '')
        } catch (err) {
          toast.error(err instanceof Error ? err.message : String(err))
        }
      }
    },
    [activeDriverId, selectedThinking, setSelectedModel, saveDriverModel]
  )

  const handleSelectThinking = useCallback(
    async (nextLevel: string) => {
      setSelectedThinking(nextLevel)
      if (activeDriverId) {
        try {
          await saveDriverModel(activeDriverId, selectedModel || 'default', nextLevel)
        } catch (err) {
          toast.error(err instanceof Error ? err.message : String(err))
        }
      }
    },
    [activeDriverId, selectedModel, setSelectedThinking, saveDriverModel]
  )

  const handleRefreshModels = useCallback(async () => {
    if (!activeDriverId) return
    try {
      const res = await loadModels(activeDriverId, true)
      if (res.authRequired && res.loginCmd) {
        toast.warning(
          isZh ? `${activeDriverName || activeDriverId} 尚未登录` : `${activeDriverName || activeDriverId} needs login`,
          {
            action: {
              label: isZh ? '终端登录' : 'Login',
              onClick: () =>
                void onRunInLocalTerminal(
                  res.loginCmd!,
                  isZh ? `登录 ${activeDriverName || 'CLI'}` : `Login ${activeDriverName || 'CLI'}`
                )
            }
          }
        )
      } else if (res.models.length > 0) {
        toast.success(
          isZh
            ? `已获取 ${res.models.length} 个实时模型`
            : `Loaded ${res.models.length} live models`
        )
      } else if (res.warning) {
        toast.info(res.warning)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [activeDriverId, activeDriverName, loadModels, isZh, onRunInLocalTerminal])

  const sendShortcutLabel = `${modKeyLabel()}+Enter`

  return (
    <div className="relative border-t border-line-subtle bg-surface-1 p-2.5">
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="horizontal"
        aria-label={isZh ? '拖动调整输入框高度' : 'Resize input box height'}
        data-separator={draggingHeight ? 'active' : undefined}
        title={isZh ? '拖动调整输入框高度（双击恢复默认）' : 'Drag to resize input height (double-click to reset)'}
        onPointerDown={handleHeightPointerDown}
        onDoubleClick={handleHeightDoubleClick}
        onKeyDown={handleHeightKeyDown}
        className="arc-split-handle-h absolute inset-x-0 top-0 h-1 -translate-y-1/2"
      />

      <div className="@container/composer flex flex-col gap-1.5 rounded-xl border border-line-subtle bg-background/70 p-2 shadow-xs transition-colors focus-within:border-brand/50 focus-within:ring-2 focus-within:ring-brand/15">
        <ModelPickerBar
          models={models}
          modelResult={modelResult}
          modelsLoading={modelsLoading}
          selectedModel={selectedModel}
          selectedThinking={selectedThinking}
          activeDriverReady={activeDriverReady}
          running={running}
          driverName={activeDriverName}
          onSelectModel={handleSelectModel}
          onSelectThinking={handleSelectThinking}
          onRefreshModels={handleRefreshModels}
          onRunInLocalTerminal={onRunInLocalTerminal}
        />

        <Textarea
          ref={inputRef}
          style={{ height: `${inputHeightRef.current}px` }}
          value={promptInput}
          onChange={(e) => setPromptInput(e.target.value)}
          placeholder={
            !activeDriverReady
              ? t('ai.promptNeedDriver')
              : t('ai.sendShortcutHint', { shortcut: sendShortcutLabel })
          }
          className="min-h-14 resize-none border-none bg-transparent px-1 py-0.5 shadow-none focus-visible:ring-0"
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault()
              void submitCurrent()
            }
          }}
        />

        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 @max-[360px]/composer:gap-1">
          {/* 只读排查 / 允许修改 状态切换 */}
          <div
            role="group"
            aria-label={t('ai.modeGroupAria')}
            className="inline-flex flex-wrap items-center rounded-md bg-surface-2 p-0.5"
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-pressed={!allowWrites}
                  disabled={modeBusy || running}
                  onClick={() => void handleToggleWriteMode(false)}
                  className={cn(
                    modeButtonClass,
                    !allowWrites
                      ? 'bg-selected font-medium text-success'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  <ShieldCheck className="size-4 shrink-0" aria-hidden="true" />
                  <span>{t('ai.readOnlyMode')}</span>
                </button>
              </TooltipTrigger>
              <TooltipContent>{t('ai.readOnlyModeTip')}</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-pressed={allowWrites}
                  disabled={modeBusy || running}
                  onClick={() => void handleToggleWriteMode(true)}
                  className={cn(
                    modeButtonClass,
                    allowWrites
                      ? 'bg-[var(--status-warning-bg)] font-medium text-warning'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  <ShieldAlert className="size-4 shrink-0" aria-hidden="true" />
                  <span>{t('ai.allowWritesMode')}</span>
                </button>
              </TooltipTrigger>
              <TooltipContent>{t('ai.allowWritesModeTip')}</TooltipContent>
            </Tooltip>
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-1.5 @max-[360px]/composer:gap-1">
            <DrawerContextUsage modelId={selectedModel} />
            <Separator orientation="vertical" className="h-3.5 @max-[360px]/composer:hidden" />
            <PromptAction
              icon={running ? Square : Send}
              className="@max-[360px]/composer:gap-1 @max-[360px]/composer:px-1.5"
              variant={running ? 'destructive' : 'default'}
              disabled={!running && (!promptInput.trim() || !activeDriverReady)}
              onClick={() => void (running ? abortRun() : submitCurrent())}
            >
              {running ? t('ai.stopRun') : t('ai.sendBtn')}
            </PromptAction>
          </div>
        </div>
      </div>
    </div>
  )
})
