import React, { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import {
  AlertTriangle,
  Layers,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2
} from '@/components/icons'
import {
  attachRemoteMuxSessionBridge,
  listRemoteMuxSessionsBridge
} from '@/components/terminal/terminalBackendBridge'
import { shellSingleQuote } from '@/components/terminal/terminalUtils'
import { AppModal, ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { useI18n } from '@/lib/i18n'
import { probeTerminalIdleState } from '@/lib/inputCompat'
import { sendInputToTerminal } from '@/lib/terminalRegistry'
import { cn } from '@/lib/utils'
import { useSessionsStore } from '@/stores/sessionsStore'
import type { MuxSessionItem } from '@/types/arcssh'

export interface MuxSessionsModalProps {
  open: boolean
  sessionId: string
  shellId?: string
  onOpenChange: (open: boolean) => void
}

type MuxTool = 'tmux' | 'zellij' | 'herdr'

function buildMuxActionCommand(
  tool: string,
  action: 'create' | 'rename' | 'kill',
  name: string,
  newName = ''
): string | null {
  const cleanTool = (tool || 'tmux').toLowerCase()
  const qName = shellSingleQuote(name)
  const qNew = newName ? shellSingleQuote(newName) : ''
  if (cleanTool === 'tmux') {
    if (action === 'create') return `tmux new-session -d -s ${qName}`
    if (action === 'rename') return `tmux rename-session -t ${qName} ${qNew}`
    return `tmux kill-session -t ${qName}`
  }
  if (cleanTool === 'zellij') {
    if (action === 'create') return `zellij attach --create-background ${qName}`
    if (action === 'kill') return `zellij delete-session --force ${qName}`
    return null
  }
  if (cleanTool === 'herdr') {
    if (action === 'create') return `herdr new -d ${qName}`
    if (action === 'kill') return `herdr kill ${qName}`
    return null
  }
  return null
}

function parseMuxTool(item: MuxSessionItem): MuxTool {
  const raw = (item.hostName || item.address.split(':')[0] || 'tmux').toLowerCase()
  if (raw === 'zellij' || raw === 'herdr') return raw
  return 'tmux'
}

export const MuxSessionsModal: React.FC<MuxSessionsModalProps> = ({
  open,
  sessionId,
  shellId,
  onOpenChange
}) => {
  const { isZh } = useI18n()
  const [items, setItems] = useState<MuxSessionItem[]>([])
  const [loading, setLoading] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')
  const [busyKey, setBusyKey] = useState('')
  const [newTool, setNewTool] = useState<MuxTool>('tmux')
  const [newName, setNewName] = useState('')
  const [renamingTarget, setRenamingTarget] = useState<MuxSessionItem | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [killTarget, setKillTarget] = useState<MuxSessionItem | null>(null)

  const refreshList = useCallback(async () => {
    if (!sessionId) return
    setLoading(true)
    setErrorMsg('')
    try {
      const list = await listRemoteMuxSessionsBridge(sessionId)
      setItems(list)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
      setItems([])
    } finally {
      setLoading(false)
    }
  }, [sessionId])

  useEffect(() => {
    if (!open) return
    void refreshList()
  }, [open, refreshList])

  const runShellControlCommand = useCallback(
    async (cmd: string): Promise<boolean> => {
      const activeSid =
        shellId ||
        useSessionsStore.getState().activeShellBySession[sessionId] ||
        useSessionsStore.getState().sessionById[sessionId]?.shells[0]?.shellId ||
        ''
      if (!activeSid) return false
      const idle = probeTerminalIdleState(activeSid)
      if (!idle.ok) {
        toast.warning(isZh ? idle.reasonZh : idle.reasonEn)
        return false
      }
      if (sendInputToTerminal(activeSid, `${cmd}\r`)) {
        window.setTimeout(() => {
          void refreshList()
        }, 450)
        return true
      }
      return false
    },
    [isZh, refreshList, sessionId, shellId]
  )

  const handleAttach = async (item: MuxSessionItem) => {
    const tool = parseMuxTool(item)
    const name = item.sessionId
    const key = `attach:${tool}:${name}`
    setBusyKey(key)
    try {
      await attachRemoteMuxSessionBridge(sessionId, tool, name)
      toast.success(
        isZh ? `已附着 ${tool} 会话：${name}` : `Attached to ${tool} session: ${name}`
      )
      onOpenChange(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey('')
    }
  }

  const handleCreate = async (attachImmediately: boolean) => {
    const clean = newName.trim()
    if (!clean) {
      toast.warning(isZh ? '请输入会话名称' : 'Please enter a session name')
      return
    }
    if (!/^[A-Za-z0-9_.-]+$/.test(clean)) {
      toast.warning(
        isZh
          ? '会话名仅支持字母、数字、下划线、点或连字符'
          : 'Use only letters, numbers, _, ., or -'
      )
      return
    }
    setBusyKey('create')
    try {
      const createCmd = buildMuxActionCommand(newTool, 'create', clean)
      if (!createCmd) {
        throw new Error(isZh ? '该复用器暂不支持后台创建' : 'Unsupported tool')
      }
      const sent = await runShellControlCommand(createCmd)
      if (!sent) {
        throw new Error(
          isZh ? '当前会话暂无可用交互终端以执行创建命令' : 'No active shell to create mux session'
        )
      }
      setNewName('')
      if (attachImmediately) {
        window.setTimeout(() => {
          void attachRemoteMuxSessionBridge(sessionId, newTool, clean)
            .then(() => {
              onOpenChange(false)
            })
            .catch((err) => {
              toast.error(err instanceof Error ? err.message : String(err))
            })
        }, 450)
      } else {
        toast.success(isZh ? `已发起创建会话：${clean}` : `Creating session: ${clean}`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey('')
    }
  }

  const handleConfirmRename = async () => {
    if (!renamingTarget) return
    const nextName = renameValue.trim()
    if (!nextName || !/^[A-Za-z0-9_.-]+$/.test(nextName)) {
      toast.warning(
        isZh
          ? '新名称仅支持字母、数字、下划线、点或连字符'
          : 'Use only letters, numbers, _, ., or -'
      )
      return
    }
    const tool = parseMuxTool(renamingTarget)
    const cmd = buildMuxActionCommand(tool, 'rename', renamingTarget.sessionId, nextName)
    if (!cmd) {
      toast.warning(
        isZh ? `${tool} 暂不支持远程命令重命名` : `Rename is not supported for ${tool}`
      )
      setRenamingTarget(null)
      return
    }
    const sent = await runShellControlCommand(cmd)
    if (sent) {
      toast.success(isZh ? `已提交重命名为 ${nextName}` : `Renamed to ${nextName}`)
    } else {
      toast.error(isZh ? '没有可写入的交互终端' : 'No writable shell')
    }
    setRenamingTarget(null)
  }

  const handleConfirmKill = async () => {
    if (!killTarget) return
    const tool = parseMuxTool(killTarget)
    const cmd = buildMuxActionCommand(tool, 'kill', killTarget.sessionId)
    if (!cmd) {
      toast.warning(isZh ? `${tool} 暂不支持关闭命令` : `Kill is not supported for ${tool}`)
      setKillTarget(null)
      return
    }
    const sent = await runShellControlCommand(cmd)
    if (sent) {
      toast.success(isZh ? `已关闭会话 ${killTarget.sessionId}` : `Killed ${killTarget.sessionId}`)
    } else {
      toast.error(isZh ? '没有可写入的交互终端' : 'No writable shell')
    }
    setKillTarget(null)
  }

  return (
    <>
      <AppModal
        open={open}
        onOpenChange={onOpenChange}
        title={isZh ? '远程终端复用器' : 'Remote Multiplexer Sessions'}
        description={
          isZh
            ? '浏览、新建、附着或管理远端 tmux / Zellij / Herdr 持久化会话'
            : 'List, create, attach, or close remote tmux / Zellij / Herdr sessions'
        }
        icon={<Layers className="size-4" />}
        size="lg"
        headerExtra={
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={loading}
            onClick={() => void refreshList()}
            aria-label={isZh ? '刷新列表' : 'Refresh'}
            title={isZh ? '刷新列表' : 'Refresh'}
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
          </Button>
        }
        footerLeft={
          <span className="text-[11px] text-muted-foreground tabular-nums">
            {isZh ? `${items.length} 个会话` : `${items.length} sessions`}
          </span>
        }
        footerRight={
          <Button variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
            {isZh ? '关闭' : 'Close'}
          </Button>
        }
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line-subtle bg-surface-1 p-2.5">
            <Select value={newTool} onValueChange={(v) => setNewTool(v as MuxTool)}>
              <SelectTrigger className="h-8 w-28 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="tmux">tmux</SelectItem>
                <SelectItem value="zellij">Zellij</SelectItem>
                <SelectItem value="herdr">Herdr</SelectItem>
              </SelectContent>
            </Select>
            <Input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void handleCreate(true)
                }
              }}
              placeholder={isZh ? '输入新会话名（例如 deploy-task）' : 'New session name'}
              className="h-8 min-w-[180px] flex-1 font-mono text-xs"
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={busyKey === 'create'}
              onClick={() => void handleCreate(false)}
            >
              <Plus className="mr-1 size-3.5" />
              {isZh ? '仅新建' : 'Create'}
            </Button>
            <Button
              size="sm"
              variant="default"
              disabled={busyKey === 'create'}
              onClick={() => void handleCreate(true)}
            >
              <Play className="mr-1 size-3.5" />
              {isZh ? '新建并附着' : 'Create & Attach'}
            </Button>
          </div>

          {errorMsg && (
            <div className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {loading && items.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              <span>{isZh ? '正在检测远端复用器会话…' : 'Scanning remote sessions...'}</span>
            </div>
          ) : items.length === 0 ? (
            <div className="rounded-lg border border-dashed border-line-subtle py-10 text-center text-xs text-muted-foreground">
              {isZh
                ? '未发现运行中的 tmux / Zellij / Herdr 会话，可在上方直接新建'
                : 'No active mux sessions found on this host.'}
            </div>
          ) : (
            <div className="divide-y divide-line-subtle overflow-hidden rounded-lg border border-line-subtle">
              {items.map((item) => {
                const tool = parseMuxTool(item)
                const isAttached = item.state === 'attached' || item.bridgeAttached
                const isBusy = busyKey === `attach:${tool}:${item.sessionId}`
                return (
                  <div
                    key={item.address || `${tool}:${item.sessionId}`}
                    className="flex items-center justify-between gap-3 bg-surface-1/60 px-3 py-2.5 transition-colors hover:bg-hover/60"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="rounded bg-brand/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-brand">
                          {tool}
                        </span>
                        <span className="truncate font-mono text-xs font-medium text-foreground">
                          {item.sessionId}
                        </span>
                        <span
                          className={cn(
                            'rounded px-1.5 py-0.5 text-[10px]',
                            isAttached
                              ? 'bg-emerald-500/15 text-emerald-500'
                              : 'bg-surface-3 text-muted-foreground'
                          )}
                        >
                          {isAttached
                            ? isZh
                              ? '已附着'
                              : 'Attached'
                            : item.state === 'exited'
                              ? isZh
                                ? '已退出'
                                : 'Exited'
                              : isZh
                                ? '后台运行'
                                : 'Detached'}
                        </span>
                      </div>
                      <div className="mt-1 flex items-center gap-3 text-[11px] text-muted-foreground tabular-nums">
                        <span>
                          {isZh
                            ? `${item.activeShells || 1} 个窗口`
                            : `${item.activeShells || 1} windows`}
                        </span>
                        {typeof item.connectedAt === 'number' && item.connectedAt > 0 && (
                          <span>
                            {new Date(item.connectedAt).toLocaleString()}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {tool === 'tmux' && (
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          title={isZh ? '重命名会话' : 'Rename session'}
                          onClick={() => {
                            setRenamingTarget(item)
                            setRenameValue(item.sessionId)
                          }}
                        >
                          <Pencil className="size-3.5" />
                        </Button>
                      )}
                      <Button
                        size="icon-xs"
                        variant="destructive-ghost"
                        title={isZh ? '关闭会话' : 'Kill session'}
                        onClick={() => setKillTarget(item)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                      <Button
                        size="xs"
                        variant="default"
                        disabled={Boolean(busyKey)}
                        onClick={() => void handleAttach(item)}
                      >
                        {isBusy ? (
                          <Loader2 className="mr-1 size-3 animate-spin" />
                        ) : (
                          <Play className="mr-1 size-3" />
                        )}
                        {isZh ? '附着' : 'Attach'}
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </AppModal>

      <AppModal
        open={Boolean(renamingTarget)}
        onOpenChange={(next) => {
          if (!next) setRenamingTarget(null)
        }}
        title={isZh ? '重命名复用器会话' : 'Rename Mux Session'}
        size="sm"
        footerRight={
          <>
            <Button variant="ghost" size="sm" onClick={() => setRenamingTarget(null)}>
              {isZh ? '取消' : 'Cancel'}
            </Button>
            <Button size="sm" onClick={() => void handleConfirmRename()}>
              {isZh ? '确认重命名' : 'Rename'}
            </Button>
          </>
        }
      >
        <div className="space-y-2 text-xs">
          <Input
            autoFocus
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void handleConfirmRename()
              }
            }}
            className="font-mono"
            placeholder={isZh ? '输入新会话名' : 'New session name'}
          />
        </div>
      </AppModal>

      <ConfirmDialog
        open={Boolean(killTarget)}
        onOpenChange={(next) => {
          if (!next) setKillTarget(null)
        }}
        title={isZh ? '关闭远程复用器会话' : 'Kill Remote Mux Session'}
        description={
          killTarget
            ? isZh
              ? `确认向远端发送关闭命令结束会话「${killTarget.sessionId}」？其中运行的后台任务将被终止。`
              : `Kill session "${killTarget.sessionId}"? Running background tasks inside it will stop.`
            : ''
        }
        confirmText={isZh ? '确认关闭' : 'Kill Session'}
        tone="danger"
        onConfirm={() => void handleConfirmKill()}
      />
    </>
  )
}

export default MuxSessionsModal
