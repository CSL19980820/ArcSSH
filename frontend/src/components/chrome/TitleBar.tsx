import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import {
  Bot,
  Check,
  Columns2,
  Copy,
  Minus,
  Palette,
  Plus,
  Radar,
  Search,
  Server,
  Settings,
  Square,
  Terminal,
  X
} from 'lucide-react'
import {
  isWailsRuntime,
  quitApp,
  windowIsMaximised,
  windowMinimise,
  windowToggleMaximise
} from '@/api/backend'
import { ARC_THEMES } from '@/lib/themes'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { useServicesStore } from '@/stores/servicesStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

function statusDotClass(status: string): string {
  if (status === 'connected') return 'bg-emerald-500'
  if (status === 'connecting') return 'bg-amber-500'
  return 'bg-destructive'
}

export function TitleBar() {
  const hosts = useHostsStore((s) => s.hosts)
  const prefs = useHostsStore((s) => s.prefs)
  const updatePrefs = useHostsStore((s) => s.updatePrefs)
  const servicesCount = useServicesStore((s) => s.services.length)
  const sessionsStore = useSessionsStore()
  const uiStore = useUiStore()

  const [maximised, setMaximised] = useState(false)
  const [themeOpen, setThemeOpen] = useState(false)
  const [connectingId, setConnectingId] = useState<string | null>(null)
  const wails = isWailsRuntime()

  useEffect(() => {
    if (!wails) return
    const sync = () => void windowIsMaximised().then(setMaximised)
    sync()
    window.addEventListener('resize', sync)
    return () => window.removeEventListener('resize', sync)
  }, [wails])

  const handleToggleMax = () => {
    windowToggleMaximise()
    window.setTimeout(() => void windowIsMaximised().then(setMaximised), 80)
  }

  const handleQuickConnect = async (hostId: string) => {
    if (connectingId) return
    setConnectingId(hostId)
    try {
      await sessionsStore.connectHost(hostId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setConnectingId(null)
    }
  }

  return (
    <header
      className="arc-window-drag flex h-9.5 shrink-0 items-center justify-between gap-2 border-b bg-titlebar px-2 select-none"
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement).closest('.arc-window-no-drag')) return
        handleToggleMax()
      }}
    >
      {/* Left: Brand + View Segmented Nav + Session Tabs */}
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <div className="arc-window-no-drag flex items-center gap-1.5 px-1.5 text-xs font-semibold tracking-tight text-foreground">
          <span className="inline-flex size-5 items-center justify-center rounded bg-primary/15 text-primary border border-primary/30">
            <Terminal className="size-3" />
          </span>
          <span className="hidden sm:inline">ArcSSH</span>
        </div>

        <nav className="arc-window-no-drag inline-flex items-center rounded-md border bg-card/60 p-0.5 gap-0.5 shrink-0">
          <button
            type="button"
            onClick={() => sessionsStore.switchToHosts()}
            className={cn(
              'inline-flex h-6 items-center gap-1 rounded px-2 text-xs transition-colors',
              sessionsStore.activeView === 'hosts'
                ? 'bg-primary text-primary-foreground font-medium shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            <Server className="size-3" />
            <span>主机</span>
          </button>

          <button
            type="button"
            onClick={() => sessionsStore.switchToServices()}
            className={cn(
              'inline-flex h-6 items-center gap-1 rounded px-2 text-xs transition-colors',
              sessionsStore.activeView === 'services'
                ? 'bg-primary text-primary-foreground font-medium shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            <Radar className="size-3" />
            <span>服务</span>
            {servicesCount > 0 && (
              <Badge
                variant="secondary"
                className={cn(
                  'h-4 px-1 text-[10px] tabular-nums',
                  sessionsStore.activeView === 'services' &&
                    'bg-primary-foreground/20 text-primary-foreground'
                )}
              >
                {servicesCount}
              </Badge>
            )}
          </button>

          <button
            type="button"
            onClick={() => sessionsStore.switchToDual()}
            className={cn(
              'inline-flex h-6 items-center gap-1 rounded px-2 text-xs transition-colors',
              sessionsStore.activeView === 'dual'
                ? 'bg-primary text-primary-foreground font-medium shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            <Columns2 className="size-3" />
            <span>双屏</span>
          </button>
        </nav>

        {/* Open SSH Session Tabs */}
        <div className="arc-window-no-drag flex min-w-0 items-center gap-1 overflow-x-auto">
          {sessionsStore.sessions.map((s) => {
            const isActive =
              sessionsStore.activeView === 'session' &&
              sessionsStore.activeSessionId === s.sessionId
            return (
              <div
                key={s.sessionId}
                onClick={() => sessionsStore.switchToSession(s.sessionId)}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault()
                    void sessionsStore.closeSession(s.sessionId)
                  }
                }}
                className={cn(
                  'inline-flex h-6.5 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs whitespace-nowrap transition-colors',
                  isActive
                    ? 'border-primary/60 bg-card text-foreground font-medium shadow-xs'
                    : 'border-border/70 bg-card/40 text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                )}
              >
                <span className={cn('size-1.5 rounded-full shrink-0', statusDotClass(s.status))} />
                <span className="max-w-32 truncate">{s.hostName}</span>
                <button
                  type="button"
                  title="断开并关闭会话"
                  onClick={(e) => {
                    e.stopPropagation()
                    void sessionsStore.closeSession(s.sessionId)
                  }}
                  className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              </div>
            )
          })}
        </div>

        {/* Quick Connect / New Host Dropdown */}
        <div className="arc-window-no-drag shrink-0">
          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger asChild>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon-xs" className="size-6.5" aria-label="快速连接或新建主机">
                    <Plus className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent>快速连接 / 新建 SSH</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="start" className="w-60">
              {hosts.slice(0, 10).map((h) => (
                <DropdownMenuItem
                  key={h.id}
                  disabled={connectingId === h.id}
                  onClick={() => void handleQuickConnect(h.id)}
                >
                  <Terminal className="size-3.5 text-primary" />
                  <span className="truncate flex-1">{h.name}</span>
                  <span className="text-[10.5px] font-mono text-muted-foreground">{h.host}</span>
                </DropdownMenuItem>
              ))}
              {hosts.length > 0 && <DropdownMenuSeparator />}
              <DropdownMenuItem onClick={() => uiStore.openNewHostModal('')}>
                <Plus className="size-3.5" />
                <span>新建 SSH 连接...</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* Right: Command Palette, Quick Theme, Pi Drawer, Settings, Native Window Controls */}
      <div className="arc-window-no-drag flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={() => uiStore.setCommandPaletteOpen(true)}
          title="全局命令面板 (Ctrl+K)"
          className="hidden md:inline-flex h-6.5 items-center gap-1.5 rounded-md border bg-card/70 px-2 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <Search className="size-3" />
          <span>快速跳转</span>
          <kbd className="rounded bg-muted px-1 py-0.2 font-mono text-[10px]">Ctrl+K</kbd>
        </button>

        {/* Quick Theme Switcher */}
        <Popover open={themeOpen} onOpenChange={setThemeOpen}>
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <Button variant="ghost" size="icon-xs" className="size-6.5" aria-label="切换主题">
                  <Palette className="size-3.5" />
                </Button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent>快速切换主题（共 10 套配色）</TooltipContent>
          </Tooltip>
          <PopoverContent align="end" className="w-64 p-2 space-y-1.5">
            <div className="flex items-center justify-between px-1">
              <span className="text-xs font-medium">快速切换配色主题</span>
              <button
                type="button"
                onClick={() => {
                  setThemeOpen(false)
                  uiStore.openSettingsModal('appearance')
                }}
                className="text-[11px] text-primary hover:underline"
              >
                全部设置
              </button>
            </div>
            <div className="grid grid-cols-1 gap-1 max-h-72 overflow-y-auto pr-0.5">
              {ARC_THEMES.map((theme) => {
                const active = prefs.theme === theme.id
                return (
                  <button
                    key={theme.id}
                    type="button"
                    onClick={() => {
                      void updatePrefs({ theme: theme.id })
                      setThemeOpen(false)
                    }}
                    className={cn(
                      'flex items-center justify-between gap-2 rounded-md border px-2 py-1.5 text-left text-xs transition-colors',
                      active
                        ? 'border-primary/60 bg-primary/10 text-foreground font-medium'
                        : 'border-transparent hover:bg-accent'
                    )}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="flex h-4 w-7 overflow-hidden rounded border shrink-0">
                        <span className="flex-1" style={{ backgroundColor: theme.previewColors[0] }} />
                        <span className="flex-1" style={{ backgroundColor: theme.previewColors[2] }} />
                      </span>
                      <span className="truncate">{theme.name}</span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <span className="text-[10px] text-muted-foreground">
                        {theme.mode === 'light' ? '浅' : '深'}
                      </span>
                      {active && <Check className="size-3 text-primary" />}
                    </div>
                  </button>
                )
              })}
            </div>
          </PopoverContent>
        </Popover>

        <Button
          size="xs"
          variant={uiStore.piDrawerOpen ? 'default' : 'outline'}
          className="h-6.5 gap-1 px-2 text-xs"
          onClick={() => uiStore.setPiDrawerOpen(!uiStore.piDrawerOpen)}
        >
          <Bot className="size-3.5" />
          <span>Pi 助手</span>
        </Button>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              className="size-6.5"
              onClick={() => uiStore.openSettingsModal('appearance')}
              aria-label="设置"
            >
              <Settings className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>外观 / 终端 / MCP / Pi 设置</TooltipContent>
        </Tooltip>

        {/* Native Windows Caption Buttons */}
        <div className="ml-1 flex items-center border-l pl-1">
          <button
            type="button"
            onClick={() => windowMinimise()}
            title="最小化"
            className="inline-flex h-6.5 w-7.5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <Minus className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={handleToggleMax}
            title={maximised ? '还原窗口' : '最大化窗口'}
            className="inline-flex h-6.5 w-7.5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {maximised ? <Copy className="size-3" /> : <Square className="size-3" />}
          </button>
          <button
            type="button"
            onClick={() => quitApp()}
            title="退出 ArcSSH"
            className="inline-flex h-6.5 w-7.5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-destructive hover:text-destructive-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>
      </div>
    </header>
  )
}
