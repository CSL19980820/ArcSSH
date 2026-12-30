import { create } from 'zustand'
import { backendApi } from '@/api/backend'
import type { Snippet } from '@/types/arcssh'

export interface SnippetFilterOptions {
  query?: string
  tag?: string
  onlyPinned?: boolean
  onlyDangerous?: boolean
  shell?: 'linux' | 'powershell' | 'all'
}

interface SnippetsState {
  snippets: Snippet[]
  loaded: boolean
  loading: boolean
  loadSnippets: (force?: boolean) => Promise<void>
  saveSnippet: (snippet: Snippet) => Promise<Snippet>
  deleteSnippet: (snippetId: string) => Promise<void>
  togglePinned: (snippetId: string) => Promise<Snippet | null>
  toggleDangerous: (snippetId: string) => Promise<Snippet | null>
}

export const useSnippetsStore = create<SnippetsState>((set, get) => {
  let loading: Promise<void> | undefined
  // 同一条片段按操作次序写入，保留最后一次成功的版本供失败回退。
  const pending = new Map<string, { last: Promise<unknown>; saved?: Snippet }>()
  function write<T>(id: string, run: (latest?: Snippet) => Promise<T>, saved: (result: T) => Snippet | undefined) {
    const prior = pending.get(id)
    const job = prior ?? { last: Promise.resolve(), saved: get().snippets.find(s => s.id === id) }
    const apply = async () => {
      const result = await run(job.saved)
      job.saved = saved(result)
      return result
    }
    const promise = prior ? prior.last.then(apply, apply) : apply()
    job.last = promise
    pending.set(id, job)
    return promise.finally(() => {
      if (job.last !== promise) return
      pending.delete(id)
      set(s => {
        const next = job.saved
        if (!next) return { snippets: s.snippets.filter(item => item.id !== id) }
        return { snippets: s.snippets.some(item => item.id === next.id)
          ? s.snippets.map(item => item.id === next.id ? next : item)
          : [next, ...s.snippets] }
      })
    })
  }

  async function toggle(id: string, key: 'pinned' | 'dangerous') {
    const item = get().snippets.find(s => s.id === id)
    if (!item) return null
    const optimistic = { ...item, [key]: !item[key] }
    const saving = write(id, latest => latest
      ? backendApi.saveSnippet({ ...latest, [key]: optimistic[key] })
      : Promise.resolve(null), saved => saved ?? undefined)
    set(s => ({ snippets: s.snippets.map(row => row.id === id ? optimistic : row) }))
    return saving
  }

  return {
    snippets: [],
    loaded: false,
    loading: false,

    loadSnippets: async (force = false) => {
      if (loading) return loading
      if (get().loaded && !force) return
      const before = get().snippets
      set({ loading: true })
      loading = backendApi.listSnippets().then(list => {
        set(s => {
          const rows = list ?? []
          if (s.snippets === before && !pending.size) return { snippets: rows, loaded: true }
          // 读取途中保存、删除或置顶的内容优先，其他片段仍从返回列表补齐。
          const original = new Map(before.map(item => [item.id, item]))
          const current = new Map(s.snippets.map(item => [item.id, item]))
          const next = rows.flatMap(item => {
            const newer = current.get(item.id)
            if (!newer && original.has(item.id)) return []
            if (newer && (newer !== original.get(item.id) || pending.has(item.id))) return [newer]
            return [item]
          })
          const listed = new Set(rows.map(item => item.id))
          const added = s.snippets.filter(item => !listed.has(item.id) && item !== original.get(item.id))
          return { snippets: added.concat(next), loaded: true }
        })
      }).finally(() => {
        loading = undefined
        set({ loading: false })
      })
      return loading
    },

    saveSnippet: async snippet => {
      if (snippet.id) return write(snippet.id, () => backendApi.saveSnippet(snippet), saved => saved)
      const saved = await backendApi.saveSnippet(snippet)
      set(s => ({ snippets: [saved, ...s.snippets] }))
      return saved
    },
    deleteSnippet: id => write(id, () => backendApi.deleteSnippet(id), () => undefined),
    togglePinned: id => toggle(id, 'pinned'),
    toggleDangerous: id => toggle(id, 'dangerous')
  }
})

export function selectPinnedSnippets(snippets: Snippet[]): Snippet[] {
  return snippets.filter((item) => Boolean(item.pinned))
}

const searchFields = new WeakMap<Snippet, string>()

export function selectFilteredSnippets(
  snippets: Snippet[],
  options: SnippetFilterOptions = {}
): Snippet[] {
  const q = options.query?.trim().toLowerCase() ?? ''
  const terms = q.split(/\s+/)
  const tag = options.tag?.trim().toLowerCase() ?? ''
  const shell = options.shell ?? 'all'

  return snippets.filter((item) => {
    if (options.onlyPinned && !item.pinned) return false
    if (options.onlyDangerous && !item.dangerous) return false
    if (shell !== 'all' && item.shell !== shell) return false
    if (tag && !(item.tags ?? []).some((t) => t.toLowerCase() === tag)) return false
    if (!q) return true
    let fields = searchFields.get(item)
    if (fields === undefined) {
      fields = [item.name, item.folder, item.body, ...(item.tags ?? [])].join('\n').toLowerCase()
      searchFields.set(item, fields)
    }
    return terms.every(term => fields.includes(term))
  })
}
