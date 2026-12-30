import { afterEach, describe, expect, it, vi } from 'vitest'
import { backendApi } from '@/api/backend'
import {
  dispatchCommand, dispatchHistoryCommand, resolveActiveShellTarget, sendToFocusedCommandTarget
} from '@/components/terminal/commandTarget'
import { registerTerminal } from '@/lib/terminalRegistry'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUiStore } from '@/stores/uiStore'
import type { SessionInfo } from '@/types/arcssh'

const state = useSessionsStore.getState
const cleanup: Array<() => void> = []
function register(id: string, sessionId = 'demo') {
  const sendInput = vi.fn(() => true)
  const noop = () => {}
  cleanup.push(registerTerminal(id, {
    sessionId, sendInput, fit: noop, focus: noop, clear: noop, openSearch: noop,
    zoomIn: noop, zoomOut: noop, resetZoom: noop, getCwd: () => null
  }))
  return sendInput
}

async function setup() {
  vi.stubGlobal('requestAnimationFrame', vi.fn())
  const session: SessionInfo = {
    sessionId: 'demo', hostId: 'example', hostName: '示例', host: 'demo', port: 22, username: 'user',
    status: 'connected', error: '', osName: '', osVersion: '', initialCwd: '', wsBaseUrl: '', wsToken: '',
    shells: ['left', 'right'].map(shellId => ({ shellId, sessionId: 'demo', title: '', wsUrl: '', createdAt: 1 }))
  }
  state().syncSessionSnapshot(session)
  state().switchToSession('demo')
  const tab = state().tabs[0]
  await state().splitPane(tab.tabId, tab.focusedPaneId, 'horizontal', { sessionId: 'demo', shellId: 'right' })
  return {
    left: register('left'), right: register('right'), session,
    selectLeft: () => state().focusPane(tab.tabId, tab.focusedPaneId)
  }
}

afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  useSessionsStore.setState(useSessionsStore.getInitialState(), true)
  useUiStore.setState(useUiStore.getInitialState(), true)
})

describe('历史和片段的目标终端', () => {
  it('同一会话两个窗格以当前焦点为准，历史填入不带末尾换行', async () => {
    const { left, right } = await setup()
    useSessionsStore.setState({ activeShellBySession: { demo: 'left' } })
    expect(resolveActiveShellTarget('demo', 'left')).toBeNull()
    const target = resolveActiveShellTarget()
    expect(target?.targetLabel).toContain('窗格 2')
    expect(dispatchHistoryCommand(target, '# 示例\r\n', false)).toBe(true)
    expect(right).toHaveBeenCalledWith('# 示例')
    expect(left).not.toHaveBeenCalled()
  })

  it('高危确认期间焦点变化不发旧终端也不误投到新终端', async () => {
    const { left, right, selectLeft } = await setup()
    dispatchCommand(resolveActiveShellTarget(), '# 核实', true, { dangerTitle: '演示确认' })
    expect(useUiStore.getState().dangerousCommandConfirm).toBeTruthy()
    selectLeft()
    useUiStore.getState().resolveDangerousCommandConfirm(true)
    expect(left).not.toHaveBeenCalled()
    expect(right).not.toHaveBeenCalled()
  })

  it('多行填入先进入安全粘贴，编辑后只发送用户选定的一行', async () => {
    const { right } = await setup()
    dispatchHistoryCommand(resolveActiveShellTarget(), '# 第一行\n# 第二行\n', false)
    expect(right).not.toHaveBeenCalled()
    expect(useUiStore.getState().pasteConfirm?.lineCount).toBe(2)
    useUiStore.getState().pasteConfirm!.onConfirm('# 直接填入')
    expect(right).toHaveBeenCalledWith('# 直接填入')
  })

  it('命令面板保持单窗格，历史搜索只在发送时广播范围未变才转发', async () => {
    const { left, right } = await setup()
    state().setBroadcastEnabled(true)
    dispatchHistoryCommand(resolveActiveShellTarget('demo', 'right', false), '# 单个', false)
    expect(left).not.toHaveBeenCalled()
    dispatchHistoryCommand(resolveActiveShellTarget(), '# 广播', false)
    expect(left).toHaveBeenCalledTimes(1)
    const target = resolveActiveShellTarget()
    state().setBroadcastEnabled(false)
    expect(dispatchHistoryCommand(target, '# 旧范围', false)).toBe(false)
    expect(right).toHaveBeenCalledTimes(2)
  })

  it('分行执行中切换焦点，后续内容立即停止，不抢回原焦点', async () => {
    const { left, right, selectLeft } = await setup()
    vi.useFakeTimers()
    vi.stubGlobal('window', { setTimeout })
    const target = resolveActiveShellTarget()!
    sendToFocusedCommandTarget(target, '# 一\n# 二\r\n# 三\r', 50)
    expect(right).toHaveBeenCalledWith('# 一\r')
    selectLeft()
    vi.advanceTimersByTime(100)
    expect(right).toHaveBeenCalledTimes(1)
    expect(left).not.toHaveBeenCalled()
  })

  it('断连、错属句柄与关闭中的会话均不能接受历史输入', async () => {
    const { right, session } = await setup()
    const target = resolveActiveShellTarget()!
    state().syncSessionSnapshot({ ...session, status: 'disconnected' })
    expect(dispatchHistoryCommand(target, '# 已断开', false)).toBe(false)
    expect(right).not.toHaveBeenCalled()
    state().syncSessionSnapshot(session)
    const wrong = register('right', 'another')
    expect(dispatchHistoryCommand(target, '# 错属', false)).toBe(false)
    expect(wrong).not.toHaveBeenCalled()
    const fresh = register('right')
    vi.spyOn(backendApi, 'closeSession').mockResolvedValue()
    const closing = state().closeSession('demo')
    expect(dispatchHistoryCommand(target, '# 关闭中', false)).toBe(false)
    await closing
    expect(fresh).not.toHaveBeenCalled()
  })
})
