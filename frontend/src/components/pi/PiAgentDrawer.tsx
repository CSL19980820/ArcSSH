import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent
} from 'react'
import { toast } from 'sonner'
import {
  AlertTriangle,
  BookMarked,
  Bot,
  ChevronDown,
  Eraser,
  History,
  KeyRound,
  Loader2,
  MoreHorizontal,
  Pencil,
  Plug,
  Plus,
  Search,
  Server,
  Settings,
  Sparkles,
  Terminal,
  Trash2,
  Undo2,
  X
} from '@/components/icons'
import { useShallow } from 'zustand/react/shallow'
import { useI18n } from '@/lib/i18n'
import { copyTextCrossPlatform } from '@/lib/platform'
import { matchPinyinFields } from '@/lib/pinyin'
import {
  fitSessionTerminals,
  focusTerminal,
  hasTerminal,
  sendInputToTerminal
} from '@/lib/terminalRegistry'
import { useHostsStore } from '@/stores/hostsStore'
import { computeEffectiveHostIds, usePiStore } from '@/stores/piStore'
import {
  findLeafPane,
  isPendingSessionId,
  useSessionsStore
} from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import type { AgentDetectedTool } from '@/types/arcssh'
import { AskUserCard } from '@/components/ai-elements'
import { PiComposer } from '@/components/pi/PiComposer'
import { DrawerConversationArea } from '@/components/pi/PiMessageList'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Separator } from '@/components/ui/separator'
import { StatusBadge } from '@/components/ui/status-badge'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

const LazyAgentDriverModal = lazy(() =>
  import('@/components/pi/AgentDriverModal').then((m) => ({ default: m.AgentDriverModal }))
)
const LazyPiSkillsManagerModal = lazy(() =>
  import('@/components/pi/PiSkillsManagerModal').then((m) => ({ default: m.PiSkillsManagerModal }))
)

const CONFIGURE_ACP_VALUE = '__configure_acp__'
const DRAWER_MIN_WIDTH = 360
const DRAWER_DEFAULT_WIDTH = 420

function clampDrawerWidth(val: number): number {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const maxW = Math.max(DRAWER_MIN_WIDTH, Math.min(900, vw - 420))
  return Math.min(maxW, Math.max(DRAWER_MIN_WIDTH, Math.round(val)))
}

/** 仅适配当前处于可见会话视图中的终端，彻底避免抽屉开关/调宽惊动后台隐藏标签页 */
function fitVisibleSessionTerminals() {
  const sessState = useSessionsStore.getState()
  if (sessState.activeView !== 'session') return
  const targetSessionId = sessState.activeSessionId
  if (targetSessionId) {
    fitSessionTerminals(targetSessionId)
  }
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

const PiAgentDrawerInner = memo(function PiAgentDrawerInner({ open }: { open: boolean }) {
  const { isZh, t } = useI18n()
  const setOpen = useUiStore((s) => s.setPiDrawerOpen)
  const openSettingsModal = useUiStore((s) => s.openSettingsModal)

  const hosts = useHostsStore((s) => s.hosts)
  const aiDrawerWidthPref = useHostsStore((s) => s.prefs.aiDrawerWidth)
  const updatePrefs = useHostsStore((s) => s.updatePrefs)

  // 最小化字符串投影订阅：终端 cwd/标题/日志变动绝不触发 AI 抽屉重渲染
  const openRemoteHostKey = useSessionsStore((s) => {
    let key = ''
    for (let i = 0; i < s.sessions.length; i++) {
      const item = s.sessions[i]
      if (item.isLocal || !item.hostId || isPendingSessionId(item.sessionId)) continue
      key += (key ? ',' : '') + item.hostId
    }
    return key
  })
  const activeHostId = useSessionsStore((s) => {
    if (s.activeView !== 'session' || !s.activeSessionId) return ''
    return s.sessionById[s.activeSessionId]?.hostId ?? ''
  })

  // 顶层彻底隔离 messages / models / promptInput 等高频变动字段
  const {
    status,
    envCheck,
    autoDetecting,
    drivers,
    activeDriverId,
    sessions: aiSessions,
    sessionsLoading,
    activeSessionId: activeAiSessionId,
    sessionSearch,
    needsAuth,
    authLoginCmd,
    enabledSkillsCount,
    hasMessages,
    manualHostIds,
    dismissedOpenHostIds,
    firstPendingQuestion,
    running,
    initEvents,
    detachHostId,
    toggleContextHost,
    resetHostsToOpen,
    clearAllContextHosts,
    selectAllContextHosts,
    respondQuestion,
    setSessionSearch,
    loadStatusAndConfig,
    detectEnvironment,
    autoDetectDrivers,
    setActiveDriver,
    saveDriver,
    loadSessions,
    createSession,
    selectSession,
    renameSession,
    deleteSession,
    undoLastTurn,
    loadModels,
    warmupDriver,
    loadSkills,
    startRun,
    clearMessages
  } = usePiStore(
    useShallow((s) => {
      let enabledSkills = 0
      for (let i = 0; i < s.skills.length; i++) {
        if (s.skills[i].enabled) enabledSkills += 1
      }
      return {
        status: s.status,
        envCheck: s.envCheck,
        autoDetecting: s.autoDetecting,
        drivers: s.drivers,
        activeDriverId: s.activeDriverId,
        sessions: s.sessions,
        sessionsLoading: s.sessionsLoading,
        activeSessionId: s.activeSessionId,
        sessionSearch: s.sessionSearch,
        needsAuth: Boolean(s.modelResult?.authRequired),
        authLoginCmd: s.modelResult?.loginCmd || '',
        enabledSkillsCount: enabledSkills,
        hasMessages: s.messages.length > 0,
        manualHostIds: s.manualHostIds,
        dismissedOpenHostIds: s.dismissedOpenHostIds,
        firstPendingQuestion: s.pendingQuestions[0] ?? null,
        running: s.running,
        initEvents: s.initEvents,
        detachHostId: s.detachHostId,
        toggleContextHost: s.toggleContextHost,
        resetHostsToOpen: s.resetHostsToOpen,
        clearAllContextHosts: s.clearAllContextHosts,
        selectAllContextHosts: s.selectAllContextHosts,
        respondQuestion: s.respondQuestion,
        setSessionSearch: s.setSessionSearch,
        loadStatusAndConfig: s.loadStatusAndConfig,
        detectEnvironment: s.detectEnvironment,
        autoDetectDrivers: s.autoDetectDrivers,
        setActiveDriver: s.setActiveDriver,
        saveDriver: s.saveDriver,
        loadSessions: s.loadSessions,
        createSession: s.createSession,
        selectSession: s.selectSession,
        renameSession: s.renameSession,
        deleteSession: s.deleteSession,
        undoLastTurn: s.undoLastTurn,
        loadModels: s.loadModels,
        warmupDriver: s.warmupDriver,
        loadSkills: s.loadSkills,
        startRun: s.startRun,
        clearMessages: s.clearMessages
      }
    })
  )

  const [skillsModalOpen, setSkillsModalOpen] = useState(false)
  const [driverModalOpen, setDriverModalOpen] = useState(false)
  const [driverModalTool, setDriverModalTool] = useState<AgentDetectedTool | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [envPanelManualOpen, setEnvPanelManualOpen] = useState(false)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameText, setRenameText] = useState('')
  const [hostPickerOpen, setHostPickerOpen] = useState(false)
  const [hostSearchQuery, setHostSearchQuery] = useState('')
  const [conversationResetSeq, setConversationResetSeq] = useState(0)
  const [focusSignal, setFocusSignal] = useState(0)
  const [draggingWidth, setDraggingWidth] = useState(false)

  const [initializing, setInitializing] = useState(true)
  const warmedDriverRef = useRef<string>('')
  const prevOpenRef = useRef<boolean>(open)
  const asideRef = useRef<HTMLElement | null>(null)
  const drawerWidthRef = useRef<number>(clampDrawerWidth(aiDrawerWidthPref || DRAWER_DEFAULT_WIDTH))
  const widthDragStartRef = useRef<{ x: number; w: number } | null>(null)

  useEffect(() => {
    if (draggingWidth) return
    const next = clampDrawerWidth(aiDrawerWidthPref || DRAWER_DEFAULT_WIDTH)
    drawerWidthRef.current = next
    if (asideRef.current) {
      asideRef.current.style.width = `${next}px`
    }
  }, [aiDrawerWidthPref, draggingWidth])

  // 零 React 重渲染的侧边拖拽调宽：拖动过程只改单个 DOM width，松手后落盘并仅适配当前可见终端
  useEffect(() => {
    if (!draggingWidth) return
    const prevCursor = document.body.style.cursor
    const prevSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const onMove = (e: PointerEvent) => {
      const start = widthDragStartRef.current
      if (!start) return
      const next = clampDrawerWidth(start.w - (e.clientX - start.x))
      if (next !== drawerWidthRef.current) {
        drawerWidthRef.current = next
        if (asideRef.current) {
          asideRef.current.style.width = `${next}px`
        }
      }
    }

    const onEnd = () => {
      setDraggingWidth(false)
      widthDragStartRef.current = null
      const finalWidth = drawerWidthRef.current
      void updatePrefs({ aiDrawerWidth: finalWidth }).catch(() => {})
      requestAnimationFrame(() => fitVisibleSessionTerminals())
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
  }, [draggingWidth, updatePrefs])

  const handleWidthPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    widthDragStartRef.current = { x: e.clientX, w: asideRef.current!.offsetWidth }
    setDraggingWidth(true)
  }, [])

  const handleWidthDoubleClick = useCallback(() => {
    const resetW = clampDrawerWidth(DRAWER_DEFAULT_WIDTH)
    drawerWidthRef.current = resetW
    if (asideRef.current) {
      asideRef.current.style.width = `${resetW}px`
    }
    void updatePrefs({ aiDrawerWidth: resetW }).catch(() => {})
    requestAnimationFrame(() => fitVisibleSessionTerminals())
  }, [updatePrefs])

  const handleWidthKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home') return
      e.preventDefault()
      const next =
        e.key === 'Home'
          ? clampDrawerWidth(DRAWER_DEFAULT_WIDTH)
          : clampDrawerWidth(asideRef.current!.offsetWidth + (e.key === 'ArrowLeft' ? 16 : -16))
      drawerWidthRef.current = next
      if (asideRef.current) {
        asideRef.current.style.width = `${next}px`
      }
      void updatePrefs({ aiDrawerWidth: next }).catch(() => {})
      requestAnimationFrame(() => fitVisibleSessionTerminals())
    },
    [updatePrefs]
  )

  const hostsById = useMemo(() => new Map(hosts.map((h) => [h.id, h.name])), [hosts])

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

  useEffect(() => {
    initEvents()
    let alive = true
    let rafId = 0
    const curState = usePiStore.getState()
    const ensureConfig = curState.config
      ? Promise.resolve()
      : loadStatusAndConfig()
    void ensureConfig
      .then(() => {
        if (!alive) return undefined
        const curDrivers = usePiStore.getState().drivers
        if (curDrivers.length === 0) {
          return autoDetectDrivers()
        }
        return undefined
      })
      .catch((error) => {
        if (alive) toast.error(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (alive) setInitializing(false)
      })
    if (curState.sessions.length === 0 && !curState.sessionsLoading) {
      void loadSessions('').catch(() => {})
    }
    rafId = window.requestAnimationFrame(() => {
      if (!alive) return
      const s = usePiStore.getState()
      if (s.skills.length === 0 && !s.skillsLoading) {
        void loadSkills().catch(() => {})
      }
    })
    return () => {
      alive = false
      window.cancelAnimationFrame(rafId)
    }
  }, [initEvents, loadStatusAndConfig, autoDetectDrivers, loadSkills, loadSessions])

  // 仅当尚无可用驱动或手动打开 CLI 探测卡时按需拉取环境扫描（带 60s 后端缓存）
  useEffect(() => {
    if (!open || initializing) return
    if ((!activeDriverReady || envPanelManualOpen) && !envCheck) {
      void detectEnvironment().catch(() => {})
    }
  }, [open, initializing, activeDriverReady, envPanelManualOpen, envCheck, detectEnvironment])

  // 当抽屉打开或切换活跃驱动时，仅在尚未命中缓存时拉取模型，并对后台进程预热做按驱动去重
  useEffect(() => {
    if (!open || !activeDriverId || !activeDriverReady) return
    const raf = window.requestAnimationFrame(() => {
      const s = usePiStore.getState()
      const hasCachedModels =
        s.modelResult?.driverId === activeDriverId && s.models.length > 0
      if (!hasCachedModels && !s.modelsLoading) {
        void loadModels(activeDriverId, false).catch(() => {})
      }
      if (warmedDriverRef.current !== activeDriverId) {
        warmedDriverRef.current = activeDriverId
        void warmupDriver(activeDriverId)
      }
    })
    return () => window.cancelAnimationFrame(raf)
  }, [open, activeDriverId, activeDriverReady, loadModels, warmupDriver])

  // 抽屉开关实际切换且当前处于会话视图时，才适配当前可见终端，零后台标签页与静默预挂载重排
  useEffect(() => {
    if (prevOpenRef.current === open) return
    prevOpenRef.current = open
    if (useSessionsStore.getState().activeView !== 'session') return
    const timer = window.setTimeout(() => fitVisibleSessionTerminals(), 140)
    return () => window.clearTimeout(timer)
  }, [open])

  useEffect(() => {
    if (!historyOpen) return
    const timer = window.setTimeout(() => {
      void loadSessions(sessionSearch).catch(() => {})
    }, 180)
    return () => window.clearTimeout(timer)
  }, [historyOpen, sessionSearch, loadSessions])

  const validAllHostIds = useMemo(() => hosts.map((h) => h.id), [hosts])

  const openHostIds = useMemo(() => {
    if (!openRemoteHostKey) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const id of openRemoteHostKey.split(',')) {
      if (!id || !hostsById.has(id) || seen.has(id)) continue
      seen.add(id)
      out.push(id)
    }
    return out
  }, [openRemoteHostKey, hostsById])

  const effectiveHostIds = useMemo(
    () =>
      computeEffectiveHostIds(
        openHostIds,
        manualHostIds,
        dismissedOpenHostIds,
        validAllHostIds
      ),
    [openHostIds, manualHostIds, dismissedOpenHostIds, validAllHostIds]
  )

  const effectiveHosts = useMemo(() => {
    const hostMap = new Map(hosts.map((h) => [h.id, h]))
    return effectiveHostIds
      .map((id) => hostMap.get(id))
      .filter((h): h is (typeof hosts)[number] => Boolean(h))
  }, [hosts, effectiveHostIds])

  const effectiveActiveHostId = useMemo(
    () => (activeHostId && effectiveHostIds.includes(activeHostId) ? activeHostId : ''),
    [activeHostId, effectiveHostIds]
  )

  const openHostIdSet = useMemo(() => new Set(openHostIds), [openHostIds])

  const filteredPickerHosts = useMemo(() => {
    if (!hostPickerOpen) {
      return { opened: [] as typeof hosts, others: [] as typeof hosts, total: 0 }
    }
    const q = hostSearchQuery.trim()
    const base = !q
      ? hosts
      : hosts.filter((h) =>
          matchPinyinFields([h.name, h.host, h.username, h.note, ...(h.tags ?? [])], q)
        )
    const opened: typeof base = []
    const others: typeof base = []
    for (const h of base) {
      if (openHostIdSet.has(h.id)) opened.push(h)
      else others.push(h)
    }
    return { opened, others, total: base.length }
  }, [hostPickerOpen, hosts, hostSearchQuery, openHostIdSet])

  const contextSummary = useMemo(() => {
    if (effectiveHosts.length === 0) return ''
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
    async (text: string) => {
      if (!text.trim() || usePiStore.getState().running) return
      setHistoryOpen(false)
      setConversationResetSeq((seq) => seq + 1)
      await startRun(text, effectiveActiveHostId, contextSummary, effectiveHostIds)
    },
    [startRun, effectiveActiveHostId, contextSummary, effectiveHostIds]
  )

  const handleInsertToTerminal = useCallback(
    (code: string) => {
      const safeCmd = code.replace(/[\r\n]+$/, '')
      if (!safeCmd.trim()) return

      const s = useSessionsStore.getState()
      let targetShellId = ''
      if (s.activeView === 'session' && s.activeTabId) {
        const tab = s.tabs.find((item) => item.tabId === s.activeTabId)
        if (tab) {
          const focused = findLeafPane(tab.root, tab.focusedPaneId)
          if (focused?.shellId && hasTerminal(focused.shellId)) {
            targetShellId = focused.shellId
          }
        }
      }
      if (!targetShellId && s.activeSessionId) {
        const mapped = s.activeShellBySession[s.activeSessionId]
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
    [isZh]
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

  const handleOneClickAutoDetect = useCallback(async () => {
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
  }, [autoDetectDrivers, isZh])

  const handleQuickUseTool = useCallback(
    async (tool: AgentDetectedTool) => {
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
    },
    [drivers, setActiveDriver, saveDriver, isZh]
  )

  const handleNewSession = async () => {
    if (running) return
    try {
      await createSession(
        '',
        effectiveActiveHostId || effectiveHostIds[0] || '',
        activeDriver?.id || ''
      )
      setHistoryOpen(false)
      setFocusSignal((v) => v + 1)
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
    if (running || !activeAiSessionId || !hasMessages) return
    try {
      await undoLastTurn()
      toast.success(isZh ? '已撤销上一轮对话' : 'Undid last turn')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const showEnvCard = !initializing && (!activeDriverReady || envPanelManualOpen || drivers.length === 0)
  const detectedTools = envCheck?.detectedTools ?? []

  const envCardNode = useMemo(() => {
    if (!showEnvCard) return null
    return (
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

        {needsAuth && authLoginCmd && (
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
                  authLoginCmd,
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
    )
  }, [
    showEnvCard,
    activeDriverReady,
    autoDetecting,
    envCheck,
    needsAuth,
    authLoginCmd,
    activeDriver?.name,
    activeDriver?.id,
    detectedTools,
    drivers,
    isZh,
    t,
    handleOneClickAutoDetect,
    handleRunInLocalTerminal,
    handleQuickUseTool
  ])

  return (
    <>
      <aside
        ref={asideRef}
        aria-hidden={!open}
        style={{ width: `${drawerWidthRef.current}px` }}
        className={cn(
          'relative h-full max-w-full flex-col border-l border-line-subtle bg-surface-1 arc-pane-contain md:min-w-[360px]',
          open ? 'flex' : 'hidden'
        )}
      >
        {/* 左侧零重渲染拖拽调宽手柄 */}
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={isZh ? '拖动调整 AI 助手抽屉宽度' : 'Resize AI drawer width'}
          data-separator={draggingWidth ? 'active' : undefined}
          title={isZh ? '拖动调整 AI 助手抽屉宽度（双击恢复默认）' : 'Drag to resize AI drawer (double-click to reset)'}
          onPointerDown={handleWidthPointerDown}
          onDoubleClick={handleWidthDoubleClick}
          onKeyDown={handleWidthKeyDown}
          className="arc-split-handle-v absolute inset-y-0 left-0 w-1 -translate-x-1/2"
        />

        {/* 顶部栏：ACP 驱动切换 + 状态徽章 + 工具按钮 */}
        <div className="flex h-10 shrink-0 items-center justify-between gap-1.5 border-b border-line-subtle px-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <Bot className="size-4 shrink-0 text-brand" />
            <Select
              value={activeDriver?.id || CONFIGURE_ACP_VALUE}
              disabled={running || initializing}
              onValueChange={(v) => void handleDriverChange(v)}
            >
              <SelectTrigger
                size="xs"
                aria-label={t('ai.driver')}
                className="h-7 min-w-0 max-w-[180px] border-none bg-transparent px-1.5 font-semibold shadow-none hover:bg-hover"
              >
                <SelectValue placeholder={t('ai.selectDriver')} />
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

            {initializing ? (
              <Loader2 className="size-3.5 shrink-0 animate-spin" aria-label={t('common.loading')} />
            ) : (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => setEnvPanelManualOpen((v) => !v)}
                    aria-label={t('ai.cliDetectionBtn')}
                    className="shrink-0 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
                  >
                    <StatusBadge
                      dot
                      tone={!activeDriverReady ? 'warning' : needsAuth ? 'warning' : 'success'}
                    >
                      {!activeDriverReady
                        ? t('ai.driverNotReady')
                        : needsAuth
                          ? t('ai.driverNeedsLogin')
                          : 'ACP'}
                    </StatusBadge>
                  </button>
                </TooltipTrigger>
                <TooltipContent>{t('ai.cliDetectionBtn')}</TooltipContent>
              </Tooltip>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  disabled={initializing || autoDetecting || running}
                  onClick={() => void handleOneClickAutoDetect()}
                  aria-label={t('ai.rescanTools')}
                >
                  {autoDetecting ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="size-3.5" />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('ai.rescanTools')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant={historyOpen ? 'secondary' : 'ghost'}
                  size="icon-sm"
                  onClick={() => {
                    const next = !historyOpen
                    setHistoryOpen(next)
                    if (next) void loadSessions(sessionSearch).catch(() => {})
                  }}
                  aria-label={t('ai.sessions')}
                >
                  <History className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('ai.sessions')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  disabled={running}
                  onClick={() => void handleNewSession()}
                  aria-label={t('ai.newSession')}
                >
                  <Plus className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('ai.newSession')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => setSkillsModalOpen(true)}
                  aria-label={t('ai.manageSkills')}
                >
                  <BookMarked className="size-3.5" />
                  <span className="rounded-sm bg-hover px-1 text-[11px] font-medium text-foreground tabular-nums">
                    {enabledSkillsCount}
                  </span>
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('ai.manageSkills')}</TooltipContent>
            </Tooltip>
            <DropdownMenu openOnHover>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label={t('common.more')}>
                  <MoreHorizontal className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuItem
                  disabled={running || !activeAiSessionId || !hasMessages}
                  onSelect={() => void handleUndoTurn()}
                >
                  <Undo2 className="size-3.5" />
                  <span>{t('ai.undoTurn')}</span>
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
                  <span>{t('ai.aiAndKeySettings')}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Separator orientation="vertical" className="mx-0.5 h-4" />
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => setOpen(false)}
                  aria-label={t('ai.collapseDrawer')}
                >
                  <X className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('ai.collapse')}</TooltipContent>
            </Tooltip>
          </div>
        </div>

        {/* 上下文主机芯片栏 */}
        <div className="flex min-h-9 shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-3 py-1">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
            <span className="shrink-0 text-xs font-medium text-muted-foreground">
              {t('ai.contextHosts')}
            </span>

            {effectiveHosts.length === 0 ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Badge
                    variant="outline"
                    className="h-5 shrink-0 cursor-default px-1.5 text-[11px] font-normal text-subtle-foreground"
                  >
                    {t('ai.hostScopeNone')}
                  </Badge>
                </TooltipTrigger>
                <TooltipContent>{t('ai.hostScopeNoneTip')}</TooltipContent>
              </Tooltip>
            ) : (
              <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
                {effectiveHosts.slice(0, 2).map((h) => (
                  <span
                    key={h.id}
                    className="inline-flex h-5 max-w-[130px] shrink-0 items-center gap-1 rounded-md border border-line-subtle bg-surface-2 pl-1.5 pr-1 text-[11px] text-foreground"
                  >
                    <Server className="size-2.5 shrink-0 text-brand" />
                    <span
                      className="truncate"
                      title={`${h.name} (${h.username}@${h.host}:${h.port})`}
                    >
                      {h.name}
                    </span>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          disabled={running}
                          aria-label={t('ai.detachHostTip', { name: h.name })}
                          onClick={() => detachHostId(h.id, openHostIds)}
                          className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                        >
                          <X className="size-2.5" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>{t('ai.detachHostTip', { name: h.name })}</TooltipContent>
                    </Tooltip>
                  </span>
                ))}
                {effectiveHosts.length > 2 && (
                  <HoverCard openDelay={100} closeDelay={180}>
                    <HoverCardTrigger asChild>
                      <button
                        type="button"
                        aria-label={t('ai.attachedHostsTitle', { count: effectiveHosts.length })}
                        className="inline-flex h-5 shrink-0 cursor-default items-center rounded-md border border-line-subtle bg-surface-2 px-1.5 font-mono text-[10px] font-medium text-muted-foreground tabular-nums transition-colors hover:border-line hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/50"
                      >
                        {t('ai.moreHostsCount', { count: effectiveHosts.length - 2 })}
                      </button>
                    </HoverCardTrigger>
                    <HoverCardContent
                      align="start"
                      sideOffset={6}
                      className="w-64 overflow-hidden border-line p-0 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2 border-b border-line-subtle bg-surface-2/45 px-2.5 py-2">
                        <span className="text-[11px] font-medium text-foreground tabular-nums">
                          {t('ai.attachedHostsTitle', { count: effectiveHosts.length })}
                        </span>
                        {!running && (
                          <button
                            type="button"
                            onClick={() => clearAllContextHosts(openHostIds)}
                            className="text-[11px] text-muted-foreground transition-colors hover:text-foreground hover:underline"
                          >
                            {t('ai.clearAllHosts')}
                          </button>
                        )}
                      </div>
                      <div className="max-h-56 space-y-0.5 overflow-y-auto p-1.5">
                        {effectiveHosts.map((h) => {
                          const isCurrent = h.id === activeHostId
                          const isOpen = openHostIdSet.has(h.id)
                          return (
                            <div
                              key={h.id}
                              className="group flex items-center gap-2 rounded-md px-2 py-1.5 transition-colors hover:bg-hover"
                            >
                              <Server
                                className={cn(
                                  'size-3 shrink-0',
                                  isOpen ? 'text-brand' : 'text-muted-foreground'
                                )}
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <span className="min-w-0 truncate text-xs font-medium text-foreground">
                                    {h.name}
                                  </span>
                                  {isCurrent && (
                                    <span className="shrink-0 rounded-sm bg-selected px-1 text-[10px] font-medium text-brand">
                                      {t('ai.activeHostBadge')}
                                    </span>
                                  )}
                                  {h.isProduction && (
                                    <span className="shrink-0 rounded-sm bg-[var(--status-danger-bg)] px-1 text-[10px] font-medium text-danger">
                                      {isZh ? '生产' : 'PROD'}
                                    </span>
                                  )}
                                </div>
                                <div className="truncate font-mono text-[10px] text-subtle-foreground tabular-nums">
                                  {h.username}@{h.host}:{h.port}
                                </div>
                              </div>
                              {!running && (
                                <button
                                  type="button"
                                  aria-label={t('ai.detachHostTip', { name: h.name })}
                                  title={t('ai.detachHostTip', { name: h.name })}
                                  onClick={() => detachHostId(h.id, openHostIds)}
                                  className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-3 hover:text-foreground"
                                >
                                  <X className="size-3" />
                                </button>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </HoverCardContent>
                  </HoverCard>
                )}
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {hasMessages && !running && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={clearMessages}
                    aria-label={t('ai.clearChat')}
                    className="inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
                  >
                    <Eraser className="size-3" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>{t('ai.clearChat')}</TooltipContent>
              </Tooltip>
            )}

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
                  aria-label={t('ai.selectContextHosts')}
                  className="h-6 gap-1 px-1.5 font-normal"
                >
                  <Plus className="size-3 shrink-0 text-muted-foreground" />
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
                className="flex max-h-[min(360px,58vh)] w-72 flex-col gap-2 overflow-hidden p-2"
              >
                {hosts.length > 4 && (
                  <div className="relative shrink-0">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle-foreground" />
                    <Input
                      value={hostSearchQuery}
                      onChange={(e) => setHostSearchQuery(e.target.value)}
                      placeholder={t('ai.filterHostsPlaceholder')}
                      className="h-7 pr-6 pl-7 text-xs"
                    />
                    {hostSearchQuery && (
                      <button
                        type="button"
                        aria-label={t('ai.clearFilter')}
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
                    {t('ai.selectedOfTotal', {
                      selected: effectiveHostIds.length,
                      total: hosts.length
                    })}
                  </span>
                  <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
                    {openHostIds.length > 0 && (
                      <button
                        type="button"
                        disabled={running}
                        onClick={() => resetHostsToOpen()}
                        className="text-muted-foreground transition-colors hover:text-foreground hover:underline disabled:opacity-40"
                      >
                        {t('ai.onlyOpenHosts', { count: openHostIds.length })}
                      </button>
                    )}
                    {hosts.length > 0 && (
                      <button
                        type="button"
                        disabled={running}
                        onClick={() => selectAllContextHosts(validAllHostIds)}
                        className="text-muted-foreground transition-colors hover:text-foreground hover:underline disabled:opacity-40"
                      >
                        {t('ai.selectAllHosts', { count: hosts.length })}
                      </button>
                    )}
                    {effectiveHostIds.length > 0 && (
                      <button
                        type="button"
                        disabled={running}
                        onClick={() => clearAllContextHosts(openHostIds)}
                        className="text-muted-foreground transition-colors hover:text-foreground hover:underline disabled:opacity-40"
                      >
                        {t('ai.clearAllHosts')}
                      </button>
                    )}
                  </div>
                </div>

                <div className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5">
                  {filteredPickerHosts.total === 0 ? (
                    <div className="py-5 text-center text-xs text-muted-foreground">
                      {t('ai.noMatchingHosts')}
                    </div>
                  ) : (
                    <>
                      {[
                        {
                          key: 'open',
                          label: filteredPickerHosts.opened.length > 0 ? t('ai.openSessionsGroup') : '',
                          items: filteredPickerHosts.opened
                        },
                        {
                          key: 'other',
                          label:
                            filteredPickerHosts.opened.length > 0 && filteredPickerHosts.others.length > 0
                              ? t('ai.otherHostsGroup')
                              : '',
                          items: filteredPickerHosts.others
                        }
                      ].map(
                        (group) =>
                          group.items.length > 0 && (
                            <div key={group.key} className="space-y-0.5">
                              {group.label && (
                                <div className="px-2 pt-1 text-[10px] font-medium tracking-wide text-subtle-foreground uppercase">
                                  {group.label}
                                </div>
                              )}
                              {group.items.map((h) => {
                                const checked = effectiveHostIds.includes(h.id)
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
                                      disabled={running}
                                      onCheckedChange={() => toggleContextHost(h.id, openHostIds)}
                                    />
                                    <div className="min-w-0 flex-1">
                                      <div className="flex min-w-0 items-center gap-1.5">
                                        <span className="min-w-0 truncate text-xs font-medium text-foreground">
                                          {h.name}
                                        </span>
                                        {isCurrent && (
                                          <span className="shrink-0 rounded-sm bg-hover px-1 text-[10px] font-medium text-brand">
                                            {t('ai.activeHostBadge')}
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
                              })}
                            </div>
                          )
                      )}
                    </>
                  )}
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </div>

        {/* 历史会话面板 或 独立隔离的主对话区 */}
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
          <DrawerConversationArea
            open={open && !historyOpen}
            activeDriverReady={activeDriverReady}
            driverName={activeDriver?.name || 'AI'}
            hostsById={hostsById}
            resetSeq={conversationResetSeq}
            envCardNode={envCardNode}
            onInsertToTerminal={handleInsertToTerminal}
            onSendQuickPrompt={sendPrompt}
          />
        )}

        {/* 固定停靠交互提问卡片：独立于消息滚动流，底栏操作按钮永不被顶出视野 */}
        {!historyOpen && firstPendingQuestion && (
          <div className="shrink-0 border-t border-line-subtle bg-surface-1/95 px-3 py-2">
            <AskUserCard
              key={firstPendingQuestion.requestId}
              req={firstPendingQuestion}
              onRespond={respondQuestion}
            />
          </div>
        )}

        {/* 独立隔离的一体化 AI Composer 输入卡片 */}
        <PiComposer
          activeDriverId={activeDriver?.id || ''}
          activeDriverName={activeDriver?.name}
          activeDriverReady={activeDriverReady}
          focusSignal={focusSignal}
          onSendPrompt={sendPrompt}
          onRunInLocalTerminal={handleRunInLocalTerminal}
        />
      </aside>

      {skillsModalOpen && (
        <Suspense fallback={null}>
          <LazyPiSkillsManagerModal open={skillsModalOpen} onOpenChange={setSkillsModalOpen} />
        </Suspense>
      )}
      {driverModalOpen && (
        <Suspense fallback={null}>
          <LazyAgentDriverModal
            open={driverModalOpen}
            onOpenChange={(next) => {
              setDriverModalOpen(next)
              if (!next) setDriverModalTool(null)
            }}
            initialTool={driverModalTool}
          />
        </Suspense>
      )}
    </>
  )
})

/**
 * 停泊保活容器：由外层 LazyPiDrawerSlot 首帧承接按需挂载，打开后切换隐藏/展示保留上下文不丢。
 */
export function PiAgentDrawer() {
  const open = useUiStore((s) => s.piDrawerOpen)
  return <PiAgentDrawerInner open={open} />
}
