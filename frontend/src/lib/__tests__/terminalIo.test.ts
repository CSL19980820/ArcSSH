import { afterEach, describe, expect, it, vi } from 'vitest'
import { backendApi } from '@/api/backend'
import { createTerminalOutput } from '@/components/terminal/terminalOutput'
import {
  broadcastInputToTerminals,
  registerTerminal,
  sendInputToTerminal
} from '@/lib/terminalRegistry'
import { useSessionsStore } from '@/stores/sessionsStore'
import type { SessionInfo } from '@/types/arcssh'

const state = useSessionsStore.getState
const cleanup: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  useSessionsStore.setState(useSessionsStore.getInitialState(), true)
})

function register(shellId: string, ready: boolean) {
  const sendInput = vi.fn(() => ready)
  const noop = () => {}
  cleanup.push(registerTerminal(shellId, {
    sendInput, fit: noop, focus: noop, clear: noop, openSearch: noop,
    zoomIn: noop, zoomOut: noop, resetZoom: noop, getCwd: () => null
  }))
  return sendInput
}

describe('终端输入', () => {
  it('句柄已注册但通道未就绪时，单发与广播都不算成功', () => {
    register('waiting', false)
    const ready = register('ready', true)
    const source = register('source', true)
    expect(sendInputToTerminal('waiting', 'x')).toBe(false)
    expect(broadcastInputToTerminals(['waiting', 'source', 'ready', 'ready', 'missing'], 'x', 'source')).toBe(1)
    expect(ready).toHaveBeenCalledExactlyOnceWith('x')
    expect(source).not.toHaveBeenCalled()
    expect(state().pendingCmdByShell).toEqual({})
  })

  it('打开服务时仅将显式命令留给当前终端，就绪后只消费一次', async () => {
    const session: SessionInfo = {
      sessionId: 'session', hostId: 'host', host: 'test', hostName: '测试',
      port: 22, username: 'user', status: 'connected', error: '', osName: '',
      osVersion: '', initialCwd: '', wsBaseUrl: '', wsToken: '',
      shells: [{ sessionId: 'session', shellId: 'shell', title: '', createdAt: 1, wsUrl: '' }]
    }
    state().syncSessionSnapshot(session)
    const send = register('shell', false)
    const first = state().openSessionAtPath('host', '/work', 'first')
    expect(send).toHaveReturnedWith(false)
    send.mockClear()
    send.mockReturnValue(true)
    state().flushPendingShellCommands('other', send)
    expect(send).not.toHaveBeenCalled()
    state().flushPendingShellCommands('shell', send)
    state().flushPendingShellCommands('shell', send)
    await first
    expect(send).toHaveBeenCalledExactlyOnceWith('first')
    await state().openSessionAtPath('host', '/work', 'second')
    expect(send).toHaveBeenLastCalledWith('second')
    expect(state().pendingCmdByShell).toEqual({})
    send.mockReturnValue(false)
    const third = state().openSessionAtPath('host', '/work', 'third')
    vi.spyOn(backendApi, 'closeShell').mockResolvedValue()
    await state().closeShell('session', 'shell')
    await expect(third).rejects.toThrow('命令未发送')
    expect(state().pendingCmdByShell).toEqual({})
  })
})

function outputFixture(visible: boolean) {
  vi.useFakeTimers()
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 16))
  vi.stubGlobal('cancelAnimationFrame', clearTimeout)
  const writes: (string | number)[] = []
  const output = createTerminalOutput({
    isVisible: () => visible,
    write: (bytes) => writes.push(bytes.length),
    writeExit: (reason) => writes.push(reason)
  })
  cleanup.push(output.dispose)
  return { output, writes, show: () => { visible = true; output.flushVisible() } }
}

describe('终端输出顺序', () => {
  it('小包无需等帧，也不延迟空队列的退出提示', () => {
    const { output, writes } = outputFixture(true)
    output.enqueue(new Uint8Array(2))
    output.finish('退出')
    expect(writes).toEqual([2, '退出'])
  })

  it('前台连续大包按 256 KiB 拆帧，最后输出退出提示', () => {
    const { output, writes } = outputFixture(true)
    const frame = 256 * 1024
    output.enqueue(new Uint8Array(8192))
    output.enqueue(new Uint8Array(frame * 2))
    output.finish('退出')
    vi.advanceTimersByTime(16)
    expect(writes).toEqual([frame])
    expect(output.queuedBytes).toBe(frame + 8192)
    vi.runAllTimers()
    expect(writes).toEqual([frame, frame, 8192, '退出'])
    expect(output.queuedBytes).toBe(0)
  })

  it('后台短输出先于同一批退出提示', () => {
    const { output, writes } = outputFixture(false)
    output.enqueue(new Uint8Array(12))
    output.finish('退出')
    vi.advanceTimersByTime(250)
    expect(writes).toEqual([12, '退出'])
  })

  it('跨帧分片和合并保留全部原始字节，提示不计入字节数', () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 16))
    const source = Uint8Array.from({ length: 300_000 }, (_, i) => i % 251)
    const result = new Uint8Array(source.length)
    let offset = 0
    const output = createTerminalOutput({
      isVisible: () => true,
      write: (bytes) => {
        result.set(bytes, offset)
        offset += bytes.length
      },
      writeExit: () => expect(offset).toBe(source.length)
    })
    for (let i = 0; i < source.length; i += 9000) output.enqueue(source.subarray(i, i + 9000))
    output.finish('退出')
    vi.runAllTimers()
    expect(result.every((v, i) => v === source[i])).toBe(true)
    output.dispose()
  })

  it('切回标签立即清空后台队列，不重复输出', () => {
    const { output, writes, show } = outputFixture(false)
    output.enqueue(new Uint8Array(12))
    output.finish('退出')
    show()
    expect(writes).toEqual([12, '退出'])
    vi.runAllTimers()
    expect(writes).toEqual([12, '退出'])
  })

  it('销毁后不向新终端写入旧输出或提示', () => {
    const { output, writes } = outputFixture(true)
    output.enqueue(new Uint8Array(8192))
    output.finish('退出')
    output.dispose()
    vi.runAllTimers()
    expect(writes).toEqual([])
  })
})
