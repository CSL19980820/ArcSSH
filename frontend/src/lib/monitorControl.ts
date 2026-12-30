import { backendApi } from '@/api/backend'

type MonitorApi = Pick<typeof backendApi, 'setMonitorMode' | 'stopMonitor' | 'startStreamMonitor' |
  'stopStreamMonitor' | 'startWslStreamMonitor' | 'stopWslStreamMonitor'>
type Poll = { interval: number; details: boolean }
type MonitorStatus = { streaming: boolean; switching: boolean; error: string }
type Entry = {
  owner?: symbol
  poll?: Poll
  stream: boolean
  starting?: boolean
  active?: Poll | 'stream'
  timer?: ReturnType<typeof setTimeout>
  pending?: Promise<void>
  error: string
  retryStream?: boolean
  failures: number
  status: MonitorStatus
}
const idle: MonitorStatus = { streaming: false, switching: false, error: '' }

export function createMonitorControl(api: MonitorApi) {
  const entries = new Map<string, Entry>()
  const listeners = new Set<() => void>()

  function entry(key: string) {
    let e = entries.get(key)
    if (!e) {
      e = { stream: false, error: '', failures: 0, status: idle }
      entries.set(key, e)
    }
    return e
  }

  function publish(key: string, e: Entry) {
    if (entries.get(key) !== e) return
    const streaming = e.active === 'stream'
    const switching = !!e.pending && (streaming !== e.stream)
    if (!e.owner && !e.pending && !e.active && !e.timer && !e.error) entries.delete(key)
    if (streaming === e.status.streaming && switching === e.status.switching && e.error === e.status.error) return
    e.status = { streaming, switching, error: e.error }
    for (const notify of listeners) notify()
  }

  // 每个会话各自串行。请求完成后重读目标，关闭、换页或暂停不必等待旧请求返回。
  function sync(key: string, e: Entry): Promise<void> {
    if (e.pending) {
      publish(key, e)
      return e.pending
    }
    const wsl = key.startsWith('wsl:')
    e.pending = Promise.resolve().then(async () => {
      try {
        while (entries.get(key) === e) {
          if (e.active === 'stream') {
            if (e.stream) break
            if (wsl) await api.stopWslStreamMonitor(key)
            else await api.stopStreamMonitor(key)
            e.active = undefined
            e.error = ''
          } else if (e.active && (e.stream || !e.poll)) {
            if (e.timer && !e.stream) break
            await api.stopMonitor(key)
            e.active = undefined
          } else if (e.stream) {
            const before = e.failures
            e.starting = true
            try {
              if (wsl) await api.startWslStreamMonitor(key.slice(4))
              else await api.startStreamMonitor(key)
              // 后端可能在启动回执到达前就已报告流退出。
              if (before === e.failures) e.active = 'stream'
            } catch (err) {
              if (e.stream) {
                e.error = err instanceof Error ? err.message : String(err)
                e.retryStream = true
              }
              e.stream = false
            } finally {
              e.starting = false
            }
          } else if (e.poll) {
            const next = e.poll
            if (next.interval === e.active?.interval && next.details === e.active.details) break
            await api.setMonitorMode(key, next.interval, next.details)
            e.active = next
          } else break
        }
      } catch (err) {
        e.retryStream = e.stream
        e.stream = false
        e.error = err instanceof Error ? err.message : String(err)
      } finally {
        e.pending = undefined
        publish(key, e)
      }
    })
    publish(key, e)
    return e.pending
  }

  return {
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
    status: (key: string) => entries.get(key)?.status ?? idle,
    accepts(key: string) {
      const e = entries.get(key)
      return !!e && (!!e.poll || (key.startsWith('wsl:') && e.stream))
    },
    streamSample(key: string) {
      const e = entries.get(key)
      return !!e && (e.active === 'stream' || (e.stream && !e.active))
    },
    pollInterval(key: string) {
      return entries.get(key)?.poll?.interval
    },
    watch(key: string, poll?: Poll) {
      const e = entry(key)
      const owner = e.owner = Symbol()
      if (e.timer) clearTimeout(e.timer)
      e.timer = undefined
      e.poll = poll
      if (!poll) e.stream = false
      e.error = ''
      void sync(key, e)
      return () => {
        if (entries.get(key) !== e || e.owner !== owner) return
        e.owner = undefined
        e.poll = undefined
        e.stream = false
        e.error = ''
        // 保留原来的切换缓冲，只延迟停止已经在运行的普通采集。
        e.timer = setTimeout(() => {
          e.timer = undefined
          void sync(key, e)
        }, 500)
        void sync(key, e)
      }
    },
    stream(key: string, enabled: boolean) {
      const e = entry(key)
      e.stream = enabled
      e.error = ''
      return sync(key, e)
    },
    retry(key: string) {
      const e = entries.get(key)
      if (!e) return
      e.stream = !!e.retryStream
      e.error = ''
      return sync(key, e)
    },
    failed(key: string, error: string) {
      const e = entries.get(key)
      if (!e || (!e.stream && e.active !== 'stream')) return
      e.failures++
      e.stream = false
      e.active = undefined
      e.error = error
      e.retryStream = true
      publish(key, e)
      void sync(key, e)
    },
    forget(key: string) {
      const e = entries.get(key)
      if (!e) return
      if (e.timer) clearTimeout(e.timer)
      if (e.starting || e.active === 'stream') {
        e.timer = undefined
        e.owner = undefined
        e.poll = undefined
        e.stream = false
        e.error = ''
        void sync(key, e)
        return
      }
      entries.delete(key)
    }
  }
}

export const monitorControl = createMonitorControl(backendApi)

export type MonitorList<T> = { rows: T[]; loading: boolean; error: string }

// 列表独立返回。操作完成后的刷新若遇到旧请求，等旧请求结束再读一次。
export function createMonitorList<T>(read: () => Promise<T[]>, publish: (list: MonitorList<T>) => void) {
  let closed = false
  let again = false
  let pending: Promise<void> | undefined
  let rows: T[] = []
  return {
    refresh() {
      if (closed) return
      if (pending) {
        again = true
        return pending
      }
      publish({ rows, loading: true, error: '' })
      pending = Promise.resolve().then(async () => {
        while (!closed) {
          again = false
          let error = ''
          try {
            rows = await read() ?? []
          } catch (err) {
            rows = []
            error = err instanceof Error ? err.message : String(err)
          }
          if (!again && !closed) {
            publish({ rows, loading: false, error })
            break
          }
        }
        pending = undefined
      })
      return pending
    },
    close() { closed = true }
  }
}
