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

export const useSnippetsStore = create<SnippetsState>((set, get) => ({
  snippets: [],
  loaded: false,
  loading: false,

  loadSnippets: async (force = false) => {
    if (get().loaded && !force) return
    set({ loading: true })
    try {
      const list = await backendApi.listSnippets()
      set({ snippets: list ?? [], loaded: true, loading: false })
    } catch (err) {
      set({ loading: false })
      throw err
    }
  },

  saveSnippet: async (snippet) => {
    const saved = await backendApi.saveSnippet(snippet)
    set((s) => {
      const exists = s.snippets.some((item) => item.id === saved.id)
      const next = exists
        ? s.snippets.map((item) => (item.id === saved.id ? saved : item))
        : [saved, ...s.snippets]
      return { snippets: next, loaded: true }
    })
    return saved
  },

  deleteSnippet: async (snippetId) => {
    await backendApi.deleteSnippet(snippetId)
    set((s) => ({
      snippets: s.snippets.filter((item) => item.id !== snippetId)
    }))
  },

  togglePinned: async (snippetId) => {
    const target = get().snippets.find((item) => item.id === snippetId)
    if (!target) return null
    const nextVal = !target.pinned
    const optimistic: Snippet = { ...target, pinned: nextVal }
    set((s) => ({
      snippets: s.snippets.map((item) => (item.id === snippetId ? optimistic : item))
    }))
    try {
      const saved = await backendApi.saveSnippet(optimistic)
      set((s) => ({
        snippets: s.snippets.map((item) => (item.id === saved.id ? saved : item))
      }))
      return saved
    } catch (err) {
      set((s) => ({
        snippets: s.snippets.map((item) => (item.id === snippetId ? target : item))
      }))
      throw err
    }
  },

  toggleDangerous: async (snippetId) => {
    const target = get().snippets.find((item) => item.id === snippetId)
    if (!target) return null
    const nextVal = !target.dangerous
    const optimistic: Snippet = { ...target, dangerous: nextVal }
    set((s) => ({
      snippets: s.snippets.map((item) => (item.id === snippetId ? optimistic : item))
    }))
    try {
      const saved = await backendApi.saveSnippet(optimistic)
      set((s) => ({
        snippets: s.snippets.map((item) => (item.id === saved.id ? saved : item))
      }))
      return saved
    } catch (err) {
      set((s) => ({
        snippets: s.snippets.map((item) => (item.id === snippetId ? target : item))
      }))
      throw err
    }
  }
}))

export function selectPinnedSnippets(snippets: Snippet[]): Snippet[] {
  return snippets.filter((item) => Boolean(item.pinned))
}

export function selectFilteredSnippets(
  snippets: Snippet[],
  options: SnippetFilterOptions = {}
): Snippet[] {
  const q = options.query?.trim().toLowerCase() ?? ''
  const tag = options.tag?.trim().toLowerCase() ?? ''
  const shell = options.shell ?? 'all'

  return snippets.filter((item) => {
    if (options.onlyPinned && !item.pinned) return false
    if (options.onlyDangerous && !item.dangerous) return false
    if (shell !== 'all' && item.shell !== shell) return false
    if (tag && !(item.tags ?? []).some((t) => t.toLowerCase() === tag)) return false
    if (!q) return true
    return (
      item.name.toLowerCase().includes(q) ||
      item.body.toLowerCase().includes(q) ||
      (item.tags ?? []).some((t) => t.toLowerCase().includes(q))
    )
  })
}
