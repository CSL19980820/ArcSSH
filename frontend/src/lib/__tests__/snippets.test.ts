import { afterEach, describe, expect, it, vi } from 'vitest'
import { backendApi } from '@/api/backend'
import { selectFilteredSnippets, useSnippetsStore } from '@/stores/snippetsStore'
import type { Snippet } from '@/types/arcssh'

const snippet: Snippet = {
  id: '1', name: '查看状态', tags: ['巡检'], folder: '机房/西区', shell: 'linux',
  body: '# Status', createdAt: 1, updatedAt: 1
}
const store = useSnippetsStore.getState

function pending<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

afterEach(() => {
  vi.restoreAllMocks()
  useSnippetsStore.setState(useSnippetsStore.getInitialState(), true)
})

describe('快捷命令', () => {
  it('按提示匹配目录，并能跨名称、目录、标签和正文检索多个词', () => {
    expect(selectFilteredSnippets([snippet], { query: '西区' })).toEqual([snippet])
    expect(selectFilteredSnippets([snippet], { query: '状态 机房 巡检 STATUS' })).toEqual([snippet])
    expect(selectFilteredSnippets([snippet], { query: '西区 不存在' })).toEqual([])
  })

  it('两个弹层同时加载只读一次，迟到的读取不会覆盖已经保存的片段', async () => {
    const list = pending<Snippet[]>()
    const read = vi.spyOn(backendApi, 'listSnippets').mockReturnValue(list.promise)
    vi.spyOn(backendApi, 'saveSnippet').mockResolvedValue({ ...snippet, body: '# 修改' })
    const loads = [store().loadSnippets(), store().loadSnippets()]
    await store().saveSnippet(snippet)
    list.resolve([snippet, { ...snippet, id: '2' }])
    await Promise.all(loads)
    expect(store().snippets.map(s => s.body)).toEqual(['# 修改', '# Status'])
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('连续置顶再取消，前一次失败不能把新状态回滚', async () => {
    useSnippetsStore.setState({ snippets: [snippet], loaded: true })
    const first = pending<Snippet>()
    const save = vi.spyOn(backendApi, 'saveSnippet').mockReturnValueOnce(first.promise)
      .mockImplementation(async value => ({ ...value, updatedAt: 9 }))
    const firstResult = store().togglePinned('1').catch(error => error.message)
    const second = store().togglePinned('1')
    first.reject(new Error('模拟保存失败'))
    expect(await firstResult).toBe('模拟保存失败')
    await second
    expect(store().snippets[0]).toMatchObject({ pinned: false, updatedAt: 9 })
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('上一次修改仍在保存时点置顶，后一次保存应保留新正文', async () => {
    useSnippetsStore.setState({ snippets: [snippet], loaded: true })
    const first = pending<Snippet>()
    const next = { ...snippet, body: '# 更新后' }
    const save = vi.spyOn(backendApi, 'saveSnippet').mockReturnValueOnce(first.promise)
      .mockImplementation(async value => value)
    const editing = store().saveSnippet(next)
    const pinning = store().togglePinned(snippet.id)
    expect(save).toHaveBeenCalledTimes(1)
    first.resolve(next)
    await Promise.all([editing, pinning])
    expect(save.mock.calls[1][0]).toMatchObject({ body: next.body, pinned: true })
    expect(store().snippets[0]).toMatchObject({ body: next.body, pinned: true })
  })
})
