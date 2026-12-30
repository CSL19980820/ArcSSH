import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Terminal } from '@xterm/xterm'
import { toast } from 'sonner'
import { backendApi } from '@/api/backend'
import * as bridge from '@/components/terminal/terminalBackendBridge'
import { formatShortcutDisplay, matchShortcut } from '@/lib/keybindings'
import { inspectIdleShellPrompt } from '@/lib/inputCompat'
import { getTerminal, registerTerminal } from '@/lib/terminalRegistry'
import { REOPEN_CLOSED_TAB_SHORTCUT, reopenClosedTab } from '@/lib/workspaceActions'
import { useHostsStore } from '@/stores/hostsStore'
import { getDirtyEditorFiles, useUiStore } from '@/stores/uiStore'
import {
  collectLeafPanes,
  getSessionsClosedByPane,
  isReconnectOwner,
  useSessionsStore,
  type ClosedTabSnapshot,
  type SerializedLayoutNode
} from '@/stores/sessionsStore'
import type { SessionInfo } from '@/types/arcssh'

const state = useSessionsStore.getState
const cleanup: Array<() => void> = []

function session(id: string): SessionInfo {
  return {
    sessionId: id, hostId: id, hostName: id, host: id, port: 22, username: 'user',
    status: 'connected', error: '', osName: '', osVersion: '', initialCwd: '',
    wsBaseUrl: '', wsToken: '',
    shells: [{ shellId: id + '-main', sessionId: id, title: '', wsUrl: '', createdAt: 1 }]
  }
}

function register(id: string, sessionId?: string) {
  const sendInput = vi.fn(() => true)
  const noop = () => {}
  cleanup.push(registerTerminal(id, {
    sessionId, sendInput, fit: noop, focus: noop, clear: noop, openSearch: noop,
    zoomIn: noop, zoomOut: noop, resetZoom: noop, getCwd: () => null
  }))
  return sendInput
}

function registerPrompt(text: string, input = '', alternate = false) {
  const terminal = { buffer: { active: {
    type: alternate ? 'alternate' : 'normal',
    cursorX: text.length, cursorY: 0, baseY: 0, length: 1,
    getLine: () => ({ translateToString: () => text })
  } } } as unknown as Terminal
  getTerminal('host-main')!.probeIdle = () => inspectIdleShellPrompt(terminal, input, false)
}

async function withContainer() {
  const main = session('host')
  state().syncSessionSnapshot(main)
  state().switchToSession('host')
  const mainTab = state().tabs[0]
  vi.spyOn(backendApi, 'openContainerShell').mockResolvedValue({
    ...main.shells[0], shellId: 'container'
  })
  await state().openContainerShellTab('host', 'docker', '123456789abc', 'demo', '/bin/sh')
  const close = vi.spyOn(backendApi, 'closeShell').mockResolvedValue()
  const disconnect = vi.spyOn(backendApi, 'closeSession').mockResolvedValue()
  return { mainTab, containerTab: state().tabs[1], close, disconnect }
}

afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  useSessionsStore.setState(useSessionsStore.getInitialState(), true)
  useHostsStore.setState(useHostsStore.getInitialState(), true)
  useUiStore.setState(useUiStore.getInitialState(), true)
})

describe('跨标签重连', () => {
  function reconnectHost() {
    const renewed = session('host')
    renewed.shells[0].shellId = 'new-host'
    return vi.spyOn(backendApi, 'reconnectSession').mockResolvedValue(renewed)
  }

  it('焦点切换、移动和关闭后每个会话始终只有一个窗格负责重连', async () => {
    const { mainTab, containerTab } = await withContainer()
    const owners = () => state().tabs.flatMap((tab) => collectLeafPanes(tab.root))
      .filter((leaf) => isReconnectOwner(state(), leaf.sessionId, leaf.paneId))
      .map((leaf) => leaf.paneId)
    expect(owners()).toEqual([containerTab.focusedPaneId])
    state().switchToTab(mainTab.tabId)
    expect(owners()).toEqual([mainTab.focusedPaneId])
    vi.spyOn(backendApi, 'openShell').mockResolvedValue({ ...session('host').shells[0], shellId: 'other' })
    const splitId = await state().splitPane(mainTab.tabId, mainTab.focusedPaneId, 'horizontal')
    expect(owners()).toEqual([splitId])
    state().focusPane(mainTab.tabId, mainTab.focusedPaneId)
    expect(owners()).toEqual([mainTab.focusedPaneId])
    state().reorderTabs(1, 0)
    expect(owners()).toEqual([mainTab.focusedPaneId])
    await state().closeTab(mainTab.tabId)
    expect(owners()).toEqual([containerTab.focusedPaneId])
  })

  it('多个入口重连同一会话只发一次请求，失败后可重新连接', async () => {
    state().syncSessionSnapshot(session('host'))
    state().switchToSession('host')
    const reconnect = reconnectHost().mockRejectedValueOnce(new Error('连接中断'))
    const requests = [state().reconnectSession('host'), state().reconnectSession('host')]
    const results = await Promise.allSettled(requests)
    expect(reconnect).toHaveBeenCalledTimes(1)
    expect(results.map((item) => item.status)).toEqual(['rejected', 'rejected'])
    await state().reconnectSession('host')
    expect(reconnect).toHaveBeenCalledTimes(2)
    expect(state().activeShellBySession.host).toBe('new-host')
  })

  it('容器标签排在主机之前时仍分别打开原目标', async () => {
    const { containerTab, mainTab } = await withContainer()
    state().reorderTabs(1, 0)
    reconnectHost()
    const extra = vi.spyOn(backendApi, 'openShellWithSize').mockResolvedValue(session('extra').shells[0])
    const open = vi.mocked(backendApi.openContainerShell).mockClear()
      .mockResolvedValue({ ...session('host').shells[0], shellId: 'new-container' })
    await state().reconnectSession('host', 90, 30)
    expect(state().tabs.map((tab) => collectLeafPanes(tab.root)[0])).toMatchObject([
      { paneId: containerTab.focusedPaneId, shellId: 'new-container' },
      { paneId: mainTab.focusedPaneId, shellId: 'new-host' }
    ])
    expect(open).toHaveBeenCalledExactlyOnceWith('host', 'docker', '123456789abc', '/bin/sh', 90, 30)
    expect(extra).not.toHaveBeenCalled()
    expect(state().activeShellBySession.host).toBe('new-container')
    await state().closeTab(mainTab.tabId)
    await expect(state().openSessionAtPath('host', '/work', 'service')).rejects.toThrow('命令未发送')
  })

  it('断线快照不再列出旧通道时仍按原窗格目标重连', async () => {
    await withContainer()
    state().syncSessionSnapshot({ ...session('host'), status: 'disconnected', shells: [] })
    reconnectHost()
    vi.mocked(backendApi.openContainerShell).mockResolvedValueOnce({
      ...session('host').shells[0], shellId: 'new-container'
    })
    await state().reconnectSession('host')
    expect(state().tabs.map((tab) => collectLeafPanes(tab.root)[0].shellId))
      .toEqual(['new-host', 'new-container'])
    expect(state().activeShellBySession.host).toBe('new-container')
  })

  it('仅余容器时，容器不可用不会把焦点转给主机', async () => {
    const { mainTab } = await withContainer()
    await state().closeTab(mainTab.tabId)
    reconnectHost()
    vi.mocked(backendApi.openContainerShell).mockRejectedValueOnce(new Error('容器已停止'))
    await state().reconnectSession('host')
    expect(state().tabs[0].root).toMatchObject({ shellId: '' })
    expect(state().activeShellBySession.host).toBe('')
    expect(state().focusedCommandPane()?.shellId).toBe('')
    await state().reopenPaneShell(state().tabs[0].focusedPaneId, 100, 30)
    expect(backendApi.openContainerShell).toHaveBeenLastCalledWith('host', 'docker', '123456789abc', '/bin/sh', 100, 30)
    expect(state().activeShellBySession.host).toBe('container')
  })

  it('容器重启恢复只保留定位字段，手动重连才打开原容器', async () => {
    const { mainTab } = await withContainer()
    await state().closeTab(mainTab.tabId)
    const save = vi.spyOn(bridge, 'saveSessionRestoreSnapshotBridge').mockResolvedValue()
    await state().persistWorkspaceSnapshot()
    const raw = save.mock.calls[0][0]
    expect(JSON.parse(raw).tabs[0].layout.container).toEqual({
      runtimeName: 'docker', containerId: '123456789abc', preferredShell: '/bin/sh'
    })
    useSessionsStore.setState(useSessionsStore.getInitialState(), true)
    vi.spyOn(bridge, 'loadSessionRestoreSnapshotBridge').mockResolvedValue(raw)
    const connect = vi.spyOn(backendApi, 'connectHostWithSize').mockResolvedValue(session('renewed'))
    const open = vi.mocked(backendApi.openContainerShell).mockClear()
      .mockResolvedValue({ ...session('renewed').shells[0], shellId: 'renewed-container' })
    await state().restoreWorkspaceSnapshot()
    expect(connect).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    await state().reconnectSession(state().tabs[0].primarySessionId)
    expect(open).toHaveBeenCalledExactlyOnceWith('renewed', 'docker', '123456789abc', '/bin/sh', 80, 24)
    expect(state().tabs[0].root).toMatchObject({ shellId: 'renewed-container' })
    expect(state().activeShellBySession.renewed).toBe('renewed-container')
  })

  it('已关闭的容器恢复失败时释放临时会话，重试只进入原容器', async () => {
    const { containerTab, disconnect } = await withContainer()
    await state().closeTab(containerTab.tabId)
    vi.spyOn(backendApi, 'connectHost')
      .mockResolvedValueOnce(session('temporary'))
      .mockResolvedValueOnce(session('restored'))
    const open = vi.mocked(backendApi.openContainerShell).mockClear()
      .mockRejectedValueOnce(new Error('容器已停止'))
      .mockResolvedValueOnce({ ...session('restored').shells[0], shellId: 'restored-container' })
    await expect(state().reopenLastClosedTab()).rejects.toThrow('容器已停止')
    expect(disconnect).toHaveBeenCalledExactlyOnceWith('temporary')
    expect(state().closedTabsStack).toHaveLength(1)
    expect(state().tabs).toHaveLength(1)
    await state().reopenLastClosedTab()
    expect(open).toHaveBeenLastCalledWith('restored', 'docker', '123456789abc', '/bin/sh', 100, 30)
    expect(state().tabs[1].root).toMatchObject({ shellId: 'restored-container' })
    expect(state().activeShellBySession.restored).toBe('restored-container')
    expect(state().closedTabsStack).toHaveLength(0)
  })

  it('跳过损坏的容器记录，保留同一布局中的其余分屏，模板不回退到主机', async () => {
    const invalid = [null, {}, { runtimeName: 'unknown', containerId: 'demo', preferredShell: '' },
      { runtimeName: 'docker', containerId: '', preferredShell: '/bin/sh' },
      { runtimeName: 'docker', containerId: 'demo', preferredShell: 1 }]
      .map((container) => ({ ...leaf('bad'), container }))
    const layout = {
      type: 'split', direction: 'horizontal', children: [leaf('a'), ...invalid, leaf('b')]
    }
    vi.spyOn(bridge, 'loadSessionRestoreSnapshotBridge').mockResolvedValue(
      JSON.stringify({ version: 1, tabs: [{ layout }], activeTabIndex: 0 })
    )
    const connect = vi.spyOn(backendApi, 'connectHost').mockResolvedValue(session('bad'))
    await state().restoreWorkspaceSnapshot()
    expect(state().sessions.map((session) => session.hostId)).toEqual(['a', 'b'])
    expect(collectLeafPanes(state().tabs[0].root)).toHaveLength(2)
    useSessionsStore.setState({
      workspaceTemplates: [{
        id: 'tpl', name: '测试', hostIds: ['bad'], layoutJson: JSON.stringify(invalid[0]), createdAt: 1
      }]
    })
    await expect(state().openWorkspaceTemplate('tpl')).rejects.toThrow('容器定位信息无效')
    expect(connect).not.toHaveBeenCalled()
  })

  it('重连途中关闭容器标签，只回收迟到的子终端，留下主机', async () => {
    const { containerTab, close, disconnect } = await withContainer()
    const reconnect = reconnectHost()
    let finish!: (shell: SessionInfo['shells'][number]) => void
    vi.mocked(backendApi.openContainerShell).mockImplementationOnce(() =>
      new Promise((resolve) => { finish = resolve }))
    const first = state().reconnectSession('host')
    await Promise.resolve()
    const second = state().reconnectSession('host')
    await state().closeTab(containerTab.tabId)
    finish({ ...session('host').shells[0], shellId: 'late' })
    const [result] = await Promise.all([first, second])
    expect(reconnect).toHaveBeenCalledTimes(1)
    expect(disconnect).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledWith('host', 'late')
    expect(state().sessionById.host.shells.map((sh) => sh.shellId)).toEqual(['new-host'])
    expect(result.shells.map((sh) => sh.shellId)).toEqual(['new-host'])
    expect(state().activeShellBySession.host).toBe('new-host')
  })

  it('重连等待容器时新开分屏，保留新建的终端与焦点', async () => {
    const { mainTab } = await withContainer()
    state().switchToTab(mainTab.tabId)
    reconnectHost()
    let finish!: (shell: SessionInfo['shells'][number]) => void
    vi.mocked(backendApi.openContainerShell).mockImplementationOnce(() =>
      new Promise((resolve) => { finish = resolve }))
    vi.spyOn(backendApi, 'openShell').mockResolvedValue({ ...session('host').shells[0], shellId: 'split' })
    const pending = state().reconnectSession('host')
    await Promise.resolve()
    const paneId = await state().splitPane(mainTab.tabId, mainTab.focusedPaneId, 'horizontal')
    finish({ ...session('host').shells[0], shellId: 'renewed-container' })
    await pending
    expect(state().sessionById.host.shells.map((sh) => sh.shellId)).toContain('split')
    expect(state().focusedCommandPane()).toMatchObject({ paneId, shellId: 'split' })
    expect(state().activeShellBySession.host).toBe('split')
  })
})

describe('工作区焦点和关闭', () => {
  it.each([
    ['尚有未提交输入', '$ echo 草稿', 'echo 草稿', false],
    ['全屏', '', '', true],
    ['交互式子程序', 'mysql>', '', false]
  ] as const)('目标终端%s时不追加服务命令，也不改动文件栏', async (reason, text, input, alternate) => {
    await withContainer()
    const send = register('host-main')
    registerPrompt(text, input, alternate)
    await expect(state().openSessionAtPath('host', '/work', 'cd /work\n')).rejects.toThrow(reason)
    expect(send).not.toHaveBeenCalled()
    expect(state().targetDirBySession).toEqual({})
  })

  it('只是不认识提示符时正常发送，等待就绪时才出现输入则取消且不补发', async () => {
    await withContainer()
    const send = register('host-main')
    registerPrompt('自定义提示符 ⟫')
    await state().openSessionAtPath('host', '/work', 'first')
    expect(send).toHaveBeenCalledExactlyOnceWith('first')
    send.mockReturnValueOnce(false)
    const pending = state().openSessionAtPath('host', '/work', 'second')
    send.mockClear()
    registerPrompt('$ echo 草稿', 'echo 草稿')
    state().flushPendingShellCommands('host-main', send)
    await expect(pending).rejects.toThrow('未提交输入')
    registerPrompt('$')
    state().flushPendingShellCommands('host-main', send)
    expect(send).not.toHaveBeenCalled()
  })

  it('最后一个标签关闭请求未返回时，同主机服务新建会话，不复用正在关闭的终端', async () => {
    state().syncSessionSnapshot(session('host'))
    state().switchToSession('host')
    const old = register('host-main', 'host')
    const fresh = register('new-main', 'new')
    let finishClose!: () => void
    vi.spyOn(backendApi, 'closeSession').mockReturnValue(new Promise<void>((resolve) => { finishClose = resolve }))
    vi.spyOn(backendApi, 'connectHost').mockResolvedValue({ ...session('new'), hostId: 'host' })
    const closing = state().closeTab(state().activeTabId!)
    expect(state().tabs).toHaveLength(0)
    expect(state().sessionById.host.status).toBe('connected')
    const sid = await state().openSessionAtPath('host', '/work', 'service')
    finishClose()
    await closing
    expect(sid).toBe('new')
    expect(old).not.toHaveBeenCalled()
    expect(fresh).toHaveBeenCalledExactlyOnceWith('service')
    expect(state().activeSessionId).toBe('new')
  })

  it.each(['会话', '终端'])('关闭%s请求尚未返回时，晚到的就绪事件不得补发', async (kind) => {
    state().syncSessionSnapshot(session('host'))
    state().switchToSession('host')
    const pending = state().openSessionAtPath('host', '/work', 'service')
    let finishClose!: () => void
    const response = new Promise<void>((resolve) => { finishClose = resolve })
    vi.spyOn(backendApi, 'closeSession').mockReturnValue(response)
    vi.spyOn(backendApi, 'closeShell').mockReturnValue(response)
    const closing = kind === '会话' ? state().closeSession('host') : state().closeShell('host', 'host-main')
    const send = register('host-main')
    state().flushPendingShellCommands('host-main', send)
    finishClose()
    await closing
    await expect(pending).rejects.toThrow('命令未发送')
    expect(send).not.toHaveBeenCalled()
  })

  it('终端关闭失败后可以手动重试服务操作，不补发关闭前的旧命令', async () => {
    state().syncSessionSnapshot(session('host'))
    state().switchToSession('host')
    const pending = state().openSessionAtPath('host', '/work', 'old')
    vi.spyOn(backendApi, 'closeShell').mockRejectedValueOnce(new Error('未关闭'))
    await Promise.all([
      expect(state().closeShell('host', 'host-main')).rejects.toThrow('未关闭'),
      expect(pending).rejects.toThrow('命令未发送')
    ])
    const send = register('host-main')
    state().flushPendingShellCommands('host-main', send)
    await state().openSessionAtPath('host', '/work', 'new')
    expect(send).toHaveBeenCalledExactlyOnceWith('new')
  })

  it('切回主标签，服务命令只发往当前可见终端', async () => {
    const { mainTab } = await withContainer()
    const main = register('host-main')
    const hidden = register('container')
    state().switchToTab(mainTab.tabId)
    expect(state().activeShellBySession.host).toBe('host-main')
    await state().openSessionAtPath('host', '/work', 'sample')
    expect(main).toHaveBeenCalledExactlyOnceWith('sample')
    expect(hidden).not.toHaveBeenCalled()
  })

  it('主机服务命令不会因容器标签排在前面而误发', async () => {
    const { mainTab } = await withContainer()
    const main = register('host-main')
    const container = register('container')
    state().reorderTabs(1, 0)
    state().switchToTab(mainTab.tabId)
    await state().openSessionAtPath('host', '/work', 'service')
    expect(main).toHaveBeenCalledExactlyOnceWith('service')
    expect(container).not.toHaveBeenCalled()
  })

  it('只剩容器标签时明确拒绝主机命令', async () => {
    const { mainTab, containerTab } = await withContainer()
    const container = register('container')
    await state().closeTab(mainTab.tabId)
    state().renameTab(containerTab.tabId, 'demo')
    await expect(state().openSessionAtPath('host', '/work', 'service')).rejects.toThrow('命令未发送')
    expect(container).not.toHaveBeenCalled()
    expect(state().targetDirBySession).toEqual({})
  })

  it('同一主机有多个会话时优先当前会话，文件跳转返回原目标', async () => {
    const { mainTab } = await withContainer()
    state().syncSessionSnapshot({ ...session('another'), hostId: 'host' })
    state().switchToSession('another')
    const current = register('another-main')
    const earlier = register('host-main')
    await state().openSessionAtPath('host', '/work', 'service')
    expect(current).toHaveBeenCalledExactlyOnceWith('service')
    expect(earlier).not.toHaveBeenCalled()
    const target = state().openSessionAtPath('host', '/work')
    state().switchToTab(mainTab.tabId)
    expect(await target).toBe('another')
  })

  it('终端尚未就绪时切走再切回，不在以后补发旧服务命令', async () => {
    const { mainTab, containerTab } = await withContainer()
    state().switchToTab(mainTab.tabId)
    const pending = state().openSessionAtPath('host', '/work', 'service')
    state().switchToTab(containerTab.tabId)
    state().switchToTab(mainTab.tabId)
    await expect(pending).rejects.toThrow('命令未发送')
    expect(state().consumePendingShellCommand('host-main')).toBeNull()
  })

  it('终端就绪前不覆盖已有服务命令，也不覆盖工作目录恢复', async () => {
    const { mainTab } = await withContainer()
    state().switchToTab(mainTab.tabId)
    useSessionsStore.setState({ pendingCmdByShell: { 'host-main': "cd '/saved'\r" } })
    const pending = state().openSessionAtPath('host', '/first', 'first')
    await expect(state().openSessionAtPath('host', '/second', 'second')).rejects.toThrow('未发送')
    expect(state().targetDirBySession.host.path).toBe('/first')
    const send = register('host-main')
    state().flushPendingShellCommands('host-main', send)
    state().flushPendingShellCommands('host-main', send)
    expect(await pending).toBe('host')
    expect(send.mock.calls).toEqual([["cd '/saved'\r"], ['first']])
  })

  it('切换到隧道页后只恢复后台工作目录，不执行用户刚才的服务命令', async () => {
    await withContainer()
    useSessionsStore.setState({ pendingCmdByShell: { 'host-main': "cd '/saved'\r" } })
    const pending = state().openSessionAtPath('host', '/first', 'service')
    useUiStore.getState().setActiveView('tunnels')
    await expect(pending).rejects.toThrow('命令未发送')
    const send = register('host-main')
    state().flushPendingShellCommands('host-main', send)
    expect(send).toHaveBeenCalledExactlyOnceWith("cd '/saved'\r")
  })

  it('恢复目录回执不明时不继续发送服务命令，后续就绪也不重放', async () => {
    await withContainer()
    useSessionsStore.setState({ pendingCmdByShell: { 'host-main': "cd '/saved'\r" } })
    const pending = state().openSessionAtPath('host', '/first', 'service')
    const send = register('host-main')
    send.mockImplementationOnce(() => { throw new Error('目录切换结果未知') })
    state().flushPendingShellCommands('host-main', send)
    await expect(pending).rejects.toThrow('目录切换结果未知，服务命令未发送')
    expect(state().pendingCmdByShell).toEqual({})
    state().flushPendingShellCommands('host-main', send)
    expect(send).toHaveBeenCalledExactlyOnceWith("cd '/saved'\r")
  })

  it('启动命令明确未被接受时下次只恢复启动命令，不重放关联的服务命令', async () => {
    await withContainer()
    const startup = "cd '/saved'\r"
    useSessionsStore.setState({ pendingCmdByShell: { 'host-main': startup } })
    const pending = state().openSessionAtPath('host', '/work', 'service')
    const send = register('host-main')
    send.mockReturnValueOnce(false)
    state().flushPendingShellCommands('host-main', send)
    await expect(pending).rejects.toThrow('服务命令未发送')
    expect(state().pendingCmdByShell['host-main']).toBe(startup)
    state().flushPendingShellCommands('host-main', send)
    state().flushPendingShellCommands('host-main', send)
    expect(send.mock.calls).toEqual([[startup], [startup]])
    expect(state().pendingCmdByShell).toEqual({})
  })

  it.each(['明确拒收', '回执未知'])('单独打开本地终端时区分启动命令%s', async (result) => {
    vi.spyOn(bridge, 'openLocalTerminalBridge').mockResolvedValue({ ...session('local'), isLocal: true })
    await state().openLocalTerminal('demo', '', 100, 30, 'startup')
    const send = register('local-main', 'local')
    const flush = () => state().flushPendingShellCommands('local-main', send)
    if (result === '明确拒收') {
      send.mockReturnValueOnce(false)
      expect(flush).toThrow('启动命令未发送')
    } else {
      send.mockImplementationOnce(() => { throw new Error('回执未知') })
      expect(flush).toThrow('回执未知')
    }
    flush()
    flush()
    expect(send.mock.calls).toEqual(result === '明确拒收' ? [['startup\r'], ['startup\r']] : [['startup\r']])
    expect(state().pendingCmdByShell).toEqual({})
  })

  it('同一主机有普通分屏时保留焦点，不把服务命令发回主窗格', async () => {
    const { mainTab } = await withContainer()
    state().switchToTab(mainTab.tabId)
    vi.spyOn(backendApi, 'openShell').mockResolvedValue({
      ...session('host').shells[0], shellId: 'extra'
    })
    const pane = await state().splitPane(mainTab.tabId, mainTab.focusedPaneId, 'horizontal')
    const main = register('host-main')
    const extra = register('extra', 'host')
    await state().openSessionAtPath('host', '/work', 'service')
    expect(main).not.toHaveBeenCalled()
    expect(extra).toHaveBeenCalledExactlyOnceWith('service')
    expect(state().tabs[0].focusedPaneId).toBe(pane)
  })

  it('同一会话更换焦点窗格时作废原命令', async () => {
    const { mainTab } = await withContainer()
    const pane = await state().splitPane(mainTab.tabId, mainTab.focusedPaneId, 'horizontal', {
      sessionId: 'host', shellId: 'container'
    })
    const pending = state().openSessionAtPath('host', '/first', 'service')
    state().focusPane(mainTab.tabId, pane)
    await expect(pending).rejects.toThrow('命令未发送')
    const send = register('host-main')
    state().flushPendingShellCommands('host-main', send)
    expect(send).not.toHaveBeenCalled()
  })

  it.each(['断线', '未接受', '回执不明'])('终端%s后不在下次就绪时重放服务命令', async (reason) => {
    await withContainer()
    const pending = state().openSessionAtPath('host', '/first', 'service')
    const send = register('host-main')
    if (reason === '断线') state().cancelPendingServiceCommand('host-main')
    if (reason === '未接受') state().flushPendingShellCommands('host-main', () => false)
    if (reason === '回执不明') {
      state().flushPendingShellCommands('host-main', () => { throw new Error('回执不明') })
    }
    await expect(pending).rejects.toThrow(reason === '回执不明' ? '回执不明' : '命令未发送')
    state().flushPendingShellCommands('host-main', send)
    expect(send).not.toHaveBeenCalled()
  })

  it('通道就绪前等待 9999 毫秒仍可投递，已发送的命令没有超时和重放', async () => {
    vi.useFakeTimers()
    await withContainer()
    const pending = state().openSessionAtPath('host', '/first', 'service')
    vi.advanceTimersByTime(9999)
    const send = register('host-main')
    state().flushPendingShellCommands('host-main', send)
    await pending
    vi.advanceTimersByTime(10_000)
    state().flushPendingShellCommands('host-main', send)
    expect(send).toHaveBeenCalledExactlyOnceWith('service')
  })

  it('通道已开始接受指令后切换焦点，不会误报未发送', async () => {
    const { containerTab } = await withContainer()
    const pending = state().openSessionAtPath('host', '/first', 'service')
    state().flushPendingShellCommands('host-main', () => {
      state().switchToTab(containerTab.tabId)
      return true
    })
    await expect(pending).resolves.toBe('host')
    expect(state().activeTabId).toBe(containerTab.tabId)
  })

  it('未收到发送结果时保留原始错误，切换和重新就绪都不重放', async () => {
    const { containerTab } = await withContainer()
    const pending = state().openSessionAtPath('host', '/first', 'service')
    state().flushPendingShellCommands('host-main', () => {
      state().switchToTab(containerTab.tabId)
      throw new Error('发送结果未知')
    })
    await expect(pending).rejects.toThrow('发送结果未知')
    const send = register('host-main')
    state().flushPendingShellCommands('host-main', send)
    expect(send).not.toHaveBeenCalled()
  })

  it('通道 10 秒未挂载即取消未发送命令，之后可手动发起新操作', async () => {
    vi.useFakeTimers()
    await withContainer()
    const pending = state().openSessionAtPath('host', '/first', 'service')
    vi.advanceTimersByTime(10_000)
    await expect(pending).rejects.toThrow('终端未就绪，命令未发送')
    const send = register('host-main')
    state().flushPendingShellCommands('host-main', send)
    await state().openSessionAtPath('host', '/second', 'new')
    expect(send).toHaveBeenCalledExactlyOnceWith('new')
  })

  it('等待期间主机身份被替换，原命令不再发给同名终端', async () => {
    await withContainer()
    const pending = state().openSessionAtPath('host', '/first', 'service')
    state().syncSessionSnapshot({ ...state().sessionById.host, hostId: 'changed' })
    await expect(pending).rejects.toThrow('命令未发送')
    const send = register('host-main')
    state().flushPendingShellCommands('host-main', send)
    expect(send).not.toHaveBeenCalled()
  })

  it('注册表中同名终端属于不同会话时拒绝投递', async () => {
    await withContainer()
    const send = register('host-main', 'other')
    await expect(state().openSessionAtPath('host', '/work', 'service')).rejects.toThrow('命令未发送')
    expect(send).not.toHaveBeenCalled()
  })

  it('容器信息刷新并改名后仍不能作为主机终端', async () => {
    const { mainTab, containerTab } = await withContainer()
    const container = register('container')
    await state().closeTab(mainTab.tabId)
    state().renameTab(containerTab.tabId, 'demo')
    state().syncSessionSnapshot(structuredClone(state().sessionById.host))
    await expect(state().openSessionAtPath('host', '/work', 'service')).rejects.toThrow('命令未发送')
    expect(container).not.toHaveBeenCalled()
  })

  it('主机建连时切走再切回，取消当时的服务命令', async () => {
    const { mainTab } = await withContainer()
    const send = register('late-main')
    vi.spyOn(backendApi, 'connectHost').mockResolvedValue(session('late'))
    const pending = state().openSessionAtPath('late', '/work', 'service')
    const opening = state().activeTabId!
    state().switchToTab(mainTab.tabId)
    state().switchToTab(opening)
    await expect(pending).rejects.toThrow('命令未发送')
    expect(send).not.toHaveBeenCalled()
  })

  it('服务建连期间切到另一个标签，旧命令不发出也不排队', async () => {
    const { mainTab } = await withContainer()
    const hidden = register('late-main')
    vi.spyOn(backendApi, 'connectHost').mockResolvedValue(session('late'))
    const pending = state().openSessionAtPath('late', '/work', 'sample')
    state().switchToTab(mainTab.tabId)
    await expect(pending).rejects.toThrow('命令未发送')
    expect(hidden).not.toHaveBeenCalled()
    expect(state().activeTabId).toBe(mainTab.tabId)
    expect(state().pendingCmdByShell).toEqual({})
  })

  it.each(['切走', '关闭'])('服务文件跳转等待连接时%s，不继续在另一主机打开文件', async action => {
    const { mainTab } = await withContainer()
    vi.spyOn(backendApi, 'connectHost').mockResolvedValue(session('late'))
    const pending = state().openSessionAtPath('late', '/work')
    if (action === '切走') state().switchToTab(mainTab.tabId)
    else await state().closeTab(state().activeTabId!)
    await expect(pending).rejects.toThrow('未打开目录')
    expect(state().activeSessionId).toBe('host')
    expect(state().targetDirBySession).toEqual({})
  })

  it('切换到被其他窗格挡住的主机时退出原窗格最大化', async () => {
    state().syncSessionSnapshot(session('a'))
    state().switchToSession('a')
    const tab = state().tabs[0]
    vi.spyOn(backendApi, 'connectHost').mockResolvedValue(session('b'))
    const pane = await state().splitPane(tab.tabId, tab.focusedPaneId, 'horizontal', { hostId: 'b' })
    state().toggleMaximizePane(tab.tabId, pane)
    state().switchToSession('a')
    expect(state().tabs[0]).toMatchObject({ focusedPaneId: tab.focusedPaneId, maximizedPaneId: null })
    expect(state().activeSessionId).toBe('a')
  })

  it.each(['single', 'others', 'right'])('关闭标签只释放无引用的子终端 %s', async (action) => {
    const { mainTab, containerTab, close, disconnect } = await withContainer()
    if (action === 'single') await state().closeTab(containerTab.tabId)
    if (action === 'others') await state().closeOtherTabs(mainTab.tabId)
    if (action === 'right') await state().closeTabsToRight(mainTab.tabId)
    expect(close).toHaveBeenCalledExactlyOnceWith('host', 'container')
    expect(disconnect).not.toHaveBeenCalled()
    expect(state().activeTabId).toBe(mainTab.tabId)
    expect(state().activeShellBySession.host).toBe('host-main')
    expect(state().sessionById.host.shells.map(s => s.shellId)).toEqual(['host-main'])
  })

  it('保留其他窗格仍在引用的子终端', async () => {
    const { mainTab, containerTab, close } = await withContainer()
    await state().splitPane(mainTab.tabId, mainTab.focusedPaneId, 'horizontal', {
      sessionId: 'host', shellId: 'container'
    })
    await state().closeTab(containerTab.tabId)
    expect(close).not.toHaveBeenCalled()
    expect(state().activeShellBySession.host).toBe('container')
  })

  it('关闭独立会话的窗格只检查它的未保存文件，同名文件按会话区分', async () => {
    const { mainTab } = await withContainer()
    vi.spyOn(backendApi, 'connectHost').mockResolvedValue(session('other'))
    const pane = await state().splitPane(mainTab.tabId, mainTab.focusedPaneId, 'horizontal', { hostId: 'other' })
    const ui = useUiStore.getState()
    for (const id of ['host', 'other']) {
      ui.openFileEditor(id, '/demo.txt')
      ui.setEditorTabMeta(id, '/demo.txt', { dirty: true })
    }
    const affected = getSessionsClosedByPane(state().tabs, mainTab.tabId, pane)
    expect(affected).toEqual(['other'])
    expect(getDirtyEditorFiles(affected).map(item => item.sessionId)).toEqual(['other'])
    expect(getDirtyEditorFiles()).toHaveLength(2)
  })

  it('保留会话的分屏关闭不会清除该会话的未保存文件', async () => {
    const { mainTab } = await withContainer()
    const pane = await state().splitPane(mainTab.tabId, mainTab.focusedPaneId, 'horizontal', {
      sessionId: 'host', shellId: 'container'
    })
    const ui = useUiStore.getState()
    ui.openFileEditor('host', '/demo.txt')
    ui.setEditorTabMeta('host', '/demo.txt', { dirty: true })
    expect(getSessionsClosedByPane(state().tabs, mainTab.tabId, pane)).toEqual([])
    await state().closePane(mainTab.tabId, pane)
    expect(getDirtyEditorFiles().map(item => item.sessionId)).toEqual(['host'])
  })

  it('关闭子终端失败时传回原始错误，保留主标签和可用的恢复记录', async () => {
    const { mainTab, containerTab, close } = await withContainer()
    close.mockRejectedValueOnce(new Error('子终端未释放'))
    await expect(state().closeTab(containerTab.tabId)).rejects.toThrow('子终端未释放')
    expect(state().activeTabId).toBe(mainTab.tabId)
    expect(state().closedTabsStack).toHaveLength(1)
  })

  it('批量关闭时各会话都尝试断开，报告全部失败原因', async () => {
    const { mainTab, disconnect } = await withContainer()
    for (const id of ['a', 'b']) {
      state().syncSessionSnapshot(session(id))
      state().switchToSession(id)
    }
    disconnect.mockImplementation(async id => { throw new Error(id + ' 未断开') })
    await expect(state().closeOtherTabs(mainTab.tabId)).rejects.toThrow(/a 未断开.*b 未断开/s)
    expect(disconnect).toHaveBeenCalledTimes(2)
    expect(state().activeTabId).toBe(mainTab.tabId)
  })

  it('只剩容器标签时保留会话主终端，关闭最后一个标签再断开', async () => {
    const { mainTab, containerTab, close, disconnect } = await withContainer()
    await state().closeTab(mainTab.tabId)
    expect(close).not.toHaveBeenCalled()
    expect(disconnect).not.toHaveBeenCalled()
    expect(state().activeShellBySession.host).toBe('container')
    await state().closeTab(containerTab.tabId)
    expect(disconnect).toHaveBeenCalledExactlyOnceWith('host')
    expect(close).not.toHaveBeenCalled()
  })

  it('保留固定的活动标签，批量关闭也不清理其终端', async () => {
    const { mainTab, containerTab, close, disconnect } = await withContainer()
    state().togglePinTab(containerTab.tabId)
    state().syncSessionSnapshot(session('other'))
    state().switchToSession('other')
    state().switchToTab(containerTab.tabId)
    await state().closeTabsToRight(mainTab.tabId)
    expect(state().activeTabId).toBe(containerTab.tabId)
    expect(state().activeShellBySession.host).toBe('container')
    expect(close).not.toHaveBeenCalled()
    expect(disconnect).toHaveBeenCalledExactlyOnceWith('other')
  })

  it('等待分屏时关闭目标标签，释放晚到的子终端', async () => {
    const { mainTab, containerTab, close } = await withContainer()
    vi.spyOn(backendApi, 'openShell').mockResolvedValue({
      ...session('host').shells[0], shellId: 'extra'
    })
    const request = state().splitPane(containerTab.tabId, containerTab.focusedPaneId, 'horizontal')
    const closed = state().closeTab(containerTab.tabId)
    await expect(request).rejects.toThrow('目标窗格')
    await closed
    expect(close).toHaveBeenCalledWith('host', 'extra')
    expect(state().activeTabId).toBe(mainTab.tabId)
    expect(state().activeShellBySession.host).toBe('host-main')
    expect(state().sessionById.host.shells.map(sh => sh.shellId)).toEqual(['host-main'])
  })

  it('晚到的独立分屏关闭自身，不改动用户已选的标签', async () => {
    const { mainTab, containerTab, disconnect } = await withContainer()
    vi.spyOn(backendApi, 'connectHost').mockResolvedValue(session('late'))
    const request = state().splitPane(containerTab.tabId, containerTab.focusedPaneId, 'horizontal', { hostId: 'late' })
    const closed = state().closeTab(containerTab.tabId)
    await expect(request).rejects.toThrow('目标窗格')
    await closed
    expect(disconnect).toHaveBeenCalledExactlyOnceWith('late')
    expect(state().activeTabId).toBe(mainTab.tabId)
    expect(state().sessions.map(item => item.sessionId)).toEqual(['host'])
  })

  it('同一个分屏的关闭事件重复到达，不会误关剩余窗格', async () => {
    const { mainTab, disconnect } = await withContainer()
    const pane = await state().splitPane(mainTab.tabId, mainTab.focusedPaneId, 'horizontal', {
      sessionId: 'host', shellId: 'container'
    })
    await state().closePane(mainTab.tabId, pane)
    await state().closePane(mainTab.tabId, pane)
    expect(state().tabs[0]).toEqual(mainTab)
    expect(disconnect).not.toHaveBeenCalled()
  })

  it('分屏拆出新标签后，切回、聚焦和拖动都更新当前终端', async () => {
    const { mainTab, containerTab } = await withContainer()
    state().switchToTab(mainTab.tabId)
    const pane = await state().splitPane(mainTab.tabId, mainTab.focusedPaneId, 'horizontal', {
      sessionId: 'host', shellId: 'container'
    })
    expect(state().activeShellBySession.host).toBe('container')
    state().focusPane(mainTab.tabId, mainTab.focusedPaneId)
    state().movePaneInTab(mainTab.tabId, pane, mainTab.focusedPaneId, 'left')
    expect(state().activeShellBySession.host).toBe('container')
    const tabId = state().detachPaneToTab(mainTab.tabId, mainTab.focusedPaneId)
    expect(state().activeTabId).toBe(tabId)
    expect(state().activeShellBySession.host).toBe('host-main')
    state().focusPane(containerTab.tabId, containerTab.focusedPaneId)
    expect(state().activeShellBySession.host).toBe('host-main')
  })
})

function leaf(hostId: string): SerializedLayoutNode {
  return { type: 'leaf', hostId, hostName: hostId }
}

function closed(layout: SerializedLayoutNode, id = 'closed'): ClosedTabSnapshot {
  return { id, layout, closedAt: 1 }
}

describe('恢复工作区', () => {
  it('菜单显示的快捷键和全局匹配规则一致', () => {
    const key = { key: 'T', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false }
    expect(formatShortcutDisplay(REOPEN_CLOSED_TAB_SHORTCUT, 'windows')).toBe('Ctrl+Shift+T')
    expect(matchShortcut(key, REOPEN_CLOSED_TAB_SHORTCUT, 'windows')).toBe(true)
    expect(formatShortcutDisplay(REOPEN_CLOSED_TAB_SHORTCUT, 'macos')).toBe('⇧⌘T')
    expect(matchShortcut({ ...key, ctrlKey: false, metaKey: true }, REOPEN_CLOSED_TAB_SHORTCUT, 'macos')).toBe(true)
    expect(matchShortcut(key, REOPEN_CLOSED_TAB_SHORTCUT, 'macos')).toBe(false)
  })

  it('恢复失败留在原页面并提示原始错误，重试成功才切换视图', async () => {
    useUiStore.getState().setActiveView('tunnels')
    const error = vi.spyOn(toast, 'error').mockReturnValue(1)
    const connect = vi.spyOn(backendApi, 'connectHost')
      .mockRejectedValueOnce(new Error('连接已中断'))
      .mockResolvedValue(session('a'))
    await reopenClosedTab()
    expect(connect).not.toHaveBeenCalled()
    const original = closed(leaf('a'))
    useSessionsStore.setState({ closedTabsStack: [original] })
    const attempt = reopenClosedTab()
    expect(useUiStore.getState().activeView).toBe('tunnels')
    await attempt
    expect(useUiStore.getState().activeView).toBe('tunnels')
    expect(error).toHaveBeenCalledExactlyOnceWith('连接已中断', { id: original.id })
    expect(state().closedTabsStack).toEqual([original])
    await reopenClosedTab()
    expect(useUiStore.getState().activeView).toBe('session')
    expect(state().tabs).toHaveLength(1)
    expect(state().closedTabsStack).toEqual([])
  })

  it('部分成功时提示重试，后续恢复只连接失败的窗格', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', { setTimeout })
    const warning = vi.spyOn(toast, 'warning').mockReturnValue(1)
    const layout: SerializedLayoutNode = {
      type: 'split', direction: 'horizontal', children: [leaf('a'), leaf('b')]
    }
    useSessionsStore.setState({ closedTabsStack: [closed(layout)] })
    useHostsStore.setState({ prefs: { ...useHostsStore.getState().prefs, language: 'zh-CN' } })
    const connect = vi.spyOn(backendApi, 'connectHost')
      .mockRejectedValueOnce(new Error('离线'))
      .mockImplementation(async id => session(id))
    const attempt = reopenClosedTab()
    await vi.runAllTimersAsync()
    await attempt
    expect(warning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('再次恢复可重试'), { id: 'closed' })
    await reopenClosedTab()
    expect(warning).toHaveBeenCalledTimes(1)
    expect(connect.mock.calls.map(call => call[0])).toEqual(['a', 'b', 'a'])
  })

  it('部分失败不会挤占其他分屏，重试只恢复失败项', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', { setTimeout })
    const layout: SerializedLayoutNode = {
      type: 'split', direction: 'horizontal', children: [
        leaf('a'), { type: 'split', direction: 'vertical', sizes: [30, 70], children: [leaf('b'), leaf('c')] }
      ]
    }
    useSessionsStore.setState({ closedTabsStack: [closed(layout)] })
    const connect = vi.spyOn(backendApi, 'connectHost')
      .mockRejectedValueOnce(new Error('离线'))
      .mockImplementation(async id => session(id))
    const result = state().reopenLastClosedTab()
    await vi.runAllTimersAsync()
    expect(await result).toBe(true)
    const root = state().tabs[0].root
    expect(root).toMatchObject({ direction: 'vertical', sizes: [30, 70] })
    expect(collectLeafPanes(root).map(item => item.sessionId)).toEqual(['b', 'c'])
    expect(await state().reopenLastClosedTab()).toBe(true)
    expect(connect.mock.calls.map(call => call[0])).toEqual(['a', 'b', 'c', 'a'])
    expect(state().closedTabsStack).toEqual([])
  })

  it('全部失败时保留原记录与真实错误', async () => {
    const original = closed(leaf('a'))
    useSessionsStore.setState({ closedTabsStack: [original] })
    vi.spyOn(backendApi, 'connectHost').mockRejectedValue(new Error('离线'))
    await expect(state().reopenLastClosedTab()).rejects.toThrow('离线')
    expect(state().closedTabsStack).toEqual([original])
    expect(state().tabs).toEqual([])
  })

  it('并发触发恢复不会重复建连或额外弹出下一条记录', async () => {
    const next = closed(leaf('b'), 'next')
    useSessionsStore.setState({ closedTabsStack: [closed(leaf('a')), next] })
    const connect = vi.spyOn(backendApi, 'connectHost').mockResolvedValue(session('a'))
    await Promise.all([state().reopenLastClosedTab(), state().reopenLastClosedTab()])
    expect(connect).toHaveBeenCalledTimes(1)
    expect(state().closedTabsStack).toEqual([next])
  })

  it('重启时跳过已删除主机，保留原来选中的标签', async () => {
    useHostsStore.setState({
      hosts: ['b', 'c'].map(id => ({
        id, name: id, groupId: '', host: id, port: 22, username: 'user',
        authMethod: 'password' as const, note: '', favorite: false, osHint: '',
        openFilesByDefault: true, openMonitorByDefault: false, followCwd: false,
        monitorIntervalMs: 1000, jumpEnabled: false, proxyType: 'none' as const,
        hasPassword: false, hasPrivateKey: false, useCount: 0, lastConnectedAt: 0,
        createdAt: 0, updatedAt: 0
      }))
    })
    const tabs = [{ layout: leaf('a') }, { layout: leaf('b') }, { layout: leaf('c') }]
    vi.spyOn(bridge, 'loadSessionRestoreSnapshotBridge').mockResolvedValue(
      JSON.stringify({ version: 1, tabs, activeTabIndex: 1 })
    )
    await state().restoreWorkspaceSnapshot()
    expect(state().sessionById[state().activeSessionId!].hostId).toBe('b')
  })

  it('同时读取两次启动快照只挂载一次', async () => {
    vi.spyOn(bridge, 'loadSessionRestoreSnapshotBridge').mockResolvedValue(
      JSON.stringify({ version: 1, tabs: [{ layout: leaf('a') }], activeTabIndex: 0 })
    )
    await Promise.all([state().restoreWorkspaceSnapshot(), state().restoreWorkspaceSnapshot()])
    expect(state().tabs).toHaveLength(1)
  })

  it('打开模板不会移除恢复记录或重复建连', async () => {
    const original = closed(leaf('a'))
    useSessionsStore.setState({
      closedTabsStack: [original],
      workspaceTemplates: [{
        id: 'tpl', name: '演示', hostIds: ['b'], layoutJson: JSON.stringify(leaf('b')), createdAt: 1
      }]
    })
    const connect = vi.spyOn(backendApi, 'connectHost').mockResolvedValue(session('b'))
    await Promise.all([state().openWorkspaceTemplate('tpl'), state().openWorkspaceTemplate('tpl')])
    expect(connect).toHaveBeenCalledExactlyOnceWith('b')
    expect(state().closedTabsStack).toEqual([original])
  })
})
