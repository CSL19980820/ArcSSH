import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ArrowLeftRight, FolderTree, Lock, PlugZap, Server } from 'lucide-react'
import { Group, Panel, Separator } from 'react-resizable-panels'
import { backendApi } from '@/api/backend'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import type { SessionInfo, SftpEntry } from '@/types/arcssh'
import { SftpPane } from '@/components/sftp/SftpPane'
import { TerminalSlot } from '@/components/terminal/TerminalPortalHost'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'

function joinRemote(dir: string, name: string): string {
  if (!dir || dir === '/') return `/${name}`
  return `${dir.replace(/\/+$/, '')}/${name}`
}

export function DualSessionWorkspace() {
  const hosts = useHostsStore((s) => s.hosts)
  const {
    sessions,
    leftSessionId,
    rightSessionId,
    syncInput,
    setDualSession,
    setSyncInput,
    connectHost,
    bumpLayout,
    switchToHosts
  } = useSessionsStore()

  const [leftFilesOpen, setLeftFilesOpen] = useState(true)
  const [rightFilesOpen, setRightFilesOpen] = useState(true)
  const [leftDir, setLeftDir] = useState('/')
  const [rightDir, setRightDir] = useState('/')
  const [connectingSide, setConnectingSide] = useState<'left' | 'right' | null>(null)
  const [overwritePending, setOverwritePending] = useState<{
    srcId: string
    srcPath: string
    dstId: string
    dstPath: string
    label: string
    fileName: string
  } | null>(null)

  const leftSession = useMemo(
    () => sessions.find((s) => s.sessionId === leftSessionId) ?? null,
    [sessions, leftSessionId]
  )
  const rightSession = useMemo(
    () => sessions.find((s) => s.sessionId === rightSessionId) ?? null,
    [sessions, rightSessionId]
  )

  const handleSelectValue = async (side: 'left' | 'right', value: string) => {
    if (value.startsWith('session:')) {
      setDualSession(side, value.slice('session:'.length))
      return
    }
    if (value.startsWith('host:')) {
      const hostId = value.slice('host:'.length)
      setConnectingSide(side)
      try {
        const prevView = useSessionsStore.getState().activeView
        const info = await connectHost(hostId, true, false)
        setDualSession(side, info.sessionId)
        if (prevView === 'dual') {
          useSessionsStore.setState({ activeView: 'dual' })
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        setConnectingSide(null)
      }
    }
  }

  const handleSwapSides = () => {
    setDualSession('left', rightSessionId)
    setDualSession('right', leftSessionId)
    const tmp = leftDir
    setLeftDir(rightDir)
    setRightDir(tmp)
  }

  const handleRelay = async (fromSide: 'left' | 'right', entry: SftpEntry) => {
    const src = fromSide === 'left' ? leftSession : rightSession
    const dst = fromSide === 'left' ? rightSession : leftSession
    const dstBaseDir = fromSide === 'left' ? rightDir : leftDir
    if (!src || !dst) {
      toast.warning('请先确保左右两侧均已连接 SSH 会话')
      return
    }
    const targetPath = joinRemote(dstBaseDir || dst.initialCwd || '/', entry.name)
    const dirLabel = fromSide === 'left' ? '左 → 右' : '右 → 左'
    try {
      await backendApi.sftpRelayTransfer(src.sessionId, entry.path, dst.sessionId, targetPath)
      toast.success(`已发起服务端直传：${entry.name} (${dirLabel})`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.toLowerCase().includes('already exists')) {
        setOverwritePending({
          srcId: src.sessionId,
          srcPath: entry.path,
          dstId: dst.sessionId,
          dstPath: targetPath,
          label: dirLabel,
          fileName: entry.name
        })
      } else {
        toast.error(msg)
      }
    }
  }

  const renderSideHeader = (
    side: 'left' | 'right',
    session: SessionInfo | null,
    filesOpen: boolean,
    setFilesOpen: (v: boolean) => void
  ) => (
    <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b bg-card/80 px-2.5">
      <div className="flex min-w-0 items-center gap-2">
        <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
          {side === 'left' ? '左侧' : '右侧'}
        </Badge>
        <Select
          value={session ? `session:${session.sessionId}` : ''}
          onValueChange={(v) => void handleSelectValue(side, v)}
          disabled={connectingSide === side}
        >
          <SelectTrigger className="h-7 w-60 text-xs">
            <SelectValue
              placeholder={
                connectingSide === side ? '正在建立连接...' : '选择已连会话或快速连接主机'
              }
            />
          </SelectTrigger>
          <SelectContent>
            {sessions.map((s) => (
              <SelectItem key={s.sessionId} value={`session:${s.sessionId}`}>
                {s.hostName} ({s.username}@{s.host})
              </SelectItem>
            ))}
            {hosts.map((h) => (
              <SelectItem key={`connect-${h.id}`} value={`host:${h.id}`}>
                + 连接 {h.name} ({h.host})
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {session && (
        <Button
          variant={filesOpen ? 'secondary' : 'ghost'}
          size="xs"
          onClick={() => setFilesOpen(!filesOpen)}
        >
          <FolderTree className="size-3.5" />
          <span>文件栏</span>
        </Button>
      )}
    </div>
  )

  const renderSideBody = (
    side: 'left' | 'right',
    session: SessionInfo | null,
    otherSession: SessionInfo | null,
    filesOpen: boolean,
    setFilesOpen: (v: boolean) => void,
    setDir: (dir: string) => void
  ) => {
    if (!session) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-terminal p-6 text-center text-muted-foreground">
          <Server className="size-10 opacity-30" />
          <p className="text-xs">
            从上方下拉框选择一个已连接会话，或直接发起新的 SSH 主机连接
          </p>
          {hosts.length === 0 && (
            <Button size="xs" variant="outline" onClick={switchToHosts}>
              前往主机管理新增连接
            </Button>
          )}
        </div>
      )
    }

    return (
      <div className="min-h-0 flex-1 overflow-hidden">
        <Group
          orientation="horizontal"
          onLayoutChanged={() => bumpLayout(session.sessionId)}
          className="h-full w-full"
        >
          {filesOpen && (
            <>
              <Panel id={`${side}-sftp`} defaultSize="34%" minSize="20%" maxSize="55%">
                <SftpPane
                  sessionId={session.sessionId}
                  initialDir={session.initialCwd || '/'}
                  onDirChange={setDir}
                  onClosePane={() => setFilesOpen(false)}
                  relayAction={{
                    label: side === 'left' ? '→ 右侧' : '← 左侧',
                    contextLabel:
                      side === 'left' ? '传输到右侧当前目录' : '传输到左侧当前目录',
                    disabled: !otherSession,
                    onRelay: (entry) => void handleRelay(side, entry)
                  }}
                />
              </Panel>
              <Separator className="w-1 bg-border/60 transition-colors hover:bg-primary" />
            </>
          )}
          <Panel id={`${side}-term`} minSize="35%">
            <TerminalSlot sessionId={session.sessionId} active={true} />
          </Panel>
        </Group>
      </div>
    )
  }

  return (
    <div
      className={cn(
        'flex h-full w-full flex-col overflow-hidden bg-background',
        syncInput && 'ring-1 ring-inset ring-amber-500/60'
      )}
    >
      {/* Dual Control Toolbar */}
      <div className="flex h-9 shrink-0 items-center justify-between border-b bg-card px-3">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <PlugZap className="size-3.5 text-primary" />
          <span className="font-medium text-foreground">双端分屏与服务端直传</span>
          <span className="hidden md:inline text-[11px]">
            选中或拖拽文件到对端文件栏，经 SFTP 并发流水线直接跨机传输
          </span>
        </div>

        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-xs cursor-pointer">
            <Switch checked={syncInput} onCheckedChange={setSyncInput} />
            <span
              className={cn(
                syncInput
                  ? 'text-amber-600 dark:text-amber-400 font-medium'
                  : 'text-muted-foreground'
              )}
            >
              {syncInput ? '同步输入已开启（键盘将广播到双端）' : '同步输入'}
            </span>
          </label>

          <Button variant="outline" size="xs" onClick={handleSwapSides}>
            <ArrowLeftRight className="size-3.5" />
            <span>左右互换</span>
          </Button>
        </div>
      </div>

      {syncInput && (
        <div className="flex h-6 shrink-0 items-center justify-center gap-1.5 border-b border-amber-500/35 bg-amber-500/10 text-[11px] text-amber-700 dark:text-amber-300">
          <Lock className="size-3" />
          <span>当前处于双端同步输入模式，在一侧键入的指令和粘贴内容将同步发送到另一侧活动终端</span>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-hidden">
        <Group orientation="horizontal" className="h-full w-full">
          <Panel id="dual-left" defaultSize="50%" minSize="25%">
            <div className="flex h-full w-full flex-col overflow-hidden">
              {renderSideHeader('left', leftSession, leftFilesOpen, setLeftFilesOpen)}
              {renderSideBody(
                'left',
                leftSession,
                rightSession,
                leftFilesOpen,
                setLeftFilesOpen,
                setLeftDir
              )}
            </div>
          </Panel>

          <Separator className="w-1.5 bg-border/80 transition-colors hover:bg-primary" />

          <Panel id="dual-right" minSize="25%">
            <div className="flex h-full w-full flex-col overflow-hidden">
              {renderSideHeader('right', rightSession, rightFilesOpen, setRightFilesOpen)}
              {renderSideBody(
                'right',
                rightSession,
                leftSession,
                rightFilesOpen,
                setRightFilesOpen,
                setRightDir
              )}
            </div>
          </Panel>
        </Group>
      </div>

      <AlertDialog
        open={overwritePending !== null}
        onOpenChange={(open) => {
          if (!open) setOverwritePending(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>对端目标文件已存在</AlertDialogTitle>
            <AlertDialogDescription>
              目标路径「{overwritePending?.dstPath}」已存在，是否覆盖传输？
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const pending = overwritePending
                setOverwritePending(null)
                if (!pending) return
                void backendApi
                  .sftpRelayTransferOverwrite(
                    pending.srcId,
                    pending.srcPath,
                    pending.dstId,
                    pending.dstPath,
                    true
                  )
                  .then(() =>
                    toast.success(`已发起覆盖直传：${pending.fileName} (${pending.label})`)
                  )
                  .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
              }}
            >
              确认覆盖
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
