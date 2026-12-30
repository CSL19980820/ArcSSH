import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerTerminal, unregisterTerminal } from '@/lib/terminalRegistry'
import { backendApi } from '@/api/backend'
import {
  broadcastTarget,
  clearBroadcastProdConfirmations,
  collectLeafPanes,
  markBroadcastProdPanesConfirmed,
  uniqueBroadcastTargets,
  useSessionsStore
} from '@/stores/sessionsStore'
import { useHostsStore } from '@/stores/hostsStore'
import type { HostSummary, SessionInfo } from '@/types/arcssh'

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

function register(id: string, owner = id) {
  const sendInput = vi.fn(() => true)
  const noop = () => {}
  cleanup.push(registerTerminal(id + '-main', {
    sessionId: owner, sendInput, fit: noop, focus: noop, clear: noop, openSearch: noop,
    zoomIn: noop, zoomOut: noop, resetZoom: noop, getCwd: () => null
  }))
  return sendInput
}

function setup() {
  for (const id of ['a', 'b', 'c']) {
    state().syncSessionSnapshot(session(id))
    state().switchToSession(id)
  }
  state().setBroadcastEnabled(true)
  state().setBroadcastMode('custom')
  const panes = state().tabs.map((t) => t.focusedPaneId)
  state().setBroadcastTargets(panes)
  return { panes, a: register('a'), b: register('b'), c: register('c') }
}

function scope() {
  const { tabs, activeTabId, sessionById, broadcast } = state()
  const targets = tabs.flatMap((tab) => collectLeafPanes(tab.root)
    .filter((leaf) => broadcast.mode === 'custom'
      ? broadcast.targetPaneIds.includes(leaf.paneId)
      : tab.tabId === activeTabId)
    .map((leaf) => {
      const session = sessionById[leaf.sessionId]
      const production = useHostsStore.getState().hosts.some((host) => host.id === session.hostId && host.isProduction)
      return broadcastTarget(leaf, session, production)
    }))
  return { tabId: activeTabId!, broadcast, targets: uniqueBroadcastTargets(targets) }
}

afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose()
  clearBroadcastProdConfirmations()
  vi.restoreAllMocks()
  useSessionsStore.setState(useSessionsStore.getInitialState(), true)
  useHostsStore.setState(useHostsStore.getInitialState(), true)
})

describe('广播目标与送达状态', () => {
  it('未选中的来源不向自定义组转发实时按键', () => {
    const { panes, a, b } = setup()
    state().setBroadcastTargets(panes.slice(0, 2))
    expect(state().sendBroadcastInput('样例', 'c-main')).toBe(0)
    expect(a).not.toHaveBeenCalled()
    expect(b).not.toHaveBeenCalled()
  })

  it('输入来源已卸载时，晚到的按键不会继续转发', () => {
    const { a, b } = setup()
    unregisterTerminal('c-main')
    expect(state().sendBroadcastInput('样例', 'c-main')).toBe(0)
    expect(a).not.toHaveBeenCalled()
    expect(b).not.toHaveBeenCalled()
  })

  it('旧句柄仍注册时也不向已断开的会话或不属于该会话的终端转发', () => {
    const { a } = setup()
    state().syncSessionSnapshot({ ...session('a'), status: 'disconnected' })
    const wrong = register('b', 'another')
    expect(state().sendBroadcastInput('样例', 'c-main')).toBe(0)
    expect(a).not.toHaveBeenCalled()
    expect(wrong).not.toHaveBeenCalled()
  })

  it('部分失败时重试只发给明确未接收的终端', () => {
    const { a, b, c } = setup()
    state().setBroadcastInputMode('line')
    b.mockReturnValueOnce(false)
    const first = state().sendBroadcastLine('样例', scope())!
    expect([...first.values()]).toEqual(['sent', 'unavailable', 'sent'])
    const second = state().sendBroadcastLine('样例', scope(), first)!
    expect([...second.values()]).toEqual(['sent', 'sent', 'sent'])
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(2)
    expect(c).toHaveBeenCalledTimes(1)
  })

  it('布局变化后相同终端重新注册，已发记录仍然匹配且只重试未发目标', () => {
    const { a, b, c } = setup()
    state().setBroadcastInputMode('line')
    const initial = scope()
    b.mockReturnValueOnce(false)
    const report = state().sendBroadcastLine('样例', initial)!
    const fresh = [register('a'), register('b'), register('c')]
    const next = scope()
    expect(next.broadcast.generation).toBe(initial.broadcast.generation)
    expect([...state().sendBroadcastLine('样例', next, report)!.values()]).toEqual(['sent', 'sent', 'sent'])
    expect([a, b, c].map(send => send.mock.calls.length)).toEqual([1, 1, 1])
    expect(fresh.map(send => send.mock.calls.length)).toEqual([0, 1, 0])
  })

  it('单个终端抛错不妨碍后续终端处理本次输入', () => {
    const { a, c } = setup()
    state().setBroadcastInputMode('line')
    a.mockImplementationOnce(() => { throw new Error('发送结果未知') })
    const first = state().sendBroadcastLine('样例', scope())!
    expect([...first.values()]).toEqual(['unknown', 'sent', 'sent'])
    state().sendBroadcastLine('样例', scope(), first)
    expect(a).toHaveBeenCalledTimes(1)
    state().sendBroadcastLine('样例', scope(), first, true)
    expect(a).toHaveBeenCalledTimes(2)
    expect(c).toHaveBeenCalledTimes(1)
  })

  it('确认期间关闭广播再开启、切换目标或者换绑终端，原确认都不再生效', () => {
    const { a, panes } = setup()
    state().setBroadcastInputMode('line')
    const first = scope()
    state().setBroadcastEnabled(false)
    state().setBroadcastEnabled(true)
    expect(state().broadcast.generation).not.toBe(first.broadcast.generation)
    expect(state().sendBroadcastLine('样例', first)).toBeNull()
    const second = scope()
    state().toggleBroadcastTarget(panes[1])
    expect(state().sendBroadcastLine('样例', second)).toBeNull()
    const third = scope()
    state().replacePaneSession(state().tabs[0].tabId, panes[0], 'b', 'b-main')
    expect(state().sendBroadcastLine('样例', third)).toBeNull()
    expect(a).not.toHaveBeenCalled()
  })

  it('重试时原窗格已换终端，核对新目标前不投递，核对后也不重复发给其他成功者', () => {
    const { a, b, c, panes } = setup()
    state().setBroadcastInputMode('line')
    b.mockReturnValueOnce(false)
    const result = state().sendBroadcastLine('样例', scope())!
    const replacement = register('new')
    state().syncSessionSnapshot(session('new'))
    state().replacePaneSession(state().tabs[1].tabId, panes[1], 'new', 'new-main')
    state().sendBroadcastLine('样例', scope(), result)
    expect(replacement).not.toHaveBeenCalled()
    state().sendBroadcastLine('样例', scope(), result, true)
    expect(replacement).toHaveBeenCalledTimes(1)
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(1)
    expect(c).toHaveBeenCalledTimes(1)
  })

  it('关闭全部标签会结束广播，再次打开不带入原输入或旧目标', async () => {
    const { a, b, c } = setup()
    state().setBroadcastInputMode('line')
    const original = scope()
    vi.spyOn(backendApi, 'closeSession').mockResolvedValue()
    for (const tab of state().tabs) await state().closeTab(tab.tabId)
    expect(state().broadcast).toMatchObject({ enabled: false, targetPaneIds: [], inputMode: 'line' })
    state().syncSessionSnapshot(session('new'))
    state().switchToSession('new')
    const fresh = register('new')
    state().toggleBroadcast()
    expect(state().broadcast.generation).not.toBe(original.broadcast.generation)
    expect(state().sendBroadcastLine('样例', original)).toBeNull()
    expect(fresh).not.toHaveBeenCalled()
    expect([a, b, c].every((send) => !send.mock.calls.length)).toBe(true)
  })

  it('晚到的后台标签输入不在当前组内继续转发', () => {
    const { a, b, c } = setup()
    state().switchToTab(state().tabs[0].tabId)
    expect(state().sendBroadcastInput('样例', 'c-main')).toBe(0)
    expect([a, b, c].every((send) => !send.mock.calls.length)).toBe(true)
  })

  it('仅广播当前标签，多个窗格共享一个终端时只发一次', async () => {
    const { a, b, c } = setup()
    state().setBroadcastMode('tab')
    state().setBroadcastInputMode('line')
    const tab = state().tabs[2]
    await state().splitPane(tab.tabId, tab.focusedPaneId, 'horizontal', { sessionId: 'c', shellId: 'c-main' })
    expect(scope().targets).toHaveLength(1)
    expect(state().sendBroadcastLine('样例', scope())?.size).toBe(1)
    expect(a).not.toHaveBeenCalled()
    expect(b).not.toHaveBeenCalled()
    expect(c).toHaveBeenCalledTimes(1)
  })

  it('确认生产窗格前不转发，原窗格换绑后必须重新核对目标', () => {
    const { a, b, panes } = setup()
    useHostsStore.setState({ hosts: [
      { id: 'a', isProduction: true }, { id: 'new', isProduction: true }
    ] as HostSummary[] })
    const target = scope().targets[0]
    expect(state().sendBroadcastInput('样例', 'c-main')).toBe(0)
    markBroadcastProdPanesConfirmed([target])
    expect(state().sendBroadcastInput('样例', 'c-main')).toBe(2)
    const fresh = register('new')
    state().syncSessionSnapshot(session('new'))
    state().replacePaneSession(state().tabs[0].tabId, panes[0], 'new', 'new-main')
    markBroadcastProdPanesConfirmed([target])
    expect(state().sendBroadcastInput('样例', 'c-main')).toBe(0)
    expect(fresh).not.toHaveBeenCalled()
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(1)
  })

  it('关闭请求仍在途中，留存句柄也不再接收广播', async () => {
    const { a, b } = setup()
    vi.spyOn(backendApi, 'closeSession').mockResolvedValue()
    const close = state().closeSession('a')
    expect(state().sendBroadcastInput('样例', 'c-main')).toBe(1)
    await close
    expect(a).not.toHaveBeenCalled()
    expect(b).toHaveBeenCalledTimes(1)
  })
})
