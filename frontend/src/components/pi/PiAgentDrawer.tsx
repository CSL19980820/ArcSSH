import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  AlertTriangle,
  BookMarked,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  Eraser,
  History,
  KeyRound,
  Loader2,
  MoreHorizontal,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Send,
  Server,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Undo2,
  Wrench,
  X,
  XCircle
} from '@/components/icons'
import { useShallow } from 'zustand/react/shallow'
import { useI18n } from '@/lib/i18n'
import { copyTextCrossPlatform, modKeyLabel } from '@/lib/platform'
import { matchPinyinFields } from '@/lib/pinyin'
import { fitAllTerminals, focusTerminal, hasTerminal, sendInputToTerminal } from '@/lib/terminalRegistry'
import { useResizableDimension } from '@/lib/useResizableDimension'
import { useHostsStore } from '@/stores/hostsStore'
import { isInlineDrawerApproval, useMcpStore } from '@/stores/mcpStore'
import { usePiStore, type AskAiPayload, type PiChatMessage } from '@/stores/piStore'
import { findLeafPane, useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import type { AgentDetectedTool, AiRunStatus, McpApprovalRequest } from '@/types/arcssh'
import { AgentDriverModal } from '@/components/pi/AgentDriverModal'
import { AiMarkdownView } from '@/components/pi/AiMarkdownView'
import { PiSkillsManagerModal } from '@/components/pi/PiSkillsManagerModal'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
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

const QUICK_PROMPTS_ZH = [
  '扫描并分析当前关联主机的异常监听端口与进程',
  '排查系统内存占用、高 CPU 进程与近期报错日志',
  '检查当前主机磁盘占用与大日志文件（只读排查）',
  '核对 Nginx、Redis 或数据库进程状态与配置文件路径'
]

const QUICK_PROMPTS_EN = [
  'Inspect listening ports and suspicious processes on selected hosts',
  'Check high CPU/memory usage and recent system error logs',
  'Audit disk usage and oversized log files (read-only)',
  'Verify Nginx, Redis, or database service status and config paths'
]

const MAX_TERMINAL_SNIPPET_LINES = 200
const CONFIGURE_ACP_VALUE = '__configure_acp__'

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

function formatShortTime(ts?: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  const now = new Date()
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  }
  return d.toLocaleDateString([], { month: '2-digit', day: '2-digit' })
}

function adapterLabel(kind: string | undefined, isZh: boolean): string {
  if (kind === 'native') return isZh ? '原生 ACP' : 'Native ACP'
  if (kind === 'npx') return isZh ? 'npx 桥接' : 'npx Bridge'
  if (kind === 'adapter') return isZh ? 'ACP 适配器' : 'Adapter'
  return 'ACP'
}

function formatElapsedDuration(ms: number): string {
  const safe = Math.max(0, ms)
  if (safe < 1000) return `${Math.round(safe)}ms`
  const sec = safe / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const m = Math.floor(sec / 60)
  const s = (sec % 60).toFixed(0).padStart(2, '0')
  return `${m}m ${s}s`
}

function resolveRunStatusMeta(
  status: AiRunStatus | undefined,
  toolName: string | undefined,
  detail: string | undefined,
  isZh: boolean
): { label: string; toneClass: string; spinning: boolean } {
  switch (status) {
    case 'waiting_long':
      return {
        label: detail || (isZh ? '模型首响应已超 15 秒，请稍候…' : 'Waiting > 15s for model…'),
        toneClass: 'text-warning',
        spinning: true
      }
    case 'waiting_model':
      return {
        label: detail || (isZh ? '等待模型响应…' : 'Waiting for model…'),
        toneClass: 'text-brand',
        spinning: true
      }
    case 'analyzing':
      return {
        label: detail || (isZh ? '分析上下文与系统状态…' : 'Analyzing…'),
        toneClass: 'text-brand',
        spinning: true
      }
    case 'answering':
      return {
        label: detail || (isZh ? '输出回复中…' : 'Answering…'),
        toneClass: 'text-brand',
        spinning: true
      }
    case 'using_tool':
      return {
        label: toolName
          ? isZh
            ? `调用工具 ${toolName}…`
            : `Running tool ${toolName}…`
          : detail || (isZh ? '调用工具中…' : 'Using tool…'),
        toneClass: 'text-info',
        spinning: true
      }
    case 'needs_approval':
      return {
        label: detail || (isZh ? '等待人工审批操作…' : 'Needs approval…'),
        toneClass: 'text-warning',
        spinning: false
      }
    case 'stopping':
      return {
        label: detail || (isZh ? '正在中止执行…' : 'Stopping…'),
        toneClass: 'text-warning',
        spinning: true
      }
    case 'stopped':
      return {
        label: detail || (isZh ? '已中止' : 'Stopped'),
        toneClass: 'text-warning',
        spinning: false
      }
    case 'failed':
      return {
        label: detail || (isZh ? '执行失败' : 'Failed'),
        toneClass: 'text-danger',
        spinning: false
      }
    case 'completed':
      return {
        label: detail || (isZh ? '已完成' : 'Completed'),
        toneClass: 'text-success',
        spinning: false
      }
    default:
      return {
        label: isZh ? '执行中…' : 'Running…',
        toneClass: 'text-brand',
        spinning: true
      }
  }
}

function PiMessageRunFooter({ msg, isZh }: { msg: PiChatMessage; isZh: boolean }) {
  const isStreaming = msg.status === 'streaming'
  const [nowTs, setNowTs] = useState(() => Date.now())

  useEffect(() => {
    if (!isStreaming) return
    setNowTs(Date.now())
    const timer = window.setInterval(() => setNowTs(Date.now()), 200)
    return () => window.clearInterval(timer)
  }, [isStreaming, msg.startedAt])

  if (msg.role !== 'assistant') return null

  const liveElapsed =
    isStreaming && msg.startedAt
      ? Math.max(0, nowTs - msg.startedAt)
      : msg.elapsedMs ?? (msg.startedAt ? Math.max(0, (msg.createdAt ?? Date.now()) - msg.startedAt) : undefined)

  const statusMeta = resolveRunStatusMeta(
    msg.runStatus ??
      (isStreaming
        ? 'waiting_model'
        : msg.status === 'aborted'
          ? 'stopped'
          : msg.status === 'error'
            ? 'failed'
            : 'completed'),
    msg.runToolName,
    msg.runDetail,
    isZh
  )

  const hasAnyUsage =
    msg.inputTokens != null || msg.outputTokens != null || msg.totalTokens != null

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-line-subtle/60 pt-1.5 text-[11px] tabular-nums">
      <span className={cn('inline-flex items-center gap-1 font-medium', statusMeta.toneClass)}>
        {statusMeta.spinning && <Loader2 className="size-3 animate-spin" />}
        <span>{statusMeta.label}</span>
        {liveElapsed !== undefined && (
          <span className="font-mono text-muted-foreground">
            · {formatElapsedDuration(liveElapsed)}
          </span>
        )}
      </span>

      {!isStreaming && (
        <span className="font-mono text-subtle-foreground">
          {hasAnyUsage
            ? `Token ${msg.inputTokens ?? '-'} / ${msg.outputTokens ?? '-'}${
                msg.totalTokens != null ? ` (共 ${msg.totalTokens})` : ''
              }${msg.usageIncomplete ? (isZh ? ' · 不完整' : ' · partial') : ''}`
            : isZh
              ? 'Token 未知（协议未上报）'
              : 'Token unknown (not reported)'}
        </span>
      )}
    </div>
  )
}

/**
 * 抽屉行内紧凑审批卡片：仅承接来自内置 AI 助手、非生产主机、非高危的普通写操作。
 */
function InlineApprovalCard({
  req,
  onRespond
}: {
  req: McpApprovalRequest
  onRespond: (
    requestId: string,
    decision: 'once' | 'hour' | 'deny',
    confirmWord?: string
  ) => Promise<void>
}) {
  const { isZh, t } = useI18n()
  const [now, setNow] = useState(Date.now())
  const [busy, setBusy] = useState(false)
  const [confirmInput, setConfirmInput] = useState('')

  useEffect(() => {
    setConfirmInput('')
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [req.requestId])

  const remainSec = Math.max(0, Math.ceil((req.expiresAt - now) / 1000))
  const urgent = remainSec <= 10
  const canAllowTimed = Boolean(req.allowTimed && req.risk !== 'high_risk' && !req.isProduction)
  const requiredWord = req.requireConfirmWord?.trim() || ''
  const confirmReady = !requiredWord || confirmInput.trim() === requiredWord

  const handleAction = async (decision: 'once' | 'hour' | 'deny') => {
    if (busy) return
    if (decision !== 'deny' && !confirmReady) {
      toast.warning(`请输入精确确认词「${requiredWord}」`)
      return
    }
    setBusy(true)
    try {
      await onRespond(req.requestId, decision, decision === 'deny' ? '' : confirmInput.trim())
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-2 rounded-lg border border-warning/45 bg-[var(--status-warning-bg)] p-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 font-medium text-warning">
          <ShieldAlert className="size-4 shrink-0" />
          <span
            className="truncate"
            title={`${isZh ? '写操作确认' : 'Write Approval'} · ${req.hostName || req.hostId}`}
          >
            {isZh ? '写操作确认' : 'Write Approval'} · {req.hostName || req.hostId}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <span className="max-w-28 truncate font-mono text-[11px] text-info" title={req.tool}>
            {req.tool}
          </span>
          <StatusBadge tone={urgent ? 'danger' : 'warning'} mono>
            <Clock className="size-3" />
            <span>{remainSec}s</span>
          </StatusBadge>
        </div>
      </div>

      {(req.reasons ?? []).length > 0 && (
        <div className="text-xs text-foreground/90">{req.reasons.join('；')}</div>
      )}

      {req.saferSuggestion?.trim() && (
        <div className="rounded-md border border-[var(--status-info-border)] bg-[var(--status-info-bg)] px-2.5 py-1.5 text-xs text-foreground">
          <span className="font-medium text-info">{isZh ? '建议：' : 'Safer: '}</span>
          <span className="font-mono">{req.saferSuggestion}</span>
        </div>
      )}

      {requiredWord && (
        <Input
          value={confirmInput}
          onChange={(e) => setConfirmInput(e.target.value)}
          placeholder={isZh ? `输入确认词 ${requiredWord}` : `Type ${requiredWord}`}
          className="h-7 font-mono text-xs"
          autoComplete="off"
        />
      )}

      <pre className="selectable max-h-28 overflow-auto rounded-md border border-line-subtle bg-terminal p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all text-foreground">
        {req.command || req.argumentsJson}
      </pre>

      <div className="flex flex-wrap items-center justify-end gap-1.5 pt-0.5">
        <Button
          type="button"
          size="sm"
          variant="destructive"
          disabled={busy}
          onClick={() => void handleAction('deny')}
        >
          <XCircle className="size-3.5" />
          <span>{t('ai.deny')}</span>
        </Button>
        {canAllowTimed && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy || !confirmReady}
            onClick={() => void handleAction('hour')}
          >
            <Clock className="size-3.5" />
            <span>{isZh ? '1 小时放行' : 'Allow 1h'}</span>
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          disabled={busy || !confirmReady}
          onClick={() => void handleAction('once')}
        >
          <Check className="size-3.5" />
          <span>{t('ai.approveOnce')}</span>
        </Button>
      </div>
    </div>
  )
}

function PiAgentDrawerInner({ open }: { open: boolean }) {
  const { isZh, t } = useI18n()
  const setOpen = useUiStore((s) => s.setPiDrawerOpen)
  const openSettingsModal = useUiStore((s) => s.openSettingsModal)

  const hosts = useHostsStore((s) => s.hosts)
  const aiDrawerWidthPref = useHostsStore((s) => s.prefs.aiDrawerWidth)
  const updatePrefs = useHostsStore((s) => s.updatePrefs)

  const {
    sessions: sshSessions,
    tabs,
    activeTabId,
    activeView,
    activeSessionId: activeSshSessionId,
    activeShellBySession
  } = useSessionsStore(
    useShallow((s) => ({
      sessions: s.sessions,
      tabs: s.tabs,
      activeTabId: s.activeTabId,
      activeView: s.activeView,
      activeSessionId: s.activeSessionId,
      activeShellBySession: s.activeShellBySession
    }))
  )

  const { approvalQueue, respondApproval } = useMcpStore(
    useShallow((s) => ({
      approvalQueue: s.approvalQueue,
      respondApproval: s.respondApproval
    }))
  )

  const {
    config,
    status,
    envCheck,
    autoDetecting,
    drivers,
    activeDriverId,
    sessions: aiSessions,
    sessionsLoading,
    activeSessionId: activeAiSessionId,
    sessionSearch,
    models,
    modelResult,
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
    setSessionSearch,
    loadStatusAndConfig,
    detectEnvironment,
    autoDetectDrivers,
    setActiveDriver,
    saveDriver,
    saveDriverModel,
    loadSessions,
    createSession,
    selectSession,
    renameSession,
    deleteSession,
    undoLastTurn,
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
      envCheck: s.envCheck,
      autoDetecting: s.autoDetecting,
      drivers: s.drivers,
      activeDriverId: s.activeDriverId,
      sessions: s.sessions,
      sessionsLoading: s.sessionsLoading,
      activeSessionId: s.activeSessionId,
      sessionSearch: s.sessionSearch,
      models: s.models,
      modelResult: s.modelResult,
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
      setSessionSearch: s.setSessionSearch,
      loadStatusAndConfig: s.loadStatusAndConfig,
      detectEnvironment: s.detectEnvironment,
      autoDetectDrivers: s.autoDetectDrivers,
      setActiveDriver: s.setActiveDriver,
      saveDriver: s.saveDriver,
      saveDriverModel: s.saveDriverModel,
      loadSessions: s.loadSessions,
      createSession: s.createSession,
      selectSession: s.selectSession,
      renameSession: s.renameSession,
      deleteSession: s.deleteSession,
      undoLastTurn: s.undoLastTurn,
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
  const [driverModalOpen, setDriverModalOpen] = useState(false)
  const [driverModalTool, setDriverModalTool] = useState<AgentDetectedTool | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [envPanelManualOpen, setEnvPanelManualOpen] = useState(false)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameText, setRenameText] = useState('')
  const [modeBusy, setModeBusy] = useState(false)
  const [hostPickerOpen, setHostPickerOpen] = useState(false)
  const [hostSearchQuery, setHostSearchQuery] = useState('')
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const [customModelInput, setCustomModelInput] = useState('')
  const autoDetectedOnceRef = useRef(false)
  const scrollEndRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)

  const {
    size: drawerWidth,
    handleProps: drawerResizeHandle
  } = useResizableDimension({
    axis: 'horizontal',
    edge: 'start',
    value: aiDrawerWidthPref || 420,
    defaultValue: 420,
    min: 320,
    max: (vw) => Math.max(320, Math.min(900, vw - 420)),
    onLiveResize: () => {
      fitAllTerminals()
    },
    onCommit: (next) => {
      void updatePrefs({ aiDrawerWidth: next }).catch(() => {})
      requestAnimationFrame(() => fitAllTerminals())
    },
    label: isZh ? '拖动调整 AI 助手抽屉宽度' : 'Resize AI drawer width'
  })

  const {
    size: inputHeight,
    handleProps: inputResizeHandle
  } = useResizableDimension({
    axis: 'vertical',
    edge: 'start',
    defaultValue: 84,
    min: 64,
    max: 300,
    storageKey: 'arcssh:ai-input-height',
    label: isZh ? '拖动调整输入框高度' : 'Resize input box height'
  })

  const activeHostId = useMemo(() => {
    if (activeView !== 'session' || !activeSshSessionId) return ''
    return sshSessions.find((s) => s.sessionId === activeSshSessionId)?.hostId ?? ''
  }, [activeView, activeSshSessionId, sshSessions])

  const enabledDrivers = useMemo(
    () => drivers.filter((d) => d.enabled),
    [drivers]
  )
  const activeDriver = useMemo(
    () =>
      drivers.find((d) => d.id === activeDriverId) ??
      enabledDrivers[0] ??
      drivers[0] ??
      null,
    [drivers, enabledDrivers, activeDriverId]
  )

  const activeDriverReady = useMemo(() => {
    if (!activeDriver || !activeDriver.enabled) return false
    const cmd = activeDriver.command?.trim() ?? ''
    if (!cmd) return false
    if (status && activeDriver.id === activeDriverId) {
      return Boolean(status.available)
    }
    return true
  }, [activeDriver, activeDriverId, status])

  const enabledSkillsCount = useMemo(
    () => skills.filter((s) => s.enabled).length,
    [skills]
  )
  const allowWrites = Boolean(config?.allowWrites)

  const inlineApprovals = useMemo(
    () => approvalQueue.filter((req) => isInlineDrawerApproval(req, hosts, open)),
    [approvalQueue, hosts, open]
  )

  useEffect(() => {
    initEvents()
    void loadStatusAndConfig()
      .then(() => {
        if (!autoDetectedOnceRef.current) {
          autoDetectedOnceRef.current = true
          const curDrivers = usePiStore.getState().drivers
          if (curDrivers.length === 0) {
            return autoDetectDrivers().catch(() => undefined)
          }
        }
        return undefined
      })
      .catch(() => {})
    void loadSkills().catch(() => {})
    void detectEnvironment().catch(() => {})
    void loadSessions('').catch(() => {})
  }, [initEvents, loadStatusAndConfig, autoDetectDrivers, loadSkills, detectEnvironment, loadSessions])

  // 当切换活跃驱动时自动加载对应驱动的可用模型列表（优先命中缓存）
  useEffect(() => {
    if (!open || !activeDriverId || !activeDriverReady) return
    void loadModels(activeDriverId, false).catch(() => {})
  }, [open, activeDriverId, activeDriverReady, loadModels])

  useEffect(() => {
    if (!historyOpen) return
    const timer = window.setTimeout(() => {
      void loadSessions(sessionSearch).catch(() => {})
    }, 180)
    return () => window.clearTimeout(timer)
  }, [historyOpen, sessionSearch, loadSessions])

  const validSelectedHostIds = useMemo(
    () => selectedHostIds.filter((id) => hosts.some((h) => h.id === id)),
    [hosts, selectedHostIds]
  )

  const effectiveHosts = useMemo(
    () =>
      validSelectedHostIds.length > 0
        ? hosts.filter((h) => validSelectedHostIds.includes(h.id))
        : hosts,
    [hosts, validSelectedHostIds]
  )

  const filteredPickerHosts = useMemo(() => {
    const q = hostSearchQuery.trim()
    if (!q) return hosts
    return hosts.filter((h) =>
      matchPinyinFields([h.name, h.host, h.username, h.note, ...(h.tags ?? [])], q)
    )
  }, [hosts, hostSearchQuery])

  const singleSelectedHost = useMemo(
    () =>
      validSelectedHostIds.length === 1
        ? hosts.find((h) => h.id === validSelectedHostIds[0]) ?? null
        : null,
    [hosts, validSelectedHostIds]
  )

  const selectedHostNamesTitle = useMemo(() => {
    if (hosts.length === 0) return ''
    if (validSelectedHostIds.length === 0) {
      return isZh
        ? `默认全部主机（共 ${hosts.length} 台）`
        : `All saved hosts (${hosts.length})`
    }
    return effectiveHosts.map((h) => h.name).join('、')
  }, [hosts.length, validSelectedHostIds.length, effectiveHosts, isZh])

  const contextSummary = useMemo(() => {
    const maxItems = 20
    const head = effectiveHosts
      .slice(0, maxItems)
      .map((h) => `${h.name}(${h.host}:${h.port},id=${h.id})`)
      .join('; ')
    if (effectiveHosts.length > maxItems) {
      return `${head}; ... (${effectiveHosts.length} total)`
    }
    return head
  }, [effectiveHosts])

  const sendPrompt = useCallback(
    async (text = promptInput) => {
      if (!text.trim() || running) return
      setPromptInput('')
      setHistoryOpen(false)
      await startRun(
        text,
        activeHostId,
        contextSummary,
        effectiveHosts.map((h) => h.id)
      )
    },
    [promptInput, running, startRun, activeHostId, contextSummary, effectiveHosts]
  )

  useEffect(() => {
    if (!pendingAskAi) return
    const payload = consumePendingAskAi()
    if (!payload?.text?.trim()) return
    const formatted = formatAskAiPrompt(payload, isZh)
    if (payload.autoSend && !running && activeDriverReady) {
      void sendPrompt(formatted)
      return
    }
    setPromptInput(formatted)
    requestAnimationFrame(() => {
      inputRef.current?.focus()
    })
  }, [pendingAskAi, consumePendingAskAi, running, activeDriverReady, sendPrompt, isZh])

  useEffect(() => {
    if (!open || historyOpen) return
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [open, historyOpen, messages.length, messages[messages.length - 1]?.text, inlineApprovals.length])

  const handleInsertToTerminal = useCallback(
    (code: string) => {
      const safeCmd = code.replace(/[\r\n]+$/, '')
      if (!safeCmd.trim()) return

      let targetShellId = ''
      if (activeView === 'session' && activeTabId) {
        const tab = tabs.find((item) => item.tabId === activeTabId)
        if (tab) {
          const focused = findLeafPane(tab.root, tab.focusedPaneId)
          if (focused?.shellId && hasTerminal(focused.shellId)) {
            targetShellId = focused.shellId
          }
        }
      }
      if (!targetShellId && activeSshSessionId) {
        const mapped = activeShellBySession[activeSshSessionId]
        if (mapped && hasTerminal(mapped)) {
          targetShellId = mapped
        }
      }

      if (targetShellId && sendInputToTerminal(targetShellId, safeCmd)) {
        focusTerminal(targetShellId)
        toast.success(
          isZh ? '已填入当前终端（未自动执行，请核对后按回车）' : 'Inserted into terminal (not executed)'
        )
        return
      }

      void copyTextCrossPlatform(safeCmd).then((ok) => {
        if (ok) {
          toast.info(
            isZh ? '当前无活跃终端，命令已复制到剪贴板' : 'No active terminal; copied to clipboard'
          )
        } else {
          toast.error(isZh ? '未找到活跃终端且复制失败' : 'No active terminal')
        }
      })
    },
    [activeView, activeTabId, tabs, activeSshSessionId, activeShellBySession, isZh]
  )

  const handleRunInLocalTerminal = useCallback(
    async (cmd: string, titleLabel: string) => {
      if (!cmd.trim()) return
      const ev = new CustomEvent('arcssh:open-local-terminal', {
        detail: { initialCommand: cmd, title: titleLabel },
        cancelable: true
      })
      const notPrevented = window.dispatchEvent(ev)
      if (!notPrevented) {
        toast.success(
          isZh ? `已在本地终端准备执行：${cmd}` : `Opened local terminal: ${cmd}`
        )
        return
      }
      const ok = await copyTextCrossPlatform(cmd)
      toast.info(
        ok
          ? isZh
            ? `命令已复制，请在终端执行：${cmd}`
            : `Command copied: ${cmd}`
          : cmd
      )
    },
    [isZh]
  )

  const handleToggleWriteMode = async (nextAllowWrites: boolean) => {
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
  }

  const handleDriverChange = async (value: string) => {
    if (value === CONFIGURE_ACP_VALUE) {
      setDriverModalTool(null)
      setDriverModalOpen(true)
      return
    }
    try {
      await setActiveDriver(value)
      const picked = drivers.find((d) => d.id === value)
      toast.success(
        isZh ? `已切换驱动：${picked?.name || value}` : `Switched driver: ${picked?.name || value}`
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleOneClickAutoDetect = async () => {
    try {
      const res = await autoDetectDrivers()
      const addedCount = res.added.length
      const updatedCount = res.updated.length
      if (addedCount > 0 || updatedCount > 0) {
        toast.success(
          isZh
            ? `已接入 ${addedCount} 个、修复 ${updatedCount} 个本机 CLI`
            : `Connected ${addedCount}, repaired ${updatedCount} CLIs`
        )
      } else if ((res.config.drivers ?? []).length > 0) {
        toast.success(
          isZh ? '已刷新扫描，当前 CLI 驱动均已就绪' : 'All detected CLI drivers are ready'
        )
      } else {
        toast.warning(
          isZh ? '未检测到已安装的主流 CLI，可先安装或手动配置' : 'No supported CLI tools found'
        )
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleQuickUseTool = async (tool: AgentDetectedTool) => {
    const existing = drivers.find((d) => d.id === tool.id)
    if (existing && tool.acpReady) {
      try {
        await setActiveDriver(existing.id)
        toast.success(isZh ? `已切换至 ${tool.name}` : `Switched to ${tool.name}`)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
      return
    }
    if (tool.installed && tool.acpReady && tool.acpCommand) {
      try {
        await saveDriver({
          id: tool.id,
          name: tool.name,
          protocol: 'acp-stdio',
          command: tool.acpCommand,
          args: tool.acpArgs ?? [],
          adapterKind: tool.adapterKind || 'native',
          enabled: true,
          isDefault: true
        })
        toast.success(isZh ? `已一键接入 ${tool.name}` : `Connected ${tool.name}`)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
      return
    }
    setDriverModalTool(tool)
    setDriverModalOpen(true)
  }

  const handleSelectModel = async (nextModel: string) => {
    const clean = nextModel.trim() || 'default'
    setSelectedModel(clean)
    setModelPickerOpen(false)
    setCustomModelInput('')
    if (activeDriver?.id) {
      try {
        await saveDriverModel(activeDriver.id, clean, selectedThinking || '')
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    }
  }

  const handleSelectThinking = async (nextLevel: string) => {
    setSelectedThinking(nextLevel)
    if (activeDriver?.id) {
      try {
        await saveDriverModel(activeDriver.id, selectedModel || 'default', nextLevel)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    }
  }

  const handleRefreshModels = async () => {
    if (!activeDriver?.id) return
    try {
      const res = await loadModels(activeDriver.id, true)
      if (res.authRequired && res.loginCmd) {
        toast.warning(isZh ? `${activeDriver.name} 尚未登录` : `${activeDriver.name} needs login`, {
          action: {
            label: isZh ? '终端登录' : 'Login',
            onClick: () =>
              void handleRunInLocalTerminal(
                res.loginCmd!,
                isZh ? `登录 ${activeDriver.name}` : `Login ${activeDriver.name}`
              )
          }
        })
      } else if (res.models.length > 0) {
        toast.success(
          isZh
            ? `已更新 ${res.models.length} 个模型（${res.source === 'acp-live' ? 'ACP 实时' : '推荐清单'}）`
            : `Loaded ${res.models.length} models`
        )
      } else if (res.warning) {
        toast.info(res.warning)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleNewSession = async () => {
    if (running) return
    try {
      await createSession('', activeHostId || selectedHostIds[0] || '', activeDriver?.id || '')
      setHistoryOpen(false)
      requestAnimationFrame(() => inputRef.current?.focus())
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleCommitRename = async (id: string) => {
    const clean = renameText.trim()
    setRenamingId(null)
    if (!clean) return
    try {
      await renameSession(id, clean)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleUndoTurn = async () => {
    if (running || !activeAiSessionId || messages.length === 0) return
    try {
      await undoLastTurn()
      toast.success(isZh ? '已撤销上一轮对话' : 'Undid last turn')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const sendShortcutLabel = `${modKeyLabel()}+Enter`
  const needsAuth = Boolean(modelResult?.authRequired)
  const showEnvCard = !activeDriverReady || envPanelManualOpen || drivers.length === 0
  const quickPrompts = isZh ? QUICK_PROMPTS_ZH : QUICK_PROMPTS_EN
  const detectedTools = envCheck?.detectedTools ?? []

  // 模型列表合并：ACP 实时返回或预设清单，外加用户当前手填但不在清单内的模型
  const displayModels = useMemo(() => {
    const list = [...models]
    if (
      selectedModel &&
      selectedModel !== 'default' &&
      !list.some((m) => m.id === selectedModel)
    ) {
      list.unshift({
        id: selectedModel,
        displayName: selectedModel,
        provider: 'custom',
        thinkingLevels: []
      })
    }
    return list
  }, [models, selectedModel])

  const filteredModels = useMemo(() => {
    const q = customModelInput.trim().toLowerCase()
    if (!q) return displayModels
    return displayModels.filter(
      (m) => m.id.toLowerCase().includes(q) || m.displayName.toLowerCase().includes(q)
    )
  }, [displayModels, customModelInput])

  const activeModelDisplay = useMemo(() => {
    if (!selectedModel || selectedModel === 'default') {
      return isZh ? '跟随 CLI 默认' : 'CLI Default'
    }
    const found = displayModels.find((m) => m.id === selectedModel)
    return found?.displayName || selectedModel
  }, [selectedModel, displayModels, isZh])

  const thinkingOptions = useMemo(() => {
    const fromModel = models.find((m) => m.id === selectedModel)?.thinkingLevels
    if (fromModel && fromModel.length > 0) return fromModel
    if (modelResult?.thinkingLevels && modelResult.thinkingLevels.length > 0) {
      return modelResult.thinkingLevels
    }
    return ['off', 'low', 'medium', 'high']
  }, [models, selectedModel, modelResult?.thinkingLevels])

  return (
    <>
      <aside
        aria-hidden={!open}
        style={{ width: `${drawerWidth}px` }}
        className={cn(
          'relative h-full shrink-0 flex-col border-l border-line-subtle bg-surface-1',
          open ? 'flex' : 'hidden'
        )}
      >
        {/* 左侧拖拽调宽手柄 */}
        <div
          {...drawerResizeHandle}
          className="arc-split-handle-v absolute inset-y-0 left-0 w-1 -translate-x-1/2"
        />

        {/* 顶部栏：ACP 驱动切换 + 一键识别 + 状态徽章 */}
        <div className="flex h-10 shrink-0 items-center justify-between gap-1.5 border-b border-line-subtle px-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <Bot className="size-4 shrink-0 text-brand" />
            <Select
              value={activeDriver?.id || CONFIGURE_ACP_VALUE}
              disabled={running}
              onValueChange={(v) => void handleDriverChange(v)}
            >
              <SelectTrigger
                size="xs"
                aria-label={t('ai.driver')}
                className="h-7 min-w-0 max-w-[180px] border-none bg-transparent px-1.5 font-semibold shadow-none hover:bg-hover"
              >
                <SelectValue placeholder={isZh ? '选择 ACP 驱动' : 'Select ACP Driver'} />
              </SelectTrigger>
              <SelectContent>
                {enabledDrivers.map((d) => (
                  <SelectItem key={d.id} value={d.id}>
                    {d.name}
                  </SelectItem>
                ))}
                <SelectItem value={CONFIGURE_ACP_VALUE}>
                  + {t('ai.configureAcp')}
                </SelectItem>
              </SelectContent>
            </Select>

            <button
              type="button"
              onClick={() => setEnvPanelManualOpen((v) => !v)}
              title={isZh ? '查看 CLI 探测与一键接入' : 'CLI detection & setup'}
              className="shrink-0 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
            >
              <StatusBadge
                dot
                tone={!activeDriverReady ? 'warning' : needsAuth ? 'warning' : 'success'}
              >
                {!activeDriverReady
                  ? isZh
                    ? '未配置'
                    : 'Setup'
                  : needsAuth
                    ? isZh
                      ? '需登录'
                      : 'Login'
                    : 'ACP'}
              </StatusBadge>
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon-sm"
              disabled={autoDetecting || running}
              onClick={() => void handleOneClickAutoDetect()}
              title={t('ai.rescanTools')}
              aria-label={t('ai.rescanTools')}
            >
              {autoDetecting ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Sparkles className="size-3.5" />
              )}
            </Button>
            <Button
              variant={historyOpen ? 'secondary' : 'ghost'}
              size="icon-sm"
              onClick={() => {
                const next = !historyOpen
                setHistoryOpen(next)
                if (next) void loadSessions(sessionSearch).catch(() => {})
              }}
              title={t('ai.sessions')}
              aria-label={t('ai.sessions')}
            >
              <History className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              disabled={running}
              onClick={() => void handleNewSession()}
              title={t('ai.newSession')}
              aria-label={t('ai.newSession')}
            >
              <Plus className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => setSkillsModalOpen(true)}
              title={isZh ? '管理助手技能' : 'Manage skills'}
              aria-label={isZh ? '管理助手技能' : 'Manage skills'}
            >
              <BookMarked className="size-3.5" />
              <span className="rounded-sm bg-hover px-1 text-[11px] font-medium text-foreground tabular-nums">
                {enabledSkillsCount}
              </span>
            </Button>
            <DropdownMenu openOnHover>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label={t('common.more')}>
                  <MoreHorizontal className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuItem
                  disabled={running || !activeAiSessionId || messages.length === 0}
                  onSelect={() => void handleUndoTurn()}
                >
                  <Undo2 className="size-3.5" />
                  <span>{isZh ? '撤销上一轮对话' : 'Undo Last Turn'}</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={() => {
                    setDriverModalTool(null)
                    setDriverModalOpen(true)
                  }}
                >
                  <Plug className="size-3.5" />
                  <span>{t('ai.configureAcp')}</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => openSettingsModal('pi')}>
                  <Settings className="size-3.5" />
                  <span>{isZh ? 'AI 与密钥设置' : 'AI Settings'}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => setOpen(false)}
              title={isZh ? '收起' : 'Collapse'}
              aria-label={isZh ? '收起 AI 助手' : 'Collapse AI drawer'}
            >
              <X className="size-3.5" />
            </Button>
          </div>
        </div>

        {/* 上下文主机 */}
        <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-3">
          <span className="shrink-0 text-xs font-medium text-muted-foreground">
            {isZh ? '上下文主机' : 'Context Hosts'}
          </span>

          <div className="flex min-w-0 items-center gap-1.5">
            <Popover
              open={hostPickerOpen}
              onOpenChange={(next) => {
                setHostPickerOpen(next)
                if (!next) setHostSearchQuery('')
              }}
            >
              <PopoverTrigger asChild>
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={hosts.length === 0}
                  title={selectedHostNamesTitle}
                  aria-label={isZh ? '选择上下文主机' : 'Select context hosts'}
                  className="max-w-52 gap-1.5 px-2 font-normal"
                >
                  <Server className="size-3 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate tabular-nums">
                    {hosts.length === 0
                      ? isZh
                        ? '暂无主机'
                        : 'No hosts'
                      : validSelectedHostIds.length === 0
                        ? isZh
                          ? `全部主机 (${hosts.length})`
                          : `All (${hosts.length})`
                        : singleSelectedHost
                          ? isZh
                            ? `已选 1 台 · ${singleSelectedHost.name}`
                            : `1 · ${singleSelectedHost.name}`
                          : isZh
                            ? `已选 ${validSelectedHostIds.length} 台`
                            : `${validSelectedHostIds.length} selected`}
                  </span>
                  <ChevronDown
                    className={cn(
                      'size-3 shrink-0 text-muted-foreground transition-transform duration-140',
                      hostPickerOpen && 'rotate-180'
                    )}
                  />
                </Button>
              </PopoverTrigger>

              <PopoverContent
                align="end"
                sideOffset={6}
                className="flex max-h-[min(340px,55vh)] w-72 flex-col gap-2 overflow-hidden p-2"
              >
                {hosts.length > 4 && (
                  <div className="relative shrink-0">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle-foreground" />
                    <Input
                      value={hostSearchQuery}
                      onChange={(e) => setHostSearchQuery(e.target.value)}
                      placeholder={isZh ? '筛选主机名或地址…' : 'Filter hosts…'}
                      className="h-7 pr-6 pl-7 text-xs"
                    />
                    {hostSearchQuery && (
                      <button
                        type="button"
                        aria-label={isZh ? '清空筛选' : 'Clear filter'}
                        onClick={() => setHostSearchQuery('')}
                        className="absolute top-1/2 right-1.5 inline-flex size-4 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground"
                      >
                        <X className="size-3" />
                      </button>
                    )}
                  </div>
                )}

                <div className="flex shrink-0 items-center justify-between gap-2 px-0.5 text-xs">
                  <span className="truncate text-muted-foreground tabular-nums">
                    {validSelectedHostIds.length === 0
                      ? isZh
                        ? `默认全部 (${hosts.length})`
                        : `All (${hosts.length})`
                      : isZh
                        ? `已选 ${validSelectedHostIds.length}/${hosts.length}`
                        : `${validSelectedHostIds.length}/${hosts.length}`}
                  </span>
                  <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
                    {activeHostId && hosts.some((h) => h.id === activeHostId) && (
                      <button
                        type="button"
                        onClick={() => setSelectedHostIds([activeHostId])}
                        className="text-muted-foreground transition-colors hover:text-foreground hover:underline"
                      >
                        {isZh ? '仅当前' : 'Current'}
                      </button>
                    )}
                    {validSelectedHostIds.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setSelectedHostIds([])}
                        className="text-muted-foreground transition-colors hover:text-foreground hover:underline"
                      >
                        {isZh ? '恢复全部' : 'Reset All'}
                      </button>
                    )}
                  </div>
                </div>

                <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-0.5">
                  {filteredPickerHosts.length === 0 ? (
                    <div className="py-5 text-center text-xs text-muted-foreground">
                      {isZh ? '没有匹配的主机' : 'No matching hosts'}
                    </div>
                  ) : (
                    filteredPickerHosts.map((h) => {
                      const checked = validSelectedHostIds.includes(h.id)
                      const isCurrent = h.id === activeHostId
                      return (
                        <label
                          key={h.id}
                          className={cn(
                            'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors select-none',
                            checked
                              ? 'bg-selected text-foreground'
                              : 'text-foreground hover:bg-hover'
                          )}
                        >
                          <Checkbox
                            checked={checked}
                            onCheckedChange={() => toggleHostId(h.id)}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="min-w-0 truncate text-xs font-medium text-foreground">
                                {h.name}
                              </span>
                              {isCurrent && (
                                <span className="shrink-0 rounded-sm bg-hover px-1 text-[10px] font-medium text-brand">
                                  {isZh ? '当前' : 'Active'}
                                </span>
                              )}
                              {h.isProduction && (
                                <span className="shrink-0 rounded-sm bg-[var(--status-danger-bg)] px-1 text-[10px] font-medium text-danger">
                                  {isZh ? '生产' : 'PROD'}
                                </span>
                              )}
                            </div>
                            <div className="truncate font-mono text-[11px] text-subtle-foreground tabular-nums">
                              {h.username}@{h.host}:{h.port}
                            </div>
                          </div>
                        </label>
                      )
                    })
                  )}
                </div>
              </PopoverContent>
            </Popover>

            {messages.length > 0 && !running && (
              <button
                type="button"
                onClick={clearMessages}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
                title={isZh ? '清空当前视图并准备新对话' : 'Clear view'}
              >
                <Eraser className="size-3" />
                <span>{isZh ? '清空' : 'Clear'}</span>
              </button>
            )}
          </div>
        </div>

        {/* 历史会话面板 或 主对话区 */}
        {historyOpen ? (
          <div className="flex min-h-0 flex-1 flex-col p-3">
            <div className="mb-2.5 flex items-center gap-1.5">
              <div className="relative min-w-0 flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={sessionSearch}
                  onChange={(e) => setSessionSearch(e.target.value)}
                  placeholder={isZh ? '搜索历史会话标题…' : 'Search sessions…'}
                  className="h-8 pl-8 text-xs"
                />
              </div>
              <Button size="sm" disabled={running} onClick={() => void handleNewSession()}>
                <Plus className="size-3.5" />
                <span>{t('ai.newSession')}</span>
              </Button>
            </div>

            <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
              {sessionsLoading && aiSessions.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                  <Loader2 className="size-3.5 animate-spin" />
                  <span>{t('common.loading')}</span>
                </div>
              ) : aiSessions.length === 0 ? (
                <div className="py-10 text-center text-xs text-muted-foreground">
                  {isZh ? '暂无历史会话记录' : 'No saved sessions yet'}
                </div>
              ) : (
                aiSessions.map((sess) => {
                  const active = sess.id === activeAiSessionId
                  const editing = renamingId === sess.id
                  return (
                    <div
                      key={sess.id}
                      onClick={() => {
                        if (editing || running) return
                        void selectSession(sess.id)
                          .then(() => setHistoryOpen(false))
                          .catch((err) =>
                            toast.error(err instanceof Error ? err.message : String(err))
                          )
                      }}
                      className={cn(
                        'group flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-2 transition-colors',
                        active ? 'bg-selected text-foreground' : 'hover:bg-hover text-foreground'
                      )}
                    >
                      <div className="min-w-0 flex-1">
                        {editing ? (
                          <Input
                            autoFocus
                            value={renameText}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => setRenameText(e.target.value)}
                            onBlur={() => void handleCommitRename(sess.id)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') void handleCommitRename(sess.id)
                              if (e.key === 'Escape') setRenamingId(null)
                            }}
                            className="h-6 px-1.5 text-xs"
                          />
                        ) : (
                          <div className="truncate text-sm font-medium">
                            {sess.title || t('ai.newSession')}
                          </div>
                        )}
                        <div className="mt-0.5 flex items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
                          <span>{sess.driverId || 'acp'}</span>
                          <span>{sess.messageCount} {isZh ? '条' : 'msgs'}</span>
                          <span>{formatShortTime(sess.updatedAt)}</span>
                        </div>
                      </div>
                      <div
                        className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={running}
                          onClick={() => {
                            setRenamingId(sess.id)
                            setRenameText(sess.title || '')
                          }}
                          title={isZh ? '重命名' : 'Rename'}
                          aria-label={isZh ? '重命名会话' : 'Rename session'}
                        >
                          <Pencil className="size-3" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={running && active}
                          className="text-muted-foreground hover:text-danger"
                          onClick={() =>
                            void deleteSession(sess.id).catch((err) =>
                              toast.error(err instanceof Error ? err.message : String(err))
                            )
                          }
                          title={t('common.delete')}
                          aria-label={t('common.delete')}
                        >
                          <Trash2 className="size-3" />
                        </Button>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </div>
        ) : (
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
            {/* CLI 探测与一键接入卡片 */}
            {showEnvCard && (
              <div className="space-y-2.5 rounded-lg border border-line-subtle bg-surface-2 p-3 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-medium text-foreground">
                    <AlertTriangle
                      className={cn(
                        'size-4 shrink-0',
                        activeDriverReady ? 'text-info' : 'text-warning'
                      )}
                    />
                    <span>{t('ai.envCheck')}</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      size="sm"
                      disabled={autoDetecting}
                      onClick={() => void handleOneClickAutoDetect()}
                    >
                      {autoDetecting ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="size-3.5" />
                      )}
                      <span>{t('ai.rescanTools')}</span>
                    </Button>
                    {activeDriverReady && (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        onClick={() => setEnvPanelManualOpen(false)}
                        title={t('common.close')}
                      >
                        <X className="size-3.5" />
                      </Button>
                    )}
                  </div>
                </div>

                {envCheck && (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <StatusBadge tone={envCheck.hasNode ? 'success' : 'warning'}>
                      Node {envCheck.hasNode ? envCheck.nodeVersion || 'OK' : isZh ? '未安装' : 'Missing'}
                    </StatusBadge>
                    {envCheck.hasPnpm && <StatusBadge tone="neutral">pnpm</StatusBadge>}
                    {envCheck.hasNpm && <StatusBadge tone="neutral">npm</StatusBadge>}
                    {envCheck.hasBrew && <StatusBadge tone="neutral">brew</StatusBadge>}
                    {envCheck.hasWinget && <StatusBadge tone="neutral">winget</StatusBadge>}
                  </div>
                )}

                {/* 需要登录提示 */}
                {needsAuth && modelResult?.loginCmd && (
                  <div className="flex items-center justify-between gap-2 rounded-md border border-warning/40 bg-[var(--status-warning-bg)] px-2.5 py-2 text-xs">
                    <span className="font-medium text-warning">
                      {isZh
                        ? `${activeDriver?.name || 'CLI'} 尚未登录，请先在终端完成授权`
                        : `${activeDriver?.name || 'CLI'} requires authentication`}
                    </span>
                    <Button
                      size="xs"
                      onClick={() =>
                        void handleRunInLocalTerminal(
                          modelResult.loginCmd!,
                          isZh ? `登录 ${activeDriver?.name || 'CLI'}` : 'CLI Login'
                        )
                      }
                    >
                      <KeyRound className="size-3" />
                      <span>{isZh ? '终端登录' : 'Login'}</span>
                    </Button>
                  </div>
                )}

                {detectedTools.length > 0 && (
                  <div className="space-y-1">
                    {detectedTools.map((tool) => {
                      const existing = drivers.find((d) => d.id === tool.id)
                      const isCurrent = existing?.id === activeDriver?.id
                      return (
                        <div
                          key={tool.id}
                          className="flex items-center justify-between gap-2 rounded-md bg-surface-1 px-2.5 py-1.5"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-xs font-medium text-foreground">
                                {tool.name}
                              </span>
                              {tool.installed && (
                                <StatusBadge tone={tool.acpReady ? 'success' : 'warning'}>
                                  {tool.acpReady
                                    ? adapterLabel(tool.adapterKind, isZh)
                                    : isZh
                                      ? '需 Node'
                                      : 'Needs Node'}
                                </StatusBadge>
                              )}
                            </div>
                            <div className="truncate font-mono text-[11px] text-muted-foreground">
                              {tool.installed
                                ? tool.version || tool.acpCommand || tool.resolvedPath || tool.command
                                : tool.installCmd || tool.command}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            {tool.installed && tool.acpReady ? (
                              <Button
                                size="xs"
                                variant={isCurrent ? 'default' : 'secondary'}
                                onClick={() => void handleQuickUseTool(tool)}
                              >
                                {isCurrent
                                  ? isZh
                                    ? '使用中'
                                    : 'Active'
                                  : existing
                                    ? isZh
                                      ? '切换'
                                      : 'Use'
                                    : isZh
                                      ? '一键接入'
                                      : 'Connect'}
                              </Button>
                            ) : tool.installCmd ? (
                              <Button
                                size="xs"
                                variant="secondary"
                                onClick={() =>
                                  void handleRunInLocalTerminal(
                                    tool.installCmd!,
                                    isZh ? `安装 ${tool.name}` : `Install ${tool.name}`
                                  )
                                }
                              >
                                <Terminal className="size-3" />
                                <span>{isZh ? '安装' : 'Install'}</span>
                              </Button>
                            ) : (
                              <Button
                                size="xs"
                                variant="ghost"
                                onClick={() => {
                                  setDriverModalTool(tool)
                                  setDriverModalOpen(true)
                                }}
                              >
                                {isZh ? '配置' : 'Setup'}
                              </Button>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}

                <div className="flex items-center justify-end gap-1.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setDriverModalTool(null)
                      setDriverModalOpen(true)
                    }}
                  >
                    <Plug className="size-3" />
                    <span>{t('ai.configureAcp')}</span>
                  </Button>
                </div>
              </div>
            )}

            {/* 消息列表或快捷排查提示 */}
            {messages.length === 0 ? (
              <div className="space-y-2 py-1">
                <div className="text-xs font-medium text-subtle-foreground">
                  {isZh ? '常用排查' : 'Quick Prompts'}
                </div>
                <div className="divide-y divide-line-subtle overflow-hidden rounded-lg bg-surface-2">
                  {quickPrompts.map((chip) => (
                    <button
                      key={chip}
                      type="button"
                      disabled={running || !activeDriverReady}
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
                    'space-y-2 rounded-lg p-3 text-sm',
                    msg.role === 'user' ? 'ml-6 bg-selected' : 'bg-surface-2'
                  )}
                >
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>
                      {msg.role === 'user'
                        ? isZh
                          ? '我的指令'
                          : 'You'
                        : activeDriver?.name || 'AI'}
                    </span>
                    {msg.status === 'streaming' && (
                      <span className="inline-flex items-center gap-1 text-brand">
                        <Loader2 className="size-3 animate-spin" />
                        <span>{isZh ? '执行中' : 'Running'}</span>
                      </span>
                    )}
                    {msg.status === 'aborted' && (
                      <span className="text-warning">{isZh ? '已中止' : 'Aborted'}</span>
                    )}
                  </div>

                  {msg.thinking && (
                    <details className="rounded-md bg-surface-1 px-2.5 py-1.5 text-xs text-muted-foreground">
                      <summary className="cursor-pointer select-none hover:text-foreground">
                        {isZh ? '思考过程' : 'Thinking'}
                      </summary>
                      <pre className="selectable mt-1.5 max-h-36 overflow-auto font-mono text-xs whitespace-pre-wrap break-all">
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
                              className="flex w-full items-center justify-between gap-2 text-xs"
                            >
                              <span className="flex min-w-0 items-center gap-1.5 truncate">
                                {isOpen ? (
                                  <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                                ) : (
                                  <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
                                )}
                                <Wrench className="size-3 shrink-0 text-info" />
                                <span className="truncate font-mono text-xs text-info">
                                  {tc.toolName}
                                </span>
                              </span>
                              {!tc.done ? (
                                <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
                              ) : tc.isError ? (
                                <StatusBadge tone="danger">{t('common.failed')}</StatusBadge>
                              ) : (
                                <CheckCircle2 className="size-3.5 shrink-0 text-success" />
                              )}
                            </button>
                            {isOpen && (
                              <div className="mt-1.5 space-y-1 border-t border-line-subtle pt-1.5 font-mono text-xs">
                                <pre className="selectable max-h-24 overflow-auto whitespace-pre-wrap break-all text-muted-foreground">
                                  {isZh ? '参数' : 'Args'}: {tc.argsJson}
                                </pre>
                                {tc.resultText && (
                                  <pre className="selectable max-h-36 overflow-auto whitespace-pre-wrap break-all text-foreground">
                                    {isZh ? '输出' : 'Out'}: {tc.resultText}
                                  </pre>
                                )}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}

                  {msg.text &&
                    (msg.role === 'assistant' ? (
                      <AiMarkdownView
                        text={msg.text}
                        streaming={msg.status === 'streaming'}
                        onInsertToTerminal={handleInsertToTerminal}
                      />
                    ) : (
                      <div className="selectable leading-relaxed whitespace-pre-wrap break-words text-foreground">
                        {msg.text}
                      </div>
                    ))}

                  {msg.error && (
                    <div className="rounded-md bg-[var(--status-danger-bg)] px-2.5 py-1.5 text-xs text-danger">
                      {msg.error}
                    </div>
                  )}

                  <PiMessageRunFooter msg={msg} isZh={isZh} />
                </div>
              ))
            )}

            {inlineApprovals.map((req) => (
              <InlineApprovalCard key={req.requestId} req={req} onRespond={respondApproval} />
            ))}

            <div ref={scrollEndRef} />
          </div>
        )}

        {/* 底部模型选择、可调高输入框与权限控制栏 */}
        <div className="relative space-y-2 border-t border-line-subtle bg-surface-1 p-3">
          {/* 顶部横向拖拽调整输入区高度手柄 */}
          <div
            {...inputResizeHandle}
            className="arc-split-handle-h absolute inset-x-0 top-0 h-1 -translate-y-1/2"
          />

          {/* 通用模型选择与思考深度栏（所有 ACP 驱动可用） */}
          <div className="flex items-center gap-1.5">
            <Popover
              open={modelPickerOpen}
              onOpenChange={(next) => {
                setModelPickerOpen(next)
                if (!next) setCustomModelInput('')
              }}
            >
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={!activeDriverReady || running}
                  className="h-7 min-w-0 flex-1 justify-between gap-1.5 px-2 font-normal"
                  title={selectedModel && selectedModel !== 'default' ? selectedModel : activeModelDisplay}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <Cpu className="size-3 shrink-0 text-muted-foreground" />
                    <span className="truncate font-mono text-xs">{activeModelDisplay}</span>
                  </span>
                  <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" sideOffset={6} className="w-72 space-y-2 p-2">
                <div className="flex items-center gap-1.5">
                  <Input
                    value={customModelInput}
                    onChange={(e) => setCustomModelInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && customModelInput.trim()) {
                        e.preventDefault()
                        void handleSelectModel(customModelInput.trim())
                      }
                    }}
                    placeholder={isZh ? '筛选或输入模型 ID 回车' : 'Filter or type model ID'}
                    className="h-7 min-w-0 flex-1 font-mono text-xs"
                  />
                  {customModelInput.trim() && (
                    <Button
                      size="xs"
                      onClick={() => void handleSelectModel(customModelInput.trim())}
                    >
                      {isZh ? '应用' : 'Use'}
                    </Button>
                  )}
                </div>

                {modelResult?.warning && (
                  <div className="rounded bg-surface-2 px-2 py-1 text-[11px] text-warning">
                    {modelResult.warning}
                  </div>
                )}

                <div className="max-h-56 space-y-0.5 overflow-y-auto pr-0.5">
                  <button
                    type="button"
                    onClick={() => void handleSelectModel('default')}
                    className={cn(
                      'flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs transition-colors',
                      !selectedModel || selectedModel === 'default'
                        ? 'bg-selected font-medium text-foreground'
                        : 'text-foreground hover:bg-hover'
                    )}
                  >
                    <span>{isZh ? '跟随 CLI 默认模型' : 'Follow CLI Default'}</span>
                    {(!selectedModel || selectedModel === 'default') && (
                      <Check className="size-3.5 text-brand" />
                    )}
                  </button>

                  {filteredModels.map((m) => {
                    const active = selectedModel === m.id
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => void handleSelectModel(m.id)}
                        className={cn(
                          'flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors',
                          active
                            ? 'bg-selected font-medium text-foreground'
                            : 'text-foreground hover:bg-hover'
                        )}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs">{m.displayName || m.id}</div>
                          {m.displayName && m.displayName !== m.id && (
                            <div className="truncate font-mono text-[10px] text-muted-foreground">
                              {m.id}
                            </div>
                          )}
                        </div>
                        {active && <Check className="size-3.5 shrink-0 text-brand" />}
                      </button>
                    )
                  })}
                </div>
              </PopoverContent>
            </Popover>

            <Button
              size="icon-sm"
              variant="ghost"
              disabled={modelsLoading || !activeDriverReady || running}
              onClick={() => void handleRefreshModels()}
              title={isZh ? '从 ACP 驱动探测可用模型' : 'Probe available models'}
            >
              {modelsLoading ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <RefreshCw className="size-3.5" />
              )}
            </Button>

            <Select
              value={selectedThinking || 'medium'}
              disabled={!activeDriverReady || running}
              onValueChange={(v) => void handleSelectThinking(v)}
            >
              <SelectTrigger size="xs" className="w-auto min-w-[78px] shrink-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {thinkingOptions.map((lvl) => (
                  <SelectItem key={lvl} value={lvl}>
                    {lvl === 'off'
                      ? isZh
                        ? '无思考'
                        : 'Off'
                      : lvl === 'low'
                        ? isZh
                          ? '低强度'
                          : 'Low'
                        : lvl === 'medium'
                          ? isZh
                            ? '中强度'
                            : 'Medium'
                          : lvl === 'high'
                            ? isZh
                              ? '高强度'
                              : 'High'
                            : lvl === 'xhigh'
                              ? isZh
                                ? '极高'
                                : 'XHigh'
                              : lvl}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <Textarea
            ref={inputRef}
            style={{ height: `${inputHeight}px` }}
            value={promptInput}
            onChange={(e) => setPromptInput(e.target.value)}
            placeholder={
              !activeDriverReady
                ? isZh
                  ? '请先在上方点击「一键识别本机 CLI」接入代理'
                  : 'Auto-detect or configure an ACP driver first'
                : isZh
                  ? `描述需要排查的问题（${sendShortcutLabel} 发送）`
                  : `Describe the issue to investigate (${sendShortcutLabel} to send)`
            }
            className="min-h-16 resize-none"
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault()
                void sendPrompt()
              }
            }}
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            {/* 只读排查 / 允许修改 状态切换 */}
            <div
              role="group"
              aria-label={isZh ? '执行权限模式' : 'Execution permission mode'}
              className="inline-flex flex-wrap items-center rounded-md bg-surface-2 p-0.5"
            >
              <button
                type="button"
                disabled={modeBusy || running}
                onClick={() => void handleToggleWriteMode(false)}
                className={cn(
                  'inline-flex h-6 items-center gap-1 rounded-sm px-2 text-xs whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                  !allowWrites
                    ? 'bg-selected font-medium text-success'
                    : 'text-muted-foreground hover:text-foreground'
                )}
                title={isZh ? '仅允许只读排查工具与安全查询命令' : 'Read-only diagnostics only'}
              >
                <ShieldCheck className="size-3.5 shrink-0" />
                <span>{isZh ? '只读排查' : 'Read-Only'}</span>
              </button>
              <button
                type="button"
                disabled={modeBusy || running}
                onClick={() => void handleToggleWriteMode(true)}
                className={cn(
                  'inline-flex h-6 items-center gap-1 rounded-sm px-2 text-xs whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                  allowWrites
                    ? 'bg-[var(--status-warning-bg)] font-medium text-warning'
                    : 'text-muted-foreground hover:text-foreground'
                )}
                title={
                  isZh
                    ? '允许调用文件写入与变更命令（仍受策略与生产/高危审批拦截）'
                    : 'Allow write operations (still guarded by policies and approvals)'
                }
              >
                <ShieldAlert className="size-3.5 shrink-0" />
                <span>{isZh ? '允许修改' : 'Allow Writes'}</span>
              </button>
            </div>

            <div className="ml-auto flex shrink-0 items-center gap-2">
              <span className="text-xs text-subtle-foreground tabular-nums">
                {validSelectedHostIds.length === 0
                  ? isZh
                    ? `全部 ${hosts.length} 台`
                    : `All ${hosts.length}`
                  : isZh
                    ? `已选 ${validSelectedHostIds.length} 台`
                    : `${validSelectedHostIds.length} selected`}
              </span>
              {running ? (
                <Button size="md" variant="destructive" onClick={() => void abortRun()}>
                  <Square className="size-3.5" />
                  <span>{t('ai.stopRun')}</span>
                </Button>
              ) : (
                <Button
                  size="md"
                  disabled={!promptInput.trim() || !activeDriverReady}
                  onClick={() => void sendPrompt()}
                >
                  <Send className="size-3.5" />
                  <span>{isZh ? '发送' : 'Send'}</span>
                </Button>
              )}
            </div>
          </div>
        </div>
      </aside>

      <PiSkillsManagerModal open={skillsModalOpen} onOpenChange={setSkillsModalOpen} />
      <AgentDriverModal
        open={driverModalOpen}
        onOpenChange={(next) => {
          setDriverModalOpen(next)
          if (!next) setDriverModalTool(null)
        }}
        initialTool={driverModalTool}
      />
    </>
  )
}

/**
 * 停泊保活容器：首次打开前零渲染；打开后收起仅隐藏 DOM，保留多轮草稿、流式输出与会话上下文不丢。
 */
export function PiAgentDrawer() {
  const open = useUiStore((s) => s.piDrawerOpen)
  const [mounted, setMounted] = useState(open)

  useEffect(() => {
    if (open && !mounted) {
      setMounted(true)
    }
  }, [open, mounted])

  if (!mounted) return null
  return <PiAgentDrawerInner open={open} />
}
