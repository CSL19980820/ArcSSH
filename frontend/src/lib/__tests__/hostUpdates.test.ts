import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { backendApi } from '@/api/backend'
import { useHostsStore, DEFAULT_PREFS } from '@/stores/hostsStore'
import type { HostConfig, HostListPayload, HostSummary } from '@/types/arcssh'

const state = useHostsStore.getState
const host = (id: string): HostSummary => ({
  id, name: id, favorite: false, bookmarks: [], useCount: 0, groupId: '', host: 'demo.invalid',
  username: 'demo', port: 22, authMethod: 'password', note: '', osHint: '', openFilesByDefault: false,
  openMonitorByDefault: false, followCwd: false, monitorIntervalMs: 2000, jumpEnabled: false,
  proxyType: 'none', hasPassword: false, hasPrivateKey: false, lastConnectedAt: 0, createdAt: 0, updatedAt: 0
})
const list = (...hosts: HostSummary[]): HostListPayload => ({ hosts, groups: [], prefs: DEFAULT_PREFS })
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

describe('主机写入和延迟的列表', () => {
  beforeEach(() => useHostsStore.setState({
    hosts: [host('a'), host('b')], groups: [], prefs: DEFAULT_PREFS,
    hasLoaded: true, loading: false, loadFailed: false, prefsHydrated: true, selectedNav: 'all'
  }))
  afterEach(() => { vi.restoreAllMocks() })

  it('只使用后端返回的主机摘要，避免保存成功后因整库重读失败误报', async () => {
    const read = vi.spyOn(backendApi, 'listHosts').mockRejectedValue(new Error('不能重读'))
    vi.spyOn(backendApi, 'saveHost').mockResolvedValueOnce(host('c')).mockResolvedValueOnce({ ...host('a'), name: '已编辑' })
    vi.spyOn(backendApi, 'duplicateHost').mockResolvedValue(host('副本'))
    vi.spyOn(backendApi, 'deleteHost').mockResolvedValue(undefined)
    await state().saveHost({} as HostConfig)
    await state().saveHost({ id: 'a' } as HostConfig)
    await state().duplicateHost('b')
    await state().deleteHost('b')
    expect(state().hosts.map(h => h.name)).toEqual(['已编辑', 'c', '副本'])
    expect(read).not.toHaveBeenCalled()
  })

  it('刷新期间的编辑、复制和删除不能被迟到的列表冲掉，仍接受未改动项', async () => {
    const source = deferred<HostListPayload>()
    vi.spyOn(backendApi, 'listHosts').mockReturnValue(source.promise)
    vi.spyOn(backendApi, 'saveHost').mockResolvedValue({ ...host('a'), name: '新名称' })
    vi.spyOn(backendApi, 'duplicateHost').mockResolvedValue(host('副本'))
    vi.spyOn(backendApi, 'deleteHost').mockResolvedValue(undefined)
    const read = state().refreshList()
    const changes = [state().saveHost({ id: 'a' } as HostConfig), state().duplicateHost('b'), state().deleteHost('b')]
    await Promise.resolve()
    source.resolve(list(host('a'), host('b'), host('来自服务端')))
    await Promise.all([read, ...changes])
    expect(state().hosts.map(h => h.name)).toEqual(['新名称', '来自服务端', '副本'])
  })

  it('读取未完成时收藏、书签、连接次数和设置不回退', async () => {
    const source = deferred<HostListPayload>()
    vi.spyOn(backendApi, 'listHosts').mockReturnValue(source.promise)
    vi.spyOn(backendApi, 'toggleFavorite').mockResolvedValue(undefined)
    vi.spyOn(backendApi, 'updateHostBookmarks').mockResolvedValue({ ...host('a'), bookmarks: ['/work'] })
    vi.spyOn(backendApi, 'saveAppPrefs').mockResolvedValue(undefined)
    const read = state().refreshList()
    await state().toggleFavorite(state().hosts[0])
    state().markHostConnected('a')
    await state().updateHostBookmarks('a', ['/work'])
    await state().updatePrefs({ uiFontSize: 18 })
    source.resolve(list({ ...host('a'), name: '更新名称' }))
    await read
    expect(state().hosts[0]).toMatchObject({ name: '更新名称', favorite: true, bookmarks: ['/work'], useCount: 1 })
    expect(state().prefs.uiFontSize).toBe(18)
  })

  it('导入后需要新快照，旧请求失败不覆盖成功结果', async () => {
    const source = deferred<HostListPayload>()
    const read = vi.spyOn(backendApi, 'listHosts').mockReturnValueOnce(source.promise).mockResolvedValue(list(host('新主机')))
    vi.spyOn(backendApi, 'importHostsJSON').mockResolvedValue(1)
    const first = state().refreshList()
    const second = state().refreshList()
    const change = state().importHostsJSON('[]')
    await Promise.resolve()
    source.reject(new Error('旧列表失败'))
    await Promise.all([first, second, change])
    expect(read).toHaveBeenCalledTimes(2)
    expect(state().hosts[0].id).toBe('新主机')
    expect(state().loadFailed).toBe(false)
  })

  it('首次读取中提前修改设置不会把其余设置重置为默认值', async () => {
    useHostsStore.setState({ prefsHydrated: false, hasLoaded: false, hosts: [] })
    const source = deferred<HostListPayload>()
    vi.spyOn(backendApi, 'listHosts').mockReturnValue(source.promise)
    const save = vi.spyOn(backendApi, 'saveAppPrefs').mockResolvedValue(undefined)
    const read = state().refreshList()
    const editing = state().updatePrefs({ uiFontSize: 18 })
    source.resolve({ ...list(), prefs: { ...DEFAULT_PREFS, defaultDownloadDir: '/work' } })
    await Promise.all([read, editing])
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ uiFontSize: 18, defaultDownloadDir: '/work' }))
  })

  it('改组和删除各一次请求，失败不改列表，成功不重新拉全部资料', async () => {
    const read = vi.spyOn(backendApi, 'listHosts')
    const move = vi.spyOn(backendApi, 'moveHostsToGroup')
      .mockRejectedValueOnce(new Error('分组已删除'))
      .mockResolvedValueOnce([{ ...host('b'), groupId: 'g' }])
    const remove = vi.spyOn(backendApi, 'deleteHosts')
      .mockRejectedValueOnce(new Error('未能保存')).mockResolvedValueOnce(undefined)
    const initial = state().hosts
    await expect(state().moveHostsToGroup(['a', 'b'], 'g')).rejects.toThrow('分组已删除')
    expect(state().hosts).toBe(initial)
    await state().moveHostsToGroup(['a', 'b'], 'g')
    expect(state().hosts.map(h => h.groupId)).toEqual(['', 'g'])
    expect(state().hosts[0]).toBe(initial[0])
    await expect(state().deleteHosts(['a', 'b'])).rejects.toThrow('未能保存')
    expect(state().hosts).toHaveLength(2)
    await state().deleteHosts(['a', 'b'])
    expect(state().hosts).toHaveLength(0)
    expect(move).toHaveBeenCalledTimes(2)
    expect(remove).toHaveBeenCalledTimes(2)
    expect(read).not.toHaveBeenCalled()
  })

  it('快速设置按顺序保存，第一笔失败后第二笔仍能提交', async () => {
    const first = deferred<void>()
    const save = vi.spyOn(backendApi, 'saveAppPrefs').mockReturnValueOnce(first.promise).mockResolvedValue(undefined)
    const a = state().updatePrefs({ uiFontSize: 16 })
    const b = state().updatePrefs({ uiFontSize: 19 })
    expect(state().prefs.uiFontSize).toBe(19)
    expect(save).toHaveBeenCalledTimes(1)
    first.reject(new Error('写入失败'))
    await expect(a).rejects.toThrow('写入失败')
    await b
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ uiFontSize: 19 }))
  })

  it('先点收藏再收到较早的列表，仍保留正在提交的选择', async () => {
    const favorite = deferred<void>()
    vi.spyOn(backendApi, 'listHosts').mockResolvedValue(list(host('a')))
    vi.spyOn(backendApi, 'toggleFavorite').mockReturnValue(favorite.promise)
    const change = state().toggleFavorite(state().hosts[0])
    await state().refreshList()
    const displayed = state().hosts[0].favorite
    favorite.resolve()
    await change
    expect(displayed).toBe(true)
    expect(state().hosts[0].favorite).toBe(true)
  })

  it('同一台主机快速切换收藏，连续失败仍回到确认过的值', async () => {
    const first = deferred<void>()
    const toggle = vi.spyOn(backendApi, 'toggleFavorite').mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error('再次失败'))
    const a = state().toggleFavorite(state().hosts[0])
    const b = state().toggleFavorite(state().hosts[0])
    first.reject(new Error('写入失败'))
    const results = await Promise.allSettled([a, b])
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected'])
    expect(toggle.mock.calls).toEqual([['a', true], ['a', false]])
    expect(state().hosts[0].favorite).toBe(false)
  })
})
