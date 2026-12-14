import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  ArrowLeft,
  Bot,
  Check,
  Code2,
  Download,
  FileCode2,
  FolderSearch,
  History,
  Info,
  Keyboard,
  Palette,
  Radar,
  Radio,
  RefreshCw,
  Search,
  Server,
  Settings,
  Shield,
  Terminal,
  Zap
} from '@/components/icons'
import { useShallow } from 'zustand/react/shallow'
import { searchHistory } from '@/lib/commandHistory'
import { formatShortcutDisplay, resolveKeybindings } from '@/lib/keybindings'
import { formatQuickConnectTarget, parseQuickConnect } from '@/lib/quickConnect'
import { sendInputToTerminal } from '@/lib/terminalRegistry'
import { ARC_THEMES } from '@/lib/themes'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { useServicesStore } from '@/stores/servicesStore'
import { findLeafPane, useSessionsStore } from '@/stores/sessionsStore'
import { useSnippetsStore } from '@/stores/snippetsStore'
import { useUiStore } from '@/stores/uiStore'
import type { MountedService } from '@/types/arcssh'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'

const EMPTY_SERVICES: MountedService[] = []

const HOST_ENV_DOT: Record<string, string> = {
  red: 'bg-env-red',
  orange: 'bg-env-orange',
  blue: 'bg-env-blue',
  green: 'bg-env-green',
  purple: 'bg-env-purple'
}

interface PaletteItem {
  id: string
  category: 'quick' | 'remote-file' | 'host' | 'snippet' | 'history' | 'service' | 'action' | 'theme'
  title: string
  subtitle: string
  hint?: string
  colorDot?: string
  themePreview?: [string, string]
  themeActive?: boolean
  keepOpen?: boolean
  keywords: string
  run: (opts?: { shiftKey?: boolean; modKey?: boolean }) => void | Promise<void>
}

/**
 * 避免将普通中文关键词误判为快速直连地址：仅在具备明显 SSH 语法或主机地址特征时置顶快速直连项。
 */
function looksLikeDirectAddress(raw: string): boolean {
  const s = raw.trim()
  if (!s || s.startsWith('/')) return false
  if (/^ssh(\s+|:\/\/)/i.test(s)) return true
  if (s.includes('@') || s.includes(':')) return true
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(s)) return true
  if (/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(s)) return true
  return false
}

function looksLikeRemoteFilePath(raw: string): boolean {
  const s = raw.trim()
  return s.startsWith('/') && s.length > 1 && !/\s/.test(s)
}

function CommandPaletteInner() {
  const { hosts, currentTheme, showExtensions, customKeybindings } = useHostsStore(
    useShallow((s) => ({
      hosts: s.hosts,
      currentTheme: s.prefs.theme,
      showExtensions: s.prefs.showExtensions,
      customKeybindings: s.prefs.keybindings
    }))
  )
  const resolvedKeybindings = useMemo(
    () => resolveKeybindings(customKeybindings),
    [customKeybindings]
  )
  const snippets = useSnippetsStore((s) => s.snippets)
  const { activeView, activeTabId, activeSessionId, tabs, sessionById, broadcastEnabled } =
    useSessionsStore(
      useShallow((s) => ({
        activeView: s.activeView,
        activeTabId: s.activeTabId,
        activeSessionId: s.activeSessionId,
        tabs: s.tabs,
        sessionById: s.sessionById,
        broadcastEnabled: s.broadcast.enabled
      }))
    )

  const setCommandPaletteOpen = useUiStore((s) => s.setCommandPaletteOpen)
  const piDrawerOpen = useUiStore((s) => s.piDrawerOpen)

  const [mode, setMode] = useState<'all' | 'theme'>('all')
  const [query, setQuery] = useState('')
  const [selectedIdx, setSelectedIdx] = useState(0)
  const listRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    void useSnippetsStore.getState().loadSnippets().catch(() => {})
  }, [])

  const activeContext = useMemo(() => {
    if (activeView !== 'session' || !activeTabId) return null
    const tab = tabs.find((t) => t.tabId === activeTabId)
    if (!tab) return null
    const leaf = findLeafPane(tab.root, tab.focusedPaneId)
    const session = leaf ? sessionById[leaf.sessionId] : undefined
    return {
      tabId: tab.tabId,
      paneId: leaf?.paneId ?? tab.focusedPaneId,
      sessionId: leaf?.sessionId ?? tab.primarySessionId,
      shellId: leaf?.shellId ?? '',
      hostId: session?.hostId ?? '',
      hostName: session?.hostName ?? ''
    }
  }, [activeView, activeTabId, tabs, sessionById])

  const currentThemeMeta = useMemo(
    () => ARC_THEMES.find((t) => t.id === currentTheme) ?? ARC_THEMES[0],
    [currentTheme]
  )

  const quickTarget = useMemo(() => {
    if (mode !== 'all' || !looksLikeDirectAddress(query)) return null
    return parseQuickConnect(query)
  }, [mode, query])

  const directRemotePath = useMemo(() => {
    if (mode !== 'all' || !activeContext?.sessionId) return null
    return looksLikeRemoteFilePath(query) ? query.trim() : null
  }, [mode, activeContext?.sessionId, query])

  const historyMatches = useMemo(() => {
    if (mode !== 'all') return []
    return searchHistory(query, {
      hostId: activeContext?.hostId,
      limit: query.trim() ? 8 : 4
    })
  }, [mode, query, activeContext?.hostId])

  const services = useServicesStore((s) => (showExtensions ? s.services : EMPTY_SERVICES))

  const filtered = useMemo<PaletteItem[]>(() => {
    const q = query.trim().toLowerCase()
    const out: PaletteItem[] = []

    // 专属主题切换子视图
    if (mode === 'theme') {
      for (const theme of ARC_THEMES) {
        const kw = `${theme.id} ${theme.name} ${theme.subtitle} ${theme.mode}`.toLowerCase()
        if (q && !kw.includes(q)) continue
        out.push({
          id: `theme:${theme.id}`,
          category: 'theme',
          title: theme.name,
          subtitle: theme.subtitle,
          hint: theme.id === currentTheme ? '当前使用' : theme.mode === 'light' ? '浅色' : '深色',
          themePreview: [theme.previewColors[0], theme.previewColors[2]],
          themeActive: theme.id === currentTheme,
          keywords: kw,
          run: () => void useHostsStore.getState().updatePrefs({ theme: theme.id })
        })
      }
      return out
    }

    // 0a. 直接输入远端绝对路径时置顶打开编辑器
    if (directRemotePath && activeContext?.sessionId) {
      out.push({
        id: 'remote:direct-path',
        category: 'remote-file',
        title: `打开远端文件 ${directRemotePath}`,
        subtitle: `在当前会话（${activeContext.hostName || 'SSH'}）中编辑`,
        hint: 'Enter 编辑',
        keywords: directRemotePath.toLowerCase(),
        run: () => {
          useUiStore.getState().openFileEditor(activeContext.sessionId, directRemotePath)
        }
      })
    }

    // 0b. 直接输入 SSH 地址时置顶快速直连
    if (quickTarget) {
      const targetText = formatQuickConnectTarget(quickTarget)
      out.push({
        id: 'quick:direct',
        category: 'quick',
        title: `快速直连 ${targetText}`,
        subtitle: quickTarget.identityFile
          ? `私钥 ${quickTarget.identityFile}`
          : '回车打开认证确认并立即连接',
        hint: 'Enter 直连',
        keywords: query.toLowerCase(),
        run: () => {
          useUiStore.getState().openQuickConnectModal(query.trim())
        }
      })
    }

    // 0c. 置顶常用快捷入口：快速打开远端文件（有活跃会话时）+ 切换主题
    const pinnedCommands: PaletteItem[] = [
      ...(activeContext?.sessionId
        ? [
            {
              id: 'act:quick-open-remote-file',
              category: 'remote-file' as const,
              title: '快速打开远端文件',
              subtitle: `搜索或输入路径打开 ${activeContext.hostName || '当前主机'} 上的远端文件`,
              hint: resolvedKeybindings['workspace.quickOpenFile']
                ? formatShortcutDisplay(resolvedKeybindings['workspace.quickOpenFile'])
                : undefined,
              keywords: 'open file remote sftp edit 打开远端文件 编辑文件 配置文件',
              run: () => {
                useUiStore.getState().openQuickOpenFile(activeContext.sessionId)
              }
            }
          ]
        : []),
      {
        id: 'act:switch-theme',
        category: 'theme',
        title: '切换主题',
        subtitle: `当前：${currentThemeMeta?.name ?? currentTheme}（共 ${ARC_THEMES.length} 套深浅配色）`,
        hint: '选择主题',
        themePreview: currentThemeMeta
          ? [currentThemeMeta.previewColors[0], currentThemeMeta.previewColors[2]]
          : undefined,
        keepOpen: true,
        keywords: 'theme color dark light zhuti 切换主题 外观 配色 深色 浅色',
        run: () => {
          setMode('theme')
          setQuery('')
          setSelectedIdx(0)
          requestAnimationFrame(() => inputRef.current?.focus())
        }
      }
    ]

    for (const cmd of pinnedCommands) {
      if (!q || cmd.keywords.includes(q) || cmd.title.toLowerCase().includes(q)) {
        out.push(cmd)
      }
    }

    // 1. SSH 主机列表
    for (const h of hosts) {
      const kw = `${h.name} ${h.host} ${h.username} ${h.note} ${(h.tags ?? []).join(' ')}`.toLowerCase()
      if (q && !kw.includes(q)) continue
      out.push({
        id: `host:${h.id}`,
        category: 'host',
        title: h.name,
        subtitle: `${h.username}@${h.host}:${h.port}${h.tags && h.tags.length > 0 ? ` [${h.tags.join(', ')}]` : ''}`,
        hint: activeContext ? 'Enter 连接 / Shift+Enter 分屏' : 'Enter 连接',
        colorDot: h.color ? HOST_ENV_DOT[h.color] : undefined,
        keywords: kw,
        run: async (opts) => {
          try {
            const sessions = useSessionsStore.getState()
            if (opts?.shiftKey && activeContext) {
              await sessions.splitPane(activeContext.tabId, activeContext.paneId, 'horizontal', {
                hostId: h.id
              })
            } else {
              await sessions.connectHost(h.id, { reuseExisting: !opts?.modKey })
            }
          } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err))
          }
        }
      })
    }

    // 2. 快捷命令
    const snippetCap = q ? 8 : 4
    let snippetCount = 0
    for (const sn of snippets) {
      if (snippetCount >= snippetCap) break
      const kw = `${sn.name} ${sn.body} ${(sn.tags ?? []).join(' ')}`.toLowerCase()
      if (q && !kw.includes(q)) continue
      snippetCount += 1
      out.push({
        id: `snippet:${sn.id}`,
        category: 'snippet',
        title: sn.name,
        subtitle: sn.body.replace(/\s+/g, ' ').slice(0, 80),
        hint: activeContext
          ? sn.dangerous
            ? '高危需确认执行'
            : 'Enter 执行 / Shift+Enter 填入'
          : 'Enter 复制',
        keywords: kw,
        run: async (opts) => {
          if (!activeContext?.shellId) {
            await navigator.clipboard.writeText(sn.body)
            toast.success('已复制快捷命令')
            return
          }
          window.dispatchEvent(
            new CustomEvent('arcssh:run-snippet', {
              detail: {
                snippet: sn,
                sessionId: activeContext.sessionId,
                shellId: activeContext.shellId,
                mode: opts?.shiftKey ? 'insert' : 'run'
              }
            })
          )
        }
      })
    }

    // 3. 本地命令历史
    if (historyMatches.length > 0 && (q || activeContext)) {
      for (const entry of historyMatches) {
        out.push({
          id: `hist:${entry.command}`,
          category: 'history',
          title: entry.command,
          subtitle: `本地历史（使用 ${entry.count} 次）`,
          hint: activeContext ? 'Enter 填入 / Shift+Enter 执行' : 'Enter 复制',
          keywords: entry.command.toLowerCase(),
          run: async (opts) => {
            if (!activeContext?.shellId) {
              await navigator.clipboard.writeText(entry.command)
              toast.success('已复制历史命令')
              return
            }
            sendInputToTerminal(
              activeContext.shellId,
              opts?.shiftKey ? `${entry.command}\r` : entry.command
            )
          }
        })
      }
    }

    // 4. 扩展服务（仅在开启扩展时出现）
    if (showExtensions) {
      for (const svc of services) {
        const kw = `${svc.name} ${svc.appType} ${svc.workDir} ${svc.frontendUrl}`.toLowerCase()
        if (q && !kw.includes(q)) continue
        out.push({
          id: `svc:${svc.id}`,
          category: 'service',
          title: svc.name,
          subtitle: `${svc.appType.toUpperCase()} ${svc.workDir || `:${svc.frontendPort || svc.backendPorts[0] || ''}`}`,
          hint: '打开目录',
          keywords: kw,
          run: async () => {
            try {
              await useSessionsStore.getState().openSessionAtPath(svc.hostId, svc.workDir || '/')
            } catch (err) {
              toast.error(err instanceof Error ? err.message : String(err))
            }
          }
        })
      }
    }

    // 5. 常用应用操作
    const actions: PaletteItem[] = [
      {
        id: 'act:quick-connect',
        category: 'action',
        title: '快速直连 SSH 主机',
        subtitle: '免建档输入地址与凭据立即连接',
        keywords: 'quick connect ssh 直连 快速连接',
        run: () => useUiStore.getState().openQuickConnectModal(query.trim())
      },
      {
        id: 'act:hosts',
        category: 'action',
        title: '切换到主机管理',
        subtitle: '查看主机分组与连接列表',
        keywords: 'hosts zhujiguanli 主机列表',
        run: () => useSessionsStore.getState().switchToHosts()
      },
      {
        id: 'act:refresh-hosts',
        category: 'action',
        title: '刷新主机列表',
        subtitle: '重新同步本地主机与分组配置',
        keywords: 'refresh reload hosts 刷新主机列表',
        run: () => void useHostsStore.getState().refreshList()
      },
      {
        id: 'act:new-host',
        category: 'action',
        title: '新建主机配置',
        subtitle: '保存新的 SSH 服务器连接',
        keywords: 'new create host 新建主机',
        run: () => useUiStore.getState().openNewHostModal('')
      },
      {
        id: 'act:broadcast',
        category: 'action',
        title: broadcastEnabled ? '关闭多窗格广播输入' : '开启多窗格广播输入',
        subtitle: '同步向多个终端窗格发送命令',
        hint: resolvedKeybindings['broadcast.toggle']
          ? formatShortcutDisplay(resolvedKeybindings['broadcast.toggle'])
          : undefined,
        keywords: 'broadcast sync 广播 同步输入',
        run: () => useSessionsStore.getState().toggleBroadcast()
      },
      ...(activeContext?.shellId
        ? [
            {
              id: 'act:history-search',
              category: 'action' as const,
              title: '搜索本机命令历史',
              subtitle: '模糊检索跨主机历史命令并快速填入',
              hint: resolvedKeybindings['terminal.historySearch']
                ? formatShortcutDisplay(resolvedKeybindings['terminal.historySearch'])
                : undefined,
              keywords: 'history search lishi 命令历史 历史搜索',
              run: () => useUiStore.getState().openHistorySearch()
            },
            {
              id: 'act:export-log',
              category: 'action' as const,
              title: '导出当前终端日志',
              subtitle: '保存当前终端缓冲区内容为 .log 文件',
              hint: resolvedKeybindings['terminal.exportLog']
                ? formatShortcutDisplay(resolvedKeybindings['terminal.exportLog'])
                : undefined,
              keywords: 'export log dump 导出日志 终端日志 留痕',
              run: () => {
                window.dispatchEvent(
                  new CustomEvent('arcssh:export-terminal-log', {
                    detail: {
                      sessionId: activeContext.sessionId,
                      shellId: activeContext.shellId
                    }
                  })
                )
              }
            }
          ]
        : []),
      {
        id: 'act:mcp',
        category: 'action',
        title: '打开 MCP 设置',
        subtitle: '接入 AI 客户端、分级权限树与调用审计',
        keywords: 'mcp ai claude cursor 权限 接入 审计',
        run: () => useUiStore.getState().openSettingsModal('mcp')
      },
      {
        id: 'act:shortcuts',
        category: 'action',
        title: '快捷键设置',
        subtitle: '查看与自定义终端和工作区快捷键',
        keywords: 'shortcuts keybindings 快捷键',
        run: () => useUiStore.getState().openSettingsModal('shortcuts')
      },
      {
        id: 'act:settings',
        category: 'action',
        title: '应用设置',
        subtitle: '主题、字体、终端交互与文件配置',
        hint: resolvedKeybindings['app.settings']
          ? formatShortcutDisplay(resolvedKeybindings['app.settings'])
          : undefined,
        keywords: 'settings appearance terminal 设置 外观 终端',
        run: () => useUiStore.getState().openSettingsModal('appearance')
      },
      {
        id: 'act:about',
        category: 'action',
        title: '打开关于与检查更新',
        subtitle: '查看版本信息、数据目录与检测新版本',
        keywords: 'about version update 关于 版本 检查更新',
        run: () => useUiStore.getState().openSettingsModal('about')
      }
    ]

    if (showExtensions) {
      actions.push(
        {
          id: 'act:services',
          category: 'action',
          title: '切换到服务监控',
          subtitle: '查看已挂载服务端口与状态',
          keywords: 'services fuwu 服务监控',
          run: () => useSessionsStore.getState().switchToServices()
        },
        {
          id: 'act:pi',
          category: 'action',
          title: piDrawerOpen ? '收起 Pi 助手' : '打开 Pi 助手',
          subtitle: 'AI 运维排查抽屉',
          keywords: 'pi agent 助手',
          run: () => useUiStore.getState().setPiDrawerOpen(!piDrawerOpen)
        }
      )
    }

    for (const act of actions) {
      if (!q || act.keywords.includes(q) || act.title.toLowerCase().includes(q)) {
        out.push(act)
      }
    }

    // 6. 输入搜索词时也直接匹配具体主题项
    if (q) {
      for (const theme of ARC_THEMES) {
        const kw = `theme zhuti 主题 ${theme.id} ${theme.name} ${theme.mode}`.toLowerCase()
        if (!kw.includes(q)) continue
        out.push({
          id: `theme:${theme.id}`,
          category: 'theme',
          title: `切换主题：${theme.name}`,
          subtitle: theme.subtitle,
          hint: theme.id === currentTheme ? '当前使用' : theme.mode === 'light' ? '浅色' : '深色',
          themePreview: [theme.previewColors[0], theme.previewColors[2]],
          themeActive: theme.id === currentTheme,
          keywords: kw,
          run: () => void useHostsStore.getState().updatePrefs({ theme: theme.id })
        })
      }
    }

    return out.slice(0, 26)
  }, [
    mode,
    query,
    quickTarget,
    directRemotePath,
    hosts,
    snippets,
    historyMatches,
    services,
    showExtensions,
    currentTheme,
    currentThemeMeta,
    activeContext,
    activeSessionId,
    broadcastEnabled,
    piDrawerOpen,
    resolvedKeybindings
  ])

  useEffect(() => {
    setSelectedIdx((i) => Math.min(i, Math.max(0, filtered.length - 1)))
  }, [filtered.length])

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${selectedIdx}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [selectedIdx])

  const executeItem = (
    item: PaletteItem,
    opts?: { shiftKey?: boolean; modKey?: boolean }
  ) => {
    if (!item.keepOpen) {
      setCommandPaletteOpen(false)
    }
    void item.run(opts)
  }

  const renderIcon = (item: PaletteItem) => {
    if (item.category === 'quick') return <Zap className="size-4 shrink-0 text-warning" />
    if (item.category === 'remote-file') {
      return item.id === 'remote:direct-path' ? (
        <FileCode2 className="size-4 shrink-0 text-info" />
      ) : (
        <FolderSearch className="size-4 shrink-0 text-info" />
      )
    }
    if (item.category === 'host') {
      return item.colorDot ? (
        <span className="inline-flex size-4 shrink-0 items-center justify-center">
          <span className={cn('size-1.5 rounded-full', item.colorDot)} />
        </span>
      ) : (
        <Terminal className="size-4 shrink-0 text-muted-foreground" />
      )
    }
    if (item.category === 'snippet') return <Code2 className="size-4 shrink-0 text-success" />
    if (item.category === 'history') return <History className="size-4 shrink-0 text-info" />
    if (item.category === 'service') return <Radar className="size-4 shrink-0 text-info" />
    if (item.category === 'theme') {
      if (item.themePreview) {
        return (
          <span className="flex h-3.5 w-5 shrink-0 overflow-hidden rounded-sm">
            <span className="flex-1" style={{ backgroundColor: item.themePreview[0] }} />
            <span className="flex-1" style={{ backgroundColor: item.themePreview[1] }} />
          </span>
        )
      }
      return <Palette className="size-4 shrink-0 text-warning" />
    }
    if (item.id === 'act:broadcast') return <Radio className="size-4 shrink-0 text-warning" />
    if (item.id === 'act:history-search') return <History className="size-4 shrink-0 text-info" />
    if (item.id === 'act:export-log') return <Download className="size-4 shrink-0 text-success" />
    if (item.id === 'act:refresh-hosts') {
      return <RefreshCw className="size-4 shrink-0 text-muted-foreground" />
    }
    if (item.id === 'act:mcp') return <Shield className="size-4 shrink-0 text-muted-foreground" />
    if (item.id === 'act:about') return <Info className="size-4 shrink-0 text-muted-foreground" />
    if (item.id === 'act:shortcuts') {
      return <Keyboard className="size-4 shrink-0 text-muted-foreground" />
    }
    if (item.id === 'act:hosts') return <Server className="size-4 shrink-0 text-muted-foreground" />
    if (item.id === 'act:pi') return <Bot className="size-4 shrink-0 text-muted-foreground" />
    if (item.id === 'act:quick-connect') return <Zap className="size-4 shrink-0 text-warning" />
    return <Settings className="size-4 shrink-0 text-muted-foreground" />
  }

  return (
    <Dialog open onOpenChange={setCommandPaletteOpen}>
      <DialogContent
        instant
        showCloseButton={false}
        className="flex h-[min(540px,72vh)] flex-col gap-0 overflow-hidden rounded-xl border-0 bg-surface-3 p-0 shadow-[var(--shadow-dialog)] sm:max-w-xl"
      >
        <DialogTitle className="sr-only">命令面板</DialogTitle>
        <div
          data-dialog-drag-handle=""
          className="flex shrink-0 items-center gap-2.5 border-b border-line-subtle px-3.5 py-2.5 select-none"
        >
          {mode === 'theme' ? (
            <button
              type="button"
              onClick={() => {
                setMode('all')
                setQuery('')
                setSelectedIdx(0)
                requestAnimationFrame(() => inputRef.current?.focus())
              }}
              title="返回命令面板"
              aria-label="返回命令面板"
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-[color,background-color,transform] duration-120 active:scale-95 hover:bg-hover hover:text-foreground"
            >
              <ArrowLeft className="size-4" />
            </button>
          ) : (
            <Search className="size-4 shrink-0 text-muted-foreground" />
          )}

          <Input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setSelectedIdx(0)
            }}
            placeholder={
              mode === 'theme'
                ? '搜索配色主题'
                : activeContext
                  ? '搜索主机、命令，或输入 /path、user@host'
                  : '输入 user@host:port 直连，或搜索主机、命令'
            }
            autoFocus
            className="h-7 border-0 bg-transparent px-0 text-md shadow-none focus-visible:border-0 focus-visible:bg-transparent focus-visible:ring-0"
            onKeyDown={(e) => {
              if (e.key === 'Backspace' && !query && mode === 'theme') {
                e.preventDefault()
                setMode('all')
                setSelectedIdx(0)
                return
              }
              if (e.key === 'Escape' && mode === 'theme') {
                e.preventDefault()
                e.stopPropagation()
                setMode('all')
                setQuery('')
                setSelectedIdx(0)
                return
              }
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setSelectedIdx((i) => (filtered.length > 0 ? (i + 1) % filtered.length : 0))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setSelectedIdx((i) =>
                  filtered.length > 0 ? (i - 1 + filtered.length) % filtered.length : 0
                )
              } else if (e.key === 'Enter' && filtered[selectedIdx]) {
                e.preventDefault()
                executeItem(filtered[selectedIdx], {
                  shiftKey: e.shiftKey,
                  modKey: e.ctrlKey || e.metaKey
                })
              }
            }}
          />
          <span className="shrink-0 rounded-sm bg-hover px-1.5 py-0.5 font-mono text-xs leading-none text-subtle-foreground">
            ESC
          </span>
        </div>

        <div ref={listRef} className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <div className="flex h-full items-center justify-center text-base text-muted-foreground">
              {mode === 'theme'
                ? '没有匹配的配色主题'
                : '无匹配项，可直接输入 root@ip:22 快速连接'}
            </div>
          ) : (
            filtered.map((item, idx) => {
              const active = idx === selectedIdx
              return (
                <button
                  key={item.id}
                  data-idx={idx}
                  type="button"
                  role="option"
                  aria-selected={active}
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={(e) =>
                    executeItem(item, { shiftKey: e.shiftKey, modKey: e.ctrlKey || e.metaKey })
                  }
                  className={cn(
                    'flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-left transition-[color,background-color,transform] duration-120 active:scale-[0.99]',
                    active ? 'bg-selected text-foreground' : 'text-foreground hover:bg-hover'
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    {renderIcon(item)}
                    <div className="min-w-0">
                      <div
                        className={cn(
                          'truncate text-base font-medium text-foreground',
                          item.category === 'history' && 'font-mono text-sm'
                        )}
                      >
                        {item.title}
                      </div>
                      <div className="truncate text-sm text-muted-foreground">
                        {item.subtitle}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {item.themeActive && <Check className="size-3.5 text-brand" />}
                    {item.hint && (
                      <span className="rounded-sm bg-hover px-1.5 py-0.5 text-xs text-muted-foreground">
                        {item.hint}
                      </span>
                    )}
                  </div>
                </button>
              )
            })
          )}
        </div>

        <div
          data-dialog-drag-handle=""
          className="flex h-7 shrink-0 items-center justify-between border-t border-line-subtle bg-surface-2 px-3 text-xs text-subtle-foreground select-none"
        >
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <span className="font-mono text-muted-foreground">↑↓</span>
              <span>选择</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="font-mono text-muted-foreground">↵</span>
              <span>执行</span>
            </span>
            {mode === 'all' ? (
              <span className="inline-flex items-center gap-1">
                <span className="font-mono text-muted-foreground">⇧↵</span>
                <span>分屏 / 填入</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1">
                <span className="font-mono text-muted-foreground">⌫</span>
                <span>返回</span>
              </span>
            )}
          </div>
          <span className="font-mono tabular-nums">{filtered.length} 项</span>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function CommandPalette() {
  const open = useUiStore((s) => s.commandPaletteOpen)
  if (!open) return null
  return <CommandPaletteInner />
}

export default CommandPalette
