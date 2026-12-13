import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  AlertTriangle,
  BookMarked,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eraser,
  Loader2,
  RefreshCw,
  Send,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Square,
  Wrench,
  X
} from '@/components/icons'
import { useShallow } from 'zustand/react/shallow'
import { useHostsStore } from '@/stores/hostsStore'
import { usePiStore, type AskAiPayload } from '@/stores/piStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import { PiSkillsManagerModal } from '@/components/pi/PiSkillsManagerModal'
import { Button } from '@/components/ui/button'
import { StatusBadge } from '@/components/ui/status-badge'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

const QUICK_PROMPTS = [
  '扫描并分析当前关联主机的异常监听端口与进程',
  '排查系统内存占用、高 CPU 进程与近期报错日志',
  '检查当前主机磁盘占用与大日志文件（只读排查）',
  '核对 Nginx、Redis 或数据库进程状态与配置文件路径'
]

const MAX_TERMINAL_SNIPPET_LINES = 200

function formatAskAiPrompt(payload: AskAiPayload): string {
  const rawLines = payload.text.replace(/\r\n/g, '\n').split('\n')
  const clipped = rawLines.length > MAX_TERMINAL_SNIPPET_LINES
  const snippet = clipped
    ? rawLines.slice(-MAX_TERMINAL_SNIPPET_LINES).join('\n')
    : payload.text.trim()

  const metaParts: string[] = []
  if (payload.hostName) metaParts.push(`主机：${payload.hostName}`)
  if (payload.cwd) metaParts.push(`目录：${payload.cwd}`)
  if (clipped) metaParts.push(`已截取最后 ${MAX_TERMINAL_SNIPPET_LINES} 行`)

  const header = metaParts.length > 0 ? `请分析以下终端输出（${metaParts.join(' · ')}）：` : '请分析以下终端输出：'
  return `${header}\n\`\`\`\n${snippet}\n\`\`\``
}

function PiAgentDrawerInner() {
  const setOpen = useUiStore((s) => s.setPiDrawerOpen)
  const openSettingsModal = useUiStore((s) => s.openSettingsModal)

  const hosts = useHostsStore((s) => s.hosts)
  const { sessions, activeView, activeSessionId } = useSessionsStore(
    useShallow((s) => ({
      sessions: s.sessions,
      activeView: s.activeView,
      activeSessionId: s.activeSessionId
    }))
  )

  const {
    config,
    status,
    models,
    modelsLoading,
    skills,
    messages,
    selectedHostIds,
    selectedModel,
    selectedThinking,
    running,
    pendingAskAi,
    initEvents,
    setSelectedHostIds,
    toggleHostId,
    setSelectedModel,
    setSelectedThinking,
    loadStatusAndConfig,
    setAllowWrites,
    loadModels,
    loadSkills,
    consumePendingAskAi,
    startRun,
    abortRun,
    clearMessages
  } = usePiStore(
    useShallow((s) => ({
      config: s.config,
      status: s.status,
      models: s.models,
      modelsLoading: s.modelsLoading,
      skills: s.skills,
      messages: s.messages,
      selectedHostIds: s.selectedHostIds,
      selectedModel: s.selectedModel,
      selectedThinking: s.selectedThinking,
      running: s.running,
      pendingAskAi: s.pendingAskAi,
      initEvents: s.initEvents,
      setSelectedHostIds: s.setSelectedHostIds,
      toggleHostId: s.toggleHostId,
      setSelectedModel: s.setSelectedModel,
      setSelectedThinking: s.setSelectedThinking,
      loadStatusAndConfig: s.loadStatusAndConfig,
      setAllowWrites: s.setAllowWrites,
      loadModels: s.loadModels,
      loadSkills: s.loadSkills,
      consumePendingAskAi: s.consumePendingAskAi,
      startRun: s.startRun,
      abortRun: s.abortRun,
      clearMessages: s.clearMessages
    }))
  )

  const [promptInput, setPromptInput] = useState('')
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({})
  const [skillsModalOpen, setSkillsModalOpen] = useState(false)
  const [modeBusy, setModeBusy] = useState(false)
  const scrollEndRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)

  const activeHostId = useMemo(() => {
    if (activeView !== 'session' || !activeSessionId) return ''
    return sessions.find((s) => s.sessionId === activeSessionId)?.hostId ?? ''
  }, [activeView, activeSessionId, sessions])

  const enabledSkillsCount = useMemo(
    () => skills.filter((s) => s.enabled).length,
    [skills]
  )

  const allowWrites = Boolean(config?.allowWrites)

  useEffect(() => {
    initEvents()
    void loadStatusAndConfig().catch(() => {})
    void loadSkills().catch(() => {})
    if (selectedHostIds.length === 0 && activeHostId) {
      setSelectedHostIds([activeHostId])
    }
  }, [activeHostId, initEvents, loadStatusAndConfig, loadSkills])

  const contextSummary = useMemo(() => {
    const picked = hosts.filter((h) => selectedHostIds.includes(h.id))
    return picked.map((h) => `${h.name}(${h.host}:${h.port},id=${h.id})`).join('; ')
  }, [hosts, selectedHostIds])

  const sendPrompt = useCallback(
    async (text = promptInput) => {
      if (!text.trim() || running) return
      setPromptInput('')
      await startRun(text, activeHostId, contextSummary)
    },
    [promptInput, running, startRun, activeHostId, contextSummary]
  )

  // Consume terminal-triggered ask-ai context queued before or while drawer is open.
  useEffect(() => {
    if (!pendingAskAi) return
    const payload = consumePendingAskAi()
    if (!payload?.text?.trim()) return
    const formatted = formatAskAiPrompt(payload)
    if (payload.autoSend && !running && status?.available) {
      void sendPrompt(formatted)
      return
    }
    setPromptInput(formatted)
    requestAnimationFrame(() => {
      inputRef.current?.focus()
    })
  }, [pendingAskAi, consumePendingAskAi, running, status?.available, sendPrompt])

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages.length, messages[messages.length - 1]?.text])

  const handleToggleWriteMode = async (nextAllowWrites: boolean) => {
    if (modeBusy || nextAllowWrites === allowWrites) return
    setModeBusy(true)
    try {
      await setAllowWrites(nextAllowWrites)
      toast.success(nextAllowWrites ? '已切换为「允许修改」模式' : '已切换为「只读排查」模式')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setModeBusy(false)
    }
  }

  return (
    <>
      <aside className="flex h-full w-[350px] shrink-0 flex-col border-l border-line-subtle bg-surface-1 xl:w-[410px]">
        {/* 抽屉页头 */}
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-3">
          <div className="flex min-w-0 items-center gap-2">
            <Bot className="size-4 shrink-0 text-brand" />
            <span className="truncate text-base font-semibold text-foreground">AI 助手</span>
            {status && (
              <StatusBadge dot tone={status.available ? 'success' : 'warning'}>
                {status.available ? status.version || status.source : '未就绪'}
              </StatusBadge>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => setSkillsModalOpen(true)}
              title="管理内置与隔离 Skills"
            >
              <BookMarked className="size-3.5" />
              <span>Skills</span>
              <span className="rounded-sm bg-hover px-1 text-xs font-medium text-foreground tabular-nums">
                {enabledSkillsCount}
              </span>
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={clearMessages}
              disabled={running || messages.length === 0}
              title="清空对话"
              aria-label="清空对话"
            >
              <Eraser className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => openSettingsModal('pi')}
              title="配置 Pi CLI 与模型密钥"
              aria-label="配置 Pi CLI 与模型密钥"
            >
              <Settings className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => setOpen(false)}
              title="收起"
              aria-label="收起 AI 助手"
            >
              <X className="size-3.5" />
            </Button>
          </div>
        </div>

        {/* 授权上下文主机 */}
        <div className="space-y-1.5 border-b border-line-subtle px-3 py-2">
          <div className="text-xs font-medium text-subtle-foreground">上下文主机</div>
          <div className="flex flex-wrap gap-1">
            {hosts.length === 0 ? (
              <span className="text-sm text-muted-foreground">暂无已保存主机</span>
            ) : (
              hosts.map((h) => {
                const active = selectedHostIds.includes(h.id)
                return (
                  <button
                    key={h.id}
                    type="button"
                    onClick={() => toggleHostId(h.id)}
                    className={cn(
                      'h-6 rounded-sm px-2 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/35',
                      active
                        ? 'bg-selected font-medium text-foreground ring-1 ring-brand/50'
                        : 'bg-surface-2 text-muted-foreground hover:bg-hover hover:text-foreground'
                    )}
                  >
                    {h.name}
                  </button>
                )
              })
            )}
          </div>
        </div>

        {/* 运行时缺失提示 */}
        {status && !status.available && (
          <div className="mx-3 mt-2.5 flex items-start gap-2 rounded-md bg-[var(--status-warning-bg)] p-2.5 text-sm text-warning">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <div className="min-w-0 flex-1 space-y-2">
              <div>{status.error || '未检测到可用的 Pi CLI 运行时'}</div>
              <div className="flex gap-1.5">
                <Button size="sm" variant="secondary" onClick={() => openSettingsModal('pi')}>
                  前往配置
                </Button>
                <Button size="sm" variant="ghost" onClick={() => void loadStatusAndConfig()}>
                  重新检测
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* 消息列表 */}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
          {messages.length === 0 ? (
            <div className="space-y-2 py-2">
              <div className="text-xs font-medium text-subtle-foreground">常用排查</div>
              <div className="divide-y divide-line-subtle overflow-hidden rounded-lg bg-surface-2">
                {QUICK_PROMPTS.map((chip) => (
                  <button
                    key={chip}
                    type="button"
                    disabled={running}
                    onClick={() => void sendPrompt(chip)}
                    className="w-full px-3 py-2 text-left text-sm text-foreground transition-colors hover:bg-hover disabled:opacity-45"
                  >
                    {chip}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((msg) => (
              <div
                key={msg.id}
                className={cn(
                  'space-y-2 rounded-lg p-3 text-base',
                  msg.role === 'user' ? 'ml-6 bg-selected' : 'bg-surface-2'
                )}
              >
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>{msg.role === 'user' ? '我的指令' : 'AI 助手'}</span>
                  {msg.status === 'streaming' && (
                    <span className="inline-flex items-center gap-1 text-brand">
                      <Loader2 className="size-3 animate-spin" />
                      <span>执行中</span>
                    </span>
                  )}
                  {msg.status === 'aborted' && <span className="text-warning">已中止</span>}
                </div>

                {msg.thinking && (
                  <details className="rounded-md bg-surface-1 px-2.5 py-1.5 text-sm text-muted-foreground">
                    <summary className="select-none hover:text-foreground">思考过程</summary>
                    <pre className="selectable mt-1.5 max-h-32 overflow-auto font-mono text-xs whitespace-pre-wrap break-all">
                      {msg.thinking}
                    </pre>
                  </details>
                )}

                {msg.toolCalls.length > 0 && (
                  <div className="divide-y divide-line-subtle overflow-hidden rounded-md bg-surface-1">
                    {msg.toolCalls.map((tc) => {
                      const isOpen = expandedTools[tc.toolCallId] ?? false
                      return (
                        <div key={tc.toolCallId} className="px-2.5 py-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedTools((p) => ({ ...p, [tc.toolCallId]: !isOpen }))
                            }
                            className="flex w-full items-center justify-between gap-2 text-sm"
                          >
                            <span className="flex min-w-0 items-center gap-1.5 truncate">
                              {isOpen ? (
                                <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                              ) : (
                                <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
                              )}
                              <Wrench className="size-3.5 shrink-0 text-info" />
                              <span className="truncate font-mono text-xs text-info">
                                {tc.toolName}
                              </span>
                            </span>
                            {!tc.done ? (
                              <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
                            ) : tc.isError ? (
                              <StatusBadge tone="danger">失败</StatusBadge>
                            ) : (
                              <CheckCircle2 className="size-3.5 shrink-0 text-success" />
                            )}
                          </button>
                          {isOpen && (
                            <div className="mt-1.5 space-y-1 border-t border-line-subtle pt-1.5 font-mono text-xs">
                              <pre className="selectable max-h-24 overflow-auto whitespace-pre-wrap break-all text-muted-foreground">
                                参数: {tc.argsJson}
                              </pre>
                              {tc.resultText && (
                                <pre className="selectable max-h-32 overflow-auto whitespace-pre-wrap break-all text-foreground">
                                  输出: {tc.resultText}
                                </pre>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}

                {msg.text && (
                  <div className="selectable leading-relaxed whitespace-pre-wrap break-words text-foreground">
                    {msg.text}
                  </div>
                )}

                {msg.error && (
                  <div className="rounded-md bg-[var(--status-danger-bg)] px-2.5 py-1.5 text-sm text-danger">
                    {msg.error}
                  </div>
                )}

                {(msg.inputTokens != null || msg.outputTokens != null) && (
                  <div className="text-xs text-subtle-foreground tabular-nums">
                    Token：输入 {msg.inputTokens ?? 0} · 输出 {msg.outputTokens ?? 0}
                  </div>
                )}
              </div>
            ))
          )}
          <div ref={scrollEndRef} />
        </div>

        {/* 底部输入与权限控制栏 */}
        <div className="space-y-2 border-t border-line-subtle bg-surface-1 p-3">
          <div className="flex items-center gap-1.5">
            <Select value={selectedModel || 'default'} onValueChange={setSelectedModel}>
              <SelectTrigger size="xs" className="min-w-0 flex-1">
                <SelectValue placeholder="默认模型" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="default">跟随默认模型</SelectItem>
                {models.map((m) => (
                  <SelectItem key={m.id} value={m.id}>
                    {m.displayName || m.id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Button
              size="icon-sm"
              variant="ghost"
              disabled={modelsLoading}
              onClick={() =>
                void loadModels()
                  .then((list) => toast.success(`已获取 ${list.length} 个可用模型`))
                  .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
              }
              title="刷新可用模型列表"
            >
              {modelsLoading ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <RefreshCw className="size-3.5" />
              )}
            </Button>

            <Select value={selectedThinking || 'medium'} onValueChange={setSelectedThinking}>
              <SelectTrigger size="xs" className="w-22">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="off">无思考</SelectItem>
                <SelectItem value="low">低强度</SelectItem>
                <SelectItem value="medium">中强度</SelectItem>
                <SelectItem value="high">高强度</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <Textarea
            ref={inputRef}
            rows={3}
            value={promptInput}
            onChange={(e) => setPromptInput(e.target.value)}
            placeholder="描述需要排查的问题（Ctrl+Enter 发送）"
            className="min-h-16 resize-none"
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault()
                void sendPrompt()
              }
            }}
          />

          <div className="flex items-center justify-between gap-2">
            {/* 只读排查 / 允许修改 状态切换 */}
            <div
              role="group"
              aria-label="执行权限模式"
              className="inline-flex items-center rounded-md bg-surface-2 p-0.5"
            >
              <button
                type="button"
                disabled={modeBusy || running}
                onClick={() => void handleToggleWriteMode(false)}
                className={cn(
                  'inline-flex h-6 items-center gap-1 rounded-sm px-2 text-xs transition-colors outline-none',
                  !allowWrites
                    ? 'bg-selected font-medium text-success'
                    : 'text-muted-foreground hover:text-foreground'
                )}
                title="仅允许只读排查工具与安全查询命令"
              >
                <ShieldCheck className="size-3.5" />
                <span>只读排查</span>
              </button>
              <button
                type="button"
                disabled={modeBusy || running}
                onClick={() => void handleToggleWriteMode(true)}
                className={cn(
                  'inline-flex h-6 items-center gap-1 rounded-sm px-2 text-xs transition-colors outline-none',
                  allowWrites
                    ? 'bg-[var(--status-warning-bg)] font-medium text-warning'
                    : 'text-muted-foreground hover:text-foreground'
                )}
                title="允许调用文件写入与变更命令（仍受策略与高危审批拦截）"
              >
                <ShieldAlert className="size-3.5" />
                <span>允许修改</span>
              </button>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-xs text-subtle-foreground tabular-nums">
                {selectedHostIds.length} 台
              </span>
              {running ? (
                <Button size="md" variant="destructive" onClick={() => void abortRun()}>
                  <Square className="size-3.5" />
                  <span>中止</span>
                </Button>
              ) : (
                <Button
                  size="md"
                  disabled={!promptInput.trim()}
                  onClick={() => void sendPrompt()}
                >
                  <Send className="size-3.5" />
                  <span>发送</span>
                </Button>
              )}
            </div>
          </div>
        </div>
      </aside>

      <PiSkillsManagerModal open={skillsModalOpen} onOpenChange={setSkillsModalOpen} />
    </>
  )
}

export function PiAgentDrawer() {
  const open = useUiStore((s) => s.piDrawerOpen)
  if (!open) return null
  return <PiAgentDrawerInner />
}

export default PiAgentDrawer
