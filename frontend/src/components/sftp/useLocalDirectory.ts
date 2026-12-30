import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { LocalFsEntry } from '@/types/arcssh'
import { sftpExtApi } from './sftpApi'

interface LocalTab {
  id: number
  dir: string
}

interface Listing {
  scope: { tab: LocalTab; hidden: boolean }
  entries: LocalFsEntry[]
  loading: boolean
  error?: string
}

const empty: LocalFsEntry[] = []

export function useLocalDirectory(visible: boolean) {
  const [tabs, setTabs] = useState<LocalTab[]>([{ id: 1, dir: '' }])
  const nextID = useRef(2)
  const [activeID, setActiveID] = useState(1)
  const tab = tabs.find(item => item.id === activeID)!
  const [home, setHome] = useState('')
  const [roots, setRoots] = useState<LocalFsEntry[]>([])
  const [hidden, setHidden] = useState(false)
  const [read, setRead] = useState<Listing>()
  const [revision, reload] = useReducer(n => n + 1, 0)
  const dir = tab.dir || home
  const scope = useMemo(() => ({ tab, hidden }), [tab, hidden])
  const current = read?.scope === scope ? read : undefined
  const activeScope = useRef(scope)

  useLayoutEffect(() => {
    activeScope.current = scope
  }, [scope])

  useEffect(() => {
    if (!visible) return
    let stale = false
    void sftpExtApi.localFsRoots().then(items => {
      if (!stale) setRoots(items ?? [])
    }).catch(() => {
      // 盘符不可用时仍可直接输入路径。
    })
    return () => { stale = true }
  }, [visible])

  useEffect(() => {
    if (!visible) return
    let stale = false
    setRead(prev => ({
      scope, entries: prev?.scope === scope ? prev.entries : empty, loading: true
    }))
    const load = async () => {
      try {
        const target = tab.dir || await sftpExtApi.localFsHomeDir()
        if (stale) return
        if (!tab.dir) setHome(target)
        const entries = await sftpExtApi.localFsList(target, hidden)
        if (!stale) setRead({ scope, entries: entries ?? [], loading: false })
      } catch (err) {
        if (!stale) setRead({
          scope, entries: empty, loading: false,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }
    void load()
    return () => { stale = true }
  }, [visible, scope, tab, hidden, revision])

  // 操作返回时用户可能已切换目录。刷新只作用于发起操作的视图。
  const refresh = useCallback(() => {
    if (scope === activeScope.current) reload()
  }, [scope])

  const navigate = (target: string) => {
    if (target === dir) return refresh()
    setTabs(items => items.map(item => item === tab ? { ...tab, dir: target } : item))
  }
  const addTab = () => {
    const created = { id: nextID.current++, dir }
    setTabs(items => [...items, created])
    setActiveID(created.id)
  }
  const closeTab = (id: number) => {
    if (tabs.length === 1) return
    const index = tabs.findIndex(item => item.id === id)
    if (id === activeID) setActiveID(tabs[index + 1]?.id ?? tabs[index - 1].id)
    setTabs(items => items.filter(item => item.id !== id))
  }

  return {
    tabs, tab, setActiveID, addTab, closeTab, dir, home, roots, hidden, setHidden, refresh, navigate,
    entries: current?.entries ?? empty,
    error: current?.error,
    loading: !current || current.loading
  }
}
