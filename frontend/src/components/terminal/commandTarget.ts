import { toast } from 'sonner'
import { deliverBroadcastInput, focusTerminal } from '@/lib/terminalRegistry'
import { collectLeafPanes, useSessionsStore } from '@/stores/sessionsStore'
import { useHostsStore } from '@/stores/hostsStore'
import { useUiStore } from '@/stores/uiStore'

const HIGH_RISK_CMD_RE =
  /(\brm\s+-[^\s]*[rf][^\s]*|\brm\s+|--no-preserve-root|\bshutdown\b|\breboot\b|\bpoweroff\b|\bhalt\b|\binit\s+[06]\b|\bmkfs(?:\.[a-z0-9]+)?\b|\bdd\s+if=|\bdrop\s+(?:database|table|schema)\b|\btruncate\s+table\b|\bdelete\s+from\b|\bchmod\s+-R\s+777\b|\bchown\s+-R\b|\bkill\s+-9\b|\bpkill\b|\bsystemctl\s+(?:stop|disable|restart)\b|>\s*\/dev\/(?:sd|vd|nvme|hd)[a-z0-9]*)/i

export function isHighRiskCommand(command: string): boolean {
  return HIGH_RISK_CMD_RE.test(command)
}

export function resolveActiveShellTarget(sessionId?: string, shellId?: string, syncBroadcast = true) {
  const state = useSessionsStore.getState()
  const pane = state.focusedCommandPane()
  if (!pane || (sessionId && pane.sessionId !== sessionId) || (shellId && pane.shellId !== shellId)) return null
  const session = state.sessionById[pane.sessionId]
  const tab = state.tabs.find(t => t.tabId === state.activeTabId)
  if (!tab || !session) return null
  const panes = collectLeafPanes(tab.root)
  const label = session.hostName || session.host || '当前终端'
  const ordinal = panes.findIndex(item => item.paneId === pane.paneId) + 1
  const { broadcast } = state
  const targets = syncBroadcast && broadcast.enabled && broadcast.inputMode === 'realtime' &&
    (broadcast.mode === 'tab' || broadcast.targetPaneIds.includes(pane.paneId))
    ? (broadcast.mode === 'tab' ? panes : state.tabs.flatMap(t => collectLeafPanes(t.root))
      .filter(item => broadcast.targetPaneIds.includes(item.paneId)))
    : []
  return {
    ...pane, tabId: tab.tabId, hostId: session.hostId, syncBroadcast,
    targetLabel: label + (panes.length > 1 ? ' · 窗格 ' + ordinal : '') +
      (targets.length > 1 ? ' · 广播 ' + targets.length + ' 个窗格' : ''),
    broadcast: targets.length ? broadcast : null,
    recipients: targets.map(item => JSON.stringify([item.sessionId, item.shellId, state.sessionById[item.sessionId]?.hostId]))
  }
}

export type CommandTarget = NonNullable<ReturnType<typeof resolveActiveShellTarget>>

export function stillFocused(target: CommandTarget) {
  const current = resolveActiveShellTarget(target.sessionId, target.shellId, target.syncBroadcast)
  return current && target.tabId === current.tabId && target.paneId === current.paneId &&
    target.hostId === current.hostId && target.broadcast === current.broadcast &&
    target.recipients.length === current.recipients.length &&
    current.recipients.every((id, i) => id === target.recipients[i])
}

export function commandPayload(command: string, execute: boolean) {
  if (!execute) return command.replace(/[\r\n]+$/, '')
  return /[\r\n]$/.test(command) ? command : command + '\r'
}

export function sendToSession(sessionId: string, shellId: string, payload: string) {
  if (!useSessionsStore.getState().isCommandTargetOpen(sessionId, shellId)) return 'unavailable'
  return deliverBroadcastInput(shellId, payload, sessionId)
}

// 每次写入前复核窗格和广播范围。首行未送达或后续行失去目标时立即停下。
export function sendToFocusedCommandTarget(target: CommandTarget, payload: string, delayMs = 0) {
  const lines = delayMs > 0 ? payload.match(/[^\r\n]*(?:\r\n?|\n)|[^\r\n]+$/g) ?? [] : [payload]
  function send(index: number): boolean {
    if (!stillFocused(target)) {
      toast.warning('目标已变更，已停止发送')
      return false
    }
    const chunk = delayMs > 0 ? lines[index]?.replace(/\r?\n$/, '\r') ?? '' : payload
    const outcome = sendToSession(target.sessionId, target.shellId, chunk)
    if (outcome !== 'sent') {
      toast.warning(outcome === 'unknown' ? '发送结果未知，请先核对终端' : '当前终端未就绪，已停止发送')
      return false
    }
    if (target.broadcast) useSessionsStore.getState().sendBroadcastInput(chunk, target.shellId)
    if (index + 1 < lines.length) window.setTimeout(() => send(index + 1), delayMs)
    else requestAnimationFrame(() => { if (stillFocused(target)) focusTerminal(target.shellId) })
    return true
  }
  return send(0)
}

export function dispatchCommand(
  target: CommandTarget | null,
  command: string,
  execute: boolean,
  options: { dangerTitle?: string; delayMs?: number; onSendCommand?: (text: string, execute: boolean) => void } = {}
) {
  if (!target || !stillFocused(target)) {
    toast.warning('目标终端已变更，请重新选择')
    return false
  }
  const payload = commandPayload(command, execute)
  const send = (text: string) => {
    if (options.onSendCommand) {
      if (!stillFocused(target)) return false
      options.onSendCommand(text, execute)
      return true
    }
    return sendToFocusedCommandTarget(target, text, options.delayMs)
  }
  const multiline = !execute && /[\r\n]/.test(payload)
  if (!multiline && (!execute || !options.dangerTitle)) return send(payload)
  const targetLabel = target.targetLabel
  const isProduction = Boolean(useHostsStore.getState().hosts.find(h => h.id === target.hostId)?.isProduction)
  const onCancel = () => { if (stillFocused(target)) focusTerminal(target.shellId) }
  if (multiline) {
    let stopped = false
    useUiStore.getState().requestPasteConfirm({
      text: payload, lineCount: payload.split(/\r\n?|\n/).length, targetLabel, isProduction, onCancel,
      onConfirm: text => { if (!stopped && !send(text)) stopped = true }
    })
  } else {
    useUiStore.getState().requestDangerousCommandConfirm({
      title: options.dangerTitle!, command, targetLabel, isProduction, onCancel, onConfirm: () => send(payload)
    })
  }
  return true
}

export function dispatchHistoryCommand(target: CommandTarget | null, command: string, execute: boolean) {
  return dispatchCommand(target, command, execute, {
    dangerTitle: isHighRiskCommand(command) ? '确认执行历史高危命令' : undefined
  })
}
