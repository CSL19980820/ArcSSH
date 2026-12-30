import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  ArrowLeft,
  ArrowUpDown,
  Bot,
  Check,
  Code2,
  Download,
  FileCode2,
  FolderSearch,
  FolderSync,
  History,
  Info,
  Keyboard,
  KeyRound,
  Network,
  Palette,
  Radar,
  Radio,
  RefreshCw,
  ScrollText,
  Search,
  Server,
  Settings,
  Shield,
  TerminalSquare,
  Zap
} from '@/components/icons'
import { useShallow } from 'zustand/react/shallow'
import { DistroAvatar } from '@/components/host/DistroAvatar'
import { searchHistory } from '@/lib/commandHistory'
import { useI18n } from '@/lib/i18n'
import { formatShortcutDisplay, resolveKeybindings } from '@/lib/keybindings'
import { createHostMatcher } from '@/lib/hostSearch'
import { matchPinyinFields, matchPinyinQuery } from '@/lib/pinyin'
import { formatQuickConnectTarget, parseQuickConnect } from '@/lib/quickConnect'
import { dispatchHistoryCommand, resolveActiveShellTarget } from '@/components/terminal/commandTarget'
import {
  ARC_THEMES,
  buildEyeCareTogglePatch,
  buildShellThemeSelectionPatch,
  useEffectiveShellTheme,
  type ArcThemeDefinition
} from '@/lib/themes'
import { cn } from '@/lib/utils'
import { formatHostAddress } from '@/lib/hostAddress'
import { useHostProbesStore } from '@/stores/hostProbesStore'
import { useHostsStore } from '@/stores/hostsStore'
import { useServicesStore } from '@/stores/servicesStore'
import { findLeafPane, useSessionsStore } from '@/stores/sessionsStore'
import { useSnippetsStore } from '@/stores/snippetsStore'
import { useUiStore } from '@/stores/uiStore'
import type { MountedService } from '@/types/arcssh'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'

const EMPTY_SERVICES: MountedService[] = []
const RESULT_LIMIT = 26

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
  hostOsName?: string
  hostOsHint?: string
  hostTags?: string[]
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
  const { t, isZh } = useI18n()
  const probes = useHostProbesStore((s) => s.probes)
  const { hosts, themePrefs, showExtensions, customKeybindings } = useHostsStore(
    useShallow((s) => ({
      hosts: s.hosts,
      themePrefs: s.prefs,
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

  const currentThemeMeta = useEffectiveShellTheme(themePrefs)

  const applyShellTheme = (theme: ArcThemeDefinition) => {
    void useHostsStore.getState().updatePrefs(buildShellThemeSelectionPatch(themePrefs, theme))
  }

  const quickTarget = useMemo(() => {
    if (mode !== 'all' || !looksLikeDirectAddress(query)) return null
    return parseQuickConnect(query)
  }, [mode, query])

  const directRemotePath = useMemo(() => {
    if (mode !== 'all' || !activeContext?.sessionId) return null
    return looksLikeRemoteFilePath(query) ? query.trim() : null
  }, [mode, activeContext?.sessionId, query])

  const historyMatches = useMemo(() => {
    if (mode !== 'all' || (!query.trim() && !activeContext)) return []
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
        const kw = `${theme.id} ${theme.name} ${theme.subtitle} ${theme.mode}${theme.eyeCare ? ' 护眼 eye-care' : ''}`
        if (q && !matchPinyinQuery(kw, q)) continue
        const isCurrent = theme.id === currentThemeMeta.id
        out.push({
          id: `theme:${theme.id}`,
          category: 'theme',
          title: theme.name,
          subtitle: theme.subtitle,
          hint: isCurrent
            ? isZh
              ? '当前使用'
              : 'Active'
            : theme.eyeCare
              ? t('settings.themeEyeCare')
              : theme.mode === 'light'
                ? t('settings.themeLight')
                : t('settings.themeDark'),
          themePreview: [theme.previewColors[0], theme.previewColors[2]],
          themeActive: isCurrent,
          keywords: kw.toLowerCase(),
          run: () => applyShellTheme(theme)
        })
      }
      return out
    }

    // 0a. 直接输入远端绝对路径时置顶打开编辑器
    if (directRemotePath && activeContext?.sessionId) {
      out.push({
        id: 'remote:direct-path',
        category: 'remote-file',
        title: isZh ? `打开远端文件 ${directRemotePath}` : `Open remote file ${directRemotePath}`,
        subtitle: isZh
          ? `在当前会话（${activeContext.hostName || 'SSH'}）中编辑`
          : `Edit in current session (${activeContext.hostName || 'SSH'})`,
        hint: isZh ? 'Enter 编辑' : 'Enter Edit',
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
        title: isZh ? `快速直连 ${targetText}` : `Quick Connect ${targetText}`,
        subtitle: quickTarget.identityFile
          ? isZh
            ? `私钥 ${quickTarget.identityFile}`
            : `Key ${quickTarget.identityFile}`
          : isZh
            ? '回车打开认证确认并立即连接'
            : 'Press Enter to confirm auth and connect',
        hint: isZh ? 'Enter 直连' : 'Enter Connect',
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
              title: isZh ? '快速打开远端文件' : 'Quick Open Remote File',
              subtitle: isZh
                ? `搜索或输入路径打开 ${activeContext.hostName || '当前主机'} 上的远端文件`
                : `Search or enter path on ${activeContext.hostName || 'current host'}`,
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
        title: isZh ? '切换主题' : 'Switch Theme',
        subtitle: isZh
          ? `当前：${currentThemeMeta.name}（共 ${ARC_THEMES.length} 套深浅配色）`
          : `Current: ${currentThemeMeta.name} (${ARC_THEMES.length} themes)`,
        hint: isZh ? '选择主题' : 'Choose',
        themePreview: [currentThemeMeta.previewColors[0], currentThemeMeta.previewColors[2]],
        keepOpen: true,
        keywords: 'theme color dark light eye care zhuti 切换主题 外观 配色 深色 浅色 护眼',
        run: () => {
          setMode('theme')
          setQuery('')
          setSelectedIdx(0)
          requestAnimationFrame(() => inputRef.current?.focus())
        }
      },
      {
        id: 'act:toggle-eye-care',
        category: 'theme',
        title:
          themePrefs.themeMode === 'eye-care' || currentThemeMeta.eyeCare
            ? t('nav.eyeCareOff')
            : t('nav.eyeCareOn'),
        subtitle: isZh
          ? '在护眼绿/暖杏与常规外观模式间切换'
          : 'Toggle between Eye Care and regular theme mode',
        hint: t('settings.themeEyeCare'),
        themePreview: ['#e3eee5', '#2a7d5f'],
        themeActive: Boolean(themePrefs.themeMode === 'eye-care' || currentThemeMeta.eyeCare),
        keywords: 'eye care green warm huyan 护眼模式 豆沙绿 暖杏 防蓝光',
        run: () => {
          void useHostsStore.getState().updatePrefs(buildEyeCareTogglePatch(themePrefs))
        }
      }
    ]

    for (const cmd of pinnedCommands) {
      if (!q || matchPinyinFields([cmd.title, cmd.subtitle, cmd.keywords], q)) {
        out.push(cmd)
      }
    }

    // 各类结果按展示顺序追加，收满后无需再匹配后续项。专属主题视图不受此上限约束。
    // 1. SSH 主机列表（支持中文全拼与首字母拼音检索）
    const matchesHost = q ? createHostMatcher(q) : null
    for (const h of hosts) {
      const probe = probes[h.id]
      if (matchesHost && !matchesHost(h, probe?.osName)) continue
      out.push({
        id: `host:${h.id}`,
        category: 'host',
        title: h.name,
        subtitle: `${h.username}@${formatHostAddress(h.host, h.port, themePrefs.privacyMask)}${h.tags && h.tags.length > 0 ? ` [${h.tags.join(', ')}]` : ''}`,
        hint: activeContext
          ? isZh
            ? 'Enter 连接 / Shift+Enter 分屏'
            : 'Enter Connect / Shift+Enter Split'
          : isZh
            ? 'Enter 连接'
            : 'Enter Connect',
        colorDot: h.color ? HOST_ENV_DOT[h.color] : undefined,
        hostOsName: probe?.osName,
        hostOsHint: h.osHint,
        hostTags: h.tags,
        keywords: `${h.name} ${h.host} ${h.username}`.toLowerCase(),
        run: async (opts) => {
          try {
            useUiStore.getState().setActiveView('session')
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
      if (out.length === RESULT_LIMIT) return out
    }

    // 2. 快捷命令（支持拼音搜索）
    const snippetCap = q ? 8 : 4
    let snippetCount = 0
    for (const sn of snippets) {
      if (snippetCount >= snippetCap) break
      if (q && !matchPinyinFields([sn.name, sn.body, sn.folder, ...(sn.tags ?? [])], q)) continue
      snippetCount += 1
      out.push({
        id: `snippet:${sn.id}`,
        category: 'snippet',
        title: sn.name,
        subtitle: sn.body.replace(/\s+/g, ' ').slice(0, 80),
        hint: activeContext
          ? sn.dangerous
            ? isZh
              ? '高危需确认执行'
              : 'Requires confirm'
            : isZh
              ? 'Enter 执行 / Shift+Enter 填入'
              : 'Enter Run / Shift+Enter Insert'
          : isZh
            ? 'Enter 复制'
            : 'Enter Copy',
        keywords: `${sn.name} ${sn.body}`.toLowerCase(),
        run: async (opts) => {
          if (!activeContext?.shellId) {
            await navigator.clipboard.writeText(sn.body)
            toast.success(isZh ? '已复制快捷命令' : 'Snippet copied')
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
      if (out.length === RESULT_LIMIT) return out
    }

    // 3. 本地命令历史
    if (historyMatches.length > 0) {
      for (const entry of historyMatches) {
        out.push({
          id: `hist:${entry.command}`,
          category: 'history',
          title: entry.command,
          subtitle: isZh ? `本地历史（使用 ${entry.count} 次）` : `Local history (used ${entry.count}×)`,
          hint: activeContext
            ? isZh
              ? 'Enter 填入 / Shift+Enter 执行'
              : 'Enter Insert / Shift+Enter Run'
            : isZh
              ? 'Enter 复制'
              : 'Enter Copy',
          keywords: entry.command.toLowerCase(),
          run: async (opts) => {
            if (!activeContext?.shellId) {
              await navigator.clipboard.writeText(entry.command)
              toast.success(isZh ? '已复制历史命令' : 'History command copied')
              return
            }
            // 命令面板的历史操作只投递到当前窗格。
            const target = resolveActiveShellTarget(activeContext.sessionId, activeContext.shellId, false)
            dispatchHistoryCommand(target, entry.command, Boolean(opts?.shiftKey))
          }
        })
        if (out.length === RESULT_LIMIT) return out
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
          hint: isZh ? '打开目录' : 'Open Dir',
          keywords: kw,
          run: async () => {
            try {
              useUiStore.getState().setActiveView('session')
              await useSessionsStore.getState().openSessionAtPath(svc.hostId, svc.workDir || '/')
            } catch (err) {
              toast.error(err instanceof Error ? err.message : String(err))
            }
          }
        })
        if (out.length === RESULT_LIMIT) return out
      }
    }

    // 5. 常用应用操作与全视图直达
    const actions: PaletteItem[] = [
      {
        id: 'act:local-terminal',
        category: 'action',
        title: t('nav.localTerminal'),
        subtitle: isZh ? '打开本机 PowerShell / Bash / Zsh 终端会话' : 'Open local shell terminal',
        keywords: 'local terminal shell powershell bash zsh 本地终端 本机',
        run: () => window.dispatchEvent(new CustomEvent('arcssh:open-local-terminal'))
      },
      {
        id: 'act:quick-connect',
        category: 'action',
        title: isZh ? '快速直连 SSH 主机' : 'Quick Connect SSH Host',
        subtitle: isZh ? '免建档输入地址与凭据立即连接' : 'Connect directly without saving a host profile',
        keywords: 'quick connect ssh 直连 快速连接',
        run: () => useUiStore.getState().openQuickConnectModal(query.trim())
      },
      {
        id: 'act:hosts',
        category: 'action',
        title: t('nav.hosts'),
        subtitle: isZh ? '查看主机分组与连接列表' : 'Browse host groups and connections',
        keywords: 'hosts zhujiguanli 主机列表 主机管理',
        run: () => {
          useUiStore.getState().setActiveView('hosts')
          useSessionsStore.getState().switchToHosts()
        }
      },
      {
        id: 'act:sftp-dual',
        category: 'action',
        title: t('nav.sftpDual'),
        subtitle: isZh ? '打开独立本地 ↔ 远端双栏文件管理器' : 'Open standalone local-remote dual SFTP',
        keywords: 'sftp dual file manager 双栏文件 文件传输',
        run: () => useUiStore.getState().setActiveView('sftp-dual')
      },
      {
        id: 'act:tunnels',
        category: 'action',
        title: t('nav.tunnels'),
        subtitle: isZh ? '管理本地/远程端口转发与动态 SOCKS5 代理' : 'Manage -L / -R / -D SSH tunnels',
        keywords: 'tunnel port forward socks5 端口转发 隧道',
        run: () => useUiStore.getState().setActiveView('tunnels')
      },
      {
        id: 'act:keychain',
        category: 'action',
        title: t('nav.keychain'),
        subtitle: isZh ? '管理 SSH 密钥库、复用身份与代理档案' : 'Manage SSH keys, identities and proxy profiles',
        keywords: 'keychain keys identity proxy 钥匙串 密钥 身份 代理',
        run: () => useUiStore.getState().setActiveView('keychain')
      },
      {
        id: 'act:logs',
        category: 'action',
        title: t('nav.logs'),
        subtitle: isZh ? '浏览与全文检索历史终端会话日志' : 'Browse and search session logs',
        keywords: 'logs history audit 连接日志 会话日志',
        run: () => useUiStore.getState().setActiveView('logs')
      },
      {
        id: 'act:quick-theme',
        category: 'action',
        title: t('nav.quickTheme'),
        subtitle: isZh ? '在终端旁打开无遮罩实时调色与 21 色槽编辑器' : 'Open live terminal theme drawer',
        keywords: 'theme palette color itermcolors 配色 调色 字体',
        run: () => useUiStore.getState().setQuickThemeOpen(true)
      },
      {
        id: 'act:transfers',
        category: 'action',
        title: t('nav.transfers'),
        subtitle: isZh ? '查看全局跨会话上传下载与断点续传队列' : 'Open global transfer center',
        keywords: 'transfer upload download queue 传输中心 上传 下载',
        run: () => useUiStore.getState().setGlobalTransferOpen(true)
      },
      {
        id: 'act:refresh-hosts',
        category: 'action',
        title: isZh ? '刷新主机列表' : 'Refresh Host List',
        subtitle: isZh ? '重新同步本地主机与分组配置' : 'Reload local hosts and groups',
        keywords: 'refresh reload hosts 刷新主机列表',
        run: () => void useHostsStore.getState().refreshList()
      },
      {
        id: 'act:new-host',
        category: 'action',
        title: t('hosts.newHost'),
        subtitle: isZh ? '保存新的 SSH 服务器连接' : 'Save a new SSH server profile',
        keywords: 'new create host 新建主机',
        run: () => useUiStore.getState().openNewHostModal('')
      },
      {
        id: 'act:broadcast',
        category: 'action',
        title: broadcastEnabled
          ? isZh
            ? '关闭多窗格广播输入'
            : 'Disable Multi-Pane Broadcast'
          : isZh
            ? '开启多窗格广播输入'
            : 'Enable Multi-Pane Broadcast',
        subtitle: isZh ? '同步向多个终端窗格发送命令' : 'Send keystrokes to multiple terminal panes',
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
              title: isZh ? '搜索本机命令历史' : 'Search Command History',
              subtitle: isZh ? '模糊检索跨主机历史命令并快速填入' : 'Fuzzy-search cross-host command history',
              hint: resolvedKeybindings['terminal.historySearch']
                ? formatShortcutDisplay(resolvedKeybindings['terminal.historySearch'])
                : undefined,
              keywords: 'history search lishi 命令历史 历史搜索',
              run: () => useUiStore.getState().openHistorySearch()
            },
            {
              id: 'act:export-log',
              category: 'action' as const,
              title: isZh ? '导出当前终端日志' : 'Export Current Terminal Log',
              subtitle: isZh ? '保存当前终端缓冲区内容为 .log 文件' : 'Save terminal buffer as a .log file',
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
        title: isZh ? '打开 MCP 设置' : 'Open MCP Settings',
        subtitle: isZh ? '接入 AI 客户端、分级权限树与调用审计' : 'Configure AI clients, permissions and audit log',
        keywords: 'mcp ai claude cursor 权限 接入 审计',
        run: () => useUiStore.getState().openSettingsModal('mcp')
      },
      {
        id: 'act:shortcuts',
        category: 'action',
        title: isZh ? '快捷键设置' : 'Keyboard Shortcuts',
        subtitle: isZh ? '查看与自定义终端和工作区快捷键' : 'View and customize terminal and workspace shortcuts',
        keywords: 'shortcuts keybindings 快捷键',
        run: () => useUiStore.getState().openSettingsModal('shortcuts')
      },
      {
        id: 'act:settings',
        category: 'action',
        title: t('settings.title'),
        subtitle: isZh ? '主题、字体、终端交互与文件配置' : 'Appearance, fonts, terminal and file settings',
        hint: resolvedKeybindings['app.settings']
          ? formatShortcutDisplay(resolvedKeybindings['app.settings'])
          : undefined,
        keywords: 'settings appearance terminal 设置 外观 终端',
        run: () => useUiStore.getState().openSettingsModal('appearance')
      },
      {
        id: 'act:about',
        category: 'action',
        title: isZh ? '打开关于与检查更新' : 'About & Check for Updates',
        subtitle: isZh ? '查看版本信息、数据目录与检测新版本' : 'Version info, data directory and updates',
        keywords: 'about version update 关于 版本 检查更新',
        run: () => useUiStore.getState().openSettingsModal('about')
      }
    ]

    if (showExtensions) {
      actions.push(
        {
          id: 'act:services',
          category: 'action',
          title: isZh ? '切换到服务监控' : 'Switch to Services Monitor',
          subtitle: isZh ? '查看已挂载服务端口与状态' : 'Inspect mounted service ports and status',
          keywords: 'services fuwu 服务监控',
          run: () => {
            useUiStore.getState().setActiveView('services')
            useSessionsStore.getState().switchToServices()
          }
        },
        {
          id: 'act:pi',
          category: 'action',
          title: piDrawerOpen
            ? isZh
              ? '收起 AI 助手'
              : 'Close AI Assistant'
            : isZh
              ? '打开 AI 助手'
              : 'Open AI Assistant',
          subtitle: isZh ? 'AI 运维排查抽屉' : 'AI operations assistant drawer',
          keywords: 'pi ai agent 助手',
          run: () => useUiStore.getState().setPiDrawerOpen(!piDrawerOpen)
        }
      )
    }

    for (const act of actions) {
      if (!q || matchPinyinFields([act.title, act.subtitle, act.keywords], q)) {
        out.push(act)
        if (out.length === RESULT_LIMIT) return out
      }
    }

    // 6. 输入搜索词时也直接匹配具体主题项（支持拼音搜索）
    if (q) {
      for (const theme of ARC_THEMES) {
        const kw = `theme zhuti 主题 ${theme.id} ${theme.name} ${theme.mode}`
        if (!matchPinyinQuery(kw, q)) continue
        const isCurrent = theme.id === currentThemeMeta.id
        out.push({
          id: `theme:${theme.id}`,
          category: 'theme',
          title: isZh ? `切换主题：${theme.name}` : `Switch Theme: ${theme.name}`,
          subtitle: theme.subtitle,
          hint: isCurrent
            ? isZh
              ? '当前使用'
              : 'Active'
            : theme.mode === 'light'
              ? t('settings.themeLight')
              : t('settings.themeDark'),
          themePreview: [theme.previewColors[0], theme.previewColors[2]],
          themeActive: isCurrent,
          keywords: kw.toLowerCase(),
          run: () => applyShellTheme(theme)
        })
        if (out.length === RESULT_LIMIT) return out
      }
    }

    return out
  }, [
    mode,
    query,
    quickTarget,
    directRemotePath,
    hosts,
    probes,
    snippets,
    historyMatches,
    services,
    showExtensions,
    currentThemeMeta,
    themePrefs,
    activeContext,
    activeSessionId,
    broadcastEnabled,
    piDrawerOpen,
    resolvedKeybindings,
    t,
    isZh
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
      return (
        <DistroAvatar
          osName={item.hostOsName}
          osHint={item.hostOsHint}
          hostName={item.title}
          tags={item.hostTags}
          size={20}
          showTitle={false}
        />
      )
    }
    if (item.category === 'snippet') return <Code2 className="size-4 shrink-0 text-success" />
    if (item.category === 'history') return <History className="size-4 shrink-0 text-info" />
    if (item.category === 'service') return <Radar className="size-4 shrink-0 text-info" />
    if (item.category === 'theme') {
      if (item.themePreview) {
        return (
          <span className="flex h-3.5 w-5 shrink-0 overflow-hidden rounded-sm border border-line">
            <span className="flex-1" style={{ backgroundColor: item.themePreview[0] }} />
            <span className="flex-1" style={{ backgroundColor: item.themePreview[1] }} />
          </span>
        )
      }
      return <Palette className="size-4 shrink-0 text-warning" />
    }
    if (item.id === 'act:local-terminal') return <TerminalSquare className="size-4 shrink-0 text-info" />
    if (item.id === 'act:sftp-dual') return <FolderSync className="size-4 shrink-0 text-info" />
    if (item.id === 'act:tunnels') return <Network className="size-4 shrink-0 text-info" />
    if (item.id === 'act:keychain') return <KeyRound className="size-4 shrink-0 text-warning" />
    if (item.id === 'act:logs') return <ScrollText className="size-4 shrink-0 text-muted-foreground" />
    if (item.id === 'act:quick-theme') return <Palette className="size-4 shrink-0 text-brand" />
    if (item.id === 'act:transfers') return <ArrowUpDown className="size-4 shrink-0 text-info" />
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
        placement="top"
        showCloseButton={false}
        className="flex h-[min(540px,72vh)] flex-col gap-0 overflow-hidden rounded-xl border-0 bg-surface-3 p-0 shadow-[var(--shadow-dialog)] sm:max-w-xl"
      >
        <DialogTitle className="sr-only">{t('nav.commandPalette')}</DialogTitle>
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
              title={isZh ? '返回命令面板' : 'Back to command palette'}
              aria-label={isZh ? '返回命令面板' : 'Back to command palette'}
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-[color,background-color,transform] duration-120 outline-none active:scale-95 hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand/40"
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
                ? isZh
                  ? '搜索配色主题'
                  : 'Search themes'
                : activeContext
                  ? isZh
                    ? '搜索主机、命令，或输入 /path、user@host'
                    : 'Search hosts, commands, /path, or user@host'
                  : isZh
                    ? '输入 user@host:port 直连，或搜索主机、命令'
                    : 'Type user@host:port to connect, or search hosts and commands'
            }
            autoFocus
            className="h-7 border-0 bg-transparent px-0 text-md shadow-none focus-visible:border-0 focus-visible:bg-transparent focus-visible:ring-0"
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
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

        <div
          ref={listRef}
          role="listbox"
          aria-label={t('nav.commandPalette')}
          className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5"
        >
          {filtered.length === 0 ? (
            <div className="flex h-full items-center justify-center text-base text-muted-foreground">
              {mode === 'theme'
                ? isZh
                  ? '没有匹配的配色主题'
                  : 'No matching themes'
                : isZh
                  ? '无匹配项，可直接输入 root@ip:22 快速连接'
                  : 'No matches. Type root@ip:22 to quick connect'}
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
                    'flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-left transition-[color,background-color,transform] duration-120 outline-none active:scale-[0.99] focus-visible:ring-2 focus-visible:ring-brand/40',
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
                      <span
                        className={cn(
                          'rounded-sm px-1.5 py-0.5 text-xs whitespace-nowrap text-muted-foreground',
                          active
                            ? 'border border-line-subtle bg-surface-2'
                            : 'bg-hover'
                        )}
                      >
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
            <span className="inline-flex items-center gap-1 whitespace-nowrap">
              <span className="font-mono text-muted-foreground">↑↓</span>
              <span>{isZh ? '选择' : 'Select'}</span>
            </span>
            <span className="inline-flex items-center gap-1 whitespace-nowrap">
              <span className="font-mono text-muted-foreground">↵</span>
              <span>{isZh ? '执行' : 'Run'}</span>
            </span>
            {mode === 'all' ? (
              <span className="inline-flex items-center gap-1 whitespace-nowrap">
                <span className="font-mono text-muted-foreground">⇧↵</span>
                <span>{isZh ? '分屏 / 填入' : 'Split / Insert'}</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 whitespace-nowrap">
                <span className="font-mono text-muted-foreground">⌫</span>
                <span>{t('common.back')}</span>
              </span>
            )}
          </div>
          <span className="font-mono whitespace-nowrap tabular-nums">
            {isZh ? `${filtered.length} 项` : `${filtered.length} items`}
          </span>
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
