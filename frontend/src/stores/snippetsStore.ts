import { create } from 'zustand'
import { backendApi } from '@/api/backend'
import type { Snippet } from '@/types/arcssh'

interface SnippetsState {
  snippets: Snippet[]
  loaded: boolean
  loading: boolean
  loadSnippets: (force?: boolean) => Promise<void>
  saveSnippet: (snippet: Snippet) => Promise<Snippet>
  deleteSnippet: (snippetId: string) => Promise<void>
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
    await get().loadSnippets(true)
    return saved
  },

  deleteSnippet: async (snippetId) => {
    await backendApi.deleteSnippet(snippetId)
    set((s) => ({
      snippets: s.snippets.filter((item) => item.id !== snippetId)
    }))
  }
}))
