import { useEffect, useState } from 'react'
import { Activity, FolderTree, Home, Plus, Server, Settings, Terminal, X } from 'lucide-react'
import { useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import { HostManagerView } from '@/components/host/HostManagerView'
import { HostEditModal } from '@/components/host/HostEditModal'
import { HostKeyModal } from '@/components/host/HostKeyModal'
import { SessionWorkspace } from '@/components/workspace/SessionWorkspace'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Toaster } from '@/components/ui/sonner'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

function statusDotClass(status: string): string {
  if (status === 'connected') return 'bg-emerald-400'
  if (status === 'connecting') return 'bg-amber-400'
  return 'bg-destructive'
}

export default function App() {
  const hostsStore = useHostsStore()
  const sessionsStore = useSessionsStore()
  const uiStore = useUiStore()

  const [fontSizeDraft, setFontSizeDraft] = useState(14)
  const [fontFamilyDraft, setFontFamilyDraft] = useState(
    "'Cascadia Mono', 'JetBrains Mono', Consolas, monospace"
  )
  const [scrollbackDraft, setScrollbackDraft] = useState(5000)

  const activePane = sessionsStore.activeSessionId
    ? sessionsStore.panesBySession[sessionsStore.activeSessionId]
    : undefined

  useEffect(() => {
    hostsStore.initEvents()
    sessionsStore.initEvents()
    return () => {
      hostsStore.disposeEvents()
      sessionsStore.disposeEvents()
    }
  }, [])

  const openSettings = () => {
    setFontSizeDraft(hostsStore.prefs.fontSize || 14)
    setFontFamilyDraft(
      hostsStore.prefs.fontFamily || "'Cascadia Mono', 'JetBrains Mono', Consolas, monospace"
    )
    setScrollbackDraft(hostsStore.prefs.scrollback || 5000)
    uiStore.setSettingsModalOpen(true)
  }

  const saveSettings = async () => {
    await hostsStore.updatePrefs({
      fontSize: fontSizeDraft,
      fontFamily: fontFamilyDraft,
      scrollback: scrollbackDraft
    })
    uiStore.setSettingsModalOpen(false)
  }

  return (
    <TooltipProvider delayDuration={150}>
      <div className="flex h-full w-full flex-col bg-background text-foreground">
        {/* Top Tab Bar */}
        <header className="flex h-9.5 shrink-0 items-center justify-between border-b bg-[#111214] px-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <button
              type="button"
              onClick={() => sessionsStore.switchToHosts()}
              className={cn(
                'inline-flex h-6.5 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors',
                sessionsStore.activeView === 'hosts'
                  ? 'border-primary/45 bg-primary/15 text-primary font-medium'
                  : 'border-border bg-card/70 text-muted-foreground hover:bg-accent hover:text-foreground'
              )}
            >
              <Terminal className="size-3.5" />
              <span>主机管理</span>
            </button>

            <div className="flex max-w-[calc(100vw-220px)] items-center gap-1 overflow-x-auto">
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
                      'inline-flex h-6.5 cursor-pointer items-center gap-2 rounded-md border px-2.5 text-xs whitespace-nowrap transition-colors',
                      isActive
                        ? 'border-primary/60 bg-card text-foreground font-medium'
                        : 'border-border/70 bg-card/40 text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                    )}
                  >
                    <span className={cn('size-1.5 rounded-full', statusDotClass(s.status))} />
                    <span className="max-w-36 truncate">{s.hostName}</span>
                    <button
                      type="button"
                      title="断开并关闭会话"
                      onClick={(e) => {
                        e.stopPropagation()
                        void sessionsStore.closeSession(s.sessionId)
                      }}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-3" />
                    </button>
                  </div>
                )
              })}
            </div>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => uiStore.openNewHostModal('')}
                >
                  <Plus className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>新建 SSH 连接</TooltipContent>
            </Tooltip>
          </div>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-xs" onClick={openSettings}>
                <Settings className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>终端外观设置</TooltipContent>
          </Tooltip>
        </header>

        {/* Main Workspace */}
        <main className="min-h-0 flex-1 overflow-hidden">
          <div className={sessionsStore.activeView === 'hosts' ? 'h-full w-full' : 'hidden'}>
            <HostManagerView />
          </div>

          <div
            className={
              sessionsStore.activeView === 'session' ? 'flex h-full w-full' : 'hidden'
            }
          >
            {/* Slim Left Workspace Rail */}
            <aside className="flex h-full w-10 shrink-0 flex-col items-center gap-1.5 border-r bg-[#121315] py-2">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="size-7 text-muted-foreground"
                    onClick={() => sessionsStore.switchToHosts()}
                  >
                    <Home className="size-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">返回主机列表</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    disabled={!sessionsStore.activeSessionId}
                    className={cn(
                      'size-7',
                      activePane?.showFiles
                        ? 'bg-primary/15 text-primary hover:bg-primary/20 hover:text-primary'
                        : 'text-muted-foreground'
                    )}
                    onClick={() =>
                      sessionsStore.activeSessionId &&
                      sessionsStore.togglePane(sessionsStore.activeSessionId, 'showFiles')
                    }
                  >
                    <FolderTree className="size-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">切换文件工作区</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    disabled={!sessionsStore.activeSessionId}
                    className={cn(
                      'size-7',
                      activePane?.showMonitor
                        ? 'bg-primary/15 text-primary hover:bg-primary/20 hover:text-primary'
                        : 'text-muted-foreground'
                    )}
                    onClick={() =>
                      sessionsStore.activeSessionId &&
                      sessionsStore.togglePane(sessionsStore.activeSessionId, 'showMonitor')
                    }
                  >
                    <Activity className="size-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">切换实时监控</TooltipContent>
              </Tooltip>

              <div className="flex-1" />

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="size-7 text-muted-foreground"
                    onClick={openSettings}
                  >
                    <Server className="size-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">终端设置</TooltipContent>
              </Tooltip>
            </aside>

            <div className="min-w-0 flex-1 h-full">
              {sessionsStore.sessions.map((s) => (
                <div
                  key={s.sessionId}
                  className={
                    s.sessionId === sessionsStore.activeSessionId ? 'h-full w-full' : 'hidden'
                  }
                >
                  <SessionWorkspace session={s} />
                </div>
              ))}
            </div>
          </div>
        </main>

        <HostEditModal />
        <HostKeyModal />

        {/* Terminal Settings Dialog */}
        <Dialog open={uiStore.settingsModalOpen} onOpenChange={uiStore.setSettingsModalOpen}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>终端外观设置</DialogTitle>
            </DialogHeader>
            <div className="space-y-3 py-1">
              <div className="space-y-1.5">
                <Label>字体大小</Label>
                <Input
                  type="number"
                  min={11}
                  max={24}
                  value={fontSizeDraft}
                  onChange={(e) => setFontSizeDraft(Number(e.target.value) || 14)}
                />
              </div>
              <div className="space-y-1.5">
                <Label>回滚行数</Label>
                <Input
                  type="number"
                  min={500}
                  max={50000}
                  step={500}
                  value={scrollbackDraft}
                  onChange={(e) => setScrollbackDraft(Number(e.target.value) || 5000)}
                />
              </div>
              <div className="space-y-1.5">
                <Label>终端字体</Label>
                <Input
                  value={fontFamilyDraft}
                  onChange={(e) => setFontFamilyDraft(e.target.value)}
                />
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => uiStore.setSettingsModalOpen(false)}>
                取消
              </Button>
              <Button onClick={() => void saveSettings()}>应用</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Toaster position="bottom-right" richColors />
      </div>
    </TooltipProvider>
  )
}
