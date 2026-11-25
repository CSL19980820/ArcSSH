import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eraser,
  Loader2,
  Send,
  Settings,
  Square,
  Wrench,
  X
} from 'lucide-react'
import { useHostsStore } from '@/stores/hostsStore'
import { usePiStore } from '@/stores/piStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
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
  '扫描并分析当前关联主机的异常监听服务',
  '排查 Java 服务内存占用、端口绑定与潜在错误日志',
  '检查当前主机磁盘占用与大日志文件（仅只读排查）',
  '核对 Redis、达梦或 Nacos 进程状态与配置位置'
]

export function PiAgentDrawer() {
  const open = useUiStore((s) => s.piDrawerOpen)
  const setOpen = useUiStore((s) => s.setPiDrawerOpen)
  const openSettingsModal = useUiStore((s) => s.openSettingsModal)

  const hosts = useHostsStore((s) => s.hosts)
  const { sessions, activeView, activeSessionId, leftSessionId, rightSessionId } =
    useSessionsStore()

  const {
    status,
    models,
    modelsLoading,
    messages,
    selectedHostIds,
    selectedModel,
    selectedThinking,
    running,
    setSelectedHostIds,
    toggleHostId,
    setSelectedModel,
    setSelectedThinking,
    loadStatusAndConfig,
    loadModels,
    startRun,
    abortRun,
    clearMessages
  } = usePiStore()

  const [promptInput, setPromptInput] = useState('')
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({})
  const scrollEndRef = useRef<HTMLDivElement | null>(null)

  const activeHostId = useMemo(() => {
    const sid =
      activeView === 'dual'
        ? leftSessionId || rightSessionId
        : activeView === 'session'
          ? activeSessionId
          : null
    return sessions.find((s) => s.sessionId === sid)?.hostId ?? ''
  }, [activeView, activeSessionId, leftSessionId, rightSessionId, sessions])

  useEffect(() => {
    if (!open) return
    void loadStatusAndConfig().catch(() => {})
    if (selectedHostIds.length === 0) {
      const autoIds = new Set<string>()
      if (activeHostId) autoIds.add(activeHostId)
      if (activeView === 'dual') {
        const lHost = sessions.find((s) => s.sessionId === leftSessionId)?.hostId
        const rHost = sessions.find((s) => s.sessionId === rightSessionId)?.hostId
        if (lHost) autoIds.add(lHost)
        if (rHost) autoIds.add(rHost)
      }
      if (autoIds.size > 0) setSelectedHostIds(Array.from(autoIds))
    }
  }, [open, activeHostId])

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages.length, messages[messages.length - 1]?.text])

  const contextSummary = useMemo(() => {
    const picked = hosts.filter((h) => selectedHostIds.includes(h.id))
    return picked.map((h) => `${h.name}(${h.host}:${h.port},id=${h.id})`).join('; ')
  }, [hosts, selectedHostIds])

  if (!open) return null

  const sendPrompt = async (text = promptInput) => {
    if (!text.trim() || running) return
    setPromptInput('')
    await startRun(text, activeHostId, contextSummary)
  }

  return (
    <aside className="flex h-full w-[420px] shrink-0 flex-col border-l bg-card/95 shadow-xl">
      {/* Drawer Header */}
      <div className="flex h-10 shrink-0 items-center justify-between border-b bg-card px-3">
        <div className="flex items-center gap-2">
          <Bot className="size-4 text-primary" />
          <span className="text-xs font-semibold">Pi 智能运维助手</span>
          {status && (
            <Badge
              variant="outline"
              className={
                status.available
                  ? 'h-4 border-emerald-500/40 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-700 dark:text-emerald-300'
                  : 'h-4 border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] text-amber-700 dark:text-amber-300'
              }
            >
              {status.available ? status.version || status.source : '未就绪'}
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={clearMessages}
            disabled={running || messages.length === 0}
            title="清空对话"
          >
            <Eraser className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={() => openSettingsModal('pi')}
            title="配置 Pi CLI 与模型密钥"
          >
            <Settings className="size-3.5" />
          </Button>
          <Button variant="ghost" size="icon-xs" onClick={() => setOpen(false)} title="收起">
            <X className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Host Scope Chips */}
      <div className="border-b bg-background/50 px-3 py-2 space-y-1.5">
        <div className="flex items-center justify-between text-[11px] text-muted-foreground">
          <span>授权上下文主机（仅选中的主机对本次 Pi 会话可见）</span>
        </div>
        <div className="flex flex-wrap gap-1">
          {hosts.length === 0 ? (
            <span className="text-[11px] text-muted-foreground">暂无已保存主机</span>
          ) : (
            hosts.map((h) => {
              const active = selectedHostIds.includes(h.id)
              return (
                <button
                  key={h.id}
                  type="button"
                  onClick={() => toggleHostId(h.id)}
                  className={cn(
                    'rounded border px-2 py-0.5 text-[11px] transition-colors',
                    active
                      ? 'border-primary/60 bg-primary/15 text-primary font-medium'
                      : 'border-border bg-card text-muted-foreground hover:text-foreground'
                  )}
                >
                  {h.name}
                </button>
              )
            })
          )}
        </div>
      </div>

      {/* Missing CLI / Status Alert */}
      {status && !status.available && (
        <div className="m-2.5 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-200">
          <AlertTriangle className="size-4 shrink-0 mt-0.5 text-amber-500" />
          <div className="space-y-1.5">
            <div>{status.error || '未检测到可用的 Pi CLI 运行时'}</div>
            <div className="flex gap-2">
              <Button size="xs" variant="secondary" onClick={() => openSettingsModal('pi')}>
                配置 Pi 运行时与环境变量
              </Button>
              <Button size="xs" variant="ghost" onClick={() => void loadStatusAndConfig()}>
                重新检测
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Messages */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {messages.length === 0 ? (
          <div className="space-y-3 py-4">
            <div className="text-center space-y-1">
              <p className="text-xs font-medium text-foreground">内置 Pi CLI 运维协作</p>
              <p className="text-[11px] text-muted-foreground">
                通过内部受控 MCP 工具排查主机与服务，涉及高危指令将自动弹出桌面审核确认
              </p>
            </div>
            <div className="space-y-1.5">
              {QUICK_PROMPTS.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  disabled={running}
                  onClick={() => void sendPrompt(chip)}
                  className="w-full rounded-md border bg-background/60 px-2.5 py-2 text-left text-[11.5px] text-foreground/90 hover:border-primary/50 hover:bg-accent/60 transition-colors"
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
                'rounded-lg border p-2.5 text-xs space-y-2',
                msg.role === 'user'
                  ? 'ml-8 border-primary/40 bg-primary/10'
                  : 'border-border bg-background/70'
              )}
            >
              <div className="flex items-center justify-between text-[10.5px] text-muted-foreground">
                <span>{msg.role === 'user' ? '我的指令' : 'Pi 助手'}</span>
                {msg.status === 'streaming' && (
                  <span className="inline-flex items-center gap-1 text-primary">
                    <Loader2 className="size-3 animate-spin" />
                    <span>执行中</span>
                  </span>
                )}
                {msg.status === 'aborted' && <span className="text-amber-400">已中止</span>}
              </div>

              {msg.thinking && (
                <details className="rounded border bg-card/50 px-2 py-1 text-[11px] text-muted-foreground">
                  <summary className="cursor-pointer select-none">思考过程</summary>
                  <pre className="selectable mt-1 max-h-32 overflow-auto font-mono whitespace-pre-wrap break-all">
                    {msg.thinking}
                  </pre>
                </details>
              )}

              {msg.toolCalls.length > 0 && (
                <div className="space-y-1.5">
                  {msg.toolCalls.map((tc) => {
                    const isOpen = expandedTools[tc.toolCallId] ?? false
                    return (
                      <div key={tc.toolCallId} className="rounded border bg-card/60 px-2 py-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedTools((p) => ({ ...p, [tc.toolCallId]: !isOpen }))
                          }
                          className="flex w-full items-center justify-between gap-2 text-[11px]"
                        >
                          <span className="flex items-center gap-1.5 truncate">
                            {isOpen ? (
                              <ChevronDown className="size-3" />
                            ) : (
                              <ChevronRight className="size-3" />
                            )}
                            <Wrench className="size-3 text-sky-600 dark:text-sky-400" />
                            <span className="font-mono text-sky-700 dark:text-sky-300">{tc.toolName}</span>
                          </span>
                          {!tc.done ? (
                            <Loader2 className="size-3 animate-spin text-muted-foreground" />
                          ) : tc.isError ? (
                            <Badge variant="outline" className="h-4 border-destructive/50 px-1 text-[10px] text-destructive">
                              失败
                            </Badge>
                          ) : (
                            <CheckCircle2 className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                          )}
                        </button>
                        {isOpen && (
                          <div className="mt-1.5 space-y-1 border-t pt-1.5 font-mono text-[10.5px]">
                            <pre className="selectable max-h-24 overflow-auto text-muted-foreground whitespace-pre-wrap break-all">
                              参数: {tc.argsJson}
                            </pre>
                            {tc.resultText && (
                              <pre className="selectable max-h-32 overflow-auto text-foreground/90 whitespace-pre-wrap break-all">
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
                <div className="selectable whitespace-pre-wrap break-words leading-relaxed text-foreground">
                  {msg.text}
                </div>
              )}

              {msg.error && (
                <div className="rounded border border-destructive/50 bg-destructive/15 px-2 py-1.5 text-[11px] text-destructive">
                  {msg.error}
                </div>
              )}

              {(msg.inputTokens != null || msg.outputTokens != null) && (
                <div className="text-[10px] text-muted-foreground tabular-nums">
                  Token 用量：输入 {msg.inputTokens ?? 0}，输出 {msg.outputTokens ?? 0}
                </div>
              )}
            </div>
          ))
        )}
        <div ref={scrollEndRef} />
      </div>

      {/* Composer */}
      <div className="border-t bg-card p-2.5 space-y-2">
        <div className="flex items-center gap-1.5">
          <Select value={selectedModel || 'default'} onValueChange={setSelectedModel}>
            <SelectTrigger className="h-7 flex-1 text-[11px]">
              <SelectValue placeholder="默认模型" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="default">跟随 Pi 默认配置</SelectItem>
              {models.map((m) => (
                <SelectItem key={m.id} value={m.id}>
                  {m.displayName || m.id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Button
            size="xs"
            variant="ghost"
            disabled={modelsLoading}
            onClick={() =>
              void loadModels()
                .then((list) => toast.success(`已获取 ${list.length} 个可用模型`))
                .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
            }
            title="从 Pi 获取模型列表"
          >
            {modelsLoading ? <Loader2 className="size-3 animate-spin" /> : '刷新模型'}
          </Button>

          <Select value={selectedThinking || 'medium'} onValueChange={setSelectedThinking}>
            <SelectTrigger className="h-7 w-24 text-[11px]">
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

        <div className="flex items-end gap-2">
          <Textarea
            rows={2}
            value={promptInput}
            onChange={(e) => setPromptInput(e.target.value)}
            placeholder="描述需要排查的问题或执行的命令，Ctrl+Enter 发送..."
            className="min-h-14 resize-none text-xs"
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault()
                void sendPrompt()
              }
            }}
          />
          {running ? (
            <Button
              size="sm"
              variant="destructive"
              className="h-14 px-3"
              onClick={() => void abortRun()}
            >
              <Square className="size-4" />
            </Button>
          ) : (
            <Button
              size="sm"
              className="h-14 px-3"
              disabled={!promptInput.trim()}
              onClick={() => void sendPrompt()}
            >
              <Send className="size-4" />
            </Button>
          )}
        </div>
      </div>
    </aside>
  )
}
