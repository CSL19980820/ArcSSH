import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  Bot,
  Columns2,
  Palette,
  Radar,
  Search,
  Server,
  Settings,
  Terminal
} from 'lucide-react'
import { ARC_THEMES } from '@/lib/themes'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { useServicesStore } from '@/stores/servicesStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'

interface PaletteItem {
  id: string
  category: 'host' | 'service' | 'theme' | 'action'
  title: string
  subtitle: string
  hint?: string
  keywords: string
  run: (shiftKey?: boolean) => void | Promise<void>
}

export function CommandPalette() {
  const hosts = useHostsStore((s) => s.hosts)
  const updatePrefs = useHostsStore((s) => s.updatePrefs)
  const currentTheme = useHostsStore((s) => s.prefs.theme)
  const services = useServicesStore((s) => s.services)
  const {
    connectHost,
    openInRightSplit,
    openSessionAtPath,
    switchToHosts,
    switchToServices,
    switchToDual
  } = useSessionsStore()
  const {
    commandPaletteOpen,
    setCommandPaletteOpen,
    openSettingsModal,
    openNewHostModal,
    setPiDrawerOpen,
    piDrawerOpen
  } = useUiStore()

  const [query, setQuery] = useState('')
  const [selectedIdx, setSelectedIdx] = useState(0)

  const items = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = []

    for (const h of hosts) {
      out.push({
        id: `host:${h.id}`,
        category: 'host',
        title: h.name,
        subtitle: `${h.username}@${h.host}:${h.port}`,
        hint: 'Enter 连接 · Shift+Enter 右侧分屏',
        keywords: `${h.name} ${h.host} ${h.username} ${h.note}`.toLowerCase(),
        run: async (shiftKey) => {
          try {
            if (shiftKey) {
              await openInRightSplit(h.id)
            } else {
              await connectHost(h.id)
            }
          } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err))
          }
        }
      })
    }

    for (const svc of services) {
      out.push({
        id: `svc:${svc.id}`,
        category: 'service',
        title: svc.name,
        subtitle: `${svc.appType.toUpperCase()} · ${svc.workDir || `:${svc.frontendPort || svc.backendPorts[0] || ''}`}`,
        hint: '打开目录',
        keywords: `${svc.name} ${svc.appType} ${svc.workDir} ${svc.frontendUrl}`.toLowerCase(),
        run: async () => {
          try {
            await openSessionAtPath(svc.hostId, svc.workDir || '/')
          } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err))
          }
        }
      })
    }

    out.push(
      {
        id: 'act:hosts',
        category: 'action',
        title: '切换到主机管理',
        subtitle: '查看全部 SSH 分组与连接列表',
        keywords: 'hosts zhujiguanli 主机管理',
        run: () => switchToHosts()
      },
      {
        id: 'act:services',
        category: 'action',
        title: '切换到服务监控',
        subtitle: '免连接扫描端口、内存与健康状态',
        keywords: 'services monitor fuwu 服务监控',
        run: () => switchToServices()
      },
      {
        id: 'act:dual',
        category: 'action',
        title: '进入双端分屏传输',
        subtitle: '双终端并排、同步输入与跨机 SFTP 直传',
        keywords: 'dual split fenping 双端分屏',
        run: () => switchToDual()
      },
      {
        id: 'act:new-host',
        category: 'action',
        title: '新建 SSH 连接',
        subtitle: '创建主机配置并保存到安全凭据库',
        keywords: 'new create host 新建连接',
        run: () => openNewHostModal('')
      },
      {
        id: 'act:pi',
        category: 'action',
        title: piDrawerOpen ? '收起 Pi 智能运维助手' : '打开 Pi 智能运维助手',
        subtitle: '通过受控 MCP 工具排查日志、服务与文件',
        keywords: 'pi agent assistant 助手',
        run: () => setPiDrawerOpen(!piDrawerOpen)
      },
      {
        id: 'act:appearance',
        category: 'action',
        title: '打开外观、主题与全局排版设置',
        subtitle: '切换 10 套配色方案、强调色、字体、字号与编辑器上限',
        keywords: 'theme font appearance settings 主题 字体 外观 设置',
        run: () => openSettingsModal('appearance')
      },
      {
        id: 'act:mcp',
        category: 'action',
        title: '打开 MCP 服务与安全策略',
        subtitle: '管理外部 MCP、主机权限与高危命令审核规则',
        keywords: 'mcp security approval 安全 审核',
        run: () => openSettingsModal('mcp')
      }
    )

    for (const theme of ARC_THEMES) {
      out.push({
        id: `theme:${theme.id}`,
        category: 'theme',
        title: `切换主题 · ${theme.name}`,
        subtitle: theme.subtitle,
        hint: theme.id === currentTheme ? '当前使用' : theme.mode === 'light' ? '浅色' : '深色',
        keywords: `theme zhuti ${theme.id} ${theme.name} ${theme.subtitle} ${theme.mode}`.toLowerCase(),
        run: () => void updatePrefs({ theme: theme.id })
      })
    }

    return out
  }, [hosts, services, currentTheme, piDrawerOpen])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return items.slice(0, 18)
    return items
      .filter((it) => it.keywords.includes(q) || it.title.toLowerCase().includes(q))
      .slice(0, 20)
  }, [items, query])

  useEffect(() => {
    if (commandPaletteOpen) {
      setQuery('')
      setSelectedIdx(0)
    }
  }, [commandPaletteOpen])

  useEffect(() => {
    setSelectedIdx((i) => Math.min(i, Math.max(0, filtered.length - 1)))
  }, [filtered.length])

  const executeItem = (item: PaletteItem, shiftKey = false) => {
    setCommandPaletteOpen(false)
    void item.run(shiftKey)
  }

  const categoryIcon = (cat: PaletteItem['category'], id: string) => {
    if (cat === 'host') return <Terminal className="size-3.5 text-primary shrink-0" />
    if (cat === 'service') return <Radar className="size-3.5 text-sky-500 shrink-0" />
    if (cat === 'theme') return <Palette className="size-3.5 text-amber-500 shrink-0" />
    if (id === 'act:dual') return <Columns2 className="size-3.5 text-muted-foreground shrink-0" />
    if (id === 'act:pi') return <Bot className="size-3.5 text-muted-foreground shrink-0" />
    if (id === 'act:hosts') return <Server className="size-3.5 text-muted-foreground shrink-0" />
    return <Settings className="size-3.5 text-muted-foreground shrink-0" />
  }

  return (
    <Dialog open={commandPaletteOpen} onOpenChange={setCommandPaletteOpen}>
      <DialogContent
        instant
        showCloseButton={false}
        className="sm:max-w-xl p-0 gap-0 overflow-hidden shadow-[var(--shadow-dialog)]"
      >
        <DialogTitle className="sr-only">全局命令面板</DialogTitle>
        <div className="flex items-center gap-2 border-b px-3 py-2.5 bg-card">
          <Search className="size-4 text-muted-foreground shrink-0" />
          <Input
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setSelectedIdx(0)
            }}
            placeholder="搜索 SSH 主机、服务、主题或工作区指令..."
            autoFocus
            className="h-7 border-0 bg-transparent px-0 text-sm shadow-none focus-visible:ring-0"
            onKeyDown={(e) => {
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
                executeItem(filtered[selectedIdx], e.shiftKey)
              }
            }}
          />
          <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            ESC
          </kbd>
        </div>

        <div className="max-h-80 overflow-y-auto p-1.5 space-y-0.5">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted-foreground">没有匹配的主机或指令</div>
          ) : (
            filtered.map((item, idx) => {
              const active = idx === selectedIdx
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={(e) => executeItem(item, e.shiftKey)}
                  className={cn(
                    'flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors',
                    active ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/50'
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    {categoryIcon(item.category, item.id)}
                    <div className="min-w-0">
                      <div className="truncate font-medium">{item.title}</div>
                      <div className="truncate text-[11px] text-muted-foreground">
                        {item.subtitle}
                      </div>
                    </div>
                  </div>
                  {item.hint && (
                    <Badge variant="outline" className="shrink-0 h-5 px-1.5 text-[10px] font-normal">
                      {item.hint}
                    </Badge>
                  )}
                </button>
              )
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
