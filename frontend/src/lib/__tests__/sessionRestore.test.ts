import { afterEach, describe, expect, it, vi } from 'vitest'
import { backendApi } from '@/api/backend'
import * as bridge from '@/components/terminal/terminalBackendBridge'
import { isPendingSessionId, useSessionsStore } from '@/stores/sessionsStore'
import { useTelemetryStore } from '@/stores/telemetryStore'
import type { SessionInfo } from '@/types/arcssh'

const state = useSessionsStore.getState

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.restoreAllMocks()
  useSessionsStore.setState(useSessionsStore.getInitialState(), true)
  useTelemetryStore.setState(useTelemetryStore.getInitialState(), true)
})

async function restore(isLocal = false) {
  const layout = {
    type: 'leaf',
    hostId: isLocal ? 'local:profile' : 'host-1',
    hostName: '测试',
    isLocal,
    lastCwd: '/work'
  }
  vi.spyOn(bridge, 'loadSessionRestoreSnapshotBridge').mockResolvedValue(
    JSON.stringify({ version: 1, tabs: [{ layout }], activeTabIndex: 0 })
  )
  expect(await state().restoreWorkspaceSnapshot()).toBe(1)
  const tab = state().tabs[0]
  const id = tab.primarySessionId
  const connected: SessionInfo = {
    ...state().sessionById[id],
    sessionId: 'live',
    status: 'connected',
    error: '',
    shells: [{ sessionId: 'live', shellId: 'shell', cwd: '/work', title: '', createdAt: 1, wsUrl: '' }]
  }
  return { id, tab, connected }
}

describe('工作区恢复', () => {
  it('恢复失败后可按主机重试，成功后保存真实会话并按会话重连', async () => {
    const { id, tab, connected } = await restore()
    const connect = vi.spyOn(backendApi, 'connectHostWithSize')
      .mockRejectedValueOnce(new Error('连接失败'))
      .mockResolvedValue(connected)
    const reconnect = vi.spyOn(backendApi, 'reconnectSession').mockResolvedValue(connected)
    const save = vi.spyOn(bridge, 'saveSessionRestoreSnapshotBridge').mockResolvedValue()
    await expect(state().reconnectSession(id)).rejects.toThrow('连接失败')
    expect(state().sessionById[id]).toMatchObject({ status: 'error', error: '连接失败' })
    await state().reconnectSession(id, 100, 30)
    expect(connect).toHaveBeenCalledTimes(2)
    expect(connect).toHaveBeenLastCalledWith('host-1', 100, 30)
    expect(reconnect).not.toHaveBeenCalled()
    expect(state().tabs[0]).toMatchObject({
      tabId: tab.tabId,
      primarySessionId: 'live',
      root: { paneId: tab.focusedPaneId, sessionId: 'live', shellId: 'shell' }
    })
    expect(state().sessionById[id]).toBeUndefined()
    expect(state().activeSessionId).toBe('live')
    expect(state().activeShellBySession).toEqual({ live: 'shell' })
    await state().persistWorkspaceSnapshot()
    const snapshot = JSON.parse(save.mock.calls[0][0])
    expect(snapshot.tabs[0].layout).toMatchObject({ hostId: 'host-1', lastCwd: '/work' })
    expect(snapshot.tabs[0].layout).not.toHaveProperty('sessionId')
    expect(snapshot.tabs[0].layout).not.toHaveProperty('wsToken')
    await state().reconnectSession('live')
    expect(reconnect).toHaveBeenCalledWith('live', 80, 24)
  })

  it('重试期间重复点击只发起一次建连', async () => {
    const { id, connected } = await restore()
    const connect = vi.spyOn(backendApi, 'connectHostWithSize').mockResolvedValue(connected)
    const reconnect = vi.spyOn(backendApi, 'reconnectSession').mockResolvedValue(connected)
    const results = await Promise.all([state().reconnectSession(id), state().reconnectSession(id)])
    expect(results).toEqual([connected, connected])
    expect(connect).toHaveBeenCalledTimes(1)
    expect(reconnect).not.toHaveBeenCalled()
    expect(state().sessions).toEqual([connected])
  })

  it('新建会话在首次握手期间也复用同一请求', async () => {
    const connect = vi.spyOn(backendApi, 'connectHost').mockRejectedValue(new Error('离线'))
    const retry = vi.spyOn(backendApi, 'connectHostWithSize').mockRejectedValue(new Error('重复连接'))
    const first = state().connectHost('host-1')
    const second = state().reconnectSession(state().tabs[0].primarySessionId)
    await expect(first).rejects.toThrow('离线')
    await expect(second).rejects.toThrow('离线')
    expect(connect).toHaveBeenCalledTimes(1)
    expect(retry).not.toHaveBeenCalled()
  })

  it('远程目录与默认目录不同时，终端就绪后只恢复一次', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', { setTimeout })
    const { id, connected } = await restore()
    connected.shells[0].cwd = '/home'
    vi.spyOn(backendApi, 'connectHostWithSize').mockResolvedValue(connected)
    await state().reconnectSession(id)
    expect(state().targetDirBySession.live.path).toBe('/work')
    expect(state().consumePendingShellCommand('shell')).toBe("cd '/work'\r")
    expect(state().consumePendingShellCommand('shell')).toBeNull()
  })

  it('终端就绪前关闭会话会丢弃待恢复的目录', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', { setTimeout })
    const { id, connected } = await restore()
    connected.shells[0].cwd = '/home'
    vi.spyOn(backendApi, 'connectHostWithSize').mockResolvedValue(connected)
    vi.spyOn(backendApi, 'closeSession').mockResolvedValue()
    await state().reconnectSession(id)
    await state().closeSession('live')
    vi.runAllTimers()
    expect(state().pendingCmdByShell).toEqual({})
    expect(state().targetDirBySession).toEqual({})
  })

  it.each([false, true])('关闭正在恢复的标签只释放迟到的真实连接，本地终端 %s', async (isLocal) => {
    const { id, tab, connected } = await restore(isLocal)
    const close = vi.spyOn(backendApi, 'closeSession').mockResolvedValue()
    const closeLocal = vi.spyOn(bridge, 'closeLocalTerminalBridge').mockResolvedValue()
    vi.spyOn(bridge, 'openLocalTerminalBridge').mockResolvedValue(connected)
    vi.spyOn(backendApi, 'connectHostWithSize').mockResolvedValue(connected)
    const request = state().reconnectSession(id)
    await state().closeTab(tab.tabId)
    await request
    expect((isLocal ? closeLocal : close).mock.calls).toEqual([['live']])
    expect(isLocal ? close : closeLocal).not.toHaveBeenCalled()
    expect(state().sessions).toEqual([])
    expect(state().tabs).toEqual([])
    expect(state().panesBySession).toEqual({})
    expect(state().activeShellBySession).toEqual({})
    expect(useTelemetryStore.getState().cwdByShell).toEqual({})
  })

  it('失败后关闭占位标签不会向后端发送前端编号', async () => {
    const { id, tab } = await restore()
    const close = vi.spyOn(backendApi, 'closeSession').mockResolvedValue()
    vi.spyOn(backendApi, 'connectHostWithSize').mockRejectedValue(new Error('离线'))
    await expect(state().reconnectSession(id)).rejects.toThrow('离线')
    expect(isPendingSessionId(id)).toBe(true)
    await state().closeTab(tab.tabId)
    expect(close).not.toHaveBeenCalled()
  })
})

describe('批量连接', () => {
  it('去重后按顺序连接，仅返回失败的主机，成功的标签保留', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', { setTimeout })
    const failure = new Error('离线')
    const connect = vi.spyOn(backendApi, 'connectHost')
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({
        sessionId: 'live', hostId: 'ok', hostName: '演示', host: 'localhost', port: 22,
        username: 'ops', status: 'connected', error: '', osName: '', osVersion: '',
        initialCwd: '', shells: [], wsBaseUrl: '', wsToken: ''
      })
    const batch = state().connectHostsStaggered(['bad', 'ok', 'bad'], { immediateNavigate: false })
    expect(connect.mock.calls).toEqual([['bad']])
    await vi.runAllTimersAsync()
    expect(await batch).toEqual(new Map([['bad', failure]]))
    expect(connect.mock.calls).toEqual([['bad'], ['ok']])
    expect(state().tabs.map(tab => tab.primarySessionId)).toEqual(['live'])
  })
})
