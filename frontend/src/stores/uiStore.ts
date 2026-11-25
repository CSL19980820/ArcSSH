import { create } from 'zustand'

interface UiState {
  editModalOpen: boolean
  editingHostId: string | null
  editingDefaultGroupId: string
  settingsModalOpen: boolean
  openNewHostModal: (defaultGroupId?: string) => void
  openEditHostModal: (hostId: string) => void
  closeEditHostModal: () => void
  setSettingsModalOpen: (open: boolean) => void
}

export const useUiStore = create<UiState>((set) => ({
  editModalOpen: false,
  editingHostId: null,
  editingDefaultGroupId: '',
  settingsModalOpen: false,

  openNewHostModal: (defaultGroupId = '') =>
    set({ editModalOpen: true, editingHostId: null, editingDefaultGroupId: defaultGroupId }),

  openEditHostModal: (hostId) =>
    set({ editModalOpen: true, editingHostId: hostId, editingDefaultGroupId: '' }),

  closeEditHostModal: () => set({ editModalOpen: false }),

  setSettingsModalOpen: (settingsModalOpen) => set({ settingsModalOpen })
}))
