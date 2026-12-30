import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CommandHistoryEntry } from '@/lib/commandHistory'

vi.mock('@/components/terminal/terminalBackendBridge', () => ({ recordCommandHistoryBridge: vi.fn() }))

const now = 1_800_000_000_000
const count = (n: number, lastUsedAt = now) => ({ count: n, lastUsedAt })

async function history(records: CommandHistoryEntry[]) {
  vi.resetModules()
  vi.useFakeTimers()
  vi.setSystemTime(now)
  vi.stubGlobal('window', {
    localStorage: { getItem: () => JSON.stringify(records), setItem: vi.fn() },
    addEventListener: vi.fn()
  })
  return import('@/lib/commandHistory')
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('本机历史检索', () => {
  it('先按当前主机筛选再取前几条，其他主机的高频命令不能挤掉可用项', async () => {
    const { searchHistory } = await history([
      ...Array.from({ length: 1999 }, (_, i) => ({
        command: '# 日志 ' + i, ...count(2048), hosts: { other: count(2048) }
      })),
      { command: '# 日志 这里', ...count(1), hosts: { current: count(1) } }
    ])
    for (const query of ['', '# 日志']) {
      const found = searchHistory(query, { hostId: 'current', hostOnly: true, limit: 80 })
      expect(found.map(item => item.command)).toEqual(['# 日志 这里'])
    }
    expect(searchHistory('# 日志', { hostId: 'current', limit: 80 })).toHaveLength(80)
  })

  it('当前主机移除不影响其他主机和仅全局的使用次数，全部主机移除才清掉整条', async () => {
    const { removeHistoryCommand, searchHistory } = await history([
      { command: '# 共享', ...count(5), hosts: { a: count(2), b: count(3, now - 3000) } },
      { command: '# 自己', ...count(2), hosts: { a: count(2) } },
      { command: '# 全局', ...count(3), hosts: { a: count(1) } }
    ])
    for (const cmd of ['# 共享', '# 自己', '# 全局']) removeHistoryCommand(cmd, 'a')
    expect(searchHistory('共享')).toEqual([{ command: '# 共享', ...count(3, now - 3000), hosts: { b: count(3, now - 3000) } }])
    expect(searchHistory('自己')).toEqual([])
    expect(searchHistory('全局')).toEqual([{ command: '# 全局', ...count(2), hosts: {} }])
    removeHistoryCommand('# 共享')
    expect(searchHistory('共享')).toEqual([])
  })

  it('按主机清空与单条移除采用相同的次数和时间规则', async () => {
    const { clearCommandHistory, searchHistory } = await history([
      { command: '# 共享', ...count(5), hosts: { a: count(2), b: count(3, now - 3000) } },
      { command: '# 自己', ...count(2), hosts: { a: count(2) } },
      { command: '# 其他', ...count(1), hosts: { c: count(1) } }
    ])
    clearCommandHistory('a')
    expect(searchHistory('自己')).toEqual([])
    expect(searchHistory('共享')).toEqual([{ command: '# 共享', ...count(3, now - 3000), hosts: { b: count(3, now - 3000) } }])
    expect(searchHistory('其他')).toHaveLength(1)
  })

  it('前缀建议按主机加权、同分保留原顺序，写入后排名立即生效', async () => {
    const { recordCommand, searchHistory, suggestPrefix } = await history(
      Array.from({ length: 100 }, (_, i) => ({ command: '# Log item ' + i, ...count(1), hosts: {} }))
    )
    expect(suggestPrefix('# LOG', { limit: 3 }).map(r => r.command)).toEqual(['# Log item 0', '# Log item 1', '# Log item 2'])
    expect(suggestPrefix('# Log item 99')).toEqual([])
    recordCommand('# Log item 99', 'a', { syncBackend: false })
    expect(suggestPrefix('# log', { hostId: 'a', limit: 1 })[0].command).toBe('# Log item 99')
    expect(searchHistory('99 ITEM', { limit: 1 })[0].command).toBe('# Log item 99')
  })
})
