import { useEffect } from 'react'
import { toast } from 'sonner'
import { Activity, Columns2, FolderTree, Home, Server } from 'lucide-react'
import {
  backendApi,
  subscribeWailsFileDrop,
  windowSetBackgroundColour,
  windowSetThemeMode
} from '@/api/backend'
import { applyAppearancePrefs } from '@/lib/themes'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { useMcpStore } from '@/stores/mcpStore'
import { usePiStore } from '@/stores/piStore'
import { useServicesStore } from '@/stores/servicesStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import { CommandPalette } from '@/components/chrome/CommandPalette'
import { TitleBar } from '@/components/chrome/TitleBar'
import { HostEditModal } from '@/components/host/HostEditModal'
import { HostKeyModal } from '@/components/host/HostKeyModal'
import { HostManagerView } from '@/components/host/HostManagerView'
import { McpApprovalDialog } from '@/components/mcp/McpApprovalDialog'
import { PiAgentDrawer } from '@/components/pi/PiAgentDrawer'
import { ServiceMonitorView } from '@/components/services/ServiceMonitorView'
import { SettingsDialog } from '@/components/settings/SettingsDialog'
import { PersistentTerminalHost } from '@/components/terminal/TerminalPortalHost'
import { DualSessionWorkspace } from '@/components/workspace/DualSessionWorkspace'
import { SessionWorkspace } from '@/components/workspace/SessionWorkspace'
import { Button } from '@/components/ui/button'
import { Toaster } from '@/components/ui/sonner'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'

export default function App() {
  const hostsStore = useHostsStore()
  const servicesStore = useServicesStore()
  const sessionsStore = useSessionsStore()
  const mcpStore = useMcpStore()
  const piStore = usePiStore()
  const uiStore = useUiStore()

  const activePane = sessionsStore.activeSessionId
    ? sessionsStore.panesBySession[sessionsStore.activeSessionId]
    : undefined

  useEffect(() => {
    hostsStore.initEvents()
    servicesStore.initEvents()
    sessionsStore.initEvents()
    mcpStore.initEvents()
    piStore.initEvents()
    void servicesStore.refreshServices().catch(() => {})
    return () => {
      hostsStore.disposeEvents()
      servicesStore.disposeEvents()
      sessionsStore.disposeEvents()
      mcpStore.disposeEvents()
      piStore.disposeEvents()
    }
  }, [])

  // Apply CSS variables, font stack, density and native Wails window palette whenever prefs change.
  useEffect(() => {
    const def = applyAppearancePrefs(hostsStore.prefs)
    windowSetThemeMode(def.mode)
    windowSetBackgroundColour(...def.bgRgb)
  }, [
    hostsStore.prefs.theme,
    hostsStore.prefs.accentColor,
    hostsStore.prefs.uiFontFamily,
    hostsStore.prefs.uiFontSize,
    hostsStore.prefs.uiDensity,
    hostsStore.prefs.fontFamily
  ])

  // Global Ctrl+K / Cmd+K command palette shortcut.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        uiStore.setCommandPaletteOpen(!useUiStore.getState().commandPaletteOpen)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Native Wails OS file/folder drop handler routed by DOM hit-testing to targeted SFTP directory.
  useEffect(() => {
    const offDrop = subscribeWailsFileDrop((x, y, paths) => {
      if (!paths || paths.length === 0) return
      const hit = document
        .elementFromPoint(x, y)
        ?.closest<HTMLElement>('[data-sftp-drop-session]')
      if (!hit) return
      const sessionId = hit.dataset.sftpDropSession
      const targetDir = hit.dataset.sftpDropDir || '/'
      if (!sessionId) return
      void backendApi
        .sftpUploadPaths(sessionId, targetDir, paths)
        .then((uploaded) => {
          toast.success(`已上传 ${uploaded?.length || paths.length} 项到 ${targetDir}`)
          window.dispatchEvent(
            new CustomEvent('arcssh:sftp-refresh', { detail: { sessionId, targetDir } })
          )
        })
        .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
    })

    // Prevent WebView2 from navigating away if an external file is dropped outside SFTP panes.
    const preventNav = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) {
        e.preventDefault()
      }
    }
    window.addEventListener('dragover', preventNav)
    window.addEventListener('drop', preventNav)
    return () => {
      offDrop()
      window.removeEventListener('dragover', preventNav)
      window.removeEventListener('drop', preventNav)
    }
  }, [])

  return (
    <TooltipProvider delayDuration={150}>
      <div className="flex h-full w-full flex-col bg-background text-foreground">
        <TitleBar />

        {/* Main Workspace + Optional Right Pi Drawer */}
        <main className="min-h-0 flex flex-1 overflow-hidden">
          <div className="min-w-0 flex-1 overflow-hidden">
            <div className={sessionsStore.activeView === 'hosts' ? 'h-full w-full' : 'hidden'}>
              <HostManagerView />
            </div>

            {sessionsStore.activeView === 'services' && <ServiceMonitorView />}

            {sessionsStore.activeView === 'dual' && <DualSessionWorkspace />}

            <div
              className={
                sessionsStore.activeView === 'session' ? 'flex h-full w-full' : 'hidden'
              }
            >
              {/* Slim Left Workspace Rail */}
              <aside className="flex h-full w-10 shrink-0 flex-col items-center gap-1.5 border-r bg-rail py-2">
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

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="size-7 text-muted-foreground"
                      onClick={() => sessionsStore.switchToDual()}
                    >
                      <Columns2 className="size-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="right">进入双端分屏传输</TooltipContent>
                </Tooltip>

                <div className="flex-1" />

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="size-7 text-muted-foreground"
                      onClick={() => uiStore.openSettingsModal('appearance')}
                    >
                      <Server className="size-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="right">外观与工作区设置</TooltipContent>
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
          </div>

          <PiAgentDrawer />
        </main>

        <PersistentTerminalHost />

        <CommandPalette />
        <HostEditModal />
        <HostKeyModal />
        <McpApprovalDialog />
        <SettingsDialog />

        <Toaster position="bottom-right" richColors />
      </div>
    </TooltipProvider>
  )
}
