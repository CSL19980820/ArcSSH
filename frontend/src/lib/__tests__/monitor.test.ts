import { afterEach, describe, expect, it, vi } from 'vitest'
import { TELEMETRY_HISTORY_LIMIT, useTelemetryStore } from '@/stores/telemetryStore'
import { createMonitorControl, createMonitorList } from '@/lib/monitorControl'
import { buildMonitorCharts, nearestTick, tickLabel } from '@/lib/monitorChart'
import type { MonitorSnapshot } from '@/types/arcssh'

const state = useTelemetryStore.getState

function sample(sessionId: string, timestamp: number, cpuTotalPercent = 25): MonitorSnapshot {
  return {
    sessionId, timestamp, cpuTotalPercent, cpuCores: [cpuTotalPercent], ip: '127.0.0.1',
    osName: 'Linux', osVersion: '', timezone: '', uptimeSeconds: 180, load1: 0, load5: 0, load15: 0,
    memTotalBytes: 1000, memUsedBytes: 500, memCachedBytes: 100, memFreeBytes: 400,
    swapTotalBytes: 0, swapUsedBytes: 0, netRxBytesPerSec: 20, netTxBytesPerSec: 10,
    netRxTotalBytes: 120, netTxTotalBytes: 100, diskTotalBytes: 0, diskUsedBytes: 0, disks: []
  }
}

afterEach(() => {
  useTelemetryStore.setState(useTelemetryStore.getInitialState(), true)
  vi.useRealTimers()
})

function monitorHarness() {
  const calls: string[] = []
  const api = {
    setMonitorMode: vi.fn(async (key: string, interval: number, full: boolean) => {
      calls.push('poll ' + key + ' ' + interval + ' ' + full)
    }),
    stopMonitor: vi.fn(async (key: string) => { calls.push('stop ' + key) }),
    startStreamMonitor: vi.fn(async (key: string) => { calls.push('stream ' + key) }),
    stopStreamMonitor: vi.fn(async (key: string) => { calls.push('stop stream ' + key) }),
    startWslStreamMonitor: vi.fn(async (distro = '') => { calls.push('wsl ' + distro); return 'wsl:' + distro }),
    stopWslStreamMonitor: vi.fn(async (key: string) => { calls.push('stop ' + key) })
  }
  return { calls, api, control: createMonitorControl(api) }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const full = { interval: 2000, details: true }

describe('监控调度', () => {
  it('隐藏时停流失败不会重新接受后台采样，切换缓冲结束后能收回资源', async () => {
    vi.useFakeTimers()
    const { api, control } = monitorHarness()
    const leave = control.watch('a', full)
    await control.stream('a', true)
    api.stopStreamMonitor.mockRejectedValueOnce(new Error('busy'))
    leave()
    await vi.advanceTimersByTimeAsync(100)
    expect(control.accepts('a')).toBe(false)
    await vi.advanceTimersByTimeAsync(400)
    expect(api.stopStreamMonitor).toHaveBeenCalledTimes(2)
    expect(control.status('a')).toEqual({ streaming: false, switching: false, error: '' })
  })

  it('普通轮询首次启动失败可以按原频率重试，收起面板保持轻量采样', async () => {
    const { api, control, calls } = monitorHarness()
    api.setMonitorMode.mockRejectedValueOnce(new Error('not connected'))
    control.watch('a', full)
    await control.stream('a', false)
    expect(control.status('a').error).toBe('not connected')
    await control.retry('a')
    expect(calls).toEqual(['poll a 2000 true'])
    control.watch('a', { interval: 2000, details: false })
    await control.stream('a', false)
    expect(calls.at(-1)).toBe('poll a 2000 false')
    expect(control.status('a').error).toBe('')
  })

  it('会话关闭后也回收晚到的启动回执，关闭期间不接收任何采样', async () => {
    const { api, calls, control } = monitorHarness()
    const start = deferred<void>()
    api.startStreamMonitor.mockReturnValueOnce(start.promise)
    control.watch('a', full)
    const work = control.stream('a', true)
    await Promise.resolve()
    control.forget('a')
    expect(control.accepts('a')).toBe(false)
    start.resolve()
    await work
    expect(calls).toEqual(['stop stream a'])
    expect(control.status('a').streaming).toBe(false)
  })

  it('手动暂停停掉流但不恢复普通采集，继续后按用户选择恢复轻量模式', async () => {
    const { calls, control } = monitorHarness()
    control.watch('a', full)
    await control.stream('a', true)
    control.watch('a')
    await control.stream('a', false)
    expect(calls).toEqual(['stream a', 'stop stream a'])
    expect(control.accepts('a')).toBe(false)
    control.watch('a', { interval: 5000, details: false })
    await control.stream('a', false)
    expect(calls.at(-1)).toBe('poll a 5000 false')
    expect(control.pollInterval('a')).toBe(5000)
  })

  it('切换流时先停止轮询，退出只停一次并恢复用户的普通采样频率', async () => {
    const { calls, control } = monitorHarness()
    control.watch('a', full)
    await control.stream('a', false)
    await control.stream('a', true)
    expect(control.status('a').streaming).toBe(true)
    await control.stream('a', false)
    expect(calls).toEqual(['poll a 2000 true', 'stop a', 'stream a', 'stop stream a', 'poll a 2000 true'])
  })

  it('切回同一会话复用轮询，隐藏不再接收进度，持续隐藏才停采', async () => {
    vi.useFakeTimers()
    const { calls, control } = monitorHarness()
    const release = control.watch('a', full)
    await vi.advanceTimersByTimeAsync(1)
    release()
    expect(control.accepts('a')).toBe(false)
    await vi.advanceTimersByTimeAsync(250)
    const next = control.watch('a', full)
    await vi.advanceTimersByTimeAsync(500)
    expect(calls).toEqual(['poll a 2000 true'])
    next()
    await vi.advanceTimersByTimeAsync(500)
    expect(calls).toEqual(['poll a 2000 true', 'stop a'])
  })

  it('启动流途中隐藏面板，不遗漏停流，不短暂恢复后台轮询，不阻塞另一会话', async () => {
    vi.useFakeTimers()
    const { calls, api, control } = monitorHarness()
    const start = deferred<void>()
    api.startStreamMonitor.mockReturnValueOnce(start.promise)
    const release = control.watch('a', full)
    await vi.advanceTimersByTimeAsync(1)
    const pending = control.stream('a', true)
    await vi.advanceTimersByTimeAsync(1)
    release()
    control.watch('b', { ...full, details: false })
    await vi.advanceTimersByTimeAsync(501)
    expect(calls).toEqual(['poll a 2000 true', 'stop a', 'poll b 2000 false'])
    start.resolve()
    await pending
    expect(calls.at(-1)).toBe('stop stream a')
    expect(control.status('a').streaming).toBe(false)
    expect(control.accepts('a')).toBe(false)
    expect(control.accepts('b')).toBe(true)
  })

  it('流异常早于启动回执时恢复轮询，错误可见，重试不被迟到的回执覆盖', async () => {
    const { calls, api, control } = monitorHarness()
    control.watch('a', full)
    await control.stream('a', false)
    api.startStreamMonitor.mockImplementationOnce(async key => { control.failed(key, 'stream unavailable') })
    await control.stream('a', true)
    expect(control.status('a')).toEqual({ streaming: false, switching: false, error: 'stream unavailable' })
    expect(calls).toEqual(['poll a 2000 true', 'stop a', 'poll a 2000 true'])
    await control.retry('a')
    expect(control.status('a')).toEqual({ streaming: true, switching: false, error: '' })
    expect(calls.slice(-2)).toEqual(['stop a', 'stream a'])
  })

  it('停流失败不叠加第二套采样，允许手动重试', async () => {
    const { calls, api, control } = monitorHarness()
    control.watch('a', full)
    await control.stream('a', true)
    api.stopStreamMonitor.mockRejectedValueOnce(new Error('stop failed'))
    await control.stream('a', false)
    expect(control.status('a')).toMatchObject({ streaming: true, error: 'stop failed' })
    expect(calls).toEqual(['stream a'])
    await control.retry('a')
    expect(calls).toEqual(['stream a', 'stop stream a', 'poll a 2000 true'])
  })

  it('本地发行版迟到的启动回执只停止自己的流，不触发普通主机采集', async () => {
    const { calls, api, control } = monitorHarness()
    const start = deferred<string>()
    api.startWslStreamMonitor.mockReturnValueOnce(start.promise)
    const pending = control.stream('wsl:Demo', true)
    await Promise.resolve()
    void control.stream('wsl:Demo', false)
    await control.stream('wsl:Second', true)
    start.resolve('wsl:Demo')
    await pending
    expect(calls).toEqual(['wsl Second', 'stop wsl:Demo'])
    expect(control.accepts('wsl:Demo')).toBe(false)
    expect(control.accepts('wsl:Second')).toBe(true)
  })
})

describe('实时监控数据', () => {
  it('流式样本缺少分区和核心信息时，不继承旧明细且可安全显示', () => {
    state().applyMonitorSnapshot(sample('a', 1))
    const stream = { ...sample('a', 2), cpuCores: null, disks: null } as unknown as MonitorSnapshot
    state().applyMonitorSnapshot(stream, true)
    expect(state().monitorsBySession.a).toMatchObject({ streamed: true, cpuCores: [], disks: [] })
    state().applyMonitorSnapshot(sample('a', 3))
    expect(state().monitorsBySession.a.streamed).toBeFalsy()
  })

  it('迟到的手动刷新不倒退采样时间或追加旧图表点', () => {
    state().applyMonitorSnapshot(sample('a', 3, 36))
    const latest = state()
    state().setMonitorSnapshot('a', sample('a', 2, 10))
    expect(state()).toBe(latest)
    expect(state().historyBySession.a.cpu).toEqual([36])
  })

  it('真实零值、单向计数回退和缺测分别保留，同一时刻补齐数据可恢复', () => {
    const missing = {
      ...sample('a', 1000, 0), cpuUnavailable: true, netRxUnavailable: true,
      netTxBytesPerSec: 0, netRxBytesPerSec: 0, memTotalBytes: 0
    }
    state().applyMonitorSnapshot(missing)
    expect(state().historyBySession.a).toMatchObject({
      cpu: [null], mem: [null], netTx: [0], netRx: [null]
    })
    state().applyMonitorSnapshot({ ...missing, cpuUnavailable: false, netRxUnavailable: false })
    expect(state().historyBySession.a).toMatchObject({ cpu: [0], netRx: [0], netTx: [0] })
    state().applyMonitorSnapshot({ ...sample('a', 2000, Number.NaN), netTxBytesPerSec: -1 })
    expect(state().historyBySession.a).toMatchObject({ cpu: [0, null], netTx: [0, null], netRx: [0, 20] })
  })

  it('响应会话与请求不一致时不覆盖任一会话，缺少编号仍归属发起会话', () => {
    state().applyMonitorSnapshot(sample('b', 1))
    state().setMonitorSnapshot('a', sample('b', 2, 90))
    expect(state().monitorsBySession.b.timestamp).toBe(1)
    expect(state().monitorsBySession.a).toBeUndefined()
    state().setMonitorSnapshot('a', sample('', 4))
    expect(state().monitorsBySession.a.sessionId).toBe('a')
  })

  it('同帧补齐明细时沿用趋势，数值修正只更新最后一个点', () => {
    const first = sample('a', 10)
    state().applyMonitorSnapshot(first)
    const history = state().historyBySession.a
    state().applyMonitorSnapshot({ ...first, cpuCores: [20, 30] })
    expect(state().monitorsBySession.a.cpuCores).toEqual([20, 30])
    expect(state().historyBySession.a).toBe(history)
    state().applyMonitorSnapshot(sample('a', 10, 42))
    expect(state().historyBySession.a.cpu).toEqual([42])
  })
})

describe('监控图表', () => {
  const charts = () => buildMonitorCharts(state().historyBySession.a, 240, 52, 46)

  it('首帧只画一个点，真实零与小流量峰值不被纵轴刻度抬高', () => {
    const idle = { ...sample('a', 1000, 0), netTxBytesPerSec: 0, netRxBytesPerSec: 0 }
    state().applyMonitorSnapshot(idle)
    const { netPeak, cpu } = charts()
    expect(netPeak).toBe(0)
    expect(cpu.singles).toHaveLength(1)
    expect(cpu.line).toBe('')
    expect(cpu.area).toBe('')
    state().applyMonitorSnapshot({ ...idle, timestamp: 2000, netRxBytesPerSec: 120 })
    expect(charts().netPeak).toBe(120)
    state().applyMonitorSnapshot({ ...idle, timestamp: 2000, netRxUnavailable: true })
    expect(charts().netPeak).toBe(0)
    state().applyMonitorSnapshot({ ...idle, sessionId: 'b', netTxUnavailable: true, netRxUnavailable: true })
    expect(buildMonitorCharts(state().historyBySession.b, 240, 52, 46).netPeak).toBeNull()
  })

  it('按采集时刻绘图，断流两侧的曲线和面积分别闭合，调慢轮询不会改变旧样本', () => {
    for (const time of [1000, 2000, 122000, 123000]) state().applyMonitorSnapshot(sample('a', time), true)
    const { ticks, cpu, tx } = charts()
    expect(ticks.map(t => t.gapMs)).toEqual([0, 0, 120000, 0, 0])
    expect(nearestTick(ticks, 120)).toBe(2)
    expect(tickLabel(ticks[2])).toBe('间隔 2分')
    expect(tickLabel(ticks[1])).toBe(new Date(2000).toTimeString().slice(0, 8))
    expect(cpu.points[2]).toBeNull()
    expect(cpu.line.match(/M /g)).toHaveLength(2)
    expect(tx.area.match(/ Z/g)).toHaveLength(2)
    state().setMonitorIntervalOverride('a', 10000)
    for (const time of [133000, 143000]) state().applyMonitorSnapshot(sample('a', time))
    const changed = charts().ticks
    expect(changed.filter(t => t.gapMs)).toHaveLength(1)
    expect(changed[0].frame.interval).toBe(1000)
    expect(changed.at(-1)?.frame.interval).toBe(10000)
    expect(changed.at(-1)!.x - changed.at(-2)!.x).toBeCloseTo(10 * (changed[1].x - changed[0].x))
  })

  it('更换网卡不连接两组速率，单方向缺测时不清空另一方向和处理器', () => {
    for (const [i, nic] of ['eth0', 'eth0', 'eth1', 'eth1', 'eth1', 'eth1'].entries()) {
      state().applyMonitorSnapshot({ ...sample('a', i * 1000), networkInterface: nic, netTxUnavailable: i === 4, netRxTotalBytes: i })
    }
    const { cpu, rx, tx, ticks } = charts()
    expect(cpu.line.match(/M /g)).toHaveLength(1)
    expect(rx.line.match(/M /g)).toHaveLength(2)
    expect(tx.line.match(/M /g)).toHaveLength(2)
    expect(tx.points[4]).toBeNull()
    expect(rx.points[4]?.value).toBe(20)
    expect(tx.singles).toEqual([tx.points[5]])
    expect(ticks[1].frame).toMatchObject({ network: 'eth0', rxTotal: 1 })
    expect(ticks[2].frame).toMatchObject({ network: 'eth1', rxTotal: 2 })
    state().applyMonitorSnapshot({ ...sample('a', 5000), networkInterface: 'eth1', networkTotalsUnavailable: true })
    expect(charts().ticks.at(-1)?.frame.rxTotal).toBeUndefined()
  })

  it('高速更新下保留最新 24 组，同帧订正不改变历史长度和时间位置', () => {
    for (let i = 0; i < 1000; i++) state().applyMonitorSnapshot(sample('a', i * 1000, i % 100))
    state().applyMonitorSnapshot({ ...sample('a', 999000, 0), cpuUnavailable: true })
    const history = state().historyBySession.a
    for (const values of Object.values(history)) expect(values).toHaveLength(TELEMETRY_HISTORY_LIMIT)
    expect(history.frames[0].at).toBe(976000)
    expect(history.cpu[0]).toBe(76)
    expect(history.cpu.at(-1)).toBeNull()
    expect(charts().ticks.at(-1)?.frame.at).toBe(999000)
  })
})

describe('独立运维列表', () => {
  it('单项失败不会丢弃另一项，失败列表可独立重试', async () => {
    const loaded = vi.fn(), failed = vi.fn()
    const read = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(['port'])
    const procs = createMonitorList(async () => ['process'], loaded)
    const ports = createMonitorList(read, failed)
    await Promise.all([procs.refresh(), ports.refresh()])
    expect(loaded).toHaveBeenLastCalledWith({ rows: ['process'], loading: false, error: '' })
    expect(failed).toHaveBeenLastCalledWith({ rows: [], loading: false, error: 'unavailable' })
    await ports.refresh()
    expect(failed).toHaveBeenLastCalledWith({ rows: ['port'], loading: false, error: '' })
    expect(loaded).toHaveBeenCalledTimes(2)
  })

  it('操作后再次刷新只补一次，卸载后旧结果和后续操作不再触发读取', async () => {
    const earlier = deferred<string[]>()
    const read = vi.fn().mockReturnValueOnce(earlier.promise).mockResolvedValueOnce(['new'])
    const publish = vi.fn()
    const list = createMonitorList(read, publish)
    const loading = list.refresh()
    await Promise.resolve()
    void list.refresh()
    void list.refresh()
    expect(read).toHaveBeenCalledTimes(1)
    earlier.resolve(['old'])
    await loading
    expect(read).toHaveBeenCalledTimes(2)
    expect(publish).toHaveBeenCalledTimes(2)
    expect(publish).toHaveBeenLastCalledWith({ rows: ['new'], loading: false, error: '' })
    const late = deferred<string[]>()
    read.mockReturnValueOnce(late.promise)
    const next = list.refresh()
    await Promise.resolve()
    list.close()
    late.reject(new Error('old session'))
    await next
    await list.refresh()
    expect(publish).toHaveBeenCalledTimes(3)
    expect(read).toHaveBeenCalledTimes(3)
  })
})
